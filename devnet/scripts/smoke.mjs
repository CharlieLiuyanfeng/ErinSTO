// 另外部署一套合约,用 50 名虚构股东走完整流程。不影响 deployments/local.json 指向的那一套
import assert from "node:assert/strict";
import { Contract, Wallet, id } from "ethers";
import { actions } from "../lib/actions.mjs";
import { KEYS, RPC_URLS, connect, key } from "../lib/env.mjs";
import { deployAll } from "../lib/plan.mjs";
import { execAsGovernance } from "../lib/safe.mjs";

const started = Date.now();
const NOTICE = 6, NAV = 1_000_000_000n, PRICE = 1050n, WHY = id("demo-evidence");
const d = await deployAll({ log: () => {}, noticePeriod: NOTICE, rofrEnabled: false, meetingNotice: 4, meetingVoting: 12 }); // 先测直接成交,后面再单独开启优先购买权
const { provider, sender, safeAddress, contracts: c } = d;
const a = actions(d);
const { ShareToken: token, NavOracle: oracle, CashVoucher: cash, ShareExchange: market, CaseController: cases,
  DividendDistributor: dividend, CorporateActions: corporate, ShareholderMeeting: meeting, IdentityRegistry: registry, AccessManager: manager } = c;

let n = 0;
const ok = (msg) => console.log(`✓ ${String(++n).padStart(2)}. ${msg}(${Math.round((Date.now() - started) / 1000)} 秒)`);
const equal = (actual, expected, what) => assert.equal(actual, expected, what);
const refused = async (expected, who, contract, fn, ...args) =>
  assert.equal(await sender.refusal(who, contract, fn, ...args), expected, `${fn} 应被拒绝`);
const at = Object.fromEntries(Object.entries(KEYS).filter(([, k]) => typeof k === "string").map(([r, k]) => [r, a.address(k)]));
const available = (p) => cash.availableOf(p.id);
const UNAUTHORIZED = "AccessManagedUnauthorized";
// IShareToken.TransferCode
const DIRECT_DISABLED = "TransferRejected:2", CAP_EXCEEDED = "TransferRejected:8";

// 第 1 至 4 名是大股东,第 5 至 49 名各 1,000 枚,第 50、51 名在白名单但没有持仓
const people = Array.from({ length: 51 }, (_, i) => ({ key: key(100 + i), wallet: a.address(key(100 + i)), id: id(`smoke-${i + 1}`), shares: i < 49 ? 1_000n : 0n }));
const [p1, p2, p3, seller, small] = people, [newcomer, late] = people.slice(49);
[p1.shares, p2.shares, p3.shares, seller.shares] = [300_000n, 200_000n, 100_000n, 355_000n];
const holders = people.slice(0, 49), COMPANY = await cash.companyAccount();
const holderCount = () => token.holderCount();

// ---- 权限
for (const who of [at.deployer, ...KEYS.governanceSigners.map(a.address)]) equal((await manager.hasRole(0, who)).isMember, false);
const admin = await manager.hasRole(0, safeAddress);
equal(admin.isMember, true);
equal(admin.executionDelay, 172_800n);
await assert.rejects(execAsGovernance(sender, { safeAddress, signerKeys: KEYS.governanceSigners.slice(0, 2), senderKey: KEYS.deployer,
  contract: token, fn: "setMaxHolders", args: [49] }), /需要 3 个签名/);
await refused(UNAUTHORIZED, at.deployer, token, "setMaxHolders", 49);
await refused(UNAUTHORIZED, at.deployer, registry, "setShareToken", token.target);
await refused("AccessManagerNotScheduled", safeAddress, token, "upgradeToAndCall", registry.target, "0x");
ok("部署者已无权限;两个签名不够;多签也不能跳过 48 小时直接升级");

// ---- 发行、入金、NAV
await Promise.all(people.map((p) => a.register(p.id, p.wallet)));
const badReport = await a.signReport(NAV, KEYS.navSubmitter);
await refused("InvalidAuditorSignature", at.navSubmitter, oracle, "submitNav", badReport.report, badReport.signature);
const ref = a.bankRef("mismatch");
const [effectiveAt] = await Promise.all([
  a.submitNav(NAV),
  a.govern(token, "genesisMint", holders.map((p) => p.wallet), holders.map((p) => p.shares), 1_000_000n),
  ...[p1, p2, p3, seller, newcomer, late].map((p) => a.deposit(p.id, 1_000_000_000n)),
  a.deposit(COMPANY, 1_000_000_000n),
  sender.send(KEYS.treasurer, cash, "proposeDeposit", ref, small.id, 500n, id("张三")),
]);
equal(await holderCount(), 49n);
equal(await token.totalSupply(), 1_000_000n);
await refused(UNAUTHORIZED, at.treasurer, cash, "confirmDeposit", ref, id("张三"));
await refused("PayerMismatch", at.treasuryReviewer, cash, "confirmDeposit", ref, id("李四"));
await refused("DuplicateReference", at.treasurer, cash, "proposeDeposit", ref, small.id, 500n, id("张三"));
ok("多签向 49 人发行 1,000,000 枚;入金须两人核对且姓名一致;伪造审计签名被拒");

await sender.waitUntil(effectiveAt);
await refused(DIRECT_DISABLED, seller.wallet, token, "transfer", p1.wallet, 1);
await refused("PriceOutOfBand", seller.wallet, market, "createOrder", 1, 1301, "0x" + "0".repeat(64), 86_400, false);
await refused("PriceOutOfBand", seller.wallet, market, "createOrder", 1, 699, "0x" + "0".repeat(64), 86_400, false);
await refused(null, seller.wallet, market, "createOrder", 1, 1300, "0x" + "0".repeat(64), 86_400, false);

// ---- 成交与 50 人名额
const [open, whole] = await Promise.all([a.order(seller.key, 1_000n, PRICE), a.order(small.key, 1_000n, PRICE)]);
const before = await available(seller);
await sender.send(newcomer.key, market, "fillOrder", open, 400n);
equal(await token.balanceOf(newcomer.wallet), 400n);
equal((await available(seller)) - before, 400n * PRICE);
equal((await market.getOrder(open)).remaining, 600n);
equal(await holderCount(), 50n);
ok("区间外价格和直接转账被拒;部分成交 400 枚,股款同时交割,人数到 50");

await refused(CAP_EXCEEDED, late.wallet, market, "fillOrder", open, 1n);
await refused(CAP_EXCEEDED, late.wallet, market, "fillOrder", whole, 999n);
await sender.send(late.key, market, "fillOrder", whole, 1_000n);
equal(await holderCount(), 50n);
equal(await token.balanceOf(small.wallet), 0n);
ok("第 51 人买入被拒;老股东一次全部卖给新人可以,人数仍为 50");

// ---- 优先购买权:49 名老股东在同一挂单上表态
await a.govern(market, "setRofrConfig", true, 60);
const rofr = await a.order(seller.key, 100n, 1000n);
await refused("RofrActive", p1.wallet, market, "fillOrder", rofr, 1n);
const want = new Map([[p1, 80n], [p2, 50n], [p3, 10n]]);
const others = people.filter((p) => p !== seller && p !== small);
const cashBefore = await Promise.all([p1, p2, p3].map(available));
await Promise.all(others.map((p) => sender.send(p.key, market, "subscribeRofr", rofr, want.get(p) ?? 0n)));
const [allocated] = await Promise.all([
  sender.send(KEYS.service, market, "allocateRofr", rofr),
  a.govern(market, "setRofrConfig", false, 60),
]);
for (const [i, [p, got]] of [[p1, 55n], [p2, 35n], [p3, 10n]].entries()) {
  equal(await token.balanceOf(p.wallet), p.shares + got);
  equal(cashBefore[i] - (await available(p)), got * 1000n);
}
equal(await market.orderStatus(rofr), 3n);
ok("优先购买权:认购 80、50、10 枚抢 100 枚,按持股比例分得 55、35、10,多锁的钱退回");

// ---- 提现与对账(与下面的 NAV 公示同时进行)
const lower = a.submitNav(800_000_000n);
const requestId = await cash.withdrawalCount() + 1n;
await sender.send(p1.key, cash, "requestWithdrawal", 5_000n);
await refused(UNAUTHORIZED, at.treasurer, cash, "completeWithdrawal", requestId, a.bankRef("payout"));
await sender.send(KEYS.treasuryReviewer, cash, "completeWithdrawal", requestId, a.bankRef("payout"));
const vouchers = await cash.totalVouchers();
equal(vouchers, 7_000_000_000n - 5_000n);
await sender.send(KEYS.reconciler, cash, "reconcile", vouchers - 1n, WHY);
equal(await cash.halted(), true);
await refused("SettlementHalted", p1.wallet, cash, "requestWithdrawal", 1n);
await a.govern(cash, "resume");
await sender.send(KEYS.reconciler, cash, "reconcile", vouchers, WHY);
equal(await cash.halted(), false);
ok("提现完成后凭证等额注销;托管余额少 1 分即停用,多签恢复");

// ---- 越界挂单
await sender.waitUntil(await lower);
await refused("OrderNotActive", p1.wallet, market, "fillOrder", open, 1n);
await sender.send(KEYS.service, market, "closeInvalidOrders", [open]);
equal(await market.orderStatus(open), 6n);
equal(await token.availableOf(seller.wallet), await token.balanceOf(seller.wallet));
ok("NAV 降到 8.00 后,10.50 的旧挂单不能成交,标记后股份解锁");

// ---- 分红
const total = 10_000_003n, recordAt = (await sender.now()) + 7;
const [order] = await Promise.all([
  a.order(seller.key, 500n, 800n), a.govern(dividend, "approveDistribution", total, recordAt, WHY)]);
await sender.waitUntil(recordAt);
await refused("TradingUnavailable", p1.wallet, market, "fillOrder", order, 1n);
await sender.send(KEYS.service, dividend, "finalizeSnapshot", 1);
const current = people.filter((p) => p !== small);
const share = await token.balanceOf(p1.wallet), paidBefore = await available(p1);
await Promise.all([
  sender.send(KEYS.treasurer, dividend, "fund", 1, total),
  sender.send(p1.key, market, "fillOrder", order, 100n), // 除息后成交,不影响本期权益
]);
equal(await dividend.claimable(1, p1.id), total * share / 1_000_000n);
await sender.send(p1.key, dividend, "claim", 1);
await refused("AlreadyClaimed", p1.wallet, dividend, "claim", 1);
await sender.send(KEYS.treasurer, dividend, "payBatch", 1, current.map((p) => p.id));
equal((await available(p1)) - paidBefore, total * share / 1_000_000n - 100n * 800n);
equal((await dividend.getDistribution(1)).paid + (await dividend.remainderOf(1)), total);
equal(await cash.availableOf(await dividend.poolAccount(1)), 0n);
ok("分红按基准时点持股计算,自领和代发合计加余数等于总额,不能重复领");

// ---- 换钱包、冻结
const replacement = a.address(key(200)), balance = await token.balanceOf(p2.wallet);
const replaceCase = await a.propose("proposeReplaceWallet", p2.wallet, replacement, WHY);
await refused(UNAUTHORIZED, at.compliance, cases, "executeCase", replaceCase);
const freezeCase = await a.propose("proposeFreeze", seller.id, "0x" + "0".repeat(40), 0, WHY);
equal(await token.isInvestorFrozen(seller.id), false); // 复核前不受影响
equal(await market.orderStatus(order), 2n);
await refused(UNAUTHORIZED, at.compliance, cases, "approveReview", freezeCase);
await refused("WrongApprover", safeAddress, cases, "executeCase", freezeCase);
const [frozen] = await Promise.all([
  sender.send(KEYS.auditor, cases, "approveReview", freezeCase), a.govern(cases, "executeCase", replaceCase)]);
equal(await token.balanceOf(replacement), balance);
equal(await token.balanceOf(p2.wallet), 0n);
equal(await registry.investorIdOf(replacement), p2.id);
equal(await holderCount(), 50n);
equal(await market.orderStatus(order), 4n);
await refused("TransferRejected:5", seller.wallet, market, "createOrder", 1, 800, "0x" + "0".repeat(64), 86_400, false);
await a.govern(cases, "executeCase", await a.propose("proposeUnfreeze", seller.id, "0x" + "0".repeat(40), 0, WHY));
equal(await token.isInvestorFrozen(seller.id), false);
ok("换钱包和解冻须合规发起、多签执行;冻结须合规提交、审计方复核,复核后才生效并撤销挂单");

// ---- 股东会:没有决议不能动股本
const sign = async (key, type, message) => new Wallet(key).signTypedData(
  { name: "STO CorporateActions", version: "1", chainId: (await provider.getNetwork()).chainId, verifyingContract: corporate.target },
  { [type]: [{ name: "wallet", type: "address" }, { name: "amount", type: "uint256" }, { name: "price", type: "uint256" }, { name: "resolutionId", type: "bytes32" }] },
  message);
await refused("ResolutionNotUsable", safeAddress, corporate, "split", 2, WHY);
await refused("ResolutionNotUsable", safeAddress, corporate, "buyback", p3.wallet, 1_000n, 800n, WHY, "0x");
await refused(UNAUTHORIZED, p1.wallet, meeting, "cancelMeeting", 1);
const nextDirector = a.address(key(210)), lastDirector = a.address(KEYS.governanceSigners[4]);
const [buybackR, increaseR, splitR, directorR] = await a.hold([
  ["Buyback", p3.id, 1_000n, 800n], ["CapitalIncrease", 800n, [p1.id], [2_000n]], ["Split", 2n], ["Directors", lastDirector, nextDirector],
], [p1, { ...p2, key: key(200) }, seller]);
ok("股东会按 1 枚 1 票表决:通知期、投票、计票完成;没有决议时回购和拆股都被合约拒绝");

// ---- 更换董事:决议通过后不需要现任董事签名
await sender.send(KEYS.service, meeting, "executeDirectorChange", directorR);
const owners = await new Contract(safeAddress, ["function getOwners() view returns (address[])"], provider).getOwners();
equal(owners.includes(nextDirector) && !owners.includes(lastDirector) && owners.length === 5, true);
await assert.rejects(execAsGovernance(sender, { safeAddress, signerKeys: KEYS.governanceSigners, senderKey: KEYS.deployer,
  contract: new Contract(safeAddress, ["function changeThreshold(uint256)"], provider), fn: "changeThreshold", args: [1] }), /失败/);
ok("更换一名董事由决议直接执行;董事自己改签署门槛被守卫拒绝");

// ---- 回购、增资、拆股
const consent = await sign(p3.key, "Buyback", { wallet: p3.wallet, amount: 1_000n, price: 800n, resolutionId: buybackR });
await refused("ResolutionMismatch", safeAddress, corporate, "buyback", p3.wallet, 1_001n, 800n, buybackR, consent);
await a.govern(corporate, "buyback", p3.wallet, 1_000n, 800n, buybackR, consent);
await refused("ResolutionNotUsable", safeAddress, corporate, "buyback", p3.wallet, 1_000n, 800n, buybackR, consent);
const subscription = await sign(p1.key, "Subscription", { wallet: p1.wallet, amount: 2_000n, price: 800n, resolutionId: increaseR });
await refused("ResolutionMismatch", safeAddress, corporate, "issueForCash", [p1.wallet], [2_001n], 800n, increaseR, [subscription]);
await refused("InvalidConsent", safeAddress, corporate, "issueForCash", [p1.wallet], [1_999n], 800n, increaseR, [subscription]);
await a.govern(corporate, "issueForCash", [p1.wallet], [2_000n], 800n, increaseR, [subscription]);
equal(await token.totalSupply(), 1_001_000n);
await a.govern(corporate, "split", 2, splitR);
equal(await token.totalSupply(), 2_002_000n);
ok("回购和增资须与决议一致并有股东签名,决议只能用一次;增资收款与发股同时完成;1 拆 2");

// ---- 总账与各节点一致
const wallets = [...people.map((p) => p.wallet), replacement];
const accounts = [...people.map((p) => p.id), COMPANY, await dividend.poolAccount(1), await dividend.carryAccount()];
const sum = (values) => values.reduce((x, y) => x + y, 0n);
equal(sum(await Promise.all(wallets.map((w) => token.balanceOf(w)))), await token.totalSupply());
equal(sum(await Promise.all(accounts.map(async (x) => (await cash.balanceOf(x)).total))), await cash.totalVouchers());
equal(await token.totalLocked(), 0n);
const height = await provider.getBlockNumber();
const blocks = await Promise.all(RPC_URLS.map(async (url) => {
  const p = connect(url);
  let b;
  while (!(b = await p.send("eth_getBlockByNumber", ["0x" + height.toString(16), false]))) await new Promise((r) => setTimeout(r, 200));
  return b.stateRoot;
}));
equal(new Set(blocks).size, 1);
ok(`股份和资金总账相符;4 个节点在高度 ${height} 的状态一致`);

console.log(`全部 ${n} 项通过。单笔最高 ${sender.maxGas.used.toLocaleString("en")} Gas(${sender.maxGas.label});` +
  `优先购买权分配 ${allocated.gasUsed.toLocaleString("en")},冻结 ${frozen.gasUsed.toLocaleString("en")}`);
