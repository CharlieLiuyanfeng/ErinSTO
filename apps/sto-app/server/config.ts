import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const env = process.env;
/** 正式环境的机密放在文件里：设置 名称_FILE 即从文件读取，避免出现在环境变量和进程列表中 */
const secret = (name: string): string => { const f = env[name + '_FILE']; return f ? fs.readFileSync(f, 'utf8').trim() : env[name] ?? ''; };
const production = env.PRODUCTION === '1';

export type ContractName =
  | 'AccessManager' | 'GovernanceMultisig' | 'IdentityRegistry' | 'ShareToken' | 'NavOracle'
  | 'ShareExchange' | 'CashVoucher' | 'DividendDistributor' | 'CaseController' | 'CorporateActions'
  | 'ShareholderMeeting' | 'GovernanceGuard';

export interface Deployment {
  chainId: number; rpcUrl: string; deployedBlock: number;
  params?: { noticePeriodSeconds?: number; adminDelaySeconds?: number; meetingNoticeSeconds?: number; meetingVotingSeconds?: number };
  contracts: Partial<Record<ContractName, `0x${string}` | null>>;
}

export const config = {
  production,
  /** 显示在页眉和登录页的提示。正式环境默认不显示，演练时用 SITE_NOTICE 写明数据是虚构的 */
  notice: production ? env.SITE_NOTICE ?? '' : '本地测试环境，数据均为虚构',
  /** 每个 IP 每分钟最多尝试登录、注册、取验证码的次数，0 为不限 */
  loginRate: Number(env.LOGIN_RATE ?? (production ? 30 : 0)),
  port: Number(env.PORT ?? 4600),
  host: env.HOST ?? '127.0.0.1',
  databaseUrl: secret('DATABASE_URL'),              // 空值：使用内嵌的 PGlite
  dataDir: env.DATA_DIR ?? path.join(ROOT, 'data'),
  deploymentFile: path.resolve(ROOT, env.DEPLOYMENT_FILE ?? '../../devnet/deployments/local.json'),
  keysFile: path.resolve(ROOT, env.LOCAL_KEYS_FILE ?? '../../devnet/deployments/local-keys.json'),
  sessionHours: Number(env.SESSION_HOURS ?? 8),
  govThreshold: Number(env.GOV_THRESHOLD ?? 3),
  keeperSeconds: Number(env.KEEPER_SECONDS ?? 3),
  secureCookie: env.SECURE_COOKIE === '1',
};

/** 主密钥：加密个人信息和托管私钥。首次启动自动生成在数据目录，正式环境必须事先生成并备份，不自动生成。 */
export function masterKey(): Buffer {
  const given = secret('MASTER_KEY');
  if (given) {
    const k = Buffer.from(given, 'hex');
    if (k.length !== 32) throw new Error('MASTER_KEY 必须是 64 位十六进制');
    return k;
  }
  if (production) throw new Error('正式环境必须用 MASTER_KEY_FILE 指定主密钥文件');
  const f = path.join(config.dataDir, 'master.key');
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.getRandomValues(Buffer.alloc(32)).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
}

export function loadDeployment(): Deployment {
  if (!fs.existsSync(config.deploymentFile)) throw new Error(`找不到部署结果文件：${config.deploymentFile}。请先启动本地链并部署合约。`);
  const d = JSON.parse(fs.readFileSync(config.deploymentFile, 'utf8')) as Deployment;
  if (env.RPC_URL) d.rpcUrl = env.RPC_URL;
  if (production) return d; // 正式环境由 server/production.ts 检查
  // 测试环境只允许连本机的测试链，防止本地测试密钥误用到真实网络。
  const h = new URL(d.rpcUrl).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]', 'host.docker.internal'].includes(h)) throw new Error(`测试环境只允许连接本机测试链，当前 RPC 是 ${h}`);
  return d;
}
