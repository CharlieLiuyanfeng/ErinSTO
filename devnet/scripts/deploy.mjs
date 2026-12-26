import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { CHAIN_ID, KEYS, ROOT, RPC_URL, writeJson } from "../lib/env.mjs";
import { CONTRACTS, deployAll, toJson } from "../lib/plan.mjs";

console.log("部署合约:");
const d = await deployAll();
rmSync(resolve(ROOT, "deployments/seed.json"), { force: true }); // 上一套合约的虚构数据已经无效
writeJson("local.json", toJson(d, RPC_URL, CHAIN_ID));
writeJson("local-keys.json", { _warning: "公开的测试密钥,只能用于本地链", ...KEYS });
for (const name of CONTRACTS) writeJson(`abi/${name}.json`, d.artifacts[name].abi);
console.log("已写入 deployments/local.json、local-keys.json 和 abi/");
