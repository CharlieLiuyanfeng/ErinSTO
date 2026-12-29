import { encodeAbiParameters, getAddress, isAddressEqual, keccak256, zeroAddress, type Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { addr, dep, has, nowOnChain, read, send, signerOf } from './chain.ts';
import { checkUsername, createUser, resetLogin, str } from './auth.ts';
import { config } from './config.ts';
import { fileHash, sealBytes, token } from './crypto.ts';
import { audit, one, q, tx, type Row } from './db.ts';
import { readEnrollment } from './enroll.ts';
import { fail } from './errors.ts';
import { propose, safeInfo } from './gov.ts';
import { newCode } from './init.ts';
import { syncEvents } from './indexer.ts';
import { market, people, ZERO32, type Person } from './views.ts';
import { group, page, stamp, table, yuan } from './meeting-docs.ts';
import { span } from '../shared/duration.ts';

/**
 * 股东会:召集、通知、投票、计票、会议记录和决议。
 * 票数、门槛和决议状态都以 ShareholderMeeting 合约为准。这里保存议案文字、附件和查看记录，并生成通知、会议记录和决议文件。
 * 通知文件的哈希随召集交易上链，议案文字之后不能改。
 */
export const PHASE = ['none', 'draft', 'lapsed', 'notice', 'voting', 'ended', 'finalized', 'cancelled'] as const;
export type Phase = typeof PHASE[number];
export const STATE = ['unknown', 'pending', 'rejected', 'passed', 'executed', 'expired', 'voided'] as const;
export const MATTERS = ['general', 'articles', 'issue', 'buyback', 'reduce', 'split', 'directors', 'system'] as const;
export type Matter = typeof MATTERS[number];
export const MATTER_NAME: Record<Matter, string> = { general: '其他事项', articles: '修改章程', issue: '增资', buyback: '回购', reduce: '减资', split: '拆股', directors: '选举或更换董事', system: '系统升级与治理规则' };
/** 股东自己提议时可选的事项。股本变动的对象和价格由董事会拟定 */
const BY_HOLDER: Matter[] = ['general', 'articles', 'directors'], BY_BOARD: Matter[] = [...BY_HOLDER, 'issue', 'buyback', 'reduce'];
const CHOICE = ['', '同意', '反对', '弃权'];
const MAX_MOTIONS = 10, DAY = 86400;

export const needMeeting = () => { if (!has('ShareholderMeeting')) fail('当前部署的是旧版合约，没有股东会功能，须重新部署合约后才能使用', 'OLD_CONTRACT', 409); };
const M = <T = any>(fn: string, args: unknown[] = []) => read<T>('ShareholderMeeting', fn, args);
const who = async (userId: number) => ({ userId, account: await signerOf(userId) });
const label = (p?: Person) => p?.memberNo ?? '（未匹配档案）';

export interface Rules { minNotice: number; minVoting: number }
export const rules = async (): Promise<Rules> => { const [a, b] = await Promise.all([M<bigint>('minNotice'), M<bigint>('minVoting')]); return { minNotice: Number(a), minVoting: Number(b) }; };

/** 现任董事:多签名单加上本系统里的姓名 */
export async function directors(): Promise<{ address: Hex; name: string }[]> {
  const [{ owners }, us] = await Promise.all([safeInfo(), q("SELECT w.address, u.display_name FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.role='director'")]);
  const nm = new Map(us.map((u) => [u.address.toLowerCase(), u.display_name as string]));
  return owners.map((o) => ({ address: o, name: nm.get(o.toLowerCase()) ?? o }));
}

// ---------- 拟定议案 ----------
export interface MotionBody { matter?: string; special?: boolean; title?: string; body?: string; evidenceHash?: string; price?: bigint; shares?: bigint; offers?: { investor: number; shares: bigint }[]; removed?: string; candidate?: { username?: string; name?: string; wallet?: string } }
interface Motion { matter: Matter; special: boolean; title: string; body: string; evidence: Hex | null; params: Hex; terms: string[]; contentHash: Hex }

/** 登记董事候选人。账户先停用，当选并在链上生效后自动启用；落选则一直停用 */
async function candidate(c: NonNullable<MotionBody['candidate']>): Promise<{ address: Hex; name: string }> {
  const username = checkUsername(str(c.username, '候选人的用户名', 40)), name = str(c.name, '候选人姓名', 60), code = c.wallet?.trim();
  const old = await one('SELECT u.*, w.address FROM users u LEFT JOIN wallets w ON w.user_id=u.id AND w.active WHERE u.username=$1', [username]);
  if (old && !(old.role === 'director' && old.disabled && old.display_name === name)) fail(`用户名 ${username} 已被使用`, 'USERNAME_TAKEN', 409);
  if (await one("SELECT 1 FROM users WHERE role<>'shareholder' AND NOT disabled AND display_name=$1", [name])) fail(`${name} 已担任其他岗位。同一个人不能担任两个岗位`, 'EXISTS', 409);
  if (!code && config.production) fail('请填写候选人的硬件钱包登记码。登记码由候选人本人在「登记硬件钱包」页面生成');
  const w = code ? await readEnrollment(code, dep.chainId) : null;
  if (old) {
    if (w && !isAddressEqual(w.address, old.address)) fail('这名候选人登记过另一个钱包。请换一个用户名重新登记', 'EXISTS', 409);
    return { address: getAddress(old.address), name };
  }
  if (w && await one('SELECT 1 FROM wallets WHERE lower(address)=lower($1)', [w.address])) fail('这个钱包已经登记在别的账户下', 'EXISTS', 409);
  await createUser({ username, role: 'director', displayName: name, password: token(), pin: token(), tempDays: 1, ...(w ? { wallet: w } : { privateKey: generatePrivateKey() }) },
    async (t, id) => { await t.query('UPDATE users SET disabled=true WHERE id=$1', [id]); });
  return { address: getAddress((await one('SELECT w.address FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.username=$1', [username]))!.address), name };
}

async function build(x: MotionBody, allowed: Matter[]): Promise<Motion> {
  const matter = allowed.find((m) => m === x.matter) ?? fail('请选择议案类型');
  const title = str(x.title, '议案标题', 100), body = str(x.body, '议案说明', 5000), evidence = (x.evidenceHash as Hex) || null;
  let special = matter !== 'directors', params: Hex = '0x', terms: string[] = [];
  const ps = new Map((await people()).filter((p) => p.status === 'approved').map((p) => [p.id, p])), m = await market();
  const person = (id: number) => ps.get(id) ?? fail('只能选择已准入的股东或投资人');
  const price = () => x.price ?? fail('请填写价格'), shares = () => x.shares ?? fail('请填写股数');
  switch (matter) {
    case 'general': special = x.special === true; break;
    case 'articles': if (!evidence) fail('修改章程须上传新章程全文'); terms = ['通过后，附件即为公司现行章程']; break;
    case 'issue': {
      const offers = x.offers ?? [];
      if (!offers.length || offers.length > 50) fail('请填写认购人，最多 50 人');
      if (new Set(offers.map((o) => o.investor)).size !== offers.length) fail('同一名认购人只能填写一次');
      const to = offers.map((o) => ({ p: person(o.investor), shares: o.shares })), total = to.reduce((s, o) => s + o.shares, 0n);
      params = encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32[]' }, { type: 'uint256[]' }], [price(), to.map((o) => o.p.investorId), to.map((o) => o.shares)]);
      terms = [`最多增发 ${group(total)} 枚，每枚 ${yuan(price())} 元，共 ${yuan(total * price())} 元`, ...to.map((o) => `${o.p.memberNo} 最多认购 ${group(o.shares)} 枚`)]; break;
    }
    case 'buyback': {
      const p = person(x.offers?.[0]?.investor ?? 0), n = shares(), held = await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]);
      if (n > held) fail(`${p.memberNo} 只持有 ${group(held)} 枚`, 'InsufficientAvailable', 409);
      if (n >= m.supply) fail('不能把总股本减到 0', 'InvalidSupply', 409);
      // 净值过期时合约允许按决议价回购，其余状态须在区间内
      if (m.navState === 1 && m.price && (price() < m.price.minPrice || price() > m.price.maxPrice)) fail(`价格 ${yuan(price())} 超出允许区间 ${yuan(m.price.minPrice)} 至 ${yuan(m.price.maxPrice)}`, 'PriceOutOfBand', 409);
      params = encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }], [p.investorId, n, price()]);
      terms = [`向 ${p.memberNo} 回购 ${group(n)} 枚并注销，每枚 ${yuan(price())} 元，共 ${yuan(n * price())} 元`]; break;
    }
    case 'reduce': {
      const n = shares();
      if (n >= m.supply) fail('不能把总股本减到 0', 'InvalidSupply', 409);
      params = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [n, price()]);
      terms = [`全体股东按持股比例注销共 ${group(n)} 枚，每枚退 ${yuan(price())} 元，共 ${yuan(n * price())} 元`]; break;
    }
    case 'directors': {
      const now = await directors(), out = x.removed ? now.find((d) => d.address.toLowerCase() === x.removed!.toLowerCase()) ?? fail('要更换的人不是现任董事') : null;
      const add = x.candidate?.username || x.candidate?.name ? await candidate(x.candidate) : null;
      if (!out && !add) fail('请选择离任的董事，或填写新当选的董事');
      if (!add && now.length <= 3) fail('董事不能少于 3 人', 'InvalidDirectorChange', 409);
      params = encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [out?.address ?? zeroAddress, add?.address ?? zeroAddress]);
      terms = [out && `${out.name} 不再担任董事`, add && `选举 ${add.name} 为董事，签名钱包 ${add.address}`].filter(Boolean) as string[];
      if (!out || !add) { const n = now.length + (add ? 1 : -1); terms.push(`董事人数变为 ${n} 人，提案须 ${Math.floor(n / 2) + 1} 人签署`); } break;
    }
  }
  return { matter, special, title, body, evidence, params, terms, contentHash: ZERO32 };
}
/** 章程议案的内容哈希就是新章程文件的哈希，通过后写入合约 */
const contentHash = (m: Motion): Hex => m.matter === 'articles' ? m.evidence! : keccak256(Buffer.from(JSON.stringify([m.matter, m.title, m.body, m.evidence, m.terms])));

export interface MeetingBody { title: string; startsAt: number; duration: number; motions: MotionBody[] }
async function saveDoc(name: string, html: string): Promise<Hex> {
  const buf = Buffer.from(html), h = fileHash(buf);
  await q("INSERT INTO documents(hash,name,mime,content,sealed) VALUES ($1,$2,'text/html',$3,true) ON CONFLICT DO NOTHING", [h, name, sealBytes(buf)]);
  return h;
}
const rule = (special: boolean) => special ? '全体表决权的三分之二以上' : '全体表决权的过半数';

/** 保存会议并生成通知文件。返回召集用的合约参数 */
async function draft(userId: number, b: MeetingBody, convener: string, allowed: Matter[]) {
  const r = await rules(), now = await nowOnChain();
  if (!Array.isArray(b.motions) || !b.motions.length || b.motions.length > MAX_MOTIONS) fail(`议案须为 1 至 ${MAX_MOTIONS} 项`);
  if (!Number.isInteger(b.duration) || b.duration < r.minVoting || b.duration > 30 * DAY) fail(`投票时间须在 ${span(r.minVoting)}至 30 天之间`);
  if (!Number.isInteger(b.startsAt) || b.startsAt < 0 || b.startsAt > now + 180 * DAY) fail('开始投票时间最晚不能超过 180 天后');
  const motions: Motion[] = [];
  for (const x of b.motions) { const m = await build(x, allowed); m.contentHash = contentHash(m); motions.push(m); }
  const ref = token().slice(0, 12); // 内容相同的两次会议也有不同的通知文件
  const noticeHash = await saveDoc(`股东会通知-${b.title}.html`, page(`股东会通知：${b.title}`, [
    ['召集人', convener], ['开始投票', b.startsAt ? `${stamp(b.startsAt)}；如召集时距此不足 ${span(r.minNotice)}，则为召集之后 ${span(r.minNotice)}` : `召集之后 ${span(r.minNotice)}`], ['投票时间', span(b.duration)],
    ['表决权', '按投票开始时的持股计算，一枚一票，之后的买卖不影响'], ['投票方式', '登录股东门户「股东会」页面，用交易密码确认；也可以委托另一名已准入的股东或投资人'], ['通知编号', ref]],
    motions.map((m, i) => ({ title: `议案${i + 1}：${m.title}（${MATTER_NAME[m.matter]}）`, lines: [m.body, ...m.terms, `通过条件：同意票达到${rule(m.special)}`, ...(m.evidence ? [`附件哈希：${m.evidence}`] : [])] }))));
  const id = await tx(async (t) => {
    const [row] = await t.query("INSERT INTO meetings(title,notice_hash,created_by,status) VALUES ($1,$2,$3,'draft') RETURNING id", [b.title, noticeHash, userId]);
    for (const [i, m] of motions.entries()) await t.query('INSERT INTO meeting_motions(meeting_id,idx,matter,title,body,evidence_hash,terms) VALUES ($1,$2,$3,$4,$5,$6,$7)', [row.id, i, m.matter, m.title, m.body, m.evidence, JSON.stringify(m.terms)]);
    return row.id as number;
  });
  return { id, noticeHash, motions, input: { noticeHash, startsAt: BigInt(b.startsAt), duration: BigInt(b.duration), motions: motions.map((m) => ({ matter: MATTERS.indexOf(m.matter), special: m.special, contentHash: m.contentHash, params: m.params })) } };
}
const drop = async (id: number) => { await q('DELETE FROM meeting_motions WHERE meeting_id=$1', [id]); await q('DELETE FROM meetings WHERE id=$1', [id]); };

/** 董事会召集:董事拟定后走治理多签 */
export async function convene(userId: number, b: MeetingBody): Promise<{ id: number; proposalId: number }> {
  needMeeting();
  const d = await draft(userId, b, '董事会', BY_BOARD);
  try {
    const pid = await propose(userId, { kind: 'meeting', title: `召开股东会「${b.title}」，共 ${d.motions.length} 项议案`, detail: { meetingId: d.id, lines: d.motions.flatMap((m, i) => [`议案${i + 1}：${m.title}（${MATTER_NAME[m.matter]}，须${rule(m.special)}同意）`, ...m.terms]) },
      contract: 'ShareholderMeeting', fn: 'convene', args: [d.input], evidence: d.noticeHash });
    await q("UPDATE meetings SET proposal_id=$2, status='signing' WHERE id=$1", [d.id, pid]);
    await audit(userId, '拟定股东会', { id: d.id, title: b.title });
    return { id: d.id, proposalId: pid };
  } catch (e) { await drop(d.id); throw e; }
}
/** 召集提案撤回后,这次会议作废 */
export const releaseMeeting = (proposalId: number) => q("UPDATE meetings SET status='cancelled' WHERE proposal_id=$1 AND status='signing'", [proposalId]);
/** 取消董事会召集、尚未开始投票的会议 */
export async function proposeCancel(userId: number, chainId: number) {
  const t = (await one('SELECT title FROM meetings WHERE chain_id=$1', [chainId]))?.title ?? `第 ${chainId} 次`;
  return propose(userId, { kind: 'meetingCancel', title: `取消股东会「${t}」`, detail: { chainId }, contract: 'ShareholderMeeting', fn: 'cancelMeeting', args: [BigInt(chainId)] });
}

/** 股东提议召开。本人持股计入联署，满十分之一即成立 */
export async function proposeByHolder(userId: number, p: Person, b: MeetingBody) {
  needMeeting();
  if (await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]) === 0n) fail('持有股权的股东才能提议召开股东会', 'NoVotingPower', 403);
  const d = await draft(userId, b, `股东 ${p.memberNo} 提议，持有十分之一以上表决权的股东联署`, BY_HOLDER);
  try { return { tx: (await send(await who(userId), 'ShareholderMeeting', 'propose', [d.input])).hash }; }
  catch (e: any) { if (e.code !== 'TX_PENDING') await drop(d.id); throw e; }
}
export const support = async (userId: number, chainId: number) => ({ tx: (await send(await who(userId), 'ShareholderMeeting', 'support', [BigInt(chainId)])).hash });
export const withdraw = async (userId: number, chainId: number) => ({ tx: (await send(await who(userId), 'ShareholderMeeting', 'withdrawProposal', [BigInt(chainId)])).hash });

// ---------- 投票 ----------
export async function appoint(userId: number, p: Person, chainId: number, memberNo: string) {
  let agent: Hex = ZERO32;
  if (memberNo) {
    const a = (await people()).find((x) => x.memberNo === memberNo.trim().toUpperCase() && x.status === 'approved') ?? fail(`找不到股东编号 ${memberNo}`);
    if (a.id === p.id) fail('不能委托给自己');
    agent = a.investorId;
  }
  return { tx: (await send(await who(userId), 'ShareholderMeeting', 'appointProxy', [BigInt(chainId), agent])).hash };
}
/** principalNo 为空表示本人投票，否则是委托了本人的股东编号 */
export async function vote(userId: number, p: Person, chainId: number, principalNo: string, choices: unknown) {
  const principal = principalNo ? (await people()).find((x) => x.memberNo === principalNo && x.status === 'approved') ?? fail(`找不到股东编号 ${principalNo}`) : p;
  if (!Array.isArray(choices) || !choices.length || choices.some((c) => ![1, 2, 3].includes(Number(c)))) fail('请对每项议案选择同意、反对或弃权');
  const r = await send(await who(userId), 'ShareholderMeeting', 'castVotes', [BigInt(chainId), principal.investorId, (choices as unknown[]).map(Number)]);
  await audit(userId, '股东会投票', { meetingId: chainId, principal: principal.memberNo });
  return { tx: r.hash };
}
export async function signMinutes(userId: number, chainId: number) {
  const m = (await one('SELECT minutes_hash FROM meetings WHERE chain_id=$1', [chainId]))?.minutes_hash ?? fail('会议记录还没有生成，请稍后再试', 'NOT_READY', 409);
  return { tx: (await send(await who(userId), 'ShareholderMeeting', 'signMinutes', [BigInt(chainId), m])).hash };
}
export async function markViewed(p: Person, chainId: number): Promise<void> {
  const m = await one('SELECT id FROM meetings WHERE chain_id=$1', [chainId]);
  if (m) await q('INSERT INTO meeting_views(meeting_id,investor_ref) VALUES ($1,$2) ON CONFLICT DO NOTHING', [m.id, p.id]);
}

// ---------- 读取 ----------
interface ChainMotion { matter: Matter; special: boolean; passed: boolean; decidedAt: number; params: Hex; resolutionId: Hex; state: typeof STATE[number]; votes: { for: bigint; against: bigint; abstain: bigint } }
interface ChainMeeting { id: number; phase: Phase; byBoard: boolean; proposer: Hex; noticeHash: Hex; createdAt: number; startsAt: number; endsAt: number; duration: number; supported: bigint; votedWeight: bigint; /** 开始投票后才有 */ total: bigint | null; needed: bigint; motions: ChainMotion[] }
const settled = new Map<string, ChainMeeting>(); // 计票完成且没有待执行决议的会议不再变化
async function chainMeeting(id: number): Promise<ChainMeeting> {
  const k = addr('ShareholderMeeting') + ':' + id, hit = settled.get(k); if (hit) return hit;
  const [m, ph] = await Promise.all([M('getMeeting', [BigInt(id)]), M<number>('phaseOf', [BigInt(id)])]), phase = PHASE[Number(ph)];
  const startsAt = Number(m.startsAt), started = ['voting', 'ended', 'finalized'].includes(phase);
  const [total, base, motions] = await Promise.all([started ? read<bigint>('ShareToken', 'totalSupplyAt', [startsAt - 1]) : null, phase === 'draft' ? read<bigint>('ShareToken', 'totalSupplyAt', [Number(m.createdAt) - 1]) : 0n,
    Promise.all(Array.from({ length: Number(m.motionCount) }, async (_, i): Promise<ChainMotion> => {
      const [x, resolutionId] = await Promise.all([M('getMotion', [BigInt(id), BigInt(i)]), M<Hex>('resolutionIdOf', [BigInt(id), BigInt(i)])]);
      return { matter: MATTERS[Number(x.matter)], special: x.special, passed: x.passed, decidedAt: Number(x.decidedAt), params: x.params, resolutionId, state: STATE[Number(await M<number>('resolutionState', [resolutionId]))], votes: { for: x.forVotes, against: x.againstVotes, abstain: x.abstainVotes } };
    }))]);
  const v: ChainMeeting = { id, phase, byBoard: m.byBoard, proposer: m.proposer, noticeHash: m.noticeHash, createdAt: Number(m.createdAt), startsAt, endsAt: Number(m.endsAt), duration: Number(m.duration), supported: m.supported, votedWeight: m.votedWeight, total, needed: (base + 9n) / 10n, motions };
  if (['finalized', 'cancelled', 'lapsed'].includes(phase) && !motions.some((x) => x.state === 'passed' && !['general', 'articles'].includes(x.matter))) settled.set(k, v);
  return v;
}
export async function chainMeetings(): Promise<ChainMeeting[]> {
  if (!has('ShareholderMeeting')) return [];
  return Promise.all(Array.from({ length: Number(await M<bigint>('meetingCount')) }, (_, i) => chainMeeting(i + 1)));
}
const motionRows = async (): Promise<Map<number, Row[]>> => { const m = new Map<number, Row[]>(); for (const r of await q('SELECT m.*, d.name AS file FROM meeting_motions m LEFT JOIN documents d ON d.hash=m.evidence_hash ORDER BY meeting_id, idx')) m.set(r.meeting_id, [...(m.get(r.meeting_id) ?? []), r]); return m; };

const text = (x: Row | undefined, i: number) => ({ title: x?.title ?? `议案${i + 1}`, body: x?.body ?? '', evidenceHash: (x?.evidence_hash ?? null) as Hex | null, file: x?.file ?? null, terms: (x?.terms ?? []) as string[], decisionHash: (x?.decision_hash ?? null) as Hex | null });
/** 投票期间不公布各项票数，只公布参与比例，避免影响还没投的人 */
async function views() {
  const [cs, rows, ms, ps] = await Promise.all([chainMeetings(), q('SELECT * FROM meetings ORDER BY id DESC'), motionRows(), people()]);
  const byHash = new Map(rows.map((r) => [r.notice_hash, r])), nm = new Map(ps.map((p) => [p.investorId, p]));
  const list = cs.map((c) => {
    const r = byHash.get(c.noticeHash), t = r ? ms.get(r.id) ?? [] : [], open = c.phase === 'finalized';
    return { id: c.id, ref: (r?.id ?? null) as number | null, title: (r?.title ?? `第 ${c.id} 次股东会`) as string, byBoard: c.byBoard, proposer: c.proposer, proposerNo: c.byBoard ? null : label(nm.get(c.proposer)), phase: c.phase, createdAt: c.createdAt, startsAt: c.startsAt, endsAt: c.endsAt, duration: c.duration, lapsesAt: c.phase === 'draft' ? c.createdAt + 30 * DAY : null,
      noticeHash: r ? c.noticeHash : null, minutesHash: (r?.minutes_hash ?? null) as Hex | null, supported: c.supported, needed: c.needed, votedWeight: c.votedWeight, total: c.total,
      motions: c.motions.map((x, i) => ({ index: i, ...text(t[i], i), matter: x.matter, special: x.special, resolutionId: x.resolutionId, state: x.state, votes: open ? x.votes : null })) };
  }).reverse();
  return { list, rows, ms, ps, nm };
}
export type MeetingView = Awaited<ReturnType<typeof views>>['list'][number];

interface Holder { p?: Person; investorId: Hex; weight: bigint; choices: number[]; agent: Person | undefined; voted: boolean; signed: boolean }
/** 每名股东的表决权和投票情况。开始投票之前按当前持股列出 */
async function rollOf(m: { id: number; phase: Phase; startsAt: number }, nm: Map<Hex, Person>): Promise<Holder[]> {
  const at = ['voting', 'ended', 'finalized'].includes(m.phase) ? m.startsAt - 1 : null, id = BigInt(m.id);
  const ids = at ? await read<Hex[]>('ShareToken', 'holdersAt', [at]) : await read<Hex[]>('ShareToken', 'holders');
  const rows = await Promise.all(ids.map(async (i) => {
    const [weight, choices, agent, signed] = await Promise.all([at ? read<bigint>('ShareToken', 'balanceOfInvestorAt', [i, at]) : read<bigint>('ShareToken', 'balanceOfInvestor', [i]), M<number[]>('votesOf', [id, i]), M<Hex>('proxyOf', [id, i]), M<Hex>('minutesSignedBy', [id, i])]);
    return { p: nm.get(i), investorId: i, weight, choices: choices.map(Number), agent: agent === ZERO32 ? undefined : nm.get(agent), voted: choices.length > 0, signed: signed !== ZERO32 };
  }));
  return rows.sort((a, b) => a.weight === b.weight ? label(a.p).localeCompare(label(b.p)) : a.weight < b.weight ? 1 : -1);
}

export async function adminMeetings() {
  if (!has('ShareholderMeeting')) return { deployed: false };
  await ensureFiles();
  const [{ list, rows, ms, ps }, r, ds, m, articles] = await Promise.all([views(), rules(), directors(), market(), M<Hex>('articlesHash')]);
  const waiting = rows.filter((x) => x.status === 'signing').map((x) => ({ ref: x.id as number, title: x.title as string, noticeHash: x.notice_hash as Hex, proposalId: x.proposal_id as number, motions: (ms.get(x.id) ?? []).map((t, i) => ({ index: i, matter: t.matter as Matter, ...text(t, i) })) }));
  const investors = await Promise.all(ps.filter((p) => p.status === 'approved').map(async (p) => ({ id: p.id, name: `${p.memberNo} ${p.pii.name}`, balance: await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]) })));
  const fresh = await newDirectors();
  return { deployed: true, custody: config.production, rules: r, market: m, articlesHash: articles === ZERO32 ? null : articles, directors: ds, newDirectors: fresh.map((u) => ({ id: u.id, name: u.display_name, username: u.username })), holders: investors, waiting, list };
}
/** 一次会议的名册:谁看过通知、谁投了票。各人的选择在计票后才显示 */
export async function meetingRoll(chainId: number) {
  needMeeting();
  const { list, nm } = await views(), m = list.find((x) => x.id === chainId) ?? fail('会议不存在', 'NOT_FOUND', 404);
  const [roll, seen] = await Promise.all([rollOf(m, nm), q('SELECT investor_ref, viewed_at FROM meeting_views WHERE meeting_id=$1', [m.ref])]), at = new Map(seen.map((s) => [s.investor_ref, s.viewed_at]));
  return roll.map((h) => ({ name: `${label(h.p)} ${h.p?.pii.name ?? ''}`, weight: h.weight, viewedAt: h.p ? at.get(h.p.id) ?? null : null, agent: h.agent ? `${h.agent.memberNo} ${h.agent.pii.name}` : null, voted: h.voted, choices: m.phase === 'finalized' ? h.choices : null, signed: h.signed }));
}

export async function portalMeetings(p: Person) {
  if (!has('ShareholderMeeting')) return { deployed: false };
  await ensureFiles();
  const [{ list, nm, ps }, r, balance, ds, m] = await Promise.all([views(), rules(), read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]), directors(), market()]);
  const seen = new Set((await q('SELECT meeting_id FROM meeting_views WHERE investor_ref=$1', [p.id])).map((x) => x.meeting_id));
  const out = await Promise.all(list.map(async (x) => {
    const id = BigInt(x.id), started = ['voting', 'ended', 'finalized'].includes(x.phase), live = x.phase === 'notice' || x.phase === 'voting';
    const [weight, choices, agent, supported, signed] = await Promise.all([M<bigint>('weightOf', [id, p.investorId]), M<number[]>('votesOf', [id, p.investorId]), M<Hex>('proxyOf', [id, p.investorId]), M<boolean>('hasSupported', [id, p.investorId]), M<Hex>('minutesSignedBy', [id, p.investorId])]);
    // 委托了本人的股东
    const principals = live ? (await Promise.all(ps.filter((o) => o.status === 'approved' && o.id !== p.id).map(async (o) => {
      if (await M<Hex>('proxyOf', [id, o.investorId]) !== p.investorId) return null;
      const [w, c] = await Promise.all([started ? M<bigint>('weightOf', [id, o.investorId]) : read<bigint>('ShareToken', 'balanceOfInvestor', [o.investorId]), M<number[]>('votesOf', [id, o.investorId])]);
      return { memberNo: o.memberNo, weight: w, voted: c.length > 0 };
    }))).filter((o) => o !== null && o.weight > 0n) : [];
    const mine = started ? weight : balance;
    return { ...x, proposer: undefined, mine: { weight: mine, choices: choices.map(Number), agentNo: agent === ZERO32 ? null : label(nm.get(agent)), supported, proposer: x.proposer === p.investorId, signed: signed !== ZERO32, viewed: x.ref !== null && seen.has(x.ref) }, principals };
  }));
  // 与会议无关的投资人看不到会议内容
  const visible = out.filter((x) => x.mine.weight > 0n || x.principals.length > 0 || balance > 0n);
  return { deployed: true, custody: config.production, rules: r, balance, supply: m.supply, now: m.now, directors: ds, list: visible };
}
/** 首页提醒:等本人投票的、还没看过通知的 */
export async function meetingTodo(p: Person): Promise<{ vote: number; notice: number }> {
  const none = { vote: 0, notice: 0 };
  if (!has('ShareholderMeeting')) return none;
  for (const c of await chainMeetings()) {
    if (c.phase !== 'notice' && c.phase !== 'voting') continue;
    const id = BigInt(c.id);
    if (c.phase === 'voting') { if (await M<bigint>('weightOf', [id, p.investorId]) > 0n && !(await M<number[]>('votesOf', [id, p.investorId])).length) none.vote++; }
    else if (await read<bigint>('ShareToken', 'balanceOfInvestor', [p.investorId]) > 0n && !(await one('SELECT 1 FROM meeting_views v JOIN meetings m ON m.id=v.meeting_id WHERE m.chain_id=$1 AND v.investor_ref=$2', [c.id, p.id]))) none.notice++;
  }
  return none;
}

// ---------- 会议记录和决议 ----------
let making: Promise<void> | null = null;
/** 计票完成后生成会议记录和各项已通过决议的文件。各只生成一次，之后内容不变 */
export const ensureFiles = (): Promise<void> => (making ??= make().finally(() => { making = null; }));
async function make(): Promise<void> {
  const todo = await q("SELECT id, chain_id FROM meetings WHERE chain_id IS NOT NULL AND minutes_hash IS NULL AND status='onchain'");
  if (!todo.length) return;
  const { list, nm } = await views();
  for (const t of todo) {
    const m = list.find((x) => x.id === t.chain_id); if (m?.phase !== 'finalized') continue;
    const roll = await rollOf(m, nm), total = m.total!, came = roll.filter((h) => h.voted), pc = (n: bigint) => `${(Number((n * 1_000_000n) / (total || 1n)) / 10_000).toFixed(2)}%`;
    const head: [string, string][] = [['召集人', m.byBoard ? '董事会' : `股东 ${m.proposerNo} 提议，持有十分之一以上表决权的股东联署`], ['投票时间', `${stamp(m.startsAt)} 至 ${stamp(m.endsAt)}`], ['全体表决权', `${group(total)} 票，按投票开始时的持股计算，一枚一票`], ['参加表决', `${came.length} 名股东，共 ${group(m.votedWeight)} 票，占 ${pc(m.votedWeight)}`], ['通知文件哈希', m.noticeHash ?? '']];
    const result = (x: MeetingView['motions'][number]) => [`同意 ${group(x.votes!.for)} 票（${pc(x.votes!.for)}），反对 ${group(x.votes!.against)} 票，弃权 ${group(x.votes!.abstain)} 票，未投 ${group(total - m.votedWeight)} 票`, `通过条件：同意票达到${rule(x.special)}`];
    const minutes = await saveDoc(`股东会会议记录-${m.title}.html`, page(`股东会会议记录：${m.title}`, head, [
      ...m.motions.map((x) => ({ title: `议案${x.index + 1}：${x.title}（${MATTER_NAME[x.matter]}）`, lines: [x.body, ...x.terms, ...result(x), x.state === 'rejected' ? '结果：未通过' : '结果：通过', ...(x.evidenceHash ? [`附件哈希：${x.evidenceHash}`] : []), `链上决议编号：${x.resolutionId}`] }))],
      table(['股东', '票数', '代为投票', ...m.motions.map((x) => `议案${x.index + 1}`)], roll.map((h) => [`${label(h.p)} ${h.p?.pii.name ?? ''}`, group(h.weight), h.voted && h.agent ? `委托过 ${h.agent.memberNo} ${h.agent.pii.name}` : '', ...m.motions.map((x) => (h.voted ? CHOICE[h.choices[x.index]] : '未投'))]))));
    // 决议文件会给认购人看，其中有还不是股东的人，所以不列出各股东怎么投
    for (const x of m.motions) if (x.state !== 'rejected') await q('UPDATE meeting_motions SET decision_hash=$3 WHERE meeting_id=$1 AND idx=$2', [t.id, x.index, await saveDoc(`股东会决议-${x.title}.html`,
      page(`股东会决议：${x.title}`, [['会议', m.title], ...head.slice(0, 4), ['事项', MATTER_NAME[x.matter]], ['链上决议编号', x.resolutionId]], [{ title: '决议内容', lines: [x.body, ...x.terms, ...(x.evidenceHash ? [`附件哈希：${x.evidenceHash}`] : [])] }, { title: '表决结果', lines: [...result(x), '结果：通过'] }]))]);
    await q('UPDATE meetings SET minutes_hash=$2 WHERE id=$1 AND minutes_hash IS NULL', [t.id, minutes]);
  }
}

/** 需要定时任务推进的会议:到时计票，执行已通过的董事变更 */
export async function meetingJobs(): Promise<{ name: string; fn: string; args: unknown[] }[]> {
  const out: { name: string; fn: string; args: unknown[] }[] = [];
  for (const c of await chainMeetings()) {
    if (c.phase === 'ended' || (c.phase === 'voting' && c.total !== null && c.total > 0n && c.votedWeight === c.total)) out.push({ name: `第 ${c.id} 次股东会计票`, fn: 'finalize', args: [BigInt(c.id)] });
    for (const [i, x] of c.motions.entries()) if (x.matter === 'directors' && x.state === 'passed') out.push({ name: `第 ${c.id} 次股东会议案 ${i + 1} 更换董事`, fn: 'executeDirectorChange', args: [x.resolutionId] });
  }
  return out;
}

/** 由股东会选出、还没有首次登录的董事 */
export const newDirectors = () => q(`SELECT id, display_name, username FROM users u WHERE role='director' AND NOT disabled AND temp_until IS NOT NULL
  AND EXISTS (SELECT 1 FROM events e JOIN wallets w ON w.user_id=u.id WHERE e.contract='ShareholderMeeting' AND e.name='DirectorsChanged' AND lower(e.args->>'added')=lower(w.address)) ORDER BY id`);
/** 新当选董事的一次性密码 */
export async function directorPassword(userId: number, id: number): Promise<{ username: string; password: string }> {
  const u = (await newDirectors()).find((x) => x.id === id) ?? fail('这名董事已经开通账户，或尚未当选', 'CLOSED', 409);
  const password = newCode();
  await resetLogin(u.username, password, 7);
  await audit(userId, '为新董事生成一次性密码', { username: u.username });
  return { username: u.username, password };
}

// ---------- 供股本变动使用 ----------
export interface Resolution { resolutionId: Hex; kind: 'issue' | 'buyback' | 'reduce'; params: Hex; title: string; terms: string[]; decisionHash: Hex; decidedAt: number }
/** 已通过、还没有执行的增资、回购和减资决议 */
export async function capitalResolutions(): Promise<Resolution[]> {
  if (!has('ShareholderMeeting')) return [];
  await syncEvents(); await ensureFiles();
  const cs = await chainMeetings(), rows = new Map((await q("SELECT m.chain_id, t.idx, t.title, t.terms, t.decision_hash FROM meeting_motions t JOIN meetings m ON m.id=t.meeting_id WHERE t.decision_hash IS NOT NULL")).map((r) => [`${r.chain_id}:${r.idx}`, r]));
  return cs.flatMap((c) => c.motions.map((x, i) => ({ c, x, r: rows.get(`${c.id}:${i}`) }))).filter(({ x, r }) => r && x.state === 'passed' && ['issue', 'buyback', 'reduce'].includes(x.matter))
    .map(({ x, r }) => ({ resolutionId: x.resolutionId, kind: x.matter as Resolution['kind'], params: x.params, title: r!.title, terms: r!.terms, decisionHash: r!.decision_hash, decidedAt: x.decidedAt })).reverse();
}

// ---------- 附件权限 ----------
/** 通知、附件、会议记录和决议只给股东；认购人另按股本变动的规则查看决议文件 */
export async function maySeeMeeting(p: Person | undefined, hash: string): Promise<boolean> {
  if (p?.status !== 'approved' || !has('ShareholderMeeting')) return false;
  const r = await one(`SELECT m.chain_id FROM meetings m LEFT JOIN meeting_motions t ON t.meeting_id=m.id WHERE m.chain_id IS NOT NULL AND (m.notice_hash=$1 OR m.minutes_hash=$1 OR t.evidence_hash=$1 OR t.decision_hash=$1) LIMIT 1`, [hash]);
  return Boolean(r) && (await portalMeetings(p)).list!.some((x) => x.id === r!.chain_id);
}
/** 会议记录含每名股东的投票，不在这里放行：只有董事、合规官和审计机构能看 */
export const isMeetingDoc = async (hash: string): Promise<boolean> => Boolean(await one('SELECT 1 FROM meetings m LEFT JOIN meeting_motions t ON t.meeting_id=m.id WHERE m.notice_hash=$1 OR t.evidence_hash=$1 OR t.decision_hash=$1 LIMIT 1', [hash]));
