import type { FastifyInstance } from 'fastify';
import { action, checkPassword, clearLogin, dropOthers, forgetFailures, need, str, strongPin, verify, type Role, type User } from './auth.ts';
import { audit, one, q, tx } from './db.ts';
import { hashSecret, open, seal } from './crypto.ts';
import { fail } from './errors.ts';
import { newCode } from './init.ts';
import { intId } from './routes-portal.ts';
import { toPerson } from './views.ts';

/**
 * 股东忘记密码。合规官核实身份后提交，董事或审计机构另行核实后批准，一个人不能单独完成。
 * 登录密码：批准后由合规官生成一次性密码转交本人，交易密码不变，所以拿到一次性密码的人不能签名。
 * 交易密码：批准后由本人登录门户自己设置，不经任何人转交。
 * 管理人员的密码不走这里，由服务器管理员补发（scripts/reset-login.ts），否则合规官能借此取得其他岗位的账户。
 */
const PENDING_DAYS = 7, APPROVED_DAYS = 3, TEMP_HOURS = 24;
const REVIEWERS: Role[] = ['director', 'auditor'];
const LABEL: Record<string, string> = { password: '登录密码', pin: '交易密码' };
const expire = () => q("UPDATE login_resets SET status='expired' WHERE status IN ('pending','approved') AND expires_at <= now()");
const closed = () => fail('这份申请已处理或已过期', 'CLOSED', 409);

/** 待办数量 */
export async function resetTodos(): Promise<{ review: number; issue: number }> {
  const r = await one("SELECT count(*) FILTER (WHERE status='pending')::int AS review, count(*) FILTER (WHERE status='approved' AND kind='password')::int AS issue FROM login_resets WHERE expires_at > now()");
  return { review: r!.review, issue: r!.issue };
}

export function resetRoutes(app: FastifyInstance) {
  const post = (url: string, roles: Role[], fn: (u: User, b: any, id: number) => Promise<unknown>, onceOnly?: object) =>
    action(app, '/api/admin/resets' + url, roles, (req) => fn(req.user, req.body ?? {}, (req.params as any).id ? intId((req.params as any).id) : 0), { when: 'always', onceOnly });

  app.get('/api/admin/resets', { preHandler: need('compliance', ...REVIEWERS) }, async (req) => {
    await expire();
    const [rows, holders] = await Promise.all([
      q('SELECT r.*, a.display_name AS by, b.display_name AS reviewer, u.username FROM login_resets r JOIN users u ON u.id=r.user_id JOIN users a ON a.id=r.requested_by LEFT JOIN users b ON b.id=r.reviewed_by ORDER BY r.id DESC LIMIT 200'),
      q("SELECT i.*, u.username FROM investors i JOIN users u ON u.id=i.user_id WHERE NOT u.disabled ORDER BY i.id")]);
    const people = new Map(holders.map((h) => [h.user_id, toPerson(h)]));
    return {
      items: rows.map((r) => { const p = people.get(r.user_id); return { id: r.id, kind: r.kind, name: `${p?.memberNo ?? ''} ${p?.pii.name ?? ''}`.trim(), username: r.username, note: open(r.note_enc), status: r.status, reason: r.reason, by: r.by, reviewer: r.reviewer, createdAt: r.created_at, expiresAt: r.expires_at,
        // 复核人要用登记的联系方式自己联系股东，所以只在待复核时提供
        contact: r.status === 'pending' ? p?.pii.contact ?? null : null }; }),
      holders: req.user.role === 'compliance' ? holders.map((h) => { const p = people.get(h.user_id)!; return { id: h.user_id, name: `${p.memberNo} ${p.pii.name}（${h.username}）`.trim() }; }) : [],
    };
  });

  post('', ['compliance'], async (u, b) => {
    const kind = LABEL[b.kind] ? b.kind as string : fail('请选择要重置的密码'), note = str(b.note, '核实身份的方式', 500);
    const t = (await one("SELECT u.id FROM users u JOIN investors i ON i.user_id=u.id WHERE u.id=$1 AND u.role='shareholder' AND NOT u.disabled", [intId(b.user)])) ?? fail('股东账户不存在', 'NOT_FOUND', 404);
    await expire();
    const r = (await one(`INSERT INTO login_resets(user_id,kind,note_enc,status,requested_by,expires_at) VALUES ($1,$2,$3,'pending',$4,now() + interval '${PENDING_DAYS} days') ON CONFLICT DO NOTHING RETURNING id`, [t.id, kind, seal(note), u.id]))
      ?? fail(`这名股东已有一份重置${LABEL[kind]}的申请在处理中`, 'EXISTS', 409);
    await audit(u.id, `申请重置股东${LABEL[kind]}`, { id: r.id });
    return { id: r.id };
  });
  post('/:id/review', REVIEWERS, async (u, b, id) => {
    if (typeof b.approve !== 'boolean') fail('请选择批准或驳回');
    const reason = b.approve ? null : str(b.reason, '驳回原因', 300);
    const r = (await one(`UPDATE login_resets SET status=$2, reason=$3, reviewed_by=$4, reviewed_at=now(), expires_at=CASE WHEN $2='approved' THEN now() + interval '${APPROVED_DAYS} days' ELSE expires_at END
      WHERE id=$1 AND status='pending' AND expires_at > now() AND requested_by<>$4 RETURNING kind`, [id, b.approve ? 'approved' : 'rejected', reason, u.id])) ?? closed();
    await audit(u.id, `${b.approve ? '批准' : '驳回'}重置股东${LABEL[r.kind]}`, { id });
  });
  post('/:id/withdraw', ['compliance'], async (u, _b, id) => {
    const r = (await one("UPDATE login_resets SET status='withdrawn' WHERE id=$1 AND status IN ('pending','approved') RETURNING kind", [id])) ?? closed();
    await audit(u.id, `撤回重置股东${LABEL[r.kind]}`, { id });
  });
  post('/:id/issue', ['compliance'], async (u, _b, id) => {
    const password = newCode(), hash = await hashSecret(password);
    const x = await tx(async (t) => {
      const [r] = await t.query("UPDATE login_resets SET status='done', done_at=now() WHERE id=$1 AND kind='password' AND status='approved' AND expires_at > now() RETURNING user_id", [id]);
      if (!r) return closed();
      const [v] = await t.query(`UPDATE users SET pw_hash=$2, temp_until=now() + interval '${TEMP_HOURS} hours', temp_keep_pin=true WHERE id=$1 AND NOT disabled RETURNING username, temp_until`, [r.user_id, hash]);
      if (!v) return fail('股东账户不存在', 'NOT_FOUND', 404);
      await clearLogin(t, r.user_id);
      return v;
    });
    await forgetFailures(x.username);
    await audit(u.id, '生成股东一次性密码', { id });
    return { username: x.username, password, expiresAt: new Date(x.temp_until).toISOString() };
  }, { username: '', password: '', expiresAt: null });

  // ---------- 股东本人 ----------
  const mine = { preHandler: need('shareholder') };
  app.get('/api/me/resets', mine, async (req) => {
    await expire();
    return (await q("SELECT id, kind, status, created_at, expires_at FROM login_resets WHERE user_id=$1 AND status IN ('pending','approved') ORDER BY id", [req.user.id]))
      .map((r) => ({ id: r.id, kind: r.kind, status: r.status, createdAt: r.created_at, expiresAt: r.expires_at }));
  });
  // 不要求交易密码：本人可能正好忘了。终止申请不会造成损失
  app.post('/api/me/resets/:id/stop', mine, async (req: any) => {
    const r = (await one("UPDATE login_resets SET status='stopped' WHERE id=$1 AND user_id=$2 AND status IN ('pending','approved') RETURNING kind", [intId(req.params.id), req.user.id])) ?? closed();
    await audit(req.user.id, `终止重置${LABEL[r.kind]}`, { id: Number(req.params.id) });
    return { ok: true };
  });
  app.post('/api/me/pin-reset', mine, async (req) => {
    const b = req.body as any, pin = strongPin(str(b?.pin, '新交易密码'));
    await verify(req.user.id, str(b.current, '登录密码'), 'pw_hash', '登录密码');
    const hash = await hashSecret(pin);
    await tx(async (t) => {
      const [r] = await t.query("UPDATE login_resets SET status='done', done_at=now() WHERE user_id=$1 AND kind='pin' AND status='approved' AND expires_at > now() RETURNING id", [req.user.id]);
      if (!r) fail('没有已批准的重置申请，或已过期。请联系公司合规官', 'CLOSED', 409);
      await t.query('UPDATE users SET pin_hash=$2 WHERE id=$1', [req.user.id, hash]);
    });
    await dropOthers(req);
    await audit(req.user.id, '重置交易密码');
    return { ok: true };
  });
}
