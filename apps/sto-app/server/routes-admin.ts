import type { FastifyInstance } from 'fastify';
import { decodeAbiParameters, decodeEventLog, encodeAbiParameters, getAddress, hashTypedData, keccak256, zeroAddress, type Hex } from 'viem';
import { action, need, newWallet, str, ROLES, type ActionOpts, type Role, type User } from './auth.ts';
import { abiOf, addr, dep, encode, has, pub, read, send, signerOf } from './chain.ts';
import { audit, getMeta, one, q, type Row } from './db.ts';
import { normName, open, saltedHash, seal } from './crypto.ts';
import { checkGenesis, genesisLines, requireGenesis } from './init.ts';
import { fail } from './errors.ts';
import { setReductionNotice } from './settings.ts';
import { span } from '../shared/duration.ts';
import { adminActions, cancelAction, checkProposal, createAction, pendingResolutions, readyCount, releaseAction, submitAction } from './corporate.ts';
import { resetTodos } from './resets.ts';
import { bankTodos, payeeFinder } from './kyc.ts';
import { adminMeetings, convene, directorPassword, meetingRoll, newDirectors, proposeCancel, releaseMeeting } from './meeting.ts';
import { meetingBody, saveUpload } from './meeting-input.ts';
import { propose, safeInfo, sign as govSign } from './gov.ts';
import { cents, intId, qty } from './routes-portal.ts';
import { bidProgress, distributions, market, minCutoff, navHistory, orders, people, register, toPerson, trades, walletMap, walletRequestStatus, withdrawals, ZERO32 } from './views.ts';
import { events, syncEvents } from './indexer.ts';

const STAFF = ROLES.filter((r) => r !== 'shareholder');
const signer = async (u: User) => ({ userId: u.id, account: await signerOf(u.id) });
const ts = (v: unknown, label: string): number => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : fail(`${label}无效`); };
const hash32 = (v: unknown, label: string): Hex => (typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() as Hex : fail(`${label}无效`));
const bankRefHash = async (ref: string) => saltedHash((await getMeta('bank_salt'))!, normName(ref));
const COMPANY = 'company';

/** 从回执里取某个事件的参数，不依赖模拟时的返回值 */
async function eventOf(tx: Hex, contract: 'CaseController' | 'NavOracle', name: string): Promise<any> {
  const r = await pub.getTransactionReceipt({ hash: tx });
  for (const l of r.logs) try { const e = decodeEventLog({ abi: abiOf(contract), data: l.data, topics: l.topics }) as any; if (e.eventName === name) return e.args; } catch { /* 其他合约的事件，跳过 */ }
  return fail('交易成功，但没有找到对应事件', 'NO_EVENT', 500);
}
export async function document(hash: unknown, label = '附件'): Promise<Hex> {
  const h = hash32(hash, label);
  if (!(await one('SELECT 1 FROM documents WHERE hash=$1', [h]))) fail(`请先上传${label}`);
  return h;
}

/** 表格软件会把 = + - @ 开头的单元格当公式执行，导出时加引号前缀 */
const csv = (rows: unknown[][]) => '\ufeff' + rows.map((r) => r.map((c) => { let s = String(c ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; }).join(',')).join('\r\n');

export function adminRoutes(app: FastifyInstance) {
  const get = (url: string, fn: (u: User, req: any) => Promise<unknown>, ...roles: Role[]) => app.get('/api/admin' + url, { preHandler: need(...(roles.length ? roles : STAFF)) }, (req) => fn(req.user, req));
  const post = (url: string, roles: Role[], fn: (u: User, b: any, p: any) => Promise<unknown>, pin = true, when: ActionOpts['when'] = 'live') => action(app, '/api/admin' + url, roles, (req) => fn(req.user, req.body ?? {}, req.params), { pin, when });

  // ---------- 概览 ----------
  get('/overview', async (u) => {
    const [m, inv, dep_, wds, props, navs, ds, wr, ready] = await Promise.all([market(), q("SELECT count(*)::int n FROM investors WHERE status='pending'"),
      q('SELECT status, bank_ref IS NOT NULL AS ref, count(*)::int n FROM deposits GROUP BY 1,2'), withdrawals(), q("SELECT id FROM gov_proposals WHERE status='open' AND id NOT IN (SELECT proposal_id FROM gov_signatures WHERE user_id=$1 AND nonce=$2)", [u.id, has('GovernanceMultisig') ? (await safeInfo()).nonce.toString() : '0']),
      q('SELECT status, count(*)::int n FROM nav_reports GROUP BY 1'), distributions(), q("SELECT count(*)::int n FROM wallet_requests WHERE status='requested'"), readyCount()]);
    const [resets, banks] = await Promise.all([resetTodos(), bankTodos()]), decided = u.role === 'director' ? (await pendingResolutions()).length : 0;
    const elected = u.role === 'compliance' ? (await newDirectors()).length : 0;
    const lapsed = u.role === 'compliance' ? (await Promise.all((await q("SELECT status, case_id FROM wallet_requests WHERE status='proposed'")).map(walletRequestStatus))).filter((s) => s === 'expired').length : 0;
    const nav = (s: string) => navs.find((r) => r.status === s)?.n ?? 0, d = (s: string) => dep_.filter((r) => r.status === s).reduce((a, r) => a + r.n, 0);
    const pend = wds.filter((w) => w.status === 'pending');
    const toReview = u.role === 'auditor' ? (await reviews()).filter((x) => x.status === 'proposed').length : 0;
    const all: [Role, number, string, string][] = [
      ['compliance', inv[0].n, '份准入申请待审核', 'investors'], ['compliance', wr[0].n, '份换钱包申请待处理', 'cases'], ['compliance', lapsed, '份换钱包案件已过期，须驳回才能恢复旧钱包', 'cases'],
      ['compliance', resets.issue, '份重置登录密码已批准，待生成一次性密码', 'investors'], ['director', resets.review, '份重置密码申请待复核', 'investors'], ['auditor', resets.review, '份重置密码申请待复核', 'investors'], ['treasurer', d('declared'), '笔入金待核对到账', 'cash'], ['treasurer', d('rejected'), '笔入金被驳回，待重新录入或退回', 'cash'],
      ['treasury_reviewer', d('proposed'), '笔入金待复核', 'cash'], ['treasurer', pend.filter((w) => !w.paid).length, '笔出金待付款', 'cash'], ['treasury_reviewer', pend.filter((w) => w.paid).length, '笔出金待核对', 'cash'],
      ['compliance', banks, '个收款银行账号待核对', 'investors'], ['auditor', toReview, '份冻结或限制资格的申请待复核', 'cases'], ['auditor', nav('draft'), '份净值报告待审计机构签名', 'nav'], ['nav_submitter', nav('signed'), '份净值报告待提交上链', 'nav'], ['nav_reviewer', nav('submitted'), '份净值待复核', 'nav'],
      ['director', props.length, '份提案待你签署', 'governance'], ['director', decided, '项股东会决议已通过，待发起执行', 'capital'], ['director', ready, '项股本变动可以提交多签', 'capital'], ['compliance', elected, '名新当选的董事待开通账户', 'meetings'], ['treasurer', ds.filter((x) => x.status === 'finalized').length, '次分红待注资', 'dividends']];
    return { market: m, todos: all.filter((t) => t[0] === u.role && t[1] > 0).map(([, n, text, page]) => ({ n, text, page })), recentTrades: (await named(await trades())).slice(0, 5),
      vouchers: await read<bigint>('CashVoucher', 'totalVouchers'), lastReconciledAt: Number(await read<bigint>('CashVoucher', 'lastReconciledAt')) };
  });
  const named = async (list: Awaited<ReturnType<typeof trades>>) => { const m = new Map((await people()).map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`])); return list.map((t) => ({ ...t, seller: m.get(t.seller) ?? t.seller, buyer: m.get(t.buyer) ?? t.buyer })); };

  // ---------- 附件 ----------
  post('/documents', STAFF, (u, b) => saveUpload(u.id, b), false, 'always');

  // ---------- 准入 ----------
  get('/investors', async (u) => {
    const [rows, m] = await Promise.all([q('SELECT * FROM investors ORDER BY id DESC'), has('ShareToken') ? register() : { rows: [] as any[] }]);
    const bal = new Map(m.rows.map((r) => [r.investorId, r]));
    const full = u.role === 'compliance';
    return Promise.all(rows.map(async (r) => {
      const p = toPerson(r), b = bal.get(p.investorId);
      const onchain = p.status === 'approved' ? await read('IdentityRegistry', 'getInvestor', [p.investorId]) : null;
      return { id: p.id, memberNo: p.memberNo, investorId: p.investorId, kind: p.kind, name: p.pii.name, ...(full ? { idNumber: p.pii.idNumber, contact: p.pii.contact, beneficialOwner: p.pii.beneficialOwner } : {}),
        status: p.status, reason: r.reason, kycExpiry: p.kycExpiry, createdAt: r.created_at, chainStatus: onchain ? Number(onchain.status) : null, balance: b?.balance ?? 0n, frozen: b?.isFrozen ?? (p.status === 'approved' ? await read<boolean>('ShareToken', 'isInvestorFrozen', [p.investorId]) : false),
        wallets: p.status === 'approved' ? await read<Hex[]>('IdentityRegistry', 'walletsOf', [p.investorId]) : [] };
    }));
  });
  post('/investors/:id/approve', ['compliance'], async (u, b, a) => {
    const r = (await one('SELECT * FROM investors WHERE id=$1', [intId(a.id)])) ?? fail('申请不存在', 'NOT_FOUND', 404);
    if (r.status !== 'pending') fail('这份申请已处理', 'CLOSED', 409);
    const expiry = b.kycExpiry ? ts(b.kycExpiry, 'KYC 到期日') : 0;
    const no = r.member_no ?? 'S-' + String(r.id).padStart(3, '0');
    const iid: Hex = r.investor_id ?? keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }], [r.salt, no]));
    // 编号先落库再上链：中途失败时可用同一编号重试
    await q('UPDATE investors SET member_no=$2, investor_id=$3, decided_by=$4 WHERE id=$1', [r.id, no, iid, u.id]);
    const w = (await one('SELECT address FROM wallets WHERE user_id=$1 ORDER BY created_at LIMIT 1', [r.user_id]))?.address ?? await newWallet(r.user_id);
    const x = await send(await signer(u), 'IdentityRegistry', 'registerInvestor', [iid, w, BigInt(expiry), r.kyc_hash]);
    await audit(u.id, '通过准入申请', { memberNo: no });
    return { memberNo: no, tx: x.hash };
  }, true, 'always');
  post('/investors/:id/reject', ['compliance'], async (u, b, a) => {
    const r = (await one("SELECT investor_id FROM investors WHERE id=$1 AND status='pending'", [intId(a.id)])) ?? fail('这份申请已处理', 'CLOSED', 409);
    // 曾尝试通过但上链失败的申请仍可拒绝；已登记上链的不行
    if (r.investor_id && Number((await read('IdentityRegistry', 'getInvestor', [r.investor_id])).status) !== 0) fail('这名股东已登记上链，不能拒绝', 'CLOSED', 409);
    const ok = await one("UPDATE investors SET status='rejected', reason=$2, decided_by=$3, decided_at=now() WHERE id=$1 AND status='pending' RETURNING id", [intId(a.id), str(b.reason, '拒绝原因', 300), u.id]);
    if (!ok) fail('这份申请已处理', 'CLOSED', 409);
    await audit(u.id, '拒绝准入申请', { id: a.id });
  }, true, 'always');
  post('/investors/:id/kyc', ['compliance'], async (u, b, a) => {
    const p = await byId(a.id), kyc = (await one('SELECT kyc_hash FROM investors WHERE id=$1', [p.id]))!.kyc_hash;
    const expiry = b.kycExpiry ? ts(b.kycExpiry, 'KYC 到期日') : 0;
    // 提前到期日会使股东不能买入和优先认购，与限制资格一样须审计机构复核
    if (await read<boolean>('IdentityRegistry', 'shortensKyc', [p.investorId, BigInt(expiry)])) {
      if (!b.evidenceHash) fail('这会提前 KYC 到期日，须上传依据文件并由审计机构复核');
      return submitForReview(u, 'proposeShortenKyc', [p.investorId, BigInt(expiry), kyc, await document(b.evidenceHash, '依据文件')], `${p.memberNo} KYC 到期日提前`);
    }
    return { tx: (await send(await signer(u), 'IdentityRegistry', 'updateKyc', [p.investorId, BigInt(expiry), kyc])).hash };
  });
  post('/investors/:id/status', ['compliance'], async (u, b, a) => {
    const p = await byId(a.id), s = Number(b.status);
    if (![1, 2, 3, 4].includes(s)) fail('状态无效');
    if (s === 1) return { tx: (await send(await signer(u), 'CaseController', 'restoreStatus', [p.investorId])).hash };
    // 限制资格与冻结的效果相同，也须审计机构复核
    return submitForReview(u, 'proposeRestrictStatus', [p.investorId, s, await document(b.evidenceHash, '依据文件')], `${p.memberNo} ${CHAIN_STATUS[s]}`);
  });
  const byId = async (id: unknown) => { const r = await one("SELECT * FROM investors WHERE id=$1 AND status='approved'", [intId(id)]); return r ? toPerson(r) : fail('股东不存在', 'NOT_FOUND', 404); };

  // ---------- 名册 ----------
  get('/register', async (_u, req) => { const at = req.query.at ? ts(req.query.at, '时点') : undefined; return { ...(await register(at)), at: at ?? null, market: await market() }; });
  app.get('/api/admin/register.csv', { preHandler: need(...STAFF) }, async (req: any, reply) => {
    const at = req.query.at ? ts(req.query.at, '时点') : undefined, r = await register(at);
    await audit(req.user.id, '导出股东名册', { at: at ?? null });
    // 表决权按 1 枚 1 票；挂单、质押不影响票数，冻结单独标出（G-12）
    const rows = r.rows.map((x) => [x.memberNo, x.name, x.kind === 'corporate' ? '法人' : '自然人', x.balance, ((Number(x.balance) / Number(r.supply)) * 100).toFixed(4) + '%', x.locked, x.pledged, x.frozen, x.isFrozen ? '是' : '否', x.investorId]);
    return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="register-${at ?? 'now'}.csv"`).send(csv([['股东编号', '姓名/名称', '类型', '持股数（即票数）', '比例', '挂单锁定', '质押', '冻结数量', '整户冻结', '链上编号'], ...rows]));
  });

  // ---------- NAV ----------
  get('/nav', async (u) => {
    const h = await navHistory();
    // 复核人独立录入净资产总额，不预先显示提交值
    if (u.role === 'nav_reviewer') for (const r of h.reports) if (r.status === 'submitted') r.nav_total = null;
    return { market: await market(), versions: h.versions, reports: h.reports, minCutoff: await minCutoff(), auditor: await read('NavOracle', 'auditor') };
  });
  post('/nav', ['nav_submitter'], async (u, b) => {
    await requireGenesis();
    const h = await document(b.reportHash, '审计报告');
    const cutoff = ts(b.cutoffAt, '审计截止日'), now = Number((await pub.getBlock()).timestamp);
    if (cutoff > now) fail('审计截止日不能晚于今天');
    if (cutoff < await minCutoff()) fail('审计截止日太早，不能早于上一份已通过报告的截止时间', 'CUTOFF_TOO_EARLY');
    const [notice] = await read<[bigint, bigint]>('NavOracle', 'timing');
    const eff = b.effectiveAt ? ts(b.effectiveAt, '生效时间') : now + Number(notice);
    // 分红等调整如已计入报告，须由提交人逐项勾选，避免重复扣减（P-10）
    const included = (Array.isArray(b.included) ? b.included : []).map((x: unknown) => hash32(x, '调整编号'));
    if (await one("SELECT 1 FROM nav_reports WHERE report_hash=$1 AND status<>'rejected' AND status<>'dropped'", [h])) fail('这份报告已经录入过', 'EXISTS', 409);
    const r = await one("INSERT INTO nav_reports(period,report_hash,cutoff_at,effective_at,nav_total,included,status) VALUES ($1,$2,$3,$4,$5,$6,'draft') RETURNING id",
      [str(b.period, '审计期间', 60), h, cutoff, eff, cents(b.navTotal, '净资产总额').toString(), JSON.stringify(included)]);
    await audit(u.id, '录入净值报告', { id: r!.id });
    return { id: r!.id };
  }, false, 'always');
  const navRow = async (id: unknown, status: string) => { const r = (await one('SELECT * FROM nav_reports WHERE id=$1', [intId(id)])) ?? fail('报告不存在', 'NOT_FOUND', 404); if (r.status !== status) fail('当前状态不能执行这一步', 'CLOSED', 409); return r; };
  const report = (r: any) => ({ reportHash: r.report_hash, cutoffAt: BigInt(r.cutoff_at), effectiveAt: BigInt(r.effective_at), navTotal: BigInt(r.nav_total), includedAdjustments: r.included });
  const navTyped = (message: ReturnType<typeof report>) => ({
    domain: { name: 'STO NavOracle', version: '1', chainId: dep.chainId, verifyingContract: addr('NavOracle') }, primaryType: 'NavReport' as const, message,
    types: { NavReport: [{ name: 'reportHash', type: 'bytes32' }, { name: 'cutoffAt', type: 'uint64' }, { name: 'effectiveAt', type: 'uint64' }, { name: 'navTotal', type: 'uint256' }, { name: 'includedAdjustments', type: 'bytes32[]' }] as const },
  });
  post('/nav/:id/sign', ['auditor'], async (u, _b, a) => {
    const r = await navRow(a.id, 'draft'), acct = await signerOf(u.id);
    if (acct.address.toLowerCase() !== (await read<Hex>('NavOracle', 'auditor')).toLowerCase()) fail('当前账户不是登记的审计机构', 'FORBIDDEN', 403);
    const typed = navTyped(report(r));
    // 与合约算出的摘要核对，两边的字段定义不一致时不签
    if (hashTypedData(typed) !== await read<Hex>('NavOracle', 'reportDigest', [report(r)])) fail('净值报告的签名内容与合约不一致', 'DIGEST_MISMATCH', 500);
    const sig = await acct.signTypedData(typed);
    await q("UPDATE nav_reports SET auditor_sig=$2, signed_by=$3, status='signed' WHERE id=$1 AND status='draft'", [r.id, sig, u.id]);
    await audit(u.id, '签署净值报告', { id: r.id });
  }, true, 'always');
  post('/nav/:id/submit', ['nav_submitter'], async (u, _b, a) => {
    const r = await navRow(a.id, 'signed');
    if (Number(r.cutoff_at) < await minCutoff()) fail('审计截止日早于上一份已通过报告的截止时间，请作废后重新录入', 'CUTOFF_TOO_EARLY', 409);
    const x = await send(await signer(u), 'NavOracle', 'submitNav', [report(r), r.auditor_sig]);
    await q('UPDATE nav_reports SET submitted_by=$2 WHERE id=$1', [r.id, u.id]);
    return { tx: x.hash };
  }, true, 'always');
  post('/nav/:id/drop', ['nav_submitter'], async (u, _b, a) => { if (!(await one("UPDATE nav_reports SET status='dropped' WHERE id=$1 AND status IN ('draft','signed') RETURNING id", [intId(a.id)]))) fail('已提交上链，不能撤回', 'CLOSED', 409); await audit(u.id, '作废净值草稿', { id: a.id }); }, true, 'always');
  post('/nav/:id/review', ['nav_reviewer'], async (u, b, a) => {
    const r = await navRow(a.id, b.approve === true ? 'submitted' : (await one('SELECT status FROM nav_reports WHERE id=$1', [intId(a.id)]))?.status === 'approved' ? 'approved' : 'submitted');
    // 复核人独立录入净资产总额，与提交值一致才放行
    if (b.approve === true && cents(b.navTotal, '净资产总额') !== BigInt(r.nav_total)) fail('你录入的净资产总额与提交值不一致，请核对审计报告', 'MISMATCH', 409);
    return { tx: (await send(await signer(u), 'NavOracle', 'reviewNav', [BigInt(r.nav_id), b.approve === true])).hash };
  }, true, 'always');

  // ---------- 挂单与成交 ----------
  get('/orders', async () => {
    const [os, ps, m, ts] = await Promise.all([orders(), people(), market(), trades()]);
    const nm = new Map(ps.map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`]));
    return { market: m, orders: os.toReversed().map((o) => ({ ...o, ...(o.side === 'buy' ? bidProgress(o, os, ts) : {}), makerName: nm.get(o.makerId) ?? o.maker, buyerName: o.designatedBuyer === ZERO32 ? null : nm.get(o.designatedBuyer) ?? o.designatedBuyer })), trades: await named(ts) };
  });
  get('/orders/:id/rofr', async (_u, req) => { const ps = new Map((await people()).map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`])); return (await read<any[]>('ShareExchange', 'rofrParties', [BigInt(intId(req.params.id))])).map((x) => ({ name: ps.get(x.investorId) ?? x.investorId, holding: x.holding, subscribed: x.subscribed, responded: x.responded })); }, 'compliance', 'director');
  post('/trading/pause', ['compliance'], async (u, b) => { const x = await send(await signer(u), 'ShareExchange', 'pauseTrading', []); await audit(u.id, '暂停交易', { reason: str(b.reason, '暂停原因', 300) }); return { tx: x.hash }; });

  // ---------- 资金 ----------
  get('/cash', async (u) => {
    const [ds, wds, ps, vouchers, last, recs, company, halted] = await Promise.all([q('SELECT * FROM deposits ORDER BY id DESC'), withdrawals(), people(), read<bigint>('CashVoucher', 'totalVouchers'),
      read<bigint>('CashVoucher', 'lastReconciledAt'), events('CashVoucher', 'Reconciled'), read<Hex>('CashVoucher', 'companyAccount'), read<boolean>('CashVoucher', 'halted')]);
    const nm = new Map<string, string>([...ps.map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`] as [string, string]), [company, '公司账户']]);
    const debts = (await Promise.all(ps.filter((p) => p.status === 'approved').map(async (p) => ({ account: p.investorId, name: nm.get(p.investorId), debt: await read<bigint>('CashVoucher', 'debtOf', [p.investorId]) })))).filter((d) => d.debt > 0n);
    const pay = ['treasurer', 'treasury_reviewer'].includes(u.role) ? await payeeFinder() : null; // 完整账号只给付款和核对付款的人
    const real = new Map(ps.map((p) => [p.investorId, p.pii.name])), companyName = (await getMeta('company_name'))!;
    return { halted, vouchers, lastReconciledAt: Number(last), companyBalance: await read<bigint>('CashVoucher', 'availableOf', [company]), debts,
      reconciliations: recs.map((e) => ({ ts: e.ts, ...e.args })).reverse(),
      // 出纳录入付款户名时，页面据此当场提示不符
      ...(u.role === 'treasurer' ? { companyName } : {}),
      deposits: ds.map((d) => ({ id: d.id, name: nm.get(d.account) ?? d.account, payer: open(d.payer_enc),
        ...(u.role === 'treasurer' ? { realName: d.investor_ref ? real.get(d.account) : companyName } : {}),
        // 复核人必须独立录入，所以不把出纳录入的金额和流水号发给他
        ...(u.role === 'treasury_reviewer' && d.status === 'proposed' ? { amount: null, bankRef: null } : { amount: d.amount, bankRef: open(d.bank_ref_enc) }),
        status: d.status, note: d.note, createdAt: d.created_at, treasurerId: d.treasurer_id })),
      withdrawals: wds.map((w) => ({ ...w, name: nm.get(w.account) ?? w.account, ...(pay && w.status === 'pending' && w.account !== company ? { payee: pay(w) } : {}) })) };
  }, 'treasurer', 'treasury_reviewer', 'reconciler', 'director', 'compliance');
  const nameHashOf = async (d: any): Promise<[string, string]> => {
    if (!d.investor_ref) return [(await getMeta('company_name'))!, (await getMeta('bank_salt'))!];
    const p = await byId(d.investor_ref); return [p.pii.name, p.salt];
  };
  /** 合约在复核时才比对实名。这里先比一次，录入时就能发现，不用等复核人驳回 */
  const checkPayer = (payer: string, name: string) => { if (normName(payer) !== normName(name)) fail(`付款户名「${payer}」与实名「${name}」不一致，没有录入。请核对银行流水；如果流水上确实是别人付款，不能入账，请退回`, 'PayerMismatch', 409); };
  post('/deposits', ['treasurer'], async (u, b) => { // 公司打入托管账户的款项（分红注资等）
    const payer = str(b.payer, '付款户名');
    checkPayer(payer, (await getMeta('company_name'))!);
    await q("INSERT INTO deposits(account,amount,payer_enc,bank_ref_enc,status,note,treasurer_id) VALUES ($1,$2,$3,$4,'declared',$5,$6)",
      [await read<Hex>('CashVoucher', 'companyAccount'), cents(b.amount).toString(), seal(payer), seal(str(b.bankRef, '银行流水号', 80)), COMPANY, u.id]);
  }, false);
  post('/deposits/:id/propose', ['treasurer'], async (u, b, a) => {
    const d = (await one('SELECT * FROM deposits WHERE id=$1', [intId(a.id)])) ?? fail('记录不存在', 'NOT_FOUND', 404);
    // 被驳回的可以更正后重新录入，合约也允许重新提交被驳回的流水号
    if (d.status !== 'declared' && d.status !== 'rejected') fail('这笔入金已处理', 'CLOSED', 409);
    // 以出纳在银行流水上看到的为准，而不是股东自报的
    const ref = str(b.bankRef, '银行流水号', 80), payer = str(b.payer, '付款户名'), amount = cents(b.amount), h = await bankRefHash(ref);
    const [name, salt] = await nameHashOf(d);
    checkPayer(payer, name);
    const dup = await one("SELECT id FROM deposits WHERE bank_ref=$1 AND id<>$2 AND status<>'rejected'", [h, d.id]);
    if (dup) fail('这个银行流水号已经录入过', 'DuplicateReference', 409);
    if (!(await one("UPDATE deposits SET status='declared', bank_ref=$2, bank_ref_enc=$3, payer_enc=$4, amount=$5, treasurer_id=$6, reviewer_id=NULL, note=CASE WHEN status='rejected' THEN NULL ELSE note END WHERE id=$1 AND status=$7 RETURNING id",
      [d.id, h, seal(ref), seal(payer), amount.toString(), u.id, d.status]))) fail('这笔入金已处理', 'CLOSED', 409);
    try { return { tx: (await send(await signer(u), 'CashVoucher', 'proposeDeposit', [h, d.account, amount, saltedHash(salt, normName(payer))])).hash }; }
    catch (e: any) {
      // 没有上链：重新录入的恢复成驳回时的样子，首次录入的只释放流水号
      if (e.code !== 'TX_PENDING') {
        if (d.status === 'rejected') await q("UPDATE deposits SET status='rejected', bank_ref=$2, bank_ref_enc=$3, payer_enc=$4, amount=$5, treasurer_id=$6, reviewer_id=$7, note=$8 WHERE id=$1 AND status='declared'", [d.id, d.bank_ref, d.bank_ref_enc, d.payer_enc, d.amount, d.treasurer_id, d.reviewer_id, d.note]);
        else await q("UPDATE deposits SET bank_ref=NULL WHERE id=$1 AND status='declared'", [d.id]);
      }
      throw e;
    }
  });
  post('/deposits/:id/drop', ['treasurer'], async (u, b, a) => { if (!(await one("UPDATE deposits SET status='dropped', bank_ref=NULL, note=$2, treasurer_id=$3 WHERE id=$1 AND (status='rejected' OR (status='declared' AND bank_ref IS NULL)) RETURNING id", [intId(a.id), str(b.reason, '原因', 200), u.id]))) fail('这笔入金已处理', 'CLOSED', 409); });
  post('/deposits/:id/confirm', ['treasury_reviewer'], async (u, b, a) => {
    const d = (await one('SELECT * FROM deposits WHERE id=$1', [intId(a.id)])) ?? fail('记录不存在', 'NOT_FOUND', 404);
    if (d.status !== 'proposed') fail('这笔入金不在待复核状态', 'CLOSED', 409);
    // 复核人对照银行流水独立录入金额和流水号
    if (cents(b.amount) !== BigInt(d.amount) || (await bankRefHash(str(b.bankRef, '银行流水号', 80))) !== d.bank_ref) fail('你录入的金额或流水号与出纳录入的不一致，请核对银行流水', 'MISMATCH', 409);
    const [name, salt] = await nameHashOf(d);
    const x = await send(await signer(u), 'CashVoucher', 'confirmDeposit', [d.bank_ref, saltedHash(salt, normName(name))]);
    await q('UPDATE deposits SET reviewer_id=$2 WHERE id=$1', [d.id, u.id]);
    return { tx: x.hash };
  });
  post('/deposits/:id/reject', ['treasury_reviewer'], async (u, b, a) => {
    const d = (await one("SELECT * FROM deposits WHERE id=$1 AND status='proposed'", [intId(a.id)])) ?? fail('这笔入金不在待复核状态', 'CLOSED', 409);
    const x = await send(await signer(u), 'CashVoucher', 'rejectDeposit', [d.bank_ref]);
    await q('UPDATE deposits SET reviewer_id=$2, note=$3 WHERE id=$1', [d.id, u.id, str(b.reason, '驳回原因', 200)]);
    return { tx: x.hash };
  });
  const pendingWd = async (id: unknown) => (await withdrawals()).find((w) => w.id === String(id) && w.status === 'pending') ?? fail('这笔出金不在处理中', 'CLOSED', 409);
  post('/withdrawals/:id/paid', ['treasurer'], async (u, b, a) => {
    const w = await pendingWd(a.id), ref = str(b.bankRef, '付款流水号', 80), to = (await payeeFinder())(w)?.id ?? null;
    // 出纳付款时看到的账号，登记时已被更换
    if (b.payeeId !== undefined && b.payeeId !== to) fail('收款账号已变更，请刷新后核对实际付到了哪个账号', 'STALE', 409);
    await q('INSERT INTO withdrawals(request_id,bank_ref_enc,bank_ref,paid_by,paid_at,bank_account_id) VALUES ($1,$2,$3,$4,now(),$5) ON CONFLICT (request_id) DO UPDATE SET bank_ref_enc=$2, bank_ref=$3, paid_by=$4, paid_at=now(), bank_account_id=$5', [w.id, seal(ref), await bankRefHash(ref), u.id, to]);
    await audit(u.id, '登记出金付款', { requestId: w.id });
  });
  post('/withdrawals/:id/complete', ['treasury_reviewer'], async (u, b, a) => {
    const w = await pendingWd(a.id), r = await one('SELECT * FROM withdrawals WHERE request_id=$1', [w.id]);
    if (!r?.bank_ref) fail('出纳尚未登记付款', 'NOT_PAID', 409);
    if ((await bankRefHash(str(b.bankRef, '付款流水号', 80))) !== r!.bank_ref) fail('你录入的付款流水号与出纳登记的不一致', 'MISMATCH', 409);
    return { tx: (await send(await signer(u), 'CashVoucher', 'completeWithdrawal', [BigInt(w.id), r!.bank_ref])).hash };
  });
  post('/withdrawals/:id/fail', ['treasury_reviewer'], async (u, _b, a) => ({ tx: (await send(await signer(u), 'CashVoucher', 'failWithdrawal', [BigInt((await pendingWd(a.id)).id)])).hash }));
  post('/reconcile', ['reconciler'], async (u, b) => ({ tx: (await send(await signer(u), 'CashVoucher', 'reconcile', [cents(b.custodyBalance, '托管账户余额'), await document(b.statementHash, '银行对账单')])).hash }));

  // ---------- 分红 ----------
  get('/dividends', async () => {
    const [ds, ps, company] = await Promise.all([distributions(), people(), read<Hex>('CashVoucher', 'companyAccount')]);
    const nm = new Map(ps.map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`]));
    const list = await Promise.all(ds.map(async (d) => {
      if (d.status !== 'finalized' && d.status !== 'open') return { ...d, holders: [] };
      const ids = await read<Hex[]>('ShareToken', 'holdersAt', [d.recordAt - 1]);
      return { ...d, holders: await Promise.all(ids.map(async (i) => {
        const [shares, claimed] = await Promise.all([read<bigint>('ShareToken', 'balanceOfInvestorAt', [i, d.recordAt - 1]), read<boolean>('DividendDistributor', 'isClaimed', [BigInt(d.id), i])]);
        return { investorId: i, name: nm.get(i) ?? i, shares, claimed, amount: (d.total * shares) / d.totalShares };
      })) };
    }));
    return { list, companyBalance: await read<bigint>('CashVoucher', 'availableOf', [company]), carry: await read<bigint>('DividendDistributor', 'carry') };
  });
  post('/dividends/:id/fund', ['treasurer'], async (u, _b, a) => {
    const id = BigInt(intId(a.id)), d = await read('DividendDistributor', 'getDistribution', [id]), carry = await read<bigint>('DividendDistributor', 'carry');
    return { tx: (await send(await signer(u), 'DividendDistributor', 'fund', [id, d.total > carry ? d.total - carry : 0n])).hash };
  });
  post('/dividends/:id/pay', ['treasurer'], async (u, _b, a) => {
    const id = BigInt(intId(a.id)), d = await read('DividendDistributor', 'getDistribution', [id]);
    const ids = await read<Hex[]>('ShareToken', 'holdersAt', [Number(d.recordAt) - 1]);
    const left = (await Promise.all(ids.map(async (i) => [i, await read<boolean>('DividendDistributor', 'isClaimed', [id, i])] as const))).filter((x) => !x[1]).map((x) => x[0]);
    if (!left.length) fail('所有股东都已领取', 'DONE', 409);
    return { tx: (await send(await signer(u), 'DividendDistributor', 'payBatch', [id, left])).hash };
  });

  // ---------- 股本变动：增资、回购、减资 ----------
  get('/capital', adminActions);
  post('/capital', ['director'], async (u, b) => ({ id: await createAction(u.id, { resolutionId: hash32(b.resolutionId, '决议编号'), closesAt: b.closesAt ? ts(b.closesAt, '答复截止时间') : 0 }) }), false);
  post('/capital/notice', ['director'], async (u, b) => setReductionNotice(u.id, Number(b.seconds)));
  post('/capital/:id/cancel', ['director'], async (u, _b, a) => cancelAction(u.id, intId(a.id)), false);
  post('/capital/:id/submit', ['director'], async (u, _b, a) => ({ proposalId: await submitAction(u.id, intId(a.id)) }));

  // ---------- 股东会 ----------
  get('/meetings', adminMeetings);
  get('/meetings/:id/roll', (_u, req) => meetingRoll(intId(req.params.id)), 'director', 'compliance', 'auditor');
  post('/meetings', ['director'], async (u, b) => convene(u.id, await meetingBody(b)));
  post('/meetings/:id/cancel', ['director'], async (u, _b, a) => ({ proposalId: await proposeCancel(u.id, intId(a.id)) }));
  action(app, '/api/admin/directors/:id/password', ['compliance'], (req) => directorPassword(req.user.id, intId((req as any).params.id)), { onceOnly: { shown: true } });

  // ---------- 案件：冻结、换钱包、特殊划转、质押 ----------
  const KIND = ['绑定新钱包', '更换钱包', '特殊划转', '解冻', '质押登记', '解除质押', '冻结', '限制资格', '提前 KYC 到期日'], REVIEWED = [6, 7, 8], CST = ['none', 'proposed', 'executed', 'rejected', 'expired'];
  const CHAIN_STATUS = ['', '恢复正常', '暂停资格', '转为遗产账户', '移出白名单'];
  /** 须审计机构复核的案件。股东、范围和数量都从链上内容解出，不用提交时另存的摘要 */
  async function reviews() {
    const [evs, ends, ps, staff, notes] = await Promise.all([events('CaseController', 'CaseProposed'), events('CaseController', 'CaseExecuted', 'CaseRejected'), people(),
      q("SELECT w.address, u.role, u.display_name FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.role<>'shareholder'"), q("SELECT detail FROM audit WHERE action='驳回冻结申请'")]);
    const nm = new Map(ps.map((p) => [p.investorId, `${p.memberNo} ${p.pii.name}`])), who = new Map(staff.map((s) => [s.address.toLowerCase(), s]));
    return (await Promise.all(evs.filter((e) => REVIEWED.includes(Number(e.args.kind))).map(async (e) => {
      const id = e.args.caseId as Hex, c = await read('CaseController', 'getCase', [id]), end = ends.find((x) => x.args.caseId === id), by = who.get(String(end?.args.executor ?? end?.args.by ?? '').toLowerCase());
      let investorId: Hex, scope: string;
      if (Number(c.kind) === 6) { const [i, wallet, n] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], c.payload); investorId = i; scope = wallet === zeroAddress ? '冻结整个账户' : `冻结至 ${n.toLocaleString('en-US')} 枚`; }
      else if (Number(c.kind) === 8) { const [i, t] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'uint64' }, { type: 'bytes32' }], c.payload); investorId = i; scope = `KYC 到期日提前至 ${new Date(Number(t) * 1000).toISOString().slice(0, 10)}`; }
      else { const [i, s] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'uint8' }], c.payload); investorId = i; scope = CHAIN_STATUS[s]; }
      return { id, ts: e.ts, name: nm.get(investorId) ?? investorId, scope, status: CST[Number(c.status)], evidenceHash: c.evidenceHash as Hex, expiresAt: Number(c.expiresAt), submittedBy: who.get(e.args.proposer.toLowerCase())?.display_name ?? '',
        closedAt: end?.ts ?? null, closedBy: by?.display_name ?? '', withdrawn: end?.name === 'CaseRejected' && by?.role === 'compliance', reason: notes.find((n) => n.detail.caseId === id)?.detail.reason ?? null };
    }))).reverse();
  }
  async function submitForReview(u: User, fn: 'proposeFreeze' | 'proposeRestrictStatus' | 'proposeShortenKyc', args: unknown[], summary: string) {
    // 旧版合约没有复核步骤，不能退回到单人冻结
    const selector = encode('CaseController', fn, args).slice(2, 10);
    if (!(await pub.getCode({ address: addr('CaseController') }))?.includes(selector)) fail('当前部署的是旧版合约，不支持双人复核，须重新部署合约后才能冻结', 'OLD_CONTRACT', 409);
    const x = await send(await signer(u), 'CaseController', fn, args), caseId = (await eventOf(x.hash, 'CaseController', 'CaseProposed')).caseId;
    await audit(u.id, '提交冻结申请', { caseId, summary });
    return { caseId, tx: x.hash };
  }
  get('/cases', async () => {
    const [all, reqs, reviewed] = await Promise.all([events('CaseController', 'CaseProposed'), q('SELECT w.*, i.member_no FROM wallet_requests w JOIN investors i ON i.user_id=w.user_id ORDER BY w.id DESC'), reviews()]);
    const evs = all.filter((e) => !REVIEWED.includes(Number(e.args.kind)));
    const props = new Map((await q("SELECT id, status, detail FROM gov_proposals WHERE kind='case'")).map((r) => [r.detail.caseId, r]));
    return { cases: (await Promise.all(evs.map(async (e) => { const c = await read('CaseController', 'getCase', [e.args.caseId]); return { id: e.args.caseId, kind: KIND[Number(c.kind)], status: CST[Number(c.status)], ts: e.ts, executableAt: Number(c.executableAt), expiresAt: Number(c.expiresAt), evidenceHash: c.evidenceHash, proposalId: props.get(e.args.caseId)?.id ?? null, summary: props.get(e.args.caseId)?.detail.summary ?? '' }; }))).reverse(),
      requests: (await Promise.all(reqs.map(async (r) => ({ ...r, status: await walletRequestStatus(r) } as typeof r)))).map((r) => ({ id: r.id, memberNo: r.member_no, reason: r.reason, status: r.status, caseId: r.case_id, oldWallet: r.old_wallet, newWallet: r.new_wallet, createdAt: r.created_at })),
      reviews: reviewed };
  });
  const activeWallet = async (id: unknown) => { const p = await byId(id); const w = await one('SELECT address FROM wallets WHERE user_id=$1 AND active', [p.userId]); return { p, wallet: getAddress(w?.address ?? fail('该股东没有可用钱包', 'NO_WALLET', 409)) }; };
  post('/cases/freeze', ['compliance'], async (u, b) => {
    const ev = await document(b.evidenceHash, '依据文件'), { p, wallet } = await activeWallet(b.investor);
    const n = b.amount ? qty(b.amount, '冻结数量') : 0n;
    return submitForReview(u, 'proposeFreeze', [p.investorId, n ? wallet : zeroAddress, n, ev], `${p.memberNo} ${n ? `冻结至 ${n} 枚` : '冻结整个账户'}`);
  });
  post('/cases/:id/review', ['auditor'], async (u, b, a) => {
    const caseId = hash32(a.id, '案件编号');
    if (typeof b.approve !== 'boolean') fail('请选择批准或驳回');
    const reason = b.approve ? null : str(b.reason, '驳回原因', 300);
    const x = await send(await signer(u), 'CaseController', b.approve ? 'approveReview' : 'rejectReview', [caseId]);
    await audit(u.id, b.approve ? '批准冻结申请' : '驳回冻结申请', { caseId, ...(reason ? { reason } : {}) });
    return { tx: x.hash };
  });
  post('/cases', ['compliance'], async (u, b) => {
    const ev = await document(b.evidenceHash, '依据文件'), s = await signer(u);
    let fn: string, args: unknown[], summary: string, reqId: number | null = null;
    switch (b.kind) {
      case 'replace': {
        const r = (await one("SELECT w.*, i.member_no FROM wallet_requests w JOIN investors i ON i.user_id=w.user_id WHERE w.id=$1 AND w.status='requested'", [intId(b.requestId)])) ?? fail('换钱包申请不存在或已处理', 'CLOSED', 409);
        reqId = r.id; fn = 'proposeReplaceWallet'; args = [r.old_wallet, r.new_wallet, ev]; summary = `${r.member_no} 更换钱包：${r.old_wallet} → ${r.new_wallet}`; break;
      }
      case 'transfer': {
        const from = await activeWallet(b.investor), to = Array.isArray(b.to) && b.to.length ? await Promise.all(b.to.map(async (x: any) => ({ ...(await activeWallet(x.investor)), amount: qty(x.amount) }))) : fail('请填写受让方');
        fn = 'proposeForcedTransfer'; args = [from.wallet, to.map((x: any) => x.wallet), to.map((x: any) => x.amount), ev];
        summary = `${from.p.memberNo} 特殊划转给 ${to.map((x: any) => `${x.p.memberNo} ${x.amount} 枚`).join('、')}`; break;
      }
      case 'unfreeze': {
        const { p, wallet } = await activeWallet(b.investor); fn = 'proposeUnfreeze';
        // 整户冻结和按数量冻结是两回事：前者用零地址表示，后者传解冻后仍冻结的数量
        if (b.scope === 'amount') { const left = b.amount ? qty(b.amount) : 0n; args = [p.investorId, wallet, left, ev]; summary = `${p.memberNo} 减少冻结数量至 ${left} 枚`; }
        else { args = [p.investorId, zeroAddress, 0n, ev]; summary = `${p.memberNo} 解除整户冻结`; }
        break;
      }
      case 'pledge': { const { p, wallet } = await activeWallet(b.investor), n = qty(b.amount), name = str(b.pledgee, '质权人'); fn = 'proposePledge'; args = [wallet, n, saltedHash((await getMeta('bank_salt'))!, normName(name)), ev]; summary = `${p.memberNo} 质押 ${n} 枚，质权人 ${name}`; break; }
      case 'release': { const n = qty(b.amount); fn = 'proposeReleasePledge'; args = [hash32(b.pledgeId, '质押编号'), n, ev]; summary = `解除质押 ${n} 枚（编号 ${b.pledgeId}）`; break; }
      default: return fail('案件类型无效');
    }
    const x = await send(s, 'CaseController', fn, args), caseId = (await eventOf(x.hash, 'CaseController', 'CaseProposed')).caseId;
    if (reqId) await q("UPDATE wallet_requests SET status='proposed', case_id=$2 WHERE id=$1", [reqId, caseId]);
    await audit(u.id, '发起案件', { caseId, summary });
    return { caseId, tx: x.hash, summary };
  });
  // 过期的案件也能驳回：换钱包案件过期后，要靠驳回恢复旧钱包
  post('/cases/:id/reject', ['compliance'], async (u, _b, a) => {
    const id = hash32(a.id, '案件编号'), x = await send(await signer(u), 'CaseController', 'rejectCase', [id]);
    // 案件已结束，对应的提案不可能再执行，一并关闭
    await q("UPDATE gov_proposals SET status='cancelled', closed_at=now() WHERE kind='case' AND status='open' AND detail->>'caseId'=$1", [id]);
    await audit(u.id, '驳回案件', { caseId: id });
    return { tx: x.hash };
  });

  // ---------- 治理 ----------
  get('/proposals', async (u) => {
    const info = await safeInfo(), rows = await q('SELECT p.*, u.display_name AS by FROM gov_proposals p LEFT JOIN users u ON u.id=p.created_by ORDER BY p.id DESC');
    const sigs = await q('SELECT s.proposal_id, s.nonce, s.user_id, u.display_name AS name FROM gov_signatures s JOIN users u ON u.id=s.user_id');
    const lines = await genesisLines(); // 逐人明细含姓名，不写进提案记录，读取时再从加密的名册生成
    return { threshold: info.threshold, owners: info.owners.length, items: rows.map((p) => {
      const cur = sigs.filter((s) => s.proposal_id === p.id && (p.status === 'executed' || s.nonce === info.nonce.toString()));
      return { id: p.id, kind: p.kind, title: p.title, detail: p.kind === 'genesis' && lines.length ? { ...p.detail, lines } : p.detail, status: p.status, error: p.error, tx: p.tx_hash, by: p.by, createdAt: p.created_at, evidenceHash: p.evidence_hash,
        signed: [...new Set(cur.map((s) => s.name))], mine: cur.some((s) => s.user_id === u.id), stale: p.status === 'open' && !cur.length && sigs.some((s) => s.proposal_id === p.id) };
    }) };
  });
  post('/proposals', ['director', 'compliance', 'treasurer'], async (u, b) => {
    const ev = b.evidenceHash ? await document(b.evidenceHash, '决议文件') : undefined;
    const needEv = () => ev ?? fail('请上传决议文件');
    const p = await build(b, needEv);
    return { id: await propose(u.id, { evidence: ev, ...p }) };
  });
  post('/proposals/:id/sign', ['director'], async (u, _b, a) => { await checkProposal(intId(a.id)); await checkGenesis(intId(a.id)); return govSign(intId(a.id), u.id); }, true, 'always');
  post('/proposals/:id/cancel', ['director', 'compliance', 'treasurer'], async (u, _b, a) => { await syncEvents(); if (!(await one("UPDATE gov_proposals SET status='cancelled', closed_at=now() WHERE id=$1 AND status='open' AND created_by=$2 RETURNING id", [intId(a.id), u.id]))) fail('只有发起人可以撤回未执行的提案', 'FORBIDDEN', 403); await releaseAction(intId(a.id)); await releaseMeeting(intId(a.id)); }, true, 'always');

  type Built = Omit<Parameters<typeof propose>[1], 'evidence'>;
  /** 提案只能从这张清单里选，不接受任意目标和调用数据 */
  async function build(b: any, needEv: () => Hex): Promise<Built> {
    const yuan = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
    switch (b.kind) {
      case 'band': { const bps = Number(b.bps), max = Number(await read('NavOracle', 'MAX_BAND_BPS')); if (!Number.isInteger(bps) || bps < 1 || bps > max) fail(`浮动比例须在 0.01% 至 ${max / 100}% 之间`); return { kind: 'band', title: `价格浮动区间改为 ±${bps / 100}%`, detail: { bps }, contract: 'NavOracle', fn: 'scheduleBand', args: [bps] }; }
      case 'bandCancel': { if (!(await market()).scheduled.band) fail('没有等待生效的区间更改', 'CLOSED', 409); return { kind: b.kind, title: '撤销等待生效的价格浮动区间更改', detail: {}, contract: 'NavOracle', fn: 'cancelScheduled', args: [0] }; }
      case 'rofr': { const s = Number(b.noticeSeconds); if (!Number.isInteger(s) || s < 1 || s > 30 * 86400) fail('通知期须在 1 秒至 30 天之间'); return { kind: 'rofr', title: `${b.enabled === true ? '开启' : '关闭'}优先购买权，通知期 ${span(s)}`, detail: { enabled: b.enabled === true, noticeSeconds: s }, contract: 'ShareExchange', fn: 'setRofrConfig', args: [b.enabled === true, BigInt(s)] }; }
      case 'cap': { const n = qty(b.max, '人数上限'); return { kind: 'cap', title: `股东人数上限改为 ${n} 人`, detail: { max: n.toString() }, contract: 'ShareToken', fn: 'setMaxHolders', args: [n] }; }
      case 'resumeTrading': return { kind: b.kind, title: '恢复交易', detail: {}, contract: 'ShareExchange', fn: 'resumeTrading', args: [] };
      case 'resumeCash': return { kind: b.kind, title: '恢复资金结算', detail: {}, contract: 'CashVoucher', fn: 'resume', args: [] };
      case 'dividend': {
        const total = cents(b.total, '分红总额'), at = ts(b.recordAt, '基准时点'), h = needEv(), name = str(b.name, '分红名称', 60);
        return { kind: 'dividend', title: `${name}:总额 ${yuan(total)}`, detail: { name, total: total.toString(), recordAt: at, resolutionHash: h }, contract: 'DividendDistributor', fn: 'approveDistribution', args: [total, BigInt(at), h] };
      }
      case 'dividendCancel': { const id = intId(b.id); return { kind: b.kind, title: `取消第 ${id} 次分红`, detail: { id }, contract: 'DividendDistributor', fn: 'cancel', args: [BigInt(id)] }; }
      case 'companyWithdraw': { const amt = cents(b.amount); return { kind: b.kind, title: `公司出金 ${yuan(amt)} 元,用途:${str(b.purpose, '用途', 100)}`, detail: { amount: amt.toString() }, contract: 'CashVoucher', fn: 'requestCompanyWithdrawal', args: [amt] }; }
      case 'case': {
        const id = hash32(b.caseId, '案件编号'), c = await read('CaseController', 'getCase', [id]);
        // 标题里的摘要以本系统发起时的记录为准
        const s = (await q("SELECT detail FROM audit WHERE action='发起案件'")).find((r) => r.detail.caseId === id)?.detail.summary ?? '';
        return { kind: 'case', title: `执行案件「${KIND[Number(c.kind)]}」${s ? ':' + s : ''}`, detail: { caseId: id, summary: s }, contract: 'CaseController', fn: 'executeCase', args: [id] };
      }
      case 'reverseDeposit': { const d = (await one("SELECT * FROM deposits WHERE id=$1 AND status='confirmed'", [intId(b.id)])) ?? fail('只能撤销已入账的入金', 'CLOSED', 409); return { kind: b.kind, title: `撤销入金 #${d.id}，金额 ${yuan(BigInt(d.amount))}`, detail: { id: d.id }, contract: 'CashVoucher', fn: 'reverseDeposit', args: [d.bank_ref] }; }
      case 'clearDebt': { const p = (await people()).find((x) => x.investorId === b.account) ?? fail('股东不存在'), amt = cents(b.amount); return { kind: b.kind, title: `清理 ${p.memberNo} 的欠款 ${yuan(amt)}`, detail: { memberNo: p.memberNo, amount: amt.toString() }, contract: 'CashVoucher', fn: 'clearDebt', args: [p.investorId, amt, needEv()] }; }
      default: return fail('提案类型无效');
    }
  }

  // ---------- 日志 ----------
  /** 计票之前不显示谁投了什么 */
  async function hideVotes<T extends Row>(rows: T[]): Promise<T[]> {
    const done = new Set((await events('ShareholderMeeting', 'MeetingFinalized')).map((e) => String(e.args.meetingId)));
    return rows.map((r) => (r.name === 'VotesCast' && !done.has(String(r.args.meetingId)) ? { ...r, args: { ...r.args, choices: '计票后显示' } } : r));
  }
  get('/events', async (_u, req) => {
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    return { chain: await hideVotes(await q('SELECT block, log_index, ts, tx_hash, contract, name, args FROM events WHERE block < $1 ORDER BY block DESC, log_index DESC LIMIT 100', [before])),
      audit: await q('SELECT a.id, a.action, a.detail, a.created_at, u.display_name AS who, u.role FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100'),
      failed: await q("SELECT t.id, t.contract, t.fn, t.error, t.created_at, u.display_name AS who FROM tx_log t LEFT JOIN users u ON u.id=t.user_id WHERE t.status='failed' ORDER BY t.id DESC LIMIT 50") };
  });
  app.get('/api/admin/events.csv', { preHandler: need(...STAFF) }, async (req, reply) => {
    await audit(req.user.id, '导出链上日志');
    const rows = await hideVotes(await q('SELECT * FROM events ORDER BY block, log_index'));
    return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="chain-events.csv"').send(csv([['区块', '序号', '时间', '合约', '事件', '参数', '交易哈希'], ...rows.map((e) => [e.block, e.log_index, new Date(Number(e.ts) * 1000).toISOString(), e.contract, e.name, JSON.stringify(e.args), e.tx_hash])]));
  });
}

