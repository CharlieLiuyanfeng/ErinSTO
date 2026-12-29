import { useState } from 'react';
import { Act, blocked, Facts, Figs, int, Loading, money, nav6, NAV_STATE, plain, short, span, Table, Tag, time, toLocal, toTs, useData, type FieldDef } from './ui.tsx';

type M = [string, string];
const KIND: Record<string, string> = { issue: '增资', buyback: '回购', reduce: '减资' };
const ITEM: Record<string, M> = { invited: ['待答复', 'y'], accepted: ['已同意', 'k'], declined: ['不参与', ''], preview: ['试算', ''] };
const whole = (v: any): bigint | null => (/^\d+$/.test(String(v ?? '').trim()) && BigInt(v) > 0n ? BigInt(v) : null);
const Hash = ({ h, label }: { h: string; label?: string }) => <a className={label ? 'b sm ghost' : 'mono'} title={h} href={'/api/docs/' + h} download>{label ?? short(h)}</a>;
const nextWeek = () => toLocal(Math.floor(Date.now() / 1000) + 7 * 86400);

// ---------- 管理后台 ----------
export function AdminCapital({ me }: { me: any }) {
  const d = useData('/admin/capital'); const [open, setOpen] = useState(0); if (!d.data) return <Loading d={d} />;
  const { market: m, companyBalance, list, resolutions, deployed } = d.data, dir = me.role === 'director', nav = m.price && m.price.navPerToken, cur = list.find((x: any) => x.id === open);
  const closes: FieldDef = { name: 'closesAt', label: '答复截止时间', type: 'datetime-local', value: nextWeek(), hint: '全部答复后可以提前提交多签' };
  const st = (x: any): M => x.status === 'executed' ? ['已完成', 'k'] : x.status === 'cancelled' ? ['已取消', ''] : x.status === 'voting' ? ['多签签署中', 'y'] : x.problem ? ['不能执行', 'r'] : x.waiting ? [x.kind === 'reduce' ? '公示中' : '等待答复', 'y'] : x.shares === '0' ? ['无人同意', ''] : ['可提交多签', 'y'];
  return <><h1>股本变动</h1><p className="lead">增资、回购和减资先由股东会通过，再由董事按决议发起，治理多签批准后执行。对象、数量和价格以决议为准，一份决议只能执行一次。收付款、股数变化和净值重算在同一笔链上交易里完成。</p>
    <div className="note"><span>减资公告和债权人通知须在系统外办理，系统只负责公示计时：发起减资后公示 {span(m.reduceNotice)}，期满才能提交多签。公示期可在「交易规则」修改。</span></div>
    {m.navState !== 1 && <div className="note">{NAV_STATE[m.navState]}。{m.navState === 4 ? '回购价按决议执行，不受区间约束。' : '净值恢复有效前不能执行回购。'}</div>}
    <Figs items={[['总股本', int(m.supply) + ' 枚'], ['参考净值', nav ? nav6(nav) + ' 元' : '暂无'], ['公司账户余额', money(companyBalance) + ' 元', '回购款和减资款从这里付，认购款收到这里'], ['持有人数', `${m.holderCount} / ${m.maxHolders}`]]} />
    {!deployed ? <div className="note"><span>当前部署的是旧版合约，没有股东会功能。重新部署合约后才能发起增资、回购和减资。</span></div> : <><h2>待执行的股东会决议</h2>
      <Table empty="没有待执行的决议。增资、回购和减资请先到「股东会」召集会议表决" head={['决议', '类型', '内容', '通过时间', '']} rows={resolutions.map((r: any) => [r.title, KIND[r.kind], <>{r.terms.map((t: string) => <div key={t}>{t}</div>)}</>, time(r.decidedAt), <div className="acts"><Hash h={r.decisionHash} label="决议文件" />
        {dir && <Act label={r.kind === 'reduce' ? '发起并公示' : r.kind === 'issue' ? '发出认购邀请' : '发出回购邀请'} title={`执行决议「${r.title}」`} url="/admin/capital" pin={false} fields={r.kind === 'reduce' ? [] : [closes]} facts={r.terms.map((t: string, i: number) => [i ? '' : '决议内容', t] as M).concat(r.kind === 'reduce' ? [['公示期', span(m.reduceNotice)]] : [])}
          note={r.kind === 'reduce' ? '公示期从现在起算，请先在报纸或国家企业信用信息公示系统公告。所有股东按持股比例注销，不需要逐个同意。执行时撤销全部挂单，退款进入股东的可用资金。' : r.kind === 'issue' ? '认购人在门户确认后，由董事提交多签，可以少认。执行时从认购人的可用资金扣款；任何一人资金不足，整批都不执行。' : '股东本人在门户签名同意后才能提交多签。回购的股权立即注销，公司不持有。'}
          body={(v) => ({ resolutionId: r.resolutionId, ...(v.closesAt ? { closesAt: toTs(v.closesAt) } : {}) })} done={r.kind === 'reduce' ? '已发起，公示期满后可提交多签' : '已发出，等待答复'} />}</div>])} /></>}
    <h2>记录</h2><Table empty="还没有增资、回购或减资" head={['名称', '类型', '#股数（枚）', '#单价（元）', '#金额（元）', '答复或公示截止', '状态', '']} rows={list.map((x: any) => [x.name, KIND[x.kind], x.kind !== 'reduce' && x.shares !== x.planned ? <>{int(x.shares)}<small className="mute"> / 计划 {int(x.planned)}</small></> : int(x.shares), money(x.price), money(x.amount), x.closesAt ? time(x.closesAt) : '不需要', <Tag c={st(x)[1]}>{st(x)[0]}</Tag>, <div className="acts">
      {dir && x.status === 'open' && !x.waiting && !x.problem && x.shares !== '0' && <Act label="提交多签" title={`提交${KIND[x.kind]}「${x.name}」`} url={`/admin/capital/${x.id}/submit`} note={x.kind === 'reduce' ? '提交后按当前名册固定每人的注销数。签署期间如果有人买卖，需要撤回重新提交。' : '提交后股东不能再改答复，没有答复的视为不参与。'}
        facts={[['股数', int(x.shares) + ' 枚'], [x.kind === 'issue' ? '收取认购款' : '公司付款', money(x.amount) + ' 元'], ['执行后的每枚净值', x.navAfter ? nav6(x.navAfter) + ' 元' : '暂无']]} done="已提交，请到「治理提案」签署" />}
      {dir && x.status === 'open' && <Act kind="ghost" label="取消" title={`取消${KIND[x.kind]}「${x.name}」`} url={`/admin/capital/${x.id}/cancel`} pin={false} submit="确认取消" note="取消后，股东已经给出的同意一并作废。股东会决议仍然有效，可以重新发起。" done="已取消" />}
      <button className="b sm ghost" aria-expanded={open === x.id} onClick={() => setOpen(open === x.id ? 0 : x.id)}>{open === x.id ? '收起明细' : '明细'}</button></div>])} />
    {cur && <><h2>{cur.name}明细</h2>{cur.problem && <div className="note bad">{cur.problem}</div>}
      <Facts items={[['决议文件', <Hash h={cur.resolutionHash} />], ...(cur.notice ? [['公示期', `${span(cur.notice)}，${time(cur.closesAt)} 截止`] as [string, any]] : []), ...(cur.navAfter ? [['执行后的每枚净值', nav6(cur.navAfter) + ' 元'] as [string, any]] : []), ...(cur.tx ? [['完成时间', time(cur.executedAt)] as [string, any], ['交易哈希', <span className="mono">{cur.tx}</span>] as [string, any]] : [])]} />
      <Table empty="没有明细" head={['股东', ...(cur.kind === 'reduce' ? [] : ['#邀请股数']), cur.kind === 'reduce' ? '#注销股数' : '#同意股数', cur.kind === 'issue' ? '#应付（元）' : '#应收（元）', ...(cur.kind === 'reduce' ? [] : ['答复'])]} rows={cur.items.map((i: any) => [i.name, ...(cur.kind === 'reduce' ? [] : [int(i.offered)]), i.shares === null ? '无' : int(i.shares), i.shares === null ? '无' : money(i.amount), ...(cur.kind === 'reduce' ? [] : [<><Tag c={ITEM[i.status][1]}>{ITEM[i.status][0]}</Tag> {i.short && <Tag c="r">可用资金不足</Tag>}</>])])} /></>}</>;
}

// ---------- 股东门户 ----------
export function PortalCapital() {
  const d = useData('/portal/capital'); if (!d.data) return <Loading d={d} />;
  const { market: m, cash, list, notices } = d.data, live = (x: any) => x.status === 'open' && x.closesAt > m.now, wait = list.filter((x: any) => live(x) && x.myStatus === 'invited').length;
  const st = (x: any): M => x.status === 'executed' ? (x.myStatus === 'accepted' ? ['已完成', 'k'] : ['未参与', '']) : x.status === 'cancelled' ? ['公司已取消', ''] : x.status === 'voting' ? (x.myStatus === 'accepted' ? ['等待董事签署', 'y'] : ['未参与', '']) : x.myStatus === 'accepted' ? ['已同意', 'k'] : x.myStatus === 'declined' ? ['不参与', ''] : live(x) ? ['待你答复', 'y'] : ['已截止', ''];
  return <><h1>{wait ? `有 ${wait} 项邀请等你答复` : '增资、回购与减资'}</h1><p className="lead">增资和回购由你自己决定是否参与。减资按持股比例适用于全体股东，不需要答复。</p>
    {blocked(m) && <div className="note">{blocked(m)}。</div>}
    {notices.length > 0 && <><h2>减资公示</h2><Table empty="" head={['名称', '#减资总股数（枚）', '#每枚退款（元）', '公示截止', '状态', '']} rows={notices.map((x: any) => [x.name, int(x.shares), money(x.price), time(x.closesAt), <Tag c="y">{x.closesAt > m.now ? '公示中' : '公示期满，等待董事提交'}</Tag>, <Hash h={x.resolutionHash} label="决议文件" />])} />
      <p className="mute">全体股东按持股比例注销并收到退款。每人的具体股数在公示期满、提交多签时按当时的名册确定。</p><h2>与你有关的事项</h2></>}
    <Table empty="目前没有与你有关的事项" head={['名称', '类型', '#股数（枚）', '#单价（元）', '#金额（元）', '答复截止', '状态', '']} rows={list.map((x: any) => { const n = x.myStatus === 'accepted' ? x.shares : x.offered, total = BigInt(n) * BigInt(x.price);
      return [x.name, KIND[x.kind], int(n), money(x.price), <>{x.kind === 'issue' ? '付 ' : '收 '}{money(total)}</>, x.kind === 'reduce' ? '不需要' : time(x.closesAt), <Tag c={st(x)[1]}>{st(x)[0]}</Tag>, <div className="acts">
        {live(x) && x.kind === 'issue' && <Act label={x.myStatus === 'accepted' ? '改股数' : '认购'} title={`认购「${x.name}」`} url={`/portal/capital/${x.id}/respond`} submit="确认认购" note="董事签署后，认购款从你的可用资金扣除，股权同时到账。在那之前资金不锁定，请保持余额充足。"
          fields={[{ name: 'shares', label: '认购股数（枚）', type: 'number', value: n, hint: `最多 ${int(x.offered)} 枚，可以少认` }]} facts={(v) => { const k = whole(v.shares); return [['单价', money(x.price) + ' 元'], ['参考净值', m.price ? nav6(m.price.navPerToken) + ' 元' : '暂无'], ['应付', k ? money(k * BigInt(x.price)) + ' 元' : '请输入整数'], ['可用资金', money(cash) + ' 元']]; }}
          body={(v) => ({ ...v, accept: true, price: plain(x.price) })} done="已确认认购，等待董事签署" />}
        {live(x) && x.kind === 'buyback' && x.myStatus !== 'accepted' && <Act label="同意出售" title={`同意公司回购「${x.name}」`} url={`/portal/capital/${x.id}/respond`} submit="签名同意" note="董事签署后，这部分股权注销，回购款同时进入你的可用资金。在那之前请不要挂单出售这部分股权。"
          facts={[['出售股数', int(x.offered) + ' 枚'], ['单价', money(x.price) + ' 元'], ['参考净值', m.price ? nav6(m.price.navPerToken) + ' 元' : '暂无'], ['你将收到', money(total) + ' 元']]} body={() => ({ accept: true, shares: x.offered, price: plain(x.price) })} done="已签名同意，等待董事签署" />}
        {live(x) && x.myStatus !== 'declined' && <Act kind="ghost" label={x.myStatus === 'accepted' ? '撤回同意' : '不参与'} title={x.myStatus === 'accepted' ? `撤回对「${x.name}」的同意` : `不参与「${x.name}」`} url={`/portal/capital/${x.id}/respond`} submit="确认" note="截止时间之前、公司提交签署之前，你还可以改主意。" body={() => ({ accept: false })} done="已记录" />}
        <Hash h={x.resolutionHash} label="决议文件" /></div>]; })} />
    <p className="mute" style={{ marginTop: 12 }}>完成后，收付款会列在「资金」页的资金流水里。</p></>;
}
