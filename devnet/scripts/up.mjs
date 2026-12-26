import { execFileSync } from "node:child_process";
import { RPC_URLS, ROOT, connect, sleep } from "../lib/env.mjs";

execFileSync("docker", ["compose", "up", "-d"], { cwd: ROOT, stdio: "inherit" });
const nodes = RPC_URLS.map((u) => connect(u));
const deadline = Date.now() + 120_000;
let heights = [];
const first = [];
while (Date.now() < deadline) {
  heights = await Promise.all(nodes.map((p) => p.send("eth_blockNumber", []).then(Number, () => null)));
  heights.forEach((h, i) => { if (h !== null) first[i] ??= h; });
  if (heights.every((h, i) => h !== null && h > first[i])) {
    console.log(`4 个节点都在出块,当前高度 ${Math.max(...heights)}`);
    process.exit(0);
  }
  await sleep(1000);
}
console.error(`120 秒内没有全部就绪,各节点高度:${heights.map((h) => h ?? "无响应").join("、")}。请运行 docker compose logs 查看`);
process.exit(1);
