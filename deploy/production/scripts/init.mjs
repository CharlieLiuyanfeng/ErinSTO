// 生成正式链的全部密钥、创世配置和数据库密码。只能运行一次:已有密钥时拒绝覆盖。
// 用法见 README.md。不会在屏幕上显示任何私钥。
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire("/sto/devnet/package.json");
const { SigningKey, Wallet, computeAddress, encodeRlp } = require("ethers");
const OUT = process.env.OUT ?? "/work", NODES = 4, DIRECTORS = 5, SUBNET = "172.30.58";
const chainId = Number(process.env.CHAIN_ID);
if (!Number.isSafeInteger(chainId) || chainId <= 0 || chainId === 20260) throw new Error("请在 .env 设置正式链的 CHAIN_ID,不能用测试链的 20260");
for (const d of ["secrets/nodes/node1/key", "secrets/app/roles.json", "secrets/app/master.key", "secrets/db_password", "config/genesis.json", "deployment/production.json"]) if (existsSync(resolve(OUT, d))) throw new Error(`${d} 已存在。覆盖会让现有的链和数据永久无法使用,所以不处理`);

const write = (name, text, mode = 0o600) => {
  const f = resolve(OUT, name);
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(f, text, { mode, flag: "wx" });
};
const json = (v) => JSON.stringify(v, null, 2) + "\n";
const newKey = () => Wallet.createRandom().privateKey;

const nodes = Array.from({ length: NODES }, newKey);
const BESU_UID = 1000; // Besu 镜像以 uid 1000 运行,其余密钥只有 root 能读
nodes.forEach((k, i) => {
  const dir = `secrets/nodes/node${i + 1}`;
  write(`${dir}/key`, k);
  for (const f of [dir, `${dir}/key`]) chownSync(resolve(OUT, f), BESU_UID, BESU_UID);
});
// QBFT 创世区块的 extraData:32 字节空白、验证节点地址、无投票、第 0 轮、无签名
const extraData = encodeRlp(["0x" + "00".repeat(32), nodes.map((k) => computeAddress(k)).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)), [], "0x", []]);
write("config/genesis.json", json({
  config: { chainId, londonBlock: 0, shanghaiTime: 0, cancunTime: 0, zeroBaseFee: true, qbft: { blockperiodseconds: 2, epochlength: 30000, requesttimeoutseconds: 4 } },
  nonce: "0x0", timestamp: "0x0", gasLimit: "0x3938700", difficulty: "0x1",
  mixHash: "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365", coinbase: "0x0000000000000000000000000000000000000000", alloc: {}, extraData,
}), 0o644);
write("config/static-nodes.json", json(nodes.map((k, i) => `enode://${SigningKey.computePublicKey(k, false).slice(4)}@${SUBNET}.${11 + i}:30303`)), 0o644);

chmodSync(resolve(OUT, "config"), 0o755); // 创世配置不含机密

const names = ["deployer", "compliance", "navSubmitter", "navReviewer", "auditor", "treasurer", "treasuryReviewer", "reconciler", "service"];
write("secrets/app/roles.json", json({ ...Object.fromEntries(names.map((n) => [n, newKey()])), governanceSigners: Array.from({ length: DIRECTORS }, newKey) }));
write("secrets/app/master.key", randomBytes(32).toString("hex") + "\n");
const password = randomBytes(32).toString("hex");
write("secrets/db_password", password);
write("secrets/app/database_url", `postgres://sto:${password}@db:5432/sto\n`);
mkdirSync(resolve(OUT, "deployment"), { recursive: true });
console.log(`已生成 ${NODES} 个节点、${DIRECTORS} 名董事和其他岗位的新密钥,chainId ${chainId}。文件在 secrets/ 和 config/。`);
