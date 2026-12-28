import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { CHAIN_ID, DEPLOYMENTS_DIR, KEYS, PRODUCTION, RPC_URL, writeJson } from "../lib/env.mjs";
import { CONTRACTS, deployAll, toJson } from "../lib/plan.mjs";

const file = PRODUCTION ? "production.json" : "local.json";
if (PRODUCTION && existsSync(resolve(DEPLOYMENTS_DIR, file))) throw new Error(`${file} 已存在,正式链上已经部署过合约。如确需重新部署,请先人工移走这个文件`);
console.log("部署合约:");
const d = await deployAll();
writeJson(file, toJson(d, RPC_URL, CHAIN_ID));
if (!PRODUCTION) {
  rmSync(resolve(DEPLOYMENTS_DIR, "seed.json"), { force: true }); // 上一套合约的虚构数据已经无效
  writeJson("local-keys.json", { _warning: "公开的测试密钥,只能用于本地链", ...KEYS });
}
for (const name of CONTRACTS) writeJson(`abi/${name}.json`, d.artifacts[name].abi);
console.log(`已写入 ${file}${PRODUCTION ? "" : "、local-keys.json"} 和 abi/`);
