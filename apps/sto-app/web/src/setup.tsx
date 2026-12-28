import { useEffect, useState, type ReactNode } from 'react';
import { currencyName } from '../../shared/currency.ts';
import { checkRoster, idLabel, readRoster, type RosterRow } from '../../shared/roster.ts';
import { Act, Facts, Figs, int, Loading, money, nav6, pct, plain, short, span, Table, Tag, time, toCents, useData } from './ui.tsx';

type M = [string, string];
const ROLE: Record<string, string> = { director: '董事', compliance: '合规官', nav_submitter: '净值提交人', auditor: '审计机构', nav_reviewer: '净值复核人' };
const PERSON: Record<string, M> = { none: ['未发激活码', ''], sent: ['等待本人开通', 'y'], expired: ['激活码已失效', 'r'], pending: ['待合规官核对', 'y'], approved: ['已通过', 'k'], rejected: ['未通过', 'r'] };
const whole = (v: any) => (/^\d+$/.test(String(v ?? '').trim()) ? BigInt(v) : 0n);

// ---------- 管理后台 ----------
interface Picked { rows: RosterRow[]; problems: string[]; file: string }
/** 选择 Excel 后在浏览器里读取和检查，不上传原文件 */
function RosterPicker({ v, set, total }: { v: Picked | ''; set: (v: Picked | '') => void; total: bigint }) {
  const [busy, setBusy] = useState(false);
  const pick = async (f?: File) => {
    if (!f) return set('');
    setBusy(true);
    try {
      if (f.size > 1024 * 1024) throw new Error();
      const r = await readRoster(f); set({ rows: r.rows, problems: [...r.problems, ...(r.rows.length || !r.problems.length ? checkRoster(r.rows, total) : [])], file: f.name });
    } catch { set({ rows: [], problems: ['读不出这个文件。请使用 1 MB 以内的 .xlsx 文件，旧的 .xls 请先另存为 .xlsx'], file: f.name }); } finally { setBusy(false); }
  };
  return <><label className="field"><span>股东名册（.xlsx）</span><input type="file" required accept=".xlsx" onChange={(e) => void pick(e.target.files?.[0])} /></label>
    {busy && <p className="mute">正在读取</p>}
    {v && (v.problems.length ? <div className="err" role="alert"><b>有 {v.problems.length} 处问题，改好后重新选择文件</b><ul>{v.problems.slice(0, 8).map((p) => <li key={p}>{p}</li>)}</ul>{v.problems.length > 8 && `另有 ${v.problems.length - 8} 处`}</div>
      : <><Facts items={[['股东人数', `${v.rows.length} / 50`], ['持股合计', `${int(v.rows.reduce((s, r) => s + whole(r.shares), 0n))} 枚，与总股数一致`]]} /></>)}</>;
}

const csvCell = (s: string) => `"${(/^[=+\-@]/.test(s) ? "'" + s : s).replaceAll('"', '""')}"`;
function saveCodes(codes: any[]) {
  const url = URL.createObjectURL(new Blob(['\ufeff' + [['股东', '联系方式', '激活码', '有效期至'], ...codes.map((c) => [c.name, c.contact, c.code, time(c.expiresAt)])].map((r) => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' }));
  const a = document.createElement('a'); a.href = url; a.download = '股东激活码.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function Step({ n, title, who, mine, state, children }: { n: number; title: string; who: string; mine: boolean; state: 'done' | 'now' | 'later'; children?: ReactNode }) {
  return <li className={'step ' + state} aria-current={state === 'now' ? 'step' : undefined}><div className="no" aria-hidden="true">{state === 'done' ? '✓' : n}</div>
    <div className="body"><div className="top"><h2>{title}</h2>{state === 'done' ? <Tag c="k">已完成</Tag> : state === 'now' ? <Tag c="y">{mine ? '等你操作' : '进行中'}</Tag> : <Tag>未开始</Tag>}<span className="mute">{who}</span></div>{children}</div></li>;
}

/** 首个净值此刻等谁操作 */
const NAV_NEXT: Record<string, [role: string, text: string]> = { none: ['nav_submitter', '录入审计报告和净资产总额'], draft: ['auditor', '核对报告并签名'], signed: ['nav_submitter', '提交上链'], submitted: ['nav_reviewer', '独立录入净资产总额并复核'], approved: ['', '复核已通过，公示期结束后自动生效'] };

export function AdminSetup({ me, go }: { me: any; go: (p: string) => void }) {
  const d = useData('/admin/init'), props = useData('/admin/proposals'); const [codes, setCodes] = useState<any[]>([]);
  // 董事启用后，其他人打开着的页面也切换到正常界面
  useEffect(() => { if (d.data?.live && !me.live) { location.hash = 'home'; location.reload(); } }, [d.data?.live, me.live]);
  if (!d.data) return <Loading d={d} />;
  const { live, liveAt, company: c, token, steps: s, counts, launch, roster, problems, locked, proposal, checks, market: m } = d.data;
  const dir = me.role === 'director', comp = me.role === 'compliance', total = BigInt(c?.totalShares ?? 0), edit = !live && dir && !locked;
  const order = ['company', 'roster', 'accounts', 'genesis', 'nav', 'live'] as const, now = order.find((k) => !s[k]), doneCount = order.filter((k) => s[k]).length;
  const at = (k: typeof order[number]) => (s[k] ? 'done' : k === now ? 'now' : 'later') as 'done' | 'now' | 'later';
  const gov = props.data?.items.find((p: any) => p.id === proposal?.id), signing = proposal && ['open', 'executing'].includes(proposal.status);
  const [navRole, navText] = NAV_NEXT[d.data.navReport ?? 'none'] ?? NAV_NEXT.none, left = counts.total - counts.activated, check = roster.filter((r: any) => r.status === 'pending').length;
  const price = c && BigInt(c.issuePrice) * total;

  return <><h1>{live ? '初始化记录' : `系统初始化：已完成 ${doneCount} / 6 步`}</h1>
    <p className="lead">{live ? `系统已于 ${time(liveAt)} 启用，初始化流程永久关闭。以下内容只供查看。` : '六步完成后系统才开放使用，之后这个流程永久关闭。各步由原有岗位完成，任何一个人都不能独自走完。'}</p>
    <ol className="steps">
      <Step n={1} title="公司资料" who="董事填写" mine={dir} state={at('company')}>
        {c ? <Facts items={[['公司全称', c.legalName], ['统一社会信用代码', <span className="mono">{c.creditCode}</span>], ['注册资本', money(c.registeredCapital) + ' 元'], ['托管银行户名', c.custodyName], ['总股数', `${int(c.totalShares)} 枚，每枚对应注册资本 ${(Number(c.registeredCapital) / 100 / Number(c.totalShares)).toFixed(4)} 元`], ['每枚发行价', money(c.issuePrice) + ' 元']]} /> : <p className="mute">还没有填写。</p>}
        <Facts items={[['股权名称和代码', `${token.name}（${token.symbol}）`], ['结算货币', currencyName(token.currency)]]} />
        {!live && <p className="mute">股权名称、代码和货币在部署时写进合约，不能在这里修改。不对的话，请在初始发行之前让技术人员重新部署。</p>}
        {edit && <div className="acts"><Act small={false} kind={c ? 'ghost' : ''} label={c ? '修改' : '填写公司资料'} title="公司资料" url="/admin/init/company" submit="保存" done="公司资料已保存" note="初始发行提交签署之前可以修改。" fields={[
          { name: 'legalName', label: '公司全称', value: c?.legalName, hint: '与营业执照一致。公司款项入金时按它核对付款户名' }, { name: 'creditCode', label: '统一社会信用代码', value: c?.creditCode, hint: '18 位' },
          { name: 'registeredCapital', label: '注册资本（元）', type: 'number', value: c ? plain(c.registeredCapital) : '10000000.00' }, { name: 'custodyName', label: '托管银行户名', value: c?.custodyName, hint: '股东入金时会看到' },
          { name: 'totalShares', label: '总股数（枚）', type: 'number', value: c?.totalShares ?? '10000000' }, { name: 'issuePrice', label: '每枚发行价（元）', type: 'number', value: c ? plain(c.issuePrice) : '1.00', hint: '只作记录，发行时不收款' }]}
          facts={(v) => { const n = whole(v.totalShares), p = toCents(v.issuePrice), cap = toCents(v.registeredCapital); return [['按发行价合计', n && p ? money(n * p) + ' 元' : '待填写'], ['每枚对应注册资本', n && cap ? (Number(cap) / 100 / Number(n)).toFixed(4) + ' 元' : '待填写']]; }} /></div>}
      </Step>

      <Step n={2} title="股东名册" who="董事导入" mine={dir} state={at('roster')}>
        <p>{roster.length ? `${roster.length} 名股东，合计 ${int(roster.reduce((a: bigint, r: any) => a + BigInt(r.shares), 0n))} 枚。` : '用 Excel 模板填写后导入。系统检查证件是否重复、是否超过 50 人、合计是否等于总股数。'}</p>
        {problems.length > 0 && <div className="note bad">{problems[0]}。请重新导入名册，或更正公司资料。</div>}
        {edit && <div className="acts">{c && <Act small={false} kind={roster.length ? 'ghost' : ''} label={roster.length ? '重新导入' : '导入名册'} title="导入股东名册" url="/admin/init/roster" note={roster.length ? '会整份替换现有名册。已开通的账户按证件号保留。' : '文件在你的浏览器里读取，不上传原件；资料加密保存。'} fields={[{ name: 'roster', label: '股东名册', render: (v, set) => <RosterPicker v={v} set={set} total={total} /> }]}
          body={(v) => { if (!v.roster) throw new Error('请选择名册文件'); if (v.roster.problems.length) throw new Error('名册还有问题，请改好后重新选择'); return { rows: v.roster.rows }; }} submit="导入" done={(r) => `已导入 ${r.count} 名股东`} />}
          <a className="b ghost" href="/api/admin/init/files/roster-template.xlsx" download>下载模板</a><a className="b ghost" href="/api/admin/init/files/roster-demo.xlsx" download>下载虚构示例</a></div>}
      </Step>

      <Step n={3} title="股东开通账户" who="合规官发激活码并核对身份，股东本人开通" mine={comp && (check > 0 || roster.some((r: any) => ['none', 'expired'].includes(r.status)))} state={at('accounts')}>
        {roster.length > 0 && <Figs items={[['已开通', `${counts.activated} / ${counts.total}`], ['已通过核对', `${counts.approved} / ${counts.total}`]]} />}
        {comp && !live && s.roster && left > 0 && <div className="acts"><Act small={false} label={`为 ${left} 名股东生成激活码`} title="生成激活码" url="/admin/init/codes" note="激活码只显示一次，14 天内有效。重新生成后，原来的激活码立即失效。" done={(r) => { setCodes(r.codes); return r.codes.length ? '激活码已生成，请立即保存' : '请重新生成一次'; }} /></div>}
        {codes.length > 0 && <div className="panel codes"><h3>激活码只显示这一次</h3><p className="mute">请逐一转交给股东本人。股东在门户登录页点「用激活码开通账户」，还要填写证件号后四位。</p>
          <Table empty="" head={['股东', '联系方式', '激活码', '有效期至']} rows={codes.map((x) => [x.name, x.contact, <b className="mono">{x.code}</b>, time(x.expiresAt)])} /><div className="acts"><button className="b sm" onClick={() => saveCodes(codes)}>下载清单</button><button className="b sm ghost" onClick={() => setCodes([])}>已保存，关闭</button></div></div>}
        {roster.length > 0 && <Table empty="" head={['姓名或名称', '类型', '证件号码', ...(comp ? ['联系方式', '实际控制人'] : []), '#持股（枚）', '#比例', '状态', ...(comp && !live ? [''] : [])]} rows={roster.map((r: any) => [<>{r.memberNo && <span className="mute">{r.memberNo} </span>}{r.name}</>, r.kind === 'corporate' ? '法人' : '自然人', <span className="mono">{r.idNumber}</span>, ...(comp ? [r.contact, r.beneficialOwner || '无'] : []), int(r.shares), pct(r.shares, total), <><Tag c={PERSON[r.status][1]}>{PERSON[r.status][0]}</Tag>{r.status === 'rejected' && r.reason && <><br /><small className="mute">{r.reason}</small></>}</>,
          ...(comp && !live ? [r.status === 'pending' ? <div className="acts"><Act label="通过" title={`通过 ${r.name} 的身份核对`} url={`/admin/investors/${r.investorRef}/approve`} note="请对照证件原件核对。通过后资料哈希登记上链，除持股数量外不能再改。" facts={[[idLabel(r.kind), r.idNumber], ['联系方式', r.contact], ['持股', int(r.shares) + ' 枚']]} done={(x) => `已通过，股东编号 ${x.memberNo}`} /><Act kind="ghost" label="拒绝" title={`拒绝 ${r.name}`} url={`/admin/investors/${r.investorRef}/reject`} note="资料有误时使用。董事更正名册并重新导入后，可以再次核对。" fields={[{ name: 'reason', label: '原因', hint: '股东会看到' }]} done="已拒绝" /></div>
            : ['none', 'sent', 'expired'].includes(r.status) ? <div className="acts"><Act kind="ghost" label={r.status === 'none' ? '生成激活码' : '重新生成'} title={`为 ${r.name} 生成激活码`} url="/admin/init/codes" body={() => ({ id: r.id })} note="原来的激活码立即失效。" done={(x) => { setCodes(x.codes); return x.codes.length ? '激活码已生成，请立即保存' : '请重新生成一次'; }} /></div> : ''] : [])])} />}
      </Step>

      <Step n={4} title="初始发行" who="董事提交，3 名董事签署" mine={dir && !gov?.mine} state={at('genesis')}>
        {s.genesis ? <p>已向 {m.holderCount} 名股东发行 {int(m.supply)} 枚，链上名册已建立。</p> : <p className="mute">按上面的名册一次发行全部股权，并附上股东名册或公司章程。<b>执行后不能撤销</b>，之后只能通过转让、增资、回购、减资调整。</p>}
        {signing && <div className="panel"><Facts items={[['发行内容', gov?.title ?? '读取中'], ['附件', <a className="mono" href={'/api/docs/' + proposal.evidenceHash} download>{short(proposal.evidenceHash)}</a>], ['已签署', gov ? `${gov.signed.length} / ${props.data.threshold}${gov.signed.length ? `：${gov.signed.join('、')}` : ''}` : '读取中']]} />
          {proposal.error && <p className="err">上次执行失败：{proposal.error}</p>}
          <div className="acts" style={{ marginTop: 14 }}>{dir && gov && !gov.mine && <Act small={false} label="核对并签署" title="签署初始发行" url={`/admin/proposals/${proposal.id}/sign`} note="签署前请逐行核对上面的名册。签满后立即发行，不能撤销。" facts={[['总股数', int(total) + ' 枚'], ['股东', roster.length + ' 名'], ['已签署', `${gov.signed.length} / ${props.data.threshold}`]]} done={(r) => r.executed ? '签名已满，初始发行完成' : `已签署，${r.signed} / ${r.threshold}`} />}
            {gov?.by === me.displayName && <Act small={false} kind="ghost" label="撤回" title="撤回初始发行" url={`/admin/proposals/${proposal.id}/cancel`} note="撤回后可以修改公司资料和名册，再重新提交。" done="已撤回" />}</div></div>}
        {!live && dir && !signing && now === 'genesis' && <div className="acts"><Act small={false} label="提交初始发行" title="提交初始发行" url="/admin/init/genesis" note="提交后公司资料和名册锁定，由 3 名董事签署。" fields={[{ name: 'evidenceHash', label: '股东名册或公司章程', type: 'file', hint: '加密保存，签署人可以下载核对；链下留存，不上链' }]} facts={[['总股数', int(total) + ' 枚'], ['股东', roster.length + ' 名'], ['按发行价合计', money(price) + ' 元']]} done="已提交，等待 3 名董事签署" /></div>}
      </Step>

      <Step n={5} title="首个净值" who="净值提交人录入，审计机构签名，净值复核人复核" mine={me.role === navRole} state={at('nav')}>
        {s.nav ? <p>每枚净值 {nav6(m.price.navPerToken)} 元，允许成交价 {money(m.price.minPrice)} 至 {money(m.price.maxPrice)} 元。</p>
          : now === 'nav' ? <><p>{navRole ? <>等待{ROLE[navRole]}：{navText}。</> : navText + '。'}</p><div className="acts"><button className={'b ' + (me.role === navRole ? '' : 'ghost')} onClick={() => go('nav')}>打开净值更新</button></div></> : null}
        {c && <p className="mute">净资产总额以审计报告为准。要等于发行价每枚 {money(c.issuePrice)} 元，净资产须为 {money(price)} 元；两者不同也可以启用。公示期 {span(m.timing.notice)}。</p>}
      </Step>

      <Step n={6} title="核对并启用" who={`${launch.threshold} 名董事签署后启用`} mine={dir && !launch.mine} state={at('live')}>
        <Table empty="" head={['检查项', '结果', '说明']} rows={checks.map((x: any) => [x.label, x.ok ? <Tag c="k">通过</Tag> : <Tag>未完成</Tag>, x.detail])} />
        {(live ? launch.signed.length > 0 : now === 'live') && <p>已签署 {launch.signed.length} / {launch.threshold}{launch.signed.length > 0 && `：${launch.signed.join('、')}`}</p>}
        {!live && dir && !launch.mine && now === 'live' && <div className="acts"><Act small={false} disabled={checks.some((x: any) => !x.ok)} label="签署启用" title="签署启用系统" url="/admin/init/live" note={`${launch.threshold} 名董事签满后立即启用：向股东开放全部功能，初始化流程永久关闭，不能重新打开。签署后不能撤回。`} facts={[['总股数', int(m.supply) + ' 枚'], ['股东', m.holderCount + ' 名'], ['每枚净值', m.price ? nav6(m.price.navPerToken) + ' 元' : '无'], ['已签署', `${launch.signed.length} / ${launch.threshold}`]]} done={(r) => r.live ? '签名已满，系统已启用' : `已签署，${r.signed} / ${r.threshold}`} /></div>}
      </Step>
    </ol></>;
}

// ---------- 股东门户 ----------
export function PortalSetup({ me }: { me: any }) {
  const d = useData('/portal/init');
  useEffect(() => { if (d.data?.live && !me.live) location.reload(); }, [d.data?.live, me.live]);
  if (!d.data) return <Loading d={d} />;
  const { company, person: p, shares, total, reason, issued } = d.data;
  return <><h1>{p?.status === 'approved' ? '账户已开通，等待系统启用' : p?.status === 'rejected' ? '身份核对未通过' : '账户已开通，等待身份核对'}</h1>
    <p className="lead">{p?.status === 'rejected' ? `原因：${reason ?? '未填写'}。请联系公司更正登记资料，不需要重新开通账户。` : '系统启用后，这里会自动显示你的资产、交易和资金功能。'}</p>
    <section style={{ maxWidth: 640 }}><h2>你的登记情况</h2>{p && <Facts items={[...(company ? [['公司', company] as [string, ReactNode]] : []), [p.kind === 'corporate' ? '企业全称' : '姓名', p.name], [idLabel(p.kind), p.idNumber], ['联系方式', p.contact], ...(p.beneficialOwner ? [['实际控制人', p.beneficialOwner] as [string, ReactNode]] : []), ['股东编号', p.memberNo || '核对通过后生成'],
      ['登记持股', shares ? `${int(shares)} 枚${total ? `，占 ${pct(shares, total)}` : ''}` : '不在当前名册中'], ['股权状态', issued ? '已发行' : '尚未发行']]} />}
      <p className="mute" style={{ marginTop: 14 }}>如有不符，请在系统启用前联系公司更正。</p></section></>;
}
