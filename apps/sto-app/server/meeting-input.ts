import type { Hex } from 'viem';
import { str } from './auth.ts';
import { fileHash, sealBytes } from './crypto.ts';
import { one, q } from './db.ts';
import { fail } from './errors.ts';
import type { MeetingBody, MotionBody } from './meeting.ts';
import { cents, intId, qty } from './routes-portal.ts';

const MAX_FILE = 10 * 1024 * 1024;
/** 保存上传的附件，返回内容哈希 */
export async function saveUpload(userId: number, b: any): Promise<{ hash: Hex }> {
  const buf = Buffer.from(str(b.content, '文件内容', MAX_FILE * 2), 'base64');
  if (!buf.length || buf.length > MAX_FILE) fail('文件为空或超过 10 MB');
  const h = fileHash(buf);
  await q('INSERT INTO documents(hash,name,mime,content,uploaded_by,sealed) VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT DO NOTHING', [h, str(b.name, '文件名', 200), str(b.mime || 'application/octet-stream', '类型', 100), sealBytes(buf), userId]);
  return { hash: h };
}

/** 检查股东会表单的格式。holder 是提议的股东，只能引用自己上传的附件，避免借议案读到别人的文件 */
export async function meetingBody(b: any, holder?: number): Promise<MeetingBody> {
  const list = Array.isArray(b.motions) ? b.motions : [];
  if (list.length > 10) fail('一次股东会最多 10 项议案');
  const motions = await Promise.all(list.map(async (x: any): Promise<MotionBody> => {
    let evidenceHash: string | undefined;
    if (x?.evidenceHash) {
      const h = String(x.evidenceHash).toLowerCase(), d = /^0x[0-9a-f]{64}$/.test(h) ? await one('SELECT uploaded_by FROM documents WHERE hash=$1', [h]) : undefined;
      if (!d || (holder && d.uploaded_by !== holder)) fail('请先上传议案附件');
      evidenceHash = h;
    }
    const kind = x?.matter, reduce = kind === 'reduce';
    return { matter: kind, special: x?.special === true, title: x?.title, body: x?.body, evidenceHash,
      ...(['issue', 'buyback', 'reduce'].includes(kind) ? { price: cents(x.price, reduce ? '每枚退款' : '单价') } : {}),
      ...(kind === 'buyback' || reduce ? { shares: qty(x.shares, reduce ? '减资股数' : '回购股数') } : {}),
      ...(kind === 'buyback' ? { offers: [{ investor: intId(x.investor), shares: 0n }] } : {}),
      ...(kind === 'issue' ? { offers: (Array.isArray(x.offers) ? x.offers.slice(0, 51) : []).map((o: any) => ({ investor: intId(o?.investor), shares: qty(o?.shares, '认购股数') })) } : {}),
      ...(kind === 'directors' ? { removed: typeof x.removed === 'string' ? x.removed : '', candidate: x.candidate ? { username: x.candidate.username, name: x.candidate.name, wallet: typeof x.candidate.wallet === 'string' ? x.candidate.wallet : '' } : undefined } : {}) };
  }));
  return { title: str(b.title, '会议名称', 60), startsAt: b.startsAt ? Number(b.startsAt) : 0, duration: Number(b.duration), motions };
}
