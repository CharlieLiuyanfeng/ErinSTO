// 故障演练:停 1 个节点应继续出块,停 2 个应停止,恢复后应继续
import { execFileSync } from "node:child_process";
import { ROOT, connect, sleep } from "../lib/env.mjs";

const compose = (...a) => execFileSync("docker", ["compose", ...a], { cwd: ROOT, stdio: "pipe" });
const p = connect();
const height = async () => Number(await p.send("eth_blockNumber", []));
let failed = false;
const report = (pass, msg) => { console.log(`${pass ? "✓" : "✗"} ${msg}`); failed ||= !pass; };

try {
  compose("stop", "node4");
  let a = await height();
  await sleep(15_000);
  let b = await height();
  report(b > a, `停 1 个节点:高度 ${a} → ${b}`);

  compose("stop", "node3");
  await sleep(3_000);
  a = await height();
  await sleep(15_000);
  b = await height();
  report(b === a, `停 2 个节点:高度 ${a} → ${b}`);
} finally {
  compose("start", "node3", "node4");
}
const stuck = await height(), t = Date.now();
while (Date.now() - t < 240_000 && (await height()) <= stuck) await sleep(1000);
report((await height()) > stuck, `恢复节点后 ${Math.round((Date.now() - t) / 1000)} 秒重新出块`);
process.exit(failed ? 1 : 0);
