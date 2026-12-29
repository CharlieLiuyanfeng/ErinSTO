// 全流程联调:需要一条本地链和一套新部署的合约。使用临时数据库,不影响 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-e2e-'));
if (process.env.E2E_DATABASE_URL) process.env.DATABASE_URL = process.env.E2E_DATABASE_URL; else process.env.DATABASE_URL = ''; // 必须是空的测试库
process.env.SEED_HOLDERS ??= '6';
const { boot, buildApp } = await import('../server/main.ts');
const { seed } = await import('../scripts/seed.ts');
const { propose } = await import('../server/gov.ts');
const { closeDb, q } = await import('../server/db.ts');
const { syncEvents } = await import('../server/indexer.ts');
const { startKeeper } = await import('../server/keeper.ts');
const { config } = await import('../server/config.ts');
const { assembly } = await import('./assembly.ts');
const { Client, Refused, until, PASSWORD } = await import('../scripts/client.ts');
if (process.env.SELF_CUSTODY === '1') { const { Device } = await import('./device.ts'), d = new Device(); Client.device = (ask) => d.sign(ask.frames); } // 董事和审计机构用模拟的硬件钱包签名

let pass = 0; const failed: string[] = [];
const only = process.env.ONLY;
const test = async (name: string, f: () => Promise<void>) => {
  if (only && !new RegExp(only).test(name)) return;
  const t = Date.now();
  try { await f(); pass++; console.log(`  通过 ${name}(${Date.now() - t} ms)`); } catch (e: any) { failed.push(name); console.log(`  失败 ${name}\n    ${e.stack}`); }
};
const refused = async (p: Promise<unknown>, code: string | RegExp) => {
  try { await p; } catch (e) { if (!(e instanceof Refused)) throw e; assert.match(e.code, typeof code === 'string' ? new RegExp(`^${code}$`) : code, e.message); return e; }
  assert.fail('应当被拒绝,但成功了:' + code);
};

const plainPrice = (c: string) => `${BigInt(c) / 100n}.${String(BigInt(c) % 100n).padStart(2, '0')}`;
await boot(); console.log('写入虚构数据'); await seed((m: string) => console.log('  ' + m), { supply: 1_000_000, price: '10.00' });
const app = await buildApp();
const stop = startKeeper(JSON.parse(fs.readFileSync(config.keysFile, 'utf8')).service, 1, (m) => { if (process.env.VERBOSE) console.log('    ' + m); });
const as = (n: string) => new Client(app, n).login();
const [h2, h3, h4, n1, comp, tr, rv, rec, sub, aud, nrev, ...dir] = await Promise.all(['holder02', 'holder03', 'holder04', 'new01', 'compliance', 'treasurer', 'reviewer', 'reconciler', 'navsubmit', 'auditor', 'navreview', 'director1', 'director2', 'director3', 'director4'].map(as));
const pos = async (c: any) => (await c.get('/portal/summary')).position;
const govern = async (body: object, by = dir[0]) => { const { id } = await by.post('/admin/proposals', body); await dir[0].post(`/admin/proposals/${id}/sign`); await dir[1].post(`/admin/proposals/${id}/sign`); const r = await dir[2].post(`/admin/proposals/${id}/sign`); assert.equal(r.executed, true); return id; };
const sell = async (c: any, amount: string, price: string, x: object = {}) => (await c.post('/portal/orders', { amount, price, days: 30, ...x })).orderId as string;
const order = async (id: string) => (await comp.get('/admin/orders')).orders.find((o: any) => String(o.id) === String(id));
const market = async () => (await comp.get('/admin/register')).market;
const investor = async (name: string) => (await comp.get('/admin/investors')).list.find((r: any) => r.name === name);

// 部署默认开启优先购买权。先关闭,让直接成交的用例不必等通知期;后面有单独的用例再开启
if (!only) assert.equal((await market()).rofr.enabled, true, '部署后优先购买权应默认开启');
if ((await market()).rofr.enabled) await govern({ kind: 'rofr', enabled: false, noticeSeconds: 60 });

await test('权限:角色越权、未登录和错误密码都被拒绝', async () => {
  await refused(h2.get('/admin/overview'), 'FORBIDDEN');
  await refused(comp.post('/admin/deposits/1/confirm', { amount: '1', bankRef: 'x' }), 'FORBIDDEN');
  await refused(tr.post('/admin/nav', {}), 'FORBIDDEN');
  await refused(new Client(app, 'x').get('/portal/summary'), 'UNAUTHENTICATED');
  await refused(h2.post('/portal/orders', { amount: '1', price: '10', pin: '000000' }), 'BAD_SECRET');
  await refused(new Client(app, 'holder02').login('admin'), 'WRONG_SIDE');
  await refused(h4.get('/portal/mine').then(() => sub.get('/admin/cash')), 'FORBIDDEN');
});
await test('权限:交易密码连续错误 5 次后锁定,正确密码也不能用', async () => {
  const c = await as('holder05');
  for (let i = 0; i < 5; i++) await refused(c.post('/portal/withdrawals', { amount: '1', pin: '999999' }), 'BAD_SECRET');
  await refused(c.post('/portal/withdrawals', { amount: '1' }), 'LOCKED');
});
await test('挂单:区间外被拒,区间内成功并锁定股权', async () => {
  await refused(sell(h2, '10', '13.01'), 'PriceOutOfBand');
  await refused(sell(h2, '10', '6.99'), 'PriceOutOfBand');
  await refused(sell(h2, '1.5', '10'), 'BAD_REQUEST');
  await refused(sell(h2, '10', '10.001'), 'BAD_REQUEST');
});
await test('部分成交:股权与资金同时交割,新股东占用名额', async () => {
  const before = await pos(h2), b1 = await pos(n1), m0 = await market();
  const id = await sell(h2, '1000', '10.50');
  assert.equal((await pos(h2)).locked, '1000');
  await n1.post(`/portal/orders/${id}/buy`, { amount: '400', price: '10.50' });
  const [a, b, m1, o] = await Promise.all([pos(h2), pos(n1), market(), order(id)]);
  assert.equal(b.balance, '400'); assert.equal(BigInt(before.balance) - BigInt(a.balance), 400n);
  assert.equal(BigInt(b1.cash.available) - BigInt(b.cash.available), 420000n); assert.equal(BigInt(a.cash.available) - BigInt(before.cash.available), 420000n);
  assert.equal(m1.holderCount, m0.holderCount + 1); assert.equal(o.remaining, '600'); assert.equal(o.status, 'open');
  await refused(n1.post(`/portal/orders/${id}/buy`, { amount: '1', price: '10.40' }), 'STALE');
  await refused(h2.post(`/portal/orders/${id}/buy`, { amount: '1', price: '10.50' }), 'SelfTrade');
  await h2.post(`/portal/orders/${id}/cancel`);
  assert.equal((await pos(h2)).locked, '0');
});
await test('幂等:同一请求重复提交只成交一次', async () => {
  const id = await sell(h2, '100', '10.00');
  const r1 = await n1.post(`/portal/orders/${id}/buy`, { amount: '10', price: '10' }, 'same-key-0001'), r2 = await n1.post(`/portal/orders/${id}/buy`, { amount: '10', price: '10' }, 'same-key-0001');
  assert.equal(r1.tx, r2.tx); assert.equal((await order(id)).remaining, '90');
  await h2.post(`/portal/orders/${id}/cancel`);
});
await test('资金不足时不能成交', async () => { const id = await sell(h2, '100', '10.00'); await refused(h4.post(`/portal/orders/${id}/buy`, { amount: '100', price: '10' }), 'InsufficientFunds'); await h2.post(`/portal/orders/${id}/cancel`); });
await test('定向挂单:他人看不到也买不了', async () => {
  const no = (await n1.get('/portal/summary')).person.memberNo, id = await sell(h2, '50', '10.00', { designated: no });
  assert.ok(!(await h3.get('/portal/orders')).orders.some((o: any) => String(o.id) === id)); assert.ok((await n1.get('/portal/orders')).orders.some((o: any) => String(o.id) === id));
  await refused(h3.post(`/portal/orders/${id}/buy`, { amount: '1', price: '10' }), 'NotDesignatedBuyer');
  await n1.post(`/portal/orders/${id}/buy`, { amount: '50', price: '10' });
});
await test('价格走势:公开成交与净值区间可见,定向转让不公开,不含买卖双方身份', async () => {
  const before = await h3.get('/portal/prices'), id = await sell(h2, '20', '9.80');
  await n1.post(`/portal/orders/${id}/buy`, { amount: '20', price: '9.80' });
  const no = (await n1.get('/portal/summary')).person.memberNo, x = await sell(h2, '5', '9.70', { designated: no });
  await n1.post(`/portal/orders/${x}/buy`, { amount: '5', price: '9.70' });
  const after = await h3.get('/portal/prices'); assert.equal(after.trades.length, before.trades.length + 1);
  const t = after.trades.at(-1); assert.deepEqual(Object.keys(t).sort(), ['amount', 'price', 'ts']); assert.equal(t.price, '980'); assert.equal(t.amount, '20');
  const s = after.steps.at(-1), m = await market(); assert.equal(s.to, null); assert.equal(s.nav, m.price.navPerToken); assert.equal(s.min, m.price.minPrice); assert.equal(s.max, m.price.maxPrice);
  await refused(comp.get('/portal/prices'), 'FORBIDDEN');
});
await test('入金:须两人核对,金额不符、实名不符、流水重复都不入账', async () => {
  const b = (await pos(h4)).cash.available;
  await h4.post('/portal/deposits', { amount: '1000', payer: '示例股东04', bankRef: 'E2E-1' });
  const row = async (ref: string) => (await tr.get('/admin/cash')).deposits.find((d: any) => d.bankRef === ref);
  const d = await row('E2E-1');
  await tr.post(`/admin/deposits/${d.id}/propose`, { amount: '1000', payer: '示例股东04', bankRef: 'E2E-1' });
  const seen = (await rv.get('/admin/cash')).deposits.find((x: any) => x.id === d.id); assert.equal(seen.amount, null); assert.equal(seen.bankRef, null);
  await refused(rv.post(`/admin/deposits/${d.id}/confirm`, { amount: '1001', bankRef: 'E2E-1' }), 'MISMATCH');
  assert.equal((await pos(h4)).cash.available, b);
  await rv.post(`/admin/deposits/${d.id}/confirm`, { amount: '1,000.00', bankRef: 'E2E-1' });
  assert.equal(BigInt((await pos(h4)).cash.available) - BigInt(b), 100000n);
  await h4.post('/portal/deposits', { amount: '1000', payer: '示例股东04', bankRef: 'E2E-1' });
  const dup = (await tr.get('/admin/cash')).deposits.find((x: any) => x.status === 'declared');
  await refused(tr.post(`/admin/deposits/${dup.id}/propose`, { amount: '1000', payer: '示例股东04', bankRef: 'e2e-1' }), 'DuplicateReference');
  await refused(tr.post(`/admin/deposits/${dup.id}/propose`, { amount: '1000', payer: '别人', bankRef: 'E2E-2' }), 'PayerMismatch');
  await refused(tr.post('/admin/deposits', { amount: '1', payer: '别的公司', bankRef: 'E2E-3' }), 'PayerMismatch');
  const same = (await tr.get('/admin/cash')).deposits.find((x: any) => x.id === dup.id); assert.equal(same.status, 'declared'); assert.equal(same.payer, '示例股东04');
  await tr.post(`/admin/deposits/${dup.id}/drop`, { reason: '重复申报' });
});
await test('入金:驳回后同一流水号可以更正重录,只入账一次,旧记录不变', async () => {
  const b = BigInt((await pos(h4)).cash.available), list = async () => (await tr.get('/admin/cash')).deposits, get = async (id: number) => (await list()).find((x: any) => x.id === id);
  const declare = async () => { await h4.post('/portal/deposits', { amount: '200', payer: '示例股东04', bankRef: 'RE-1' }); return (await list())[0].id as number; };
  const enter = (id: number, amount: string, bankRef = 'RE-1') => tr.post(`/admin/deposits/${id}/propose`, { amount, payer: '示例股东04', bankRef });
  const reject = (id: number) => rv.post(`/admin/deposits/${id}/reject`, { reason: '金额填错' });
  // 同一条记录更正后重录;流水号填错时,也能改成另一个
  const one = await declare(); await enter(one, '2000'); await reject(one);
  assert.equal((await get(one)).status, 'rejected'); assert.equal((await get(one)).note, '金额填错');
  await refused(enter(one, '200', 'E2E-1'), 'DuplicateReference'); assert.equal((await get(one)).status, 'rejected'); assert.equal((await get(one)).note, '金额填错');
  await enter(one, '200', 'RE-TYPO'); assert.equal((await get(one)).status, 'proposed'); assert.equal((await get(one)).note, null); await reject(one);
  // 股东另外申报一次,也能用同一流水号;在途时旧记录不能再占用它
  const two = await declare(); await enter(two, '2000'); await reject(two); await enter(one, '200'); await refused(enter(two, '200'), 'DuplicateReference');
  await rv.post(`/admin/deposits/${one}/confirm`, { amount: '200', bankRef: 'RE-1' });
  assert.equal((await get(one)).status, 'confirmed'); assert.equal((await get(two)).status, 'rejected');
  await refused(enter(two, '200'), 'DuplicateReference'); await refused(enter(one, '200'), 'CLOSED');
  await tr.post(`/admin/deposits/${two}/drop`, { reason: '已由另一笔入账' }); assert.equal((await get(two)).status, 'dropped');
  assert.equal(BigInt((await pos(h4)).cash.available) - b, 20000n);
  // 从头重放链上事件,结果不变
  const now = (await list()).map((x: any) => [x.id, x.status]); await q("DELETE FROM meta WHERE k='indexed'"); await syncEvents(); assert.deepEqual((await list()).map((x: any) => [x.id, x.status]), now);
});
await test('出金:锁定、付款、核对后销毁;付款失败退回', async () => {
  const b = BigInt((await pos(h4)).cash.available), v = BigInt((await tr.get('/admin/cash')).vouchers);
  // 收款账号:核对后出纳和复核人才看到,其他岗位看不到;付款后股东更换,仍显示付款时的账号
  const wd = async (c: any, id: string) => (await c.get('/admin/cash')).withdrawals.find((w: any) => w.id === id), bank = async (number: string) => { await h4.post('/portal/bank', { bank: '示例银行', number }); const r = (await comp.get('/admin/kyc')).list.find((x: any) => x.pending); await comp.post(`/admin/bank/${r.pending.id}/review`, { approve: true }); };
  const a = await h4.post('/portal/withdrawals', { amount: '600' });
  assert.equal((await wd(tr, a.requestId)).payee, null); await bank('6222000011112222'); const to = (await wd(tr, a.requestId)).payee; assert.equal(to.number, '6222000011112222'); assert.equal((await wd(rec, a.requestId)).payee, undefined);
  await bank('6222000033334444'); await refused(tr.post(`/admin/withdrawals/${a.requestId}/paid`, { bankRef: 'OUT-1', payeeId: to.id }), 'STALE');
  assert.equal(BigInt((await pos(h4)).cash.available), b - 60000n);
  await refused(rv.post(`/admin/withdrawals/${a.requestId}/complete`, { bankRef: 'OUT-1' }), 'NOT_PAID');
  await tr.post(`/admin/withdrawals/${a.requestId}/paid`, { bankRef: 'OUT-1' });
  await bank('6222000055556666'); assert.equal((await wd(rv, a.requestId)).payee.number, '6222000033334444');
  await refused(rv.post(`/admin/withdrawals/${a.requestId}/complete`, { bankRef: 'OUT-X' }), 'MISMATCH');
  await rv.post(`/admin/withdrawals/${a.requestId}/complete`, { bankRef: 'OUT-1' });
  assert.equal(BigInt((await tr.get('/admin/cash')).vouchers), v - 60000n);
  const c = await h4.post('/portal/withdrawals', { amount: '100' }); await rv.post(`/admin/withdrawals/${c.requestId}/fail`);
  assert.equal(BigInt((await pos(h4)).cash.available), b - 60000n);
});
await test('多签:两人签署不执行,第三人签署后执行;非董事不能签', async () => {
  const { id } = await dir[0].post('/admin/proposals', { kind: 'cap', max: '49' });
  await refused(comp.post(`/admin/proposals/${id}/sign`), 'FORBIDDEN');
  await dir[0].post(`/admin/proposals/${id}/sign`); const r = await dir[0].post(`/admin/proposals/${id}/sign`); assert.equal(r.signed, 1);
  await dir[1].post(`/admin/proposals/${id}/sign`); assert.equal((await market()).maxHolders, 50);
  await dir[3].post(`/admin/proposals/${id}/sign`); assert.equal((await market()).maxHolders, 49);
  await refused(dir[0].post('/admin/proposals', { kind: 'cap', max: '51' }), 'CapAboveAbsolute');
  await govern({ kind: 'cap', max: '50' });
});
await test('多签:另一份提案先执行后,旧签名作废并提示重签', async () => {
  const a = (await dir[0].post('/admin/proposals', { kind: 'cap', max: '48' })).id; await dir[0].post(`/admin/proposals/${a}/sign`); await dir[1].post(`/admin/proposals/${a}/sign`);
  await govern({ kind: 'cap', max: '49' });
  assert.equal((await dir[2].get('/admin/proposals')).items.find((p: any) => p.id === a).stale, true);
  assert.equal((await dir[2].post(`/admin/proposals/${a}/sign`)).executed, false); await dir[0].post(`/admin/proposals/${a}/cancel`); await govern({ kind: 'cap', max: '50' });
});
await test('优先购买:开启后按持股比例分配,多锁资金退回,关闭后恢复', async () => {
  await refused(dir[0].post('/admin/proposals', { kind: 'rofr', enabled: true, noticeSeconds: 31 * 86400 }), 'BAD_REQUEST');
  await govern({ kind: 'rofr', enabled: true, noticeSeconds: Number(process.env.E2E_ROFR_SECONDS ?? 12) });
  const id = await sell(await as('holder01'), '100', '10.00');
  assert.equal((await order(id)).status, 'rofr');
  const [b2, b3] = [await pos(h2), await pos(h3)];
  await refused(n1.post(`/portal/orders/${id}/buy`, { amount: '1', price: '10' }), 'RofrActive');
  await Promise.all([h2.post(`/portal/orders/${id}/rofr`, { amount: '100' }), h3.post(`/portal/orders/${id}/rofr`, { amount: '100' }), h4.post(`/portal/orders/${id}/rofr`, { decline: true })]);
  await until('优先购买分配', async () => (await order(id)).status === 'filled');
  const [a2, a3] = [await pos(h2), await pos(h3)], g2 = BigInt(a2.balance) - BigInt(b2.balance), g3 = BigInt(a3.balance) - BigInt(b3.balance);
  assert.equal(g2 + g3, 100n);
  const exact = Number(b2.balance) * 100 / (Number(b2.balance) + Number(b3.balance)); assert.ok(Math.abs(Number(g2) - exact) <= 1, `${g2} 应接近 ${exact}`);
  assert.equal(BigInt(b2.cash.available) - BigInt(a2.cash.available), g2 * 1000n); assert.equal(a2.cash.locked, '0');
  await govern({ kind: 'rofr', enabled: false, noticeSeconds: 604800 });
});
const bid = (c: any, amount: string, price: string, x: object = {}) => sell(c, amount, price, { side: 'buy', ...x });
const lobby = async (c: any, id: string) => (await c.get('/portal/orders')).orders.find((o: any) => String(o.id) === String(id));
await test('买单:挂单冻结资金,股东卖出后立即交割,撤单退回剩余资金', async () => {
  const price = plainPrice((await market()).price.minPrice), c = BigInt((await market()).price.minPrice), b1 = await pos(n1), b2 = await pos(h2), points = (await h3.get('/portal/prices')).trades.length;
  await refused(bid(n1, '10', '13.01'), 'PriceOutOfBand'); await refused(bid(n1, '900000', price), 'InsufficientFunds'); await refused(bid(n1, '1', price, { designated: 'X' }), 'BAD_REQUEST'); await refused(sell(n1, '1', price, { side: 'x' }), 'BAD_REQUEST');
  const id = await bid(n1, '100', price); assert.equal(BigInt((await pos(n1)).cash.locked) - BigInt(b1.cash.locked), 100n * c);
  const o = await lobby(h2, id); assert.equal(o.side, 'buy'); assert.equal(o.mine, false); assert.equal(o.remaining, '100'); for (const k of ['maker', 'makerId', 'designatedBuyer']) assert.ok(!(k in o), k); assert.equal((await lobby(n1, id)).mine, true);
  await refused(h2.post(`/portal/orders/${id}/sell`, { amount: '10', price: '12.99' }), 'STALE'); await refused(h2.post(`/portal/orders/${id}/buy`, { amount: '10', price }), 'WrongSide'); await refused(n1.post(`/portal/orders/${id}/sell`, { amount: '1', price }), 'SelfTrade'); await refused(h2.post(`/portal/orders/${id}/cancel`), 'NotSeller');
  const r = await h2.post(`/portal/orders/${id}/sell`, { amount: '40', price }); assert.equal(r.rofr, false);
  const [a1, a2] = [await pos(n1), await pos(h2)]; assert.equal(BigInt(a1.balance) - BigInt(b1.balance), 40n); assert.equal(BigInt(b2.balance) - BigInt(a2.balance), 40n); assert.equal(BigInt(a2.cash.available) - BigInt(b2.cash.available), 40n * c); assert.equal(a2.locked, b2.locked);
  assert.equal((await h3.get('/portal/prices')).trades.length, points + 1);
  const mine = (await n1.get('/portal/mine')).orders.find((x: any) => String(x.id) === id); assert.equal(mine.bought, '40'); assert.equal(mine.pending, '0'); assert.equal(mine.status, 'open'); assert.equal((await n1.get('/portal/mine')).trades[0].side, 'buy');
  await n1.post(`/portal/orders/${id}/cancel`); const e = await pos(n1); assert.equal(e.cash.locked, b1.cash.locked); assert.equal(BigInt(b1.cash.available) - BigInt(e.cash.available), 40n * c);
});
await test('买单:响应后走优先购买期,被认购的部分退款,其余卖给买方,卖方不能反悔', async () => {
  await govern({ kind: 'rofr', enabled: true, noticeSeconds: Number(process.env.E2E_ROFR_SECONDS ?? 12) });
  const price = plainPrice((await market()).price.minPrice), c = BigInt((await market()).price.minPrice), h1 = await as('holder01'), b1 = await pos(n1), b2 = await pos(h2), id = await bid(n1, '100', price);
  assert.equal((await order(id)).status, 'open');
  const r = await h1.post(`/portal/orders/${id}/sell`, { amount: '100', price }); assert.equal(r.rofr, true); const sale = String(r.saleId);
  const mine = async () => (await n1.get('/portal/mine')).orders.find((x: any) => String(x.id) === id); assert.equal((await mine()).status, 'waiting'); assert.equal((await mine()).pending, '100');
  const seen = await lobby(h2, sale); assert.equal(seen.side, 'sell'); assert.equal(seen.bidId, Number(id)); assert.equal(seen.forMe, false); assert.ok(!('designatedBuyer' in seen)); assert.equal((await lobby(n1, sale)).forMe, true); assert.equal((await pos(n1)).balance, b1.balance);
  await refused(h1.post(`/portal/orders/${sale}/cancel`), 'SaleCommitted'); await h2.post(`/portal/orders/${sale}/rofr`, { amount: '30' });
  await until('买单交割', async () => (await order(sale)).status === 'filled');
  const [a1, a2] = [await pos(n1), await pos(h2)]; assert.equal(BigInt(a2.balance) - BigInt(b2.balance), 30n); assert.equal(BigInt(a1.balance) - BigInt(b1.balance), 70n);
  assert.equal(a1.cash.locked, b1.cash.locked); assert.equal(BigInt(b1.cash.available) - BigInt(a1.cash.available), 70n * c); await until('买单进展', async () => (await mine()).status === 'part'); assert.equal((await mine()).bought, '70');
  await govern({ kind: 'rofr', enabled: false, noticeSeconds: 604800 });
});
await test('分红:快照除息、越界挂单自动失效、注资、领取一次、派发其余', async () => {
  const high = await sell(h2, '10', '12.90'), ok = await sell(h2, '10', '10.40');
  const now = (await market()).now, res = await dir[0].doc('决议.txt', '虚构分红决议');
  await govern({ kind: 'dividend', name: '示例分红', total: '500000', recordAt: now + 25, evidenceHash: res });
  await refused(h2.req('GET', '/docs/' + res), 'NOT_FOUND');
  await until('快照', async () => (await tr.get('/admin/dividends')).list[0].status === 'finalized');
  await until('越界挂单解锁', async () => { const o = await order(high); return o.status === 'expired_band' && o.closedOnChain; });
  assert.equal((await order(ok)).status, 'open'); assert.equal((await market()).price.navPerToken, '9500000');
  await h2.post(`/portal/orders/${ok}/cancel`);
  await tr.post('/admin/deposits', { amount: '500000', payer: '示例公司', bankRef: 'DIV-1' });
  const d = (await tr.get('/admin/cash')).deposits.find((x: any) => x.bankRef === 'DIV-1');
  await tr.post(`/admin/deposits/${d.id}/propose`, { amount: '500000', payer: '示例公司', bankRef: 'DIV-1' }); await rv.post(`/admin/deposits/${d.id}/confirm`, { amount: '500000', bankRef: 'DIV-1' });
  const did = (await tr.get('/admin/dividends')).list[0].id; await tr.post(`/admin/dividends/${did}/fund`);
  const mine = (await h2.get('/portal/dividends')).list[0], b = BigInt((await pos(h2)).cash.available);
  assert.equal(BigInt(mine.amount), BigInt(mine.shares) * 50000000n / 1000000n);
  await h2.post(`/portal/dividends/${did}/claim`); assert.equal(BigInt((await pos(h2)).cash.available) - b, BigInt(mine.amount));
  await refused(h2.post(`/portal/dividends/${did}/claim`), 'AlreadyClaimed');
  await tr.post(`/admin/dividends/${did}/pay`); const l = (await tr.get('/admin/dividends')).list[0]; assert.ok(l.holders.every((x: any) => x.claimed)); assert.ok(BigInt(l.paid) <= BigInt(l.total));
});
const review = (caseId: string, by = aud) => by.post(`/admin/cases/${caseId}/review`, { approve: true });
await test('冻结:合规官提交后不受影响,审计机构复核才生效,解冻须多签', async () => {
  const id = await sell(h4, '10', plainPrice((await market()).price.minPrice)), inv = await investor('示例股东04'), ev = await comp.doc('依据.txt', '虚构文件');
  const listed = async (caseId: string) => (await aud.get('/admin/cases')).reviews.find((r: any) => r.id === caseId), todo = async () => (await aud.get('/admin/overview')).todos.find((t: any) => t.page === 'cases')?.n ?? 0;
  // 复核前:挂单仍有效,账户未冻结,其他岗位都不能代为批准
  const f = await comp.post('/admin/cases/freeze', { investor: inv.id, evidenceHash: ev });
  assert.equal((await order(id)).status, 'open'); assert.equal((await pos(h4)).frozen, false); assert.equal(await todo(), 1); assert.match((await listed(f.caseId)).name, /示例股东04/); assert.equal((await listed(f.caseId)).scope, '冻结整个账户');
  await refused(review(f.caseId, comp), 'FORBIDDEN'); await refused(review(f.caseId, dir[0]), 'FORBIDDEN'); await refused(dir[0].post('/admin/proposals', { kind: 'case', caseId: f.caseId }), 'WrongApprover');
  await refused(aud.post('/admin/cases/freeze', { investor: inv.id, evidenceHash: ev }), 'FORBIDDEN');
  // 驳回须写原因,驳回和撤回都不影响股东
  await refused(aud.post(`/admin/cases/${f.caseId}/review`, { approve: false }), 'BAD_REQUEST'); await aud.post(`/admin/cases/${f.caseId}/review`, { approve: false, reason: '依据不足' });
  assert.equal((await listed(f.caseId)).reason, '依据不足'); await refused(review(f.caseId), 'CaseNotExecutable');
  const w = await comp.post('/admin/cases/freeze', { investor: inv.id, evidenceHash: ev }); await comp.post(`/admin/cases/${w.caseId}/reject`); assert.equal((await listed(w.caseId)).withdrawn, true);
  assert.equal((await order(id)).status, 'open'); assert.equal((await pos(h4)).frozen, false);
  const g = await comp.post('/admin/cases/freeze', { investor: inv.id, evidenceHash: ev }); await review(g.caseId); assert.equal((await pos(h4)).frozen, true); assert.equal(await todo(), 0);
  assert.equal((await order(id)).status, 'cancelled'); await refused(sell(h4, '10', plainPrice((await market()).price.minPrice)), /TransferRejected|InvestorIsFrozen|AccessManaged/);
  const c = await comp.post('/admin/cases', { kind: 'unfreeze', investor: inv.id, evidenceHash: ev }); await govern({ kind: 'case', caseId: c.caseId }, comp);
  const p0 = (await market()).price.minPrice, price = plainPrice(p0);
  await h4.post(`/portal/orders/${await sell(h4, '10', price)}/cancel`);
  const n = await comp.post('/admin/cases/freeze', { investor: inv.id, amount: '100', evidenceHash: ev }); assert.equal((await pos(h4)).frozenAmount, '0'); await review(n.caseId); assert.equal((await pos(h4)).frozenAmount, '100');
  const e = await comp.post('/admin/cases', { kind: 'unfreeze', scope: 'amount', amount: '30', investor: inv.id, evidenceHash: ev }); await govern({ kind: 'case', caseId: e.caseId }, comp); assert.equal((await pos(h4)).frozenAmount, '30');
});
await test('限制资格:与冻结一样须审计机构复核,恢复正常立即生效', async () => {
  const inv = await investor('示例股东04'), ev = await comp.doc('资格.txt', '虚构'), status = async () => (await investor('示例股东04')).chainStatus;
  await refused(comp.post(`/admin/investors/${inv.id}/status`, { status: '2' }), 'BAD_REQUEST');
  const c = await comp.post(`/admin/investors/${inv.id}/status`, { status: '2', evidenceHash: ev }); assert.equal(await status(), 1);
  const id = await sell(h4, '10', plainPrice((await market()).price.minPrice)); assert.equal((await order(id)).status, 'open');
  await review(c.caseId); assert.equal(await status(), 2); assert.equal((await order(id)).status, 'cancelled'); await refused(sell(h4, '1', plainPrice((await market()).price.minPrice)), 'TransferRejected');
  await comp.post(`/admin/investors/${inv.id}/status`, { status: '1' }); assert.equal(await status(), 1);
});
await test('KYC:延长立即生效,提前到期日须审计机构复核', async () => {
  const inv = await investor('示例股东04'), ev = await comp.doc('KYC.txt', '虚构'), url = `/admin/investors/${inv.id}/kyc`, expiry = async () => (await investor('示例股东04')).kycExpiry;
  const t = (await market()).now + 90 * 86400; assert.equal(await expiry(), 0);
  await refused(comp.post(url, { kycExpiry: t }), 'BAD_REQUEST'); // 原来不过期,设到期日就是提前,须附依据
  const c = await comp.post(url, { kycExpiry: t, evidenceHash: ev }); assert.equal(await expiry(), 0);
  const r = (await aud.get('/admin/cases')).reviews.find((x: any) => x.id === c.caseId); assert.match(r.scope, /KYC 到期日提前至/); assert.match(r.name, /示例股东04/);
  await review(c.caseId); assert.equal(await expiry(), t);
  const x = await comp.post(url, { kycExpiry: t + 86400 }); assert.equal(x.caseId, undefined); assert.equal(await expiry(), t + 86400);
  await comp.post(url, {}); assert.equal(await expiry(), 0);
});
await test('质押:登记后不能挂单,解除后恢复', async () => {
  const inv = await investor('示例股东02'), ev = await comp.doc('质押.txt', '虚构'), b = await pos(h2);
  const c = await comp.post('/admin/cases', { kind: 'pledge', investor: inv.id, amount: '500', pledgee: '示例银行', evidenceHash: ev }); await govern({ kind: 'case', caseId: c.caseId }, comp);
  assert.equal(BigInt(b.available) - BigInt((await pos(h2)).available), 500n);
  const r = await comp.post('/admin/cases', { kind: 'release', pledgeId: c.caseId, amount: '500', evidenceHash: ev }); await govern({ kind: 'case', caseId: r.caseId }, comp); assert.equal((await pos(h2)).available, b.available);
});
await test('账户:钱包显示链上持股,挂单只减少可出售数量', async () => {
  const wallet = async () => (await h2.get('/portal/account')).wallets.find((w: any) => w.active), p = await pos(h2), w = await wallet();
  assert.equal(w.balance, p.balance); assert.equal(w.available, p.available);
  const id = await sell(h2, '10', plainPrice((await market()).price.minPrice)), l = await wallet(); assert.equal(l.balance, w.balance); assert.equal(BigInt(w.available) - BigInt(l.available), 10n);
  await h2.post(`/portal/orders/${id}/cancel`); assert.equal((await wallet()).available, w.available);
});
await test('换钱包:多签批准后迁移持股,人数不变,新钱包可交易', async () => {
  const b = await pos(h3), m = await market(); await h3.post('/portal/wallet-requests', { reason: '虚构原因' });
  const r = (await comp.get('/admin/cases')).requests[0], c = await comp.post('/admin/cases', { kind: 'replace', requestId: r.id, evidenceHash: await comp.doc('核实.txt', '虚构核实记录') });
  await refused(sell(h3, '10', plainPrice((await market()).price.minPrice)), /./);
  const held = async (address: string) => (await h3.get('/portal/account')).wallets.find((w: any) => w.address === address).balance;
  assert.equal(await held(r.oldWallet), b.balance); assert.equal(await held(r.newWallet), '0');
  await govern({ kind: 'case', caseId: c.caseId }, comp);
  const a = await pos(h3); assert.equal(a.balance, b.balance); assert.equal(a.available, b.available); assert.equal(await held(r.oldWallet), '0'); assert.equal(await held(r.newWallet), b.balance); assert.equal((await market()).holderCount, m.holderCount);
  assert.equal((await h3.get('/portal/account')).wallets.find((w: any) => w.active).address, r.newWallet); await h3.post(`/portal/orders/${await sell(h3, '10', plainPrice((await market()).price.minPrice))}/cancel`);
});
await test('换钱包案件过期:旧钱包一直停用,合规官驳回后恢复,可以重新申请', async () => {
  // 只为这一项把案件有效期改短,结束前改回
  const timing = async (ttl: number) => { const { id: by } = (await q("SELECT id FROM users WHERE username='director1'"))[0], id = await propose(by, { kind: 'test', title: '案件有效期', detail: {}, contract: 'CaseController', fn: 'setCaseTiming', args: [0, ttl] }); for (const d of dir.slice(0, 3)) await d.post(`/admin/proposals/${id}/sign`); };
  const request = async () => (await comp.get('/admin/cases')).requests[0], price = plainPrice((await market()).price.minPrice), b = await pos(h4);
  await timing(20);
  let c: any, r: any, p: any;
  try {
    await h4.post('/portal/wallet-requests', { reason: '虚构原因' }); r = await request();
    c = await comp.post('/admin/cases', { kind: 'replace', requestId: r.id, evidenceHash: await comp.doc('核实二.txt', '虚构核实记录二') }); p = await comp.post('/admin/proposals', { kind: 'case', caseId: c.caseId });
  } finally { await timing(30 * 86400); }
  await until('案件过期', async () => (await request()).status === 'expired');
  assert.equal((await h4.get('/portal/account')).requests[0].status, 'expired'); assert.ok((await comp.get('/admin/overview')).todos.some((t: any) => t.text.includes('已过期')));
  await refused(dir[0].post(`/admin/proposals/${p.id}/sign`), /./); await refused(sell(h4, '10', price), /./); await refused(h4.post('/portal/wallet-requests', { reason: '再次申请' }), 'EXISTS');
  await refused(dir[0].post(`/admin/cases/${c.caseId}/reject`), 'FORBIDDEN'); await comp.post(`/admin/cases/${c.caseId}/reject`);
  assert.equal((await request()).status, 'rejected'); assert.equal((await dir[0].get('/admin/proposals')).items.find((x: any) => x.id === p.id).status, 'cancelled'); assert.equal((await pos(h4)).balance, b.balance);
  await h4.post(`/portal/orders/${await sell(h4, '10', price)}/cancel`);
  await h4.post('/portal/wallet-requests', { reason: '再次申请' }); assert.equal((await request()).status, 'requested');
});
await test('特殊划转:合规官不能单独执行,多签后到账', async () => {
  const f = await investor('示例股东02'), t = await investor('孙示例'), c = await comp.post('/admin/cases', { kind: 'transfer', investor: f.id, to: [{ investor: t.id, amount: '7' }], evidenceHash: await comp.doc('判决.txt', '虚构') });
  const b = await pos(n1); assert.equal((await investor('孙示例')).balance, b.balance); await govern({ kind: 'case', caseId: c.caseId }, comp); assert.equal(BigInt((await pos(n1)).balance) - BigInt(b.balance), 7n);
});
await test('净值更新:双人复核,公示期暂停成交,生效后区间改变', async () => {
  const h = await sub.doc('报告二.txt', '虚构报告二'), now = (await market()).now, min = (await sub.get('/admin/nav')).minCutoff;
  assert.ok(min > 0); await refused(sub.post('/admin/nav', { period: '期间二', reportHash: h, cutoffAt: min - 1, navTotal: '12000000' }), 'CUTOFF_TOO_EARLY');
  const x = await sub.post('/admin/nav', { period: '期间二', reportHash: h, cutoffAt: now - 5, navTotal: '12000000' });
  await refused(sub.post(`/admin/nav/${x.id}/submit`), 'CLOSED'); await aud.post(`/admin/nav/${x.id}/sign`); await sub.post(`/admin/nav/${x.id}/submit`);
  assert.equal((await nrev.get('/admin/nav')).reports[0].nav_total, null); await refused(nrev.post(`/admin/nav/${x.id}/review`, { approve: true, navTotal: '12000001' }), 'MISMATCH');
  await nrev.post(`/admin/nav/${x.id}/review`, { approve: true, navTotal: '12000000' }); assert.equal((await market()).navState, 2); await refused(sell(h2, '1', '10'), 'TradingUnavailable');
  await until('新净值生效', async () => { const m = await market(); return m.navState === 1 && m.price.navPerToken === '12000000'; }); assert.equal((await market()).price.minPrice, '840');
  assert.ok((await h2.req('GET', '/docs/' + h)).text.includes('虚构报告二'));
});
await test('浮动区间:多签改为 5% 后按新区间校验', async () => { assert.equal((await market()).maxBandBps, 5000); for (const bps of [0, 5001, 1.5]) await refused(dir[0].post('/admin/proposals', { kind: 'band', bps }), 'BAD_REQUEST');
  const was = (await market()).price, before = BigInt((await pos(h2)).available), out = await sell(h2, '10', plainPrice(was.maxPrice)), inside = await sell(h2, '10', plainPrice(String(BigInt(was.navPerToken) / 10000n)));
  await govern({ kind: 'band', bps: 500 }); const want = Number((await market()).price.navPerToken) * 1.05 / 10000; await until('区间生效', async () => (await market()).price.maxPrice === String(Math.floor(want + 1e-6))); await refused(sell(h2, '1', plainPrice(String(Math.floor(want + 1e-6) + 1))), 'PriceOutOfBand');
  // 已有挂单:越界的失效并解锁,仍在区间内的不受影响
  await until('越界挂单关闭', async () => (await order(out)).status === 'expired_band' && BigInt((await pos(h2)).available) === before - 10n); await until('恢复交易', async () => (await market()).tradable);
  assert.equal((await order(inside)).status, 'open'); await h2.post(`/portal/orders/${inside}/cancel`);
  // 放宽至少等 48 小时(本地链的公示期只有几秒),生效前可由多签撤销
  await refused(dir[0].post('/admin/proposals', { kind: 'bandCancel' }), 'CLOSED'); await govern({ kind: 'band', bps: 3000 });
  const m = await market(); assert.equal(m.bandBps, 500); assert.equal(m.scheduled.band.bps, 3000); assert.ok(m.scheduled.band.at - m.now > 47 * 3600); assert.equal((await h2.get('/portal/nav')).market.scheduled.band.bps, 3000);
  await govern({ kind: 'bandCancel' }); assert.equal((await market()).scheduled.band, null); assert.equal((await market()).bandBps, 500);
});
await test('暂停:合规官可暂停,恢复须多签,期间挂单停止计时', async () => {
  const id = await sell(h2, '1', plainPrice((await market()).price.minPrice)), end = (await order(id)).expiresAt;
  await comp.post('/admin/trading/pause', { reason: '演练' }); await refused(sell(h2, '1', plainPrice((await market()).price.minPrice)), /Paus/); await govern({ kind: 'resumeTrading' });
  const later = (await order(id)).expiresAt; assert.ok(later > end); assert.equal((await order(id)).status, 'open'); await h2.post(`/portal/orders/${id}/cancel`);
  await h2.post(`/portal/orders/${await sell(h2, '1', plainPrice((await market()).price.minPrice))}/cancel`); });
await test('资金保障:股东能看到凭证总量和最近对账,看不到公司余额和他人数据', async () => {
  const cash = async () => (await h2.get('/portal/cash')).reserve, v = (await rec.get('/admin/cash')).vouchers;
  const r0 = await cash(); assert.equal(r0.vouchers, v); assert.deepEqual(Object.keys(r0).sort(), ['last', 'vouchers']); assert.equal(r0.last, null);
  await rec.post('/admin/reconcile', { custodyBalance: plainPrice(String(BigInt(v) + 1n)), statementHash: await rec.doc('对账单.txt', '虚构') }); await syncEvents();
  const r1 = await cash(); assert.deepEqual(Object.keys(r1.last).sort(), ['custodyBalance', 'ts', 'voucherSupply']); assert.equal(r1.last.custodyBalance, String(BigInt(v) + 1n)); assert.equal(r1.last.voucherSupply, v); assert.ok(r1.last.ts > 0);
  await refused((await as('new02')).get('/portal/cash'), 'NOT_APPROVED');
  await refused(rec.get('/portal/cash'), 'FORBIDDEN');
});
await test('对账:凭证多于托管余额时自动暂停,多签恢复', async () => {
  const v = BigInt((await rec.get('/admin/cash')).vouchers), st = await rec.doc('对账单.txt', '虚构'), y = (c: bigint) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
  await rec.post('/admin/reconcile', { custodyBalance: y(v), statementHash: st }); assert.equal((await market()).halted, false); await syncEvents(); assert.equal((await tr.req('GET', '/docs/' + st)).text.length > 0, true);
  await rec.post('/admin/reconcile', { custodyBalance: y(v - 1n), statementHash: st }); assert.equal((await market()).halted, true); await rec.post('/admin/reconcile', { custodyBalance: y(v), statementHash: st }); await govern({ kind: 'resumeCash' }); assert.equal((await market()).halted, false);
});
await test('结算货币:链上代码为人民币 CNY', async () => { assert.equal((await market()).currency, 'CNY'); });
await test('名册:合计等于总股本,可查历史时点并导出', async () => {
  const r = await comp.get('/admin/register'); assert.equal(r.rows.reduce((a: bigint, x: any) => a + BigInt(x.balance), 0n), 1000000n);
  const past = await comp.get('/admin/register?at=' + (r.market.now - 5)); assert.equal(past.rows.reduce((a: bigint, x: any) => a + BigInt(x.balance), 0n), 1000000n); assert.ok((await comp.get('/admin/register.csv')).text.includes('示例控股有限公司'));
});
// ---------- 股本变动。会改变总股本，放在最后 ----------
const invId = async (c: any) => { const no = (await c.get('/portal/summary')).person.memberNo; return (await comp.get('/admin/investors')).list.find((r: any) => r.memberNo === no).id as number; };
const capital = async (id: number) => (await dir[0].get('/admin/capital')).list.find((x: any) => x.id === id);
const signAll = async (id: number) => { await dir[0].post(`/admin/proposals/${id}/sign`); await dir[1].post(`/admin/proposals/${id}/sign`); assert.equal((await dir[2].post(`/admin/proposals/${id}/sign`)).executed, true); };
const companyCash = async () => BigInt((await dir[0].get('/admin/capital')).companyBalance);
const fundCompany = async (amount: string, bankRef: string) => { await tr.post('/admin/deposits', { amount, payer: '示例公司', bankRef }); const d = (await tr.get('/admin/cash')).deposits.find((x: any) => x.bankRef === bankRef); await tr.post(`/admin/deposits/${d.id}/propose`, { amount, payer: '示例公司', bankRef }); await rv.post(`/admin/deposits/${d.id}/confirm`, { amount, bankRef }); };
const later = async (s = 3600) => (await market()).now + s;
const { adopt } = assembly(app, dir.slice(0, 3));
/** 先由股东会通过,返回发起股本变动用的参数 */
const passed = async (...motions: any[]): Promise<{ resolutionId: string; decisionHash: string }[]> => adopt(motions.map((m) => ({ body: '虚构议案', ...m })));

await test('增资:本人确认后才能提交,收款与发行同时完成,净值按公式重算', async () => {
  const m0 = await market(), [i2, i3, i4] = await Promise.all([h2, h3, h4].map(invId)), c0 = await companyCash(), b2 = await pos(h2), b3 = await pos(h3);
  const motion = { matter: 'issue', title: '示例增资', price: '9.00', offers: [{ investor: i2, shares: '100' }, { investor: i3, shares: '50' }, { investor: i4, shares: '30' }] };
  await refused(dir[0].post('/admin/capital', { ...motion, kind: 'issue', name: '绕过股东会', evidenceHash: '0x' + '1'.repeat(64) }), 'BAD_REQUEST'); await refused(dir[0].post('/admin/capital', { resolutionId: '0x' + '1'.repeat(64), closesAt: await later() }), 'NoResolution');
  await refused(dir[0].post('/admin/meetings', { title: 'x', duration: 3600, motions: [{ body: 'x', ...motion, offers: [motion.offers[0], motion.offers[0]] }] }), 'BAD_REQUEST');
  const [{ resolutionId, decisionHash: ev }] = await passed(motion), body = { resolutionId, closesAt: await later() };
  await refused(comp.post('/admin/capital', body), 'FORBIDDEN');
  const { id } = await dir[0].post('/admin/capital', body);
  await refused(dir[0].post('/admin/capital', body), 'EXISTS'); assert.equal((await dir[0].get('/admin/capital')).resolutions.length, 0);
  assert.equal((await h2.get('/portal/summary')).invites, 1); assert.ok((await h2.req('GET', '/docs/' + ev)).text.includes('示例增资')); if ((await pos(n1)).balance === '0') await refused(n1.req('GET', '/docs/' + ev), 'NOT_FOUND');
  assert.equal((await n1.get('/portal/capital')).list.length, 0); await refused(n1.post(`/portal/capital/${id}/respond`, { accept: true, shares: '1', price: '9' }), 'NOT_FOUND');
  await refused(dir[0].post(`/admin/capital/${id}/submit`), 'WAITING');
  await refused(h2.post(`/portal/capital/${id}/respond`, { accept: true, shares: '101', price: '9' }), 'STALE'); await refused(h2.post(`/portal/capital/${id}/respond`, { accept: true, shares: '100', price: '8' }), 'STALE');
  await h2.post(`/portal/capital/${id}/respond`, { accept: true, shares: '100', price: '9.00' }); await h3.post(`/portal/capital/${id}/respond`, { accept: true, shares: '20', price: '9.00' }); await h4.post(`/portal/capital/${id}/respond`, { accept: false });
  assert.equal((await pos(h2)).balance, b2.balance);
  const { proposalId } = await dir[0].post(`/admin/capital/${id}/submit`); await refused(dir[1].post(`/admin/capital/${id}/submit`), 'CLOSED'); await refused(h2.post(`/portal/capital/${id}/respond`, { accept: false }), 'CLOSED');
  await signAll(proposalId);
  const [a2, a3, m1, x] = [await pos(h2), await pos(h3), await market(), await capital(id)];
  assert.equal(BigInt(a2.balance) - BigInt(b2.balance), 100n); assert.equal(BigInt(a3.balance) - BigInt(b3.balance), 20n); assert.equal(BigInt(b2.cash.available) - BigInt(a2.cash.available), 90000n); assert.equal(BigInt(b3.cash.available) - BigInt(a3.cash.available), 18000n);
  assert.equal(BigInt(m1.supply) - BigInt(m0.supply), 120n); assert.equal((await companyCash()) - c0, 108000n); assert.equal(x.status, 'executed'); assert.ok(x.tx);
  assert.ok(BigInt(m1.price.navPerToken) <= BigInt(m0.price.navPerToken)); assert.equal((await h2.get('/portal/cash')).ledger[0].what, '增资认购款');
  await refused(dir[0].post(`/admin/capital/${id}/submit`), 'CLOSED'); await refused(dir[0].post('/admin/capital', { ...body, closesAt: await later() }), 'NoResolution');
});
await test('增资:资金不足不能确认;取消后同意作废;新股东可以认购', async () => {
  const [i4, in1] = await Promise.all([h4, n1].map(invId)), cash = BigInt((await pos(h4)).cash.available), big = (cash / 1000n + 10n).toString();
  const [r2, r3] = await passed({ matter: 'issue', title: '示例增资二', price: '10', offers: [{ investor: i4, shares: big }, { investor: in1, shares: '5' }] }, { matter: 'issue', title: '示例增资三', price: '10', offers: [{ investor: i4, shares: '5' }, { investor: in1, shares: '5' }] });
  const a = (await dir[0].post('/admin/capital', { resolutionId: r2.resolutionId, closesAt: await later() })).id;
  await refused(h4.post(`/portal/capital/${a}/respond`, { accept: true, shares: big, price: '10' }), 'InsufficientFunds'); await n1.post(`/portal/capital/${a}/respond`, { accept: true, shares: '5', price: '10' });
  await dir[1].post(`/admin/capital/${a}/cancel`); await refused(n1.post(`/portal/capital/${a}/respond`, { accept: true, shares: '5', price: '10' }), 'CLOSED'); await refused(dir[0].post(`/admin/capital/${a}/submit`), 'CLOSED');
  assert.equal((await q('SELECT 1 FROM corporate_items WHERE action_id=$1 AND consent IS NOT NULL', [a])).length, 0);
  // 截止时间已过时,只有已确认的人参与
  const b = (await dir[0].post('/admin/capital', { resolutionId: r3.resolutionId, closesAt: await later(8) })).id, n0 = await pos(n1);
  await n1.post(`/portal/capital/${b}/respond`, { accept: true, shares: '5', price: '10' }); await until('答复截止', async () => (await capital(b)).waiting === false);
  await refused(h4.post(`/portal/capital/${b}/respond`, { accept: true, shares: '5', price: '10' }), 'CLOSED'); await signAll((await dir[0].post(`/admin/capital/${b}/submit`)).proposalId); assert.equal(BigInt((await pos(n1)).balance) - BigInt(n0.balance), 5n);
});
await test('回购:须股东签名和公司资金,付款与注销同时完成', async () => {
  const i2 = await invId(h2), m0 = await market(), price = plainPrice(m0.price.minPrice), motion = { matter: 'buyback', title: '示例回购', body: '虚构议案', investor: i2, shares: '40' };
  await refused(dir[0].post('/admin/meetings', { title: 'x', duration: 3600, motions: [{ ...motion, price: plainPrice(String(BigInt(m0.price.maxPrice) + 1n)) }] }), 'PriceOutOfBand');
  const [{ resolutionId }] = await passed({ ...motion, price }), { id } = await dir[0].post('/admin/capital', { resolutionId, closesAt: await later() }); await refused(dir[0].post(`/admin/capital/${id}/submit`), 'WAITING');
  await refused(h2.post(`/portal/capital/${id}/respond`, { accept: true, shares: '39', price }), 'STALE'); await h2.post(`/portal/capital/${id}/respond`, { accept: true, shares: '40', price });
  // 公司先出金,余额不足时不能提交;入金后可以
  const left = await companyCash(); await govern({ kind: 'companyWithdraw', amount: plainPrice(String(left)), purpose: '演练' }); assert.equal(await companyCash(), 0n);
  await refused(dir[0].post(`/admin/capital/${id}/submit`), 'InsufficientFunds'); assert.equal((await capital(id)).status, 'open');
  const w = (await tr.get('/admin/cash')).withdrawals.find((x: any) => x.status === 'pending'); assert.equal(w.name, '公司账户'); await tr.post(`/admin/withdrawals/${w.id}/paid`, { bankRef: 'CO-1' }); await rv.post(`/admin/withdrawals/${w.id}/complete`, { bankRef: 'CO-1' });
  await fundCompany('300000', 'CAP-1'); const c0 = await companyCash(), b = await pos(h2);
  // 撤回提案后可以重新提交
  const p1 = (await dir[0].post(`/admin/capital/${id}/submit`)).proposalId; await dir[0].post(`/admin/proposals/${p1}/cancel`); assert.equal((await capital(id)).status, 'open');
  await signAll((await dir[0].post(`/admin/capital/${id}/submit`)).proposalId);
  const a = await pos(h2), pay = 40n * BigInt(m0.price.minPrice); assert.equal(BigInt(b.balance) - BigInt(a.balance), 40n); assert.equal(BigInt(a.cash.available) - BigInt(b.cash.available), pay); assert.equal(c0 - await companyCash(), pay);
  assert.equal(BigInt(m0.supply) - BigInt((await market()).supply), 40n); assert.equal((await capital(id)).status, 'executed'); assert.equal((await h2.get('/portal/cash')).ledger[0].what, '公司回购款');
});
await test('减资公示:默认 45 天且可设置,期满前不能提交,改设置不影响已发起的减资', async () => {
  assert.equal((await market()).reduceNotice, 45 * 86400);
  for (const c of [comp, h2]) await refused(c.post('/admin/capital/notice', { seconds: 1 }), 'FORBIDDEN');
  for (const seconds of [0, 1.5, 366 * 86400]) await refused(dir[0].post('/admin/capital/notice', { seconds }), 'BAD_REQUEST');
  await refused(dir[0].post('/admin/capital/notice', { seconds: 60, pin: '000000' }), 'BAD_SECRET');
  const [{ resolutionId, decisionHash: ev }] = await passed({ matter: 'reduce', title: '示例公示', shares: '10', price: '1' }), body = { resolutionId };
  const { id } = await dir[0].post('/admin/capital', body), x = await capital(id), now = (await market()).now;
  assert.equal(x.notice, 45 * 86400); assert.equal(x.waiting, true); assert.ok(Math.abs(x.closesAt - now - 45 * 86400) < 60);
  await dir[0].post('/admin/capital/notice', { seconds: 15 }); assert.equal((await market()).reduceNotice, 15); assert.equal((await capital(id)).closesAt, x.closesAt);
  await refused(dir[0].post(`/admin/capital/${id}/submit`), 'IN_NOTICE');
  // 在册股东能看到公示和决议,未持股的人看不到
  const n = (await h2.get('/portal/capital')).notices; assert.equal(n.length, 1); assert.equal(n[0].shares, '10'); assert.equal((await h2.get('/portal/summary')).notices, 1); assert.ok((await h2.req('GET', '/docs/' + ev)).text.includes('示例公示'));
  assert.equal((await n1.get('/portal/capital')).notices.length, (await pos(n1)).balance === '0' ? 0 : 1);
  await dir[0].post(`/admin/capital/${id}/cancel`); assert.equal((await h2.get('/portal/capital')).notices.length, 0);
  // 取消后可以用同一份决议按新的公示期重新发起
  const again = (await dir[0].post('/admin/capital', body)).id, todo = async () => (await dir[0].get('/admin/overview')).todos.find((t: any) => /可以提交多签/.test(t.text))?.n ?? 0;
  const before = await todo(); await refused(dir[0].post(`/admin/capital/${again}/submit`), 'IN_NOTICE');
  await until('公示期满', async () => !(await capital(again)).waiting); assert.equal(await todo(), before + 1);
  const { proposalId } = await dir[0].post(`/admin/capital/${again}/submit`); assert.match((await dir[0].get('/admin/proposals')).items.find((p: any) => p.id === proposalId).title, /已公示 15 秒/);
  await dir[0].post(`/admin/proposals/${proposalId}/cancel`); await dir[0].post(`/admin/capital/${again}/cancel`);
});
await test('减资:等比注销并退款,撤销全部挂单;签署期间持股变化须重新提交', async () => {
  await dir[0].post('/admin/capital/notice', { seconds: 5 });
  const m0 = await market(), lo = plainPrice(m0.price.minPrice), total = 10000n, [{ resolutionId }] = await passed({ matter: 'reduce', title: '示例减资', shares: String(total), price: '2.50' }), { id } = await dir[0].post('/admin/capital', { resolutionId });
  assert.equal((await capital(id)).items.reduce((s: bigint, i: any) => s + BigInt(i.shares), 0n), total); assert.ok(!(await h2.get('/portal/capital')).list.some((x: any) => x.id === id));
  await until('公示期满', async () => !(await capital(id)).waiting);
  const p1 = (await dir[0].post(`/admin/capital/${id}/submit`)).proposalId; await dir[0].post(`/admin/proposals/${p1}/sign`);
  const o = await sell(h2, '2000', lo); await n1.post(`/portal/orders/${o}/buy`, { amount: '1000', price: lo });
  await refused(dir[1].post(`/admin/proposals/${p1}/sign`), 'STALE_PROPOSAL'); await dir[0].post(`/admin/proposals/${p1}/cancel`);
  const before = (await comp.get('/admin/register')).rows, c0 = await companyCash(), b2 = await pos(h2), supply = BigInt(m0.supply);
  // 没有持股的人挂的买单也随减资作废,资金由定时任务解冻
  await comp.post(`/admin/investors/${(await investor('赵示例')).id}/approve`, {}); const x2 = await as('new02'); await x2.post('/portal/deposits', { amount: '100', payer: '赵示例', bankRef: 'BID-1' });
  const dep = (await tr.get('/admin/cash')).deposits.find((d: any) => d.bankRef === 'BID-1'); await tr.post(`/admin/deposits/${dep.id}/propose`, { amount: '100', payer: '赵示例', bankRef: 'BID-1' }); await rv.post(`/admin/deposits/${dep.id}/confirm`, { amount: '100', bankRef: 'BID-1' });
  const bidId = await bid(x2, '2', lo); assert.notEqual((await pos(x2)).cash.locked, '0');
  const p2 = (await dir[0].post(`/admin/capital/${id}/submit`)).proposalId; assert.ok((await dir[1].get('/admin/proposals')).items.find((p: any) => p.id === p2).detail.lines.length === before.length); await signAll(p2);
  const after = new Map<string, any>((await comp.get('/admin/register')).rows.map((r: any) => [r.investorId, r])); let cut = 0n;
  for (const r of before) { const n = BigInt(r.balance) - BigInt(after.get(r.investorId).balance), exact = BigInt(r.balance) * total; cut += n; assert.ok(n * supply > exact - supply && n * supply < exact + supply, `${r.name} 注销 ${n}`); }
  assert.equal(cut, total); assert.equal(c0 - await companyCash(), total * 250n); assert.equal((await order(o)).status, 'cancelled');
  assert.equal((await order(bidId)).status, 'cancelled'); await until('作废买单解冻', async () => (await pos(x2)).cash.locked === '0');
  const a2 = await pos(h2); assert.equal(BigInt(a2.cash.available) - BigInt(b2.cash.available), (BigInt(b2.balance) - BigInt(a2.balance)) * 250n); assert.equal(a2.locked, '0'); assert.equal((await h2.get('/portal/cash')).ledger[0].what, '减资退款');
  // 从头重放链上事件,记录不变
  const now = (await dir[0].get('/admin/capital')).list.map((x: any) => [x.id, x.status, x.tx]); await q("DELETE FROM meta WHERE k='indexed'"); await syncEvents(); assert.deepEqual((await dir[0].get('/admin/capital')).list.map((x: any) => [x.id, x.status, x.tx]), now);
});
stop(); await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(`\n通过 ${pass} 项,失败 ${failed.length} 项${failed.length ? ':' + failed.join(';') : ''}(测试账户密码 ${PASSWORD})`);
process.exit(failed.length ? 1 : 0);
