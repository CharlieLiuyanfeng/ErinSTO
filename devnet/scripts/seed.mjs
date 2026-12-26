import { connect, readJson, requireLocalChain, writeJson } from "../lib/env.mjs";
import { attach } from "../lib/plan.mjs";
import { seed } from "../lib/seed.mjs";

const provider = connect();
await requireLocalChain(provider);
console.log("写入虚构数据:");
writeJson("seed.json", await seed(attach(readJson("local.json"), provider)));
console.log("已写入 deployments/seed.json");
