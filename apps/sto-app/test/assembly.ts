// 联调共用:开一次股东会,让所有股东投票并等计票完成
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { q } from '../server/db.ts';
import { Client, until } from '../scripts/client.ts';

export const assembly = (app: FastifyInstance, dirs: Client[]) => {
  const cache = new Map<string, Client>();
  const client = async (u: string) => cache.get(u) ?? cache.set(u, await new Client(app, u).login()).get(u)!;
  const signAll = async (id: number) => { let r: any; for (const d of dirs) { r = await d.post(`/admin/proposals/${id}/sign`); if (r.executed) break; } assert.equal(r.executed, true); };
  const meeting = async (id: number) => (await dirs[0].get('/admin/meetings')).list.find((m: any) => m.id === id);
  const reach = (id: number, phase: string) => until(`会议 ${id} 到达 ${phase}`, async () => (await meeting(id)).phase === phase, 120_000);
  /** 召集并签满,返回链上会议编号 */
  const convene = async (motions: object[], x: object = {}): Promise<number> => {
    const { rules } = await dirs[0].get('/admin/meetings'), { proposalId } = await dirs[0].post('/admin/meetings', { title: '示例股东会', duration: rules.minVoting, motions, ...x });
    await signAll(proposalId);
    return (await q('SELECT chain_id FROM meetings WHERE proposal_id=$1', [proposalId]))[0].chain_id;
  };
  /** 当前在册、且有登录账户的股东 */
  const holders = async () => {
    const at = new Map((await q('SELECT i.member_no, u.username FROM investors i JOIN users u ON u.id=i.user_id')).map((r) => [r.member_no, r.username as string]));
    await q("UPDATE users SET failures=0, locked_until=NULL WHERE role='shareholder'"); // 前面的用例可能锁定过账户
    return Promise.all((await dirs[0].get('/admin/register')).rows.map(async (r: any) => ({ c: await client(at.get(r.memberNo)!), balance: BigInt(r.balance), memberNo: r.memberNo as string })));
  };
  /** 全体股东投同意票,返回各项决议 */
  const adopt = async (motions: object[], choice = 1): Promise<any[]> => {
    const id = await convene(motions), all = await holders();
    await reach(id, 'voting');
    await Promise.all(all.map((h) => h.c.post(`/portal/meetings/${id}/vote`, { choices: motions.map(() => choice) })));
    await reach(id, 'finalized'); // 全部投完后定时任务提前计票
    return (await meeting(id)).motions;
  };
  return { signAll, meeting, reach, convene, holders, adopt, client };
};
