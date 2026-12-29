import { Contract, ContractFactory, Interface, Wallet, getAddress, getCreateAddress, hexlify, isAddress, toUtf8Bytes } from "ethers";
import { compile } from "./compile.mjs";
import { KEYS, PARAMS, connect, requireLocalChain } from "./env.mjs";
import { SAFE_ARTIFACTS, planSafe } from "./safe.mjs";
import { Sender } from "./tx.mjs";

/** 私钥或地址都可以:自持密钥的签名人只有地址 */
const addr = (k) => (isAddress(k) ? getAddress(k) : new Wallet(k).address);
export const CONTRACTS = ["AccessManager", "IdentityRegistry", "ShareToken", "NavOracle", "ShareExchange", "CashVoucher",
  "DividendDistributor", "CaseController", "ShareholderMeeting", "CorporateActions", "GovernanceGuard"];

/**
 * 部署合约、授予角色、交接管理员。不登记股东、不发行、不提交 NAV。
 * 部署顺序和构造参数与 script/StoDeployment.sol 的 deployAll 一致;权限表直接执行该文件的 configure 和 handOver。
 * 合约地址由部署者序号预先算出,所以全部交易可以一次发出,不必逐笔等待。
 * @param overrides 覆盖 PARAMS 中的参数
 */
export async function deployAll({ log = console.log, ...overrides } = {}) {
  const params = { ...PARAMS, ...overrides };
  const provider = connect();
  await requireLocalChain(provider);
  const artifacts = compile();
  const sender = new Sender(provider, artifacts);
  const deployedBlock = await provider.getBlockNumber();
  const deployer = addr(KEYS.deployer);

  const pending = [];
  const create = async (label, { abi, bytecode }, ...args) => {
    const { data } = await new ContractFactory(abi, bytecode).getDeployTransaction(...args);
    const nonce = await sender.nonce(deployer);
    pending.push(sender.sendAt(KEYS.deployer, nonce, { to: null, data }, `部署 ${label}`));
    return getCreateAddress({ from: deployer, nonce });
  };
  const proxy = async (name, args) => {
    const implementation = await create(`${name} 实现`, artifacts[name]);
    const init = new Interface(artifacts[name].abi).encodeFunctionData("initialize", args);
    return create(name, artifacts.ERC1967Proxy, implementation, init);
  };

  const safeParts = {};
  for (const [part, artifact] of Object.entries(SAFE_ARTIFACTS)) safeParts[part] = await create(`Safe ${part}`, artifact);
  // 多签建立时就装好股东会模块和交易守卫,而两者的构造参数又需要多签地址,所以先按部署者序号算出它们的地址。
  // 从 AccessManager 起,股东会是第 11 笔,守卫是第 13 笔,最后核对
  const setupNonce = await sender.nonce(deployer);
  const setupData = await new ContractFactory(artifacts.SafeSetup.abi, artifacts.SafeSetup.bytecode).getDeployTransaction();
  pending.push(sender.sendAt(KEYS.deployer, setupNonce, { to: null, data: setupData.data }, "部署 SafeSetup"));
  const after = (n) => getCreateAddress({ from: deployer, nonce: setupNonce + n });
  const safe = planSafe(safeParts, KEYS.governanceSigners.map(addr), params.governanceThreshold, {
    to: after(0), data: new Interface(artifacts.SafeSetup.abi).encodeFunctionData("setup", [after(11), after(13)]),
  });

  const auditor = addr(KEYS.auditor), currency = hexlify(toUtf8Bytes(params.currency));
  const manager = await create("AccessManager", artifacts.AccessManager, deployer);
  const registry = await proxy("IdentityRegistry", [manager]);
  const token = await proxy("ShareToken", [params.name, params.symbol, manager, registry]);
  const oracle = await create("NavOracle", artifacts.NavOracle, manager, token, auditor, params.bandBps, params.noticePeriod, params.navValidity);
  const voucher = await create("CashVoucher", artifacts.CashVoucher, manager, registry, token, currency);
  const exchange = await create("ShareExchange", artifacts.ShareExchange, manager, registry, token, oracle, voucher, params.rofrEnabled, params.rofrNotice);
  const distributor = await create("DividendDistributor", artifacts.DividendDistributor, manager, registry, token, oracle, voucher);
  const cases = await create("CaseController", artifacts.CaseController, manager, registry, token, exchange, params.caseDelay, params.caseTtl);
  const meeting = await create("ShareholderMeeting", artifacts.ShareholderMeeting, manager, registry, token, safe.address, params.meetingNotice, params.meetingVoting);
  const corporate = await create("CorporateActions", artifacts.CorporateActions, manager, registry, token, oracle, voucher, exchange, meeting);
  const guard = await create("GovernanceGuard", artifacts.GovernanceGuard, safe.address, manager, meeting);
  if (meeting !== after(11) || guard !== after(13)) throw new Error("股东会或守卫的地址与多签中写入的不一致,请核对部署顺序");
  pending.push(sender.sendRaw(KEYS.deployer, safe.tx, "创建治理多签"));

  // 授权执行器在构造函数里完成授权和交接,所以先授予它的预定地址管理员,之后部署者放弃管理员
  const m = new Contract(manager, artifacts.AccessManager.abi, provider);
  const grantNonce = await sender.nonce(deployer);
  const configurator = getCreateAddress({ from: deployer, nonce: grantNonce + 1 });
  pending.push(sender.sendAt(KEYS.deployer, grantNonce, { to: manager, data: m.interface.encodeFunctionData("grantRole", [0, configurator, 0]) }, "临时授权"));
  await create("DevConfigurator", artifacts.DevConfigurator,
    { manager, registry, token, oracle, voucher, exchange, distributor, cases, meeting, corporate, guard },
    {
      governance: safe.address, compliance: addr(KEYS.compliance), navSubmitter: addr(KEYS.navSubmitter), navReviewer: addr(KEYS.navReviewer),
      treasurer: addr(KEYS.treasurer), treasuryReviewer: addr(KEYS.treasuryReviewer), reconciler: addr(KEYS.reconciler),
    },
    {
      name: params.name, symbol: params.symbol, currency, auditor, bandBps: params.bandBps, navNotice: params.noticePeriod, navValidity: params.navValidity,
      rofrEnabled: params.rofrEnabled, rofrNotice: params.rofrNotice, caseDelay: params.caseDelay, caseTtl: params.caseTtl, adminDelay: params.adminDelay,
      meetingNotice: params.meetingNotice, meetingVoting: params.meetingVoting,
    });
  pending.push(sender.send(KEYS.deployer, m, "renounceRole", 0, deployer));

  const results = await Promise.allSettled(pending);
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) throw new Error(failed.map((r) => r.reason.message).join("\n"));
  for (const who of [deployer, configurator]) {
    if ((await m.hasRole(0, who)).isMember) throw new Error(`${who} 仍是管理员,交接没有完成`);
  }

  const multisig = new Contract(safe.address, SAFE_ARTIFACTS.singleton.abi, provider);
  if (!(await multisig.isModuleEnabled(meeting))) throw new Error("治理多签没有装上股东会模块");
  const guardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8"; // Safe 存放守卫地址的位置
  if (getAddress("0x" + (await provider.getStorage(safe.address, guardSlot)).slice(26)) !== guard) throw new Error("治理多签没有装上交易守卫");

  const addresses = {
    AccessManager: manager, IdentityRegistry: registry, ShareToken: token, NavOracle: oracle, ShareExchange: exchange,
    CashVoucher: voucher, DividendDistributor: distributor, CaseController: cases, ShareholderMeeting: meeting,
    CorporateActions: corporate, GovernanceGuard: guard,
  };
  log(`  ${"GovernanceMultisig".padEnd(20)} ${safe.address}`);
  for (const name of CONTRACTS) log(`  ${name.padEnd(20)} ${addresses[name]}`);
  log("  角色已授予,管理员已交给治理多签,部署者没有任何权限");
  return { provider, sender, artifacts, deployedBlock, params, safeAddress: safe.address, contracts: bind(addresses, artifacts, provider) };
}

const bind = (addresses, artifacts, provider) =>
  Object.fromEntries(CONTRACTS.map((n) => [n, new Contract(addresses[n], artifacts[n].abi, provider)]));

/** 从 deployments/local.json 恢复成 deployAll 的返回结构 */
export function attach(deployment, provider) {
  const artifacts = compile();
  return {
    provider, artifacts, sender: new Sender(provider, artifacts), safeAddress: deployment.contracts.GovernanceMultisig,
    contracts: bind(deployment.contracts, artifacts, provider),
  };
}

export function toJson({ deployedBlock, safeAddress, contracts, params }, rpcUrl, chainId) {
  return {
    stage: "v1",
    chainId, rpcUrl, deployedBlock,
    contracts: { GovernanceMultisig: safeAddress, ...Object.fromEntries(Object.entries(contracts).map(([n, c]) => [n, c.target])) },
    params: {
      currency: params.currency, bandBps: params.bandBps, noticePeriodSeconds: params.noticePeriod, navValiditySeconds: params.navValidity,
      rofrEnabled: params.rofrEnabled, rofrNoticeSeconds: params.rofrNotice, caseDelaySeconds: params.caseDelay, caseTtlSeconds: params.caseTtl,
      adminDelaySeconds: params.adminDelay, meetingNoticeSeconds: params.meetingNotice, meetingVotingSeconds: params.meetingVoting,
    },
  };
}
