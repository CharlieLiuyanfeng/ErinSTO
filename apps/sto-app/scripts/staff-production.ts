// 正式环境:按名单建立管理账户,每人一个随机的一次性密码,只在屏幕上显示这一次。
// 岗位私钥加密存入数据库后,从密钥文件里移除明文,只留定时任务用的一把。
import fs from 'node:fs';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { boot } from '../server/main.ts';
import { closeDb, one, q } from '../server/db.ts';
import { config } from '../server/config.ts';
import { checkUsername, createUser, type Role } from '../server/auth.ts';
import { open, token } from '../server/crypto.ts';
import { isLive } from '../server/launch.ts';

const TEMP_DAYS = 7;
const JOBS: [Role, string, string][] = [['compliance', '合规官', 'compliance'], ['nav_submitter', '净值提交人', 'navSubmitter'], ['nav_reviewer', '净值复核人', 'navReviewer'], ['auditor', '审计机构', 'auditor'],
  ['treasurer', '出纳', 'treasurer'], ['treasury_reviewer', '资金复核人', 'treasuryReviewer'], ['reconciler', '对账员', 'reconciler']];
export interface StaffRow { username: string; role: Role; name: string }

/** 核对名单:董事人数与治理多签的签名人数一致,其余岗位各一人,用户名和姓名都不重复 */
export function matchStaff(list: StaffRow[], keys: any): { row: StaffRow; key: Hex }[] {
  const need = (ok: unknown, m: string) => { if (!ok) throw new Error(`管理人员名单有误:${m}`); };
  need(Array.isArray(list), '应为数组');
  for (const r of list) { need(r.name?.trim() && !/[<>]|待填写/.test(r.name), `${r.username} 没有填写姓名`); checkUsername(r.username); }
  need(new Set(list.map((r) => r.username)).size === list.length, '用户名重复');
  need(new Set(list.map((r) => r.name.trim())).size === list.length, '同一个人不能担任两个岗位');
  const dirs = list.filter((r) => r.role === 'director');
  need(dirs.length === keys.governanceSigners.length, `董事应为 ${keys.governanceSigners.length} 人,名单里有 ${dirs.length} 人`);
  need(list.length === dirs.length + JOBS.length, `应有 ${dirs.length + JOBS.length} 人,名单里有 ${list.length} 人`);
  return [...dirs.map((row, i) => ({ row, key: keys.governanceSigners[i] as Hex })), ...JOBS.map(([role, label, k]) => {
    const f = list.filter((r) => r.role === role);
    need(f.length === 1, `${label}(${role})应有且只有 1 人`);
    return { row: f[0], key: keys[k] as Hex };
  })];
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error('用法:npm run staff:production -- 名单文件.json');
  if (!config.production) throw new Error('只用于正式环境。本机测试请运行 npm run staff。');
  await boot();
  if (await one('SELECT 1 FROM users LIMIT 1') || await isLive()) throw new Error('数据库里已有账户,不能重复建立。补发一次性密码请运行 npm run login:reset。');
  const keys = JSON.parse(fs.readFileSync(config.keysFile, 'utf8')), rows = matchStaff(JSON.parse(fs.readFileSync(file, 'utf8')), keys);
  const issued: [string, string, string][] = [];
  try {
    for (const { row, key } of rows) {
      const password = token().slice(0, 20);
      await createUser({ username: row.username, role: row.role, displayName: row.name.trim(), privateKey: key, password, pin: token(), tempDays: TEMP_DAYS });
      issued.push([row.username, row.name.trim(), password]);
    }
    // 逐把解密核对,确认数据库里的能用,才移除明文
    const saved = await q('SELECT address, key_enc FROM wallets');
    for (const { key } of rows) { const a = privateKeyToAccount(key).address, w = saved.find((x) => x.address === a); if (!w || open(w.key_enc) !== key) throw new Error(`${a} 的私钥没有正确保存`); }
  } catch (e) {
    await q('DELETE FROM wallets'); await q('DELETE FROM users'); // 整批撤销,可以改好名单后重来
    throw e;
  }
  fs.writeFileSync(config.keysFile, JSON.stringify({ service: keys.service }, null, 2) + '\n', { mode: 0o600 });
  await closeDb();
  console.log(`已建立 ${issued.length} 个管理账户。下面的一次性密码 ${TEMP_DAYS} 天内有效,只显示这一次,请分别当面或用加密方式交给本人:\n`);
  for (const [u, n, p] of issued) console.log(`${u.padEnd(16)} ${p}   ${n}`);
  console.log('\n密钥文件里的岗位私钥明文已移除。请马上做一次备份,数据库是这些私钥现在唯一的存放处。');
  process.exit(0);
}
