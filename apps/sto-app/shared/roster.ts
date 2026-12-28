/** 初始股东名册的读取和检查。网页用它即时提示，后端用同一套规则再查一遍 */
export const MAX_HOLDERS = 50;
export interface RosterRow { kind: 'natural' | 'corporate'; name: string; idNumber: string; contact: string; beneficialOwner: string; shares: string }

export const COLUMNS = ['类型', '姓名或企业全称', '证件号码', '联系方式', '实际控制人', '持股数量'] as const;
/** 证件号比对用：去掉空白，统一全角和大小写 */
export const normId = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toUpperCase();
export const idTail = (s: string) => normId(s).slice(-4);

/** 居民身份证校验码（GB 11643） */
export function validResidentId(id: string): boolean {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  return /^\d{17}[\dX]$/.test(id) && '10X98765432'[w.reduce((s, x, i) => s + x * Number(id[i]), 0) % 11] === id[17];
}
/** 统一社会信用代码校验码（GB 32100） */
export function validCreditCode(code: string): boolean {
  const abc = '0123456789ABCDEFGHJKLMNPQRTUWXY', w = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
  return /^[0-9A-HJ-NPQRTUWXY]{18}$/.test(code) && abc[(31 - (w.reduce((s, x, i) => s + x * abc.indexOf(code[i]), 0) % 31)) % 31] === code[17];
}

/** 证件号码一栏的名称：企业用统一社会信用代码 */
export const idLabel = (kind: string) => kind === 'corporate' ? '统一社会信用代码' : '证件号码';
export const CREDIT_CODE_BAD = '统一社会信用代码不正确，请核对 18 位代码';

/** 股数加千位分隔，用于提示文字 */
export const grouped = (n: bigint | string) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');

/** 数字单元格：保留表格里的原文，避免长号码丢失精度 */
export interface NumCell { num: string }
export type Cell = string | NumCell | boolean | Date | null;
const text = (c: Cell | undefined) => c === null || c === undefined ? '' : typeof c === 'string' ? c.trim() : c instanceof Date ? c.toISOString().slice(0, 10) : typeof c === 'object' ? c.num : String(c);

/** 把表格内容转成名册。列按表头文字识别，顺序可以调换；空行跳过 */
export function parseSheet(sheet: Cell[][]): { rows: RosterRow[]; problems: string[] } {
  const at = sheet.findIndex((r) => COLUMNS.every((c) => r.some((x) => text(x).startsWith(c))));
  if (at < 0) return { rows: [], problems: [`没有找到表头。第一张工作表须有这些列：${COLUMNS.join('、')}`] };
  const col = COLUMNS.map((c) => sheet[at].findIndex((x) => text(x).startsWith(c)));
  const rows: RosterRow[] = [], problems: string[] = [];
  sheet.slice(at + 1).forEach((r, i) => {
    const line = at + 2 + i, cells = col.map((c) => r[c]), [kind, name, id, contact, owner, shares] = cells.map(text);
    if (!cells.some((c) => text(c))) return;
    if (kind !== '自然人' && kind !== '法人') problems.push(`第 ${line} 行：类型须填「自然人」或「法人」`);
    // 表格软件的数字只有 15 位有效数字，18 位证件号存成数字时后几位已经变了
    const n = cells[2]; if (n && typeof n === 'object' && 'num' in n && !/^\d{1,15}$/.test(n.num)) problems.push(`第 ${line} 行：证件号码存成了数字，后几位可能已经丢失。请把单元格设为文本格式后重新输入`);
    rows.push({ kind: kind === '法人' ? 'corporate' : 'natural', name, idNumber: id, contact, beneficialOwner: owner, shares: shares.replace(/[,，\s]/g, '').replace(/\.0+$/, '') });
  });
  return { rows, problems };
}

/** 逐行检查并核对合计。返回的问题为空才能导入 */
export function checkRoster(rows: RosterRow[], total: bigint): string[] {
  const out: string[] = [], seen = new Map<string, number>();
  if (!rows.length) return ['名册里没有股东'];
  if (rows.length > MAX_HOLDERS) out.push(`共 ${rows.length} 名股东，超过 ${MAX_HOLDERS} 人上限`);
  let sum = 0n;
  rows.forEach((r, i) => {
    const who = `第 ${i + 1} 名股东${r.name ? `「${r.name}」` : ''}`, id = normId(r.idNumber);
    if (!r.name) out.push(`${who}：缺少姓名或企业全称`);
    if (id.length < 6) out.push(`${who}：证件号码至少 6 位`);
    else if (r.kind === 'natural' && /^\d{17}[\dX]$/.test(id) && !validResidentId(id)) out.push(`${who}：身份证号校验码不对，请核对`);
    else if (r.kind === 'corporate' && /^[0-9A-Z]{18}$/.test(id) && !validCreditCode(id)) out.push(`${who}：统一社会信用代码校验码不对，请核对`);
    if (!r.contact) out.push(`${who}：缺少联系方式`);
    if (r.kind === 'corporate' && !r.beneficialOwner) out.push(`${who}：法人须填写实际控制人`);
    if (!/^\d{1,30}$/.test(r.shares) || BigInt(r.shares) === 0n) out.push(`${who}：持股数量须为大于 0 的整数`); else sum += BigInt(r.shares);
    if (id && seen.has(id)) out.push(`${who}：证件号码与第 ${seen.get(id)} 名股东重复。同一人的持股请合并成一行`); else if (id) seen.set(id, i + 1);
  });
  if (sum !== total) out.push(`持股合计 ${grouped(sum)} 枚，与总股数 ${grouped(total)} 枚不一致，${sum > total ? '多' : '少'} ${grouped(sum > total ? sum - total : total - sum)} 枚`);
  return out;
}

/** 读取 .xlsx 的第一张工作表 */
export async function readRoster(file: Blob | ArrayBuffer): Promise<{ rows: RosterRow[]; problems: string[] }> {
  const { readSheet } = await import('read-excel-file/universal-single-thread');
  return parseSheet(await readSheet<NumCell>(file, { parseNumber: (num: string) => ({ num }) }) as Cell[][]);
}
