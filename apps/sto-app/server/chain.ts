import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, defineChain, BaseError, ContractFunctionRevertedError, WaitForTransactionReceiptTimeoutError, decodeErrorResult, encodeFunctionData, type Abi, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ROOT, config, loadDeployment, type ContractName, type Deployment } from './config.ts';
import { AppError, contractErrors, fail } from './errors.ts';
import { one, q } from './db.ts';
import { open } from './crypto.ts';
import { selfSigner, signTx, type SelfSigner } from './self-custody.ts';
import { CHAIN_NAME } from '../shared/chain-name.ts';

const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'abi/abis.json'), 'utf8')) as Record<string, Abi>;
const INTERNAL: ContractName[] = ['IdentityRegistry', 'ShareToken', 'NavOracle', 'ShareExchange', 'CashVoucher', 'DividendDistributor', 'CaseController', 'CorporateActions', 'ShareholderMeeting'];
/** 所有合约的错误合在一起，便于解码跨合约冒泡的 revert */
const allErrors = Object.values(raw).flat().filter((x: any, i, a) => x.type === 'error' && a.findIndex((y: any) => y.type === 'error' && y.name === x.name && y.inputs.length === x.inputs.length) === i);
export const abiOf = (n: ContractName): Abi => {
  const a = raw[n] ?? raw['I' + n];
  if (!a) throw new Error(`缺少 ${n} 的 ABI，请运行 npm run abi`);
  return [...a.filter((x: any) => x.type !== 'error'), ...allErrors] as Abi;
};

export let dep: Deployment;
export let pub: PublicClient;
let chain: ReturnType<typeof defineChain>;
const abis = {} as Record<ContractName, Abi>;

export async function connect(): Promise<void> {
  dep = loadDeployment();
  chain = defineChain({ id: dep.chainId, name: CHAIN_NAME, nativeCurrency: { name: 'none', symbol: 'NONE', decimals: 18 }, rpcUrls: { default: { http: [dep.rpcUrl] } } });
  pub = createPublicClient({ chain, transport: http(dep.rpcUrl, { batch: true }), pollingInterval: 300, cacheTime: 0 }) as PublicClient;
  const id = await pub.getChainId();
  if (id !== dep.chainId) throw new Error(`链 ID 不符：部署文件是 ${dep.chainId}，节点返回 ${id}`);
  for (const n of INTERNAL) if (raw[n] || raw['I' + n]) abis[n] = abiOf(n);
}

export const has = (n: ContractName) => Boolean(dep.contracts[n]);
export function addr(n: ContractName): Hex {
  return dep.contracts[n] ?? fail(`${n} 尚未部署`, 'NOT_DEPLOYED', 503);
}
export const read = async <T = any>(n: ContractName, fn: string, args: unknown[] = [], blockNumber?: bigint): Promise<T> => {
  try {
    return await pub.readContract({ address: addr(n), abi: abis[n], functionName: fn, args, ...(blockNumber ? { blockNumber } : {}) } as any) as T;
  } catch (e) { throw explain(e); }
};
export const encode = (n: ContractName, fn: string, args: unknown[]) => encodeFunctionData({ abi: abis[n], functionName: fn, args } as any);
export const nowOnChain = async () => Number((await pub.getBlock()).timestamp);

export function explain(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof WaitForTransactionReceiptTimeoutError) return new AppError('交易已发出，但还没有等到确认。请先刷新查看结果，不要重复提交', 'TX_PENDING', 504);
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    let name = r?.data?.errorName, args = (r?.data?.args ?? []) as any[];
    if (!name) {
      const data = findRevertData(e);
      if (data && data !== '0x') try { const d = decodeErrorResult({ abi: allErrors as Abi, data }); name = d.errorName; args = (d.args ?? []) as any[]; } catch { /* 未知错误码，按下方通用提示处理 */ }
    }
    if (name) return new AppError(contractErrors[name]?.(args) ?? `合约拒绝了这次操作（${name}）`, name, 409);
    if (r) return new AppError(`合约拒绝了这次操作(${r.reason ?? r.signature ?? '无原因'})`, 'REVERTED', 409);
    if (/fetch failed|HTTP request failed|ECONNREFUSED|timed out/i.test(e.message)) return new AppError('连接不到区块链节点，请稍后重试', 'CHAIN_DOWN', 503);
    return new AppError(e.shortMessage, 'CHAIN_ERROR', 502);
  }
  return e instanceof Error ? new AppError(e.message, 'INTERNAL', 500) : new AppError('未知错误', 'INTERNAL', 500);
}
function findRevertData(e: any): Hex | undefined {
  for (let x = e; x; x = x.cause) {
    const d = typeof x.data === 'string' ? x.data : x.data?.data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
  }
}

/** 能签名的账户：私钥由后端加密保管，或在本人的硬件钱包里 */
export type Signer = PrivateKeyAccount | SelfSigner;
/** 取用户当前有效钱包的签名账户 */
export async function signerOf(userId: number): Promise<Signer> {
  const w = await one('SELECT address, key_enc, path, xfp FROM wallets WHERE user_id=$1 AND active', [userId]);
  if (!w) return fail('账户还没有可用钱包', 'NO_WALLET', 409);
  return w.key_enc ? privateKeyToAccount(open(w.key_enc) as Hex) : selfSigner(userId, { address: w.address, path: w.path, xfp: w.xfp }, dep.chainId);
}
/** 定时任务用的账户。不带任何权限，只代发已签满的多签交易和任何人都能调用的函数 */
export function serviceAccount(): PrivateKeyAccount {
  const key = fs.existsSync(config.keysFile) ? JSON.parse(fs.readFileSync(config.keysFile, 'utf8')).service : undefined;
  return key ? privateKeyToAccount(key as Hex) : fail('没有找到定时任务的密钥，不能代发交易', 'NO_SERVICE_KEY', 503);
}

const queues = new Map<string, Promise<unknown>>();
/** 同一地址的交易排队发送，避免 nonce 冲突 */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  queues.set(key, next.catch(() => undefined));
  return next;
}

export interface SendResult { hash: Hex; block: bigint; result: any }
let afterTx: () => Promise<void> = async () => {};
export const onAfterTx = (f: () => Promise<void>) => { afterTx = f; };

/** 先模拟、再发送、再等回执。任何一步失败都抛出可直接展示的中文错误。 */
export async function send(who: { userId: number | null; account: Signer }, n: ContractName | { address: Hex; abi: Abi; name: string }, fn: string, args: unknown[]): Promise<SendResult> {
  const target = typeof n === 'string' ? { address: addr(n), abi: abis[n], name: n } : n;
  const log = (await one('INSERT INTO tx_log(user_id,contract,fn,args,status) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [who.userId, target.name, fn, JSON.stringify(args, (_, v) => typeof v === 'bigint' ? v.toString() : v), 'pending']))!.id;
  try {
    return await serial(who.account.address, async () => {
      const call = { address: target.address, abi: target.abi, functionName: fn, args, account: 'self' in who.account ? who.account.address : who.account } as any;
      const { result } = await pub.simulateContract(call);
      const gas = await pub.estimateContractGas(call);
      const nonce = await pub.getTransactionCount({ address: who.account.address, blockTag: 'pending' });
      const hash = 'self' in who.account
        ? await pub.sendRawTransaction({ serializedTransaction: await signTx(who.account, { type: 'legacy', chainId: dep.chainId, to: target.address, data: encodeFunctionData({ abi: target.abi, functionName: fn, args } as any), gasPrice: 0n, gas: gas * 3n / 2n, nonce }, `${target.name}.${fn}`) })
        : await createWalletClient({ account: who.account, chain, transport: http(dep.rpcUrl) }).writeContract({ ...call, chain, gasPrice: 0n, gas: gas * 3n / 2n, nonce });
      await q('UPDATE tx_log SET tx_hash=$2 WHERE id=$1', [log, hash]);
      const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (rcpt.status !== 'success') {
        // 模拟通过但上链失败：在同一区块状态上重放，取得具体原因
        await pub.simulateContract({ ...call, blockNumber: rcpt.blockNumber });
        fail('交易执行失败，状态未改变', 'REVERTED', 409);
      }
      await q("UPDATE tx_log SET status='ok' WHERE id=$1", [log]);
      await afterTx();
      return { hash, block: rcpt.blockNumber, result };
    });
  } catch (e) {
    const x = explain(e);
    if (x.wallet) await q('DELETE FROM tx_log WHERE id=$1', [log]); // 只是在等本人签名，还没有发出
    else await q("UPDATE tx_log SET status='failed', error=$2 WHERE id=$1", [log, `${x.code}: ${x.message}`]);
    throw x;
  }
}
/** 预检：不发送，只返回会不会失败 */
export async function dryRun(from: Hex, n: ContractName, fn: string, args: unknown[]): Promise<void> {
  try { await pub.simulateContract({ address: addr(n), abi: abis[n], functionName: fn, args, account: from } as any); } catch (e) { throw explain(e); }
}
