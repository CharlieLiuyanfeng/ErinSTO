import { useEffect, useMemo, useRef, useState } from 'react';
import { encode } from 'uqr';
import jsqr from 'jsqr';

/** 轮流显示多帧二维码，给硬件钱包扫 */
export function QrShow({ frames }: { frames: string[] }) {
  const [i, setI] = useState(0);
  useEffect(() => { setI(0); if (frames.length < 2) return; const h = setInterval(() => setI((x) => (x + 1) % frames.length), 180); return () => clearInterval(h); }, [frames]);
  const codes = useMemo(() => frames.map((f) => { const { data, size } = encode(f, { ecc: 'L', border: 4 }); return { size, d: data.map((r, y) => r.map((on, x) => on ? `M${x} ${y}h1v1h-1z` : '').join('')).join('') }; }), [frames]);
  const c = codes[i] ?? codes[0];
  return <svg className="qrshow" viewBox={`0 0 ${c.size} ${c.size}`} role="img" aria-label="待签名内容的二维码，请用硬件钱包扫描" shapeRendering="crispEdges"><rect width={c.size} height={c.size} fill="#fff" /><path d={c.d} fill="#000" /></svg>;
}

const jsQR = jsqr as unknown as typeof jsqr.default; // 这个包的类型声明与实际导出方式不一致

const CAMERA: Record<string, string> = { NotAllowedError: '浏览器没有获得摄像头权限。请在地址栏左侧允许使用摄像头，再点“重新打开摄像头”。', NotFoundError: '这台设备没有摄像头。请换一台有摄像头的电脑或手机。', NotReadableError: '摄像头正被其他程序占用，请关闭后重试。' };
/** done：扫到的内容已接受；more：还没扫全；wrong：不是要的二维码，丢掉已扫的重新来 */
export type Scanned = 'done' | 'more' | 'wrong';
/** 用摄像头扫硬件钱包的二维码。done 收到目前扫到的全部帧 */
export function QrScan({ done }: { done: (parts: string[]) => Promise<Scanned> }) {
  const video = useRef<HTMLVideoElement>(null), cb = useRef(done); cb.current = done;
  const [err, setErr] = useState(''), [n, setN] = useState(0), [try_, again] = useState(0);
  useEffect(() => {
    let stream: MediaStream | undefined, timer: any, off = false;
    const seen = new Set<string>(), rejected = new Set<string>(), canvas = document.createElement('canvas'), g = canvas.getContext('2d', { willReadFrequently: true })!;
    const tick = async () => {
      const v = video.current;
      if (off) return;
      if (v && v.videoWidth) {
        const s = Math.min(1, 720 / v.videoWidth); canvas.width = v.videoWidth * s; canvas.height = v.videoHeight * s;
        g.drawImage(v, 0, 0, canvas.width, canvas.height);
        const text = jsQR(g.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' })?.data;
        if (text && !seen.has(text) && !rejected.has(text)) {
          seen.add(text); setN(seen.size);
          // 多帧二维码写明总帧数，例如 UR:ETH-SIGNATURE/2-3/…。扫到足够的帧才送去核对
          const total = Number(/^ur:[a-z0-9-]+\/\d+-(\d+)\//i.exec(text)?.[1] ?? 1);
          if (seen.size >= total) {
            const r = await cb.current([...seen]);
            if (r === 'done') return;
            if (r === 'wrong') { seen.forEach((x) => rejected.add(x)); seen.clear(); setN(0); }
          }
        }
      }
      if (!off) timer = setTimeout(tick, 80);
    };
    setErr(''); setN(0);
    if (!navigator.mediaDevices) { setErr('浏览器只允许 HTTPS 网站或本机地址使用摄像头。请用 https 打开本页。'); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } } }).then((s) => {
      if (off) return s.getTracks().forEach((t) => t.stop());
      stream = s; video.current!.srcObject = s; void video.current!.play().catch(() => {}); void tick();
    }, (e) => setErr(CAMERA[e.name] ?? '打不开摄像头：' + e.message));
    return () => { off = true; clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, [try_]);
  if (err) return <><p className="err" role="alert">{err}</p><button type="button" className="b ghost" onClick={() => again((x) => x + 1)}>重新打开摄像头</button></>;
  return <><video ref={video} className="qrscan" muted playsInline /><p className="mute" aria-live="polite">{n ? `已扫到 ${n} 帧，请继续对准` : '把硬件钱包屏幕上的二维码对准摄像头，距离约 15 厘米'}</p></>;
}

export interface WalletAsk { id: string; changed: boolean; address: string; frames: string[]; show: [string, string][] }
/** 两步：钱包扫网页，网页再扫钱包 */
export function WalletSteps({ frames, submit }: { frames: string[]; submit: (parts: string[]) => Promise<Scanned> }) {
  const [scan, setScan] = useState(false);
  useEffect(() => setScan(false), [frames]);
  return scan ? <><p><b>再扫钱包：</b>把钱包屏幕上显示的签名二维码对准摄像头。</p><QrScan done={submit} /><button type="button" className="link" onClick={() => setScan(false)}>返回上一个二维码</button></>
    : <><p><b>先用钱包扫：</b>在硬件钱包上点“扫一扫”，对准下面的二维码，核对内容后确认签名。</p><QrShow frames={frames} /><button type="button" className="b" onClick={() => setScan(true)}>钱包已签名，下一步</button></>;
}
