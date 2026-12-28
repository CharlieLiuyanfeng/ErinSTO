import { randomInt } from 'node:crypto';
import { getAddress, type Hex } from 'viem';
import { checkPassword, checkPin, checkUsername, createUser, forgetFailures, type NewUser } from './auth.ts';
import { addr, dep, encode, read, signerOf } from './chain.ts';
import { audit, getMeta, one, q, tx, type Q, type Row } from './db.ts';
import { open, randomHex32, saltedHash, seal, sha } from './crypto.ts';
import { fail } from './errors.ts';
import { propose, safeInfo } from './gov.ts';
import { isLive } from './launch.ts';
import { syncEvents } from './indexer.ts';
import { market, register, toPerson, type Pii } from './views.ts';
import { checkRoster, CREDIT_CODE_BAD, grouped, idTail, MAX_HOLDERS, normId, validCreditCode, type RosterRow } from '../shared/roster.ts';

/**
 * 系统初始化：公司资料 → 股东名册 → 股东开通账户 → 初始发行 → 首个净值 → 启用。
 * 不增加新角色：董事录入资料、导入名册、发起发行；合规官发激活码、核对身份；发行须治理多签，启用须同样人数的董事签署，净值仍走原有三步。
 * 名册在初始发行的提案发出后不能再改；提案撤回后才可以重新导入。发行只能执行一次，由合约保证。
 */
export interface Company { legalName: string; creditCode: string; registeredCapital: string; custodyName: string; totalShares: string; issuePrice: string }
const CODE_DAYS = 14, CODE_TRIES = 5;
const yuan = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`;
const pct = (n: bigint, all: bigint) => (Number((n * 1_000_000n) / all) / 10_000).toFixed(2) + '%';

export const company = async (): Promise<Company | null> => { const v = await getMeta('company'); return v ? JSON.parse(v) : null; };
const minted = async () => (await read<bigint>('ShareToken', 'totalSupply')) > 0n;
export const requireGenesis = async () => { if (!(await minted())) fail('请先完成初始发行，再录入首个净值', 'GENESIS_NOT_DONE', 409); };

const openGenesis = "SELECT id FROM gov_proposals WHERE kind='genesis' AND status IN ('open','executing')";
/** 发行提案签署中或已发行后，资料和名册都不能改，否则签署人看到的内容会变 */
async function editable(t: Q): Promise<void> {
  if ((await t.query(openGenesis)).length) fail('初始发行正在签署，资料和名册已锁定。需要修改时，请发起人先撤回提案', 'LOCKED_BY_PROPOSAL', 409);
}
const beforeGenesis = async () => { if (await minted()) fail('初始发行已完成，公司资料和名册不能再改', 'GENESIS_DONE', 409); };

export async function saveCompany(userId: number, c: { legalName: string; creditCode: string; registeredCapital: bigint; custodyName: string; totalShares: bigint; issuePrice: bigint }): Promise<void> {
  const code = normId(c.creditCode);
  if (!validCreditCode(code)) fail(CREDIT_CODE_BAD);
  await beforeGenesis();
  const v: Company = { ...c, creditCode: code, registeredCapital: c.registeredCapital.toString(), totalShares: c.totalShares.toString(), issuePrice: c.issuePrice.toString() };
  await tx(async (t) => {
    await t.query('LOCK TABLE init_roster IN SHARE ROW EXCLUSIVE MODE');
    await editable(t);
    // company_name 是入金时核对公司付款户名的依据
    for (const [k, x] of [['company', JSON.stringify(v)], ['company_name', c.legalName]]) await t.query('INSERT INTO meta VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2', [k, x]);
    await t.query('INSERT INTO audit(user_id,action,detail) VALUES ($1,$2,$3)', [userId, '填写公司资料', JSON.stringify(v)]);
  });
}

const piiOf = (r: RosterRow): Pii => ({ name: r.name, idNumber: r.idNumber, contact: r.contact, ...(r.kind === 'corporate' ? { beneficialOwner: r.beneficialOwner } : {}) });
const samePii = (a: Pii, b: Pii) => a.name === b.name && normId(a.idNumber) === normId(b.idNumber) && a.contact === b.contact && (a.beneficialOwner ?? '') === (b.beneficialOwner ?? '');
/** 已登记上链的股东。上链后资料哈希已固定，不能再随名册改动 */
async function onChain(r: Row): Promise<boolean> {
  return r.status === 'approved' || Boolean(r.investor_id) && Number((await read('IdentityRegistry', 'getInvestor', [r.investor_id])).status) !== 0;
}

/** 整份替换名册。按证件号认人：已开通的账户和没用过的激活码保留，资料有变化的重新送合规官核对 */
export async function importRoster(userId: number, rows: RosterRow[]): Promise<{ count: number; kept: number }> {
  const c = (await company()) ?? fail('请先填写公司资料', 'NO_COMPANY', 409);
  const problems = checkRoster(rows, BigInt(c.totalShares));
  if (problems.length) fail(`名册没有导入。${problems.slice(0, 5).join('；')}${problems.length > 5 ? `；另有 ${problems.length - 5} 处问题` : ''}`, 'BAD_ROSTER');
  await beforeGenesis();
  await syncEvents();
  const registered = new Set<number>();
  for (const r of await q('SELECT id, status, investor_id FROM investors')) if (await onChain(r)) registered.add(r.id);
  return tx(async (t) => {
    await t.query('LOCK TABLE init_roster IN SHARE ROW EXCLUSIVE MODE');
    await editable(t);
    const old = (await t.query('SELECT * FROM init_roster')).map((r) => ({ r, pii: JSON.parse(open(r.pii_enc)) as Pii }));
    const people = (await t.query('SELECT * FROM investors')).map((r) => ({ r, pii: JSON.parse(open(r.pii_enc)) as Pii }));
    await t.query('DELETE FROM init_roster');
    let kept = 0;
    const members = new Set<number>();
    for (const [i, x] of rows.entries()) {
      const pii = piiOf(x), id = normId(x.idNumber), was = old.find((o) => normId(o.pii.idNumber) === id)?.r, inv = people.find((p) => normId(p.pii.idNumber) === id);
      if (inv) {
        kept++; members.add(inv.r.user_id);
        const same = samePii(inv.pii, pii) && inv.r.kind === x.kind;
        if (!same && registered.has(inv.r.id)) fail(`「${inv.pii.name}」已通过合规官核对并登记上链，除持股数量外的资料不能再改`, 'REGISTERED', 409);
        if (!same) { const salt = randomHex32(); await t.query('UPDATE investors SET kind=$2, pii_enc=$3, salt=$4, kyc_hash=$5 WHERE id=$1', [inv.r.id, x.kind, seal(JSON.stringify(pii)), salt, saltedHash(salt, JSON.stringify(pii))]); }
        if (inv.r.status === 'rejected') await t.query("UPDATE investors SET status='pending', reason=NULL, decided_at=NULL WHERE id=$1", [inv.r.id]);
      }
      await t.query('INSERT INTO init_roster(seq,kind,pii_enc,shares,user_id,code_hash,code_expires_at,code_tries) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [i + 1, x.kind, seal(JSON.stringify(pii)), BigInt(x.shares).toString(), inv?.r.user_id ?? null, inv ? null : was?.code_hash ?? null, inv ? null : was?.code_expires_at ?? null, inv ? 0 : was?.code_tries ?? 0]);
    }
    // 从名册移除、还没登记上链的人不能再被通过；已登记上链的保留为未持股的投资人
    for (const o of old) if (o.r.user_id && !members.has(o.r.user_id)) await t.query("UPDATE investors SET status='rejected', reason='不在最新的初始股东名册中' WHERE user_id=$1 AND status='pending'", [o.r.user_id]);
    await t.query('INSERT INTO audit(user_id,action,detail) VALUES ($1,$2,$3)', [userId, '导入初始股东名册', JSON.stringify({ count: rows.length, total: c.totalShares })]);
    return { count: rows.length, kept };
  });
}

// ---------- 激活码 ----------
const ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 个字符，去掉 0 O 1 I
const normCode = (s: string) => s.normalize('NFKC').toUpperCase().replace(/[^0-9A-Z]/g, '');
export const newCode = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ABC[randomInt(ABC.length)]).join('')).join('-');

/** 为还没开通的股东生成一次性激活码，原来的码随即失效。明文只在这次返回，数据库只存哈希 */
export async function issueCodes(userId: number, only?: number): Promise<{ name: string; contact: string; code: string; expiresAt: string }[]> {
  const c = await company(), all = await rosterRows();
  if (!c || checkRoster(all.map(toRow), BigInt(c.totalShares)).length) fail('名册还没有通过检查，不能发激活码', 'BAD_ROSTER', 409);
  return tx(async (t) => {
    await t.query('LOCK TABLE init_roster IN SHARE ROW EXCLUSIVE MODE');
    const rows = await t.query('SELECT id, pii_enc FROM init_roster WHERE user_id IS NULL AND ($1::int IS NULL OR id=$1) ORDER BY seq', [only ?? null]);
    if (!rows.length) fail(only ? '这名股东已开通账户，或名册刚刚更新。请刷新后重试' : '所有股东都已开通账户', 'DONE', 409);
    const out = [];
    for (const r of rows) {
      const code = newCode(), p = JSON.parse(open(r.pii_enc)) as Pii;
      const [x] = await t.query(`UPDATE init_roster SET code_hash=$2, code_tries=0, code_expires_at=now() + interval '${CODE_DAYS} days' WHERE id=$1 RETURNING code_expires_at`, [r.id, sha(normCode(code))]);
      out.push({ name: p.name, contact: p.contact, code, expiresAt: new Date(x.code_expires_at).toISOString() });
    }
    await t.query('INSERT INTO audit(user_id,action,detail) VALUES ($1,$2,$3)', [userId, '生成股东激活码', JSON.stringify({ count: out.length })]);
    return out;
  });
}

/** 股东用激活码开通账户。还要核对证件号后四位，只拿到激活码的人不能开通 */
export async function activate(b: { code: string; idTail: string; noProxy: boolean } & Pick<NewUser, 'username' | 'password' | 'pin'>): Promise<void> {
  const username = checkUsername(b.username), password = checkPassword(b.password), pin = checkPin(b.pin), hash = sha(normCode(b.code));
  if (!b.noProxy) fail('请确认不存在未披露的代持');
  // 先占一次次数再核对，避免并发请求多试
  const r = await one('UPDATE init_roster SET code_tries=code_tries+1 WHERE code_hash=$1 AND user_id IS NULL AND code_expires_at > now() AND code_tries < $2 RETURNING id, pii_enc', [hash, CODE_TRIES])
    ?? fail('激活码无效、已过期或输错次数过多。请联系合规官重新生成', 'BAD_CODE', 403);
  if (idTail((JSON.parse(open(r.pii_enc)) as Pii).idNumber) !== normId(b.idTail)) fail(`激活码或证件号码后四位不正确。累计错 ${CODE_TRIES} 次后激活码作废`, 'BAD_CODE', 403);
  await q('UPDATE init_roster SET code_tries=0 WHERE id=$1', [r.id]);
  const id = await createUser({ username, password, pin, role: 'shareholder', displayName: username }, async (t, uid) => {
    // 建账户期间名册可能刚被更新，资料以此刻名册里的为准
    const [x] = await t.query('UPDATE init_roster SET user_id=$2, code_hash=NULL, code_expires_at=NULL WHERE code_hash=$1 AND user_id IS NULL RETURNING kind, pii_enc', [hash, uid]);
    if (!x) fail('激活码已被使用或名册刚刚更新，请重试', 'BAD_CODE', 409);
    const salt = randomHex32();
    await t.query("INSERT INTO investors(user_id,kind,pii_enc,salt,kyc_hash,status) VALUES ($1,$2,$3,$4,$5,'pending')", [uid, x.kind, x.pii_enc, salt, saltedHash(salt, open(x.pii_enc))]);
  });
  await forgetFailures(username);
  await audit(id, '用激活码开通账户');
}

// ---------- 初始发行 ----------
interface Entry { id: number; seq: number; kind: RosterRow['kind']; pii: Pii; shares: bigint; userId: number | null; investor: Row | null; codeState: 'none' | 'sent' | 'expired' }
async function rosterRows(): Promise<Entry[]> {
  const [rows, inv] = await Promise.all([q('SELECT *, code_expires_at > now() AND code_tries < $1 AS usable FROM init_roster ORDER BY seq', [CODE_TRIES]), q('SELECT * FROM investors')]);
  const byUser = new Map(inv.map((r) => [r.user_id, r]));
  return rows.map((r) => ({ id: r.id, seq: r.seq, kind: r.kind, pii: JSON.parse(open(r.pii_enc)), shares: BigInt(r.shares), userId: r.user_id, investor: r.user_id ? byUser.get(r.user_id) ?? null : null, codeState: !r.code_hash ? 'none' : r.usable ? 'sent' : 'expired' }));
}
const toRow = (e: Entry): RosterRow => ({ kind: e.kind, name: e.pii.name, idNumber: e.pii.idNumber, contact: e.pii.contact, beneficialOwner: e.pii.beneficialOwner ?? '', shares: e.shares.toString() });

/** 由公司资料和名册生成发行内容。提交和每次签署时各算一遍，结果必须相同 */
async function genesis() {
  const c = (await company()) ?? fail('请先填写公司资料', 'NO_COMPANY', 409), rows = await rosterRows(), total = BigInt(c.totalShares);
  if (checkRoster(rows.map(toRow), total).length) fail('股东名册与公司资料不一致，请重新导入名册', 'BAD_ROSTER', 409);
  const waiting = rows.filter((r) => r.investor?.status !== 'approved');
  if (waiting.length) fail(`还有 ${waiting.length} 名股东没有开通账户或没有通过合规官核对`, 'WAITING', 409);
  const wallets = await Promise.all(rows.map(async (r) => getAddress((await one('SELECT address FROM wallets WHERE user_id=$1 AND active', [r.userId]))?.address ?? fail(`${r.investor!.member_no} 没有可用钱包`, 'NO_WALLET', 409))));
  return { c, rows, total, args: [wallets, rows.map((r) => r.shares), total] as unknown[] };
}
export async function proposeGenesis(userId: number, evidence: Hex): Promise<number> {
  await beforeGenesis();
  if ((await q(openGenesis)).length) fail('初始发行已在签署中', 'DUPLICATE_PROPOSAL', 409);
  const g = await genesis();
  return propose(userId, { kind: 'genesis', title: `初始发行 ${grouped(g.total)} 枚，${g.rows.length} 名股东，每枚发行价 ${yuan(BigInt(g.c.issuePrice))} 元。执行后不能撤销`, detail: {}, contract: 'ShareToken', fn: 'genesisMint', args: g.args, evidence });
}
export async function checkGenesis(proposalId: number): Promise<void> {
  const p = await one("SELECT data FROM gov_proposals WHERE id=$1 AND kind='genesis' AND status='open'", [proposalId]);
  if (p && encode('ShareToken', 'genesisMint', (await genesis()).args) !== p.data) fail('提交之后名册或钱包有变化，这份提案的内容已过时。请发起人撤回后重新提交', 'STALE_PROPOSAL', 409);
}
/** 发行提案的逐人明细 */
export async function genesisLines(): Promise<string[]> {
  const rows = await rosterRows(), total = rows.reduce((a, r) => a + r.shares, 0n);
  return rows.map((r) => `${r.investor?.member_no ?? '待编号'} ${r.pii.name}：${grouped(r.shares)} 枚，${pct(r.shares, total)}`);
}

// ---------- 进度与启用 ----------
export interface Check { label: string; ok: boolean; detail: string }
/** 启用前的核对。全部以链上数据为准，逐人比对持股 */
async function checks(rows: Entry[], c: Company | null, m: Awaited<ReturnType<typeof market>>): Promise<Check[]> {
  const total = BigInt(c?.totalShares ?? 0), reg = m.supply > 0n ? await register() : null;
  const want = new Map(rows.map((r) => [r.investor?.investor_id as string, r.shares])), diff = reg ? reg.rows.filter((x) => want.get(x.investorId) !== x.balance).length + rows.filter((r) => !reg.rows.some((x) => x.investorId === r.investor?.investor_id)).length : 0;
  const [info, dirs] = await Promise.all([safeInfo(), q("SELECT w.address FROM users u JOIN wallets w ON w.user_id=u.id AND w.active WHERE u.role='director' AND NOT u.disabled")]);
  const owners = new Set(info.owners.map((o) => o.toLowerCase())), able = dirs.filter((d) => owners.has(d.address.toLowerCase())).length;
  const nav = m.navState === 1 && m.price ? m.price.navPerToken as bigint : null;
  return [
    { label: '公司资料已填写', ok: Boolean(c), detail: c?.legalName ?? '还没有填写' },
    { label: '链上总股数与公司资料一致', ok: Boolean(c) && m.supply === total && total > 0n, detail: `链上 ${grouped(m.supply)} 枚，资料 ${grouped(total)} 枚` },
    { label: '每名股东的链上持股与名册一致', ok: Boolean(reg) && !diff, detail: !reg ? '还没有发行' : diff ? `${diff} 处不一致` : `${rows.length} 名股东逐一相符` },
    { label: `股东不超过 ${MAX_HOLDERS} 人`, ok: m.holderCount > 0 && m.holderCount <= m.maxHolders && m.maxHolders <= MAX_HOLDERS, detail: `当前 ${m.holderCount} 人，上限 ${m.maxHolders} 人` },
    { label: '首个净值已生效', ok: nav !== null, detail: nav === null ? '还没有生效' : `每枚 ${(Number(nav) / 1e6).toFixed(6)} 元` },
    { label: '董事账户与治理多签一致', ok: able >= info.threshold && able === info.owners.length, detail: `${info.owners.length} 名签名人中 ${able} 人有可用账户，${info.threshold} 人签署生效` },
    { label: '交易和资金结算未暂停', ok: !m.paused && !m.tokenPaused && !m.halted, detail: m.paused || m.tokenPaused || m.halted ? '有功能处于暂停状态' : '正常' },
  ];
}

export async function setupState(role: string, userId: number) {
  const [c, rows, m, live, name, symbol, props, info] = await Promise.all([company(), rosterRows(), market(), getMeta('live'), read<string>('ShareToken', 'name'), read<string>('ShareToken', 'symbol'),
    q("SELECT id, status, error, evidence_hash, created_by FROM gov_proposals WHERE kind='genesis' AND status<>'cancelled' ORDER BY id DESC LIMIT 1"), safeInfo()]);
  const signers = await launchSigners(launchMessage(c, m), info.owners), on = live ? JSON.parse(live) as { at?: string; by?: string[] } : null;
  const list = await checks(rows, c, m), full = role === 'compliance';
  const problems = c && rows.length ? checkRoster(rows.map(toRow), BigInt(c.totalShares)) : [];
  const approved = rows.filter((r) => r.investor?.status === 'approved').length, done = m.supply > 0n;
  const reports = (await q("SELECT status FROM nav_reports WHERE status NOT IN ('dropped','rejected') ORDER BY id DESC LIMIT 1"))[0]?.status as string | undefined;
  return {
    live: Boolean(live), liveAt: live ? on?.at ?? null : null, launch: { signed: on?.by ?? signers.map((x) => x.display_name as string), mine: signers.some((x) => x.user_id === userId), threshold: info.threshold }, company: c, token: { name, symbol, currency: m.currency }, market: m, checks: list, problems,
    steps: { company: Boolean(c), roster: rows.length > 0 && Boolean(c) && !problems.length, accounts: rows.length > 0 && approved === rows.length, genesis: done, nav: m.navState === 1 && Boolean(m.price), live: Boolean(live) },
    counts: { total: rows.length, activated: rows.filter((r) => r.userId).length, approved }, locked: done || props[0]?.status === 'open' || props[0]?.status === 'executing',
    proposal: props[0] ? { id: props[0].id, status: props[0].status, error: props[0].error, evidenceHash: props[0].evidence_hash } : null, navReport: reports ?? null,
    roster: rows.map((r) => ({ id: r.id, seq: r.seq, kind: r.kind, name: r.pii.name, shares: r.shares, investorRef: r.investor?.id ?? null, memberNo: r.investor?.member_no ?? '', status: r.investor?.status ?? r.codeState, reason: r.investor?.reason ?? null,
      // 完整证件号和联系方式只给负责核对身份的合规官
      idNumber: full ? r.pii.idNumber : '****' + idTail(r.pii.idNumber), ...(full ? { contact: r.pii.contact, beneficialOwner: r.pii.beneficialOwner ?? '' } : {}) })),
  };
}

/** 董事签署启用时确认的内容。任何一项变化后，之前的签名不再计数 */
const launchMessage = (c: Company | null, m: Awaited<ReturnType<typeof market>>) =>
  `启用系统\n公司 ${c?.legalName ?? ''} ${c?.creditCode ?? ''}\n链 ${dep.chainId}\n合约 ${addr('ShareToken')}\n总股数 ${m.supply}\n股东 ${m.holderCount}\n净值版本 ${m.version}`;
/** 有效签名：签名人仍是治理多签成员，账户仍在使用 */
async function launchSigners(message: string, owners: readonly Hex[]) {
  const own = new Set(owners.map((o) => o.toLowerCase()));
  return (await q("SELECT s.signer, s.user_id, u.display_name FROM launch_signatures s JOIN users u ON u.id=s.user_id WHERE s.message=$1 AND u.role='director' AND NOT u.disabled ORDER BY s.created_at", [message])).filter((r) => own.has(r.signer.toLowerCase()));
}

/** 董事签署启用，人数与治理多签的门槛相同，签满即启用。合约里没有“启用”这个动作，签名由后端核对并保存 */
export async function signLaunch(userId: number): Promise<{ live: boolean; signed: number; threshold: number }> {
  await syncEvents();
  const [c, m, info, acct] = await Promise.all([company(), market(), safeInfo(), signerOf(userId)]);
  const bad = (await checks(await rosterRows(), c, m)).filter((x) => !x.ok);
  if (bad.length) fail(`还不能启用：${bad.map((x) => `${x.label}（${x.detail}）`).join('；')}`, 'NOT_READY', 409);
  if (!info.owners.some((o) => o.toLowerCase() === acct.address.toLowerCase())) fail('你不是治理多签的签名人', 'NOT_OWNER', 403);
  const message = launchMessage(c, m);
  if (await one('INSERT INTO launch_signatures(signer,message,user_id,signature) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING signer', [acct.address, message, userId, await acct.signMessage({ message })])) await audit(userId, '签署启用系统');
  const by = await launchSigners(message, info.owners), done = by.length >= info.threshold;
  // 两人同时签满时只记一次
  if (done && await one('INSERT INTO meta VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING k', ['live', JSON.stringify({ at: new Date().toISOString(), by: by.map((x) => x.display_name) })])) await audit(userId, '系统启用');
  return { live: done, signed: by.length, threshold: info.threshold };
}

/** 股东在启用前看到的内容：只有本人的登记情况 */
export async function mySetup(userId: number) {
  const [c, r, inv] = await Promise.all([company(), one('SELECT shares FROM init_roster WHERE user_id=$1', [userId]), one('SELECT * FROM investors WHERE user_id=$1', [userId])]);
  const p = inv ? toPerson(inv) : null;
  return { live: await isLive(), company: c?.legalName ?? '', issued: await minted(), shares: r?.shares ?? null, total: c?.totalShares ?? null,
    person: p && { memberNo: p.memberNo, kind: p.kind, ...p.pii, status: p.status }, reason: inv?.reason ?? null };
}
