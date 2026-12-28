import { randomInt } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { token } from './crypto.ts';

/**
 * 图形验证码。图片由后端自己画，不依赖外部服务。
 * 图片是位图而不是 SVG：SVG 里的笔画可以直接解析出数字。
 * 答案只存在内存里，重启后旧图作废，换一张即可。
 */
const TTL = 5 * 60_000, MAX_OPEN = 5000, LENGTH = 4;
const DIGITS = '023456789'; // 不用 1，容易和 7 混淆
const pending = new Map<string, { answer: string; expires: number }>();

export const randomDigits = () => Array.from({ length: LENGTH }, () => DIGITS[randomInt(DIGITS.length)]).join('');

export function issueCaptcha(answer = randomDigits()): { id: string; image: string } {
  const now = Date.now();
  // Map 按加入顺序排列，最早的在最前
  for (const [k, v] of pending) { if (v.expires > now && pending.size < MAX_OPEN) break; pending.delete(k); }
  const id = token();
  pending.set(id, { answer, expires: now + TTL });
  return { id, image: 'data:image/png;base64,' + draw(answer).toString('base64') };
}
/** 核对答案。每张图只能用一次，答错也作废 */
export function takeCaptcha(id: unknown, answer: unknown): boolean {
  if (typeof id !== 'string' || typeof answer !== 'string') return false;
  const c = pending.get(id);
  pending.delete(id);
  // 手机输入法可能输入全角数字
  return !!c && c.expires > Date.now() && c.answer === answer.normalize('NFKC').replace(/\s/g, '');
}

// ---------- 绘图 ----------
type P = [number, number];
const W = 280, H = 96;
/** 椭圆弧，角度制，0 度朝右，顺时针为正 */
const arc = (cx: number, cy: number, rx: number, ry: number, from: number, to: number): P[] =>
  Array.from({ length: 13 }, (_, i) => { const a = (from + (to - from) * i / 12) * Math.PI / 180; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
/** 数字的笔画，坐标范围约为宽 -0.5 至 0.5、高 -1 至 1 */
const GLYPH: Record<string, P[][]> = {
  0: [arc(0, 0, .52, 1, 0, 360)],
  2: [[...arc(0, -.48, .5, .52, 190, 390), [-.52, 1], [.55, 1]]],
  3: [[...arc(-.04, -.5, .5, .5, 205, 450), ...arc(-.04, .48, .56, .52, 270, 515)]],
  4: [[[.22, 1], [.22, -1], [-.58, .42], [.6, .42]]],
  5: [[[.46, -1], [-.38, -1], [-.44, -.12], ...arc(-.02, .38, .54, .62, 220, 500)]],
  6: [[[.36, -1], [-.3, -.1], ...arc(0, .45, .52, .55, 200, 560)]],
  7: [[[-.52, -1], [.52, -1], [-.14, 1]]],
  8: [arc(0, -.5, .43, .49, 0, 360), arc(0, .5, .54, .51, 0, 360)],
  9: [[[-.36, 1], [.3, .1], ...arc(0, -.45, .52, .55, 20, 380)]],
};
const rnd = (a: number, b: number) => a + (b - a) * randomInt(1 << 20) / (1 << 20);

function draw(text: string): Buffer {
  const px = new Uint8Array(W * H).fill(255);
  const stroke = (pts: P[], half: number, shade: number) => {
    for (let i = 1; i < pts.length; i++) segment(px, pts[i - 1], pts[i], half, shade);
  };
  const phase = rnd(0, 6), wave = rnd(3, 5), step = W / (text.length + .4);
  [...text].forEach((ch, i) => {
    const cx = step * (i + .7) + rnd(-5, 5), cy = H / 2 + rnd(-6, 6), size = rnd(25, 30), turn = rnd(-.3, .3), slant = rnd(-.25, .25);
    const place = ([x, y]: P): P => {
      const u = (x - y * slant) * size, v = y * size, X = cx + u * Math.cos(turn) - v * Math.sin(turn), Y = cy + u * Math.sin(turn) + v * Math.cos(turn);
      return [X + wave * Math.sin(Y / 15 + phase), Y + wave * Math.sin(X / 24 + phase)];
    };
    const half = rnd(2.6, 3.6);
    for (const s of GLYPH[ch]) stroke(s.map(place), half, 30);
  });
  // 干扰线与字同色，不能靠颜色去掉
  for (let i = 0; i < 3; i++) {
    const y = rnd(15, H - 15), amp = rnd(6, 18), len = rnd(35, 70), p = rnd(0, 6), tilt = rnd(-.12, .12);
    stroke(Array.from({ length: 41 }, (_, k): P => [k * W / 40, y + (k * W / 40 - W / 2) * tilt + amp * Math.sin(k * W / 40 / len + p)]), rnd(.8, 1.3), 30);
  }
  for (let i = 0; i < 90; i++) { const x = rnd(0, W), y = rnd(0, H); segment(px, [x, y], [x + rnd(-3, 3), y + rnd(-3, 3)], 1, 90); }
  return png(px);
}
function segment(px: Uint8Array, [ax, ay]: P, [bx, by]: P, half: number, shade: number) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1, m = half + 1;
  for (let y = Math.max(0, Math.floor(Math.min(ay, by) - m)); y <= Math.min(H - 1, Math.max(ay, by) + m); y++)
    for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - m)); x <= Math.min(W - 1, Math.max(ax, bx) + m); x++) {
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
      const ink = Math.max(0, Math.min(1, half + .5 - Math.hypot(x - ax - t * dx, y - ay - t * dy)));
      px[y * W + x] = Math.min(px[y * W + x], Math.round(255 - (255 - shade) * ink));
    }
}
/** 8 位灰度 PNG */
function png(px: Uint8Array): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head[8] = 8;
  const rows = Buffer.alloc((W + 1) * H);
  for (let y = 0; y < H; y++) rows.set(px.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
