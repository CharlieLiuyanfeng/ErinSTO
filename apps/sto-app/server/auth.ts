import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/cookie';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { audit, getMeta, one, q, tx, type Q, type Row } from './db.ts';
import { isLive, needLive, needSetup } from './launch.ts';
import { checkSecret, hashSecret, open, seal, sha, token } from './crypto.ts';
import { withWalletSig } from './self-custody.ts';
import type { QrWallet } from './qr-wallet.ts';
import { matchTotp, newTotpSecret, totpQr } from './totp.ts';
import { config } from './config.ts';
import { issueCaptcha, takeCaptcha } from './captcha.ts';
import { AppError, fail } from './errors.ts';

export const ROLES = ['shareholder', 'director', 'compliance', 'nav_submitter', 'nav_reviewer', 'auditor', 'treasurer', 'treasury_reviewer', 'reconciler'] as const;
export type Role = typeof ROLES[number];
export interface User { id: number; username: string; role: Role; display_name: string; /** 还在用一次性密码 */ first: boolean }
declare module 'fastify' { interface FastifyRequest { user: User } }

// __Host- 前缀:浏览器不接受同一主域名下其他网站（如 crm）代设的会话
const COOKIE = config.secureCookie ? '__Host-sto_session' : 'sto_session';
const MAX_FAIL = 5, LOCK_MIN = 15;
/** 股东登录连续错误这么多次后，须填图形验证码；隔一天没有再错就重新计 */
const CAPTCHA_AFTER = 2;

export interface NewUser { username: string; password: string; pin: string; role: Role; displayName: string; privateKey?: Hex; /** 本人硬件钱包的地址，与 privateKey 二选一 */ wallet?: QrWallet; walletActive?: boolean; /** 密码是一次性的：这么多天内有效，首次登录必须更换 */ tempDays?: number }
/** also 与建账户在同一个事务里执行，失败时一起撤销 */
export async function createUser(u: NewUser, also?: (t: Q, id: number) => Promise<void>): Promise<number> {
  const pw = await hashSecret(u.password), pin = await hashSecret(u.pin);
  return tx(async (t) => {
    const [r] = await t.query("INSERT INTO users(username,pw_hash,pin_hash,role,display_name,temp_until) VALUES ($1,$2,$3,$4,$5,now() + $6::int * interval '1 day') ON CONFLICT (username) DO NOTHING RETURNING id",
      [u.username, pw, pin, u.role, u.displayName, u.tempDays ?? null]);
    if (!r) fail('用户名已被使用', 'USERNAME_TAKEN', 409);
    if (u.privateKey) await t.query('INSERT INTO wallets(address,user_id,key_enc,active) VALUES ($1,$2,$3,$4)', [privateKeyToAccount(u.privateKey).address, r.id, seal(u.privateKey), u.walletActive ?? true]);
    if (u.wallet) await t.query('INSERT INTO wallets(address,user_id,path,xfp,active) VALUES ($1,$2,$3,$4,true)', [u.wallet.address, r.id, u.wallet.path, u.wallet.xfp]);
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

/** 换过密码后：解除锁定，退出所有设备 */
export async function clearLogin(t: Q, userId: number): Promise<void> {
  await t.query('UPDATE users SET failures=0, locked_until=NULL WHERE id=$1', [userId]);
  await t.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
}
/** 给账户换一次性密码，供本人忘记密码或丢失验证器时使用。同时清除双重验证并退出所有设备 */
export async function resetLogin(username: string, password: string, tempDays: number): Promise<void> {
  const [pw, pin] = [await hashSecret(password), await hashSecret(token())];
  const u = await one("UPDATE users SET pw_hash=$2, pin_hash=$3, temp_until=now() + $4::int * interval '1 day', temp_keep_pin=false, totp_enc=NULL, totp_new_enc=NULL WHERE username=$1 AND NOT disabled RETURNING id", [username, pw, pin, tempDays]);
  if (!u) fail('用户名不存在', 'NOT_FOUND', 404);
  await clearLogin({ query: q }, u!.id);
  await forgetFailures(username);
  await audit(null, '重置登录', { username });
}

/** 密码、交易密码和动态验证码共用失败计数，连续错误即锁定 */
async function attempt(userId: number): Promise<Row> {
  // 先占一次失败名额再校验，避免并发请求绕过次数限制
  const u = await one(`UPDATE users SET failures = CASE WHEN locked_until < now() THEN 1 ELSE failures+1 END,
      locked_until = CASE WHEN locked_until < now() THEN NULL WHEN failures+1 > $2 THEN coalesce(locked_until, now() + interval '${LOCK_MIN} minutes') ELSE locked_until END
    WHERE id=$1 RETURNING *`, [userId, MAX_FAIL]);
  if (!u || u.locked_until) fail(`错误次数过多，账户已锁定，请 ${LOCK_MIN} 分钟后再试`, 'LOCKED', 429);
  return u!;
}
const passed = (userId: number) => q('UPDATE users SET failures=0, locked_until=NULL WHERE id=$1', [userId]);
export async function verify(userId: number, secret: string, field: 'pw_hash' | 'pin_hash', label: string): Promise<void> {
  if (!(await checkSecret(secret, (await attempt(userId))[field]))) fail(`${label}不正确`, 'BAD_SECRET', 403);
  await passed(userId);
}
/** 登录密码加动态验证码。密码对但没填验证码时退回这一次计数，不清零，避免借此无限试验证码 */
async function verifyLogin(u: Row, password: string, code: unknown): Promise<void> {
  if (!(await checkSecret(password, (await attempt(u.id)).pw_hash))) fail('密码不正确', 'BAD_SECRET', 403);
  if (u.temp_until && new Date(u.temp_until) < new Date()) fail('一次性密码已过期，请联系公司重新办理', 'TEMP_EXPIRED', 403);
  if (u.totp_enc) {
    if (!code) { await q('UPDATE users SET failures=greatest(failures-1,0) WHERE id=$1', [u.id]); fail('请输入验证器上的 6 位动态验证码', 'TOTP_REQUIRED', 401); }
    const step = matchTotp(open(u.totp_enc), String(code));
    if (!step || !(await one('UPDATE users SET totp_step=$2 WHERE id=$1 AND totp_step<$2 RETURNING id', [u.id, step]))) fail('动态验证码不正确或已用过，请等下一个', 'BAD_TOTP', 401);
  }
  await passed(u.id);
}
export const verifyPin = (userId: number, pin: unknown) =>
  typeof pin === 'string' && pin ? verify(userId, pin, 'pin_hash', '交易密码') : fail('请输入交易密码', 'PIN_REQUIRED', 403);

export const str = (v: unknown, label: string, max = 200): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) fail(`请填写${label}`);
  if (s.length > max) fail(`${label}过长`);
  return s;
};
export const checkPassword = (p: string, role: Role = 'shareholder') => { const n = role === 'shareholder' ? 8 : 12; if (p.length < n) fail(`登录密码至少 ${n} 位`); return p; };
export const checkPin = (p: string) => { if (!/^\d{6}$/.test(p)) fail('交易密码须为 6 位数字'); return p; };
/** 用户自己改交易密码时用，另外拒绝过于简单的 */
export const strongPin = (p: string) => { if (/^(\d)\1{5}$/.test(checkPin(p)) || '0123456789 9876543210'.includes(p)) fail('交易密码过于简单，请不要用连续或相同的数字'); return p; };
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
    try { await verifyLogin(u, password, b.totp); } catch (e) {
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
    reply.clearCookie(COOKIE, { path: '/', secure: config.secureCookie });
    return { ok: true };
  });
  app.get('/api/status', async () => ({ live: await isLive(), notice: config.notice }));
  // 首次登录：设自己的密码和交易密码，管理人员还须绑定验证器
  const needsTotp = (r: Role) => r !== 'shareholder';
  app.get('/api/me/first', { preHandler: need() }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const u = (await one('SELECT temp_until, temp_keep_pin, totp_new_enc FROM users WHERE id=$1', [req.user.id]))!;
    if (!u.temp_until) fail('账户已经开通', 'NOT_FIRST', 409);
    if (!needsTotp(req.user.role)) return { totp: null, pin: !u.temp_keep_pin };
    if (!u.totp_new_enc) u.totp_new_enc = (await one('UPDATE users SET totp_new_enc=coalesce(totp_new_enc,$2) WHERE id=$1 RETURNING totp_new_enc', [req.user.id, seal(newTotpSecret())]))!.totp_new_enc;
    const secret = open(u.totp_new_enc);
    return { totp: { secret, qr: totpQr(req.user.username, secret) }, pin: !u.temp_keep_pin };
  });
  app.post('/api/me/first', { preHandler: need() }, async (req) => {
    const b = req.body as any, me = req.user;
    const u = (await one('SELECT * FROM users WHERE id=$1', [me.id]))!;
    if (!u.temp_until) fail('账户已经开通', 'NOT_FIRST', 409);
    const password = checkPassword(str(b?.password, '新登录密码'), me.role), pin = u.temp_keep_pin ? null : strongPin(str(b.pin, '新交易密码'));
    if (await checkSecret(password, u.pw_hash)) fail('新密码不能与一次性密码相同');
    let step = 0;
    if (needsTotp(me.role)) {
      if (!u.totp_new_enc) fail('请先用验证器扫描二维码');
      step = matchTotp(open(u.totp_new_enc), str(b.code, '动态验证码')) || fail('动态验证码不正确，请核对手机时间后重试', 'BAD_TOTP', 403);
    }
    const [pw, ph] = [await hashSecret(password), pin && await hashSecret(pin)];
    await q('UPDATE users SET pw_hash=$2, pin_hash=coalesce($3,pin_hash), temp_keep_pin=false, totp_enc=totp_new_enc, totp_new_enc=NULL, totp_step=$4, temp_until=NULL, failures=0, locked_until=NULL WHERE id=$1 AND temp_until IS NOT NULL', [me.id, pw, ph, step]);
    await dropOthers(req);
    await audit(me.id, pin ? '开通账户' : '重置登录密码');
    return { ok: true };
  });
  app.get('/api/me', { preHandler: need() }, async (req) => ({ username: req.user.username, role: req.user.role, displayName: req.user.display_name, live: await isLive(), notice: config.notice, first: req.user.first, setup: req.user.role !== 'shareholder' && Boolean(await getMeta('company')) }));
  app.post('/api/me/password', { preHandler: need() }, async (req) => {
    const b = req.body as any, current = str(b?.current, '原登录密码'), password = checkPassword(str(b.password, '新登录密码'), req.user.role);
    await verify(req.user.id, current, 'pw_hash', '原登录密码');
    if (password === current) fail('新密码不能与原密码相同');
    await q('UPDATE users SET pw_hash=$2 WHERE id=$1', [req.user.id, await hashSecret(password)]);
    await dropOthers(req);
    await audit(req.user.id, '修改登录密码');
    return { ok: true };
  });
  app.post('/api/me/pin', { preHandler: need() }, async (req) => {
    const b = req.body as any, current = str(b?.current, '原交易密码'), pin = strongPin(str(b.pin, '新交易密码'));
    await verify(req.user.id, current, 'pin_hash', '原交易密码');
    if (pin === current) fail('新密码不能与原密码相同');
    await q('UPDATE users SET pin_hash=$2 WHERE id=$1', [req.user.id, await hashSecret(pin)]);
    await dropOthers(req);
    await audit(req.user.id, '修改交易密码');
    return { ok: true };
  });
}

/** 改密后其他设备上的登录全部失效 */
export const dropOthers = (req: FastifyRequest) => q('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [req.user.id, sha(req.cookies[COOKIE] ?? '')]);

/** 登录与角色检查。不传角色表示任何已登录用户 */
export const need = (...roles: Role[]) => async (req: FastifyRequest, _r: FastifyReply) => {
  const t = req.cookies[COOKIE];
  const u = t ? await one('SELECT u.id,u.username,u.role,u.display_name,u.temp_until IS NOT NULL AS first FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND NOT u.disabled', [sha(t)]) : undefined;
  if (!u) return fail('请先登录', 'UNAUTHENTICATED', 401);
  if (u.first && !['/api/me', '/api/me/first'].includes(req.routeOptions.url ?? '')) return fail('请先设置自己的密码', 'FIRST_LOGIN', 403);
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
      const out = JSON.stringify((await withWalletSig(req.body?.walletSig, () => fn(req))) ?? { ok: true }, big);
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
