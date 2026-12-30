import { PortalSetup } from './setup.tsx';
import { useState } from 'react';
import { keccak256 } from 'viem/utils';
import { PortalCapital } from './capital.tsx';
import { PortalMeeting } from './meeting.tsx';
import { PriceChart } from './chart.tsx';
import { currencyName } from '../../shared/currency.ts';
import { CREDIT_CODE_BAD, idLabel, normId, validCreditCode } from '../../shared/roster.ts';
import { MyKyc } from './kyc.tsx';
import { MyResets } from './resets.tsx';
import { Act, blocked, Facts, Figs, int, Loading, money, mount, nav6, pct, plain, PriceScale, Secrets, Seg, Shell, short, Side, span, Table, Tag, time, toCents, useData } from './ui.tsx';

const ORDER: Record<string, [string, string]> = { rofr: ['优先购买期', 'y'], open: ['开放中', 'k'], filled: ['已成交', ''], cancelled: ['已撤单', ''], expired: ['已到期', ''], expired_band: ['越界失效', 'r'], waiting: ['等待优先购买', 'y'], part: ['部分买到', ''], missed: ['未买到', ''] };
const DEP: Record<string, [string, string]> = { declared: ['待出纳核对', 'y'], proposed: ['待第二人复核', 'y'], confirmed: ['已到账', 'k'], rejected: ['已驳回', 'r'], dropped: ['已退回', 'r'], reversed: ['银行已撤销', 'r'], withdrawn: ['已撤回', ''] };
const st = (m: Record<string, [string, string]>, k: string) => <Tag c={m[k]?.[1]}>{m[k]?.[0] ?? k}</Tag>;

function Home({ go }: { go: (p: string) => void }) {
  const d = useData('/portal/summary'); if (!d.data) return <Loading d={d} />;
  const { market: m, person, position: p, claimable, reason, invites, notices, meetings } = d.data;
  if (!p) return <><h1>{person?.status === 'pending' ? '准入申请正在审核' : person?.status === 'rejected' ? '准入申请未通过' : '先完成准入申请'}</h1>
    <p className="lead">{person?.status === 'pending' ? '合规官审核通过后，就可以入金和买入股权。' : person?.status === 'rejected' ? `原因：${reason}。修改后可以重新提交。` : '通过审核后才能参与交易。未持有股权时不占股东名额。'}</p>
    {person?.status !== 'pending' && <button className="b" onClick={() => go('account')}>填写准入申请</button>}</>;
  const value = m.price ? (BigInt(p.balance) * BigInt(m.price.navPerToken)) / 10000n : null, why = blocked(m);
  return <><h1>你持有 <span className="key">{int(p.balance)} 枚</span>股权，占 {pct(p.balance, m.supply)}</h1>
    {p.frozen && <div className="note bad">账户已冻结，不能交易、出金或领取分红。名额和分红权益保留。冻结由合规官提交、审计机构复核，如有异议请联系公司。</div>}
    {p.cash.debt !== '0' && <div className="note bad">账户有 {money(p.cash.debt)} 元欠款，资金已停用，请联系财务。</div>}
    {why && <div className="note">{why}。</div>}
    {notices > 0 && <div className="note"><span>公司有 {notices} 项减资正在公示。</span><button className="b sm" onClick={() => go('capital')}>去查看</button></div>}
    {meetings?.vote > 0 && <div className="note"><span>有 {meetings.vote} 次股东会正在投票，你还没有投。</span><button className="b sm" onClick={() => go('meetings')}>去投票</button></div>}
    {meetings?.notice > 0 && <div className="note"><span>有 {meetings.notice} 份股东会通知你还没有看。</span><button className="b sm" onClick={() => go('meetings')}>去查看</button></div>}
    {invites > 0 && <div className="note"><span>公司有 {invites} 项增资或回购邀请等你答复。</span><button className="b sm" onClick={() => go('capital')}>去查看</button></div>}
    {claimable !== '0' && <div className="note"><span>有 {money(claimable)} 元分红可以领取。</span><button className="b sm" onClick={() => go('dividends')}>去领取</button></div>}
    <Figs items={[['按参考净值估算', value === null ? '暂无' : money(value) + ' 元', m.price && `每枚 ${nav6(m.price.navPerToken)} 元`], ['可出售', int(p.available) + ' 枚', `挂单锁定 ${int(p.locked)}，质押 ${int(p.pledged)}，冻结 ${int(p.frozenAmount)}`], ['可用资金', money(p.cash.available) + ' 元', `锁定 ${money(p.cash.locked)} 元`], ['股东编号', person.memberNo, person.name]]} />
    <div className="two"><section><h2>允许成交的价格</h2><PriceScale m={m} /></section>
      <section><h2>公司名册</h2><Facts items={[['总股本', int(m.supply) + ' 枚'], ['持有人数', `${m.holderCount} / ${m.maxHolders}`], ['优先购买权', m.rofr.enabled ? `已开启，通知期 ${span(m.rofr.noticePeriod)}` : '已关闭'], ['结算货币', currencyName(m.currency)]]} /></section></div></>;
}

function Nav() {
  const d = useData('/portal/nav'); if (!d.data) return <Loading d={d} />;
  const { market: m, versions, reports } = d.data;
  return <><h1>参考净值与价格区间</h1><p className="lead">参考净值来自定期审计，不是实时估值。成交价必须在净值上下 {m.price ? m.price.bandBps / 100 : m.bandBps / 100}% 以内。</p>
    {blocked(m) && <div className="note">{blocked(m)}。</div>}
    <PriceScale m={m} />
    {m.price && <p className="mute">自 {time(m.price.startedAt)} 起有效，{time(m.price.expiresAt)} 过期。过期后暂停交易，直到新净值生效。</p>}
    {m.scheduled.band && <div className="note">浮动比例将在 {time(m.scheduled.band.at)} 改为 ±{m.scheduled.band.bps / 100}%，越界的挂单会失效。</div>}
    {m.scheduled.timing && <div className="note">净值公示期将在 {time(m.scheduled.timing.at)} 改为 {span(m.scheduled.timing.notice)}，有效期改为 {span(m.scheduled.timing.validity)}。</div>}
    {m.scheduled.auditor && <div className="note">审计签名人将在 {time(m.scheduled.auditor.at)} 更换。</div>}
    <h2>审计报告</h2><Table empty="还没有通过复核的报告" head={['审计期间', '审计截止日', '#净资产（元）', '生效时间', '报告哈希', '']} rows={reports.map((r: any) => [r.period, time(r.cutoffAt).slice(0, 10), money(r.navTotal), time(r.effectiveAt), <span className="mono" title={r.hash}>{short(r.hash)}</span>, <div className="acts"><Verify hash={r.hash} /><a className="b sm ghost" href={'/api/docs/' + r.hash} download>下载</a></div>])} />
    <h2>价格版本</h2><Table empty="首个净值尚未生效" head={['生效时间', '#每枚净值', '#最低价', '#最高价']} rows={versions.map((v: any) => [time(v.ts), nav6(v.navPerToken), money(v.minPrice), money(v.maxPrice)])} /></>;
}
/** 在浏览器里重新计算文件哈希，与链上记录比对 */
function Verify({ hash }: { hash: string }) {
  const [s, set] = useState('');
  return <button className="b sm ghost" onClick={async () => { set('核验中'); try { const r = await fetch('/api/docs/' + hash); if (!r.ok) throw 0; set(keccak256(new Uint8Array(await r.arrayBuffer())) === hash ? '与存证一致' : '与存证不一致'); } catch { set('下载失败'); } }}>{s || '核验'}</button>;
}

function Market() {
  const d = useData('/portal/orders'), s = useData('/portal/summary'), [side, setSide] = useState('all'); if (!d.data || !s.data) return <Loading d={d.error ? d : s} />;
  const { market: m, orders } = d.data, p = s.data.position, why = blocked(m), off = !!why || !!p?.frozen;
  const full = m.holderCount >= m.maxHolders && p && p.balance === '0', shown = orders.filter((o: any) => side === 'all' || o.side === side);
  const act = (o: any) => {
    if (o.mine) return o.bidId ? <span className="mute">等待优先购买期结束</span> : <Cancel o={o} />;
    if (o.bidId && o.forMe) return <span className="mute">对方已同意卖给你，等待优先购买期结束</span>;
    if (o.side === 'buy') return p && p.balance !== '0' && <SellTo o={o} m={m} max={p.available} off={off} />;
    if (o.status === 'open') return p && (!o.directed || o.forMe) && <Buy o={o} cash={p.cash.available} off={off} />;
    return o.rofr && (o.rofr.responded ? <span className="mute">{o.rofr.subscribed === '0' ? '已放弃' : `已认购 ${int(o.rofr.subscribed)} 枚`}</span> : <Rofr o={o} />);
  };
  return <><h1>交易大厅</h1><p className="lead">股权和资金在同一笔链上交易里交割，任何一边失败，两边都不变。价格相同的挂单不会自动撮合，要由对方点确认。</p>
    {why && <div className="note">{why}。</div>}
    {full && <div className="note">股东名额已满 {m.maxHolders} 人。新股东只能一次买下某位股东的全部持股。</div>}
    <PriceScale m={m} ticks={orders.map((o: any) => ({ price: o.price, tip: `${o.side === 'buy' ? '买入' : '卖出'}挂单 ${o.id},${money(o.price)} 元` }))} />
    <PriceChart />
    <div className="chart-head"><h2>当前挂单</h2><Seg label="挂单类型" options={[['all', '全部'], ['buy', '买入'], ['sell', '卖出']]} value={side} set={setSide} /></div>
    <Table empty={side === 'all' ? '目前没有挂单' : `目前没有${side === 'buy' ? '买入' : '卖出'}挂单`} head={['挂单', '类型', '挂单人', '#剩余（枚）', '#单价（元）', '#总额（元）', '状态', '截止', '']} rows={shown.map((o: any) => [
      '#' + o.id, <Side v={o.side} />, o.mine ? '我' : o.makerNo, int(o.remaining), money(o.price), money(BigInt(o.remaining) * BigInt(o.price)),
      <>{st(ORDER, o.status)} {o.bidId > 0 ? <Tag>响应买单 #{o.bidId}</Tag> : o.directed && <Tag>定向</Tag>} {o.allOrNone && <Tag>须全部成交</Tag>}</>, time(o.status === 'rofr' ? o.rofrEndsAt : o.expiresAt),
      <div className="acts">{act(o)}</div>])} /></>;
}
const Cancel = ({ o }: { o: any }) => <Act kind="ghost" label="撤单" title={`撤销${o.side === 'buy' ? '买入' : '卖出'}挂单 #${o.id}`} url={`/portal/orders/${o.id}/cancel`} submit="确认撤单"
  facts={[['未成交数量', int(o.remaining) + ' 枚'], ...(o.side === 'buy' ? [['将解冻资金', money(BigInt(o.remaining) * BigInt(o.price)) + ' 元'] as [string, string]] : [])]}
  note={o.side === 'buy' ? '已有股东同意卖出、正在等待优先购买期的部分不受影响。' : undefined} done={o.side === 'buy' ? '已撤单，剩余资金已解冻' : '已撤单，锁定的股权已释放'} />;
const total = (n: string, price: any) => /^\d+$/.test(n) ? money(BigInt(n) * BigInt(price)) + ' 元' : '请输入整数';
const Buy = ({ o, cash, off }: { o: any; cash: string; off: boolean }) => <Act label="买入" disabled={off} title={`买入挂单 #${o.id}`} url={`/portal/orders/${o.id}/buy`} submit="确认买入并交割"
  fields={[{ name: 'amount', label: '买入数量（枚）', type: 'number', value: o.remaining, hint: o.allOrNone ? '卖方要求一次买下全部' : `最多 ${int(o.remaining)} 枚，可以只买一部分` }]}
  facts={(v) => [['单价', money(o.price) + ' 元'], ['应付', total(v.amount, o.price)], ['可用资金', money(cash) + ' 元']]}
  body={(v) => ({ ...v, price: plain(o.price) })} done="已成交，股权和资金已同时交割" />;
const SellTo = ({ o, m, max, off }: { o: any; m: any; max: string; off: boolean }) => <Act label="卖出给他" disabled={off} title={`卖给买入挂单 #${o.id}`} url={`/portal/orders/${o.id}/sell`} submit={m.rofr.enabled ? '确认卖出' : '确认卖出并交割'}
  note={m.rofr.enabled ? `确认后这部分股权锁定，其他股东有 ${span(m.rofr.noticePeriod)}优先购买期，期间你不能撤回。期满后先卖给优先认购的股东，其余卖给对方，款项同时到账。` : '确认后立即交割，款项同时到账。'}
  fields={[{ name: 'amount', label: '卖出数量（枚）', type: 'number', value: o.allOrNone || BigInt(max) >= BigInt(o.remaining) ? o.remaining : max, hint: o.allOrNone ? `对方要求一次买齐 ${int(o.remaining)} 枚` : `对方还要 ${int(o.remaining)} 枚，可以只卖一部分` }]}
  facts={(v) => [['单价', money(o.price) + ' 元'], ['应收', total(v.amount, o.price)], ['可出售', int(max) + ' 枚']]}
  body={(v) => ({ ...v, price: plain(o.price) })} done={(r) => r.rofr ? '已同意卖出，等待优先购买期结束' : '已成交，股权和资金已同时交割'} />;
const Rofr = ({ o }: { o: any }) => <><Act label="优先认购" title={`优先认购挂单 #${o.id}`} url={`/portal/orders/${o.id}/rofr`} note="提交时锁定足额资金。超额认购时按持股比例分配，多锁的资金自动退回。提交后不能更改。"
  fields={[{ name: 'amount', label: '认购数量（枚）', type: 'number', value: o.amount }]} facts={(v) => [['将锁定', /^\d+$/.test(v.amount) ? money(BigInt(v.amount) * BigInt(o.price)) + ' 元' : '请输入整数']]} done="已提交认购" />
  <Act kind="ghost" label="放弃" title={`放弃挂单 #${o.id} 的优先购买权`} url={`/portal/orders/${o.id}/rofr`} body={() => ({ decline: true })} submit="确认放弃" done="已放弃" /></>;
const NewOrder = ({ m, p, off }: { m: any; p: any; off: boolean }) => { const holds = p.balance !== '0', buy = (v: any) => (v.side ?? (holds ? 'sell' : 'buy')) === 'buy';
  return <Act small={false} label="创建挂单" disabled={off} title="创建挂单" url="/portal/orders" done={(r) => `挂单 #${r.orderId} 已创建`}
    body={({ designated, ...v }) => buy(v) ? v : { ...v, designated }}
    fields={(v) => [{ name: 'side', label: '类型', value: holds ? 'sell' : 'buy', render: (x, set) => <div className="field"><span>类型</span>{holds ? <Seg label="挂单类型" options={[['sell', '卖出'], ['buy', '买入']]} value={x} set={set} /> : <div><Side v="buy" /></div>}
        <small>{buy(v) ? `提交后立即冻结足额资金，股东可以按你的报价卖给你。${m.rofr.enabled ? `有人同意卖出后，其他股东有 ${span(m.rofr.noticePeriod)}优先购买期，被他们认购的部分不再卖给你，资金退回。` : ''}` : `提交后锁定股权，仍在你名下，仍计分红。${m.rofr.enabled ? `现有股东有 ${span(m.rofr.noticePeriod)}优先购买期。` : ''}`}</small></div> },
      { name: 'amount', label: '数量（枚）', type: 'number', hint: buy(v) ? undefined : `可出售 ${int(p.available)} 枚` }, { name: 'price', label: '单价（元）', type: 'number', hint: m.price ? `允许 ${money(m.price.minPrice)} 至 ${money(m.price.maxPrice)}` : '' }, { name: 'days', label: '有效期', type: 'select', value: '30', options: [['7', '7 天'], ['14', '14 天'], ['30', '30 天']] },
      ...(buy(v) ? [] : [{ name: 'designated', label: '指定受让方的股东编号', optional: true, hint: '不填表示向所有已准入的人开放' }]), { name: 'allOrNone', label: '只允许一次全部成交', type: 'check' }]}
    facts={(v) => { const c = toCents(v.price), sum = c !== null && /^\d+$/.test(v.amount) ? BigInt(v.amount) * c : null; return [[buy(v) ? '将冻结资金' : '成交总额', sum === null ? '待填写' : money(sum) + ' 元'], ...(buy(v) ? [['可用资金', <>{money(p.cash.available)} 元{sum !== null && sum > BigInt(p.cash.available) && '，不足'}</>] as [string, any]] : []), ['区间检查', c === null || !m.price ? '待填写' : c >= BigInt(m.price.minPrice) && c <= BigInt(m.price.maxPrice) ? '在允许区间内' : '超出允许区间']]; }} />; };
/** 买单的进展：已买到多少、还有多少在等优先购买期 */
const progress = (o: any) => o.side === 'buy' && [o.bought !== '0' && `已买到 ${int(o.bought)}`, o.pending !== '0' && `待交割 ${int(o.pending)}`].filter(Boolean).join('，');

function Mine() {
  const d = useData('/portal/mine'), s = useData('/portal/summary'); if (!d.data || !s.data) return <Loading d={d.error ? d : s} />;
  const { market: m, position: p } = s.data, why = blocked(m);
  return <><h1>我的挂单与成交</h1>
    {why && <div className="note">{why}。</div>}
    {p && <section className="panel"><h2>买卖股权</h2><p className="mute">{p.balance !== '0' && `可出售 ${int(p.available)} 枚，`}可用资金 {money(p.cash.available)} 元。卖出挂单锁定股权，买入挂单冻结资金，撤单后退回。</p>
      {p.balance === '0' && m.holderCount >= m.maxHolders && <p className="mute">股东名额已满 {m.maxHolders} 人，目前只有愿意一次卖出全部持股的股东才能卖给你。</p>}<div style={{ marginTop: 14 }}><NewOrder m={m} p={p} off={!!why || p.frozen} /></div></section>}
    <h2>挂单</h2><Table empty="你还没有挂过单" head={['挂单', '类型', '#总量', '#剩余', '#单价（元）', '对方', '状态', '截止', '']} rows={d.data.orders.map((o: any) => ['#' + o.id, <Side v={o.side} />, int(o.amount), int(o.remaining), money(o.price), o.buyerNo ?? '公开', <>{st(ORDER, o.status)} {o.bidId > 0 && <Tag>响应买单 #{o.bidId}</Tag>} {progress(o) && <span className="mute">{progress(o)}</span>}</>, time(o.bidId && o.status === 'rofr' ? o.rofrEndsAt : o.expiresAt), ['open', 'rofr'].includes(o.status) ? <div className="acts">{o.bidId ? <span className="mute">优先购买期内不能撤回</span> : <Cancel o={o} />}</div> : ''])} />
    <h2>成交</h2><Table empty="还没有成交" head={['时间', '方向', '对方', '#数量（枚）', '#单价（元）', '#总额（元）', '交易哈希']} rows={d.data.trades.map((t: any) => [time(t.ts), t.side === 'sell' ? '卖出' : '买入', t.other, int(t.amount), money(t.price), money(t.payment), <span className="mono" title={t.tx}>{short(t.tx)}</span>])} /></>;
}

function Cash() {
  const d = useData('/portal/cash'); if (!d.data) return <Loading d={d} />;
  const { cash, custodyName, reserve, ledger, deposits, withdrawals } = d.data;
  return <><h1>可用资金 <span className="key">{money(cash.available)} 元</span></h1><p className="lead">余额是链上凭证，对应托管账户里的等额法币，只能用于买入、认购增资和出金。分红、回购款和减资退款也会进入这里。</p>
    <Figs items={[['总额', money(cash.total) + ' 元'], ['锁定中', money(cash.locked) + ' 元', '出金处理中、优先认购或买入挂单'], ['欠款', money(cash.debt) + ' 元']]} />
    <div className="acts"><Act small={false} label="申报入金" title="申报入金" url="/portal/deposits" pin={false} done="已申报，等待出纳核对" note={`请先用本人实名账户把款项打入托管账户${custodyName ? `「${custodyName}」` : ''}，再填写这笔转账的信息。出纳核对到账、第二人复核后入账。`}
      fields={[{ name: 'amount', label: '金额（元）', type: 'number' }, { name: 'payer', label: '付款户名', hint: '须与准入资料里的实名一致' }, { name: 'bankRef', label: '银行流水号' }]} />
      <Act small={false} kind="ghost" label="申请出金" title="申请出金" url="/portal/withdrawals" done="已提交，金额已锁定" note="提交后金额立即锁定。付款只打回你本人的实名账户。" fields={[{ name: 'amount', label: '金额（元）', type: 'number', hint: `最多 ${money(cash.available)}` }]} /></div>
    <h2>入金申报</h2><Table empty="没有入金申报" head={['时间', '#金额（元）', '银行流水号', '状态', '说明', '']} rows={deposits.map((x: any) => [time(x.createdAt), money(x.amount), x.bankRef, st(DEP, x.status), x.note ?? '', x.status === 'declared' ? <div className="acts"><Act kind="ghost" label="撤回" title="撤回入金申报" url={`/portal/deposits/${x.id}/withdraw`} pin={false} done="已撤回" /></div> : ''])} />
    <h2>出金</h2><Table empty="没有出金记录" head={['时间', '#金额（元）', '状态']} rows={withdrawals.map((w: any) => [time(w.ts), money(w.amount), w.status === 'pending' ? <Tag c="y">{w.paid ? '已付款，待核对' : '待付款'}</Tag> : w.status === 'completed' ? <Tag c="k">已完成</Tag> : <Tag c="r">付款失败，已退回</Tag>])} />
    <h2>资金流水</h2><Table empty="还没有资金变动" head={['时间', '事项', '#金额（元）', '交易哈希']} rows={ledger.map((l: any) => [time(l.ts), l.what, money(l.amount), <span className="mono" title={l.tx}>{short(l.tx)}</span>])} />
    <Reserve r={reserve} /></>;
}
/** 资金保障：全体合计，只读 */
function Reserve({ r: { vouchers, last } }: { r: any }) {
  const diff = last && BigInt(last.custodyBalance) - BigInt(last.voucherSupply);
  return <section><h2 style={{ marginTop: 36 }}>资金保障</h2><p className="mute" style={{ marginBottom: 12 }}>凭证总量是系统里所有账户的资金合计。对账员定期拿它和托管账户的银行余额核对，银行余额不应少于凭证总量。</p>
    <Figs items={[['凭证总量', money(vouchers) + ' 元', '当前'], ...(last ? [['银行余额', money(last.custodyBalance) + ' 元', `对账时的凭证总量 ${money(last.voucherSupply)} 元`],
      ['最近对账', diff < 0n ? <em className="short">银行余额不足</em> : diff === 0n ? '一致' : '资金足额', <>{time(last.ts)}{diff !== 0n && `，银行余额${diff < 0n ? '少' : '多'} ${money(diff < 0n ? -diff : diff)} 元`}</>]] as [string, any, any][] : [['最近对账', '还没有对账'] as [string, any]])]} />
    {last && <p className="mute">银行余额是对账时的数字。对账后如有新的入金或出金，当前凭证总量会与它暂时不同，下次对账时重新核对。</p>}</section>;
}

function Dividends() {
  const d = useData<any[]>('/portal/dividends'); if (!d.data) return <Loading d={d} />;
  return <><h1>分红</h1><p className="lead">分红归基准时点在册的股东，之后买卖不影响归属。领取后进入可用资金，再自行申请出金。</p>
    <Table empty="还没有分红" head={['分红', '基准时点', '#总额（元）', '#快照持股', '#我的应得（元）', '状态', '']} rows={d.data.map((x) => [x.name, time(x.recordAt), money(x.total), x.shares === null ? '待快照' : int(x.shares), x.amount === null ? '待快照' : money(x.amount),
      x.status === 'approved' ? <Tag c="y">等待基准时点</Tag> : x.status === 'finalized' ? <Tag c="y">等待公司注资</Tag> : x.claimed ? <Tag>已领取</Tag> : x.amount === '0' ? <Tag>无应得</Tag> : <Tag c="k">可领取</Tag>,
      x.status === 'open' && !x.claimed && x.amount !== '0' ? <div className="acts"><Act label="领取" title={`领取 ${x.name}`} url={`/portal/dividends/${x.id}/claim`} facts={[['金额', money(x.amount) + ' 元']]} done="已领取，金额已计入可用资金" /></div> : ''])} /></>;
}

function Account({ live }: { live: boolean }) {
  const d = useData('/portal/account'); const [corp, setCorp] = useState(false);
  if (!d.data) return <Loading d={d} />;
  const { person, application: a, wallets, requests, username } = d.data;
  const can = live && (!a || a.status === 'rejected');
  return <><h1>账户</h1><div className="two"><section><h2>准入资料</h2>
    {person ? <Facts items={[['状态', a.status === 'approved' ? <Tag c="k">已准入</Tag> : a.status === 'pending' ? <Tag c="y">审核中</Tag> : <Tag c="r">未通过</Tag>], ...(a.reason ? [['原因', a.reason] as [string, any]] : []), ['股东编号', person.memberNo || '通过后生成'], [person.kind === 'corporate' ? '企业全称' : '姓名', person.name], [idLabel(person.kind), person.idNumber], ['联系方式', person.contact], ...(person.beneficialOwner ? [['实际控制人', person.beneficialOwner] as [string, any]] : []), ['KYC 到期', person.kycExpiry ? time(person.kycExpiry).slice(0, 10) : '未设置']]} /> : <p className="mute">还没有提交准入申请。</p>}
    {can && <div style={{ marginTop: 16 }}><label className="check"><input type="checkbox" checked={corp} onChange={(e) => setCorp(e.target.checked)} /><span>以企业名义申请</span></label>
      <Act key={String(corp)} small={false} label={a ? '重新申请' : '填写准入申请'} title="准入申请" url="/portal/application" pin={false} done="已提交，等待合规官审核" note="个人信息加密保存，链上只存哈希。"
        fields={[{ name: 'name', label: corp ? '企业全称' : '姓名' }, { name: 'idNumber', label: idLabel(corp ? 'corporate' : 'natural'), ...(corp ? { hint: '营业执照上的 18 位代码', check: (x: string) => !validCreditCode(normId(x)) && CREDIT_CODE_BAD } : {}) }, { name: 'contact', label: '联系方式' }, ...(corp ? [{ name: 'beneficialOwner', label: '实际控制人' }] : []), { name: 'noProxy', label: '我确认不存在未披露的代持', type: 'check' as const }]} body={(v) => ({ ...v, kind: corp ? 'corporate' : 'natural' })} /></div>}
    {person && <MyKyc kind={person.kind} />}</section>
    <section><h2>登录与钱包</h2><Facts items={[['用户名', username], ...wallets.flatMap((w: any): [string, any][] => [[w.active ? '当前钱包' : '未启用或已停用', <span className="mono">{w.address}</span>],
      ['股权数量', <>{int(w.balance)} 枚{w.active && w.available !== w.balance && <span className="mute">（可出售 {int(w.available)} 枚）</span>}</>]])]} />
      <p className="mute" style={{ margin: '12px 0' }}>钱包密钥由系统加密托管，每次签名都需要你的交易密码。</p>
      <div className="acts"><Secrets />{live && a?.status === 'approved' && <Act kind="ghost" label="申请更换钱包" title="申请更换钱包" url="/portal/wallet-requests" note="怀疑密钥泄露时使用。合规官发起后旧钱包立即停用、挂单撤销，治理多签批准后持股整体迁到新钱包。" fields={[{ name: 'reason', label: '更换原因', type: 'textarea' }]} done="申请已提交" />}</div>
      {requests.length > 0 && <><h2>更换记录</h2><Table empty="" head={['时间', '原因', '状态']} rows={requests.map((r: any) => [time(r.created_at), r.reason, ({ requested: '待合规官处理', proposed: '待治理多签批准', done: '已完成', expired: '已过期，待合规官驳回后恢复旧钱包', rejected: '已驳回，旧钱包继续使用' } as any)[r.status]])} /></>}</section></div></>;
}

mount(<Shell side="portal" title="股东门户" tabs={(me) => !me.live ? [['home', '开通进度'], ['account', '账户']] : [['home', '资产总览'], ['nav', '净值与区间'], ['market', '交易大厅'], ['mine', '我的挂单与成交'], ['cash', '资金'], ['dividends', '分红'], ['meetings', '股东会'], ['capital', '增资与回购'], ['account', '账户']]}
  pages={(p, me, go, sub) => <>{(p === 'home' || p === 'account') && <MyResets />}{!me.live && p === 'home' ? <PortalSetup me={me} /> : p === 'home' ? <Home go={go} /> : p === 'nav' ? <Nav /> : p === 'market' ? <Market /> : p === 'mine' ? <Mine /> : p === 'cash' ? <Cash /> : p === 'dividends' ? <Dividends /> : p === 'meetings' ? <PortalMeeting id={Number(sub)} go={go} /> : p === 'capital' ? <PortalCapital /> : <Account live={me.live} />}</>} />);
