// 硬件钱包登记和二维码格式。不需要区块链和数据库,用模拟钱包(Keystone 官方二维码库)核对。
import assert from 'node:assert/strict';
import { mnemonicToAccount } from 'viem/accounts';
import Fastify from 'fastify';
import { enrollRoutes, readEnrollment } from '../server/enroll.ts';
import { digestOf, readAccount, readSignature, signRequest, type Payload } from '../server/qr-wallet.ts';
import { matchStaff, selfCustody, type StaffRow } from '../scripts/staff-production.ts';
import { Device, WORDS } from './device.ts';

const CHAIN = 20261228;
let pass = 0, failed = 0;
const test = async (name: string, f: () => Promise<void> | void) => { try { await f(); pass++; console.log(`  通过 ${name}`); } catch (e: any) { failed++; console.log(`  失败 ${name}\n    ${e.stack}`); } };
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const dev = new Device(), other = new Device(OTHER), w = readAccount(dev.exportAccount());
const app = Fastify(); app.setErrorHandler((e: any, _q, r) => { void r.status(e.status ?? 500).send({ error: e.message, code: e.code }); }); enrollRoutes(app, CHAIN);
const post = async (url: string, payload: object) => { const r = await app.inject({ method: 'POST', url: '/api/enroll/' + url, payload }); return r.json(); };
const enroll = async (d: Device) => {
  const a = await post('account', { parts: d.exportAccount() });
  const typed = (await post('check', { wallet: a.wallet, step: 'typed', parts: await d.sign(a.typed) })).signature, tx = (await post('check', { wallet: a.wallet, step: 'tx', parts: await d.sign(a.tx, undefined, 'eip155') })).signature;
  return (await post('code', { wallet: a.wallet, typed, tx })).code as string;
};

await test('读取账户:地址与标准派生路径一致,支持单账户和多账户两种二维码', () => {
  assert.equal(w.address, mnemonicToAccount(WORDS).address); assert.equal(w.path, "m/44'/60'/0'/0/0"); assert.equal(w.xfp, dev.xfp);
  const multi = dev.exportMulti(); assert.ok(multi.length > 1); assert.deepEqual(readAccount(multi), w); assert.deepEqual(readAccount([...multi].reverse()), w);
  assert.throws(() => readAccount(multi.slice(1)), (e: any) => e.code === 'QR_INCOMPLETE'); assert.throws(() => readAccount(['https://example.invalid']), (e: any) => e.code === 'BAD_QR');
});
await test('三类内容:钱包看到的与后端要签的一致,三种 v 写法都能识别', async () => {
  const typed: Payload = { kind: 'typed', typed: { domain: { chainId: CHAIN, verifyingContract: w.address }, primaryType: 'SafeTx', types: { SafeTx: [{ name: 'to', type: 'address' }, { name: 'data', type: 'bytes' }, { name: 'nonce', type: 'uint256' }] }, message: { to: w.address, data: `0x${'ab'.repeat(6000)}`, nonce: 7n } } };
  const tx: Payload = { kind: 'tx', tx: { type: 'legacy', chainId: CHAIN, to: w.address, data: '0x1234', gasPrice: 0n, gas: 500_000n, nonce: 0 } }, message: Payload = { kind: 'message', message: '启用系统\n总股数 10000000' };
  for (const p of [typed, tx, message]) for (const v of ['27', 'recovery', 'eip155'] as const) {
    const id = crypto.randomUUID(), frames = signRequest(w, p, CHAIN, id);
    if (p === typed) assert.ok(frames.length > 20);
    const sig = await dev.sign(frames, (r) => {
      assert.equal(r.getChainId(), CHAIN); assert.equal('0x' + r.getSignRequestAddress()!.toString('hex'), w.address.toLowerCase());
      if (p === message) assert.equal(r.getSignData().toString('utf8'), message.message);
    }, v);
    assert.ok(await readSignature(sig, w, digestOf(p), id));
  }
});
await test('漏扫部分帧时,冗余帧仍能拼出内容', async () => {
  const p: Payload = { kind: 'message', message: '核'.repeat(2000) }, id = crypto.randomUUID(), frames = signRequest(w, p, CHAIN, id);
  assert.ok(await readSignature(await dev.sign(frames.filter((_, i) => i % 5 !== 2)), w, digestOf(p), id));
});
await test('拒绝:别的钱包、别的请求、别的内容、账户二维码当签名', async () => {
  const p: Payload = { kind: 'message', message: '甲' }, id = crypto.randomUUID(), sig = await dev.sign(signRequest(w, p, CHAIN, id)), bad = (c: string) => (e: any) => e.code === c;
  const o = readAccount(other.exportAccount()); assert.notEqual(o.address, w.address);
  await assert.rejects(readSignature(await other.sign(signRequest(o, p, CHAIN, id)), w, digestOf(p), id), bad('WRONG_SIGNATURE'));
  await assert.rejects(readSignature(sig, w, digestOf(p), crypto.randomUUID()), bad('WRONG_SIGNATURE'));
  await assert.rejects(readSignature(sig, w, digestOf({ kind: 'message', message: '乙' }), id), bad('WRONG_SIGNATURE'));
  await assert.rejects(readSignature(dev.exportAccount(), w, digestOf(p), id), bad('BAD_QR'));
});
await test('登记码:走完网页接口得到,改动地址、链编号或签名都无效', async () => {
  const code = await enroll(dev), got = await readEnrollment(code, CHAIN); assert.equal(got.address, w.address);
  await assert.rejects(readEnrollment(code, 20260), /链编号/); await assert.rejects(readEnrollment(code.slice(0, 40), CHAIN), /不完整/);
  const edit = (x: object) => Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(code, 'base64url').toString()), ...x })).toString('base64url');
  await assert.rejects(readEnrollment(edit({ address: readAccount(other.exportAccount()).address }), CHAIN), /签名与地址不符/); await assert.rejects(readEnrollment(edit({ tx: '0x' }), CHAIN), /签名与地址不符/);
});
await test('管理人员名单:董事和审计机构须各有登记码,不能共用钱包', async () => {
  const words = [WORDS, OTHER, 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'], codes = await Promise.all(words.map((x) => enroll(new Device(x))));
  const jobs = ['compliance', 'nav_submitter', 'nav_reviewer', 'treasurer', 'treasury_reviewer', 'reconciler'] as const;
  const list: StaffRow[] = [...['director', 'director', 'auditor'].map((role, i) => ({ username: 'self' + i, role: role as any, name: '自持' + i, wallet: codes[i] })), ...jobs.map((role) => ({ username: role.replace('_', ''), role, name: role }))];
  assert.equal(matchStaff(list, {}, 2).length, 6);
  const s = await selfCustody(list, CHAIN, 2); assert.equal(s.directors.length, 2); assert.equal(s.auditor.row.username, 'self2');
  await assert.rejects(selfCustody(list.map((r, i) => i === 2 ? { ...r, wallet: '' } : r), CHAIN, 2), /没有填写硬件钱包登记码/);
  await assert.rejects(selfCustody(list.map((r, i) => i === 1 ? { ...r, wallet: codes[0] } : r), CHAIN, 2), /同一个地址/);
});
console.log(`\n通过 ${pass} 项,失败 ${failed} 项`);
await app.close();
process.exit(failed ? 1 : 0);
