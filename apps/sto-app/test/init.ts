// 系统初始化流程。需要一条本地链和一套新部署、还没有发行过的合约。使用临时数据库,不影响 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-init-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
const { boot, buildApp } = await import('../server/main.ts');
const { createStaff } = await import('../scripts/staff.ts');
const { DEMO_COMPANY } = await import('../scripts/seed.ts');
const { closeDb, one, q } = await import('../server/db.ts');
const { startKeeper } = await import('../server/keeper.ts');
const { config, ROOT } = await import('../server/config.ts');
const { Client, PASSWORD, PIN, Refused, until } = await import('../scripts/client.ts');
if (process.env.SELF_CUSTODY === '1') { const { Device } = await import('./device.ts'), d = new Device(); Client.device = (ask) => d.sign(ask.frames); } // 董事和审计机构用模拟的硬件钱包签名
const { checkRoster, parseSheet, readRoster, validCreditCode, validResidentId } = await import('../shared/roster.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { const t = Date.now(); try { await f(); pass++; console.log(`  通过 ${name}(${Date.now() - t} ms)`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
const refused = async (p: Promise<unknown>, code: string, text?: RegExp) => {
  try { await p; } catch (e) { if (!(e instanceof Refused)) throw e; assert.equal(e.code, code, e.message); if (text) assert.match(e.message, text); return; }
  assert.fail('应当被拒绝,但成功了:' + code);
};
const asset = (n: string) => new Blob([fs.readFileSync(path.join(ROOT, 'assets', n))]);
const TOTAL = 10_000_000n;

await test('Excel:模板为空,示例名册可读,合计 10,000,000 枚', async () => {
  const t = await readRoster(asset('roster-template.xlsx')); assert.deepEqual(t, { rows: [], problems: [] });
  const d = await readRoster(asset('roster-demo.xlsx')); assert.equal(d.rows.length, 12); assert.deepEqual(d.problems, []); assert.deepEqual(checkRoster(d.rows, TOTAL), []);
});
await test('名册检查:超过 50 人、合计不符、证件重复、校验码、缺项都能查出', async () => {
  const row = (i: number, x = {}) => ({ kind: 'natural' as const, name: `甲${i}`, idNumber: `DEMO-${i + 100}`, contact: 'a', beneficialOwner: '', shares: '1', ...x });
  const many = (n: number) => Array.from({ length: n }, (_, i) => row(i));
  assert.deepEqual(checkRoster(many(50), 50n), []); assert.match(checkRoster(many(51), 51n).join(), /超过 50 人/);
  assert.match(checkRoster(many(2), 3n).join(), /少 1 枚/); assert.match(checkRoster([row(1), row(2, { idNumber: ' demo-101 ' })], 2n).join(), /重复/);
  assert.match(checkRoster([row(1, { kind: 'corporate' })], 1n).join(), /实际控制人/); assert.match(checkRoster([row(1, { shares: '0' })], 0n).join(), /大于 0/);
  assert.equal(validResidentId('11010519491231002X'), true); assert.equal(validResidentId('110105194912310021'), false); assert.match(checkRoster([row(1, { idNumber: '110105194912310021' })], 1n).join(), /校验码/);
  assert.equal(validCreditCode(DEMO_COMPANY.creditCode), true); assert.equal(validCreditCode('91000000MA00000001'), false);
  const head = ['持股数量（枚）', '类型', '姓名或企业全称', '证件号码', '联系方式', '实际控制人（法人必填）'];
  const p = parseSheet([head, [{ num: '5' }, '自然人', '乙', { num: '1.1010519491231E+17' }, 'x', null], [null, null, null, null, null, null]]); assert.equal(p.rows.length, 1); assert.equal(p.rows[0].shares, '5'); assert.match(p.problems.join(), /存成了数字/);
  assert.match(parseSheet([['姓名']]).problems.join(), /表头/);
});

await boot(); await createStaff(() => {});
const app = await buildApp(), stop = startKeeper(JSON.parse(fs.readFileSync(config.keysFile, 'utf8')).service, 1, () => {});
const as = (n: string) => new Client(app, n).login();
const [d1, d2, d3, comp, tr, sub, aud, rev] = await Promise.all(['director1', 'director2', 'director3', 'compliance', 'treasurer', 'navsubmit', 'auditor', 'navreview'].map(as));
const state = (c = d1) => c.get('/admin/init'), anon = new Client(app, 'anon');
const info = { ...DEMO_COMPANY, registeredCapital: '10000000', totalShares: '10,000,000'.replaceAll(',', ''), issuePrice: '1.00' };
const demo = (await readRoster(asset('roster-demo.xlsx'))).rows.slice(0, 3).map((r, i) => ({ ...r, shares: ['6000000', '3000000', '1000000'][i] }));
const open = (code: string, i: number, x: object = {}) => anon.post('/activate', { code, idTail: demo[i].idNumber.slice(-4), noProxy: true, username: `h${i}00`, password: PASSWORD, pin: PIN, ...x });
let codes: any[] = [], first = 'h000';

await test('启用前:注册、入金、一般提案都关闭,初始化各步按岗位限制', async () => {
  assert.equal((await state()).live, false);
  await refused(anon.post('/register', { username: 'someone', password: PASSWORD, pin: PIN }), 'NOT_LIVE');
  await refused(tr.post('/admin/deposits', { amount: '1', payer: 'x', bankRef: 'x' }), 'NOT_LIVE'); await refused(d1.post('/admin/proposals', { kind: 'band', bps: 500 }), 'NOT_LIVE');
  await refused(comp.post('/admin/init/company', info), 'FORBIDDEN'); await refused(d1.post('/admin/init/codes'), 'FORBIDDEN'); await refused(comp.post('/admin/init/live'), 'FORBIDDEN'); await refused(anon.get('/admin/init'), 'UNAUTHENTICATED');
  await refused(d1.post('/admin/init/live'), 'NOT_READY'); await refused(d1.post('/admin/init/roster', { rows: demo }), 'NO_COMPANY');
  await refused(sub.post('/admin/nav', { period: 'x' }), 'GENESIS_NOT_DONE');
});
await test('公司资料:信用代码须正确,保存后可以更正', async () => {
  await refused(d1.post('/admin/init/company', { ...info, creditCode: '91000000MA00000001' }), 'BAD_REQUEST', /信用代码/); await refused(d1.post('/admin/init/company', { ...info, pin: '000000' }), 'BAD_SECRET');
  await d1.post('/admin/init/company', { ...info, totalShares: '9' }); await d1.post('/admin/init/company', info);
  const s = await state(); assert.equal(s.company.totalShares, '10000000'); assert.equal(s.company.issuePrice, '100'); assert.equal(s.steps.company, true); assert.equal(s.steps.roster, false);
});
await test('名册:后端自己再查一遍;完整证件号只给合规官;数据库里没有明文', async () => {
  await refused(d1.post('/admin/init/roster', { rows: demo.slice(1) }), 'BAD_ROSTER', /不一致/); await refused(d1.post('/admin/init/roster', { rows: [demo[0], demo[0]] }), 'BAD_ROSTER', /重复/);
  await d1.post('/admin/init/roster', { rows: demo }); assert.equal((await state()).steps.roster, true);
  assert.match((await state()).roster[0].idNumber, /^\*{4}.{4}$/); assert.equal((await state()).roster[0].contact, undefined); assert.equal((await state(comp)).roster[0].idNumber, demo[0].idNumber);
  assert.ok(!JSON.stringify(await q('SELECT * FROM init_roster')).includes(demo[1].name)); await refused(d1.post('/admin/init/genesis', { evidenceHash: await d1.doc('a.txt', '虚构') }), 'WAITING');
});
await test('激活码:一次性,须核对证件后四位,重发后旧码失效,错 5 次作废,不留明文', async () => {
  const old = (await comp.post('/admin/init/codes', {}, 'codes-key-1')).codes; assert.equal(old.length, 3);
  assert.deepEqual((await comp.post('/admin/init/codes', {}, 'codes-key-1')).codes, []); assert.ok(!JSON.stringify([await q('SELECT * FROM idempotency'), await q('SELECT * FROM init_roster'), await q('SELECT * FROM audit')]).includes(old[0].code));
  codes = (await comp.post('/admin/init/codes')).codes; await refused(open(old[0].code, 0), 'BAD_CODE');
  await refused(open(codes[0].code, 0, { noProxy: false }), 'BAD_REQUEST'); await refused(open(codes[0].code, 0, { username: 'director1' }), 'USERNAME_TAKEN');
  for (let i = 0; i < 5; i++) await refused(open(codes[0].code, 0, { idTail: '0000' }), 'BAD_CODE');
  await refused(open(codes[0].code, 0), 'BAD_CODE'); assert.equal((await state()).roster[0].status, 'expired');
  codes[0] = (await comp.post('/admin/init/codes', { id: (await state()).roster[0].id })).codes[0];
  const twice = await Promise.allSettled([open(codes[0].code.toLowerCase().replaceAll('-', ' '), 0), open(codes[0].code, 0, { username: 'other' })]); assert.equal(twice.filter((r) => r.status === 'fulfilled').length, 1); if (twice[0].status === 'rejected') first = 'other';
  await open(codes[1].code, 1); assert.equal((await state()).counts.activated, 2); assert.equal(await one("SELECT count(*)::int n FROM users WHERE role='shareholder'").then((r) => r!.n), 2);
  await q("UPDATE init_roster SET code_expires_at = now() - interval '1 second' WHERE user_id IS NULL"); await refused(open(codes[2].code, 2), 'BAD_CODE');
});
await test('股东启用前只能看本人登记情况;合规官拒绝后重新导入可再核对', async () => {
  const h = await as('h100'), me = await h.get('/portal/init'); assert.equal(me.shares, '3000000'); assert.equal(me.person.name, demo[1].name); assert.equal(me.live, false);
  await refused(h.post('/portal/application', { kind: 'natural', name: '别人' }), 'NOT_LIVE'); await refused(h.get('/admin/init'), 'FORBIDDEN');
  const r = (await state()).roster[1]; await comp.post(`/admin/investors/${r.investorRef}/reject`, { reason: '联系方式有误' });
  demo[1] = { ...demo[1], contact: 'new@example.invalid' }; await d1.post('/admin/init/roster', { rows: demo });
  const s = await state(comp); assert.equal(s.roster[1].status, 'pending'); assert.equal(s.roster[1].contact, 'new@example.invalid'); assert.equal((await h.get('/portal/init')).person.contact, 'new@example.invalid');
});
await test('核对后:资料锁定,持股数量仍可更正;移除后又加回的人不用重新开通', async () => {
  codes = (await comp.post('/admin/init/codes')).codes; assert.equal(codes.length, 1); await open(codes[0].code, 2);
  for (const r of (await state()).roster) await comp.post(`/admin/investors/${r.investorRef}/approve`);
  await refused(d1.post('/admin/init/roster', { rows: [{ ...demo[0], name: '改名' }, ...demo.slice(1)] }), 'REGISTERED');
  await d1.post('/admin/init/roster', { rows: [{ ...demo[0], shares: '9000000' }, demo[2]] }); assert.equal((await state()).steps.accounts, true);
  await d1.post('/admin/init/roster', { rows: demo }); const s = await state(); assert.equal(s.steps.accounts, true); assert.equal(s.counts.approved, 3);
});
await test('初始发行:3 名董事签署才执行;签署中资料锁定;只能发行一次', async () => {
  const ev = await d1.doc('章程.txt', '虚构章程'), draft = await d1.post('/admin/init/genesis', { evidenceHash: ev });
  assert.ok(!Buffer.from((await one('SELECT content FROM documents WHERE hash=$1', [ev]))!.content).includes('虚构章程')); assert.equal((await d2.req('GET', '/docs/' + ev)).text, '虚构章程');
  await refused(d1.post('/admin/init/roster', { rows: demo }), 'LOCKED_BY_PROPOSAL'); await refused(d1.post('/admin/init/company', info), 'LOCKED_BY_PROPOSAL'); await refused(d2.post('/admin/init/genesis', { evidenceHash: ev }), 'DUPLICATE_PROPOSAL');
  await d1.post(`/admin/proposals/${draft.id}/sign`); await d1.post(`/admin/proposals/${draft.id}/cancel`); await d1.post('/admin/init/roster', { rows: demo });
  const { id } = await d1.post('/admin/init/genesis', { evidenceHash: ev }), seen = (await d2.get('/admin/proposals')).items.find((p: any) => p.id === id);
  assert.equal(seen.detail.lines.length, 3); assert.match(seen.detail.lines[0], /6,000,000 枚，60\.00%/); assert.ok(!JSON.stringify(await q('SELECT * FROM gov_proposals')).includes(demo[1].name));
  await d1.post(`/admin/proposals/${id}/sign`); await d2.post(`/admin/proposals/${id}/sign`); assert.equal((await state()).steps.genesis, false);
  assert.equal((await d3.post(`/admin/proposals/${id}/sign`)).executed, true); assert.equal((await state()).market.supply, '10000000');
  await refused(d1.post('/admin/init/genesis', { evidenceHash: ev }), 'GENESIS_DONE'); await refused(d1.post('/admin/init/roster', { rows: demo }), 'GENESIS_DONE'); await refused(d1.post('/admin/init/company', info), 'GENESIS_DONE');
  const reg = await comp.get('/admin/register'); assert.deepEqual(reg.rows.map((r: any) => r.balance), ['6000000', '3000000', '1000000']);
});
await test('首个净值:每枚 1.00 元;生效前后股东都不能交易,启用后才行', async () => {
  await refused(d1.post('/admin/init/live'), 'NOT_READY', /净值/);
  const x = await sub.post('/admin/nav', { period: '示例期间', reportHash: await sub.doc('报告.txt', '虚构报告'), cutoffAt: (await state()).market.now - 86400, navTotal: '10000000.00' });
  await aud.post(`/admin/nav/${x.id}/sign`); await sub.post(`/admin/nav/${x.id}/submit`); await rev.post(`/admin/nav/${x.id}/review`, { approve: true, navTotal: '10000000.00' });
  await until('净值生效', async () => (await state()).steps.nav); const m = (await state()).market; assert.equal(m.price.navPerToken, '1000000'); assert.equal(m.price.minPrice, '70'); assert.equal(m.price.maxPrice, '130');
  await refused((await as(first)).post('/portal/orders', { amount: '1', price: '1', days: 7 }), 'NOT_LIVE');
});
await test('启用:3 名董事签署后开放,初始化永久关闭', async () => {
  assert.ok((await state()).checks.every((c: any) => c.ok)); await refused(comp.post('/admin/init/live'), 'FORBIDDEN');
  assert.deepEqual(await d1.post('/admin/init/live').then((r) => [r.live, r.signed, r.threshold]), [false, 1, 3]); assert.equal((await d1.post('/admin/init/live')).signed, 1, '同一人重复签署只算一次');
  await q("INSERT INTO launch_signatures SELECT signer, message || 'x', user_id, signature FROM launch_signatures"); assert.equal((await d2.post('/admin/init/live')).signed, 2, '内容不同的签名不计数');
  let s = await state(); assert.equal(s.live, false); assert.equal(s.launch.mine, true); assert.equal((await state(d3)).launch.mine, false); await refused(anon.post('/register', { username: 'early', password: PASSWORD, pin: PIN }), 'NOT_LIVE');
  await q("UPDATE users SET disabled=true WHERE username='director2'"); assert.equal((await state()).launch.signed.length, 1, '停用账户的签名不计数'); await q("UPDATE users SET disabled=false WHERE username='director2'");
  assert.equal((await d3.post('/admin/init/live')).live, true); s = await state(); assert.equal(s.launch.signed.length, 3);
  for (const [u, b] of [['company', info], ['roster', { rows: demo }], ['genesis', {}], ['live', {}]] as const) await refused(d1.post('/admin/init/' + u, b), 'SETUP_CLOSED'); await refused(comp.post('/admin/init/codes'), 'SETUP_CLOSED'); await refused(open(codes[0].code, 2), 'SETUP_CLOSED');
  await anon.post('/register', { username: 'someone', password: PASSWORD, pin: PIN }); await (await as(first)).post('/portal/orders', { amount: '100', price: '1.05', days: 7 });
  assert.equal((await state()).live, true);
});

stop(); await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n通过 ${pass} 项,失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
