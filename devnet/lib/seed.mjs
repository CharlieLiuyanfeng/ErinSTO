import { Wallet, id } from "ethers";
import { KEYS } from "./env.mjs";
import { actions } from "./actions.mjs";

const SUPPLY = 1_000_000n;
const HOLDINGS = [400_000n, 250_000n, 200_000n, 100_000n, 50_000n, 0n]; // 第 6 名虚构股东只在白名单,没有持仓
const CASH = 500_000_000n; // 每人 5,000,000.00
const COMPANY_CASH = 1_000_000_000n;
const NAV_TOTAL = 1_000_000_000n; // 10,000,000.00,即每枚 10.00

/** 登记虚构股东、发行、双人入金、发布首个 NAV。返回写入 deployments/seed.json 的内容 */
export async function seed(d, log = console.log) {
  const { sender, contracts: c } = d;
  if ((await c.ShareToken.totalSupply()) !== 0n) throw new Error("初始发行已经完成,不能重复。请先 npm run deploy 部署一套新合约");
  const a = actions(d);
  const people = KEYS.shareholders.map((k, i) => ({ investorId: id(`demo-investor-${i + 1}`), wallet: new Wallet(k).address, shares: HOLDINGS[i] }));

  await Promise.all(people.map((p) => a.register(p.investorId, p.wallet)));
  log(`  已登记 ${people.length} 名虚构股东`);

  const holders = people.filter((p) => p.shares);
  const company = await c.CashVoucher.companyAccount();
  const [effectiveAt] = await Promise.all([
    a.submitNav(NAV_TOTAL),
    a.govern(c.ShareToken, "genesisMint", holders.map((p) => p.wallet), holders.map((p) => p.shares), SUPPLY),
    ...people.map((p) => a.deposit(p.investorId, CASH)),
    a.deposit(company, COMPANY_CASH),
  ]);
  log(`  多签已向 ${holders.length} 人发行 ${SUPPLY} 枚,入金已由两人核对`);
  await sender.waitUntil(effectiveAt);
  log("  首个 NAV 10.00 已生效,可成交区间 9.00 至 11.00");
  return { shareholders: people.map((p) => ({ ...p, shares: p.shares.toString() })), companyAccount: company, navTotal: NAV_TOTAL.toString() };
}
