import type { Hex } from 'viem';
import { decodeAbiParameters, getAddress } from 'viem';
import { encode, has, nowOnChain, read, signerOf } from './chain.ts';
import { audit, one, q, tx, type Row } from './db.ts';
import { AppError, fail } from './errors.ts';
import { propose } from './gov.ts';
import { syncEvents } from './indexer.ts';
import { capitalResolutions, needMeeting } from './meeting.ts';
import { market, people, personOfUser, type Person } from './views.ts';
import { allocate, navAfter } from '../shared/capital.ts';
import { span } from '../shared/duration.ts';

/**
 * 增资、回购、减资。
 * 都须先由股东会通过：对象、数量和价格取自决议，合约执行时逐项核对，一份决议只能执行一次。
 * 合约只允许治理多签执行，付款、股本变化和净值重算在同一笔交易内完成。
 * 增资从认购人账户扣款，合约逐一核对认购人对股数、价格和决议的签名，没有本人签名不能扣款。
 * 减资发起后先公示，公示期满才能提交多签。时长在发起时定下，之后改设置不影响已发起的减资。
 */
export type Kind = 'issue' | 'buyback' | 'reduce';
export const KIND_NAME: Record<Kind, string> = { issue: '增资', buyback: '回购', reduce: '减资' };
const yuan = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
const byNo = (a: Person, b: Person) => a.memberNo.localeCompare(b.memberNo, 'en', { numeric: true });
const approved = async () => (await people()).filter((p) => p.status === 'approved').sort(byNo);
const company = async () => { const id = await read<Hex>('CashVoucher', 'companyAccount'); return { id, available: await read<bigint>('CashVoucher', 'availableOf', [id]) }; };
const itemsOf = (id: number) => q('SELECT * FROM corporate_items WHERE action_id=$1 ORDER BY investor_ref', [id]);

/** 按已通过的股东会决议发起。对象、数量和价格都取自决议，不能另填；执行时合约还会逐项核对 */
export async function createAction(userId: number, b: { resolutionId: Hex; /** 增资和回购的答复截止时间；减资按公示期设置计算 */ closesAt: number }): Promise<number> {
  needMeeting();
  const r = (await capitalResolutions()).find((x) => x.resolutionId === b.resolutionId) ?? fail('没有可以执行的股东会决议。增资、回购和减资须先由股东会通过', 'NoResolution', 409);
  const ps = new Map((await approved()).map((p) => [p.investorId, p])), m = await market(), { kind } = r;
  const person = (id: Hex) => ps.get(id) ?? fail('决议里的对象不在已准入的名单中', 'NOT_FOUND', 409);
  let price: bigint, offers: { investor: number; shares: bigint }[] = [], shares: bigint;
  if (kind === 'issue') {
    const [p, ids, ns] = decodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32[]' }, { type: 'uint256[]' }], r.params);
    price = p; offers = ids.map((x, n) => ({ investor: person(x).id, shares: ns[n] })); shares = ns.reduce((s, x) => s + x, 0n);
  } else if (kind === 'buyback') {
    const [x, n, p] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }], r.params);
    price = p; shares = n; offers = [{ investor: person(x).id, shares: n }];
  } else [shares, price] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], r.params);
  if (kind !== 'reduce' && b.closesAt <= m.now) fail('答复截止时间必须晚于当前时间');
  if (kind !== 'issue' && shares >= m.supply) fail('不能把总股本减到 0', 'InvalidSupply', 409);
  const notice = kind === 'reduce' ? m.reduceNotice : 0, closesAt = kind === 'reduce' ? m.now + notice : b.closesAt;
  if (kind === 'reduce') await reduction(shares, price); // 提前暴露无法等比分配的情况
  return tx(async (t) => {
    const [n] = await t.query("INSERT INTO corporate_actions(kind,name,price,shares,closes_at,resolution_hash,resolution_id,status,created_by,notice_seconds) VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8,$9) ON CONFLICT DO NOTHING RETURNING id",
      [kind, r.title, price.toString(), shares.toString(), closesAt, r.decisionHash, r.resolutionId, userId, notice]);
    if (!n) fail('这份决议已经在执行中', 'EXISTS', 409);
    for (const x of offers) await t.query("INSERT INTO corporate_items(action_id,investor_ref,offered,status) VALUES ($1,$2,$3,'invited')", [n.id, x.investor, x.shares.toString()]);
    await t.query('INSERT INTO audit(user_id,action,detail) VALUES ($1,$2,$3)', [userId, `发起${KIND_NAME[kind]}`, JSON.stringify({ id: n.id, name: r.title })]);
    return n.id as number;
  });
}
/** 合约识别一次股本变动用的编号 */
const rid = (a: Row) => (a.resolution_id ?? a.resolution_hash) as Hex;
/** 已通过、还没有发起执行的决议 */
export async function pendingResolutions() {
  const used = new Set((await q("SELECT resolution_id FROM corporate_actions WHERE status<>'cancelled' AND resolution_id IS NOT NULL")).map((r) => r.resolution_id));
  return (await capitalResolutions()).filter((r) => !used.has(r.resolutionId)).map(({ params: _, ...r }) => r);
}

export async function cancelAction(userId: number, id: number): Promise<void> {
  const a = await one("UPDATE corporate_actions SET status='cancelled' WHERE id=$1 AND status='open' RETURNING kind, name", [id]);
  if (!a) fail('只能取消还没有提交多签的事项。已提交的请先撤回提案', 'CLOSED', 409);
  await q('UPDATE corporate_items SET consent=NULL WHERE action_id=$1', [id]); // 取消后签名不再保留，避免被再次使用
  await audit(userId, `取消${KIND_NAME[a!.kind as Kind]}`, { id, name: a!.name });
}

/** 股东答复认购或回购邀请。同意时用本人钱包签名；提交多签之前可以改 */
export async function respond(userId: number, p: Person, id: number, b: { accept: boolean; shares: bigint; price: bigint }): Promise<void> {
  const a = (await one('SELECT a.*, i.offered FROM corporate_actions a JOIN corporate_items i ON i.action_id=a.id WHERE a.id=$1 AND i.investor_ref=$2 AND a.kind<>$3', [id, p.id, 'reduce'])) ?? fail('没有找到这份邀请', 'NOT_FOUND', 404);
  if (a.status !== 'open') fail('这项事项已提交多签或已结束，不能再改', 'CLOSED', 409);
  if (Number(a.closes_at) <= await nowOnChain()) fail('已过答复截止时间', 'CLOSED', 409);
  let shares = 0n, wallet: string | null = null, consent: string | null = null;
  if (b.accept) {
    shares = b.shares;
    const price = BigInt(a.price), offered = BigInt(a.offered);
    // 用户在界面上看到并确认的条件，与记录不一致就拒绝
    if (b.price !== price) fail('价格与页面显示不一致，请刷新后重试', 'STALE', 409);
    if (a.kind === 'buyback' ? shares !== offered : shares > offered) fail(a.kind === 'buyback' ? '回购数量与邀请不一致，请刷新后重试' : `最多可认购 ${offered} 枚`, 'STALE', 409);
    const acct = await signerOf(userId); wallet = acct.address;
    if (a.kind === 'buyback') {
      const free = await read<bigint>('ShareToken', 'availableOf', [wallet]);
      if (free < shares) fail(`可出售数量不足：需要 ${shares} 枚，可用 ${free} 枚。请先撤销挂单`, 'InsufficientAvailable', 409);
      consent = await acct.sign({ hash: await read<Hex>('CorporateActions', 'buybackDigest', [wallet, shares, price, rid(a)]) });
    } else {
      const cash = await read<bigint>('CashVoucher', 'availableOf', [p.investorId]), need = shares * price;
      if (cash < need) fail(`可用资金不足：需要 ${yuan(need)} 元，可用 ${yuan(cash)} 元。请先入金`, 'InsufficientFunds', 409);
      consent = await acct.sign({ hash: await read<Hex>('CorporateActions', 'subscriptionDigest', [wallet, shares, price, rid(a)]) });
    }
  }
  // 与提交多签互斥：只有事项仍在征询中才写入
  const ok = await one("UPDATE corporate_items i SET status=$3, shares=$4, wallet=$5, consent=$6, responded_at=now() FROM corporate_actions a WHERE a.id=i.action_id AND a.status='open' AND i.action_id=$1 AND i.investor_ref=$2 RETURNING i.action_id",
    [id, p.id, b.accept ? 'accepted' : 'declined', b.accept ? shares.toString() : null, wallet, consent]);
  if (!ok) fail('这项事项已提交多签，不能再改', 'CLOSED', 409);
  await audit(userId, b.accept ? (a.kind === 'issue' ? '确认认购增资' : '同意公司回购') : '不参与或撤回同意', { id, shares: shares.toString() });
}

/** 等比减资：每人注销数按最大余数法，再分到各钱包。挂单会在执行时自动撤销，所以只扣除质押和冻结 */
async function reduction(total: bigint, price: bigint) {
  const ids = new Set(await read<Hex[]>('ShareToken', 'holders')), holders = (await approved()).filter((p) => ids.has(p.investorId));
  if (holders.length !== ids.size) fail('名册中有未匹配档案的持有人，不能减资', 'UNKNOWN_HOLDER', 409);
  const bal = await Promise.all(holders.map((p) => read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId])));
  const cut = allocate(total, holders.map((p, i) => ({ key: p.investorId, weight: bal[i] })));
  const wallets: Hex[] = [], amounts: bigint[] = [];
  const rows = await Promise.all(holders.map(async (p, i) => {
    const shares = cut.get(p.investorId)!;
    if (shares >= bal[i]) fail(`${p.memberNo} 会因减资归零。请先另行处理这名股东的持股，或减少减资数量`, 'WouldZeroHolder', 409);
    const own = await read<Hex[]>('IdentityRegistry', 'walletsOf', [p.investorId]);
    const free = await Promise.all(own.map(async (w) => { const [b, e] = await Promise.all([read<bigint>('ShareToken', 'balanceOf', [w]), read<[bigint, bigint, bigint]>('ShareToken', 'encumbrancesOf', [w])]); const f = b - e[1] - e[2]; return f > 0n ? f : 0n; }));
    return { p, shares, own, free };
  }));
  for (const { p, shares, own, free } of rows) {
    let left = shares;
    own.forEach((w, i) => { const n = left < free[i] ? left : free[i]; if (n > 0n) { wallets.push(w); amounts.push(n); left -= n; } });
    if (left > 0n) fail(`${p.memberNo} 的股权被质押或冻结，差 ${left} 枚无法注销。请先解除`, 'InsufficientAvailable', 409);
  }
  return { rows: rows.filter((r) => r.shares > 0n).map((r) => ({ p: r.p, shares: r.shares, amount: r.shares * price })), wallets, amounts };
}

interface Call { fn: string; args: unknown[]; title: string; lines: string[]; rows: { ref: number; shares: bigint }[] }
/** 由记录和当前链上状态生成合约调用。提交和每次签署时各算一遍，结果必须相同 */
async function callOf(a: Row): Promise<Call> {
  const price = BigInt(a.price), hash = rid(a);
  const needCompany = async (v: bigint) => { const c = await company(); if (c.available < v) fail(`公司账户余额不足：需要 ${yuan(v)} 元，现有 ${yuan(c.available)} 元。请先由出纳录入公司款项并复核`, 'InsufficientFunds', 409); };
  if (a.kind === 'reduce') {
    const r = await reduction(BigInt(a.shares), price), paid = BigInt(a.shares) * price;
    await needCompany(paid);
    return { fn: 'reduceCapital', args: [r.wallets, r.amounts, price, hash], title: `减资「${a.name}」：等比注销 ${a.shares} 枚，每枚退 ${yuan(price)} 元，共退 ${yuan(paid)} 元。${Number(a.notice_seconds) ? `已公示 ${span(Number(a.notice_seconds))}。` : ''}执行时撤销全部挂单`,
      lines: r.rows.map((x) => `${x.p.memberNo} ${x.p.pii.name}：注销 ${x.shares} 枚，退 ${yuan(x.amount)} 元`), rows: r.rows.map((x) => ({ ref: x.p.id, shares: x.shares })) };
  }
  const ps = new Map((await approved()).map((p) => [p.id, p]));
  const yes = (await itemsOf(a.id)).filter((i) => i.status === 'accepted').map((i) => ({ i, p: ps.get(i.investor_ref)!, shares: BigInt(i.shares) })).sort((x, y) => byNo(x.p, y.p));
  if (!yes.length) fail(a.kind === 'issue' ? '还没有人确认认购' : '股东还没有同意回购', 'NO_CONSENT', 409);
  const wallets = await Promise.all(yes.map(async (x) => getAddress((await one('SELECT address FROM wallets WHERE user_id=$1 AND active', [x.p.userId]))?.address ?? fail(`${x.p.memberNo} 没有可用钱包`, 'NO_WALLET', 409))));
  if (a.kind === 'buyback') {
    const { i, p, shares } = yes[0];
    if (getAddress(i.wallet) !== wallets[0]) fail(`${p.memberNo} 同意之后更换了钱包，原签名不能用。请取消后重新发起`, 'STALE_CONSENT', 409);
    await needCompany(shares * price);
    return { fn: 'buyback', args: [wallets[0], shares, price, hash, i.consent], title: `回购「${a.name}」：向 ${p.memberNo} ${p.pii.name} 回购 ${shares} 枚，单价 ${yuan(price)} 元，共付 ${yuan(shares * price)} 元，回购后注销`, lines: [], rows: [] };
  }
  yes.forEach(({ i, p }, n) => { if (getAddress(i.wallet) !== wallets[n]) fail(`${p.memberNo} 确认认购之后更换了钱包，原签名不能用。答复截止前可请其重新确认，否则请取消后重新发起`, 'STALE_CONSENT', 409); });
  await Promise.all(yes.map(async ({ p, shares }) => { const c = await read<bigint>('CashVoucher', 'availableOf', [p.investorId]); if (c < shares * price) fail(`${p.memberNo} 的可用资金不足：需要 ${yuan(shares * price)} 元，现有 ${yuan(c)} 元`, 'InsufficientFunds', 409); }));
  const total = yes.reduce((s, x) => s + x.shares, 0n);
  return { fn: 'issueForCash', args: [wallets, yes.map((x) => x.shares), price, hash, yes.map((x) => x.i.consent)], title: `增资「${a.name}」：向 ${yes.length} 人发行 ${total} 枚，单价 ${yuan(price)} 元，共收 ${yuan(total * price)} 元`,
    lines: yes.map((x) => `${x.p.memberNo} ${x.p.pii.name}：认购 ${x.shares} 枚，付 ${yuan(x.shares * price)} 元`), rows: [] };
}

/** 提交治理多签。先占住状态，股东从此不能再改答复 */
export async function submitAction(userId: number, id: number): Promise<number> {
  const a = (await one("UPDATE corporate_actions SET status='voting' WHERE id=$1 AND status='open' RETURNING *", [id])) ?? fail('这项事项已提交多签或已结束', 'CLOSED', 409);
  try {
    if (a.kind !== 'reduce' && Number(a.closes_at) > await nowOnChain() && (await itemsOf(id)).some((i) => i.status === 'invited')) fail('还有人没有答复。请等全部答复或过了截止时间再提交', 'WAITING', 409);
    if (a.kind === 'reduce' && Number(a.closes_at) > await nowOnChain()) fail('减资公示期还没有结束，期满后才能提交多签', 'IN_NOTICE', 409);
    const c = await callOf(a);
    const pid = await propose(userId, { kind: 'corporate', title: c.title, detail: { actionId: id, lines: c.lines }, contract: 'CorporateActions', fn: c.fn, args: c.args, evidence: a.resolution_hash });
    await tx(async (t) => {
      await t.query('UPDATE corporate_actions SET proposal_id=$2 WHERE id=$1', [id, pid]);
      if (a.kind !== 'reduce') return;
      await t.query('DELETE FROM corporate_items WHERE action_id=$1', [id]);
      for (const r of c.rows) await t.query("INSERT INTO corporate_items(action_id,investor_ref,offered,shares,status) VALUES ($1,$2,$3,$3,'accepted')", [id, r.ref, r.shares.toString()]);
    });
    return pid;
  } catch (e) {
    await q("UPDATE corporate_actions SET status='open' WHERE id=$1 AND status='voting' AND proposal_id IS NULL", [id]);
    throw e;
  }
}

/** 签署前核对：持股、钱包或资金在提交后变了，原提案的内容就不再正确，不能继续签 */
export async function checkProposal(proposalId: number): Promise<void> {
  await syncEvents(); // 上次执行可能已上链而没等到回执，先同步，防止重复执行
  const p = await one("SELECT data FROM gov_proposals WHERE id=$1 AND kind='corporate' AND status='open'", [proposalId]);
  if (!p) return;
  const a = (await one("SELECT * FROM corporate_actions WHERE proposal_id=$1 AND status='voting'", [proposalId])) ?? fail('对应的事项已结束，请撤回这份提案', 'CLOSED', 409);
  const c = await callOf(a);
  if (encode('CorporateActions', c.fn, c.args) !== p.data) fail('提交之后股东的持股或钱包有变化，这份提案的内容已过时。请发起人撤回，再重新提交多签', 'STALE_PROPOSAL', 409);
}
/** 提案撤回后，事项回到征询状态，可以重新提交或取消 */
export const releaseAction = (proposalId: number) => q("UPDATE corporate_actions SET status='open', proposal_id=NULL WHERE proposal_id=$1 AND status='voting'", [proposalId]);

/** 可以提交多签的事项数，用于待办 */
export async function readyCount(): Promise<number> {
  return (await one(`SELECT count(*)::int AS n FROM corporate_actions a WHERE status='open' AND ((kind='reduce' AND closes_at <= $1) OR (kind<>'reduce' AND EXISTS (SELECT 1 FROM corporate_items i WHERE i.action_id=a.id AND i.status='accepted')
    AND (closes_at <= $1 OR NOT EXISTS (SELECT 1 FROM corporate_items i WHERE i.action_id=a.id AND i.status='invited'))))`, [await nowOnChain()]))!.n;
}
export async function inviteCount(investorRef: number): Promise<number> {
  return (await one("SELECT count(*)::int AS n FROM corporate_items i JOIN corporate_actions a ON a.id=i.action_id WHERE i.investor_ref=$1 AND i.status='invited' AND a.status='open' AND a.closes_at > $2", [investorRef, await nowOnChain()]))!.n;
}

const base = (a: Row) => ({ id: a.id as number, kind: a.kind as Kind, name: a.name as string, price: a.price as string, status: a.status as string, closesAt: Number(a.closes_at), notice: Number(a.notice_seconds), resolutionHash: a.resolution_hash as Hex, tx: a.tx_hash as Hex | null, executedAt: a.executed_at ? Number(a.executed_at) : null });
export async function adminActions() {
  const [as, its, ps, m, c] = await Promise.all([q('SELECT * FROM corporate_actions ORDER BY id DESC'), q('SELECT * FROM corporate_items ORDER BY investor_ref'), approved(), market(), company()]);
  const byRef = new Map(ps.map((p) => [p.id, p]));
  const holders = await Promise.all(ps.map(async (p) => ({ id: p.id, investorId: p.investorId, name: `${p.memberNo} ${p.pii.name}`, balance: await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]), cash: await read<bigint>('CashVoucher', 'availableOf', [p.investorId]) })));
  const cash = new Map(holders.map((h) => [h.id, h.cash]));
  const list = await Promise.all(as.map(async (a) => {
    const price = BigInt(a.price), mine = its.filter((i) => i.action_id === a.id);
    let problem = '', items = mine.map((i) => { const n = BigInt(i.shares ?? i.offered); return { investorRef: i.investor_ref as number, name: `${byRef.get(i.investor_ref)?.memberNo ?? ''} ${byRef.get(i.investor_ref)?.pii.name ?? ''}`, offered: BigInt(i.offered), shares: i.status === 'accepted' ? n : null, amount: n * price, status: i.status as string, respondedAt: i.responded_at, short: a.kind === 'issue' && a.status === 'open' && i.status === 'accepted' && (cash.get(i.investor_ref) ?? 0n) < n * price }; });
    // 减资在提交前没有固定的分配，按当前名册试算
    if (a.kind === 'reduce' && a.status === 'open') {
      try { items = (await reduction(BigInt(a.shares), price)).rows.map((r) => ({ investorRef: r.p.id, name: `${r.p.memberNo} ${r.p.pii.name}`, offered: r.shares, shares: r.shares, amount: r.amount, status: 'preview', respondedAt: null, short: false })); }
      catch (e) { if (!(e instanceof AppError)) throw e; problem = e.message; }
    }
    const shares = a.kind === 'reduce' ? BigInt(a.shares) : items.reduce((s, i) => s + (i.shares ?? 0n), 0n), out = a.kind !== 'issue';
    const nav = m.price && a.status !== 'executed' && a.status !== 'cancelled' && shares > 0n ? navAfter(m.price.navPerToken, m.supply, out ? -shares : shares, out ? -shares * price : shares * price) : null;
    return { ...base(a), planned: BigInt(a.shares), shares, amount: shares * price, items, problem, navAfter: nav, waiting: Number(a.closes_at) > m.now && (a.kind === 'reduce' || items.some((i) => i.status === 'invited')) };
  }));
  return { market: m, companyBalance: c.available, holders, list, resolutions: await pendingResolutions(), deployed: has('ShareholderMeeting') };
}

/** 附件可能是股东的证件或司法文书。董事、合规官和审计机构可以看全部；其他岗位只能看自己上传的，以及净值报告、公司决议和对账单 */
export async function staffMaySee(u: { id: number; role: string }, hash: string): Promise<boolean> {
  if (['director', 'compliance', 'auditor'].includes(u.role)) return true;
  return Boolean(await one(`SELECT 1 FROM documents d WHERE d.hash=$1 AND (d.uploaded_by=$2
    OR EXISTS(SELECT 1 FROM nav_reports r WHERE r.report_hash=d.hash)
    OR EXISTS(SELECT 1 FROM corporate_actions a WHERE a.resolution_hash=d.hash)
    OR EXISTS(SELECT 1 FROM gov_proposals p WHERE p.kind='dividend' AND p.detail->>'resolutionHash'=d.hash)
    OR EXISTS(SELECT 1 FROM events e WHERE e.contract='CashVoucher' AND e.name='Reconciled' AND e.args->>'statementHash'=d.hash))`, [hash, u.id]));
}
/** 股东只看到与自己有关的事项和自己的数字 */
export async function portalActions(p: Person) {
  const rows = await q("SELECT a.*, i.offered, i.shares AS my_shares, i.status AS my_status FROM corporate_actions a JOIN corporate_items i ON i.action_id=a.id WHERE i.investor_ref=$1 AND (a.kind<>'reduce' OR a.status IN ('voting','executed')) ORDER BY a.id DESC", [p.id]);
  return rows.map((a) => ({ ...base(a), offered: a.offered as string, shares: a.my_shares as string | null, myStatus: a.my_status as string }));
}
/** 公示中（含期满待提交）的减资，向全体在册股东公开总数。每人的注销数到提交多签时才按名册固定 */
export async function reductionNotices(p: Person) {
  if (await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]) === 0n) return [];
  return (await q("SELECT * FROM corporate_actions WHERE kind='reduce' AND status='open' AND notice_seconds>0 ORDER BY id DESC")).map((a) => ({ ...base(a), shares: a.shares as string }));
}
/** 与事项有关的股东可以下载对应的决议文件 */
export async function maySeeResolution(userId: number, hash: string): Promise<boolean> {
  if (await one(`SELECT 1 FROM corporate_actions a JOIN corporate_items i ON i.action_id=a.id JOIN investors v ON v.id=i.investor_ref
  WHERE v.user_id=$1 AND a.resolution_hash=$2 AND a.status<>'cancelled' AND (a.kind<>'reduce' OR a.status IN ('voting','executed'))`, [userId, hash])) return true;
  const p = await personOfUser(userId);
  return Boolean(p?.status === 'approved' && (await reductionNotices(p)).some((a) => a.resolutionHash === hash));
}
