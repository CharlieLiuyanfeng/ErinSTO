import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { dryRun, has, nowOnChain, read, send } from './chain.ts';
import { distributions, orders } from './views.ts';
import { syncEvents, events } from './indexer.ts';
import { AppError } from './errors.ts';

/** 定时任务。只调用任何人都能调用的函数,重复执行不会出错;失败只记日志,下一轮重试。 */
export function startKeeper(key: Hex, seconds: number, log: (m: string) => void): () => void {
  const account = privateKeyToAccount(key), who = { userId: null, account };
  let busy = false, stopped = false;
  const quiet = new Map<string, number>(); // 同一任务失败后退避 60 秒,避免刷屏
  const run = async (name: string, contract: Parameters<typeof send>[1], fn: string, args: unknown[]) => {
    if ((quiet.get(name) ?? 0) > Date.now()) return;
    try { await dryRun(account.address, contract as any, fn, args); await send(who, contract, fn, args); log(`定时任务:${name}`); }
    catch (e) { quiet.set(name, Date.now() + 60_000); log(`定时任务失败:${name}:${(e as AppError).message}`); }
  };
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      await syncEvents();
      const now = await nowOnChain();
      // 先除息,再让到期的净值或区间生效,最后处理挂单
      if (has('DividendDistributor')) for (const d of await distributions()) if (d.status === 'approved' && d.recordAt < now) await run(`第 ${d.id} 次分红生成快照`, 'DividendDistributor', 'finalizeSnapshot', [BigInt(d.id)]);
      const [navs, bands, versions] = await Promise.all([events('NavOracle', 'NavReviewed'), events('NavOracle', 'BandScheduled'), events('NavOracle', 'PriceVersionCreated')]);
      const lastV = versions.at(-1)?.ts ?? 0;
      // 首个净值之前没有价格版本，区间单独到期不需要处理，会随首个净值一起生效
      const due = [...navs.filter((e) => e.args.approved && !versions.some((v) => v.args.navId === e.args.navId)), ...(versions.length ? bands : [])].some((e) => Number(e.args.effectiveAt) <= now && Number(e.args.effectiveAt) > 0 && (e.name === 'NavReviewed' || Number(e.args.effectiveAt) > lastV));
      if (due) await run('净值或区间生效', 'NavOracle', 'sync', []);
      const all = await orders();
      for (const o of all) if (o.status === 'rofr') {
        const parties = await read<any[]>('ShareExchange', 'rofrParties', [BigInt(o.id)]);
        if (o.rofrEndsAt <= now || parties.every((p) => p.responded)) await run(`挂单 ${o.id} 优先购买分配`, 'ShareExchange', 'allocateRofr', [BigInt(o.id)]);
      }
      // 拆股、减资会让全部买单作废,资金在这里解冻
      const bad = (await orders()).filter((o) => (o.status === 'expired' || o.status === 'expired_band' || (o.side === 'buy' && o.status === 'cancelled')) && !o.closedOnChain).map((o) => BigInt(o.id));
      for (const id of bad) await run(`挂单 ${id} 标记失效并解锁`, 'ShareExchange', 'closeInvalidOrders', [[id]]);
    } catch (e) { log(`定时任务出错:${(e as Error).message}`); } finally { busy = false; }
  };
  const h = setInterval(tick, seconds * 1000);
  void tick();
  return () => { stopped = true; clearInterval(h); };
}
