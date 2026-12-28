// 自持密钥：私钥在本人的硬件钱包里，后端只有地址。
// 需要签名时先返回待签内容（错误码 WALLET_SIGNATURE），网页显示二维码，本人签好后带着签名重新提交同一请求。
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { parseTransaction, serializeTransaction, type Hex, type TransactionSerializableLegacy } from 'viem';
import { one, q } from './db.ts';
import { AppError, fail } from './errors.ts';
import { digestOf, readSignature, signedTx, signRequest, type Payload, type QrWallet } from './qr-wallet.ts';

const TTL_MIN = 30; // 待签内容的有效时间
const given = new AsyncLocalStorage<unknown>();
/** 在处理一个请求期间，提供它带来的硬件钱包签名 */
export const withWalletSig = <T>(sig: unknown, fn: () => Promise<T>): Promise<T> => given.run(sig, fn);

type Typed = Extract<Payload, { kind: 'typed' }>['typed'];
export interface SelfSigner {
  self: true; address: Hex; userId: number; wallet: QrWallet; chainId: number;
  signTypedData(t: Typed | any): Promise<Hex>;
  signMessage(m: { message: string }): Promise<Hex>;
  sign(p: { hash: Hex }): Promise<Hex>;
}
export function selfSigner(userId: number, wallet: QrWallet, chainId: number): SelfSigner {
  const s: SelfSigner = {
    self: true, address: wallet.address, userId, wallet, chainId,
    signTypedData: (typed) => take(s, { kind: 'typed', typed }),
    signMessage: ({ message }) => take(s, { kind: 'message', message }),
    // 硬件钱包不签看不到内容的哈希
    sign: async () => fail('这项操作不支持硬件钱包', 'UNSUPPORTED', 409),
  };
  return s;
}

/** 请求里带有对这份内容的有效签名就返回它，否则要求本人签名 */
async function take(s: SelfSigner, p: Payload): Promise<Hex> {
  const digest = digestOf(p), r = await pending(s);
  if (r && r.digest === digest) return readSignature(r.parts, s.wallet, digest, r.id);
  return ask(s, p, digest, Boolean(r));
}
async function pending(s: SelfSigner): Promise<{ id: string; digest: Hex; tx: string | null; parts: unknown } | null> {
  const g = given.getStore() as { id?: unknown; parts?: unknown } | undefined;
  if (!g || typeof g !== 'object') return null;
  const r = await one(`SELECT id, digest, tx FROM sign_requests WHERE id=$1 AND user_id=$2 AND created_at > now() - interval '${TTL_MIN} minutes'`, [String(g.id), s.userId]);
  return r ? { id: r.id, digest: r.digest, tx: r.tx, parts: g.parts } : fail('待签内容已过期，请关闭后重新操作', 'SIGN_EXPIRED', 409);
}
async function ask(s: SelfSigner, p: Payload, digest: Hex, changed: boolean, label?: string): Promise<never> {
  const id = randomUUID();
  await q(`DELETE FROM sign_requests WHERE created_at < now() - interval '1 day'`);
  await q('INSERT INTO sign_requests(id,user_id,digest,tx) VALUES ($1,$2,$3,$4)', [id, s.userId, digest, p.kind === 'tx' ? serializeTransaction(p.tx) : null]);
  const e = new AppError(changed ? '签名期间内容有变化，刚才的签名已作废，请重新签名' : '请用你的硬件钱包签名', 'WALLET_SIGNATURE', 428);
  e.wallet = { id, changed, address: s.address, frames: signRequest(s.wallet, p, s.chainId, id), show: show(p, digest, label) };
  throw e;
}
/** 网页上列出的内容，供本人与硬件钱包屏幕逐项对照 */
function show(p: Payload, digest: Hex, label?: string): [string, string][] {
  if (p.kind === 'message') return [['签名内容', p.message]];
  if (p.kind === 'tx') return [['操作', label ?? ''], ['目标合约', p.tx.to!], ['数据', p.tx.data ?? '0x']];
  const v = (x: unknown): string => Array.isArray(x) ? x.map(v).join('\n') || '无' : String(x);
  const m = p.typed.message, only = p.typed.primaryType === 'SafeTx' ? ['to', 'data', 'nonce'] : Object.keys(m);
  return [...only.map((k): [string, string] => [k, v(m[k])]), ['签名合约', v(p.typed.domain.verifyingContract)], ['摘要', digest]];
}

/** 让本人签一笔交易，返回可以直接发送的内容。Gas 每次估算会不同，所以签名回来后按当初待签的原样发送 */
export async function signTx(s: SelfSigner, tx: TransactionSerializableLegacy, label: string): Promise<Hex> {
  const r = await pending(s);
  if (r?.tx) {
    const t = parseTransaction(r.tx as Hex) as TransactionSerializableLegacy;
    if (t.to?.toLowerCase() === tx.to?.toLowerCase() && t.data === tx.data && t.chainId === tx.chainId && (t.nonce ?? 0) === tx.nonce)
      return signedTx({ ...t, type: 'legacy' }, await readSignature(r.parts, s.wallet, r.digest, r.id));
  }
  const p: Payload = { kind: 'tx', tx };
  return ask(s, p, digestOf(p), Boolean(r), label);
}
