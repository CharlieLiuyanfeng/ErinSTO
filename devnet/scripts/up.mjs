import { execFileSync } from "node:child_process";
import { CHAIN_NAME, RPC_URLS, ROOT, connect, sleep } from "../lib/env.mjs";

try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  console.error("Docker 没有运行或没有安装。请先打开 Docker Desktop,等它显示正在运行后再试");
  process.exit(1);
}
try {
  execFileSync("docker", ["compose", "up", "-d"], { cwd: ROOT, stdio: "inherit" });
} catch {
  console.error("节点没有启动,原因见上方 Docker 的输出。常见原因是本机 8545 至 8548 或 9545 端口已被占用");
  process.exit(1);
}
const nodes = RPC_URLS.map((u) => connect(u));
const deadline = Date.now() + 120_000;
let heights = [];
const first = [];
while (Date.now() < deadline) {
  heights = await Promise.all(nodes.map((p) => p.send("eth_blockNumber", []).then(Number, () => null)));
  heights.forEach((h, i) => { if (h !== null) first[i] ??= h; });
  if (heights.every((h, i) => h !== null && h > first[i])) {
    console.log(`${CHAIN_NAME}:4 个节点都在出块,当前高度 ${Math.max(...heights)}`);
    process.exit(0);
  }
  await sleep(1000);
}
console.error(`120 秒内没有全部就绪,各节点高度:${heights.map((h) => h ?? "无响应").join("、")}。请运行 docker compose logs 查看`);
process.exit(1);
