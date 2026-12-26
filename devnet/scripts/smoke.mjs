// 另外部署一套合约来检查,不影响 deployments/local.json 指向的那一套
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { KEYS, TX } from "../lib/env.mjs";
import { deployAll } from "../lib/plan.mjs";
import { HOLDINGS, publishNav, seed } from "../lib/seed.mjs";
import { execAsGovernance } from "../lib/safe.mjs";

const quiet = () => {};
const d = await deployAll(quiet);
const { provider, safeAddress, prototype: c } = d;
await seed(c, provider, safeAddress, quiet);

const [seller, buyer, , , , newcomer] = KEYS.shareholders.map((k) => new Wallet(k, provider));
const wait = async (p) => (await p).wait();
const reverts = (p, contract, name) => assert.rejects(p, (e) => {
  const data = e.data ?? e.info?.error?.data;
  assert.equal(data ? contract.interface.parseError(data)?.name : e.shortMessage, name);
  return true;
});
let n = 0;
const ok = (msg) => console.log(`✓ ${++n}. ${msg}`);
const PRICE = 10_500_000n; // 10.50
const expiry = async () => BigInt((await provider.getBlock("latest")).timestamp + 86_400);

assert.equal(await c.EquityToken.balanceOf(seller.address), HOLDINGS[0]);
assert.equal(await c.EquityToken.activeHolderCount(), 5n);
ok("多签完成初始发行,持仓人数为 5");

await assert.rejects(execAsGovernance({ safeAddress, signerKeys: KEYS.governanceSigners.slice(0, 2), sender: seller,
  to: c.EquityToken.target, data: "0x" }), /需要 3 个签名/);
await reverts(c.EquityToken.connect(seller).setMaxHolders.staticCall(10), c.EquityToken, "AccessControlUnauthorizedAccount");
ok("两个签名不够;股东不能改人数上限");

await reverts(c.EquityToken.connect(seller).transfer.staticCall(buyer.address, 1), c.EquityToken, "TransferRejected");
ok("股东之间不能直接转账");

await reverts(c.ShareMarket.connect(seller).createOrder.staticCall(1000, 11_010_000n, await expiry(), "0x" + "0".repeat(40)), c.NavOracle, "PriceOutOfBand");
ok("11.01 超出区间,不能挂单");

const create = async (amount, price) => {
  const id = await c.ShareMarket.orderCount();
  await wait(c.ShareMarket.connect(seller).createOrder(amount, price, await expiry(), "0x" + "0".repeat(40), TX));
  return id;
};
const order = await create(1000n, PRICE);
const before = await c.DevVoucher.balanceOf(seller.address);
await wait(c.ShareMarket.connect(newcomer).fillOrder(order, 400n, TX));
assert.equal(await c.EquityToken.balanceOf(newcomer.address), 400n);
assert.equal((await c.DevVoucher.balanceOf(seller.address)) - before, 400n * PRICE);
assert.equal((await c.ShareMarket.order(order)).remaining, 600n);
assert.equal(await c.EquityToken.activeHolderCount(), 6n);
ok("新人部分成交 400 枚,股权与凭证同时交割,人数变为 6");

await publishNav(c, provider, 9_000_000n); // 区间变为 8.10 至 9.90
await reverts(c.ShareMarket.connect(buyer).fillOrder.staticCall(order, 1n), c.ShareMarket, "OrderOutOfBand");
await wait(c.ShareMarket.connect(new Wallet(KEYS.service, provider)).expireOrders([order], TX));
assert.equal(await c.EquityToken.availableBalanceOf(seller.address), HOLDINGS[0] - 400n);
ok("NAV 降到 9.00 后旧挂单不能成交,标记后解锁");

console.log(`全部 ${n} 项通过`);
