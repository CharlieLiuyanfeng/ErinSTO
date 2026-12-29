// 证件扫描件和收款银行账号的检查。只用临时数据库,不需要区块链。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-kyc-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
const { buildApp } = await import('../server/main.ts');
const { closeDb, one, openDb, q } = await import('../server/db.ts');
const { createUser } = await import('../server/auth.ts');
const { seal } = await import('../server/crypto.ts');
const { payeeFinder } = await import('../server/kyc.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
await openDb();
const app = await buildApp(), PW = 'demo-password-1', PIN = '604913';
const raw = (method: 'GET' | 'POST', url: string, cookie: string, payload?: object) => app.inject({ method, url: '/api' + url, payload, headers: { cookie, 'idempotency-key': randomUUID() } });
const call = async (method: 'GET' | 'POST', url: string, cookie = '', payload?: object) => { const r = await raw(method, url, cookie, payload); return { status: r.statusCode, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0], body: r.json() }; };
const user = async (username: string, role: any) => { const id = await createUser({ username, role, displayName: username, password: PW, pin: PIN }); return { id, c: (await call('POST', '/login', '', { username, password: PW, side: role === 'shareholder' ? 'portal' : 'admin' })).cookie }; };
const holder = async (n: string, status = 'pending') => {
  const u = await user(n, 'shareholder');
  const r = await one("INSERT INTO investors(user_id,investor_id,member_no,kind,pii_enc,salt,kyc_hash,status) VALUES ($1,$2,$3,'natural',$4,'s','h',$5) RETURNING id", [u.id, '0x' + n, n, seal(JSON.stringify({ name: `示例${n}`, idNumber: 'DEMO', contact: 'x@example.invalid' })), status]);
  return { ...u, ref: r!.id as number };
};
const comp = await user('comp', 'compliance'), others = await Promise.all((['director', 'auditor', 'treasurer', 'treasury_reviewer', 'reconciler', 'nav_submitter', 'nav_reviewer'] as const).map((r) => user('u_' + r, r)));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('虚构证件图片')]), file = (b: Buffer) => ({ content: b.toString('base64') });
const up = (c: string, b: object = {}) => call('POST', '/portal/kyc-files', c, { kind: 'id_front', file: file(PNG), ...b });
const bank = (c: string, number: string, pin = PIN) => call('POST', '/portal/bank', c, { bank: '示例银行示例支行', number, pin });
const review = (id: number, approve: boolean, c = comp.c) => call('POST', `/admin/bank/${id}/review`, c, { approve, reason: '虚构原因', pin: PIN });
const pendingOf = async (ref: number) => (await call('GET', '/admin/kyc', comp.c)).body.find((r: any) => r.id === ref).pending;

await test('扫描件:密文保存,只有合规官能打开,每次打开留记录', async () => {
  const h = await holder('a1'), other = await holder('a2'); assert.equal((await up(h.c)).status, 200);
  const f = (await call('GET', '/portal/kyc', h.c)).body.files[0]; assert.equal(f.kind, 'id_front');
  assert.ok(!Buffer.from((await one('SELECT content FROM kyc_files WHERE id=$1', [f.id]))!.content).includes('虚构证件'));
  for (const c of [...others.map((o) => o.c), h.c, other.c]) { assert.equal((await raw('GET', `/admin/kyc-files/${f.id}`, c)).statusCode, 403); assert.equal((await call('GET', '/admin/kyc', c)).status, 403); }
  assert.equal((await call('GET', '/portal/kyc', other.c)).body.files.length, 0);
  assert.equal((await q("SELECT 1 FROM audit WHERE action='查看证件扫描件'")).length, 0);
  const r = await raw('GET', `/admin/kyc-files/${f.id}`, comp.c); assert.ok(r.rawPayload.equals(PNG)); assert.match(String(r.headers['content-disposition']), /\.png"$/); assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await one("SELECT user_id FROM audit WHERE action='查看证件扫描件'"))!.user_id, comp.id);
});
await test('扫描件:按内容判断类型,限制大小和份数,没有档案的账户不能上传', async () => {
  const h = await holder('b1'), none = await user('b2', 'shareholder');
  assert.match((await up(h.c, { file: file(Buffer.from('<script>')) })).body.error, /JPG、PNG/); assert.equal((await up(h.c, { file: undefined })).status, 400); assert.equal((await up(h.c, { kind: '__proto__' })).status, 400);
  assert.match((await up(h.c, { file: file(Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)])) })).body.error, /10 MB/); assert.equal((await up(none.c)).status, 409);
  const all = await Promise.all(Array.from({ length: 12 }, () => up(h.c))); assert.equal(all.filter((r) => r.status === 200).length, 10);
});
await test('扫描件:本人只能删自己的,准入通过后只有合规官能删,删除须写原因', async () => {
  const h = await holder('c1'), x = await holder('c2'); await up(h.c); await up(h.c); const [f, g] = (await call('GET', '/portal/kyc', h.c)).body.files;
  assert.equal((await call('POST', `/portal/kyc-files/${f.id}/remove`, x.c, {})).status, 404); assert.equal((await call('POST', `/portal/kyc-files/${f.id}/remove`, h.c, {})).status, 200);
  await q("UPDATE investors SET status='approved' WHERE id=$1", [h.ref]); assert.equal((await call('POST', `/portal/kyc-files/${g.id}/remove`, h.c, {})).body.code, 'CLOSED');
  assert.equal((await call('POST', `/admin/kyc-files/${g.id}/remove`, comp.c, { pin: PIN })).status, 400); assert.equal((await call('POST', `/admin/kyc-files/${g.id}/remove`, comp.c, { pin: PIN, reason: '虚构原因' })).status, 200);
  assert.equal((await call('POST', '/admin/kyc-files', comp.c, { investor: h.ref, kind: 'id_back', file: file(PNG) })).status, 200); assert.equal((await call('POST', '/admin/kyc-files', others[0].c, { investor: h.ref, kind: 'id_back', file: file(PNG) })).status, 403);
});
await test('银行账号:合规官核对后才生效,更换时核对前仍用原账号', async () => {
  const h = await holder('d1', 'approved'), pay = async () => (await payeeFinder())({ account: '0xd1', bankAccountId: null, paid: false })?.number ?? null;
  assert.equal((await bank(h.c, '6222000011112222', '000000')).status, 403); assert.equal((await bank(h.c, '12ab')).status, 400);
  assert.equal((await bank(h.c, '6222 0000 1111 2222')).status, 200); assert.equal(await pay(), null);
  const p = await pendingOf(h.ref); assert.equal(p.number, '6222000011112222');
  for (const o of others) assert.equal((await review(p.id, true, o.c)).status, 403);
  assert.equal((await review(p.id, true)).status, 200); assert.equal(await pay(), '6222000011112222'); assert.equal((await review(p.id, true)).body.code, 'CLOSED');
  await bank(h.c, '6222000033334444'); const old = await pendingOf(h.ref); await bank(h.c, '6222000055556666'); assert.equal((await review(old.id, true)).body.code, 'CLOSED', '股东已重新提交,旧的不能再通过');
  const now = await pendingOf(h.ref); assert.equal(now.number, '6222000055556666'); assert.equal(await pay(), '6222000011112222');
  assert.equal((await review(now.id, false)).status, 200); const v = (await call('GET', '/portal/kyc', h.c)).body.bank; assert.equal(v.rejected.reason, '虚构原因'); assert.equal(v.confirmed.number, '**** 2222'); assert.equal(await pay(), '6222000011112222');
  await bank(h.c, '6222000077778888'); await review((await pendingOf(h.ref)).id, true); assert.equal(await pay(), '6222000077778888');
  assert.equal((await payeeFinder())({ account: '0xd1', bankAccountId: p.id, paid: true })!.number, '6222000011112222', '已付款的出金显示付款时的账号');
});
await test('银行账号不以明文出现在数据库和操作记录里', async () => {
  for (const t of ['bank_accounts', 'audit', 'idempotency', 'tx_log', 'kyc_files']) for (const n of ['6222000011112222', '示例银行']) assert.equal((await q(`SELECT 1 FROM ${t} x WHERE x::text LIKE '%' || $1 || '%'`, [n])).length, 0, t);
});
await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n${pass} 项通过,${failed} 项失败`); process.exit(failed ? 1 : 0);
