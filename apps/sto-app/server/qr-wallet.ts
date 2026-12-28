// 与离线硬件钱包交换二维码。格式是 ERC-4527（Keystone、OneKey Pro 等支持）：网页显示待签内容，钱包扫码签名，网页再扫回签名。
// 这里只处理公开数据，私钥始终在硬件钱包里。
import { ECDH, randomUUID } from 'node:crypto';
import ur from '@keystonehq/bc-ur-registry';
import { HDKey } from '@scure/bip32';
import { getAddress, hashMessage, hashTypedData, isAddressEqual, keccak256, parseSignature, recoverAddress, serializeSignature, serializeTransaction, toHex, type Hex, type TransactionSerializableLegacy } from 'viem';
import { publicKeyToAddress } from 'viem/accounts';
import { fail } from './errors.ts';

const { CryptoKeypath, PathComponent, extend, URRegistryDecoder, CryptoHDKey, CryptoMultiAccounts, DataItem } = ur as any;
const FRAGMENT = 300; // 每帧的字节数。太大时屏幕二维码过密，摄像头难以识别
const SIGN_REQUEST = new extend.RegistryType('eth-sign-request', 401), UUID_TAG = 37;

export interface QrWallet { address: Hex; path: string; xfp: string }
export type Payload =
  | { kind: 'typed'; typed: { domain: Record<string, unknown>; types: Record<string, readonly { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> } }
  | { kind: 'message'; message: string }
  | { kind: 'tx'; tx: TransactionSerializableLegacy };

const DOMAIN = [['name', 'string'], ['version', 'string'], ['chainId', 'uint256'], ['verifyingContract', 'address']];
const big = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
/** 钱包要求写明 EIP712Domain，字段与 domain 里实际出现的一致 */
const typedJson = (t: Extract<Payload, { kind: 'typed' }>['typed']) => JSON.stringify({ ...t, types: { EIP712Domain: DOMAIN.filter(([n]) => n in t.domain).map(([name, type]) => ({ name, type })), ...t.types } }, big);

export function digestOf(p: Payload): Hex {
  if (p.kind === 'typed') return hashTypedData(p.typed as any);
  return p.kind === 'message' ? hashMessage(p.message) : keccak256(serializeTransaction(p.tx));
}

function keypath(path: string, xfp: string) {
  const parts = path.replace(/^m\//, '').split('/').map((x) => new PathComponent({ index: parseInt(x, 10), hardened: x.endsWith("'") }));
  return new CryptoKeypath(parts, Buffer.from(xfp, 'hex'));
}

/** 生成给钱包扫的二维码内容。内容长时分成多帧轮流显示，后一半是冗余帧，漏扫几帧也能拼出来 */
export function signRequest(w: QrWallet, p: Payload, chainId: number, id: string = randomUUID()): string[] {
  const [type, data] = p.kind === 'typed' ? [2, Buffer.from(typedJson(p.typed), 'utf8')] : p.kind === 'message' ? [3, Buffer.from(p.message, 'utf8')] : [1, Buffer.from(serializeTransaction(p.tx).slice(2), 'hex')];
  const path = keypath(w.path, w.xfp), item = path.toDataItem();
  item.setTag(path.getRegistryType().getTag());
  const map = { 1: new DataItem(Buffer.from(id.replaceAll('-', ''), 'hex'), UUID_TAG), 2: data, 3: type, 4: chainId, 5: item, 6: Buffer.from(w.address.slice(2), 'hex'), 7: 'STO' };
  return frames(SIGN_REQUEST, new DataItem(map));
}
function frames(type: any, data: any): string[] {
  class Item extends extend.RegistryItem { getRegistryType = () => type; toDataItem = () => data; }
  const enc = (new Item() as any).toUREncoder(FRAGMENT), n = enc.fragmentsLength;
  return Array.from({ length: n === 1 ? 1 : n * 2 }, () => String(enc.nextPart()).toUpperCase());
}

/** 拼出钱包显示的二维码。还没扫全时返回 null */
function decode(parts: unknown): { type: string; cbor: Buffer } | null {
  if (!Array.isArray(parts) || !parts.length || parts.length > 400 || parts.some((x) => typeof x !== 'string' || x.length > 4000)) return fail('没有收到钱包的二维码');
  const d = new URRegistryDecoder();
  for (const x of parts as string[]) { try { d.receivePart(x.trim()); } catch { fail('这不是硬件钱包的二维码', 'BAD_QR'); } if (d.isComplete()) break; }
  if (!d.isComplete()) return null;
  if (!d.isSuccess()) fail('钱包二维码读取有误，请重新扫描', 'BAD_QR');
  const u = d.resultUR();
  return { type: u.type, cbor: u.cbor };
}
const incomplete = () => fail('二维码还没有扫全，请继续对准', 'QR_INCOMPLETE');

/** 读取钱包导出的以太坊账户，取第一个地址 */
export function readAccount(parts: unknown): QrWallet {
  const r = decode(parts) ?? incomplete();
  let keys: any[], master: Buffer | undefined;
  try {
    if (r.type === 'crypto-hdkey') keys = [CryptoHDKey.fromCBOR(r.cbor)];
    else if (r.type === 'crypto-multi-accounts') { const m = CryptoMultiAccounts.fromCBOR(r.cbor); keys = m.getKeys(); master = m.getMasterFingerprint(); }
    else return fail('请在钱包上选择连接 MetaMask 或以太坊软件钱包，再扫描显示的二维码', 'BAD_QR');
  } catch (e: any) { if (e.code === 'BAD_QR') throw e; return fail('读不出钱包的账户信息，请重新扫描', 'BAD_QR'); }
  for (const k of keys) {
    const base = k.getOrigin()?.getPath(), xfp = (k.getOrigin()?.getSourceFingerprint() ?? master)?.toString('hex');
    if (!base || !xfp || !/^44'\/60'\/\d+'(\/\d+){0,2}$/.test(base)) continue;
    const pub = new Uint8Array(k.getKey()), chainCode = k.getChainCode(), rest = base.split('/').length === 3 ? [0, 0] : base.split('/').length === 4 ? [0] : [];
    if (rest.length && !chainCode) continue;
    const key = rest.length ? rest.reduce((h, i) => h.deriveChild(i), new HDKey({ publicKey: pub, chainCode: new Uint8Array(chainCode) })).publicKey! : pub;
    return { address: publicKeyToAddress(uncompressed(key)), path: `m/${[base, ...rest].join('/')}`, xfp };
  }
  return fail('钱包二维码里没有以太坊账户', 'BAD_QR');
}
const uncompressed = (k: Uint8Array): Hex => `0x${ECDH.convertKey(k, 'secp256k1', undefined, 'hex', 'uncompressed')}`;

/** 读取钱包返回的签名并核对：必须对应这次的请求，且由登记的地址签出 */
export async function readSignature(parts: unknown, w: QrWallet, digest: Hex, id: string): Promise<Hex> {
  const r = decode(parts) ?? incomplete();
  if (r.type !== 'eth-signature') fail('这不是签名结果。请在钱包上确认签名后，再扫描它显示的二维码', 'BAD_QR');
  const m = extend.decodeToDataItem(r.cbor).getData(), rid = m[1]?.getData?.() as Buffer | undefined, sig = m[2] as Buffer | undefined;
  if (rid && rid.toString('hex') !== id.replaceAll('-', '')) fail('这是另一次操作的签名，请扫描当前这一次的结果', 'WRONG_SIGNATURE', 409);
  if (!sig || sig.length < 65) return fail('签名格式不正确，请重新签名', 'WRONG_SIGNATURE', 409);
  // 各家钱包的 v 写法不同（0/1、27/28、带 chainId），所以不看 v，用恢复出的地址判断
  const [rr, s] = [toHex(sig.subarray(0, 32)), toHex(sig.subarray(32, 64))];
  for (const yParity of [0, 1] as const) {
    const hex = serializeSignature({ r: rr, s, yParity });
    if (await recovers(digest, hex, w.address)) return hex;
  }
  return fail(`签名不是由登记的钱包 ${getAddress(w.address)} 签出，请确认用的是本人登记的钱包和账户`, 'WRONG_SIGNATURE', 409);
}
export const recovers = async (hash: Hex, signature: Hex, address: Hex): Promise<boolean> => { try { return isAddressEqual(await recoverAddress({ hash, signature }), address); } catch { return false; } };
export const signedTx = (tx: TransactionSerializableLegacy, sig: Hex): Hex => { const { r, s, yParity } = parseSignature(sig); return serializeTransaction(tx, { r, s, v: BigInt(tx.chainId! * 2 + 35 + yParity) }); };
