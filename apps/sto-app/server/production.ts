import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { config } from './config.ts';
import { dep, read } from './chain.ts';
import { checkSecret } from './crypto.ts';
import { getMeta, q } from './db.ts';
import { fail } from './errors.ts';
import { safeInfo } from './gov.ts';

const DEVNET_CHAIN = 20260, DEMO_PASSWORD = 'sto-demo-2026';
/** 测试链用的公开助记词，任何人都能算出这些私钥 */
const PUBLIC_MNEMONIC = 'test test test test test test test test test test test junk';

/** 正式环境的启动检查。只要有一项不符合就拒绝启动，并一次列出全部问题 */
export async function checkProduction(): Promise<void> {
  const bad: string[] = [], want = (ok: unknown, m: string) => { if (!ok) bad.push(m); };
  want(config.databaseUrl, '没有设置 PostgreSQL（DATABASE_URL_FILE）');
  want(config.secureCookie, '没有设置 SECURE_COOKIE=1');
  const company = await getMeta('company_name') ?? process.env.COMPANY_NAME;
  want(company && !company.includes('示例'), '没有设置公司在银行的户名（COMPANY_NAME）');
  want(dep.chainId !== DEVNET_CHAIN, `chainId ${DEVNET_CHAIN} 是测试链`);
  want((dep.params?.noticePeriodSeconds ?? 0) >= 86400, '合约部署时的净值公示期短于 24 小时');
  want(dep.contracts.ShareholderMeeting && dep.contracts.GovernanceGuard, '合约里没有股东会，须重新部署');
  want((dep.params?.meetingNoticeSeconds ?? 0) >= 15 * 86400, '股东会通知期短于 15 天');
  want((dep.params?.meetingVotingSeconds ?? 0) >= 86400, '股东会投票时间短于 24 小时');
  want((dep.params?.adminDelaySeconds ?? 0) >= 172800, '合约部署时的升级延时短于 48 小时');

  const known = new Set(Array.from({ length: 60 }, (_, i) => mnemonicToAccount(PUBLIC_MNEMONIC, { addressIndex: i }).address.toLowerCase()));
  const isPublic = (a: string) => known.has(a.toLowerCase());
  want(!(await safeInfo()).owners.some(isPublic), '治理多签里有公开的测试地址');
  want(!isPublic(await read<string>('NavOracle', 'auditor')), '审计签名人是公开的测试地址');
  want(!(await q('SELECT address FROM wallets')).some((w) => isPublic(w.address)), '有账户在用公开的测试私钥');
  for (const w of await q("SELECT u.username FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.role IN ('director','auditor') AND w.key_enc IS NOT NULL")) want(false, `${w.username} 的私钥还由后端保管，董事和审计机构须用自己的硬件钱包`);
  if (fs.existsSync(config.keysFile)) {
    const k = JSON.parse(fs.readFileSync(config.keysFile, 'utf8'));
    want(!k.governanceSigners && !k.auditor, '密钥文件里有董事或审计机构的私钥，这些应只在本人的硬件钱包里');
    want(!k.service || !isPublic(privateKeyToAccount(k.service as Hex).address), '定时任务在用公开的测试私钥');
    // 建立管理账户之前需要这些私钥；建立之后明文必须已经移除
    want(!k.compliance || !(await q("SELECT 1 FROM users WHERE role<>'shareholder' LIMIT 1")).length, '岗位私钥的明文还留在密钥文件里');
  }
  for (const u of await q("SELECT username, pw_hash, totp_enc, temp_until FROM users WHERE role<>'shareholder' AND NOT disabled")) {
    want(u.totp_enc || u.temp_until, `管理账户 ${u.username} 没有双重验证`);
    want(!(await checkSecret(DEMO_PASSWORD, u.pw_hash)), `管理账户 ${u.username} 在用公开的测试密码`);
  }
  if (bad.length) throw new Error(`不符合正式环境要求，拒绝启动：\n- ${bad.join('\n- ')}`);
}

/** 按 IP 限制登录类请求。只在内存里计数，重启后重新计 */
export function limitLogins(app: FastifyInstance) {
  if (!config.loginRate) return;
  const LIMITED = new Set(['/api/login', '/api/register', '/api/activate', '/api/captcha']);
  let hits = new Map<string, number>(), minute = 0;
  app.addHook('onRequest', async (req, reply) => {
    if (!LIMITED.has(req.routeOptions.url ?? '')) return;
    const m = Math.floor(Date.now() / 60_000);
    if (m !== minute) { minute = m; hits = new Map(); }
    const n = (hits.get(req.ip) ?? 0) + 1; hits.set(req.ip, n);
    if (n > config.loginRate) { reply.header('retry-after', '60'); fail('尝试过于频繁，请一分钟后再试', 'TOO_MANY', 429); }
  });
}
