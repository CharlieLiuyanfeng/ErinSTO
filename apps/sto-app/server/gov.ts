import fs from 'node:fs';
import path from 'node:path';
import { concat, zeroAddress, type Abi, type Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { ROOT, type ContractName } from './config.ts';
import { addr, dep, encode, explain, pub, send, serviceAccount, signerOf } from './chain.ts';
import { audit, one, q, type Row } from './db.ts';
import { fail } from './errors.ts';

const abi = JSON.parse(fs.readFileSync(path.join(ROOT, 'abi/safe.json'), 'utf8')) as Abi;
const safe = <T>(functionName: string) => pub.readContract({ address: addr('GovernanceMultisig'), abi, functionName } as any) as Promise<T>;
export const safeInfo = async () => {
  const [nonce, threshold, owners] = await Promise.all([safe<bigint>('nonce'), safe<bigint>('getThreshold'), safe<Hex[]>('getOwners')]);
  return { nonce, threshold: Number(threshold), owners };
};
const types = { SafeTx: [
  { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
  { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' },
  { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' }] } as const;

/** 预检：以多签地址模拟目标调用，提前暴露会失败的提案 */
async function preflight(target: Hex, data: Hex) {
  try { await pub.call({ account: addr('GovernanceMultisig'), to: target, data }); } catch (e) { throw explain(e); }
}

export async function propose(userId: number, p: { kind: string; title: string; detail: object; contract: ContractName; fn: string; args: unknown[]; evidence?: string }) {
  const target = addr(p.contract), data = encode(p.contract, p.fn, p.args);
  await preflight(target, data);
  if (await one("SELECT 1 FROM gov_proposals WHERE status='open' AND target=$1 AND data=$2", [target, data])) fail('相同内容的提案已在签署中', 'DUPLICATE_PROPOSAL', 409);
  const r = await one('INSERT INTO gov_proposals(kind,title,detail,target,data,evidence_hash,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [p.kind, p.title, JSON.stringify(p.detail), target, data, p.evidence ?? null, userId]);
  await audit(userId, '发起治理提案', { id: r!.id, title: p.title });
  return r!.id as number;
}

/** 签名绑定多签当前 nonce。别的提案先执行后 nonce 改变，旧签名作废，需要重新签署。 */
export async function sign(proposalId: number, userId: number) {
  const p = (await one('SELECT * FROM gov_proposals WHERE id=$1', [proposalId])) ?? fail('提案不存在', 'NOT_FOUND', 404);
  if (p.status !== 'open') fail('提案已结束', 'CLOSED', 409);
  const acct = await signerOf(userId);
  const info = await safeInfo();
  if (!info.owners.some((o) => o.toLowerCase() === acct.address.toLowerCase())) fail('你不是治理多签的签名人', 'NOT_OWNER', 403);
  await preflight(p.target, p.data);
  if (await one('SELECT 1 FROM gov_signatures WHERE proposal_id=$1 AND signer=$2 AND nonce=$3', [proposalId, acct.address, info.nonce.toString()]) && 'self' in acct) return finish(p, userId, info, serviceAccount()); // 已签过，只重试执行
  const signature = await acct.signTypedData({
    domain: { chainId: dep.chainId, verifyingContract: addr('GovernanceMultisig') }, types, primaryType: 'SafeTx',
    message: { to: p.target, value: 0n, data: p.data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress, refundReceiver: zeroAddress, nonce: info.nonce },
  });
  await q('INSERT INTO gov_signatures(proposal_id,user_id,signer,nonce,signature) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [proposalId, userId, acct.address, info.nonce.toString(), signature]);
  await audit(userId, '签署治理提案', { id: proposalId });
  // 多签交易由谁发送都可以。自持密钥的董事只签内容，不必为发送再签一次
  return finish(p, userId, info, 'self' in acct ? serviceAccount() : acct);
}

/** 签名满足门槛时执行提案 */
async function finish(p: Row, userId: number, info: Awaited<ReturnType<typeof safeInfo>>, sender: PrivateKeyAccount) {
  const proposalId = p.id as number;
  // 股东会更换董事后，离任董事之前的签名不再算数
  const owners = new Set(info.owners.map((o) => o.toLowerCase()));
  const sigs = (await q('SELECT signer, signature FROM gov_signatures WHERE proposal_id=$1 AND nonce=$2', [proposalId, info.nonce.toString()])).filter((s) => owners.has(s.signer.toLowerCase()));
  if (sigs.length < info.threshold) return { executed: false, signed: sigs.length, threshold: info.threshold };
  sigs.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
  // 同一提案只执行一次：先占住状态，失败再放回
  const claimed = await one("UPDATE gov_proposals SET status='executing' WHERE id=$1 AND status='open' RETURNING id", [proposalId]);
  if (!claimed) return { executed: false, signed: sigs.length, threshold: info.threshold };
  try {
    const r = await send({ userId, account: sender }, { address: addr('GovernanceMultisig'), abi, name: 'GovernanceMultisig' }, 'execTransaction',
      [p.target, 0n, p.data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, concat(sigs.map((s) => s.signature as Hex))]);
    await q("UPDATE gov_proposals SET status='executed', tx_hash=$2, error=NULL, closed_at=now() WHERE id=$1", [proposalId, r.hash]);
    return { executed: true, signed: sigs.length, threshold: info.threshold, hash: r.hash };
  } catch (e) {
    await q("UPDATE gov_proposals SET status='open', error=$2 WHERE id=$1 AND status='executing'", [proposalId, explain(e).message]);
    throw e;
  }
}
