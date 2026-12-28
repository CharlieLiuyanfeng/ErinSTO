import { audit, one, q } from './db.ts';
import { fail } from './errors.ts';
import { span } from '../shared/duration.ts';

/**
 * 减资公示期。合约没有这项限制，由后端计时，所以存在数据库里。
 * 默认 45 天：公司法第 224 条，未接到通知的债权人自公告之日起四十五日内可以要求清偿或担保。
 */
export const DEFAULT_REDUCTION_NOTICE = 45 * 86400;
const KEY = 'reduction_notice', MAX = 365 * 86400;
export const reductionNotice = async (): Promise<number> => Number((await one('SELECT v FROM meta WHERE k=$1', [KEY]))?.v ?? DEFAULT_REDUCTION_NOTICE);
export async function setReductionNotice(userId: number, seconds: number): Promise<void> {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX) fail('减资公示期须在 1 秒至 365 天之间');
  const before = await reductionNotice();
  await q('INSERT INTO meta VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2', [KEY, String(seconds)]);
  await audit(userId, '修改减资公示期', { from: span(before), to: span(seconds) });
}
