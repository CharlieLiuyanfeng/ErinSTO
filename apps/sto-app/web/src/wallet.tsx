import { useEffect, useState } from 'react';
import { getJson, mount, postJson } from './ui.tsx';
import { QrScan, WalletSteps } from './qr.tsx';

type Acc = { wallet: { address: string; path: string; xfp: string }; typed: string[]; tx: string[] };
function Enroll() {
  const [info, setInfo] = useState<any>(null), [acc, setAcc] = useState<Acc | null>(null), [open, setOpen] = useState(false), [typed, setTyped] = useState(''), [code, setCode] = useState(''), [err, setErr] = useState(''), [ok, setOk] = useState(false), [copied, setCopied] = useState(false);
  useEffect(() => { getJson('/enroll').then(setInfo, (e) => setErr(e.message)); }, []);
  /** 没扫全时继续扫；其他错误显示出来，并从头再扫，不必重新打开摄像头 */
  const guard = async (f: () => Promise<void>) => { try { await f(); setErr(''); return 'done' as const; } catch (e: any) { if (e.code === 'QR_INCOMPLETE') return 'more' as const; setErr(e.message); return 'wrong' as const; } };
  const check = async (step: 'typed' | 'tx', parts: string[]) => (await postJson('/enroll/check', { wallet: acc!.wallet, step, parts })).signature as string;
  const step = code ? 4 : typed ? 3 : ok ? 2 : 1;
  return <main className="pad enroll"><h1>登记硬件钱包</h1>
    <p className="lead">供董事和审计机构使用。本页只读取公开地址，并请你试签两次，确认钱包能用于 {info?.chainName ?? '本'} 链。私钥和助记词不会离开你的硬件钱包，<b>任何页面或人员向你索要助记词都是诈骗。</b></p>
    <p className="mute">链编号 {info?.chainId ?? '读取中'} · 第 {step} 步，共 4 步</p>
    {err && <p className="err" role="alert">{err}</p>}
    {step === 1 && <section><h2>1. 读取地址</h2>
      {!acc ? <><p>在硬件钱包上选择“连接软件钱包”，再选 MetaMask，屏幕会显示一个二维码。</p>{open ? <QrScan done={(parts) => guard(async () => { setAcc(await postJson('/enroll/account', { parts })); })} /> : <button className="b" disabled={!info} onClick={() => setOpen(true)}>打开摄像头扫描</button>}</>
        : <><p>请在硬件钱包上打开以太坊的第 1 个收款地址，逐位核对是否与下面相同。</p><p className="mono addr">{acc.wallet.address}</p>
          <div className="acts"><button className="b" onClick={() => setOk(true)}>完全相同，继续</button><button className="b ghost" onClick={() => { setAcc(null); setOpen(false); }}>不同，重新扫描</button></div></>}</section>}
    {step === 2 && <section><h2>2. 试签一份提案</h2><p>钱包应显示链编号 {info.chainId} 和“登记为签名钱包”。</p><WalletSteps frames={acc!.typed} submit={(parts) => guard(async () => { setTyped(await check('typed', parts)); })} /></section>}
    {step === 3 && <section><h2>3. 试签一笔交易</h2><p>这笔交易的金额是 0，发给你自己，不会被发送。钱包可能提示“未知网络”或“无法解析数据”，核对链编号是 {info.chainId} 后可以确认。</p>
      <WalletSteps frames={acc!.tx} submit={(parts) => guard(async () => { const tx = await check('tx', parts); setCode((await postJson('/enroll/code', { wallet: acc!.wallet, typed, tx })).code); })} /></section>}
    {step === 4 && <section><h2>4. 交出登记码</h2><p>这个钱包可以使用。把下面的登记码发给部署人员，对方会打电话与你核对地址。</p><textarea readOnly rows={7} className="mono" value={code} onFocus={(e) => e.target.select()} />
      <button className="b" onClick={() => navigator.clipboard.writeText(code).then(() => setCopied(true), () => setErr('复制失败，请手工选中复制'))}>{copied ? '已复制' : '复制登记码'}</button>
      <p>你的地址：</p><p className="mono addr">{acc!.wallet.address}</p><p>助记词请手写在纸上或刻在金属板上，离线保存一份，不要拍照或存进电脑。</p></section>}
  </main>;
}
mount(<Enroll />);
