import { parseEventLogs, type Hex } from 'viem';
import { abiOf, dep, pub } from './chain.ts';
import type { ContractName } from './config.ts';
import { getMeta, q, setMeta, tx, type Q } from './db.ts';

const NAMES: ContractName[] = ['IdentityRegistry', 'ShareToken', 'NavOracle', 'ShareExchange', 'CashVoucher', 'DividendDistributor', 'CaseController', 'CorporateActions', 'ShareholderMeeting'];
const CHUNK = 2000n;
let running: Promise<void> | null = null;
let again = false;

/** 数据库里的事件属于哪条链：部署地址或创世块变了就必须重置，不能混用 */
export async function checkSameChain(): Promise<void> {
  const g = (await pub.getBlock({ blockNumber: 0n })).hash + ':' + dep.contracts.ShareToken;
  const old = await getMeta('chain');
  if (!old) return setMeta('chain', g).then(() => undefined);
  if (old !== g) throw new Error('本地链已重置或合约已重新部署，与数据库记录不符。请运行 npm run reset 清空本地数据后重新导入。');
}

export function syncEvents(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => { do { again = false; await pull(); } while (again); })().finally(() => { running = null; });
  return running;
}

async function pull(): Promise<void> {
  const byAddr = new Map<string, ContractName>();
  for (const n of NAMES) if (dep.contracts[n]) byAddr.set(dep.contracts[n]!.toLowerCase(), n);
  let from = BigInt((await getMeta('indexed')) ?? dep.deployedBlock - 1) + 1n;
  const head = await pub.getBlockNumber();
  while (from <= head) {
    const to = from + CHUNK - 1n < head ? from + CHUNK - 1n : head;
    const logs = await pub.getLogs({ address: [...byAddr.keys()] as Hex[], fromBlock: from, toBlock: to });
    const times = new Map<bigint, bigint>();
    await Promise.all([...new Set(logs.map((l) => l.blockNumber!))].map(async (b) => { times.set(b, (await pub.getBlock({ blockNumber: b })).timestamp); }));
    await tx(async (t) => {
      for (const l of logs) {
        const n = byAddr.get(l.address.toLowerCase())!;
        const [ev] = parseEventLogs({ abi: abiOf(n), logs: [l], strict: false }) as any[];
        if (!ev) continue;
        const args = JSON.stringify(ev.args ?? {}, (_, v) => typeof v === 'bigint' ? v.toString() : v);
        await t.query('INSERT INTO events VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
          [l.blockNumber!.toString(), l.logIndex, times.get(l.blockNumber!)!.toString(), l.transactionHash, n, ev.eventName, args]);
      }
      await project(t, from, to);
      await t.query('INSERT INTO meta VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2', ['indexed', to.toString()]);
    });
    from = to + 1n;
  }
}

export interface Ev { block: number; log_index: number; ts: number; tx_hash: string; contract: string; name: string; args: any }
export const events = async (contract: ContractName, ...names: string[]): Promise<Ev[]> =>
  (await q('SELECT * FROM events WHERE contract=$1 AND name = ANY($2) ORDER BY block, log_index', [contract, names]))
    .map((r) => ({ ...r, block: Number(r.block), ts: Number(r.ts) })) as Ev[];

/** 用链上事件推进链下单据的状态。链下表只是索引，任何时候都以链上为准，因此可以从头重放。 */
async function project(t: Q, from: bigint, to: bigint): Promise<void> {
  const evs = await t.query('SELECT contract, name, args, tx_hash, ts FROM events WHERE block BETWEEN $1 AND $2 ORDER BY block, log_index', [from.toString(), to.toString()]);
  for (const { contract, name, args: a, tx_hash, ts } of evs) {
    const on = `${contract}.${name}`;
    // 驳回后同一流水号可能对应多条记录，所以只推进处于前一状态的那一条，不改动已驳回的旧记录
    const step = { 'CashVoucher.DepositProposed': ['declared', 'proposed'], 'CashVoucher.DepositConfirmed': ['proposed', 'confirmed'], 'CashVoucher.DepositRejected': ['proposed', 'rejected'], 'CashVoucher.DepositReversed': ['confirmed', 'reversed'] }[on];
    if (step) await t.query('UPDATE deposits SET status=$3, updated_at=now() WHERE bank_ref=$1 AND status=$2', [a.bankRef, ...step]);
    else if (contract === 'CorporateActions') await corporateDone(t, name, a, tx_hash, ts);
    else if (on === 'ShareholderMeeting.MeetingProposed' || on === 'ShareholderMeeting.MeetingConvened') await t.query("UPDATE meetings SET chain_id=$2, status='onchain' WHERE notice_hash=$1", [a.noticeHash, a.meetingId]);
    else if (on === 'ShareholderMeeting.DirectorsChanged') {
      // 当选人的账户在候选时已建好但停用。离任的立即停用并退出登录
      await t.query("UPDATE users SET disabled=false WHERE role='director' AND id IN (SELECT user_id FROM wallets WHERE lower(address)=lower($1))", [a.added]);
      for (const u of await t.query("UPDATE users SET disabled=true WHERE role='director' AND id IN (SELECT user_id FROM wallets WHERE lower(address)=lower($1)) RETURNING id", [a.removed])) await t.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
    }
    else if (on === 'IdentityRegistry.InvestorRegistered') {
      const [inv] = await t.query("UPDATE investors SET status='approved', kyc_expiry=$2, decided_at=coalesce(decided_at,now()) WHERE investor_id=$1 RETURNING user_id", [a.investorId, a.kycExpiry]);
      if (inv) {
        // 从头重放时,用户可能已换过钱包:先停用其他钱包,后面的换钱包事件会再切回来
        await t.query('UPDATE wallets SET active=false WHERE user_id=$1 AND address<>$2 AND active', [inv.user_id, a.wallet]);
        await t.query('UPDATE wallets SET active=true WHERE address=$1', [a.wallet]);
      }
    } else if (on === 'IdentityRegistry.KycUpdated') await t.query('UPDATE investors SET kyc_expiry=$2 WHERE investor_id=$1', [a.investorId, a.kycExpiry]);
    else if (on === 'NavOracle.NavSubmitted') await t.query("UPDATE nav_reports SET status='submitted', nav_id=$2 WHERE report_hash=$1 AND status IN ('signed','draft')", [a.reportHash, a.navId]);
    else if (on === 'NavOracle.NavReviewed') await t.query('UPDATE nav_reports SET status=$2 WHERE nav_id=$1', [a.navId, a.approved ? 'approved' : 'rejected']);
    else if (on === 'CaseController.CaseRejected') await t.query("UPDATE wallet_requests SET status='rejected' WHERE case_id=$1", [a.caseId]);
    else if (on === 'CaseController.CaseExecuted') {
      const [w] = await t.query("UPDATE wallet_requests SET status='done' WHERE case_id=$1 RETURNING old_wallet, new_wallet", [a.caseId]);
      if (w) {
        await t.query('UPDATE wallets SET active=false WHERE address=$1', [w.old_wallet]);
        await t.query('UPDATE wallets SET active=true WHERE address=$1', [w.new_wallet]);
      }
    }
  }
}

/** 增资、回购、减资以链上事件为完成依据。每份股东会决议只能执行一次,以决议编号识别;没有股东会功能的旧记录用决议文件的哈希,回购再加钱包、数量和价格 */
async function corporateDone(t: Q, name: string, a: any, txHash: string, ts: string): Promise<void> {
  const kind = { CapitalIncreased: 'issue', CapitalReduced: 'reduce', SharesBoughtBack: 'buyback' }[name];
  if (!kind) return;
  const rows = await t.query(`UPDATE corporate_actions c SET status='executed', tx_hash=$3, executed_at=$4 WHERE kind=$1 AND coalesce(resolution_id, resolution_hash)=$2 AND status<>'cancelled'
    AND (kind<>'buyback' OR (price=$5 AND EXISTS (SELECT 1 FROM corporate_items i WHERE i.action_id=c.id AND lower(i.wallet)=$6 AND i.shares=$7))) RETURNING proposal_id`,
    [kind, a.resolutionId, txHash, ts, a.price ?? '', String(a.wallet ?? '').toLowerCase(), a.shares]);
  for (const r of rows) await t.query("UPDATE gov_proposals SET status='executed', tx_hash=$2, error=NULL, closed_at=now() WHERE id=$1 AND status IN ('open','executing')", [r.proposal_id, txHash]);
}
