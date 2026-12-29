import { AbiCoder, Wallet, id } from "ethers";
import { KEYS } from "./env.mjs";
import { execAsGovernance } from "./safe.mjs";

const address = (k) => new Wallet(k).address;
const REPORT = { NavReport: [
  { name: "reportHash", type: "bytes32" }, { name: "cutoffAt", type: "uint64" }, { name: "effectiveAt", type: "uint64" },
  { name: "navTotal", type: "uint256" }, { name: "includedAdjustments", type: "bytes32[]" }] };

/** IShareholderMeeting.Matter 与各事项条款的编码 */
export const MATTERS = {
  General: [0, []], Articles: [1, []],
  CapitalIncrease: [2, ["uint256", "bytes32[]", "uint256[]"]], Buyback: [3, ["bytes32", "uint256", "uint256"]],
  CapitalReduction: [4, ["uint256", "uint256"]], Split: [5, ["uint256"]], Directors: [6, ["address", "address"]], System: [7, ["bytes32"]],
};

/** 各岗位的常用操作。seed 和 smoke 共用,也可作为后端接入的参考 */
export function actions({ provider, sender, safeAddress, contracts: c }) {
  let bankSeq = 0;
  const nonce = Date.now();
  const bankRef = (kind) => id(`demo-${kind}-${nonce}-${++bankSeq}`);
  const govern = (contract, fn, ...args) =>
    execAsGovernance(sender, { safeAddress, signerKeys: KEYS.governanceSigners, senderKey: KEYS.deployer, contract, fn, args });

  const domain = async () => ({ name: "STO NavOracle", version: "1", chainId: (await provider.getNetwork()).chainId, verifyingContract: c.NavOracle.target });
  /** 审计机构签署的 NAV 报告(EIP-712) */
  const signReport = async (navTotal, signerKey = KEYS.auditor) => {
    const report = { reportHash: id(`demo-report-${navTotal}-${nonce}`), cutoffAt: await sender.now(), effectiveAt: 0, navTotal, includedAdjustments: [] };
    return { report, signature: await new Wallet(signerKey).signTypedData(await domain(), REPORT, report) };
  };

  return {
    bankRef, govern, signReport,

    register: (investorId, wallet) =>
      sender.send(KEYS.compliance, c.IdentityRegistry, "registerInvestor", investorId, wallet, 0, id(`demo-kyc-${investorId}`)),

    /** 出纳登记,另一人核对付款人姓名后入账。金额单位为分 */
    async deposit(account, amount) {
      const ref = bankRef("deposit"), payer = id(`demo-payer-${account}`);
      await sender.send(KEYS.treasurer, c.CashVoucher, "proposeDeposit", ref, account, amount, payer);
      await sender.send(KEYS.treasuryReviewer, c.CashVoucher, "confirmDeposit", ref, payer);
      return ref;
    },

    /** 提交并复核 NAV,返回生效时间。navTotal 单位为分 */
    async submitNav(navTotal) {
      const { report, signature } = await signReport(navTotal);
      await sender.send(KEYS.navSubmitter, c.NavOracle, "submitNav", report, signature);
      const receipt = await sender.send(KEYS.navReviewer, c.NavOracle, "reviewNav", await c.NavOracle.pendingNavId(), true);
      return receipt.logs.map((l) => c.NavOracle.interface.parseLog(l)).find((e) => e?.name === "NavReviewed").args.effectiveAt;
    },

    /**
     * 董事会召集股东会,给定的股东对全部议案投同意票,等投票结束后计票。返回各议案的决议编号
     * @param motions 形如 [["Buyback", investorId, shares, price], ["Split", 2]]
     * @param voters { key, id } 数组
     */
    async hold(motions, voters) {
      const m = c.ShareholderMeeting;
      const input = [id("demo-notice"), 0, await m.minVoting(), motions.map(([matter, ...terms]) => {
        const [code, types] = MATTERS[matter];
        return [code, false, id(`demo-motion-${matter}`), types.length ? AbiCoder.defaultAbiCoder().encode(types, terms) : "0x"];
      })];
      const receipt = await govern(m, "convene", input);
      const meetingId = receipt.logs.filter((l) => l.address === m.target)
        .map((l) => m.interface.parseLog(l)).find((e) => e?.name === "MeetingConvened").args.meetingId;
      const { startsAt, endsAt } = await m.getMeeting(meetingId);
      await sender.waitUntil(startsAt);
      await Promise.all(voters.map((v) => sender.send(v.key, m, "castVotes", meetingId, v.id, motions.map(() => 1))));
      await sender.waitUntil(endsAt);
      await sender.send(KEYS.service, m, "finalize", meetingId);
      return Promise.all(motions.map((_, i) => m.resolutionIdOf(meetingId, i)));
    },

    /** 合规发起案件,返回编号 */
    async propose(fn, ...args) {
      const receipt = await sender.send(KEYS.compliance, c.CaseController, fn, ...args);
      return receipt.logs.filter((l) => l.address === c.CaseController.target)
        .map((l) => c.CaseController.interface.parseLog(l)).find((e) => e?.name === "CaseProposed").args.caseId;
    },

    /** 创建挂单并返回编号。单位:枚、分/枚、秒 */
    async order(key, amount, price, { designatedBuyer = "0x" + "0".repeat(64), duration = 86_400, allOrNone = false } = {}) {
      const receipt = await sender.send(key, c.ShareExchange, "createOrder", amount, price, designatedBuyer, duration, allOrNone);
      return receipt.logs.filter((l) => l.address === c.ShareExchange.target)
        .map((l) => c.ShareExchange.interface.parseLog(l)).find((e) => e?.name === "OrderCreated").args.orderId;
    },
    address,
  };
}
