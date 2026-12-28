// 只建立管理账户，不写入公司、股东、发行和净值。之后由各岗位在管理后台「系统初始化」里完成。
import fs from 'node:fs';
import type { Hex } from 'viem';
import { boot } from '../server/main.ts';
import { closeDb, one } from '../server/db.ts';
import { config } from '../server/config.ts';
import { createUser, type Role } from '../server/auth.ts';
import { isLive } from '../server/launch.ts';
import { PASSWORD, PIN } from './client.ts';

/** 设为 1 时，董事和审计机构按自持密钥建立，与正式环境相同。签名由 test/device.ts 模拟的硬件钱包完成 */
const selfCustody = process.env.SELF_CUSTODY === '1';
const deviceWallet = async (key: Hex) => (await import('../test/device.ts')).walletOf(key);

export async function createStaff(log = console.log) {
  if (config.production) throw new Error('这个脚本使用公开的测试密码,不能用于正式环境。请运行 npm run staff:production。');
  if (await one('SELECT 1 FROM users LIMIT 1')) throw new Error('数据库里已有账户。如需重来,请先部署新合约并运行 npm run reset。');
  if (await isLive()) throw new Error('这套合约已经发行过股权,不能重新初始化。请先部署新合约并运行 npm run reset。');
  const k = JSON.parse(fs.readFileSync(config.keysFile, 'utf8'));
  const staff: [string, Role, string, Hex][] = [
    ...k.governanceSigners.map((x: Hex, i: number): [string, Role, string, Hex] => [`director${i + 1}`, 'director', `董事${'甲乙丙丁戊己庚'[i]}`, x]),
    ['compliance', 'compliance', '合规官', k.compliance], ['navsubmit', 'nav_submitter', '净值提交人', k.navSubmitter], ['navreview', 'nav_reviewer', '净值复核人', k.navReviewer],
    ['auditor', 'auditor', '审计机构', k.auditor], ['treasurer', 'treasurer', '出纳', k.treasurer], ['reviewer', 'treasury_reviewer', '资金复核人', k.treasuryReviewer], ['reconciler', 'reconciler', '对账员', k.reconciler]];
  for (const [username, role, displayName, privateKey] of staff) await createUser({ username, role, displayName, ...(selfCustody && ['director', 'auditor'].includes(role) ? { wallet: await deviceWallet(privateKey) } : { privateKey }), password: PASSWORD, pin: PIN });
  log(`已建立 ${staff.length} 个管理账户`);
}
if (import.meta.main) {
  await boot(); await createStaff(); await closeDb();
  console.log(`\n登录密码都是 ${PASSWORD},交易密码都是 ${PIN}。\n运行 npm start 后,用 director1 登录管理后台,从「系统初始化」开始。`);
  process.exit(0);
}
