// 找回密码和修改密码的检查。只用临时数据库,不需要区块链。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-resets-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
const { buildApp } = await import('../server/main.ts');
const { closeDb, one, openDb, q, setMeta } = await import('../server/db.ts');
const { createUser, resetLogin } = await import('../server/auth.ts');
const { open, seal } = await import('../server/crypto.ts');
const { resetTodos } = await import('../server/resets.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
await openDb(); await setMeta('live', '{}');
const app = await buildApp(), PW = 'demo-password-1', PIN = '604913';
const call = async (method: 'GET' | 'POST', url: string, cookie = '', payload?: object, key: string = randomUUID()) => { const r = await app.inject({ method, url: '/api' + url, payload, headers: { cookie, 'idempotency-key': key } }); return { status: r.statusCode, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0], ...(Array.isArray(r.json()) ? { list: r.json() } : r.json()) }; };
const login = (username: string, password = PW, side = 'portal') => call('POST', '/login', '', { username, password, side });
const staff = async (username: string, role: any) => { await createUser({ username, role, displayName: username, password: PW, pin: PIN }); return (await login(username, PW, 'admin')).cookie; };
const [comp, dir, aud, tres] = [await staff('comp', 'compliance'), await staff('dir', 'director'), await staff('aud', 'auditor'), await staff('tres', 'treasurer')];
let n = 0;
const holder = async (username: string) => {
  const id = await createUser({ username, role: 'shareholder', displayName: username, password: PW, pin: PIN });
  await q("INSERT INTO investors(user_id,member_no,kind,pii_enc,salt,kyc_hash,status) VALUES ($1,$2,'natural',$3,'s','h','approved')", [id, `S-${++n}`, seal(JSON.stringify({ name: `示例${username}`, idNumber: `DEMO-${username}`, contact: `${username}@example.invalid` }))]);
  return id;
};
const ask = (user: number, kind: string, by = comp) => call('POST', '/admin/resets', by, { user, kind, note: '虚构核实记录', pin: PIN });
const review = (id: number, approve = true, by = dir) => call('POST', `/admin/resets/${id}/review`, by, { approve, reason: approve ? undefined : '虚构原因', pin: PIN });
const issue = (id: number, key?: string) => call('POST', `/admin/resets/${id}/issue`, comp, { pin: PIN }, key);

await test('登录密码:两人办理后生成一次性密码,只改登录密码,交易密码不变', async () => {
  const id = await holder('h1'), old = (await login('h1')).cookie, r = await ask(id, 'password'); assert.equal(r.status, 200);
  assert.equal((await issue(r.id)).code, 'CLOSED', '复核前不能生成'); assert.equal((await login('h1')).status, 200, '批准前原密码照常使用');
  assert.equal((await review(r.id)).status, 200); assert.equal((await login('h1')).status, 200);
  const key = randomUUID(), t = await issue(r.id, key); assert.match(t.password, /^([2-9A-HJ-NP-Z]{4}-){3}[2-9A-HJ-NP-Z]{4}$/); assert.equal(t.username, 'h1');
  const hours = (new Date(t.expiresAt).getTime() - Date.now()) / 3_600_000; assert.ok(hours > 23.9 && hours <= 24.01);
  assert.equal((await issue(r.id, key)).password, '', '重复请求不能再看到密码'); assert.equal((await issue(r.id)).code, 'CLOSED');
  assert.equal((await q("SELECT 1 FROM idempotency WHERE body LIKE '%' || $1 || '%'", [t.password])).length, 0);
  assert.equal((await call('GET', '/me', old)).code, 'UNAUTHENTICATED'); assert.equal((await login('h1')).code, 'BAD_LOGIN');
  const { cookie } = await login('h1', t.password); assert.equal((await call('GET', '/me/first', cookie)).pin, false);
  assert.equal((await call('POST', '/me/pin', cookie, { current: PIN, pin: '730518' })).code, 'FIRST_LOGIN');
  assert.equal((await call('POST', '/me/first', cookie, { password: 'brand-new-1', pin: '730518' })).status, 200);
  assert.equal((await call('POST', '/me/pin', cookie, { current: '730518', pin: '730519' })).status, 403, '夹带的交易密码不能生效');
  assert.equal((await call('POST', '/me/pin', cookie, { current: PIN, pin: '730519' })).status, 200); assert.equal((await login('h1', 'brand-new-1')).status, 200);
});
await test('交易密码:批准后由本人用登录密码设置,只能用一次', async () => {
  const id = await holder('h2'), { cookie } = await login('h2'), other = (await login('h2')).cookie, set = (x = {}) => call('POST', '/me/pin-reset', cookie, { current: PW, pin: '730518', ...x });
  assert.equal((await set()).code, 'CLOSED'); const r = await ask(id, 'pin'); assert.equal((await set()).code, 'CLOSED');
  await review(r.id, true, aud); assert.equal((await issue(r.id)).code, 'CLOSED', '交易密码不生成一次性密码');
  assert.equal((await call('GET', '/me/resets', cookie)).list[0].status, 'approved');
  assert.equal((await set({ current: 'wrong-password' })).status, 403); assert.equal((await set({ pin: '123456' })).status, 400);
  assert.equal((await set()).status, 200); assert.equal((await set({ pin: '730520' })).code, 'CLOSED');
  assert.equal((await call('GET', '/me', other)).code, 'UNAUTHENTICATED'); assert.equal((await call('POST', '/me/pin', cookie, { current: '730518', pin: '481516' })).status, 200);
});
await test('权限:合规官不能自己批准,其他岗位不能提交、复核或查看', async () => {
  const id = await holder('h3'); assert.equal((await ask(id, 'password', dir)).code, 'FORBIDDEN'); const r = await ask(id, 'password');
  assert.equal((await review(r.id, true, comp)).code, 'FORBIDDEN'); assert.equal((await review(r.id, true, tres)).code, 'FORBIDDEN'); assert.equal((await call('GET', '/admin/resets', tres)).code, 'FORBIDDEN');
  assert.equal((await call('POST', `/admin/resets/${r.id}/review`, dir, { approve: true })).code, 'PIN_REQUIRED');
  assert.equal((await ask((await one("SELECT id FROM users WHERE username='dir'"))!.id, 'password')).code, 'NOT_FOUND', '不能重置管理人员');
  assert.equal((await ask(id, 'password')).code, 'EXISTS'); assert.equal((await ask(id, 'pin')).status, 200, '两种密码分别申请');
  const view = await call('GET', '/admin/resets', dir), row = view.items.find((x: any) => x.id === r.id); assert.equal(row.contact, 'h3@example.invalid'); assert.deepEqual(view.holders, []); assert.ok(!JSON.stringify(view).includes('DEMO-h3'));
  assert.deepEqual(await resetTodos(), { review: 2, issue: 0 });
  assert.ok(!(await one('SELECT note_enc FROM login_resets WHERE id=$1', [r.id]))!.note_enc.includes('虚构')); assert.equal(open((await one('SELECT note_enc FROM login_resets WHERE id=$1', [r.id]))!.note_enc), '虚构核实记录');
});
await test('驳回、撤回、本人终止和过期都不改变密码', async () => {
  const id = await holder('h4'), { cookie } = await login('h4'), stop = (i: number, c = cookie) => call('POST', `/me/resets/${i}/stop`, c, {});
  const a = await ask(id, 'password'); assert.equal((await call('POST', `/admin/resets/${a.id}/review`, dir, { approve: false, pin: PIN })).status, 400, '驳回须写原因'); await review(a.id, false); assert.equal((await review(a.id)).code, 'CLOSED');
  const b = await ask(id, 'password'); await review(b.id); assert.equal((await call('POST', `/admin/resets/${b.id}/withdraw`, comp, { pin: PIN })).status, 200); assert.equal((await issue(b.id)).code, 'CLOSED');
  const c = await ask(id, 'password'); await review(c.id); await holder('h5'); assert.equal((await stop(c.id, (await login('h5')).cookie)).code, 'CLOSED', '不能终止别人的'); assert.equal((await stop(c.id)).status, 200); assert.equal((await issue(c.id)).code, 'CLOSED');
  const d = await ask(id, 'password'); await review(d.id); await q("UPDATE login_resets SET expires_at=now() - interval '1 minute' WHERE id=$1", [d.id]); assert.equal((await issue(d.id)).code, 'CLOSED');
  const e = await ask(id, 'password'); assert.equal(e.status, 200, '过期后可以重新申请'); await q("UPDATE login_resets SET expires_at=now() - interval '1 minute' WHERE id=$1", [e.id]); assert.equal((await review(e.id)).code, 'CLOSED');
  assert.equal((await login('h4')).status, 200);
});
await test('一次性密码 24 小时后作废;并发生成只成功一次', async () => {
  const id = await holder('h6'), r = await ask(id, 'password'); await review(r.id);
  const xs = await Promise.all([issue(r.id), issue(r.id), issue(r.id)]), ok = xs.filter((x) => x.password); assert.equal(ok.length, 1);
  await q("UPDATE users SET temp_until=now() - interval '1 second' WHERE id=$1", [id]); assert.equal((await login('h6', ok[0].password)).code, 'TEMP_EXPIRED');
});
await test('服务器管理员补发仍要求重设两种密码', async () => {
  const id = await holder('h7'), r = await ask(id, 'password'); await review(r.id); await issue(r.id); await resetLogin('h7', 'from-server-admin', 3);
  const { cookie } = await login('h7', 'from-server-admin'); assert.equal((await call('GET', '/me/first', cookie)).pin, true); assert.equal((await call('POST', '/me/first', cookie, { password: 'brand-new-1' })).status, 400);
});
await test('修改密码:两种分开,各自验证原密码,不能与原密码相同', async () => {
  await holder('h8'); const { cookie } = await login('h8'), other = (await login('h8')).cookie, pw = (b: object) => call('POST', '/me/password', cookie, b), pin = (b: object) => call('POST', '/me/pin', cookie, b);
  assert.equal((await pw({ current: 'wrong-password', password: 'brand-new-1' })).code, 'BAD_SECRET'); assert.equal((await pw({ current: PW, password: PW })).status, 400); assert.equal((await pw({ current: PW, password: 'short' })).status, 400);
  assert.equal((await pin({ current: PW, pin: '730518' })).code, 'BAD_SECRET', '登录密码不能代替原交易密码'); assert.equal((await pin({ current: PIN, pin: PIN })).status, 400); assert.equal((await pin({ current: PIN, pin: '111111' })).status, 400);
  assert.equal((await pw({ current: PW, password: 'brand-new-1' })).status, 200); assert.equal((await call('GET', '/me', other)).code, 'UNAUTHENTICATED'); assert.equal((await call('GET', '/me', cookie)).status, 200);
  assert.equal((await pin({ current: PIN, pin: '730518' })).status, 200);
});
await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n${pass} 项通过,${failed} 项失败`); process.exit(failed ? 1 : 0);
