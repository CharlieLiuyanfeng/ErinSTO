import { useEffect, useState, type ReactNode } from 'react';
import { allocate } from '../../shared/capital.ts';
import { Act, Facts, Field, Figs, int, Loading, money, pct, Seg, span, spanFields, Table, Tag, time, toCents, toSeconds, toTs, upload, useData, type FieldDef } from './ui.tsx';

type M = [string, string];
const MATTER: Record<string, string> = { general: '其他事项', articles: '修改章程', issue: '增资', buyback: '回购', reduce: '减资', split: '拆股', directors: '选举或更换董事', system: '系统升级与治理规则' };
const PHASE: Record<string, M> = { draft: ['联署中', 'y'], lapsed: ['联署未满，已作废', ''], notice: ['通知期', 'y'], voting: ['投票中', 'k'], ended: ['正在计票', 'y'], finalized: ['已结束', ''], cancelled: ['已取消', ''] };
const STATE: Record<string, M> = { pending: ['待表决', ''], rejected: ['未通过', 'r'], passed: ['通过', 'k'], executed: ['通过，已执行', 'k'], expired: ['通过，超过一年未执行，已失效', ''], voided: ['通过，拆股后作废', ''] };
const CHOICE = ['', '同意', '反对', '弃权'];
const whole = (v: any): bigint | null => (/^\d+$/.test(String(v ?? '').trim()) && BigInt(v) > 0n ? BigInt(v) : null);
const File_ = ({ h, label }: { h: string; label: string }) => <a className="b sm ghost" title={h} href={'/api/docs/' + h} download>{label}</a>;
const need = (special: boolean) => (special ? '三分之二以上' : '过半数');
const Old = () => <><h1>股东会</h1><div className="note"><span>当前部署的是旧版合约，没有股东会功能。重新部署合约后才能使用。</span></div></>;

// ---------- 议案编辑 ----------
interface Mo { matter: string; special: string; title: string; body: string; evidenceHash: string; file: string; price: string; shares: string; investor: string; total: string; offers: { investor: string; shares: string }[]; removed: string; username: string; name: string; wallet: string }
const blank = (): Mo => ({ matter: 'general', special: '0', title: '', body: '', evidenceHash: '', file: '', price: '', shares: '', investor: '', total: '', offers: [{ investor: '', shares: '' }], removed: '', username: '', name: '', wallet: '' });
const rowsOf = (m: Mo) => m.offers.filter((o) => o.investor || o.shares);
const send = (m: Mo) => ({ matter: m.matter, title: m.title, body: m.body, evidenceHash: m.evidenceHash || undefined, special: m.special === '1',
  ...(['issue', 'buyback', 'reduce'].includes(m.matter) ? { price: m.price } : {}), ...(m.matter === 'issue' ? { offers: rowsOf(m) } : {}), ...(m.matter === 'buyback' ? { investor: m.investor, shares: m.shares } : {}), ...(m.matter === 'reduce' ? { shares: m.shares } : {}),
  ...(m.matter === 'directors' ? { removed: m.removed, candidate: m.username || m.name ? { username: m.username, name: m.name, wallet: m.wallet } : undefined } : {}) });

interface EditCtx { matters: string[]; directors: any[]; holders: any[]; custody: boolean; docs: string }
function Upload({ m, put, url }: { m: Mo; put: (x: Partial<Mo>) => void; url: string }) {
  const [state, setState] = useState('');
  const pick = async (f?: File) => { if (!f) return put({ evidenceHash: '', file: '' }); setState('正在上传'); try { put({ evidenceHash: await upload(f, url), file: f.name }); setState(''); } catch (e: any) { put({ evidenceHash: '', file: '' }); setState(e.message); } };
  return <label className="field"><span>{m.matter === 'articles' ? '新章程全文' : '附件（可不填）'}</span><input type="file" required={m.matter === 'articles' && !m.evidenceHash} onChange={(e) => pick(e.target.files?.[0])} /><small role="status">{state || (m.file ? `已上传 ${m.file}` : '全体股东可以下载')}</small></label>;
}
function Offers({ m, put, holders }: { m: Mo; put: (x: Partial<Mo>) => void; holders: any[] }) {
  const current = holders.filter((h) => h.balance !== '0'), total = whole(m.total), used = new Set(m.offers.map((r) => r.investor));
  const set = (i: number, x: Partial<Mo['offers'][number]>) => put({ offers: m.offers.map((r, j) => (j === i ? { ...r, ...x } : r)) });
  const fill = () => { const a = allocate(total!, current.map((h) => ({ key: String(h.id), weight: BigInt(h.balance) }))); put({ offers: current.map((h) => ({ investor: String(h.id), shares: String(a.get(String(h.id)) ?? 0n) })).filter((r) => r.shares !== '0') }); };
  return <fieldset className="offers"><legend>认购人与最多可认购股数</legend>
    <div className="fill"><input type="text" inputMode="numeric" aria-label="计划发行总股数" placeholder="计划发行总股数" value={m.total} onChange={(e) => put({ total: e.target.value })} /><button type="button" className="b sm ghost" disabled={!total || !current.length} onClick={fill}>按持股比例分给现有股东</button></div>
    {m.offers.map((r, i) => <div className="offer" key={i}><select aria-label={`第 ${i + 1} 位认购人`} value={r.investor} onChange={(e) => set(i, { investor: e.target.value })}><option value="">选择认购人</option>{holders.filter((h) => String(h.id) === r.investor || !used.has(String(h.id))).map((h) => <option key={h.id} value={h.id}>{h.name}{h.balance === '0' ? '（未持股）' : ''}</option>)}</select>
      <input type="text" inputMode="numeric" aria-label={`第 ${i + 1} 位股数`} placeholder="股数" value={r.shares} onChange={(e) => set(i, { shares: e.target.value })} /><button type="button" className="link" onClick={() => put({ offers: m.offers.filter((_, j) => j !== i) })}>删除</button></div>)}
    <button type="button" className="b sm ghost" onClick={() => put({ offers: [...m.offers, { investor: '', shares: '' }] })}>添加认购人</button></fieldset>;
}
function Motion({ m, put, i, x, drop }: { m: Mo; put: (x: Partial<Mo>) => void; i: number; x: EditCtx; drop?: () => void }) {
  const f = (name: keyof Mo, label: string, o: Partial<FieldDef> = {}) => <Field f={{ name, label, ...o }} v={m[name]} set={(v) => put({ [name]: v })} />;
  const cost = () => { const n = m.matter === 'issue' ? rowsOf(m).reduce((s, r) => s + (whole(r.shares) ?? 0n), 0n) : whole(m.shares), p = toCents(m.price); return n && p !== null ? `共 ${int(n)} 枚，${money(n * p)} 元` : ''; };
  return <section className="motion"><h3>议案 {i + 1}{drop && <button type="button" className="link" onClick={drop}>删除</button>}</h3>
    {f('matter', '类型', { type: 'select', options: x.matters.map((k) => [k, MATTER[k]]) })}
    {m.matter === 'general' && f('special', '通过条件', { type: 'select', options: [['0', '全体表决权过半数'], ['1', '全体表决权三分之二以上']], hint: '合并、分立、解散等法定特别事项请选三分之二以上' })}
    {f('title', '标题')}{f('body', '说明', { type: 'textarea' })}
    {['issue', 'buyback', 'reduce'].includes(m.matter) && f('price', m.matter === 'issue' ? '认购单价（元）' : m.matter === 'buyback' ? '回购单价（元）' : '每枚退款（元）', { type: 'number' })}
    {m.matter === 'issue' && <Offers m={m} put={put} holders={x.holders} />}
    {m.matter === 'buyback' && f('investor', '股东', { type: 'select', options: [['', '选择股东'], ...x.holders.filter((h) => h.balance !== '0').map((h): M => [String(h.id), `${h.name}（${int(h.balance)} 枚）`])] })}
    {(m.matter === 'buyback' || m.matter === 'reduce') && f('shares', m.matter === 'buyback' ? '回购股数（枚）' : '减资总股数（枚）', { type: 'number' })}
    {cost() && <p className="mute">{cost()}</p>}
    {m.matter === 'directors' && <>{f('removed', '离任的董事', { type: 'select', optional: true, options: [['', '没有人离任'], ...x.directors.map((d): M => [d.address, d.name])] })}
      {f('name', '新当选的董事', { optional: true, hint: '只离任、不增补时不填。候选人不能兼任其他管理岗位' })}{(m.name || m.username) && <>{f('username', '候选人的后台用户名', { hint: '3 至 40 位字母、数字或 _ . -' })}{x.custody && f('wallet', '候选人的硬件钱包登记码', { type: 'textarea', hint: '由候选人本人在「登记硬件钱包」页面生成' })}</>}</>}
    <Upload key={m.matter} m={m} put={put} url={x.docs} /></section>;
}
const motionsField = (x: EditCtx): FieldDef => ({ name: 'motions', label: '议案', value: [blank()], render: (v: Mo[], set) => <div className="motions">
  {v.map((m, i) => <Motion key={i} i={i} m={m} x={x} put={(p) => set((all: Mo[]) => all.map((o, j) => (j === i ? { ...o, ...p } : o)))} drop={v.length > 1 ? () => set((all: Mo[]) => all.filter((_, j) => j !== i)) : undefined} />)}
  {v.length < 10 && <button type="button" className="b sm ghost" onClick={() => set((all: Mo[]) => [...all, blank()])}>添加议案</button>}</div> });
const checkMotions = (v: { motions: Mo[] }): string | false => { for (const [i, m] of v.motions.entries()) if (m.matter === 'articles' && !m.evidenceHash) return `请等议案 ${i + 1} 的新章程上传完成`; else if (m.matter === 'directors' && !m.removed && !m.name) return `请在议案 ${i + 1} 选择离任的董事，或填写新当选的董事`; return false; };
const startMeeting = (x: EditCtx, minVoting: number): FieldDef[] => { const [n, u] = spanFields('投票时间', Math.max(minVoting, minVoting < 86400 ? minVoting : 3 * 86400), `最短 ${span(minVoting)}，最长 30 天`); return [{ name: 'title', label: '会议名称', hint: '例如 2026 年第一次临时股东会' }, n, u, motionsField(x)]; };

// ---------- 共用 ----------
const Votes = ({ x, total }: { x: any; total: string }) => <>同意 {int(x.votes.for)}（{pct(x.votes.for, total)}），反对 {int(x.votes.against)}，弃权 {int(x.votes.abstain)}</>;
function Motions({ m, mine }: { m: any; mine?: number[] }) {
  return <ol className="agenda">{m.motions.map((x: any) => <li key={x.index}><div className="top"><h3>{x.title}</h3><Tag>{MATTER[x.matter]}</Tag>{x.state && x.state !== 'pending' && <Tag c={STATE[x.state][1]}>{STATE[x.state][0]}</Tag>}</div>
    {x.body && <p className="pre">{x.body}</p>}{x.terms.map((t: string) => <p key={t} className="term">{t}</p>)}
    {x.special !== undefined && <p className="mute">须全体表决权{need(x.special)}同意{x.votes && <>。<Votes x={x} total={m.total} /></>}{mine && mine.length > 0 && <>。你投了{CHOICE[mine[x.index]]}</>}</p>}
    {(x.evidenceHash || x.decisionHash) && <div className="acts">{x.evidenceHash && <File_ h={x.evidenceHash} label={x.matter === 'articles' ? '下载新章程' : '下载附件'} />}{x.decisionHash && <File_ h={x.decisionHash} label="下载决议" />}</div>}</li>)}</ol>;
}
const range = (a: string, b: string) => `${a} 至 ${a.split(' ')[0] === b.split(' ')[0] ? b.split(' ')[1] : b}`; // 同一天只写一次日期
const when = (m: any) => m.phase === 'draft' ? `联署截止 ${time(m.lapsesAt)}` : m.startsAt ? range(time(m.startsAt), time(m.endsAt)) : '没有召开';

// ---------- 管理后台 ----------
const keyOf = (m: any): string | number => (m.phase ? m.id : 'p' + m.proposalId); // 待签署的会议还没有编号，用提案号
export function AdminMeeting({ me }: { me: any }) {
  const d = useData('/admin/meetings'), [open, setOpen] = useState<string | number>(0), [temp, setTemp] = useState<any>(null);
  if (!d.data) return <Loading d={d} />; if (!d.data.deployed) return <Old />;
  const { rules, directors, newDirectors, holders, waiting, list, market: k, articlesHash, custody } = d.data, dir = me.role === 'director', cur = [...waiting, ...list].find((x: any) => keyOf(x) === open), roll = ['director', 'compliance', 'auditor'].includes(me.role);
  const x: EditCtx = { matters: Object.keys(MATTER).filter((m) => m !== 'split' && m !== 'system'), directors, holders, custody, docs: '/admin/documents' }, fields = startMeeting(x, rules.minVoting);
  const detail = (m: any) => <div className="acts">
    {dir && m.byBoard && m.phase === 'notice' && <Act kind="ghost" label="提议取消" title={`取消「${m.title}」`} url={`/admin/meetings/${m.id}/cancel`} note="须董事签满，而且在开始投票之前执行才有效。" done="已提交，请到「治理提案」签署" />}
    <button className="b sm ghost" aria-expanded={open === keyOf(m)} onClick={() => setOpen(open === keyOf(m) ? 0 : keyOf(m))}>{open === keyOf(m) ? '收起明细' : '明细'}</button></div>;
  return <><h1>股东会</h1><p className="lead">增资、减资、回购、更换董事和修改章程须先由股东会通过。没有通过的决议，合约拒绝执行，董事签满也不行。分红仍由董事直接批准。</p>
    <Figs items={[['通知期', span(rules.minNotice), '从董事签满之后起算'], ['表决权', int(k.supply) + ' 票', '一枚一票，冻结的股权照样计票'], ['现任董事', `${directors.length} 人`, directors.map((o: any) => o.name).join('、')], ['现行章程', articlesHash ? <a className="link" title={articlesHash} href={'/api/docs/' + articlesHash} download>下载</a> : '未经线上修改']]} />
    {dir && <div className="acts"><Act small={false} label="召集股东会" title="召集股东会" url="/admin/meetings" submit="提交董事签署" done="已提交，请到「治理提案」签署" note={`董事签满后，通知立即发给全体股东，至少 ${span(rules.minNotice)}后开始投票。通知发出后不能修改议案。`}
      fields={[fields[0], { name: 'at', label: '开始投票', type: 'datetime-local', optional: true, hint: '不填表示通知期一满就开始' }, ...fields.slice(1)]} valid={checkMotions as any}
      body={(v) => ({ title: v.title, startsAt: v.at ? toTs(v.at) : 0, duration: toSeconds(v), motions: v.motions.map(send) })} /></div>}
    {newDirectors.map((u: any) => <div className="note" key={u.id}><span>{u.name} 已当选董事，用户名 {u.username}，还没有登录过。</span>{me.role === 'compliance' && <Act label="生成一次性密码" title={`为 ${u.name} 生成一次性密码`} url={`/admin/directors/${u.id}/password`} note="密码只显示一次，7 天内有效。请核实身份后当面交给本人，登录后须先设置新密码和双重验证。" done={(r) => { if (r.password) setTemp({ ...r, name: u.name }); return r.password ? '一次性密码已生成，请立即记下' : '一次性密码已显示过，请重新生成'; }} />}</div>)}
    {temp && <div className="panel codes"><h3>一次性密码只显示这一次</h3><Facts items={[['交给', temp.name], ['用户名', temp.username], ['一次性密码', <b className="mono">{temp.password}</b>]]} /><div className="acts"><button className="b sm ghost" onClick={() => setTemp(null)}>已记下，关闭</button></div></div>}
    <h2>会议列表</h2><Table empty="还没有召开过线上股东会" head={['会议', '召集人', '投票时间', '#已投票', '状态', '']} rows={[...waiting.map((m: any) => [m.title, '董事会', '签满后确定', '未开始', <Tag c="y">待董事签署</Tag>, detail(m)]), ...list.map((m: any) => [m.title, m.byBoard ? '董事会' : `股东 ${m.proposerNo}`, when(m), m.total ? pct(m.votedWeight, m.total) : m.phase === 'draft' ? `联署 ${int(m.supported)} / ${int(m.needed)}` : '未开始', <Tag c={PHASE[m.phase][1]}>{PHASE[m.phase][0]}</Tag>, detail(m)])]} />
    {cur && <section className="panel meeting"><div className="top"><h2>{cur.title}</h2>{cur.phase ? <Tag c={PHASE[cur.phase][1]}>{PHASE[cur.phase][0]}</Tag> : <Tag c="y">待董事签署</Tag>}</div>{['notice', 'voting', 'ended'].includes(cur.phase) && <p className="mute">计票之前不显示各项票数，也不显示谁投了什么。</p>}{!cur.phase && <p className="mute">须董事在「治理提案」签署提案 #{cur.proposalId}，签满后通知发给全体股东。</p>}
      <Motions m={cur} /><div className="acts">{cur.noticeHash && <File_ h={cur.noticeHash} label="下载会议通知" />}{roll && cur.minutesHash && <File_ h={cur.minutesHash} label="下载会议记录" />}</div>{roll && cur.phase && <Roll m={cur} />}</section>}</>;
}
function Roll({ m }: { m: any }) {
  const d = useData<any[]>(`/admin/meetings/${m.id}/roll`); if (!d.data) return <Loading d={d} />;
  const done = m.phase === 'finalized';
  return <><h3>股东参会情况</h3><Table empty="没有股东" head={['股东', '#票数', '看过通知', '委托给', ...(done ? m.motions.map((x: any) => `议案 ${x.index + 1}`) : ['投票']), ...(done ? ['会议记录'] : [])]} rows={d.data.map((h) => [h.name, int(h.weight), h.viewedAt ? time(h.viewedAt) : '还没有', h.agent ?? '无', ...(done ? m.motions.map((x: any) => (h.voted ? CHOICE[h.choices[x.index]] : '未投')) : [h.voted ? <Tag c="k">已投</Tag> : '未投']), ...(done ? [h.signed ? <Tag c="k">已签名</Tag> : '未签名'] : [])])} /></>;
}

// ---------- 股东门户 ----------
const ballot = (m: any): FieldDef => ({ name: 'choices', label: '', value: m.motions.map(() => ''), render: (v: string[], set) => <>{m.motions.map((x: any, i: number) => <div className="field" key={i}><span>议案 {i + 1}：{x.title}</span>
  {x.terms.map((t: string) => <small key={t}>{t}</small>)}<Seg label={`议案 ${i + 1}`} options={[['1', '同意'], ['2', '反对'], ['3', '弃权']]} value={v[i]} set={(c) => set(v.map((o, j) => (j === i ? c : o)))} /></div>)}</> });
const Vote = ({ m, of }: { m: any; of?: any }) => <Act label={of ? `代 ${of.memberNo} 投票` : '投票'} title={of ? `代 ${of.memberNo} 投票` : `投票：${m.title}`} url={`/portal/meetings/${m.id}/vote`} submit="确认投票" note="投票后不能更改。" fields={[ballot(m)]} valid={(v) => v.choices.some((c: string) => !c) && '请对每项议案选择同意、反对或弃权'}
  facts={[['票数', int(of ? of.weight : m.mine.weight) + ' 票']]} body={(v) => ({ principal: of?.memberNo, choices: v.choices.map(Number) })} done="已投票，结果在投票结束后公布" />;
const voted = (m: any): boolean => m.mine.choices.length > 0, can = (m: any): boolean => m.mine.weight !== '0';
const proxies = (m: any): any[] => (m.phase === 'voting' ? m.principals.filter((p: any) => !p.voted) : []);
const mustVote = (m: any): boolean => m.phase === 'voting' && ((can(m) && !voted(m)) || proxies(m).length > 0);
/** 会议状态。结束后直接显示表决结果 */
function State({ m }: { m: any }) {
  const ok = m.motions.filter((x: any) => x.state !== 'rejected').length;
  const [t, c] = m.phase !== 'finalized' ? PHASE[m.phase] : ok === m.motions.length ? ['已通过', 'k'] : ok ? ['部分通过', ''] : ['未通过', 'r'];
  return <Tag c={c}>{t}</Tag>;
}
function myVote(m: any): ReactNode {
  if (m.phase === 'draft') return m.mine.supported ? '已联署' : can(m) ? '可以联署' : '没有表决权';
  if (m.phase === 'cancelled' || m.phase === 'lapsed') return '无须投票';
  if (voted(m)) return proxies(m).length ? <Tag c="y">待代为投票</Tag> : '已投票';
  if (mustVote(m)) return <Tag c="y">{can(m) ? '待投票' : '待代为投票'}</Tag>;
  if (!can(m)) return '没有表决权';
  return m.phase === 'notice' ? (m.mine.agentNo ? `已委托 ${m.mine.agentNo}` : '未开始') : '没有投票';
}
function Detail({ m, back }: { m: any; back: () => void }) {
  const { mine } = m, live = m.phase === 'notice' || m.phase === 'voting', gone = m.phase === 'cancelled' || m.phase === 'lapsed';
  // 打开详情即视为看过会议通知，名册上会记录时间
  useEffect(() => { if (!mine.viewed) void fetch(`/api/portal/meetings/${m.id}/view`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID?.() ?? `${m.id}-${Date.now()}` }, body: '{}' }).then(() => window.dispatchEvent(new Event('changed')), () => {}); }, [m.id]);
  const facts: [string, ReactNode][] = [['召集人', m.byBoard ? '董事会' : `股东 ${m.proposerNo}`], [m.phase === 'draft' ? '联署' : '投票时间', m.phase === 'draft' ? `已有 ${int(m.supported)} 票，满 ${int(m.needed)} 票（十分之一）即召开，${time(m.lapsesAt)} 前有效` : when(m)]];
  if (!gone) facts.push(['你的票数', can(m) ? `${int(mine.weight)} 票${m.phase === 'notice' ? '，以开始投票时的持股为准' : ''}` : '没有表决权']);
  if (!gone && m.phase !== 'draft') facts.push(['你的投票', voted(m) ? '已投票' : m.phase === 'notice' ? '未开始' : m.phase === 'voting' && can(m) ? '还没有投' : '没有投票']);
  if (mine.agentNo) facts.push(['委托', voted(m) || !live ? `曾委托 ${mine.agentNo}` : `已委托 ${mine.agentNo} 代为投票，你仍可以自己投`]);
  if (m.total) facts.push(['已参加表决', pct(m.votedWeight, m.total)]);
  return <div className="detail"><button type="button" className="link" onClick={back}>返回股东会列表</button><div className="top"><h1>{m.title}</h1><State m={m} /></div><Facts items={facts} />
    <div className="acts">
      {m.phase === 'voting' && !voted(m) && can(m) && <Vote m={m} />}{proxies(m).map((p: any) => <Vote key={p.memberNo} m={m} of={p} />)}
      {live && !voted(m) && can(m) && !mine.agentNo && <Act kind="ghost" label="委托他人投票" title="委托他人投票" url={`/portal/meetings/${m.id}/proxy`} fields={[{ name: 'memberNo', label: '受托人的股东编号', hint: '例如 S-003。须是已准入的股东或投资人' }]} note="受托人可以代你对全部议案投票。在其投票之前，你可以撤销，也可以自己投。" submit="确认委托" done="已委托" />}
      {live && !voted(m) && mine.agentNo && <Act kind="ghost" label="撤销委托" title={`撤销对 ${mine.agentNo} 的委托`} url={`/portal/meetings/${m.id}/proxy`} body={() => ({ memberNo: '' })} submit="确认撤销" done="已撤销委托" />}
      {m.phase === 'draft' && !mine.supported && can(m) && <Act label="联署" title={`联署召开「${m.title}」`} url={`/portal/meetings/${m.id}/support`} note="联署表示同意召开会议，不表示赞成议案。满十分之一表决权后自动召开，不能撤回联署。" submit="确认联署" done="已联署" />}
      {m.phase === 'draft' && mine.proposer && <Act kind="ghost" label="撤回提议" title={`撤回「${m.title}」`} url={`/portal/meetings/${m.id}/withdraw`} submit="确认撤回" done="已撤回" />}</div>
    <h2>议案</h2>{live && <p className="mute">投票期间只公布参与比例，结果在结束后公布。</p>}<Motions m={m} mine={mine.choices} />
    {(m.noticeHash || m.minutesHash) && <><h2>会议文件</h2><div className="acts">{m.noticeHash && <File_ h={m.noticeHash} label="下载会议通知" />}{m.minutesHash && <File_ h={m.minutesHash} label="下载会议记录" />}
      {m.minutesHash && !mine.signed && can(m) && <Act label="签署会议记录" title={`签署「${m.title}」的会议记录`} url={`/portal/meetings/${m.id}/sign-minutes`} note="请先下载核对会议记录。签名会连同文件哈希写到链上，不影响表决结果。" submit="确认签名" done="已签名" />}{mine.signed && <Tag c="k">会议记录已签名</Tag>}</div></>}</div>;
}
export function PortalMeeting({ id, go }: { id: number; go: (p: string) => void }) {
  const d = useData('/portal/meetings'); if (!d.data) return <Loading d={d} />; if (!d.data.deployed) return <Old />;
  const { list, rules, balance, supply, directors, custody } = d.data, back = () => go('meetings');
  if (id) { const m = list.find((o: any) => o.id === id); return m ? <Detail key={m.id} m={m} back={back} /> : <div className="detail"><button type="button" className="link" onClick={back}>返回股东会列表</button><h1>没有找到这次会议</h1></div>; }
  const alone = BigInt(balance) * 10n >= BigInt(supply), x: EditCtx = { matters: ['general', 'articles', 'directors'], directors, holders: [], custody, docs: '/portal/documents' };
  const rows = [...list.filter(mustVote), ...list.filter((m: any) => !mustVote(m))]; // 等本人投票的排在最前
  return <><h1>股东会</h1><p className="lead">一枚一票，按开始投票时的持股计算。账户被冻结也可以投票。</p>
    <div className="mlist"><Table empty="还没有召开过股东会" head={['会议', '投票时间', '你的投票', '状态', '']} rows={rows.map((m: any) => [m.title, when(m), myVote(m), <State m={m} />,
      <div className="acts"><button type="button" className={'b sm' + (mustVote(m) ? '' : ' ghost')} aria-label={`${mustVote(m) ? '去投票' : '查看详情'}：${m.title}`} onClick={() => go(`meetings/${m.id}`)}>{mustVote(m) ? '去投票' : '查看详情'}</button></div>])} /></div>
    {balance !== '0' && <div className="acts" style={{ marginTop: 28 }}><Act small={false} kind="ghost" label="提议召开股东会" title="提议召开股东会" url="/portal/meetings" fields={startMeeting(x, rules.minVoting)} valid={checkMotions as any}
      note={`${alone ? '你的持股超过十分之一，提议后立即召开。' : `你持有 ${pct(balance, supply)}，联署的股东合计满十分之一表决权即召开。`}召开后至少提前 ${span(rules.minNotice)}通知，董事会不能取消。增资、减资和回购由董事会召集，需要时请用「其他事项」提出要求。`} body={(v) => ({ title: v.title, duration: toSeconds(v), motions: v.motions.map(send) })} submit="提议召开" done={alone ? '会议已召开，通知已发给全体股东' : '已提议，等待其他股东联署'} /></div>}</>;
}
