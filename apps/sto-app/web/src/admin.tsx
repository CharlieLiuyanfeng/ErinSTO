import { AdminKyc } from './kyc.tsx';
import { useState } from 'react';
import { AdminCapital } from './capital.tsx';
import { AdminMeeting } from './meeting.tsx';
import { AdminSetup } from './setup.tsx';
import { AdminResets } from './resets.tsx';
import { currencyName } from '../../shared/currency.ts';
import { Act, blocked, Field, Figs, int, Loading, money, mount, nav6, NAV_STATE, pct, PriceScale, Secrets, Shell, Side, short, span, Table, Tag, time, toCents, toLocal, toTs, useData, type FieldDef, spanFields, toSeconds } from './ui.tsx';

type M = [string, string];
const ORDER: Record<string, M> = { rofr: ['优先购买期', 'y'], open: ['开放中', 'k'], filled: ['已成交', ''], cancelled: ['已撤单', ''], expired: ['已到期', ''], expired_band: ['越界失效', 'r'], waiting: ['等待优先购买', 'y'], part: ['部分买到', ''], missed: ['未买到', ''] };
const DEP: Record<string, M> = { declared: ['待出纳核对', 'y'], proposed: ['待复核', 'y'], confirmed: ['已入账', 'k'], rejected: ['已驳回', 'r'], dropped: ['已退回', ''], reversed: ['已撤销', 'r'], withdrawn: ['股东撤回', ''] };
const NAVST: Record<string, M> = { draft: ['待审计机构签名', 'y'], signed: ['待提交上链', 'y'], submitted: ['待复核', 'y'], approved: ['已通过', 'k'], rejected: ['已驳回', 'r'], dropped: ['已作废', ''] };
const DIST: Record<string, M> = { approved: ['等待基准时点', 'y'], finalized: ['待注资', 'y'], open: ['领取中', 'k'], cancelled: ['已取消', ''] };
const CASE: Record<string, M> = { proposed: ['待治理多签', 'y'], executed: ['已执行', 'k'], rejected: ['已驳回', 'r'], expired: ['已过期', ''] };
const REVIEW: Record<string, M> = { proposed: ['待审计机构复核', 'y'], executed: ['已生效', 'k'], rejected: ['已驳回', 'r'], withdrawn: ['已撤回', ''], expired: ['已过期', ''] };
const INV: Record<string, M> = { pending: ['待审核', 'y'], approved: ['已准入', 'k'], rejected: ['未通过', 'r'] };
const CHAIN = ['', '正常', '暂停资格', '遗产账户', '已移出'];
const st = (m: Record<string, M>, k: string) => <Tag c={m[k]?.[1]}>{m[k]?.[0] ?? k}</Tag>;
const EV: FieldDef = { name: 'evidenceHash', label: '依据文件', type: 'file', hint: '文件存本系统，链上只存哈希' };
const RES: FieldDef = { name: 'evidenceHash', label: '决议文件', type: 'file', hint: '文件存本系统，链上只存哈希' };
const Hash = ({ h }: { h: string }) => <a className="mono" title={h} href={'/api/docs/' + h} download>{short(h)}</a>;
const proposed = '提案已提交，等待治理多签签署';

function Overview({ me, go }: { me: any; go: (p: string) => void }) {
  const d = useData('/admin/overview'); if (!d.data) return <Loading d={d} />;
  const { market: m, todos, recentTrades, vouchers, lastReconciledAt } = d.data;
  return <><h1>{todos.length ? `你有 ${todos.length} 类事项待处理` : '目前没有待你处理的事项'}</h1>
    {blocked(m) && <div className="note bad">{blocked(m)}。</div>}
    {todos.map((t: any) => <div className="note" key={t.text}><span>{t.n} {t.text}</span><button className="b sm" onClick={() => go(t.page)}>去处理</button></div>)}
    <Figs items={[['持有人数', `${m.holderCount} / ${m.maxHolders}`, `还可新增 ${m.maxHolders - m.holderCount} 人`], ['参考净值', m.price ? nav6(m.price.navPerToken) : '暂无', NAV_STATE[m.navState]], ['凭证总量', money(vouchers) + ' 元', lastReconciledAt ? `最近对账 ${time(lastReconciledAt)}` : '还没有对账'], ['优先购买权', m.rofr.enabled ? '已开启' : '已关闭', `通知期 ${span(m.rofr.noticePeriod)}`]]} />
    <h2>最近成交</h2><Trades list={recentTrades} /><h2>账户安全</h2><p className="mute" style={{ marginBottom: 10 }}>当前账户：{me.displayName}</p><div className="acts"><Secrets /></div></>;
}
const Trades = ({ list }: { list: any[] }) => <Table empty="还没有成交" head={['时间', '挂单', '卖方', '买方', '#数量（枚）', '#单价（元）', '#总额（元）', '#价格版本', '交易哈希']} rows={list.map((t) => [time(t.ts), '#' + t.orderId, t.seller, t.buyer, int(t.amount), money(t.price), money(t.payment), t.priceVersion, <span className="mono" title={t.tx}>{short(t.tx)}</span>])} />;

function Investors({ me }: { me: any }) {
  const d = useData<any[]>('/admin/investors'); if (!d.data) return <Loading d={d} />;
  const comp = me.role === 'compliance', kyc: FieldDef = { name: 'kycExpiry', label: 'KYC 到期日', type: 'date', optional: true, hint: '不填表示不过期' }, kb = (v: any) => ({ kycExpiry: v.kycExpiry ? toTs(v.kycExpiry) : undefined });
  const wait = d.data.filter((r) => r.status === 'pending'), rest = d.data.filter((r) => r.status !== 'pending');
  return <><h1>准入与股东档案</h1><p className="lead">通过准入不占股东名额，首次持有股权时才占用。</p>
    <h2>待审核</h2><Table empty="没有待审核的申请" head={['提交时间', '名称', '类型', ...(comp ? ['证件号码', '联系方式', '实际控制人'] : []), '']} rows={wait.map((r) => [time(r.createdAt), r.name, r.kind === 'corporate' ? '法人' : '自然人', ...(comp ? [r.idNumber, r.contact, r.beneficialOwner ?? '无'] : []),
      comp ? <div className="acts"><Act label="通过" title={`通过 ${r.name} 的申请`} url={`/admin/investors/${r.id}/approve`} fields={[kyc]} body={kb} submit="通过并登记上链" done={(x) => `已准入，股东编号 ${x.memberNo}`} /><Act kind="ghost" label="拒绝" title={`拒绝 ${r.name} 的申请`} url={`/admin/investors/${r.id}/reject`} fields={[{ name: 'reason', label: '拒绝原因', hint: '申请人会看到' }]} done="已拒绝" /></div> : ''])} />
    <h2>档案</h2><Table empty="还没有股东档案" head={['股东编号', '名称', '类型', '状态', 'KYC 到期', '#持股（枚）', '#钱包', '']} rows={rest.map((r) => [r.memberNo || '无', r.name, r.kind === 'corporate' ? '法人' : '自然人', <>{r.chainStatus && r.chainStatus !== 1 ? <Tag c="r">{CHAIN[r.chainStatus]}</Tag> : st(INV, r.status)} {r.frozen && <Tag c="r">已冻结</Tag>}</>, r.kycExpiry ? time(r.kycExpiry).slice(0, 10) : '未设置', int(r.balance), r.wallets.length,
      comp && r.status === 'approved' ? <div className="acts"><Act kind="ghost" label="更新 KYC" title={`更新 ${r.name} 的 KYC`} url={`/admin/investors/${r.id}/kyc`} note="延长有效期立即生效。提前到期日会使股东不能买入，须审计机构复核后才生效。" fields={[kyc, { ...EV, optional: true, hint: '提前到期日时必填，其他情况不用填' }]} body={(v: any) => ({ ...kb(v), evidenceHash: v.evidenceHash })} done={(x) => x.caseId ? '已提交，等待审计机构复核' : '已更新'} />
        <Act kind="ghost" label="改资格" title={`修改 ${r.name} 的资格`} url={`/admin/investors/${r.id}/status`} note="恢复正常立即生效。其他选项会限制股东处分股权，与冻结一样须审计机构复核后才生效。生效时撤销其全部挂单和认购，移出白名单的除外。" fields={[{ name: 'status', label: '资格', type: 'select', value: String(r.chainStatus || 1), options: [['1', '正常'], ['2', '暂停资格（不能买卖）'], ['3', '遗产账户（不能买卖）'], ['4', '移出白名单（只能卖出）']] }, { ...EV, optional: true, hint: '恢复正常不用填，其他选项必填' }]} done={(x) => x.caseId ? '已提交，等待审计机构复核' : '已恢复正常'} /></div> : ''])} />
    {comp && <AdminKyc />}
    {['compliance', 'director', 'auditor'].includes(me.role) && <AdminResets me={me} />}</>;
}

function Register() {
  const [at, setAt] = useState(''); const ts = at ? toTs(at) : 0;
  const d = useData('/admin/register' + (ts ? '?at=' + ts : '')); const [find, setFind] = useState('');
  if (!d.data) return <><h1>股东名册</h1><Loading d={d} />{at && <button className="b ghost" onClick={() => setAt('')}>回到当前</button>}</>;
  const { rows, supply, market: m } = d.data, list = rows.filter((r: any) => (r.name + r.memberNo).includes(find.trim()));
  return <><h1>{ts ? `${time(ts)} 的股东名册` : '股东名册'}</h1><p className="lead">共 {rows.length} 名持有人，总股本 {int(supply)} 枚。链上名册能否作为法定名册，要等注册地确定后由律师确认。</p>
    {!ts && <><div className="dots" role="img" aria-label={`已用 ${m.holderCount} 个名额，上限 ${m.maxHolders}`}>{Array.from({ length: 50 }, (_, i) => <span key={i} className={'dot' + (i < m.holderCount ? ' on' : i >= m.maxHolders ? ' off' : '')} />)}</div><p className="mute">已用 {m.holderCount} 个名额，当前上限 {m.maxHolders}，绝对上限 50。</p></>}
    <div className="two"><Field f={{ name: 'q', label: '查找', optional: true }} v={find} set={setFind} /><Field f={{ name: 'at', label: '指定时点', type: 'datetime-local', optional: true, hint: '用于表决权名册，只能选过去的时间' }} v={at} set={setAt} /></div>
    <p><a className="b ghost" href={'/api/admin/register.csv' + (ts ? '?at=' + ts : '')}>导出 CSV</a></p>
    <Table empty="没有符合条件的持有人" head={['股东编号', '名称', '#持股（枚）', '#比例', ...(ts ? [] : ['#挂单锁定', '#质押', '#冻结', '状态'])]} rows={list.map((r: any) => [r.memberNo, r.name, int(r.balance), pct(r.balance, supply), ...(ts ? [] : [int(r.locked), int(r.pledged), int(r.frozen), r.isFrozen ? <Tag c="r">已冻结</Tag> : <Tag>正常</Tag>])])} /></>;
}

const DAY = 86400, ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10).replaceAll('-', '/');
/** 报告下一步等谁操作；stale 表示截止日太早，不能再提交 */
function navNext(r: any, now: number, stale: boolean): [role: string, who: string, what: string] | null {
  if (stale) return ['nav_submitter', '净值提交人', '作废后重新录入'];
  if (r.status === 'draft') return ['auditor', '审计机构', '签名'];
  if (r.status === 'signed') return ['nav_submitter', '净值提交人', '提交上链'];
  if (r.status === 'submitted') return ['nav_reviewer', '净值复核人', '复核'];
  return r.status === 'approved' && r.effective_at > now ? ['', '', '公示期结束后自动生效'] : null;
}

function Nav({ me }: { me: any }) {
  const d = useData('/admin/nav'); if (!d.data) return <Loading d={d} />;
  const { market: m, reports, versions, minCutoff } = d.data;
  // 所选日期按 UTC 零点计为截止时间，下面算出可选的第一天和最后一天
  const first = Math.ceil(minCutoff / DAY) * DAY, last = Math.floor(m.now / DAY) * DAY;
  const cutoffHint = !minCutoff ? undefined : `上一份报告截止到 ${time(minCutoff)}，` + (first > last ? `${ymd(first)} 起才能录入新报告` : `请选 ${ymd(first)} 或之后的日期`);
  const cutoffCheck = (v: string) => toTs(v) < minCutoff ? `截止日太早，最早可选 ${ymd(first)}` : toTs(v) > m.now && `截止日太晚，最晚可选 ${ymd(last)}`;
  const isStale = (r: any) => ['draft', 'signed'].includes(r.status) && r.cutoff_at < minCutoff;
  return <><h1>净值更新</h1><p className="lead">录入、审计机构签名、提交、复核由不同的人完成。复核通过后公示 {span(m.timing.notice)}，期间暂停成交。</p>
    {m.navState !== 1 && <div className="note">{NAV_STATE[m.navState]}。</div>}<PriceScale m={m} />
    {me.role === 'nav_submitter' && <Act small={false} label="录入净值报告" title="录入净值报告" url="/admin/nav" pin={false} done="已录入，等待审计机构签名" fields={[{ name: 'period', label: '审计期间', hint: '例如 2026 年第四季度' }, { name: 'cutoffAt', label: '审计截止日', type: 'date', hint: cutoffHint, check: cutoffCheck }, { name: 'navTotal', label: '净资产总额（元）', type: 'number' }, { name: 'reportHash', label: '审计报告', type: 'file' }]}
      facts={(v) => { const c = toCents(v.navTotal), s = BigInt(m.supply); return [['每枚净值约', c && s ? nav6((c * 10000n) / s) + ' 元' : '待填写']]; }} body={(v) => ({ ...v, cutoffAt: toTs(v.cutoffAt) })} />}
    <h2>报告</h2><Table empty="还没有净值报告" head={['审计期间', '截止日', '#净资产（元）', '生效时间', '报告', '状态', '等待谁操作', '']} rows={reports.map((r: any) => { const next = navNext(r, m.now, isStale(r)); return [r.period, time(r.cutoff_at).slice(0, 10), r.nav_total === null ? '请独立录入' : money(r.nav_total), time(r.effective_at), <Hash h={r.report_hash} />, st(NAVST, r.status), !next ? '无' : <>{next[0] === me.role ? <b>等你{next[2]}</b> : next[1] + next[2]}{isStale(r) && <><br /><small className="mute">截止日早于上一份报告</small></>}</>, <div className="acts">
      {r.status === 'draft' && !isStale(r) && me.role === 'auditor' && <Act label="签名" title="以审计机构身份签名" url={`/admin/nav/${r.id}/sign`} note="请先下载报告核对。签名覆盖报告哈希、截止日、生效时间和净资产总额。" facts={[['审计期间', r.period], ['净资产总额', money(r.nav_total) + ' 元'], ['报告哈希', <span className="mono">{r.report_hash}</span>]]} done="已签名" />}
      {r.status === 'signed' && !isStale(r) && me.role === 'nav_submitter' && <Act label="提交上链" title="提交净值" url={`/admin/nav/${r.id}/submit`} facts={[['净资产总额', money(r.nav_total) + ' 元']]} done="已提交，等待复核" />}
      {['draft', 'signed'].includes(r.status) && me.role === 'nav_submitter' && <Act kind="ghost" label="作废" title="作废这份草稿" url={`/admin/nav/${r.id}/drop`} done="已作废" />}
      {r.status === 'submitted' && me.role === 'nav_reviewer' && <><Act label="复核通过" title="复核净值" url={`/admin/nav/${r.id}/review`} note="请对照审计报告，独立录入净资产总额。" fields={[{ name: 'navTotal', label: '报告上的净资产总额（元）', type: 'number' }]} body={(v) => ({ ...v, approve: true })} done="复核通过，进入公示期" /><Act kind="ghost" label="驳回" title="驳回净值" url={`/admin/nav/${r.id}/review`} body={() => ({ approve: false })} done="已驳回" /></>}
      {r.status === 'approved' && me.role === 'nav_reviewer' && r.effective_at > m.now && <Act kind="ghost" label="撤回" title="在公示期内撤回" url={`/admin/nav/${r.id}/review`} body={() => ({ approve: false })} done="已撤回" />}</div>]; })} />
    <h2>价格版本</h2><Table empty="首个净值尚未生效" head={['#版本', '生效时间', '#每枚净值', '#最低价', '#最高价']} rows={versions.map((v: any) => [v.version, time(v.ts), nav6(v.navPerToken), money(v.minPrice), money(v.maxPrice)])} /></>;
}

function Rules({ me }: { me: any }) {
  const d = useData('/admin/nav'); if (!d.data) return <Loading d={d} />;
  const { market: m } = d.data, dir = me.role === 'director', { band: next, timing, auditor } = m.scheduled;
  return <><h1>交易规则</h1><p className="lead">规则改动由董事发起，除减资公示期外都要治理多签签署后执行。</p>
    <p className="mute" style={{ marginBottom: 14 }}>价格浮动区间的改动会影响已有挂单：生效后，价格超出新区间的挂单失效，锁定的股权或资金解锁。优先购买权的改动只影响新挂单，减资公示期的改动只影响之后发起的减资。</p>
    <Table empty="" head={['规则', '当前值', '说明', '']} rows={[
      ['价格浮动区间', `±${m.bandBps / 100}%`, next ? `${time(next.at)} 改为 ±${next.bps / 100}%` : `可设 0.01% 至 ${m.maxBandBps / 100}%，收窄在 ${span(m.timing.notice)}后生效，放宽至少 48 小时后生效`, dir && <div className="acts"><Act label="提议修改" title="修改价格浮动区间" url="/admin/proposals" note="生效后，价格超出新区间的已有挂单会失效。" fields={[{ name: 'x', label: '浮动比例（%）', type: 'number', value: String(m.bandBps / 100), hint: `0.01 至 ${m.maxBandBps / 100}，最多两位小数`, check: (v) => !(/^\d+(\.\d{1,2})?$/.test(v.trim()) && Number(v) >= 0.01 && Number(v) * 100 <= m.maxBandBps) && `请填 0.01 至 ${m.maxBandBps / 100}，最多两位小数` }]} body={(v) => ({ kind: 'band', bps: Math.round(Number(v.x) * 100) })} done={proposed} />{next && <Act kind="ghost" label="提议撤销" title="撤销等待生效的更改" url="/admin/proposals" note="须在生效前完成多签签署。撤销后继续使用当前区间。" body={() => ({ kind: 'bandCancel' })} done={proposed} />}</div>],
      ['优先购买权', m.rofr.enabled ? '已开启' : '已关闭', `通知期 ${span(m.rofr.noticePeriod)};超额认购按持股比例分配；只影响新挂单`, dir && <div className="acts"><Act label="提议修改" title="修改优先购买权" url="/admin/proposals" fields={[{ name: 'on', label: '开启优先购买权', type: 'check', value: m.rofr.enabled }, ...spanFields('通知期', m.rofr.noticePeriod, '最长 30 天，正式使用建议 30 天。测试时可以设成几分钟')]} body={(v) => ({ kind: 'rofr', enabled: v.on, noticeSeconds: toSeconds(v) })} done={proposed} /></div>],
      ['减资公示期', span(m.reduceNotice), '公示期满才能提交多签；只影响之后发起的减资', dir && <div className="acts"><Act label="修改" title="修改减资公示期" url="/admin/capital/notice" note="修改立即生效并留下操作记录，不需要多签。已经发起的减资仍按发起时的公示期。" fields={spanFields('公示期', m.reduceNotice, '最长 365 天，正式使用建议不少于 45 天。测试时可以设成几分钟')} body={(v) => ({ seconds: toSeconds(v) })} done="减资公示期已修改" /></div>],
      ['股东人数上限', `${m.maxHolders} 人`, `当前 ${m.holderCount} 人；绝对上限 50 写死在合约里`, dir && <div className="acts"><Act label="提议修改" title="修改股东人数上限" url="/admin/proposals" fields={[{ name: 'max', label: '人数上限', type: 'number', value: String(m.maxHolders), hint: `${m.holderCount} 至 50 之间` }]} body={(v) => ({ kind: 'cap', max: v.max })} done={proposed} /></div>],
      ['交易状态', m.paused ? <Tag c="r">已暂停</Tag> : <Tag c="k">开放</Tag>, '合规官可暂停，恢复须治理多签；暂停期间挂单和通知期停止计时，最多顺延 30 天', <div className="acts">{me.role === 'compliance' && !m.paused && <Act kind="danger" label="暂停交易" title="暂停全部交易" url="/admin/trading/pause" note="暂停期间仍可撤单和领取分红。未结束的挂单和优先购买通知期停止计时，每张最多顺延 30 天。" fields={[{ name: 'reason', label: '暂停原因' }]} done="交易已暂停" />}{dir && m.paused && <Act label="提议恢复" title="恢复交易" url="/admin/proposals" body={() => ({ kind: 'resumeTrading' })} done={proposed} />}</div>],
      ['资金结算', m.halted ? <Tag c="r">已暂停</Tag> : <Tag c="k">正常</Tag>, '对账发现凭证多于托管余额时自动暂停', dir && m.halted && <div className="acts"><Act label="提议恢复" title="恢复资金结算" url="/admin/proposals" body={() => ({ kind: 'resumeCash' })} done={proposed} /></div>],
      ['结算货币', currencyName(m.currency), '合约部署时写定，不能修改；换币种要重新部署整套合约', ''],
      ['净值有效期', span(m.timing.validity), timing ? `${time(timing.at)} 改为 ${span(timing.validity)}` : '过期后停止股东间成交', ''],
      ['净值公示期', span(m.timing.notice), timing ? `${time(timing.at)} 改为 ${span(timing.notice)}` : '改动须治理多签批准，48 小时后生效', ''],
      ['审计签名人', <Hash h={d.data.auditor} />, auditor ? <>{time(auditor.at)} 改为 <Hash h={auditor.address} /></> : '改动须治理多签批准，48 小时后生效', ''],
    ]} /></>;
}

function Orders() {
  const d = useData('/admin/orders'); if (!d.data) return <Loading d={d} />;
  const { market: m, orders, trades } = d.data, live = orders.filter((o: any) => ['open', 'rofr'].includes(o.status));
  return <><h1>{live.length} 笔有效挂单</h1>{blocked(m) && <div className="note">{blocked(m)}。</div>}<PriceScale m={m} ticks={live.map((o: any) => ({ price: o.price, tip: `挂单 ${o.id}` }))} />
    <h2>全部挂单</h2><Table empty="还没有挂单" head={['挂单', '类型', '创建时间', '挂单人', '指定对方', '#总量', '#剩余', '#单价（元）', '状态', '截止']} rows={orders.map((o: any) => [<>#{o.id}{o.bidId > 0 && <span className="mute"> 响应买单 #{o.bidId}</span>}</>, <Side v={o.side} />, time(o.createdAt), o.makerName, o.buyerName ?? '公开', int(o.amount), int(o.remaining), money(o.price), <>{st(ORDER, o.status)} {!['open', 'rofr'].includes(o.status) && !o.closedOnChain && <Tag c="y">待解锁</Tag>}</>, time(o.status === 'rofr' ? o.rofrEndsAt : o.expiresAt)])} />
    <h2>成交</h2><Trades list={trades} /></>;
}

/** 出金的收款账号。payee 为空表示股东还没有已核对的账号；公司出金没有这一项 */
const payee = (w: any) => w.payee ? <>{w.payee.name}<br />{w.payee.bank}<br /><span className="mono">{w.payee.number}</span></> : w.payee === null ? <Tag c="r">{w.paid ? '付款时没有已核对的账号' : '没有已核对的账号'}</Tag> : '';

function Cash({ me }: { me: any }) {
  const d = useData('/admin/cash'); if (!d.data) return <Loading d={d} />;
  const x = d.data, tr = me.role === 'treasurer', rv = me.role === 'treasury_reviewer';
  const amt: FieldDef = { name: 'amount', label: '金额（元）', type: 'number' }, ref: FieldDef = { name: 'bankRef', label: '银行流水号' };
  // 与后端 normName 的比对口径一致
  const norm = (n: string) => n.normalize('NFKC').replace(/\s+/g, '').toLowerCase(), payerIs = (name: string) => (v: string) => norm(v) !== norm(name) && `与实名「${name}」不一致，不能入账。请核对银行流水`;
  const entry = (r: any, was: string): FieldDef[] => [{ ...amt, hint: `${was} ${money(r.amount)}` }, { name: 'payer', label: '流水上的付款户名', hint: `${was} ${r.payer}`, check: payerIs(r.realName) }, { ...ref, hint: `${was} ${r.bankRef}` }];
  return <><h1>入金与出金</h1><p className="lead">入金由出纳确认到账，再由另一人对照银行流水独立录入一次，一致才入账。</p>
    {x.halted && <div className="note bad">资金结算已暂停。请先查清差额，再由治理多签恢复。</div>}
    {me.role === 'reconciler' && x.withdrawals.some((w: any) => w.status === 'pending' && w.paid) && <div className="note">有出金已在银行付款，但还没有核对完成。请等资金复核人处理后再对账，否则凭证会多于托管余额，触发暂停。</div>}
    <Figs items={[['凭证总量', money(x.vouchers) + ' 元'], ['公司账户余额', money(x.companyBalance) + ' 元'], ['最近对账', x.lastReconciledAt ? time(x.lastReconciledAt) : '还没有']]} />
    <div className="acts">{tr && <Act small={false} label="录入公司款项" title="录入公司打入托管账户的款项" url="/admin/deposits" pin={false} note="用于分红注资、回购和减资付款。录入后同样要核对到账和第二人复核。" fields={[amt, { name: 'payer', label: '付款户名', hint: '须与公司名称一致', check: payerIs(x.companyName) }, ref]} done="已录入，请核对到账" />}
      {me.role === 'reconciler' && <Act small={false} label="提交对账" title="提交对账结果" url="/admin/reconcile" note="凭证总量大于托管余额时，系统会自动暂停结算。" facts={[['凭证总量', money(x.vouchers) + ' 元']]} fields={[{ name: 'custodyBalance', label: '托管账户余额（元）', type: 'number' }, { name: 'statementHash', label: '银行对账单', type: 'file' }]} done="对账结果已上链" />}
      {me.role === 'director' && <Act small={false} label="提议公司出金" title="提议公司出金" url="/admin/proposals" note="把公司账户里的钱（例如增资认购款）转回公司自己的银行账户。多签执行后，由出纳付款、复核人核对。" fields={[{ ...amt, hint: `公司账户余额 ${money(x.companyBalance)} 元` }, { name: 'purpose', label: '用途' }]} body={(v) => ({ ...v, kind: 'companyWithdraw' })} done={proposed} />}</div>
    <h2>入金</h2><Table empty="没有入金记录" head={['时间', '账户', '#金额（元）', '付款户名', '银行流水号', '状态', '']} rows={x.deposits.map((r: any) => [time(r.createdAt), r.name, r.amount === null ? '请独立录入' : money(r.amount), r.payer, r.bankRef ?? '请独立录入', st(DEP, r.status), <div className="acts">
      {tr && r.status === 'declared' && <><Act label="确认到账" title={`确认 ${r.name} 的入金到账`} url={`/admin/deposits/${r.id}/propose`} note="以银行流水为准填写，不要照抄申报内容。" fields={entry(r, '申报')} done="已录入，等待第二人复核" /><Act kind="ghost" label="退回" title="退回这笔申报" url={`/admin/deposits/${r.id}/drop`} fields={[{ name: 'reason', label: '原因', hint: '股东会看到' }]} done="已退回" /></>}
      {tr && r.status === 'rejected' && <><Act label="重新录入" title={`重新录入 ${r.name} 的入金`} url={`/admin/deposits/${r.id}/propose`} note={`驳回原因：${r.note ?? '未填写'}。请对照银行流水更正，流水号可以和上次相同。`} fields={entry(r, '上次录入')} done="已重新录入，等待第二人复核" /><Act kind="ghost" label="退回" title="退回这笔申报" url={`/admin/deposits/${r.id}/drop`} note="退回后不能再重新录入，需要重新申报。" fields={[{ name: 'reason', label: '原因', hint: '股东会看到' }]} done="已退回" /></>}
      {rv && r.status === 'proposed' && <><Act label="复核入账" title={`复核 ${r.name} 的入金`} url={`/admin/deposits/${r.id}/confirm`} note="请打开银行流水，独立录入金额和流水号。与出纳录入的不一致时不会入账。" fields={[amt, ref]} done="已入账" /><Act kind="ghost" label="驳回" title="驳回这笔入金" url={`/admin/deposits/${r.id}/reject`} fields={[{ name: 'reason', label: '原因', hint: '股东会看到' }]} done="已驳回" /></>}
      {me.role === 'director' && r.status === 'confirmed' && <Act kind="ghost" label="提议撤销" title="撤销已入账的入金" url="/admin/proposals" note="仅在银行退票或撤销付款时使用。已用掉的部分会记为欠款，并停用该账户。" body={() => ({ kind: 'reverseDeposit', id: r.id })} done={proposed} />}</div>])} />
    <h2>出金</h2><Table empty="没有出金申请" head={['时间', '股东', '#金额（元）', ...(tr || rv ? ['收款账号'] : []), '状态', '']} rows={x.withdrawals.map((w: any) => [time(w.ts), w.name, money(w.amount), ...(tr || rv ? [payee(w)] : []), w.status === 'pending' ? <Tag c="y">{w.paid ? '已付款，待核对' : '待付款'}</Tag> : w.status === 'completed' ? <Tag c="k">已完成</Tag> : <Tag c="r">付款失败</Tag>, <div className="acts">
      {tr && w.status === 'pending' && !w.paid && <Act label="登记付款" title={`登记向 ${w.name} 付款`} url={`/admin/withdrawals/${w.id}/paid`} note="请先在银行完成付款，只能付到账户本人（股东或公司）的实名账户。" facts={[['金额', money(w.amount) + ' 元'], ...(w.payee !== undefined ? [['收款账号', payee(w)] as [string, any]] : [])]} fields={[ref]} body={(v) => ({ ...v, ...(w.payee !== undefined ? { payeeId: w.payee?.id ?? null } : {}) })} done="已登记，等待核对" />}
      {rv && w.status === 'pending' && w.paid && <Act label="核对完成" title="核对付款并销毁凭证" url={`/admin/withdrawals/${w.id}/complete`} facts={[['金额', money(w.amount) + ' 元'], ...(w.payee !== undefined ? [['应付到', payee(w)] as [string, any]] : [])]} fields={[{ ...ref, label: '银行流水上的付款流水号' }]} done="出金完成，凭证已销毁" />}
      {rv && w.status === 'pending' && <Act kind="ghost" label="付款失败" title="登记付款失败" url={`/admin/withdrawals/${w.id}/fail`} note="锁定的金额会退回股东的可用资金。请先确认银行没有付出这笔款。" done="已退回" />}</div>])} />
    {x.debts.length > 0 && <><h2>欠款</h2><Table empty="" head={['股东', '#欠款（元）', '']} rows={x.debts.map((r: any) => [r.name, money(r.debt), me.role === 'director' && <div className="acts"><Act label="提议清理" title={`清理 ${r.name} 的欠款`} url="/admin/proposals" fields={[{ ...amt, value: money(r.debt).replaceAll(',', '') }, RES]} body={(v) => ({ ...v, kind: 'clearDebt', account: r.account })} done={proposed} /></div>])} /></>}
    <h2>对账记录</h2><Table empty="还没有对账" head={['时间', '#托管余额（元）', '#凭证总量（元）', '结果', '对账单']} rows={x.reconciliations.map((r: any) => [time(r.ts), money(r.custodyBalance), money(r.voucherSupply), r.halted ? <Tag c="r">凭证多于余额，已暂停</Tag> : <Tag c="k">相符</Tag>, <Hash h={r.statementHash} />])} /></>;
}

function Dividends({ me }: { me: any }) {
  const d = useData('/admin/dividends'); const [open, setOpen] = useState(0); if (!d.data) return <Loading d={d} />;
  const { list, companyBalance, carry } = d.data, tr = me.role === 'treasurer', dir = me.role === 'director', cur = list.find((x: any) => x.id === open);
  return <><h1>分红</h1><p className="lead">多签批准金额和基准时点，到时自动快照并除息，出纳注资后开放领取。</p>
    <Figs items={[['公司账户余额', money(companyBalance) + ' 元', '注资从这里划出'], ['上次余数', money(carry) + ' 元', '抵减下一次注资']]} />
    {dir && <Act small={false} label="提议分红" title="提议分红" url="/admin/proposals" note="请给多签签署留出时间：执行时基准时点必须仍在未来。" fields={[{ name: 'name', label: '名称', hint: '例如 2026 年度分红' }, { name: 'total', label: '分红总额（元，税前）', type: 'number' }, { name: 'at', label: '基准时点', type: 'datetime-local', value: toLocal(Math.floor(Date.now() / 1000) + 86400) }, RES]} body={(v) => ({ kind: 'dividend', name: v.name, total: v.total, recordAt: toTs(v.at), evidenceHash: v.evidenceHash })} done={proposed} />}
    <h2>分红记录</h2><Table empty="还没有分红" head={['名称', '基准时点', '#总额（元）', '#已发（元）', '状态', '']} rows={list.map((x: any) => [x.name, time(x.recordAt), money(x.total), money(x.paid), st(DIST, x.status), <div className="acts">
      {tr && x.status === 'finalized' && <Act label="注资" title={`为 ${x.name} 注资`} url={`/admin/dividends/${x.id}/fund`} facts={[['批准总额', money(x.total) + ' 元'], ['上次余数抵减', money(carry) + ' 元'], ['公司账户余额', money(companyBalance) + ' 元']]} done="已注资，开放领取" />}
      {tr && x.status === 'open' && x.holders.some((h: any) => !h.claimed && h.amount !== '0') && <Act label="批量派发" title={`派发 ${x.name}`} url={`/admin/dividends/${x.id}/pay`} note="向所有未领取的股东派发。冻结账户会被跳过，解冻后仍可领取。" done="已派发" />}
      {dir && ['approved', 'finalized'].includes(x.status) && <Act kind="ghost" label="提议取消" title={`取消 ${x.name}`} url="/admin/proposals" note="注资前可以取消，净值会恢复；已失效的挂单不恢复。" body={() => ({ kind: 'dividendCancel', id: x.id })} done={proposed} />}
      {x.holders.length > 0 && <button className="b sm ghost" onClick={() => setOpen(open === x.id ? 0 : x.id)}>{open === x.id ? '收起明细' : '明细'}</button>}</div>])} />
    {cur && <><h2>{cur.name}明细</h2><Table empty="" head={['股东', '#快照持股', '#应得（元）', '状态']} rows={cur.holders.map((h: any) => [h.name, int(h.shares), money(h.amount), h.claimed ? <Tag>已领取</Tag> : <Tag c="y">未领取</Tag>])} /></>}</>;
}

function Cases({ me }: { me: any }) {
  const d = useData('/admin/cases'), inv = useData<any[]>('/admin/investors'); if (!d.data || !inv.data) return <Loading d={d.error ? d : inv} />;
  const comp = me.role === 'compliance', opts = inv.data.filter((r) => r.status === 'approved').map((r) => [String(r.id), `${r.memberNo} ${r.name}`] as [string, string]);
  const who = (label = '股东', name = 'investor'): FieldDef => ({ name, label, type: 'select', options: opts }), n = (label = '数量（枚）', optional = false): FieldDef => ({ name: 'amount', label, type: 'number', optional });
  const open = '案件已发起。请提交治理提案，由多签批准';
  return <><h1>冻结与特殊事项</h1><p className="lead">冻结由合规官提交，审计机构复核通过后才生效，之前不影响股东。解冻、换钱包、特殊划转和质押都要治理多签批准，而且不能突破白名单和名额限制。</p>
    {comp && opts.length > 0 && <div className="acts"><Act kind="danger" label="冻结" title="冻结股东" url="/admin/cases/freeze" note="提交后不会立即冻结。审计机构复核通过时才生效，并撤销该股东的全部挂单。" fields={[who(), { ...n('冻结数量（枚）', true), hint: '不填表示冻结整个账户' }, EV]} submit="提交复核" done="已提交，等待审计机构复核" />
      <Act kind="ghost" label="解冻" title="发起解冻" url="/admin/cases" fields={[who(), { name: 'scope', label: '解冻范围', type: 'select', options: [['account', '解除整户冻结'], ['amount', '减少按数量冻结的股数']] }, { ...n('解冻后仍冻结的数量（枚）', true), hint: '只用于按数量冻结；不填表示全部解冻' }, EV]} body={(v) => ({ ...v, kind: 'unfreeze' })} done={open} />
      <Act kind="ghost" label="特殊划转" title="发起特殊划转" url="/admin/cases" note="用于继承、司法划转和赠与。多名受让人可在下面填第二位。" fields={[who('转出方'), who('受让方', 'to1'), { name: 'n1', label: '数量（枚）', type: 'number' }, { name: 'to2', label: '第二位受让方', type: 'select', options: [['', '无'], ...opts] , optional: true }, { name: 'n2', label: '第二位数量（枚）', type: 'number', optional: true }, EV]} body={(v) => ({ kind: 'transfer', investor: v.investor, evidenceHash: v.evidenceHash, to: [{ investor: v.to1, amount: v.n1 }, ...(v.to2 ? [{ investor: v.to2, amount: v.n2 }] : [])] })} done={open} />
      <Act kind="ghost" label="质押登记" title="发起质押登记" url="/admin/cases" fields={[who('出质人'), n(), { name: 'pledgee', label: '质权人' }, EV]} body={(v) => ({ ...v, kind: 'pledge' })} done={open} />
      <Act kind="ghost" label="解除质押" title="发起解除质押" url="/admin/cases" fields={[{ name: 'pledgeId', label: '质押编号', hint: '即登记时的案件编号' }, n(), { ...EV, label: '质权人同意书' }]} body={(v) => ({ ...v, kind: 'release' })} done={open} /></div>}
    <h2>冻结与限制资格</h2><Table empty="没有申请" head={['提交时间', '股东', '内容', '依据', '提交人', '状态', '']} rows={d.data.reviews.map((f: any) => [time(f.ts), f.name, f.scope, <Hash h={f.evidenceHash} />, f.submittedBy,
      <>{st(REVIEW, f.withdrawn ? 'withdrawn' : f.status)}{f.closedAt && <p className="mute">{f.closedBy}，{time(f.closedAt)}</p>}{f.reason && <p className="mute">原因：{f.reason}</p>}{f.status === 'proposed' && <p className="mute">{time(f.expiresAt)} 前未复核即作废</p>}</>,
      f.status !== 'proposed' ? '' : <div className="acts">{me.role === 'auditor' && <><Act kind="danger" label="批准" title={`批准：${f.name} ${f.scope}`} url={`/admin/cases/${f.id}/review`} note="批准后立即生效。请先下载依据文件，独立核对事实和法律依据。" facts={[['股东', f.name], ['内容', f.scope], ['依据文件', <Hash h={f.evidenceHash} />]]} body={() => ({ approve: true })} submit="批准并生效" done="已批准，已生效" />
        <Act kind="ghost" label="驳回" title={`驳回：${f.name} ${f.scope}`} url={`/admin/cases/${f.id}/review`} fields={[{ name: 'reason', label: '驳回原因' }]} body={(v) => ({ approve: false, reason: v.reason })} done="已驳回，股东不受影响" /></>}{comp && <Act kind="ghost" label="撤回" title="撤回申请" url={`/admin/cases/${f.id}/reject`} done="已撤回" />}</div>])} />
    <h2>换钱包申请</h2><Table empty="没有申请" head={['时间', '股东', '原因', '新钱包', '状态', '']} rows={d.data.requests.map((r: any) => [time(r.createdAt), r.memberNo, r.reason, <span className="mono">{short(r.newWallet)}</span>, ({ requested: <Tag c="y">待处理</Tag>, proposed: <Tag c="y">待多签</Tag>, done: <Tag c="k">已完成</Tag>, expired: <><Tag c="r">案件已过期</Tag><p className="mute">旧钱包仍停用，驳回后恢复</p></>, rejected: <Tag c="r">已驳回</Tag> } as any)[r.status], comp && r.status === 'expired' ? <div className="acts"><Act kind="danger" label="驳回" title={`驳回 ${r.memberNo} 的换钱包案件`} url={`/admin/cases/${r.caseId}/reject`} note="这份案件已过期，不能再执行。驳回后旧钱包立即恢复使用，持股不变。仍要更换时，请股东重新申请。" done="已驳回，旧钱包已恢复使用" /></div> : comp && r.status === 'requested' ? <div className="acts"><Act label="核实并发起" title={`为 ${r.memberNo} 更换钱包`} url="/admin/cases" note="发起后旧钱包立即停用，挂单撤销。请先核实本人身份。" fields={[EV]} body={(v) => ({ ...v, kind: 'replace', requestId: r.id })} done={open} /></div> : ''])} />
    <h2>案件</h2><Table empty="没有案件" head={['时间', '类型', '案件编号', '依据', '有效期至', '状态', '']} rows={d.data.cases.map((c: any) => [time(c.ts), c.kind, <span className="mono" title={c.id}>{c.kind === '质押登记' ? c.id : short(c.id)}</span>, <Hash h={c.evidenceHash} />, time(c.expiresAt), st(CASE, c.status), <div className="acts">{c.status === 'proposed' && !c.proposalId && ['compliance', 'director'].includes(me.role) && <Act label="提交多签" title="提交治理提案" url="/admin/proposals" body={() => ({ kind: 'case', caseId: c.id })} done={proposed} />}{(c.status === 'proposed' || c.status === 'expired' && c.kind === '更换钱包') && comp && <Act kind="ghost" label="驳回" title="驳回案件" url={`/admin/cases/${c.id}/reject`} done="已驳回" />}</div>])} /></>;
}

function Governance({ me }: { me: any }) {
  const d = useData('/admin/proposals'); if (!d.data) return <Loading d={d} />;
  const { items, threshold, owners } = d.data, live = items.filter((p: any) => p.status === 'open' || p.status === 'executing');
  const PS: Record<string, M> = { open: ['签署中', 'y'], executing: ['执行中', 'y'], executed: ['已执行', 'k'], cancelled: ['已撤回', ''] };
  const cols = (p: any) => [`#${p.id}`, <><b>{p.title}</b>{p.detail?.lines?.length > 0 && <details><summary>逐人明细</summary>{p.detail.lines.map((l: string) => <div key={l} className="mute">{l}</div>)}</details>}{p.stale && <p className="mute">另一份提案先执行了，原签名作废，请重新签署。</p>}{p.error && <p className="mute">上次执行失败：{p.error}</p>}</>, p.by, p.evidenceHash ? <Hash h={p.evidenceHash} /> : '无', p.signed.length ? p.signed.join('、') : '还没有', st(PS, p.status)];
  return <><h1>{live.length ? `${live.length} 份提案等待签署` : '没有待签署的提案'}</h1><p className="lead">{owners} 名签名人中 {threshold} 人签署后自动执行。请逐份核对内容再签。</p>
    <Table empty="没有签署中的提案" head={['编号', '内容', '发起人', '文件', '已签署', '状态', '']} rows={live.map((p: any) => [...cols(p), <div className="acts">{me.role === 'director' && !p.mine && <Act label="签署" title="签署提案" url={`/admin/proposals/${p.id}/sign`} facts={[['内容', p.title], ['已签署', `${p.signed.length} / ${threshold}`]]} done={(r) => r.executed ? '签名已满，提案已执行' : `已签署，${r.signed} / ${r.threshold}`} />}{p.by === me.displayName && <Act kind="ghost" label="撤回" title="撤回提案" url={`/admin/proposals/${p.id}/cancel`} done="已撤回" />}</div>])} />
    <h2>历史提案</h2><Table empty="还没有历史提案" head={['编号', '内容', '发起人', '文件', '签署人', '状态']} rows={items.filter((p: any) => !live.includes(p)).map(cols)} /></>;
}

function Logs() {
  const d = useData('/admin/events', 15000); if (!d.data) return <Loading d={d} />;
  return <><h1>日志</h1><p><a className="b ghost" href="/api/admin/events.csv">导出全部链上事件</a></p>
    <h2>链上事件（最近 100 条）</h2><Table empty="还没有事件" head={['#区块', '时间', '合约', '事件', '参数', '交易哈希']} rows={d.data.chain.map((e: any) => [e.block, time(e.ts), e.contract, e.name, <span className="mono">{Object.entries(e.args).map(([k, v]) => `${k}: ${typeof v === 'string' && v.length > 20 ? short(v) : v}`).join(',')}</span>, <span className="mono" title={e.tx_hash}>{short(e.tx_hash)}</span>])} />
    <h2>操作记录（最近 100 条）</h2><Table empty="还没有操作" head={['时间', '操作人', '操作']} rows={d.data.audit.map((a: any) => [time(a.created_at), a.who ?? '系统', a.action])} />
    <h2>被拒绝的交易</h2><Table empty="没有失败的交易" head={['时间', '操作人', '合约调用', '原因']} rows={d.data.failed.map((t: any) => [time(t.created_at), t.who ?? '定时任务', <span className="mono">{t.contract}.{t.fn}</span>, t.error])} /></>;
}

mount(<Shell side="admin" title="管理后台" tabs={(me) => !me.live ? [['init', '系统初始化'], ['investors', '准入与股东'], ['nav', '净值更新'], ['governance', '治理提案'], ['logs', '日志']] : ([['home', '待办与概览'], ['investors', '准入与股东'], ['register', '股东名册'], ['nav', '净值更新'], ['rules', '交易规则'], ['orders', '挂单与成交'], ['cash', '入金与出金'], ['dividends', '分红'], ['meetings', '股东会'], ['capital', '股本变动'], ['cases', '冻结与特殊事项'], ['governance', '治理提案'], ...(me.setup ? [['init', '初始化记录']] : []), ['logs', '日志']] as [string, string][]).filter(([k]) => k !== 'cash' || !['auditor', 'nav_submitter', 'nav_reviewer'].includes(me.role))}
  pages={(p, me, go) => p === 'init' ? <AdminSetup me={me} go={go} /> : p === 'home' ? <Overview me={me} go={go} /> : p === 'investors' ? <Investors me={me} /> : p === 'register' ? <Register /> : p === 'nav' ? <Nav me={me} /> : p === 'rules' ? <Rules me={me} /> : p === 'orders' ? <Orders /> : p === 'cash' ? <Cash me={me} /> : p === 'dividends' ? <Dividends me={me} /> : p === 'meetings' ? <AdminMeeting me={me} /> : p === 'capital' ? <AdminCapital me={me} /> : p === 'cases' ? <Cases me={me} /> : p === 'governance' ? <Governance me={me} /> : <Logs />} />);
