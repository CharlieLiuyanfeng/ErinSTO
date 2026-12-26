import { Wallet, id } from "ethers";
import { KEYS, PARAMS, TX, sleep } from "./env.mjs";
import { execAsGovernance } from "./safe.mjs";

export const HOLDINGS = [400_000n, 250_000n, 200_000n, 100_000n, 50_000n]; // 第 6 名虚构股东只在白名单,没有持仓
export const CASH = 5_000_000n * 10n ** 6n;

const wait = async (p) => (await p).wait();

export async function publishNav(c, provider, navPerToken) {
  const submitter = new Wallet(KEYS.navSubmitter, provider), reviewer = new Wallet(KEYS.navReviewer, provider);
  await wait(c.NavOracle.connect(submitter).proposeNav(id(`demo-report-${navPerToken}`), 202612, navPerToken * PARAMS.genesisSupply, navPerToken, 0, TX));
  await wait(c.NavOracle.connect(reviewer).approveNav(await c.NavOracle.proposedReportId(), TX));
  // eth_call 使用最新区块的时间戳,所以按区块时间等待
  const start = (await c.NavOracle.version((await c.NavOracle.versionCount()) - 1n)).startsAt;
  while (BigInt((await provider.getBlock("latest")).timestamp) < start) await sleep(500);
}

export async function seed(c, provider, safeAddress, log = console.log) {
  if (await c.EquityToken.genesisDone()) throw new Error("初始发行已经完成,不能重复。请先 npm run deploy 部署一套新合约");
  const compliance = new Wallet(KEYS.compliance, provider), treasurer = new Wallet(KEYS.treasurer, provider);
  const people = KEYS.shareholders.map((k) => new Wallet(k, provider));
  let n = await compliance.getNonce();
  const registers = [];
  for (const [i, p] of people.entries()) {
    registers.push(await c.IdentityRegistry.connect(compliance).register(p.address, id(`demo-investor-${i + 1}`), { ...TX, nonce: n++, gasLimit: 500_000 }));
  }
  await Promise.all(registers.map((t) => t.wait()));
  log(`  已登记 ${people.length} 名虚构股东`);

  await execAsGovernance({
    safeAddress, signerKeys: KEYS.governanceSigners, sender: new Wallet(KEYS.deployer, provider), to: c.EquityToken.target,
    data: c.EquityToken.interface.encodeFunctionData("genesisMint", [people.slice(0, HOLDINGS.length).map((p) => p.address), HOLDINGS]),
  });
  log(`  已向 ${HOLDINGS.length} 人发行 ${PARAMS.genesisSupply} 枚`);

  n = await treasurer.getNonce();
  const mints = [];
  for (const p of people) mints.push(await c.DevVoucher.connect(treasurer).mint(p.address, CASH, { ...TX, nonce: n++, gasLimit: 200_000 }));
  await Promise.all(mints.map((t) => t.wait()));
  await Promise.all(people.map((p) => wait(c.DevVoucher.connect(p).approve(c.ShareMarket.target, 2n ** 256n - 1n, TX))));
  log("  已发放测试凭证");

  await publishNav(c, provider, 10_000_000n);
  log("  首个 NAV 10.00 已生效");
}
