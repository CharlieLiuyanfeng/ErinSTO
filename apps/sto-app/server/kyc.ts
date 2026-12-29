import type { FastifyInstance } from 'fastify';
import { action, need, str, type ActionOpts, type Role, type User } from './auth.ts';
import { audit, one, q, tx } from './db.ts';
import { open, openBytes, seal, sealBytes } from './crypto.ts';
import { fail } from './errors.ts';
import { intId } from './routes-portal.ts';
import { toPerson } from './views.ts';
import { FILE_KINDS } from '../shared/kyc.ts';

/**
 * 证件扫描件和收款银行账号。都加密保存，不上链。
 * 扫描件与一般附件分开存放：只有合规官能打开，董事和审计机构也不能，每次打开都留记录。
 * 银行账号由股东本人提交，合规官核对后才生效；更换时，核对前仍用原账号。
 */
const MAX_FILE = 10 * 1024 * 1024, MAX_FILES = 10;
const TYPES: [string, string, number[]][] = [['image/jpeg', 'jpg', [0xff, 0xd8, 0xff]], ['image/png', 'png', [0x89, 0x50, 0x4e, 0x47]], ['application/pdf', 'pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]]];
const tail = (n: string) => '**** ' + n.slice(-4);
export interface BankAccount { bank: string; number: string }
const bankOf = (r: { account_enc: string }): BankAccount => JSON.parse(open(r.account_enc));

async function addFile(by: User, investorRef: number, b: any): Promise<void> {
  const kind = typeof b.kind === 'string' && Object.hasOwn(FILE_KINDS, b.kind) ? b.kind : fail('请选择证件类型');
  const buf = Buffer.from(str(b.file?.content, '扫描件', MAX_FILE * 2), 'base64');
  if (!buf.length || buf.length > MAX_FILE) fail('文件为空或超过 10 MB');
  // 按内容判断类型，不信文件名
  const type = TYPES.find(([, , sig]) => sig.every((x, i) => buf[i] === x)) ?? fail('只接受 JPG、PNG 图片或 PDF');
  const body = sealBytes(buf);
  await tx(async (t) => {
    await t.query('SELECT 1 FROM investors WHERE id=$1 FOR UPDATE', [investorRef]);
    if ((await t.query('SELECT 1 FROM kyc_files WHERE investor_ref=$1', [investorRef])).length >= MAX_FILES) fail(`每人最多保存 ${MAX_FILES} 份扫描件`);
    await t.query('INSERT INTO kyc_files(investor_ref,kind,mime,size,content,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)', [investorRef, kind, type[0], buf.length, body, by.id]);
  });
  await audit(by.id, '上传证件扫描件', { investor: investorRef, kind });
}
const fileList = (rows: any[]) => rows.map((r) => ({ id: r.id, kind: r.kind, size: r.size, createdAt: r.created_at }));

/** 一笔出金应付到哪个账号：已登记付款的用登记时的账号，否则用现在已核对的。没有则为 null。只给办理付款的岗位 */
export async function payeeFinder(): Promise<(w: { account: string; bankAccountId: number | null; paid: boolean }) => (BankAccount & { id: number; name: string }) | null> {
  const rows = (await q('SELECT i.*, b.id AS bank_id, b.status AS bank_status, b.account_enc FROM bank_accounts b JOIN investors i ON i.id=b.investor_ref WHERE i.investor_id IS NOT NULL'));
  return (w) => { const r = rows.find((x) => w.paid ? x.bank_id === w.bankAccountId : x.investor_id === w.account && x.bank_status === 'confirmed'); return r ? { ...bankOf(r as any), id: r.bank_id, name: toPerson(r).pii.name } : null; };
}
export const bankTodos = async (): Promise<number> => (await one("SELECT count(*)::int AS n FROM bank_accounts WHERE status='pending'"))!.n;

export function kycRoutes(app: FastifyInstance) {
  const post = (url: string, roles: Role[], fn: (u: User, b: any, id: number) => Promise<unknown>, opts: ActionOpts = {}) =>
    action(app, '/api' + url, roles, (req) => fn(req.user, req.body ?? {}, (req.params as any).id ? intId((req.params as any).id) : 0), { when: 'always', ...opts });
  const mine = async (u: User) => (await one('SELECT id, status FROM investors WHERE user_id=$1', [u.id])) ?? fail('请先提交准入申请', 'NOT_FOUND', 409);

  // ---------- 股东本人 ----------
  app.get('/api/portal/kyc', { preHandler: need('shareholder') }, async (req) => {
    const p = await one('SELECT id, status FROM investors WHERE user_id=$1', [req.user.id]);
    if (!p) return null;
    const [files, banks] = await Promise.all([q('SELECT id,kind,size,created_at FROM kyc_files WHERE investor_ref=$1 ORDER BY id', [p.id]),
      q("SELECT * FROM bank_accounts WHERE investor_ref=$1 AND status IN ('pending','confirmed','rejected') ORDER BY id DESC", [p.id])]);
    const show = (s: string) => { const r = banks.find((b) => b.status === s); return r ? { bank: bankOf(r as any).bank, number: tail(bankOf(r as any).number), reason: r.reason, createdAt: r.created_at } : null; };
    return { files: fileList(files), removable: p.status !== 'approved', bank: { confirmed: show('confirmed'), pending: show('pending'), rejected: ['rejected'].includes(banks[0]?.status) ? show('rejected') : null } };
  });
  post('/portal/kyc-files', ['shareholder'], async (u, b) => addFile(u, (await mine(u)).id, b), { pin: false });
  // 准入通过后，扫描件是核对身份的依据，本人不能再删
  post('/portal/kyc-files/:id/remove', ['shareholder'], async (u, _b, id) => {
    const p = await mine(u);
    if (p.status === 'approved') fail('准入已通过，不能自行删除。需要更正请联系合规官', 'CLOSED', 409);
    if (!(await one('DELETE FROM kyc_files WHERE id=$1 AND investor_ref=$2 RETURNING id', [id, p.id]))) fail('文件不存在', 'NOT_FOUND', 404);
    await audit(u.id, '删除证件扫描件', { id, investor: p.id });
  }, { pin: false });
  // 要交易密码：换收款账号等于决定钱付到哪里
  post('/portal/bank', ['shareholder'], async (u, b) => {
    const p = await mine(u), bank = str(b.bank, '开户银行', 100), number = str(b.number, '银行账号', 60).normalize('NFKC').replace(/[\s-]/g, '');
    if (!/^\d{8,32}$/.test(number)) fail('银行账号应为 8 至 32 位数字');
    await tx(async (t) => {
      await t.query('SELECT 1 FROM investors WHERE id=$1 FOR UPDATE', [p.id]);
      await t.query("UPDATE bank_accounts SET status='withdrawn' WHERE investor_ref=$1 AND status='pending'", [p.id]);
      await t.query("INSERT INTO bank_accounts(investor_ref,account_enc,status) VALUES ($1,$2,'pending')", [p.id, seal(JSON.stringify({ bank, number }))]);
    });
    await audit(u.id, '提交收款银行账号');
  });

  // ---------- 合规官 ----------
  app.get('/api/admin/kyc', { preHandler: need('compliance') }, async () => {
    const [people, files, banks] = await Promise.all([q('SELECT * FROM investors ORDER BY id'), q('SELECT id,investor_ref,kind,size,created_at FROM kyc_files ORDER BY id'),
      q("SELECT * FROM bank_accounts WHERE status IN ('pending','confirmed') ORDER BY id")]);
    return people.map((r) => {
      const p = toPerson(r), get = (s: string) => { const b = banks.find((x) => x.investor_ref === r.id && x.status === s); return b ? { id: b.id, ...bankOf(b as any), createdAt: b.created_at } : null; };
      return { id: p.id, memberNo: p.memberNo, name: p.pii.name, kind: p.kind, contact: p.pii.contact, files: fileList(files.filter((f) => f.investor_ref === r.id)), confirmed: get('confirmed'), pending: get('pending') };
    });
  });
  app.get('/api/admin/kyc-files/:id', { preHandler: need('compliance') }, async (req: any, reply) => {
    const id = intId(req.params.id), f = (await one('SELECT * FROM kyc_files WHERE id=$1', [id])) ?? fail('文件不存在', 'NOT_FOUND', 404);
    await audit(req.user.id, '查看证件扫描件', { id, investor: f.investor_ref });
    const ext = TYPES.find(([m]) => m === f.mime)![1];
    return reply.type('application/octet-stream').header('cache-control', 'no-store').header('content-disposition', `attachment; filename="kyc-${f.investor_ref}-${id}.${ext}"`).send(openBytes(Buffer.from(f.content)));
  });
  post('/admin/kyc-files', ['compliance'], async (u, b) => {
    const p = (await one('SELECT id FROM investors WHERE id=$1', [intId(b.investor)])) ?? fail('股东不存在', 'NOT_FOUND', 404);
    await addFile(u, p.id, b);
  }, { pin: false });
  post('/admin/kyc-files/:id/remove', ['compliance'], async (u, b, id) => {
    const reason = str(b.reason, '删除原因', 300);
    const f = (await one('DELETE FROM kyc_files WHERE id=$1 RETURNING investor_ref', [id])) ?? fail('文件不存在', 'NOT_FOUND', 404);
    await audit(u.id, '删除证件扫描件', { id, investor: f.investor_ref, reason });
  });
  post('/admin/bank/:id/review', ['compliance'], async (u, b, id) => {
    if (typeof b.approve !== 'boolean') fail('请选择通过或退回');
    const reason = b.approve ? null : str(b.reason, '退回原因', 300);
    const ref = await tx(async (t) => {
      const [r] = await t.query("SELECT investor_ref FROM bank_accounts WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
      if (!r) return fail('这份申请已处理，或股东已重新提交，请刷新', 'CLOSED', 409);
      if (b.approve) await t.query("UPDATE bank_accounts SET status='replaced' WHERE investor_ref=$1 AND status='confirmed'", [r.investor_ref]);
      await t.query('UPDATE bank_accounts SET status=$2, reason=$3, decided_by=$4, decided_at=now() WHERE id=$1', [id, b.approve ? 'confirmed' : 'rejected', reason, u.id]);
      return r.investor_ref as number;
    });
    await audit(u.id, b.approve ? '核对收款银行账号' : '退回收款银行账号', { id, investor: ref });
  });
}
