import { CHAIN_ID, CHAIN_NAME, RPC_URLS, connect } from "../lib/env.mjs";

console.log(`${CHAIN_NAME}(chainId ${CHAIN_ID})`);
for (const [i, url] of RPC_URLS.entries()) {
  const p = connect(url);
  try {
    const [height, peers, validators] = await Promise.all([
      p.send("eth_blockNumber", []), p.send("net_peerCount", []), p.send("qbft_getValidatorsByBlockNumber", ["latest"])]);
    console.log(`node${i + 1}  高度 ${Number(height)}  对等节点 ${Number(peers)}  验证节点 ${validators.length}`);
  } catch {
    console.log(`node${i + 1}  无响应`);
  }
}
