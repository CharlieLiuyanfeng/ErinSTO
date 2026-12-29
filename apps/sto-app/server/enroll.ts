// 登记硬件钱包：本人扫码导出地址，再在正式链的链编号上试签一次提案和一次交易，得到一串登记码。
// 登记码只含地址和两个签名，不含私钥，也不需要数据库和区块链。
import type { FastifyInstance } from 'fastify';
import { getAddress, isAddress, type Hex } from 'viem';
import { CHAIN_NAME } from '../shared/chain-name.ts';
import { fail } from './errors.ts';
import { digestOf, readAccount, readSignature, recovers, signRequest, type Payload, type QrWallet } from './qr-wallet.ts';

export interface Enrolled extends QrWallet { chainId: number }
const TYPED_ID = '00000000-0000-4000-8000-000000000001', TX_ID = '00000000-0000-4000-8000-000000000002';

/** 试签的两份内容。交易发给自己、金额为 0，nonce 大到永远用不到，所以即使泄露也不能执行 */
const typedTest = (w: QrWallet, chainId: number): Payload => ({ kind: 'typed', typed: { domain: { name: `${CHAIN_NAME} Wallet Enrollment`, version: '1', chainId }, primaryType: 'Enroll',
  types: { Enroll: [{ name: 'wallet', type: 'address' }, { name: 'purpose', type: 'string' }] }, message: { wallet: w.address, purpose: '登记为签名钱包' } } });
const txTest = (w: QrWallet, chainId: number): Payload => ({ kind: 'tx', tx: { type: 'legacy', chainId, to: w.address, data: `0x00000000${'00'.repeat(32)}`, gasPrice: 0n, gas: 100_000n, nonce: 999_999_999 } });

const wallet = (v: any): QrWallet => (v && isAddress(v.address) && /^m\/44'\/60'\/\d+'(\/\d+){2}$/.test(v.path) && /^[0-9a-f]{8}$/.test(v.xfp) ? { address: getAddress(v.address), path: v.path, xfp: v.xfp } : fail('钱包信息不完整，请重新扫描'));

/** 核对登记码，返回钱包。签名不对或不是这条链的都不接受 */
export async function readEnrollment(code: string, chainId: number): Promise<Enrolled> {
  let j: any;
  try { j = JSON.parse(Buffer.from(code.trim(), 'base64url').toString('utf8')); } catch { return fail('登记码不完整，请重新复制'); }
  if (j?.chainId !== chainId) fail(`登记码是为链编号 ${j?.chainId ?? '未知'} 生成的，应为 ${chainId}`);
  const w = wallet(j);
  for (const [sig, p] of [[j.typed, typedTest(w, chainId)], [j.tx, txTest(w, chainId)]] as const) if (!(await recovers(digestOf(p), sig as Hex, w.address))) fail('登记码里的签名与地址不符，请重新登记');
  return { ...w, chainId };
}

export function enrollRoutes(app: FastifyInstance, chainId: number) {
  app.get('/api/enroll', async () => ({ chainId, chainName: CHAIN_NAME }));
  app.post('/api/enroll/account', async (req: any) => {
    const w = readAccount(req.body?.parts);
    return { wallet: w, typed: signRequest(w, typedTest(w, chainId), chainId, TYPED_ID), tx: signRequest(w, txTest(w, chainId), chainId, TX_ID) };
  });
  // 两步各自核对，第一步签完就能知道钱包是否支持
  app.post('/api/enroll/check', async (req: any) => {
    const w = wallet(req.body?.wallet), step = req.body?.step === 'tx' ? 'tx' : 'typed';
    return { signature: await readSignature(req.body?.parts, w, digestOf((step === 'tx' ? txTest : typedTest)(w, chainId)), step === 'tx' ? TX_ID : TYPED_ID) };
  });
  app.post('/api/enroll/code', async (req: any) => {
    const w = wallet(req.body?.wallet), code = Buffer.from(JSON.stringify({ ...w, chainId, typed: req.body?.typed, tx: req.body?.tx })).toString('base64url');
    await readEnrollment(code, chainId);
    return { code };
  });
}
