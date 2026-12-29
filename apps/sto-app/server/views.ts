import type { Hex } from 'viem';
import { dep, has, nowOnChain, read } from './chain.ts';
import { events, type Ev } from './indexer.ts';
import { one, q, type Row } from './db.ts';
import { open } from './crypto.ts';
import { reductionNotice } from './settings.ts';

export const ZERO32 = ('0x' + '0'.repeat(64)) as Hex;
export const ORDER_STATUS = ['none', 'rofr', 'open', 'filled', 'cancelled', 'expired', 'expired_band'] as const;
export interface Pii { name: string; idNumber: string; contact: string; beneficialOwner?: string }
export interface Person { id: number; userId: number; memberNo: string; investorId: Hex; kind: string; pii: Pii; status: string; kycExpiry: number; salt: string }

export const toPerson = (r: Row): Person => ({ id: r.id, userId: r.user_id, memberNo: r.member_no ?? '', investorId: r.investor_id, kind: r.kind, pii: JSON.parse(open(r.pii_enc)), status: r.status, kycExpiry: Number(r.kyc_expiry), salt: r.salt });
export const people = async () => (await q('SELECT * FROM investors ORDER BY id')).map(toPerson);
export const personOfUser = async (userId: number) => { const r = await one('SELECT * FROM investors WHERE user_id=$1', [userId]); return r ? toPerson(r) : undefined; };

/** 钱包 → 股东编号,来自链上绑定事件 */
export async function walletMap(): Promise<Map<string, Hex>> {
  const m = new Map<string, Hex>();
  for (const e of await events('IdentityRegistry', 'InvestorRegistered', 'WalletBound')) m.set(e.args.wallet.toLowerCase(), e.args.investorId);
  return m;
}

export async function market() {
  const [state, version, paused, holderCount, maxHolders, supply, now, rofr, halted, bandBps, timing, tokenPaused, currency, reduceNotice, maxBandBps, nextBand, nextTiming, nextAuditor] = await Promise.all([
    read<number>('NavOracle', 'state'), read<bigint>('NavOracle', 'currentVersion'), read<boolean>('ShareExchange', 'tradingPaused'),
    read<bigint>('ShareToken', 'holderCount'), read<bigint>('ShareToken', 'maxHolders'), read<bigint>('ShareToken', 'totalSupply'), nowOnChain(),
    read<[boolean, bigint]>('ShareExchange', 'rofrConfig'), read<boolean>('CashVoucher', 'halted'), read<number>('NavOracle', 'bandBps'),
    read<[bigint, bigint]>('NavOracle', 'timing'), read<boolean>('ShareToken', 'paused').catch(() => false), read<Hex>('CashVoucher', 'currencyCode'), reductionNotice(), read<number>('NavOracle', 'MAX_BAND_BPS'),
    read<[number, bigint]>('NavOracle', 'scheduledBand'), read<[bigint, bigint, bigint]>('NavOracle', 'scheduledTiming'), read<[Hex, bigint]>('NavOracle', 'scheduledAuditor')]);
  const v = version > 0n ? await read('NavOracle', 'getVersion', [version]) : null;
  return {
    navState: Number(state), version: version.toString(), price: v && { navId: v.navId, navPerToken: v.navPerToken, minPrice: v.minPrice, maxPrice: v.maxPrice, bandBps: v.bandBps, startedAt: Number(v.startedAt), expiresAt: Number(v.expiresAt) },
    paused, tokenPaused, halted, holderCount: Number(holderCount), maxHolders: Number(maxHolders), supply, now, bandBps: Number(bandBps), maxBandBps: Number(maxBandBps),
    rofr: { enabled: rofr[0], noticePeriod: Number(rofr[1]) }, reduceNotice, timing: { notice: Number(timing[0]), validity: Number(timing[1]) },
    // 治理已批准、等待生效的更改，向全体股东公开
    scheduled: {
      band: nextBand[1] ? { bps: Number(nextBand[0]), at: Number(nextBand[1]) } : null,
      timing: nextTiming[2] ? { notice: Number(nextTiming[0]), validity: Number(nextTiming[1]), at: Number(nextTiming[2]) } : null,
      auditor: nextAuditor[1] ? { address: nextAuditor[0], at: Number(nextAuditor[1]) } : null,
    },
    currency: Buffer.from(currency.slice(2), 'hex').toString('ascii').replace(/\0/g, ''),
    tradable: Number(state) === 1 && !paused && !tokenPaused && !halted, chainId: dep.chainId,
  };
}

export const SIDE = ['sell', 'buy'] as const;
/** maker 是挂单人:卖单为卖方,买单为买方。bidId 不为 0 表示这张卖单由股东响应买单产生,designatedBuyer 就是买方 */
export interface OrderView { id: number; side: typeof SIDE[number]; bidId: number; maker: Hex; makerId: Hex; designatedBuyer: Hex; amount: bigint; remaining: bigint; price: bigint; rofrEndsAt: number; expiresAt: number; allOrNone: boolean; status: typeof ORDER_STATUS[number]; closedOnChain: boolean; createdAt: number }
const finished = new Map<string, OrderView>(); // 已写入终态的挂单不再变化
export async function orders(): Promise<OrderView[]> {
  const n = Number(await read<bigint>('ShareExchange', 'orderCount'));
  const [wm, created, closed] = await Promise.all([walletMap(), events('ShareExchange', 'OrderCreated', 'BidCreated'), events('ShareExchange', 'OrderClosed')]);
  const at = new Map(created.map((e) => [Number(e.args.orderId), e.ts]));
  const shut = new Set(closed.map((e) => Number(e.args.orderId)));
  return Promise.all(Array.from({ length: n }, async (_, i) => {
    const id = i + 1, k = dep.contracts.ShareExchange + ':' + id;
    const hit = finished.get(k); if (hit) return hit;
    const [o, s] = await Promise.all([read('ShareExchange', 'getOrder', [BigInt(id)]), read<number>('ShareExchange', 'orderStatus', [BigInt(id)])]);
    const status = ORDER_STATUS[Number(s)];
    const v: OrderView = { id, side: SIDE[Number(o.side)], bidId: Number(o.bidId), maker: o.maker, makerId: wm.get(o.maker.toLowerCase()) ?? ZERO32, designatedBuyer: o.designatedBuyer, amount: o.amount, remaining: o.remaining, price: o.price,
      rofrEndsAt: Number(o.rofrEndsAt), expiresAt: Number(o.expiresAt), allOrNone: o.allOrNone, status, closedOnChain: shut.has(id) || status === 'filled', createdAt: at.get(id) ?? 0 };
    if (shut.has(id) || status === 'filled') finished.set(k, v);
    return v;
  }));
}

/** 买单的进展。合约里买单在全部有人响应后就结束,是否买到要看由它产生的卖单:优先购买期内待定,被其他股东优先认购的部分不再成交 */
export function bidProgress(bid: OrderView, all: OrderView[], ts: Trade[]) {
  const sales = all.filter((o) => o.bidId === bid.id), ids = new Set(sales.map((o) => o.id));
  // 刚交割、成交事件还没同步时仍算待定，否则会短暂显示成“未买到”
  const settling = (o: OrderView) => o.status === 'filled' && !ts.some((t) => t.orderId === o.id);
  const pending = sales.filter((o) => o.status === 'rofr' || settling(o)).reduce((a, o) => a + (o.remaining || o.amount), 0n);
  const bought = ts.filter((t) => ids.has(t.orderId) && t.buyer === bid.makerId).reduce((a, t) => a + BigInt(t.amount), 0n);
  const status = bid.status !== 'filled' || bought === bid.amount ? bid.status : pending > 0n ? 'waiting' : bought > 0n ? 'part' : 'missed';
  return { bought, pending, status };
}

export interface Trade { orderId: number; ts: number; seller: Hex; buyer: Hex; amount: string; price: string; payment: string; priceVersion: string; tx: string }
export async function trades(): Promise<Trade[]> {
  const [fills, created, wm] = await Promise.all([events('ShareExchange', 'OrderFilled'), events('ShareExchange', 'OrderCreated'), walletMap()]);
  const seller = new Map(created.map((e) => [e.args.orderId, e.args.seller]));
  const who = (w?: string) => (w && wm.get(w.toLowerCase())) || ZERO32;
  return fills.map((e) => ({ orderId: Number(e.args.orderId), ts: e.ts, seller: who(seller.get(e.args.orderId)), buyer: who(e.args.buyer), amount: e.args.amount, price: e.args.price, payment: e.args.payment, priceVersion: e.args.priceVersion, tx: e.tx_hash })).reverse();
}

/** 换钱包申请的状态。案件过期不会产生链上事件，只能现查；过期后旧钱包仍停用，直到合规官驳回 */
export const walletRequestStatus = async (r: Row): Promise<string> =>
  r.status === 'proposed' && r.case_id && Number((await read('CaseController', 'getCase', [r.case_id])).status) === 4 ? 'expired' : r.status;

/** 新报告的审计截止时间下限：合约不允许早于上一份已通过的报告（含公示期内的） */
export const minCutoff = async (): Promise<number> => Number((await one("SELECT max(cutoff_at) AS at FROM nav_reports WHERE status='approved'"))?.at ?? 0);

export async function navHistory() {
  const [vs, reports] = await Promise.all([events('NavOracle', 'PriceVersionCreated'),
    q('SELECT r.id,r.period,r.report_hash,r.cutoff_at,r.effective_at,r.nav_total,r.status,r.nav_id,r.auditor_sig IS NOT NULL AS signed,d.name AS file FROM nav_reports r JOIN documents d ON d.hash=r.report_hash ORDER BY r.id DESC')]);
  const [subs, revs] = await Promise.all([events('NavOracle', 'NavSubmitted'), events('NavOracle', 'NavReviewed')]);
  return {
    versions: vs.map((e) => ({ ...e.args, ts: e.ts })).reverse(),
    reports: reports.map((r): Row => ({ ...r, cutoff_at: Number(r.cutoff_at), effective_at: Number(revs.findLast((e) => e.args.navId === r.nav_id)?.args.effectiveAt ?? r.effective_at) })),
    chainNavs: subs.map((e) => ({ ...e.args, ts: e.ts })),
  };
}

export interface PriceStep { from: number; to: number | null; nav: bigint; min: bigint; max: bigint }
const steps = new Map<string, Omit<PriceStep, 'to'> & { expiresAt: number }>(); // 已写入链上的价格版本不再变化
/** 走势图数据：公开挂单（含买单）的成交，以及每个价格版本的起止时间和区间。定向转让只有当事人能看到挂单，成交价也不在这里公开 */
export async function priceHistory() {
  const [fills, created, accepted, vs, now] = await Promise.all([events('ShareExchange', 'OrderFilled'), events('ShareExchange', 'OrderCreated'), events('ShareExchange', 'BidAccepted'), events('NavOracle', 'PriceVersionCreated'), nowOnChain()]);
  const open = new Set([...created.filter((e) => e.args.designatedBuyer === ZERO32).map((e) => e.args.orderId), ...accepted.map((e) => e.args.saleId)]);
  const all = await Promise.all(vs.filter((e) => e.args.navId !== '0' && e.args.navPerToken !== '0').map(async (e) => {
    const k = dep.contracts.NavOracle + ':' + e.args.version, hit = steps.get(k); if (hit) return hit;
    const v = await read('NavOracle', 'getVersion', [BigInt(e.args.version)]);
    const x = { from: Number(v.startedAt), nav: v.navPerToken as bigint, min: v.minPrice as bigint, max: v.maxPrice as bigint, expiresAt: Number(v.expiresAt) };
    steps.set(k, x); return x;
  }));
  return {
    now,
    trades: fills.filter((e) => open.has(e.args.orderId)).map((e) => ({ ts: e.ts, price: e.args.price as string, amount: e.args.amount as string })),
    // to 为空表示仍然有效；过期后到下一版本之间没有参考净值
    steps: all.map(({ expiresAt, ...x }, i): PriceStep => { const end = Math.min(expiresAt, all[i + 1]?.from ?? Infinity); return { ...x, to: end > now ? null : end }; }),
  };
}

const DIST = ['none', 'approved', 'finalized', 'open', 'cancelled'];
export async function distributions() {
  if (!has('DividendDistributor')) return [];
  const n = Number(await read<bigint>('DividendDistributor', 'distributionCount'));
  const titles = new Map((await q("SELECT detail FROM gov_proposals WHERE kind='dividend'")).map((r) => [r.detail.resolutionHash, r.detail.name]));
  const all = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const id = i + 1, d = await read('DividendDistributor', 'getDistribution', [BigInt(id)]);
    return { id, name: titles.get(d.resolutionHash) ?? `第 ${id} 次分红`, resolutionHash: d.resolutionHash as Hex, recordAt: Number(d.recordAt), total: d.total as bigint, totalShares: d.totalShares as bigint, paid: d.paid as bigint, carryIn: d.carryIn as bigint, status: DIST[Number(d.status)] };
  }));
  return all.reverse();
}

/** 某股东的资金流水,由链上事件还原 */
export async function cashLedger(account: Hex) {
  const names = ['Paid', 'DepositConfirmed', 'DepositReversed', 'WithdrawalRequested', 'WithdrawalClosed', 'FundsLocked', 'FundsReleased'];
  const evs = await events('CashVoucher', ...names);
  // 公司行为的付款与事件在同一笔交易里,据此写明用途
  const why = new Map((await events('CorporateActions', 'CapitalIncreased', 'SharesBoughtBack', 'CapitalReduced')).map((e) => [e.tx_hash, ({ CapitalIncreased: '增资认购款', SharesBoughtBack: '公司回购款', CapitalReduced: '减资退款' } as Record<string, string>)[e.name]]));
  const wd = new Map(evs.filter((e) => e.name === 'WithdrawalRequested').map((e) => [e.args.requestId, e.args]));
  const depo = new Map(evs.filter((e) => e.name === 'DepositConfirmed').map((e) => [e.args.bankRef, e.args]));
  const out: { ts: number; what: string; amount: string; tx: string }[] = [];
  const add = (e: Ev, what: string, amount: string) => out.push({ ts: e.ts, what, amount, tx: e.tx_hash });
  for (const e of evs) {
    const a = e.args;
    if (e.name === 'Paid' && a.from === account) add(e, why.get(e.tx_hash) ?? '付款', '-' + a.amount);
    if (e.name === 'Paid' && a.to === account) add(e, why.get(e.tx_hash) ?? '收款', a.amount);
    if (e.name === 'DepositConfirmed' && a.account === account) add(e, '入金到账', a.amount);
    if (e.name === 'DepositReversed' && depo.get(a.bankRef)?.account === account) add(e, '入金被银行撤销', '-' + a.burned);
    if (e.name === 'WithdrawalClosed' && Number(a.status) === 2 && wd.get(a.requestId)?.account === account) add(e, '出金完成', '-' + wd.get(a.requestId)!.amount);
  }
  return out.reverse();
}
/** 给股东看的资金保障情况：只有全体合计和最近一次对账，不含公司账户余额和任何个人的数据 */
export async function reserve() {
  const [vouchers, recs] = await Promise.all([read<bigint>('CashVoucher', 'totalVouchers'), events('CashVoucher', 'Reconciled')]);
  const e = recs.at(-1);
  return { vouchers, last: e ? { ts: e.ts, custodyBalance: e.args.custodyBalance as string, voucherSupply: e.args.voucherSupply as string } : null };
}
const WD = ['none', 'pending', 'completed', 'failed'];
export async function withdrawals() {
  const [req, closed, off] = await Promise.all([events('CashVoucher', 'WithdrawalRequested'), events('CashVoucher', 'WithdrawalClosed'), q('SELECT * FROM withdrawals')]);
  const done = new Map(closed.map((e) => [e.args.requestId, e])), info = new Map(off.map((r) => [r.request_id, r]));
  return req.map((e) => ({ id: e.args.requestId as string, account: e.args.account as Hex, amount: e.args.amount as string, ts: e.ts,
    status: WD[Number(done.get(e.args.requestId)?.args.status ?? 1)], closedAt: done.get(e.args.requestId)?.ts ?? null, paid: Boolean(info.get(e.args.requestId)?.bank_ref), paidBy: info.get(e.args.requestId)?.paid_by ?? null, bankAccountId: (info.get(e.args.requestId)?.bank_account_id ?? null) as number | null })).reverse();
}
/** 所有合约持仓名册;at 为空表示当前 */
export async function register(at?: number) {
  const [ps, wm] = await Promise.all([people(), walletMap()]);
  const ids = at ? await read<Hex[]>('ShareToken', 'holdersAt', [at]) : await read<Hex[]>('ShareToken', 'holders');
  const supply = at ? await read<bigint>('ShareToken', 'totalSupplyAt', [at]) : await read<bigint>('ShareToken', 'totalSupply');
  const byId = new Map(ps.map((p) => [p.investorId, p]));
  const wallets = (id: Hex) => [...wm].filter(([, v]) => v === id).map(([w]) => w as Hex);
  const rows = await Promise.all(ids.map(async (id) => {
    const p = byId.get(id);
    const balance = await (at ? read<bigint>('ShareToken', 'balanceOfInvestorAt', [id, at]) : read<bigint>('ShareToken', 'balanceOfInvestor', [id]));
    const base = { investorId: id, memberNo: p?.memberNo ?? '', name: p?.pii.name ?? '(未匹配档案)', kind: p?.kind ?? '', balance };
    if (at) return { ...base, locked: 0n, pledged: 0n, frozen: 0n, isFrozen: false };
    const enc = await Promise.all(wallets(id).map((w) => read<[bigint, bigint, bigint]>('ShareToken', 'encumbrancesOf', [w])));
    const sum = (i: number) => enc.reduce((a, e) => a + e[i], 0n);
    return { ...base, locked: sum(0), pledged: sum(1), frozen: sum(2), isFrozen: await read<boolean>('ShareToken', 'isInvestorFrozen', [id]) };
  }));
  rows.sort((a, b) => (a.balance < b.balance ? 1 : a.balance > b.balance ? -1 : a.memberNo.localeCompare(b.memberNo)));
  return { supply, rows };
}
