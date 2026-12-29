import { FILE_KINDS } from '../../shared/kyc.ts';
import { Act, Table, Tag, time, useData, type FieldDef } from './ui.tsx';

const size = (n: number) => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const kinds = (kind: string): [string, string][] => Object.entries(FILE_KINDS).filter(([k]) => kind === 'corporate' ? ['licence', 'legal_rep', 'other'].includes(k) : ['id_front', 'id_back', 'passport', 'other'].includes(k));
const scan = (kind: string): FieldDef[] => [{ name: 'kind', label: '类型', type: 'select', options: kinds(kind) }, { name: 'file', label: '扫描件或照片', type: 'scan', hint: 'JPG、PNG 或 PDF，不超过 10 MB' }];
const plain = (s: string) => s.normalize('NFKC').replace(/[\s-]/g, '');

/** 股东门户：本人的证件扫描件和收款银行账号 */
export function MyKyc({ kind }: { kind: string }) {
  const d = useData('/portal/kyc'); if (!d.data) return null;
  const { files, removable, bank } = d.data, row = (b: any, t: any) => [b.bank, <span className="mono">{b.number}</span>, t];
  return <><h2>证件扫描件</h2><p className="mute" style={{ marginBottom: 10 }}>加密保存，只有合规官能打开，每次打开都有记录。</p>
    <Table empty="还没有上传" head={['类型', '大小', '上传时间', '']} rows={files.map((f: any) => [FILE_KINDS[f.kind], size(f.size), time(f.createdAt), removable ? <Act kind="ghost" label="删除" title={`删除${FILE_KINDS[f.kind]}`} url={`/portal/kyc-files/${f.id}/remove`} pin={false} done="已删除" /> : ''])} />
    <div className="acts" style={{ marginTop: 12 }}><Act small={false} kind="ghost" label="上传扫描件" title="上传证件扫描件" url="/portal/kyc-files" pin={false} fields={scan(kind)} submit="上传" done="已上传" /></div>
    <h2>收款银行账号</h2><p className="mute" style={{ marginBottom: 10 }}>出金付到这个账号，户名必须与你的实名一致。更换时，合规官核对前仍付到原账号。</p>
    <Table empty="还没有提交" head={['开户银行', '账号', '状态']} rows={[...(bank.confirmed ? [row(bank.confirmed, <Tag c="k">使用中</Tag>)] : []), ...(bank.pending ? [row(bank.pending, <Tag c="y">待合规官核对</Tag>)] : []), ...(bank.rejected ? [row(bank.rejected, <><Tag c="r">已退回</Tag><p className="mute">原因：{bank.rejected.reason}</p></>)] : [])]} />
    <div className="acts" style={{ marginTop: 12 }}><Act small={false} kind="ghost" label={bank.confirmed || bank.pending ? '更换银行账号' : '提交银行账号'} title="提交收款银行账号" url="/portal/bank" note="合规官会用你登记的联系方式与你核对。" fields={[{ name: 'bank', label: '开户银行', hint: '写到支行' }, { name: 'number', label: '银行账号', check: (v) => !/^\d{8,32}$/.test(plain(v)) && '应为 8 至 32 位数字' }, { name: 'again', label: '再输一次银行账号' }]}
      valid={(v) => plain(v.number) !== plain(v.again) && '两次输入的账号不一致'} body={(v) => ({ bank: v.bank, number: v.number })} submit="提交" done="已提交，等待合规官核对" /></div></>;
}

/** 管理后台：只给合规官 */
export function AdminKyc() {
  const d = useData<any[]>('/admin/kyc'); if (!d.data) return null;
  const list = d.data, named = (r: any) => `${r.memberNo} ${r.name}`.trim(), wait = list.filter((r) => r.pending);
  const acct = (b: any) => <>{b.bank}<br /><span className="mono">{b.number}</span></>;
  return <><h2>待核对的收款账号</h2><p className="mute" style={{ marginBottom: 10 }}>请用已登记的联系方式联系本人核对，不要只看这里的内容。核对后出纳才会付到这个账号。</p>
    <Table empty="没有待核对的账号" head={['提交时间', '股东', '登记的联系方式', '新账号', '现用账号', '']} rows={wait.map((r) => [time(r.pending.createdAt), named(r), r.contact, acct(r.pending), r.confirmed ? acct(r.confirmed) : '无', <div className="acts">
      <Act label="核对无误" title={`确认 ${named(r)} 的收款账号`} url={`/admin/bank/${r.pending.id}/review`} facts={[['户名须为', r.name], ['开户银行', r.pending.bank], ['银行账号', <span className="mono">{r.pending.number}</span>]]} body={() => ({ approve: true })} done="已生效" />
      <Act kind="ghost" label="退回" title={`退回 ${named(r)} 的收款账号`} url={`/admin/bank/${r.pending.id}/review`} fields={[{ name: 'reason', label: '退回原因', hint: '股东会看到' }]} body={(v) => ({ approve: false, reason: v.reason })} done="已退回" /></div>])} />
    <h2>证件扫描件</h2><p className="mute" style={{ marginBottom: 10 }}>只有合规官能打开。下载到电脑上的文件不再受系统保护，核对后请立即删除。</p>
    <Table empty="还没有股东档案" head={['股东', '扫描件', '收款账号', '']} rows={list.map((r) => [named(r), r.files.length ? <ul className="files">{r.files.map((f: any) => <li key={f.id}><a href={`/api/admin/kyc-files/${f.id}`} download>{FILE_KINDS[f.kind]}</a> <span className="mute">{size(f.size)}，{time(f.createdAt).slice(0, 10)}</span> <Act kind="ghost" label="删除" title={`删除 ${named(r)} 的${FILE_KINDS[f.kind]}`} url={`/admin/kyc-files/${f.id}/remove`} note="删除后不能恢复。" fields={[{ name: 'reason', label: '删除原因' }]} done="已删除" /></li>)}</ul> : <Tag c="y">未上传</Tag>,
      r.confirmed ? acct(r.confirmed) : '无', <Act kind="ghost" label="代为上传" title={`为 ${named(r)} 上传扫描件`} url="/admin/kyc-files" pin={false} fields={scan(r.kind)} body={(v) => ({ ...v, investor: r.id })} submit="上传" done="已上传" />])} /></>;
}
