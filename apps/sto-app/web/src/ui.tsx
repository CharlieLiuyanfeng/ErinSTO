import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { CHAIN_NAME } from '../../shared/chain-name.ts';
import { span } from '../../shared/duration.ts';
import type { Scanned, WalletAsk } from './qr.tsx';
import { ICP_NUMBER, ICP_URL } from '../../shared/icp.ts';
import './app.css';

// ---------- 请求 ----------
export class ApiError extends Error { code: string; captcha: boolean; wallet?: WalletAsk; constructor(m: string, c: string, captcha = false, wallet?: WalletAsk) { super(m); this.code = c; this.captcha = captcha; this.wallet = wallet; } }
async function call(method: string, url: string, body?: unknown, key?: string): Promise<any> {
  let r: Response;
  try {
    r = await fetch('/api' + url, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch { throw new ApiError('网络连接失败。如果刚才在提交，请先刷新查看结果', 'NETWORK'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401 && j.code === 'UNAUTHENTICATED') window.dispatchEvent(new Event('signed-out')); throw new ApiError(j.error ?? '请求失败', j.code ?? '', j.captcha === true, j.wallet); }
  return j;
}
export const getJson = (url: string) => call('GET', url);
export const newKey = () => crypto.randomUUID?.() ?? String(Math.random()).slice(2) + Date.now();
export const postJson = (url: string, body: unknown, key = newKey()) => call('POST', url, body, key);

/** 定时刷新的数据。链上约 2 秒出块，每 5 秒取一次 */
export function useData<T = any>(url: string, every = 5000): { data: T | null; error: string; reload: () => void } {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState('');
  const seq = useRef(0);
  const reload = useCallback(() => { const n = ++seq.current; getJson(url).then((d) => { if (n === seq.current) { setData(d); setError(''); } }, (e) => { if (n === seq.current) setError(e.message); }); }, [url]);
  useEffect(() => {
    setData(null); reload();
    const h = setInterval(() => { if (!document.hidden) reload(); }, every);
    window.addEventListener('changed', reload);
    return () => { clearInterval(h); seq.current++; window.removeEventListener('changed', reload); };
  }, [reload, every]);
  return { data, error, reload };
}

// ---------- 格式 ----------
const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const int = (v: any) => { const s = String(v ?? 0); return s.startsWith('-') ? '-' + group(s.slice(1)) : group(s); };
/** 金额以“分”的整数字符串传输，全程不转成浮点数 */
export const money = (v: any) => { const s = String(v ?? 0), neg = s.startsWith('-'), d = s.replace('-', '').padStart(3, '0'); return (neg ? '-' : '') + group(d.slice(0, -2)) + '.' + d.slice(-2); };
export const plain = (v: any) => money(v).replaceAll(',', '');
export const nav6 = (v: any) => { const d = String(v ?? 0).padStart(7, '0'); return group(d.slice(0, -6)) + '.' + d.slice(-6); };
export const toCents = (s: string): bigint | null => { const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim().replaceAll(',', '')); return m ? BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0')) : null; };
export const pct = (part: any, whole: any) => { const w = BigInt(whole || 0); return w === 0n ? '0%' : (Number((BigInt(part || 0) * 1000000n) / w) / 10000).toFixed(2) + '%'; };
export const time = (v: any) => { if (!v) return '无'; const d = typeof v === 'number' || /^\d+$/.test(v) ? new Date(Number(v) * 1000) : new Date(v); return d.toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); };
export { span };
export const short = (h?: string) => h ? h.slice(0, 8) + '…' + h.slice(-6) : '';
/** 日期输入框（本地时间）→ 秒 */
export const toTs = (v: string) => Math.floor(new Date(v).getTime() / 1000);
export const toLocal = (ts: number) => { const d = new Date(ts * 1000); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };

// ---------- 组件 ----------
export const Tag = ({ c = '', children }: { c?: string; children: ReactNode }) => <span className={'tag ' + c}>{children}</span>;
/** 挂单类型：颜色之外也写明文字 */
export const Side = ({ v }: { v: 'buy' | 'sell' }) => <Tag c={v}>{v === 'buy' ? '买入' : '卖出'}</Tag>;
export const Seg = ({ label, options, value, set }: { label: string; options: [string, string][]; value: string; set: (v: string) => void }) =>
  <div className="seg" role="group" aria-label={label}>{options.map(([k, t]) => <button key={k} type="button" aria-pressed={k === value} onClick={() => set(k)}>{t}</button>)}</div>;
export const Figs = ({ items }: { items: [string, ReactNode, ReactNode?][] }) => <div className="figs">{items.map(([k, v, s]) => <div key={k}><span>{k}</span><b>{v}</b>{s && <small>{s}</small>}</div>)}</div>;
export const Facts = ({ items }: { items: [string, ReactNode][] }) => <dl>{items.map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
/** 股东门户在窄屏上把每行改排成一张卡片（见 app.css）。列多的表在平板宽度就改排；role 用来在改排后保留表格语义 */
export function Table({ head, rows, empty }: { head: string[]; rows: ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="empty">{empty}</p>;
  const num = (h: string) => h.startsWith('#');
  return <div className={'scroll' + (head.length > 4 ? ' wide' : '')}><table role="table"><thead role="rowgroup"><tr role="row">{head.map((h, i) => <th key={i} role="columnheader" className={num(h) ? 'n' : ''}>{h.replace('#', '')}</th>)}</tr></thead>
    <tbody role="rowgroup">{rows.map((r, i) => <tr key={i} role="row">{r.map((c, j) => <td key={j} role="cell" data-label={head[j].replace('#', '') || undefined} className={num(head[j]) ? 'n' : ''}>{c}</td>)}</tr>)}</tbody></table></div>;
}
export const Loading = ({ d }: { d: { error: string } }) => d.error ? <p className="err" role="alert">{d.error}</p> : <p className="empty">正在读取</p>;

let say: (m: string) => void = () => {};
export function Toast() {
  const [m, set] = useState('');
  useEffect(() => { let h: any; say = (x) => { set(x); clearTimeout(h); h = setTimeout(() => set(''), 5000); }; }, []);
  return <div aria-live="polite">{m && <div className="toast">{m}</div>}</div>;
}
export const toast = (m: string) => say(m);

export interface FieldDef { name: string; label: string; type?: 'text' | 'number' | 'date' | 'datetime-local' | 'file' | 'select' | 'scan' | 'check' | 'textarea' | 'password' | 'pin'; value?: any; hint?: string; options?: [string, string][]; optional?: boolean; /** 填完离开输入框后检查，返回要提示的问题 */ check?: (v: string) => string | false; /** 自定义输入控件 */ render?: (v: any, set: (v: any) => void) => ReactNode }
const UNITS: [string, string][] = [['86400', '天'], ['3600', '小时'], ['60', '分钟'], ['1', '秒']];
/** 时长输入：数字加单位两个输入框，用 toSeconds 取回秒数 */
export function spanFields(label: string, seconds: number, hint?: string): FieldDef[] {
  const unit = UNITS.find(([u]) => seconds % Number(u) === 0)![0];
  return [{ name: 'n', label, type: 'number', value: String(seconds / Number(unit)), hint }, { name: 'u', label: '单位', type: 'select', value: unit, options: UNITS }];
}
export const toSeconds = (v: any) => Math.round(Number(v.n) * Number(v.u));
// 浏览器会忽略 password 输入框的 autocomplete="off"，把保存的登录密码填进交易密码，并把用户名填进它前面的文本框。
// 所以交易密码用文本框加圆点遮挡；不支持遮挡的浏览器退回 password，避免明文显示。
const PIN_TYPE = CSS.supports('-webkit-text-security', 'disc') ? 'text' : 'password';
const digits = (s: string) => s.normalize('NFKC').replace(/\D/g, '').slice(0, 6);
export function Field({ f, v, set }: { f: FieldDef; v: any; set: (v: any) => void }) {
  const [left, setLeft] = useState(false), bad = left && v && f.check?.(v);
  if (f.render) return <>{f.render(v, set)}</>;
  if (f.type === 'check') return <label className="check"><input type="checkbox" checked={!!v} onChange={(e) => set(e.target.checked)} /><span>{f.label}{f.hint && <small className="mute"> {f.hint}</small>}</span></label>;
  const p = { value: v ?? '', required: !f.optional, onChange: (e: any) => set(e.target.value), onBlur: () => setLeft(true), 'aria-invalid': bad ? true : undefined };
  return <label className="field"><span>{f.label}{f.optional ? '（可不填）' : ''}</span>
    {f.type === 'select' ? <select {...p}>{f.options!.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
      : f.type === 'textarea' ? <textarea rows={3} {...p} />
      : f.type === 'file' || f.type === 'scan' ? <input type="file" accept={f.type === 'scan' ? 'image/jpeg,image/png,application/pdf' : undefined} required={!f.optional} onChange={(e) => set(e.target.files?.[0] ?? null)} />
      : f.type === 'pin' ? <input {...p} className="pin" type={PIN_TYPE} inputMode="numeric" autoComplete="off" spellCheck={false} onChange={(e) => set(digits(e.target.value))} />
      : <input type={f.type === 'number' ? 'text' : f.type ?? 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined} autoComplete="off" {...p} />}
    {f.hint && <small>{f.hint}</small>}{bad && <small className="err" role="alert">{bad}</small>}</label>;
}
const base64 = async (f: File) => {
  if (f.size > 10 * 1024 * 1024) throw new Error('文件不能超过 10 MB');
  const b = new Uint8Array(await f.arrayBuffer()); let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(s);
};
export const upload = async (f: File, url = '/admin/documents') => (await postJson(url, { name: f.name, mime: f.type || 'application/octet-stream', content: await base64(f) })).hash as string;

const WalletSteps = lazy(() => import('./qr.tsx').then((m) => ({ default: m.WalletSteps }))); // 只有自持密钥的人用到
export interface ActProps {
  label: string; title: string; url: string; /** 用函数时可随已填内容变化，但各项的初始值只在打开时取一次 */ fields?: FieldDef[] | ((v: any) => FieldDef[]); facts?: [string, ReactNode][] | ((v: any) => [string, ReactNode][]); note?: ReactNode;
  /** 提交前检查各项之间的关系，返回要提示的问题 */ valid?: (v: any) => string | false;
  body?: (v: any) => any; pin?: boolean; done?: string | ((r: any) => string); kind?: '' | 'ghost' | 'danger'; small?: boolean; submit?: string; disabled?: boolean;
}
/** 按钮加确认对话框。签名类操作必须再输一次交易密码 */
export function Act(p: ActProps) {
  const [open, setOpen] = useState(false);
  return <><button type="button" disabled={p.disabled} className={`b ${p.kind ?? ''} ${p.small === false ? '' : 'sm'}`} onClick={() => setOpen(true)}>{p.label}</button>{open && <ActDialog {...p} close={() => setOpen(false)} />}</>;
}
const fieldsOf = (p: ActProps, v: any) => typeof p.fields === 'function' ? p.fields(v) : p.fields ?? [];
function ActDialog(p: ActProps & { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null), key = useRef(newKey());
  const [v, setV] = useState<any>(() => Object.fromEntries(fieldsOf(p, {}).map((f) => [f.name, f.value ?? (f.type === 'check' ? false : f.type === 'select' ? f.options![0]?.[0] ?? '' : '')])));
  const fields = fieldsOf(p, v);
  const [pin, setPin] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  // 自持密钥的人还要用硬件钱包签名：后端先返回待签内容，签好后带着签名重新提交同一请求
  const [ask, setAsk] = useState<WalletAsk | null>(null), sent = useRef<any>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const finish = (r: any) => { window.dispatchEvent(new Event('changed')); toast(typeof p.done === 'function' ? p.done(r) : p.done ?? '已完成'); p.close(); };
  const signed = async (parts: string[]): Promise<Scanned> => {
    try { finish(await postJson(p.url, { ...sent.current, walletSig: { id: ask!.id, parts } }, key.current)); return 'done'; }
    catch (e: any) {
      if (e.code === 'QR_INCOMPLETE') return 'more';
      setErr(e.message);
      if (e.wallet) setAsk(e.wallet); // 内容有变化，换成新的待签内容
      else if (!['BAD_QR', 'WRONG_SIGNATURE', 'NETWORK'].includes(e.code)) { setAsk(null); setPin(''); } // 操作本身失败，回到填写页
      return 'wrong';
    }
  };
  const go = async (e: FormEvent) => {
    e.preventDefault(); if (busy) return;
    const wrong = p.valid?.(v); if (wrong) return setErr(wrong);
    setBusy(true); setErr('');
    try {
      const x: any = { ...v };
      for (const f of fields) if (f.type === 'file') x[f.name] = v[f.name] ? await upload(v[f.name]) : undefined; else if (f.type === 'scan') x[f.name] = { content: await base64(v[f.name]) };
      sent.current = { ...(p.body ? p.body(x) : x), ...(p.pin === false ? {} : { pin }) };
      const r = await postJson(p.url, sent.current, key.current);
      finish(r);
    } catch (e: any) { if (e.wallet) setAsk(e.wallet); else { setErr(e.message); setPin(''); } setBusy(false); }
  };
  const facts = typeof p.facts === 'function' ? p.facts(v) : p.facts;
  if (ask) return <dialog ref={ref} onClose={p.close}><form onSubmit={(e) => e.preventDefault()}>
    <h2>用硬件钱包签名</h2><p>{p.title}</p>{err && <p className="err" role="alert">{err}</p>}
    <Suspense fallback={<p className="empty">正在读取</p>}><WalletSteps frames={ask.frames} submit={signed} /></Suspense>
    <details><summary>与钱包屏幕逐项核对</summary><dl className="signing">{[...ask.show, ['签名地址', ask.address]].map(([k, t]) => <div key={k}><dt>{k}</dt><dd className="mono">{t}</dd></div>)}</dl></details>
    <div className="acts"><button type="button" className="b ghost" onClick={p.close}>取消，不签名</button></div></form></dialog>;
  return <dialog ref={ref} onCancel={(e) => { if (busy) e.preventDefault(); }} onClose={p.close}><form onSubmit={go}>
    <h2>{p.title}</h2>{p.note && <p className="mute">{p.note}</p>}
    {fields.map((f) => <Field key={f.name} f={f} v={v[f.name]} set={(x) => setV((o: any) => ({ ...o, [f.name]: typeof x === 'function' ? x(o[f.name]) : x }))} />)}
    {facts && facts.length > 0 && <Facts items={facts} />}
    {p.pin !== false && <Field f={{ name: 'pin', label: '交易密码', type: 'pin', hint: '6 位数字，用于确认本次签名' }} v={pin} set={setPin} />}
    {err && <p className="err" role="alert">{err}</p>}
    <div className="acts"><button type="button" className="b ghost" disabled={busy} onClick={p.close}>取消</button><button className={'b ' + (p.kind === 'danger' ? 'danger' : '')} disabled={busy}>{busy ? '处理中' : p.submit ?? p.label}</button></div>
  </form></dialog>;
}

export const NAV_STATE = ['尚无净值', '可以交易', '新净值公示期', '等待除息', '净值已过期', '净值不可用'];
/** 不能交易的原因；可交易时返回空 */
export const blocked = (m: any): string => m.paused || m.tokenPaused ? '交易已暂停，等待治理多签恢复' : m.halted ? '资金结算已暂停，等待对账恢复' : m.navState !== 1 ? `${NAV_STATE[m.navState]}，暂停成交和新挂单，可以撤单` : '';

export function PriceScale({ m, ticks = [] }: { m: any; ticks?: { price: string; tip: string }[] }) {
  if (!m.price || m.price.navPerToken === '0') return <p className="empty">首个净值生效后显示价格区间</p>;
  const nav = Number(m.price.navPerToken) / 10000, wide = Math.max(0.25, (m.price.bandBps / 10000) * 1.6);
  const pos = (c: any) => Math.max(0, Math.min(100, 50 + ((Number(c) / nav - 1) / wide) * 50));
  const lo = pos(m.price.minPrice), hi = pos(m.price.maxPrice);
  return <div className="scale"><div className="track" role="img" aria-label={`允许价格 ${money(m.price.minPrice)} 至 ${money(m.price.maxPrice)}`}>
    <div className="band" style={{ left: lo + '%', width: hi - lo + '%' }} /><div className="mid" />{ticks.map((t, i) => <span key={i} className="tick" title={t.tip} style={{ left: pos(t.price) + '%' }} />)}</div>
    <div className="labs"><span className="lab" style={{ left: lo + '%' }}><b>{money(m.price.minPrice)}</b>最低价</span><span className="lab" style={{ left: '50%' }}><b>{nav6(m.price.navPerToken)}</b>参考净值</span><span className="lab" style={{ left: hi + '%' }}><b>{money(m.price.maxPrice)}</b>最高价</span></div></div>;
}

// ---------- 登录与外框 ----------
export function Shell({ side, title, tabs, pages }: { side: 'portal' | 'admin'; title: string; tabs: (me: any) => [string, string][]; pages: (page: string, me: any, go: (p: string) => void, /** 详情页编号：地址写成 #页面/编号 */ sub: string) => ReactNode }) {
  const [me, setMe] = useState<any>(undefined);
  const [page, setPage] = useState(() => location.hash.slice(1));
  useEffect(() => {
    const load = () => getJson('/me').then((u) => setMe((u.role === 'shareholder') === (side === 'portal') ? u : null), () => setMe(null));
    void load();
    const h = () => setPage(location.hash.slice(1)), out = () => setMe(null);
    window.addEventListener('hashchange', h); window.addEventListener('signed-out', out);
    return () => { window.removeEventListener('hashchange', h); window.removeEventListener('signed-out', out); };
  }, [side]);
  const [menu, setMenu] = useState(false), head = useRef<HTMLElement>(null), menuBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const out = (e: Event) => { if (!head.current?.contains(e.target as Node)) setMenu(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenu(false); menuBtn.current?.focus(); } };
    document.addEventListener('pointerdown', out); document.addEventListener('focusin', out); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', out); document.removeEventListener('focusin', out); document.removeEventListener('keydown', esc); };
  }, [menu]);
  const go = (p: string) => { setMenu(false); location.hash = p; window.scrollTo(0, 0); };
  if (me === undefined) return <main className="pad"><p className="empty">正在读取</p></main>;
  if (!me) return <div className={side}><Login side={side} title={title} done={(u) => { setMenu(false); setMe(u); }} /><Toast /></div>;
  if (me.first) return <div className={side}><FirstLogin me={me} title={title} done={() => getJson('/me').then(setMe)} out={() => postJson('/logout', {}).finally(() => setMe(null))} /><Toast /></div>;
  const [name, sub = ''] = page.split('/'), ts = tabs(me), cur = ts.some(([k]) => k === name) ? name : ts[0][0];
  const who = <div className="who">{me.displayName}<button className="link" onClick={() => postJson('/logout', {}).finally(() => setMe(null))}>退出</button></div>;
  return <div className={side}><header ref={head} className={'head ' + (side === 'admin' ? 'dark' : '')}><div className="pad"><div className="hrow"><div className="brand"><b>{title}</b><span>{CHAIN_NAME} 链{me.notice && ` · ${me.notice}`}</span></div>
    {who}{side === 'portal' && <button ref={menuBtn} type="button" className="b sm ghost menu" aria-expanded={menu} aria-controls="pages" onClick={() => setMenu(!menu)}>{menu ? '收起' : '菜单'}</button>}</div>
    <div id="pages" className={'pages' + (menu ? ' open' : '')}><nav className="tabs" aria-label="页面">{ts.map(([k, t]) => <button key={k} className="tab" aria-current={k === cur ? 'page' : undefined} onClick={() => go(k)}>{t}</button>)}</nav>{menu && who}</div></div></header>
    <main className="pad">{pages(cur, me, go, sub)}</main><Toast /></div>;
}
function Login({ side, title, done }: { side: string; title: string; done: (u: any) => void }) {
  const [mode, setMode] = useState<'login' | 'register' | 'activate'>('login'), [live, setLive] = useState(true), [notice, setNotice] = useState(''), [totp, setTotp] = useState(false), [v, setV] = useState<any>({}), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const isNew = mode !== 'login';
  // 启用前现有股东用激活码开通，启用后新投资人才能注册
  useEffect(() => { getJson('/status').then((s) => { setLive(s.live); setNotice(s.notice); }, () => {}); }, []);
  // 验证码：undefined 表示还不需要，null 表示正在取图或没取到
  const [cap, setCap] = useState<{ id: string; image: string } | null | undefined>(undefined);
  const renew = async () => { setV((o: any) => ({ ...o, captcha: '' })); setCap(null); try { setCap(await getJson('/captcha')); } catch (e: any) { setErr(e.message); } };
  const go = async (e: FormEvent) => {
    e.preventDefault(); if (busy) return; setBusy(true); setErr('');
    try { if (isNew) { await postJson('/' + mode, v); setMode('login'); } await postJson('/login', { username: v.username, password: v.password, side, captchaId: cap?.id, captcha: v.captcha, totp: v.totp }); done(await getJson('/me')); } catch (e: any) { if (e.code === 'BAD_TOTP') setV((o: any) => ({ ...o, totp: '' })); if (e.code === 'TOTP_REQUIRED' && !totp) setTotp(true); else setErr(e.message); if (e.captcha || cap !== undefined) await renew(); } finally { setBusy(false); }
  };
  const F = (f: FieldDef) => <Field f={f} v={v[f.name]} set={(x) => setV((o: any) => ({ ...o, [f.name]: x }))} />;
  return <div className="entry"><form className="login" onSubmit={go}><h1>{title}</h1><p className="lead">{mode === 'register' ? '注册后填写准入申请，由合规官审核。' : mode === 'activate' ? '供现有股东开通账户。激活码由公司合规官提供，只能使用一次。' : side === 'portal' ? '使用股东账户登录。' : '使用管理账户登录。'}</p><p className="mute">运行在 {CHAIN_NAME} 链上{notice && ` · ${notice}`}</p>
    {mode === 'activate' && <>{F({ name: 'code', label: '激活码', hint: '16 位，不分大小写，可以不填横线' })}{F({ name: 'idTail', label: '证件号码后四位', hint: '企业股东填统一社会信用代码的后四位' })}</>}
    {F({ name: 'username', label: '用户名', hint: mode === 'activate' ? '自己设定，3 至 40 位字母或数字' : undefined })}{F({ name: 'password', label: '登录密码', type: 'password', hint: isNew ? '至少 8 位' : undefined })}
    {isNew && F({ name: 'pin', label: '交易密码', type: 'pin', hint: '6 位数字，每次签名时使用' })}
    {mode === 'activate' && F({ name: 'noProxy', label: '我确认不存在未披露的代持', type: 'check' })}
    {!isNew && totp && <CodeField focus v={v.totp} set={(x) => setV((o: any) => ({ ...o, totp: x }))} />}
    {!isNew && cap !== undefined && <div className="captcha"><label className="field"><span>图形验证码</span>
      <input inputMode="numeric" maxLength={4} autoComplete="off" required placeholder="图中 4 位数字" value={v.captcha ?? ''} onChange={(e) => setV((o: any) => ({ ...o, captcha: e.target.value }))} /></label>
      <button type="button" onClick={renew} aria-label="换一张验证码">{cap ? <img src={cap.image} alt="图形验证码，内容为 4 位数字" width={140} height={48} /> : '点击重新获取'}</button><small>看不清时点图片换一张</small></div>}
    {err && <p className="err" role="alert">{err}</p>}<button className="b" disabled={busy}>{mode === 'register' ? '注册并登录' : mode === 'activate' ? '开通并登录' : '登录'}</button>
    {!isNew && <details className="forgot"><summary>忘记密码</summary><p>{side === 'portal' ? '请联系公司合规官。核实身份并经复核后，你会拿到一个 24 小时有效的一次性密码，登录后先设置新密码。忘记交易密码也找合规官，批准后登录门户，按首页提示设置新的。' : '请联系服务器管理员。核实身份后会补发一次性密码，登录后重新设置密码和验证器。'}</p></details>}
    {side === 'portal' && <p style={{ marginTop: 18 }}><button type="button" className="link" onClick={() => { setMode(isNew ? 'login' : live ? 'register' : 'activate'); setErr(''); }}>{isNew ? '已有账户，去登录' : live ? '新投资人注册' : '用激活码开通账户'}</button></p>}</form>
    {side === 'portal' && <footer className="icp"><a href={ICP_URL} target="_blank" rel="noopener noreferrer">{ICP_NUMBER}</a></footer>}</div>;
}
const CodeField = ({ v, set, focus }: { v?: string; set: (v: string) => void; focus?: boolean }) => <label className="field"><span>动态验证码</span>
  <input inputMode="numeric" maxLength={6} autoComplete="one-time-code" autoFocus={focus} required value={v ?? ''} onChange={(e) => set(digits(e.target.value))} /><small>手机验证器上的 6 位数字，每 30 秒更换</small></label>;
/** 用一次性密码首次登录：设自己的密码和交易密码，管理人员还要绑定手机验证器 */
function FirstLogin({ me, title, done, out }: { me: any; title: string; done: () => void; out: () => void }) {
  const [info, setInfo] = useState<any>(null), [v, setV] = useState<any>({}), [err, setErr] = useState(''), [busy, setBusy] = useState(false), staff = me.role !== 'shareholder';
  useEffect(() => { getJson('/me/first').then(setInfo, (e) => setErr(e.message)); }, []);
  const go = async (e: FormEvent) => {
    e.preventDefault(); if (busy) return;
    if (v.password !== v.again) return setErr('两次输入的登录密码不一致');
    if (info.pin && v.pin !== v.pin2) return setErr('两次输入的交易密码不一致');
    setBusy(true); setErr('');
    try { await postJson('/me/first', { password: v.password, pin: v.pin, code: v.code }); toast(info.pin ? '账户已开通' : '新登录密码已生效'); done(); } catch (e: any) { setErr(e.message); setBusy(false); }
  };
  const F = (f: FieldDef) => <Field f={f} v={v[f.name]} set={(x) => setV((o: any) => ({ ...o, [f.name]: x }))} />;
  return <div className="entry"><form className="login" onSubmit={go}><h1>{title}</h1><p className="lead">{me.displayName}，请先设置{info && !info.pin ? '新的登录密码' : '自己的密码'}，完成后才能使用。{info && !info.pin && '交易密码没有变。'}</p>
    {F({ name: 'password', label: '新登录密码', type: 'password', hint: `至少 ${staff ? 12 : 8} 位` })}{F({ name: 'again', label: '再输一次登录密码', type: 'password' })}
    {info?.pin && <>{F({ name: 'pin', label: '新交易密码', type: 'pin', hint: '6 位数字，每次签名时使用，不要用连续或相同的数字' })}{F({ name: 'pin2', label: '再输一次交易密码', type: 'pin' })}</>}
    {info?.totp && <><h2>绑定手机验证器</h2><p>用手机上的验证器扫描二维码，再填写显示的 6 位数字。以后每次登录都要用到。</p>
      <img className="qr" src={info.totp.qr} alt="验证器二维码，不能扫描时请手工输入下方密钥" width={200} height={200} />
      <p className="mute">不能扫描时，手工输入密钥：<br /><code className="secret">{info.totp.secret.match(/.{4}/g).join(' ')}</code></p>
      <CodeField v={v.code} set={(x) => setV((o: any) => ({ ...o, code: x }))} /></>}
    {err && <p className="err" role="alert">{err}</p>}<button className="b" disabled={busy || !info}>{busy ? '处理中' : info && !info.pin ? '保存并继续' : '完成开通'}</button>
    <p style={{ marginTop: 18 }}><button type="button" className="link" onClick={out}>退出</button></p></form></div>;
}
/** 登录密码和交易密码分开修改，各自验证原密码 */
export function Secrets() {
  const both = (name: string, label: string, type: 'password' | 'pin', hint: string): FieldDef[] => [{ name: 'current', label: `原${label}`, type }, { name, label: `新${label}`, type, hint }, { name: 'again', label: `再输一次新${label}`, type }];
  return <><Act kind="ghost" label="修改登录密码" title="修改登录密码" url="/me/password" pin={false} note="修改后，其他设备上的登录会退出。" fields={both('password', '登录密码', 'password', '股东至少 8 位，管理人员至少 12 位')} valid={(v) => v.password !== v.again && '两次输入的新登录密码不一致'} done="登录密码已修改" />
    <Act kind="ghost" label="修改交易密码" title="修改交易密码" url="/me/pin" pin={false} note="忘记原交易密码时，请联系公司重置。" fields={both('pin', '交易密码', 'pin', '6 位数字，不要用连续或相同的数字')} valid={(v) => v.pin !== v.again && '两次输入的新交易密码不一致'} done="交易密码已修改" /></>;
}
export const mount = (n: ReactNode) => createRoot(document.getElementById('root')!).render(n);
