import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { renderSVG } from 'uqr';
import { CHAIN_NAME } from '../shared/chain-name.ts';

/** 动态验证码（RFC 6238，SHA-1、30 秒、6 位），常见验证器都支持 */
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotpSecret = () => Array.from(randomBytes(32), (b) => ABC[b & 31]).join('');
const bytes = (s: string) => { const bits = Array.from(s, (c) => ABC.indexOf(c).toString(2).padStart(5, '0')).join(''); return Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2))); };

export function totpAt(secret: string, step: number): string {
  const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', bytes(secret)).update(n).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
export const stepNow = () => Math.floor(Date.now() / 30_000);
/** 前后各容许 30 秒误差。返回匹配的时间步，不匹配返回 0 */
export function matchTotp(secret: string, code: string): number {
  const c = Buffer.from(code.normalize('NFKC').replace(/\s/g, '')), now = stepNow();
  return [now, now - 1, now + 1].find((s) => { const x = Buffer.from(totpAt(secret, s)); return x.length === c.length && timingSafeEqual(x, c); }) ?? 0;
}
export const totpQr = (username: string, secret: string) =>
  'data:image/svg+xml;base64,' + Buffer.from(renderSVG(`otpauth://totp/${CHAIN_NAME}:${encodeURIComponent(username)}?secret=${secret}&issuer=${CHAIN_NAME}`)).toString('base64');
