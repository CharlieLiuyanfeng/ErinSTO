import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { keccak256, toHex, encodeAbiParameters } from 'viem';
import { masterKey } from './config.ts';

let mk: Buffer | undefined;
const key = () => (mk ??= masterKey());

export function sealBytes(plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function openBytes(b: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
export const seal = (plain: string): string => sealBytes(Buffer.from(plain, 'utf8')).toString('base64');
export const open = (enc: string): string => openBytes(Buffer.from(enc, 'base64')).toString('utf8');

const kdf = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
export async function hashSecret(s: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await kdf(s, salt, 32)).toString('hex')}`;
}
export async function checkSecret(s: string, stored: string): Promise<boolean> {
  const [salt, h] = stored.split(':');
  return timingSafeEqual(await kdf(s, Buffer.from(salt, 'hex'), 32), Buffer.from(h, 'hex'));
}

export const token = () => randomBytes(32).toString('base64url');
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomHex32 = () => toHex(randomBytes(32));
export const fileHash = (b: Buffer) => keccak256(b);
/** 加盐哈希:链上只出现结果,盐值留在数据库 */
export const saltedHash = (salt: string, value: string) =>
  keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }], [salt as `0x${string}`, value]));
/** 实名比对用:去掉空白并统一大小写和全角字符 */
export const normName = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
