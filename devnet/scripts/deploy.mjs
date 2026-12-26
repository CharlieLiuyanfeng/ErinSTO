import { CHAIN_ID, KEYS, RPC_URL, writeJson } from "../lib/env.mjs";
import { deployAll, toJson } from "../lib/plan.mjs";

console.log("部署合约:");
const d = await deployAll();
writeJson("local.json", toJson(d, RPC_URL, CHAIN_ID));
writeJson("local-keys.json", { _warning: "公开的测试密钥,只能用于本地链", ...KEYS });
for (const name of Object.keys(d.prototype)) writeJson(`abi/${name}.json`, d.artifacts[name].abi);
console.log("已写入 deployments/local.json、local-keys.json 和 abi/");
