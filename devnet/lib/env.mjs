import { HDNodeWallet, JsonRpcProvider, Mnemonic, Network } from "ethers";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CHAIN_NAME = "HECHAIN"; // 只用于显示
/** 正式部署时由 deploy/production 设为 1:密钥从文件读取,不使用公开的测试密钥 */
export const PRODUCTION = process.env.PRODUCTION === "1";
const DEVNET_CHAIN_ID = 20260;
export const CHAIN_ID = PRODUCTION ? Number(process.env.CHAIN_ID) : DEVNET_CHAIN_ID;
export const RPC_URLS = [8545, 8546, 8547, 8548].map((p) => `http://127.0.0.1:${p}`);
export const RPC_URL = process.env.RPC_URL ?? RPC_URLS[0];
export const CONTRACTS_DIR = resolve(process.env.CONTRACTS_DIR ?? resolve(ROOT, "../contracts/v1"));

// Foundry 与 Hardhat 默认使用的公开助记词。任何人都知道这些私钥,绝不能用于本地以外的网络。
const MNEMONIC = "test test test test test test test test test test test junk";
const root = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(MNEMONIC), "m/44'/60'/0'/0");
export const key = (i) => root.deriveChild(i).privateKey;

/** 正式环境里,董事和审计机构的私钥在本人的硬件钱包中,这里只有登记过的地址 */
function productionKeys() {
  const wallets = resolve(process.env.DEPLOYMENTS_DIR, "wallets.json");
  if (!existsSync(wallets)) throw new Error("还没有核对硬件钱包,找不到 wallets.json。请先运行 npm run wallets:check");
  const { governanceSigners, auditor } = JSON.parse(readFileSync(wallets, "utf8"));
  if (governanceSigners?.length !== 5 || !auditor) throw new Error("wallets.json 不完整,请重新运行 npm run wallets:check");
  return { ...JSON.parse(readFileSync(process.env.ROLE_KEYS_FILE, "utf8")), governanceSigners, auditor };
}

export const KEYS = PRODUCTION ? productionKeys() : {
  deployer: key(0),
  governanceSigners: [1, 2, 3, 4, 5].map(key),
  compliance: key(6),
  navSubmitter: key(7),
  navReviewer: key(8),
  auditor: key(9),
  treasurer: key(10),
  treasuryReviewer: key(11),
  reconciler: key(12),
  service: key(13),
  shareholders: [20, 21, 22, 23, 24, 25].map(key),
};

function seconds(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} 必须是非负整数秒,当前为 ${raw}`);
  return Number(raw);
}

function required(name) {
  throw new Error(`正式部署必须设置 ${name}`);
}

export const PARAMS = {
  // 股权名称和代码写进合约,部署后不能改。正式部署前用环境变量指定,初始化页面会显示出来供董事核对
  name: process.env.SHARE_NAME?.trim() || (PRODUCTION ? required("SHARE_NAME") : "Demo Equity"),
  symbol: process.env.SHARE_SYMBOL?.trim() || (PRODUCTION ? required("SHARE_SYMBOL") : "DEMO"),
  currency: "CNY",
  bandBps: 3000, // ±30%。合约允许 1 至 5000,部署后可由治理多签修改
  noticePeriod: seconds("NOTICE_PERIOD_SECONDS", PRODUCTION ? 86400 : 10),
  navValidity: seconds("NAV_VALIDITY_SECONDS", 180 * 86400),
  rofrEnabled: true,
  rofrNotice: seconds("ROFR_NOTICE_SECONDS", PRODUCTION ? 30 * 86400 : 60),
  caseDelay: 0,
  caseTtl: 30 * 86400,
  adminDelay: seconds("ADMIN_DELAY_SECONDS", 48 * 3600),
  meetingNotice: seconds("MEETING_NOTICE_SECONDS", PRODUCTION ? 15 * 86400 : 60),
  meetingVoting: seconds("MEETING_VOTING_SECONDS", PRODUCTION ? 86400 : 60),
  governanceThreshold: 3,
};

export function connect(url = RPC_URL) {
  const network = Network.from(CHAIN_ID);
  return new JsonRpcProvider(url, network, { staticNetwork: network, pollingInterval: 300, cacheTimeout: -1 });
}

/** 测试时确认连的是本机测试链,防止把公开密钥用到别处;正式部署时确认连的不是测试链 */
export async function requireLocalChain(provider) {
  const host = new URL(RPC_URL).hostname;
  if (PRODUCTION) {
    if (!Number.isSafeInteger(CHAIN_ID) || CHAIN_ID <= 0 || CHAIN_ID === DEVNET_CHAIN_ID) throw new Error("正式链的 CHAIN_ID 没有设置,或者用了测试链的编号");
  } else if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) throw new Error(`只允许连接本机节点,当前为 ${host}`);
  let id;
  try {
    id = Number(await provider.send("eth_chainId", []));
  } catch {
    throw new Error(`连不上 ${RPC_URL},请先运行 npm run up`);
  }
  if (id !== CHAIN_ID) throw new Error(`chainId 应为 ${CHAIN_ID},实际为 ${id}`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 固定 Gas 上限,省去估算;3,000 万是合约说明建议的区块上限
export const TX = { gasPrice: 0n, type: 0, gasLimit: 30_000_000n };

export const DEPLOYMENTS_DIR = resolve(process.env.DEPLOYMENTS_DIR ?? resolve(ROOT, "deployments"));
export function writeJson(name, value) {
  const file = resolve(DEPLOYMENTS_DIR, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
export const readJson = (name) => JSON.parse(readFileSync(resolve(DEPLOYMENTS_DIR, name), "utf8"));
