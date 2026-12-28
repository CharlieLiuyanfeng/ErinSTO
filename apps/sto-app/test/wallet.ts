// 自持密钥:董事和审计机构用模拟硬件钱包签名。需要一条本地链和一套新部署的合约,使用临时数据库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sto-wallet-'));
process.env.DATABASE_URL = process.env.E2E_DATABASE_URL ?? ''; // 必须是空的测试库
process.env.SELF_CUSTODY = '1'; process.env.SEED_HOLDERS = '3';
const { boot, buildApp } = await import('../server/main.ts');
const chain = await import('../server/chain.ts');
const { seed } = await import('../scripts/seed.ts');
const { closeDb, one, q } = await import('../server/db.ts');
const { Client, Refused } = await import('../scripts/client.ts');
const { Device } = await import('./device.ts');

let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void>) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
const dev = new Device(), auto = (ask: any) => dev.sign(ask.frames);
const refused = async (p: Promise<unknown>, code: string) => { try { await p; } catch (e) { if (!(e instanceof Refused)) throw e; assert.equal(e.code, code, e.message); return e; } assert.fail('应当被拒绝,但成功了:' + code); };

await boot(); Client.device = auto; await seed((m) => console.log('  ' + m), { supply: 1_000_000, price: '10.00' });
const app = await buildApp(), as = (n: string) => new Client(app, n).login();
const [d1, d2, d3, comp, aud] = await Promise.all(['director1', 'director2', 'director3', 'compliance', 'auditor'].map(as));
/** 先取待签内容,再由调用者决定怎么签 */
const ask = async (c: any, url: string, body: object = {}) => { Client.device = undefined; try { return (await refused(c.post(url, body), 'WALLET_SIGNATURE')).wallet; } finally { Client.device = auto; } };
const band = async (percentBps: number) => (await d1.post('/admin/proposals', { kind: 'rofr', enabled: true, noticeSeconds: percentBps })).id as number;
const signed = async (id: number) => (await one('SELECT count(*)::int n FROM gov_signatures WHERE proposal_id=$1', [id]))!.n;

await test('后端没有董事和审计机构的私钥,初始化和首个净值仍走完', async () => {
  const r = await q("SELECT u.role, w.key_enc, w.path FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.role IN ('director','auditor')");
  assert.equal(r.length, 6); assert.ok(r.every((x) => x.key_enc === null && x.path));
  assert.ok((await d1.get('/status')).live);
});
await test('只请求不签名:不留签名、不发交易;别的钱包的签名、上一次的签名都不接受', async () => {
  const id = await band(120), url = `/admin/proposals/${id}/sign`, a = await ask(d1, url);
  assert.equal(await signed(id), 0);
  const mine = await dev.sign(a.frames), b = await ask(d2, url);
  await refused(d2.post(url, { walletSig: { id: b.id, parts: mine } }), 'WRONG_SIGNATURE');
  await refused(d2.post(url, { walletSig: { id: a.id, parts: mine } }), 'SIGN_EXPIRED'); // 待签内容按人区分
  assert.equal(await signed(id), 0);
  await d1.post(url, { walletSig: { id: a.id, parts: mine } }); assert.equal(await signed(id), 1);
});
await test('三人签满即执行,由定时任务账户代发,董事不用为发送再签', async () => {
  const id = await band(180), url = `/admin/proposals/${id}/sign`;
  await d1.post(url); await d2.post(url); const r = await d3.post(url); assert.equal(r.executed, true);
  assert.equal((await chain.pub.getTransaction({ hash: r.hash })).from.toLowerCase(), chain.serviceAccount().address.toLowerCase());
});
await test('签名期间另一份提案先执行:旧签名作废,提示重新签', async () => {
  const x = await band(240), y = await band(300), url = `/admin/proposals/${y}/sign`, a = await ask(d1, url), parts = await dev.sign(a.frames);
  for (const d of [d1, d2, d3]) await d.post(`/admin/proposals/${x}/sign`);
  const e = await refused(d1.post(url, { walletSig: { id: a.id, parts } }), 'WALLET_SIGNATURE');
  assert.equal(e.wallet.changed, true); assert.equal(await signed(y), 0);
  await d1.post(url, { walletSig: { id: e.wallet.id, parts: await dev.sign(e.wallet.frames) } }); assert.equal(await signed(y), 1);
});
await test('审计机构复核冻结:本人签整笔交易,后端按原样转发;驳回不能用批准的签名', async () => {
  const inv = (await comp.get('/admin/investors')).list.find((r: any) => r.name === '示例股东03'), ev = await comp.doc('依据.txt', '虚构的依据');
  const { caseId } = await comp.post('/admin/cases/freeze', { investor: inv.id, evidenceHash: ev }), url = `/admin/cases/${caseId}/review`;
  const before = (await one('SELECT count(*)::int n FROM tx_log'))!.n, a = await ask(aud, url, { approve: true }), parts = await dev.sign(a.frames);
  assert.equal((await one('SELECT count(*)::int n FROM tx_log'))!.n, before);
  await refused(aud.post(url, { approve: false, reason: '测试', walletSig: { id: a.id, parts } }), 'WALLET_SIGNATURE');
  const r = await aud.post(url, { approve: true, walletSig: { id: a.id, parts } });
  assert.equal((await chain.pub.getTransaction({ hash: r.tx })).from.toLowerCase(), a.address.toLowerCase());
  assert.equal((await comp.get('/admin/investors')).list.find((x: any) => x.id === inv.id).frozen, true);
});
await test('待签内容过期后不能再用', async () => {
  const id = await band(360), url = `/admin/proposals/${id}/sign`, a = await ask(d1, url);
  await q("UPDATE sign_requests SET created_at = now() - interval '31 minutes' WHERE id=$1", [a.id]);
  await refused(d1.post(url, { walletSig: { id: a.id, parts: await dev.sign(a.frames) } }), 'SIGN_EXPIRED');
});
console.log(`\n通过 ${pass} 项,失败 ${failed} 项`);
await app.close(); await closeDb(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
