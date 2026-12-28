import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/cookie';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { audit, getMeta, one, q, tx, type Q } from './db.ts';
import { isLive, needLive, needSetup } from './launch.ts';
import { checkSecret, hashSecret, seal, sha, token } from './crypto.ts';
import { config } from './config.ts';
import { issueCaptcha, takeCaptcha } from './captcha.ts';
import { AppError, fail } from './errors.ts';

export const ROLES = ['shareholder', 'director', 'compliance', 'nav_submitter', 'nav_reviewer', 'auditor', 'treasurer', 'treasury_reviewer', 'reconciler'] as const;
export type Role = typeof ROLES[number];
export interface User { id: number; username: string; role: Role; display_name: string }
declare module 'fastify' { interface FastifyRequest { user: User } }

const COOKIE = 'sto_session';
const MAX_FAIL = 5, LOCK_MIN = 15;
/** 股东登录连续错误这么多次后，须填图形验证码；隔一天没有再错就重新计 */
const CAPTCHA_AFTER = 2;

export interface NewUser { username: string; password: string; pin: string; role: Role; displayName: string; privateKey?: Hex; walletActive?: boolean }
/** also 与建账户在同一个事务里执行，失败时一起撤销 */
export async function createUser(u: NewUser, also?: (t: Q, id: number) => Promise<void>): Promise<number> {
  const pw = await hashSecret(u.password), pin = await hashSecret(u.pin);
  return tx(async (t) => {
    const [r] = await t.query('INSERT INTO users(username,pw_hash,pin_hash,role,display_name) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (username) DO NOTHING RETURNING id',
      [u.username, pw, pin, u.role, u.displayName]);
    if (!r) fail('用户名已被使用', 'USERNAME_TAKEN', 409);
    if (u.privateKey) await t.query('INSERT INTO wallets(address,user_id,key_enc,active) VALUES ($1,$2,$3,$4)', [privateKeyToAccount(u.privateKey).address, r.id, seal(u.privateKey), u.walletActive ?? true]);
    await also?.(t, r.id);
    return r.id;
  });
}
/** 新建托管钱包；在链上绑定成功之前保持未启用 */
export async function newWallet(userId: number): Promise<Hex> {
  const k = generatePrivateKey(), a = privateKeyToAccount(k).address;
  await q('INSERT INTO wallets(address,user_id,key_enc) VALUES ($1,$2,$3)', [a, userId, seal(k)]);
  return a;
}

/** 密码和交易密码共用失败计数，连续错误即锁定 */
async function verify(userId: number, secret: string, field: 'pw_hash' | 'pin_hash', label: string): Promise<void> {
  // 先占一次失败名额再校验，避免并发请求绕过次数限制
  const u = await one(`UPDATE users SET failures = CASE WHEN locked_until < now() THEN 1 ELSE failures+1 END,
      locked_until = CASE WHEN locked_until < now() THEN NULL WHEN failures+1 > $2 THEN coalesce(locked_until, now() + interval '${LOCK_MIN} minutes') ELSE locked_until END
    WHERE id=$1 RETURNING ${field} AS h, locked_until`, [userId, MAX_FAIL]);
  if (!u || u.locked_until) fail(`错误次数过多，账户已锁定，请 ${LOCK_MIN} 分钟后再试`, 'LOCKED', 429);
  if (!(await checkSecret(secret, u!.h))) fail(`${label}不正确`, 'BAD_SECRET', 403);
  await q('UPDATE users SET failures=0, locked_until=NULL WHERE id=$1', [userId]);
}
export const verifyPin = (userId: number, pin: unknown) =>
  typeof pin === 'string' && pin ? verify(userId, pin, 'pin_hash', '交易密码') : fail('请输入交易密码', 'PIN_REQUIRED', 403);

export const str = (v: unknown, label: string, max = 200): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) fail(`请填写${label}`);
  if (s.length > max) fail(`${label}过长`);
  return s;
};
export const checkPassword = (p: string) => { if (p.length < 8) fail('登录密码至少 8 位'); return p; };
export const checkPin = (p: string) => { if (!/^\d{6}$/.test(p)) fail('交易密码须为 6 位数字'); return p; };
export const checkUsername = (n: string) => { if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(n)) fail('用户名须为 3 至 40 位字母、数字或 _ . -'); return n; };

const failLogin = (m: string, code: string, status: number, captcha: boolean): never => { const e = new AppError(m, code, status); e.captcha = captcha; throw e; };
export const forgetFailures = (username: string) => q('DELETE FROM login_failures WHERE name_hash=$1', [sha(username)]);
/** 先记一次失败再校验密码，避免并发请求绕过；登录成功后清零。返回含本次在内的次数 */
async function countLogin(username: string): Promise<number> {
  await q("DELETE FROM login_failures WHERE updated_at < now() - interval '1 day'");
  return (await one(`INSERT INTO login_failures(name_hash,n) VALUES ($1,1)
    ON CONFLICT (name_hash) DO UPDATE SET n=login_failures.n+1, updated_at=now() RETURNING n`, [sha(username)]))!.n;
}

export function authRoutes(app: FastifyInstance) {
  app.get('/api/captcha', async (_req, reply) => { reply.header('cache-control', 'no-store'); return issueCaptcha(); });
  app.post('/api/login', async (req, reply) => {
    const b = req.body as any;
    const username = str(b?.username, '用户名'), password = str(b?.password, '密码');
    const u = await one('SELECT * FROM users WHERE username=$1 AND NOT disabled', [username]);
    // 管理人员从后台登录不用验证码，其余一律计数，包括从后台入口试股东账户
    const fromAdmin = b.side === 'admin', counted = !(fromAdmin && u && u.role !== 'shareholder');
    const n = counted ? await countLogin(username) : 0, captcha = !fromAdmin && n >= CAPTCHA_AFTER;
    if (n > CAPTCHA_AFTER) {
      // 后台没有验证码：股东账户连错后在那里一律按密码错误处理，否则可以绕过门户的验证码
      if (fromAdmin) { await hashSecret('x'); return fail('用户名或密码不正确', 'BAD_LOGIN', 401); }
      if (!b.captchaId || !b.captcha) failLogin('请输入图形验证码', 'CAPTCHA_REQUIRED', 401, true);
      if (!takeCaptcha(b.captchaId, b.captcha)) failLogin('图形验证码不正确或已过期，请重新输入', 'BAD_CAPTCHA', 401, true);
    }
    if (!u) { await hashSecret('x'); return failLogin('用户名或密码不正确', 'BAD_LOGIN', 401, captcha); }
    try { await verify(u.id, password, 'pw_hash', '密码'); } catch (e) {
      if (e instanceof AppError && e.code === 'BAD_SECRET') failLogin('用户名或密码不正确', 'BAD_LOGIN', 401, captcha);
      throw e;
    }
    if (counted) await forgetFailures(username);
    // 门户和后台是两个入口，角色不符直接拒绝
    const side = u.role === 'shareholder' ? 'portal' : 'admin';
    if (b.side && b.side !== side) fail(side === 'admin' ? '管理人员请从管理后台登录' : '股东请从股东门户登录', 'WRONG_SIDE', 403);
    const t = token();
    await q('DELETE FROM sessions WHERE expires_at < now()');
    await q(`INSERT INTO sessions VALUES ($1,$2, now() + interval '${config.sessionHours} hours')`, [sha(t), u.id]);
    await audit(u.id, '登录');
    reply.setCookie(COOKIE, t, { httpOnly: true, sameSite: 'strict', secure: config.secureCookie, path: '/', maxAge: config.sessionHours * 3600 });
    return { role: u.role, displayName: u.display_name };
  });
  app.post('/api/register', async (req) => {
    const b = req.body as any;
    if (!(await isLive())) fail('系统还在初始化，暂不接受注册。现有股东请用激活码开通账户', 'NOT_LIVE', 409);
    const username = checkUsername(str(b?.username, '用户名', 40));
    const id = await createUser({ username, password: checkPassword(str(b.password, '登录密码')), pin: checkPin(str(b.pin, '交易密码')), role: 'shareholder', displayName: username });
    await forgetFailures(username); // 注册前有人试过这个用户名的，不影响新账户
    await audit(id, '注册账户');
    return { ok: true };
  });
  app.post('/api/logout', async (req, reply) => {
    const t = req.cookies[COOKIE];
    if (t) await q('DELETE FROM sessions WHERE token_hash=$1', [sha(t)]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
  app.get('/api/status', async () => ({ live: await isLive() }));
  app.get('/api/me', { preHandler: need() }, async (req) => ({ username: req.user.username, role: req.user.role, displayName: req.user.display_name, live: await isLive(), setup: req.user.role !== 'shareholder' && Boolean(await getMeta('company')) }));
  app.post('/api/me/secrets', { preHandler: need() }, async (req) => {
    const b = req.body as any;
    await verify(req.user.id, str(b?.current, '当前登录密码'), 'pw_hash', '当前登录密码');
    if (b.password) await q('UPDATE users SET pw_hash=$2 WHERE id=$1', [req.user.id, await hashSecret(checkPassword(b.password))]);
    if (b.pin) await q('UPDATE users SET pin_hash=$2 WHERE id=$1', [req.user.id, await hashSecret(checkPin(b.pin))]);
    // 改密后其他设备上的登录全部失效
    await q('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [req.user.id, sha(req.cookies[COOKIE] ?? '')]);
    await audit(req.user.id, '修改密码');
    return { ok: true };
  });
}

/** 登录与角色检查。不传角色表示任何已登录用户 */
export const need = (...roles: Role[]) => async (req: FastifyRequest, _r: FastifyReply) => {
  const t = req.cookies[COOKIE];
  const u = t ? await one('SELECT u.id,u.username,u.role,u.display_name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND NOT u.disabled', [sha(t)]) : undefined;
  if (!u) return fail('请先登录', 'UNAUTHENTICATED', 401);
  if (roles.length && !roles.includes(u.role)) return fail('没有执行这一步的权限', 'FORBIDDEN', 403);
  req.user = u as User;
};

type Handler = (req: FastifyRequest<{ Params: any; Body: any; Querystring: any }>) => Promise<unknown>;
export interface ActionOpts {
  pin?: boolean;
  /** 默认只在系统启用后可用。always：启用前后都可用；setup：只在启用前可用 */
  when?: 'live' | 'always' | 'setup';
  /** 结果含一次性机密，不写入幂等记录。重复请求只返回这个替代结果 */
  onceOnly?: object;
}
/** 会改变状态的请求：须带幂等键；签名类操作还须输入交易密码 */
export function action(app: FastifyInstance, url: string, roles: Role[], fn: Handler, opts: ActionOpts = {}) {
  app.post(url, { preHandler: need(...roles) }, async (req: any, reply) => {
    if (opts.when === 'setup') await needSetup(); else if (opts.when !== 'always') await needLive();
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 80) fail('缺少幂等键', 'IDEMPOTENCY_REQUIRED');
    const id = sha(url + '|' + req.url + '|' + key);
    // 返回布尔值而不是 reply:reply 可被 await，会导致重复发送
    const replay = async (): Promise<boolean> => {
      const r = await one('SELECT status, body FROM idempotency WHERE user_id=$1 AND key=$2', [req.user.id, id]);
      if (!r) return false;
      if (!r.status) fail('相同请求正在处理中', 'IN_PROGRESS', 409);
      reply.status(r.status).type('application/json').send(r.body);
      return true;
    };
    if (await replay()) return reply;
    if (opts.pin !== false) await verifyPin(req.user.id, req.body?.pin);
    if (!(await one('INSERT INTO idempotency(user_id,key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING key', [req.user.id, id]))) {
      if (await replay()) return reply;
      fail('相同请求刚刚失败，请重试', 'IN_PROGRESS', 409);
    }
    try {
      const out = JSON.stringify((await fn(req)) ?? { ok: true }, big);
      await q('UPDATE idempotency SET status=200, body=$3 WHERE user_id=$1 AND key=$2', [req.user.id, id, opts.onceOnly ? JSON.stringify(opts.onceOnly) : out]);
      return reply.type('application/json').send(out);
    } catch (e) {
      // 交易已发出但没等到结果：保留幂等键，防止重试造成重复交易
      if (e instanceof AppError && e.code === 'TX_PENDING') {
        await q('UPDATE idempotency SET status=$3, body=$4 WHERE user_id=$1 AND key=$2', [req.user.id, id, e.status, JSON.stringify({ error: e.message, code: e.code })]);
        throw e;
      }
      // 其余失败不占用幂等键：修正后可用同一请求重试
      await q('DELETE FROM idempotency WHERE user_id=$1 AND key=$2', [req.user.id, id]);
      throw e;
    }
  });
}
export const big = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
