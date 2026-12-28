import { useState } from 'react';
import { Act, Facts, Table, Tag, time, useData } from './ui.tsx';

const KIND: Record<string, string> = { password: '登录密码', pin: '交易密码' };
const STATUS: Record<string, [string, string]> = { pending: ['待复核', 'y'], approved: ['已批准', 'y'], done: ['已完成', 'k'], rejected: ['已驳回', 'r'], withdrawn: ['已撤回', ''], stopped: ['股东终止', 'r'], expired: ['已过期', ''] };

/** 管理后台：股东忘记密码。合规官提交，董事或审计机构复核 */
export function AdminResets({ me }: { me: any }) {
  const d = useData('/admin/resets'), [temp, setTemp] = useState<any>(null);
  if (!d.data) return null;
  const { items, holders } = d.data, comp = me.role === 'compliance';
  const act = (r: any) => comp ? <>
    {r.status === 'approved' && r.kind === 'password' && <Act label="生成一次性密码" title={`为 ${r.name} 生成一次性密码`} url={`/admin/resets/${r.id}/issue`} note="生成后原登录密码立即失效，所有设备退出。一次性密码只显示一次，24 小时内有效，请当面或通过已登记的联系方式交给本人。" done={(x) => { if (x.password) setTemp({ ...x, name: r.name }); return x.password ? '一次性密码已生成，请立即记下' : '一次性密码已显示过，不能再次查看'; }} />}
    {['pending', 'approved'].includes(r.status) && <Act kind="ghost" label="撤回" title="撤回重置申请" url={`/admin/resets/${r.id}/withdraw`} done="已撤回" />}</>
    : r.status === 'pending' && <><Act label="批准" title={`批准重置${KIND[r.kind]}`} url={`/admin/resets/${r.id}/review`} note="请先用下面登记的联系方式自己联系股东，确认是本人要求重置。不要只看合规官的说明。" facts={[['股东', r.name], ['登记的联系方式', r.contact ?? '无'], ['重置内容', KIND[r.kind]], ['合规官如何核实', r.note]]} body={() => ({ approve: true })} done="已批准" />
      <Act kind="ghost" label="驳回" title={`驳回重置${KIND[r.kind]}`} url={`/admin/resets/${r.id}/review`} fields={[{ name: 'reason', label: '驳回原因' }]} body={(v) => ({ approve: false, reason: v.reason })} done="已驳回，股东的密码没有变化" /></>;
  return <><h2>重置股东密码</h2><p className="mute" style={{ marginBottom: 10 }}>股东忘记密码时使用。合规官核实身份后提交，董事或审计机构复核。登录密码和交易密码要分别申请。</p>
    {comp && holders.length > 0 && <div className="acts"><Act small={false} label="申请重置密码" title="申请重置股东密码" url="/admin/resets" note="请先核实是股东本人。提交后须董事或审计机构复核，批准前原密码照常使用。"
      fields={[{ name: 'user', label: '股东', type: 'select', options: holders.map((h: any) => [String(h.id), h.name]) }, { name: 'kind', label: '重置内容', type: 'select', options: [['password', '登录密码'], ['pin', '交易密码']], hint: '两个都忘了，就分别提交两份申请' }, { name: 'note', label: '核实身份的方式', type: 'textarea', hint: '例如：何时、用哪个已登记的联系方式联系，核对了什么证件' }]} done="已提交，等待董事或审计机构复核" /></div>}
    {temp && <div className="panel codes"><h3>一次性密码只显示这一次</h3><p className="mute">请交给 {temp.name} 本人。登录后必须先设置新的登录密码，交易密码不变。区分大小写，横线也要输入。</p>
      <Facts items={[['用户名', temp.username], ['一次性密码', <b className="mono">{temp.password}</b>], ['有效期至', time(temp.expiresAt)]]} /><div className="acts"><button className="b sm ghost" onClick={() => setTemp(null)}>已记下，关闭</button></div></div>}
    <Table empty="没有重置申请" head={['时间', '股东', '内容', '核实方式', '提交人', '状态', '']} rows={items.map((r: any) => [time(r.createdAt), r.name, KIND[r.kind], r.note, r.by,
      <><Tag c={STATUS[r.status][1]}>{STATUS[r.status][0]}</Tag>{r.reviewer && <p className="mute">复核人：{r.reviewer}</p>}{r.reason && <p className="mute">原因：{r.reason}</p>}{r.status === 'approved' && r.kind === 'pin' && <p className="mute">等本人登录门户设置</p>}{['pending', 'approved'].includes(r.status) && <p className="mute">{time(r.expiresAt)} 前有效</p>}</>, <div className="acts">{act(r)}</div>])} /></>;
}

/** 股东门户：正在办理的重置。批准后在这里设置新交易密码；不是本人申请的可以终止 */
export function MyResets() {
  const d = useData<any[]>('/me/resets');
  return <>{d.data?.map((r) => { const ready = r.kind === 'pin' && r.status === 'approved';
    return <div className="note" key={r.id}><span>{ready ? `重置交易密码已获批准，请在 ${time(r.expiresAt)} 前设置新密码。` : `公司正在为你办理重置${KIND[r.kind]}。`}如果不是你本人要求的，请立即终止并联系公司。</span>
      <div className="acts">{ready && <Act label="设置新交易密码" title="设置新交易密码" url="/me/pin-reset" pin={false} fields={[{ name: 'current', label: '登录密码', type: 'password' }, { name: 'pin', label: '新交易密码', type: 'pin', hint: '6 位数字，不要用连续或相同的数字' }, { name: 'again', label: '再输一次新交易密码', type: 'pin' }]} valid={(v) => v.pin !== v.again && '两次输入的新交易密码不一致'} done="新交易密码已生效" />}
        <Act kind="ghost" label="终止" title={`终止重置${KIND[r.kind]}`} url={`/me/resets/${r.id}/stop`} pin={false} note="终止后原密码不变。需要时可以重新联系公司办理。" done="已终止" /></div></div>; })}</>;
}
