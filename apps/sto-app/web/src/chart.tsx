import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Figs, int, Loading, money, nav6, Table, time, useData } from './ui.tsx';

interface Trade { ts: number; price: string; amount: string }
interface Step { from: number; to: number | null; nav: string; min: string; max: string }
const DAY = 86400, RANGES: [string, number][] = [['7 天', 7], ['30 天', 30], ['90 天', 90], ['全部', 0]];
const TOP = 14, BOTTOM = 30, LEFT = 56, RIGHT = 64;
const yuan = (cents: string) => Number(cents) / 100, navYuan = (v: string) => Number(v) / 1e6;

/** 取整齐的刻度间隔。价格最小单位是 0.01 元 */
function priceTicks(lo: number, hi: number): number[] {
  const raw = Math.max(0.01, (hi - lo) / 4), e = 10 ** Math.floor(Math.log10(raw) + 1e-9), step = [1, 2, 5, 10].map((x) => x * e).find((x) => x >= raw - 1e-9)!;
  const out: number[] = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + 1e-9; i++) out.push(i * step);
  return out;
}
const two = (n: number) => String(n).padStart(2, '0');
/** 时间跨度短时显示时分，否则显示月日 */
const tick = (ts: number, range: number) => { const d = new Date(ts * 1000), day = `${two(d.getMonth() + 1)}-${two(d.getDate())}`, hm = `${two(d.getHours())}:${two(d.getMinutes())}`; return range < DAY ? hm : range < 4 * DAY ? `${day} ${hm}` : range > 300 * DAY ? `${d.getFullYear()}-${day}` : day; };
const diff = (price: string, nav: string) => { const p = (yuan(price) / navYuan(nav) - 1) * 100, s = Math.abs(p).toFixed(2); return s === '0.00' ? '持平' : `${p > 0 ? '高' : '低'} ${s}%`; };

/** 成交价走势。底色是当时允许成交的价格区间，虚线是当时的参考净值 */
export function PriceChart() {
  const d = useData<{ now: number; trades: Trade[]; steps: Step[] }>('/portal/prices');
  const [days, setDays] = useState(30), [at, setAt] = useState<number | null>(null), [w, setW] = useState(0);
  const box = useRef<HTMLDivElement>(null), ready = Boolean(d.data?.steps.length);
  useEffect(() => {
    if (!box.current) return;
    const o = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width))); o.observe(box.current);
    return () => o.disconnect();
  }, [ready]);
  const head = <div className="chart-head"><h2>价格走势</h2><div className="seg" role="group" aria-label="时间范围">{RANGES.map(([t, n]) => <button key={n} type="button" aria-pressed={n === days} onClick={() => { setDays(n); setAt(null); }}>{t}</button>)}</div></div>;
  if (!d.data) return <>{head}<Loading d={d} /></>;
  if (!ready) return <>{head}<p className="empty">首个净值生效后显示价格走势</p></>;

  // 图太窄时，跟着手指的提示框会盖住折线，改为在图下方固定位置显示
  const small = w < 520, H = small ? 240 : 300;
  const { now, steps: all, trades } = d.data;
  // 历史比所选范围短时，从首个净值生效开始画，不留空白
  const t0 = Math.min(now - 60, Math.max(all[0].from, days ? now - days * DAY : 0)), range = now - t0;
  const steps = all.filter((s) => s.from <= now && (s.to ?? now) > t0), pts = trades.filter((t) => t.ts >= t0);
  const values = [...steps.flatMap((s) => [yuan(s.min), yuan(s.max)]), ...pts.map((t) => yuan(t.price))];
  const lo0 = Math.min(...values), hi0 = Math.max(...values), padY = Math.max(0.01, (hi0 - lo0) * 0.08), lo = lo0 - padY, hi = hi0 + padY;
  const x = (ts: number) => LEFT + ((Math.max(t0, Math.min(now, ts)) - t0) / range) * (w - LEFT - RIGHT), y = (v: number) => TOP + (1 - (v - lo) / (hi - lo)) * (H - TOP - BOTTOM);
  const last = pts.at(-1), cur = all.find((s) => s.to === null), stepAt = (ts: number) => all.findLast((s) => s.from <= ts && ts <= (s.to ?? now));
  const byPrice = [...pts].sort((a, b) => Number(BigInt(a.price) - BigInt(b.price)));
  const nx = Math.max(2, Math.min(6, Math.floor((w - LEFT - RIGHT) / 130))), hit = at === null ? undefined : pts[at];
  const nearest = (px: number) => pts.reduce((b, t, i) => Math.abs(x(t.ts) - px) <= Math.abs(x(pts[b].ts) - px) ? i : b, 0);
  const key = (e: KeyboardEvent) => {
    const n = pts.length - 1, i = at ?? n, to = e.key === 'ArrowLeft' ? Math.max(0, at === null ? n : i - 1) : e.key === 'ArrowRight' ? Math.min(n, i + 1) : e.key === 'Home' ? 0 : e.key === 'End' ? n : null;
    if (to !== null && pts.length) { e.preventDefault(); setAt(to); } else if (e.key === 'Escape') setAt(null);
  };
  const hx = hit ? x(hit.ts) : 0, hs = hit && stepAt(hit.ts);

  return <section>{head}
    {last ? <div className="chart-figs"><Figs items={[['最近成交价', money(last.price) + ' 元', time(last.ts)], ['相对当前净值', cur ? diff(last.price, cur.nav) : '暂无有效净值', cur && `净值 ${nav6(cur.nav)} 元`],
      ['期间最低至最高', `${money(byPrice[0].price)} 至 ${money(byPrice.at(-1)!.price)}`, '单位：元'], ['期间成交量', int(pts.reduce((a, t) => a + BigInt(t.amount), 0n)) + ' 枚', `${pts.length} 笔`]]} /></div>
      : <p className="empty">这段时间没有公开成交，图中只显示参考净值和允许区间。</p>}
    <div className="legend" aria-hidden="true">
      <span><svg width="26" height="12"><path d="M0 6H26" stroke="var(--ink)" strokeWidth="2" /><circle cx="13" cy="6" r="4" fill="var(--ink)" /></svg>成交价</span>
      <span><svg width="26" height="12"><path d="M0 6H26" stroke="var(--mute)" strokeWidth="1.5" strokeDasharray="6 4" /></svg>参考净值</span>
      <span><svg width="26" height="12"><rect width="26" height="12" rx="2" fill="var(--key-soft)" /></svg>允许成交的区间</span></div>
    <div className="plot" ref={box}>{w > 0 && <svg height={H} viewBox={`0 0 ${w} ${H}`} role="img" tabIndex={pts.length ? 0 : undefined} aria-label={`价格走势图，${pts.length} 笔成交。${last ? `最近成交价 ${money(last.price)} 元。用左右方向键逐笔查看。` : ''}`}
      onPointerMove={(e) => { if (pts.length) setAt(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left)); }} onPointerDown={(e) => { if (pts.length) setAt(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left)); }} onPointerLeave={(e) => { if (e.pointerType === 'mouse') setAt(null); }} onKeyDown={key} onBlur={() => setAt(null)}>
      {steps.map((s, i) => <rect key={i} x={x(s.from)} width={Math.max(0, x(s.to ?? now) - x(s.from))} y={y(yuan(s.max))} height={y(yuan(s.min)) - y(yuan(s.max))} fill="var(--key-soft)" />)}
      {priceTicks(lo, hi).map((v) => <g key={v}><path d={`M${LEFT} ${y(v)}H${w - RIGHT}`} stroke="var(--line)" /><text x={LEFT - 10} y={y(v)} dy=".35em" textAnchor="end">{v.toFixed(2)}</text></g>)}
      {Array.from({ length: nx }, (_, i) => t0 + (range * i) / (nx - 1)).map((t, i) => <text key={i} x={x(t)} y={H - 8} textAnchor={i === 0 ? 'start' : i === nx - 1 ? 'end' : 'middle'}>{tick(t, range)}</text>)}
      {steps.map((s, i) => { const p = steps[i - 1]; return <path key={i} d={`${p && p.to === s.from ? `M${x(s.from)} ${y(navYuan(p.nav))}V${y(navYuan(s.nav))}` : `M${x(s.from)} ${y(navYuan(s.nav))}`}H${x(s.to ?? now)}`} fill="none" stroke="var(--mute)" strokeWidth="1.5" strokeDasharray="6 4" />; })}
      {hit && <path d={`M${hx} ${TOP}V${H - BOTTOM}`} stroke="var(--edge)" />}
      <path d={pts.map((t, i) => `${i ? 'L' : 'M'}${x(t.ts)} ${y(yuan(t.price))}`).join('')} fill="none" stroke="var(--ink)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      {/* 成交很密时只画线，避免圆点连成一片 */}
      {pts.map((t, i) => (pts.length <= 60 || i === pts.length - 1 || i === at) && <circle key={i} cx={x(t.ts)} cy={y(yuan(t.price))} r={i === at ? 6 : 4} fill="var(--ink)" stroke="#fff" strokeWidth="2" />)}
      {last && <text className="v" x={x(last.ts) + 10} y={y(yuan(last.price))} dy=".35em">{money(last.price)}</text>}
    </svg>}
      {small && pts.length > 0 ? <div className="tip fixed" role="status">{hit ? <><b>{money(hit.price)} 元</b>，{int(hit.amount)} 枚<br />{time(hit.ts)}{hs && <><br />当时净值 {nav6(hs.nav)}，允许 {money(hs.min)} 至 {money(hs.max)}</>}</> : '点按或滑动图表，查看每笔成交'}</div>
        : hit && <div className="tip" role="status" style={hx > w / 2 ? { right: w - hx + 12 } : { left: hx + 12 }}><b>{money(hit.price)} 元</b><br />{int(hit.amount)} 枚<br />{time(hit.ts)}{hs && <><br />当时净值 {nav6(hs.nav)}<br />允许 {money(hs.min)} 至 {money(hs.max)}</>}</div>}</div>
    <p className="mute">只统计公开挂单（含买入挂单）的成交，不含指定受让方的转让。</p>
    {pts.length > 0 && <details><summary>查看成交明细</summary><Table empty="" head={['时间', '#单价（元）', '#数量（枚）', '#当时净值']} rows={[...pts].reverse().map((t) => [time(t.ts), money(t.price), int(t.amount), nav6(stepAt(t.ts)?.nav ?? 0)])} /></details>}
  </section>;
}
