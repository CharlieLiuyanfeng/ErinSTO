// 写入虚构数据:用虚构公司自动走完系统初始化,再加测试资金和两名新投资人。只能对一套新部署的合约运行一次。
import fs from 'node:fs';
import { boot, buildApp } from '../server/main.ts';
import { closeDb } from '../server/db.ts';
import { config } from '../server/config.ts';
import { startKeeper } from '../server/keeper.ts';
import { createStaff } from './staff.ts';
import { Client, PASSWORD, PIN, until } from './client.ts';

const HOLDERS = Math.min(50, Math.max(3, Number(process.env.SEED_HOLDERS ?? 12)));
export const DEMO_COMPANY = { legalName: '示例公司', creditCode: '91000000MA0000000N', custodyName: '示例托管账户' };
/** 默认总股数 10,000,000 枚、每枚 1.00 元 */
export async function seed(log = console.log, { supply = 10_000_000, price = '1.00', navTotal = '10000000.00' } = {}) {
  await createStaff(log);
  const k = JSON.parse(fs.readFileSync(config.keysFile, 'utf8'));
  const app = await buildApp();
  const stop = startKeeper(k.service, 1, () => {});
  const as = (n: string) => new Client(app, n).login();
  const comp = await as('compliance'), dirs = await Promise.all(['director1', 'director2', 'director3'].map(as));

  // 与管理后台「系统初始化」相同的步骤。名册:第一名 42%,其余人递减
  await dirs[0].post('/admin/init/company', { ...DEMO_COMPANY, registeredCapital: '10000000.00', totalShares: String(supply), issuePrice: price });
  const weight = Array.from({ length: HOLDERS }, (_, i) => (i === 0 ? 0 : HOLDERS + 4 - i)), tw = weight.reduce((a, b) => a + b);
  const amounts = weight.map((x) => Math.floor((((supply * 58) / 100) * x) / tw));
  amounts[0] = supply - amounts.reduce((a, b) => a + b);
  const people = amounts.map((shares, i) => { const u = `holder${String(i + 1).padStart(2, '0')}`; return { u, kind: i === 0 ? 'corporate' : 'natural', name: i === 0 ? '示例控股有限公司' : `示例股东${String(i + 1).padStart(2, '0')}`, idNumber: 'DEMO-' + u, contact: u + '@example.invalid', beneficialOwner: i === 0 ? '示例控制人' : '', shares: String(shares) }; });
  await dirs[0].post('/admin/init/roster', { rows: people });
  const { codes } = await comp.post('/admin/init/codes');
  for (const [i, p] of people.entries()) await new Client(app, p.u).post('/activate', { code: codes[i].code, idTail: p.idNumber.slice(-4), noProxy: true, username: p.u, password: PASSWORD, pin: PIN });
  for (const r of (await comp.get('/admin/investors')).list.reverse()) await comp.post(`/admin/investors/${r.id}/approve`, {});
  log(`${HOLDERS} 名股东已开通账户并通过核对`);

  const { id } = await dirs[0].post('/admin/init/genesis', { evidenceHash: await dirs[0].doc('示例公司章程.txt', '虚构的公司章程,仅供测试。') });
  for (const d of dirs) await d.post(`/admin/proposals/${id}/sign`);
  log(`初始发行 ${supply.toLocaleString('en-US')} 枚已完成`);

  const sub = await as('navsubmit'), aud = await as('auditor'), rev = await as('navreview');
  const h = await sub.doc('示例审计报告.txt', `虚构的审计报告,仅供测试。净资产 ${navTotal} 元。`);
  const chainNow = (await sub.get('/admin/nav')).market.now;
  const nav = await sub.post('/admin/nav', { period: '示例期间', reportHash: h, cutoffAt: chainNow - 86400, navTotal });
  await aud.post(`/admin/nav/${nav.id}/sign`);
  await sub.post(`/admin/nav/${nav.id}/submit`);
  await rev.post(`/admin/nav/${nav.id}/review`, { approve: true, navTotal });
  await until('首个净值生效', async () => { const m = (await sub.get('/admin/nav')).market; return m.navState === 1 && m.version !== '0'; });
  log(`首个净值已生效:每枚 ${(Number(navTotal) / supply).toFixed(2)}`);
  for (const d of dirs) await d.post('/admin/init/live');
  log('系统已启用');

  // 启用后才开放注册:一名已准入未持股,一名待审核
  for (const [u, name] of [['new01', '孙示例'], ['new02', '赵示例']]) {
    const c = new Client(app, u);
    await c.post('/register', { username: u, password: PASSWORD, pin: PIN });
    await c.login();
    await c.post('/portal/application', { kind: 'natural', name, idNumber: 'DEMO-' + u, contact: u + '@example.invalid', noProxy: true });
  }
  await comp.post(`/admin/investors/${(await comp.get('/admin/investors')).list.find((r: any) => r.name === '孙示例').id}/approve`, {});
  log('已准入 1 名新投资人,另有 1 份申请待审核');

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
