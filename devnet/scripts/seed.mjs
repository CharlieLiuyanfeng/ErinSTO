import { connect, readJson, requireLocalChain } from "../lib/env.mjs";
import { attach } from "../lib/plan.mjs";
import { seed } from "../lib/seed.mjs";

const provider = connect();
await requireLocalChain(provider);
const deployment = readJson("local.json");
console.log("写入虚构数据:");
await seed(attach(deployment, provider), provider, deployment.contracts.GovernanceMultisig);
