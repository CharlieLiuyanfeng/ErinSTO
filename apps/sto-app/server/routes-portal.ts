import type { FastifyInstance } from 'fastify';
import type { Hex } from 'viem';
import { action, need, newWallet, str, type User } from './auth.ts';
import { read, send, signerOf } from './chain.ts';
import { audit, one, q } from './db.ts';
import { open, randomHex32, saltedHash, seal } from './crypto.ts';
import { fail } from './errors.ts';
import { company } from './init.ts';
import { CREDIT_CODE_BAD, idLabel, normId, validCreditCode } from '../shared/roster.ts';
import { inviteCount, portalActions, reductionNotices, respond } from './corporate.ts';
import { appoint, markViewed, meetingTodo, portalMeetings, proposeByHolder, signMinutes, support, vote, withdraw } from './meeting.ts';
import { meetingBody, saveUpload } from './meeting-input.ts';
import { bidProgress, cashLedger, distributions, market, navHistory, orders, people, personOfUser, priceHistory, reserve, trades, walletRequestStatus, withdrawals, ZERO32, type Person } from './views.ts';

/** 正整数（股数） */
export const qty = (v: unknown, label = '数量'): bigint => {
  const s = String(v ?? '').trim();
  if (!/^\d{1,30}$/.test(s) || BigInt(s) === 0n) fail(`${label}须为大于 0 的整数`);
  return BigInt(s);
};
/** 金额按字符串解析成“分”,不经过浮点数 */
export const cents = (v: unknown, label = '金额'): bigint => {
  const m = /^(\d{1,24})(?:\.(\d{1,2}))?$/.exec(String(v ?? '').trim().replaceAll(',', ''));
  if (!m) return fail(`${label}格式不正确，最多两位小数`);
  const n = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  if (n <= 0n) fail(`${label}须大于 0`);
  return n;
};
export const intId = (v: unknown): number => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : fail('编号无效'); };

const S = ['shareholder'] as const;
const member = async (u: User): Promise<Person> => {
  const p = await personOfUser(u.id);
  if (!p || p.status !== 'approved') return fail('准入申请尚未通过，暂不能操作', 'NOT_APPROVED', 403);
  return p;
};
const sign = async (u: User) => ({ userId: u.id, account: await signerOf(u.id) });

async function position(p: Person) {
  const wallets = await read<Hex[]>('IdentityRegistry', 'walletsOf', [p.investorId]);
  const [balance, cash, available, debt, frozen, inv, enc] = await Promise.all([
    read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]), read<[bigint, bigint]>('CashVoucher', 'balanceOf', [p.investorId]),
    read<bigint>('CashVoucher', 'availableOf', [p.investorId]), read<bigint>('CashVoucher', 'debtOf', [p.investorId]),
    read<boolean>('ShareToken', 'isInvestorFrozen', [p.investorId]), read('IdentityRegistry', 'getInvestor', [p.investorId]),
    Promise.all(wallets.map((w) => Promise.all([read<bigint>('ShareToken', 'availableOf', [w]), read<[bigint, bigint, bigint]>('ShareToken', 'encumbrancesOf', [w])])))]);
  const sum = (f: (x: typeof enc[number]) => bigint) => enc.reduce((a, x) => a + f(x), 0n);
  return { balance, available: sum((x) => x[0]), locked: sum((x) => x[1][0]), pledged: sum((x) => x[1][1]), frozenAmount: sum((x) => x[1][2]), frozen, wallets,
    cash: { total: cash[0], locked: cash[1], available, debt }, investorStatus: Number(inv.status), kycExpiry: Number(inv.kycExpiry) };
}

export function portalRoutes(app: FastifyInstance) {
  const get = (url: string, fn: (u: User, req: any) => Promise<unknown>) => app.get('/api/portal' + url, { preHandler: need(...S) }, (req) => fn(req.user, req));
  const post = (url: string, fn: (u: User, b: any, params: any) => Promise<unknown>, pin = true) =>
    action(app, '/api/portal' + url, [...S], (req) => fn(req.user, req.body ?? {}, req.params), { pin });

  get('/summary', async (u) => {
    const [m, p] = await Promise.all([market(), personOfUser(u.id)]);
    const person = p && { memberNo: p.memberNo, name: p.pii.name, kind: p.kind, status: p.status };
    if (!p || p.status !== 'approved') return { market: m, person, position: null, reason: p ? (await one('SELECT reason FROM investors WHERE id=$1', [p.id]))?.reason : null };
    const [pos, ds] = await Promise.all([position(p), distributions()]);
    const open = ds.filter((d) => d.status === 'open');
    const claim = await Promise.all(open.map((d) => read<bigint>('DividendDistributor', 'claimable', [BigInt(d.id), p.investorId])));
    return { market: m, person, position: pos, claimable: claim.reduce((a, b) => a + b, 0n), invites: await inviteCount(p.id), notices: (await reductionNotices(p)).length, meetings: await meetingTodo(p) };
  });

  get('/nav', async () => {
    const h = await navHistory();
    return { market: await market(), versions: h.versions, reports: h.reports.filter((r) => r.status === 'approved').map((r) => ({ period: r.period, hash: r.report_hash, file: r.file, cutoffAt: r.cutoff_at, effectiveAt: r.effective_at, navTotal: r.nav_total })) };
  });

  get('/orders', async (u) => {
    const [m, all, ps, me] = await Promise.all([market(), orders(), people(), personOfUser(u.id)]);
    const no = new Map(ps.map((p) => [p.investorId, p.memberNo]));
    const mine = me?.status === 'approved' ? me.investorId : ZERO32;
    const holds = mine !== ZERO32 && (await read<bigint>('ShareToken', 'balanceOfInvestor', [mine])) > 0n;
    const live = all.filter((o) => (o.status === 'open' || o.status === 'rofr') &&
      (o.designatedBuyer === ZERO32 || o.designatedBuyer === mine || o.makerId === mine || (o.status === 'rofr' && holds)));
    return { market: m, orders: await Promise.all(live.map(async (o) => {
      // 认购资格以通知期开始时的名册为准；只告诉本人自己的情况，不透露其他人是否认购
      let rofr = null;
      if (o.status === 'rofr' && mine !== ZERO32) {
        const parties = await read<any[]>('ShareExchange', 'rofrParties', [BigInt(o.id)]);
        const x = parties.find((p) => p.investorId === mine);
        if (x) rofr = { responded: x.responded, subscribed: x.subscribed };
      }
      return { ...o, maker: undefined, makerId: undefined, makerNo: no.get(o.makerId) ?? '', mine: o.makerId === mine, directed: o.designatedBuyer !== ZERO32, designatedBuyer: undefined, forMe: o.designatedBuyer === mine && mine !== ZERO32, rofr };
    })) };
  });

  get('/prices', () => priceHistory());

  get('/mine', async (u) => {
    const p = await member(u);
    const [all, ts, ps] = await Promise.all([orders(), trades(), people()]);
    const no = new Map(ps.map((x) => [x.investorId, x.memberNo]));
    return {
      orders: all.filter((o) => o.makerId === p.investorId).reverse().map((o) => ({ ...o, buyerNo: o.designatedBuyer === ZERO32 ? null : no.get(o.designatedBuyer), ...(o.side === 'buy' ? bidProgress(o, all, ts) : {}) })),
      trades: ts.filter((t) => t.seller === p.investorId || t.buyer === p.investorId).map((t) => ({ orderId: t.orderId, ts: t.ts, side: t.seller === p.investorId ? 'sell' : 'buy', other: no.get(t.seller === p.investorId ? t.buyer : t.seller) ?? '', amount: t.amount, price: t.price, payment: t.payment, tx: t.tx })),
    };
  });

  get('/cash', async (u) => {
    const p = await member(u);
    const [pos, ledger, wds, safe, ds] = await Promise.all([position(p), cashLedger(p.investorId), withdrawals(), reserve(), q('SELECT * FROM deposits WHERE investor_ref=$1 ORDER BY id DESC', [p.id])]);
    return { cash: pos.cash, custodyName: (await company())?.custodyName ?? null, reserve: safe, ledger, withdrawals: wds.filter((w) => w.account === p.investorId).map(({ paidBy: _, ...w }) => w),
      deposits: ds.map((d) => ({ id: d.id, amount: d.amount, status: d.status, note: d.note, bankRef: open(d.bank_ref_enc), createdAt: d.created_at })) };
  });

  get('/dividends', async (u) => {
    const p = await member(u);
    const ds = await distributions();
    return Promise.all(ds.filter((d) => d.status !== 'cancelled').map(async (d) => {
      const known = d.status === 'finalized' || d.status === 'open';
      const [shares, claimed] = known ? await Promise.all([read<bigint>('ShareToken', 'balanceOfInvestorAt', [p.investorId, d.recordAt - 1]), read<boolean>('DividendDistributor', 'isClaimed', [BigInt(d.id), p.investorId])]) : [null, false];
      return { id: d.id, name: d.name, recordAt: d.recordAt, status: d.status, total: d.total, shares, totalShares: d.totalShares, claimed, amount: shares !== null && d.totalShares > 0n ? (d.total * shares) / d.totalShares : null };
    }));
  });

  get('/capital', async (u) => { const p = await member(u); return { market: await market(), cash: await read<bigint>('CashVoucher', 'availableOf', [p.investorId]), list: await portalActions(p), notices: await reductionNotices(p) }; });

  get('/meetings', async (u) => portalMeetings(await member(u)));

  get('/account', async (u) => {
    const p = await personOfUser(u.id);
    const app = p ? await one('SELECT status,reason,created_at FROM investors WHERE id=$1', [p.id]) : null;
    const wallets = await q('SELECT address, active, created_at FROM wallets WHERE user_id=$1 ORDER BY created_at DESC', [u.id]);
    // 持股按钱包从链上读取：换钱包期间旧钱包已停用，但股权仍在旧钱包里
    const held = await Promise.all(wallets.map((w) => Promise.all([read<bigint>('ShareToken', 'balanceOf', [w.address]), read<bigint>('ShareToken', 'availableOf', [w.address])])));
    return { username: u.username, person: p && { memberNo: p.memberNo, kind: p.kind, ...p.pii, status: p.status, kycExpiry: p.kycExpiry }, application: app,
      wallets: wallets.map((w, i) => ({ ...w, balance: held[i][0], available: held[i][1] })),
      requests: await Promise.all((await q('SELECT id, reason, status, created_at, new_wallet, case_id FROM wallet_requests WHERE user_id=$1 ORDER BY id DESC', [u.id])).map(async ({ case_id, ...r }) => ({ ...r, status: await walletRequestStatus({ ...r, case_id }) }))) };
  });

  post('/application', async (u, b) => {
    const kind = b.kind === 'corporate' ? 'corporate' : 'natural';
    const pii = { name: str(b.name, kind === 'corporate' ? '企业全称' : '姓名', 100), idNumber: str(b.idNumber, idLabel(kind), 60), contact: str(b.contact, '联系方式', 100),
      ...(kind === 'corporate' ? { beneficialOwner: str(b.beneficialOwner, '实际控制人', 200) } : {}) };
    if (kind === 'corporate' && !validCreditCode(pii.idNumber = normId(pii.idNumber))) fail(CREDIT_CODE_BAD);
    if (b.noProxy !== true) fail('请确认不存在未披露的代持');
    const old = await one('SELECT id,status FROM investors WHERE user_id=$1', [u.id]);
    if (old && old.status !== 'rejected') fail('申请已提交，请等待审核', 'EXISTS', 409);
    const salt = randomHex32(), hash = saltedHash(salt, JSON.stringify(pii));
    if (old) await q("UPDATE investors SET kind=$2,pii_enc=$3,salt=$4,kyc_hash=$5,status='pending',reason=NULL,created_at=now(),decided_at=NULL WHERE id=$1", [old.id, kind, seal(JSON.stringify(pii)), salt, hash]);
    else await q("INSERT INTO investors(user_id,kind,pii_enc,salt,kyc_hash,status) VALUES ($1,$2,$3,$4,$5,'pending')", [u.id, kind, seal(JSON.stringify(pii)), salt, hash]);
    await audit(u.id, '提交准入申请');
  }, false);

  post('/orders', async (u, b) => {
    await member(u);
    if (b.side !== undefined && b.side !== 'sell' && b.side !== 'buy') fail('请选择卖出或买入');
    const buying = b.side === 'buy';
    let buyer: Hex = ZERO32;
    if (buying && b.designated) fail('买入挂单不能指定对方');
    if (b.designated) {
      const no = str(b.designated, '受让方股东编号').toUpperCase();
      buyer = (await people()).find((x) => x.memberNo === no && x.status === 'approved')?.investorId ?? fail(`找不到股东编号 ${no}`);
    }
    const days = Number(b.days ?? 30);
    if (!(days > 0 && days <= 30)) fail('有效期须在 30 天以内');
    const amount = qty(b.amount), price = cents(b.price, '价格'), seconds = BigInt(Math.round(days * 86400)), whole = b.allOrNone === true;
    const r = buying ? await send(await sign(u), 'ShareExchange', 'createBid', [amount, price, seconds, whole])
      : await send(await sign(u), 'ShareExchange', 'createOrder', [amount, price, buyer, seconds, whole]);
    return { orderId: r.result, tx: r.hash };
  });
  post('/orders/:id/buy', async (u, b, a) => {
    await member(u);
    const id = BigInt(intId(a.id)), amount = qty(b.amount);
    // 用户在界面上看到并确认的单价，与链上不一致就拒绝
    if ((await read('ShareExchange', 'getOrder', [id])).price !== cents(b.price, '价格')) fail('挂单价格与页面显示不一致，请刷新后重试', 'STALE', 409);
    return { tx: (await send(await sign(u), 'ShareExchange', 'fillOrder', [id, amount])).hash };
  });
  // 响应买单。优先购买开启时不会马上成交,rofr 告诉界面该怎么提示
  post('/orders/:id/sell', async (u, b, a) => {
    await member(u);
    const id = BigInt(intId(a.id)), amount = qty(b.amount);
    if ((await read('ShareExchange', 'getOrder', [id])).price !== cents(b.price, '价格')) fail('挂单价格与页面显示不一致，请刷新后重试', 'STALE', 409);
    const r = await send(await sign(u), 'ShareExchange', 'sellToBid', [id, amount]);
    return { saleId: r.result, tx: r.hash, rofr: Number(await read<number>('ShareExchange', 'orderStatus', [r.result])) === 1 };
  });
  post('/orders/:id/cancel', async (u, _b, a) => ({ tx: (await send(await sign(u), 'ShareExchange', 'cancelOrder', [BigInt(intId(a.id))])).hash }));
  post('/orders/:id/rofr', async (u, b, a) => {
    await member(u);
    return { tx: (await send(await sign(u), 'ShareExchange', 'subscribeRofr', [BigInt(intId(a.id)), b.decline === true ? 0n : qty(b.amount)])).hash };
  });
  post('/deposits', async (u, b) => {
    const p = await member(u);
    await q("INSERT INTO deposits(investor_ref,account,amount,payer_enc,bank_ref_enc,status) VALUES ($1,$2,$3,$4,$5,'declared')",
      [p.id, p.investorId, cents(b.amount).toString(), seal(str(b.payer, '付款户名')), seal(str(b.bankRef, '银行流水号', 80))]);
    await audit(u.id, '申报入金');
  }, false);
  post('/deposits/:id/withdraw', async (u, _b, a) => {
    const p = await member(u);
    if (!(await one("UPDATE deposits SET status='withdrawn', updated_at=now() WHERE id=$1 AND investor_ref=$2 AND status='declared' AND bank_ref IS NULL RETURNING id", [intId(a.id), p.id]))) fail('这笔申报已在处理，不能撤回', 'CLOSED', 409);
  }, false);
  post('/withdrawals', async (u, b) => { await member(u); const r = await send(await sign(u), 'CashVoucher', 'requestWithdrawal', [cents(b.amount)]); return { requestId: r.result, tx: r.hash }; });
  post('/dividends/:id/claim', async (u, _b, a) => { await member(u); return { tx: (await send(await sign(u), 'DividendDistributor', 'claim', [BigInt(intId(a.id))])).hash }; });
  post('/capital/:id/respond', async (u, b, a) => {
    const accept = b.accept === true;
    await respond(u.id, await member(u), intId(a.id), { accept, shares: accept ? qty(b.shares) : 0n, price: accept ? cents(b.price, '价格') : 0n });
  });
  // ---------- 股东会 ----------
  post('/documents', async (u, b) => {
    await member(u);
    // 股东只在提议议案时上传附件，每天限 20 份，避免占满存储
    if ((await one("SELECT count(*)::int AS n FROM documents WHERE uploaded_by=$1 AND created_at > now() - interval '1 day'", [u.id]))!.n >= 20) fail('今天上传的附件太多，请明天再试', 'TOO_MANY', 429);
    return saveUpload(u.id, b);
  }, false);
  post('/meetings', async (u, b) => proposeByHolder(u.id, await member(u), { ...await meetingBody(b, u.id), startsAt: 0 }));
  const meeting = (name: string, fn: (u: User, p: Person, id: number, b: any) => Promise<unknown>, pin = true) => post(`/meetings/:id/${name}`, async (u, b, a) => fn(u, await member(u), intId(a.id), b), pin);
  meeting('support', (u, _p, id) => support(u.id, id));
  meeting('withdraw', (u, _p, id) => withdraw(u.id, id));
  meeting('view', (_u, p, id) => markViewed(p, id), false);
  meeting('proxy', (u, p, id, b) => appoint(u.id, p, id, b.memberNo ? str(b.memberNo, '受托人的股东编号', 20) : ''));
  meeting('vote', (u, p, id, b) => vote(u.id, p, id, b.principal ? str(b.principal, '委托人的股东编号', 20) : '', b.choices));
  meeting('sign-minutes', (u, _p, id) => signMinutes(u.id, id));

  post('/wallet-requests', async (u, b) => {
    await member(u);
    if (await one("SELECT 1 FROM wallet_requests WHERE user_id=$1 AND status IN ('requested','proposed')", [u.id])) fail('已有一份换钱包申请在处理中', 'EXISTS', 409);
    const old = (await signerOf(u.id)).address, reason = str(b.reason, '更换原因', 300);
    await q("INSERT INTO wallet_requests(user_id,old_wallet,new_wallet,reason,status) VALUES ($1,$2,$3,$4,'requested')", [u.id, old, await newWallet(u.id), reason]);
    await audit(u.id, '申请更换钱包');
  });
}
