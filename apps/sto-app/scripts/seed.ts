// 写入虚构数据:管理账户、股东、初始发行、首个净值、测试资金。只能对一套新部署的合约运行一次。
import fs from 'node:fs';
import type { Hex } from 'viem';
import { boot, buildApp } from '../server/main.ts';
import { closeDb, one, q } from '../server/db.ts';
import { config } from '../server/config.ts';
import { createUser, type Role } from '../server/auth.ts';
import { startKeeper } from '../server/keeper.ts';
import { propose, sign } from '../server/gov.ts';
import { Client, PASSWORD, PIN, until } from './client.ts';

const HOLDERS = Math.min(50, Math.max(3, Number(process.env.SEED_HOLDERS ?? 12)));
export async function seed(log = console.log) {
  if (await one('SELECT 1 FROM users LIMIT 1')) throw new Error('数据库里已有账户。如需重来,请先部署新合约并运行 npm run reset。');
  const k = JSON.parse(fs.readFileSync(config.keysFile, 'utf8'));
  const staff: [string, Role, string, Hex][] = [
    ...k.governanceSigners.map((x: Hex, i: number): [string, Role, string, Hex] => [`director${i + 1}`, 'director', `董事${'甲乙丙丁戊己庚'[i]}`, x]),
    ['compliance', 'compliance', '合规官', k.compliance], ['navsubmit', 'nav_submitter', '净值提交人', k.navSubmitter], ['navreview', 'nav_reviewer', '净值复核人', k.navReviewer],
    ['auditor', 'auditor', '审计机构', k.auditor], ['treasurer', 'treasurer', '出纳', k.treasurer], ['reviewer', 'treasury_reviewer', '资金复核人', k.treasuryReviewer], ['reconciler', 'reconciler', '对账员', k.reconciler]];
  for (const [username, role, displayName, privateKey] of staff) await createUser({ username, role, displayName, privateKey, password: PASSWORD, pin: PIN });
  log(`已建立 ${staff.length} 个管理账户`);

  const app = await buildApp();
  const stop = startKeeper(k.service, 1, () => {});
  const as = (n: string) => new Client(app, n).login();
  const comp = await as('compliance');
  const people = Array.from({ length: HOLDERS }, (_, i) => ({ u: `holder${String(i + 1).padStart(2, '0')}`, name: i === 0 ? '示例控股有限公司' : `示例股东${String(i + 1).padStart(2, '0')}`, corp: i === 0 }));
  const all = [...people, { u: 'new01', name: '孙示例', corp: false }, { u: 'new02', name: '赵示例', corp: false }];
  for (const p of all) {
    const c = new Client(app, p.u);
    await c.post('/register', { username: p.u, password: PASSWORD, pin: PIN });
    await c.login();
    await c.post('/portal/application', { kind: p.corp ? 'corporate' : 'natural', name: p.name, idNumber: 'DEMO-' + p.u, contact: p.u + '@example.invalid', beneficialOwner: '示例控制人', noProxy: true });
  }
  for (const r of (await comp.get('/admin/investors')).list.reverse()) if (r.name !== '赵示例') await comp.post(`/admin/investors/${r.id}/approve`, {});
  log(`已准入 ${all.length - 1} 人,另有 1 份申请待审核`);

  // 初始发行:第一名 42%,其余人递减,合计 1,000,000
  const w = await q("SELECT w.address, u.username FROM wallets w JOIN users u ON u.id=w.user_id WHERE w.active AND u.role='shareholder' ORDER BY u.id");
  const wallets = people.map((p) => w.find((x) => x.username === p.u)!.address);
  const weight = people.map((_, i) => (i === 0 ? 0 : HOLDERS + 4 - i)), tw = weight.reduce((a, b) => a + b);
  const amounts = weight.map((x) => Math.floor((580000 * x) / tw));
  amounts[0] = 1_000_000 - amounts.reduce((a, b) => a + b);
  const dirs = await q("SELECT id FROM users WHERE role='director' ORDER BY id");
  const id = await propose(dirs[0].id, { kind: 'genesis', title: `初始发行 1,000,000 枚,${HOLDERS} 名股东`, detail: {}, contract: 'ShareToken', fn: 'genesisMint', args: [wallets, amounts.map(BigInt), 1_000_000n] });
  for (const d of dirs.slice(0, 3)) await sign(id, d.id);
  log('初始发行完成');

  const sub = await as('navsubmit'), aud = await as('auditor'), rev = await as('navreview');
  const h = await sub.doc('示例审计报告.txt', '虚构的审计报告,仅供测试。净资产 10,000,000.00 元。');
  const chainNow = (await sub.get('/admin/nav')).market.now;
  const nav = await sub.post('/admin/nav', { period: '示例期间', reportHash: h, cutoffAt: chainNow - 86400, navTotal: '10000000.00' });
  await aud.post(`/admin/nav/${nav.id}/sign`);
  await sub.post(`/admin/nav/${nav.id}/submit`);
  await rev.post(`/admin/nav/${nav.id}/review`, { approve: true, navTotal: '10000000.00' });
  await until('首个净值生效', async () => { const m = (await sub.get('/admin/nav')).market; return m.navState === 1 && m.version !== '0'; });
  log('首个净值已生效:每枚 10.00');

  const tr = await as('treasurer'), tv = await as('reviewer');
  const deposit = async (u: string, name: string, amount: string, ref: string) => {
    await (await as(u)).post('/portal/deposits', { amount, payer: name, bankRef: ref });
    const row = (await tr.get('/admin/cash')).deposits.find((d: any) => d.bankRef === ref);
    await tr.post(`/admin/deposits/${row.id}/propose`, { amount, payer: name, bankRef: ref });
    await tv.post(`/admin/deposits/${row.id}/confirm`, { amount, bankRef: ref });
  };
  await deposit('holder02', '示例股东02', '500000.00', 'SEED-001');
  await deposit('holder03', '示例股东03', '300000.00', 'SEED-002');
  await deposit('new01', '孙示例', '800000.00', 'SEED-003');
  log('测试资金已入账');
  stop(); await app.close();
}
if (import.meta.main) {
  await boot(); await seed(); await closeDb();
  console.log(`\n完成。所有账户登录密码 ${PASSWORD},交易密码 ${PIN}`);
  process.exit(0);
}
