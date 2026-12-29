// 模拟硬件钱包。用 Keystone 官方的二维码库解析请求、生成签名二维码，与后端自己的实现互相验证。只用公开的测试助记词。
import { createRequire } from 'node:module';
import { pbkdf2Sync } from 'node:crypto';
import type { EthSignRequest as Req } from '@keystonehq/bc-ur-registry-eth';
import { HDKey } from '@scure/bip32';
import { keccak256, toHex, type Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

// 这个包的 ESM 版本在 Node 里不能直接 import，改用它的 CommonJS 版本
const { CryptoHDKey, CryptoKeypath, CryptoMultiAccounts, ETHSignature, EthSignRequest, PathComponent, URRegistryDecoder } = createRequire(import.meta.url)('@keystonehq/bc-ur-registry-eth') as typeof import('@keystonehq/bc-ur-registry-eth');
export const WORDS = 'test test test test test test test test test test test junk';
const h = (index: number) => new PathComponent({ index, hardened: true });
const fingerprint = (k: HDKey) => Buffer.from(k.fingerprint.toString(16).padStart(8, '0'), 'hex');

export class Device {
  root: HDKey;
  constructor(words = WORDS) { this.root = HDKey.fromMasterSeed(pbkdf2Sync(words, 'mnemonic', 2048, 64, 'sha512')); }
  get xfp() { return fingerprint(this.root).toString('hex'); }
  private accountKey() {
    const k = this.root.derive("m/44'/60'/0'");
    return new CryptoHDKey({ isMaster: false, key: Buffer.from(k.publicKey!), chainCode: Buffer.from(k.chainCode!), origin: new CryptoKeypath([h(44), h(60), h(0)], fingerprint(this.root)), name: 'Keystone', note: 'account.standard' });
  }
  /** 连接软件钱包时显示的二维码。大多数钱包用 crypto-hdkey */
  exportAccount = () => parts(this.accountKey());
  /** 有些钱包一次导出多个账户，内容较长，会分成多帧 */
  exportMulti = (fragment = 40) => parts(new CryptoMultiAccounts(fingerprint(this.root), [this.accountKey()], 'Simulator'), fragment);
  /** 扫描网页上的二维码。看到的内容交给 look，相当于本人在钱包屏幕上核对；返回签名二维码 */
  async sign(frames: string[], look?: (r: Req) => void, v: 'recovery' | 'eip155' | '27' = '27'): Promise<string[]> {
    const d = new URRegistryDecoder();
    for (const f of frames) { d.receivePart(f); if (d.isComplete()) break; }
    if (!d.isSuccess()) throw new Error('模拟钱包没有读全二维码');
    const r = EthSignRequest.fromCBOR(d.resultUR().cbor);
    if (r.getSourceFingerprint()!.toString('hex') !== this.xfp) throw new Error('模拟钱包:指纹不符,不是这个钱包的请求');
    look?.(r);
    const acct = privateKeyToAccount(toHex(this.root.derive('m/' + r.getDerivationPath()).privateKey!)), data = r.getSignData();
    let sig: Hex;
    if (r.getDataType() === 2) { const { types: { EIP712Domain: _, ...types }, ...t } = JSON.parse(data.toString('utf8')); sig = await acct.signTypedData({ ...t, types }); }
    else if (r.getDataType() === 3) sig = await acct.signMessage({ message: data.toString('utf8') });
    else sig = await acct.sign({ hash: keccak256(data) });
    const b = Buffer.from(sig.slice(2), 'hex'), y = b[64] - 27;
    const tail = v === 'recovery' ? Buffer.from([y]) : v === '27' ? Buffer.from([27 + y]) : Buffer.from(((r.getChainId() ?? 0) * 2 + 35 + y).toString(16).padStart(8, '0'), 'hex');
    return parts(new ETHSignature(Buffer.concat([b.subarray(0, 64), tail]), r.getRequestId()));
  }
}
const parts = (item: any, fragment = 400): string[] => { const e = item.toUREncoder(fragment); return Array.from({ length: e.fragmentsLength }, () => String(e.nextPart()).toUpperCase()); };

/** 测试环境的岗位私钥都来自同一套公开助记词，找出它对应的派生路径 */
export function walletOf(key: Hex) {
  const address = privateKeyToAccount(key).address;
  for (let i = 0; i < 60; i++) if (mnemonicToAccount(WORDS, { addressIndex: i }).address === address) return { address, path: `m/44'/60'/0'/0/${i}`, xfp: new Device().xfp };
  throw new Error('不是测试助记词的私钥');
}
