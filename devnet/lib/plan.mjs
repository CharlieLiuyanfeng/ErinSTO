import { Contract, ContractFactory, Wallet } from "ethers";
import { compile } from "./compile.mjs";
import { KEYS, PARAMS, TX, connect, requireLocalChain } from "./env.mjs";
import { deploySafe, execAsGovernance } from "./safe.mjs";

const addr = (k) => new Wallet(k).address;

/**
 * 部署合约、授予角色、设置参数。不登记股东、不发行、不提交 NAV。
 * 完整合约就绪后只需改这个文件。
 */
export async function deployAll(log = console.log) {
  const provider = connect();
  await requireLocalChain(provider);
  const deployer = new Wallet(KEYS.deployer, provider);
  const artifacts = compile();
  const deployedBlock = await provider.getBlockNumber();

  const create = async (name, ...args) => {
    const { abi, bytecode } = artifacts[name];
    const c = await new ContractFactory(abi, bytecode, deployer).deploy(...args, TX);
    await c.waitForDeployment();
    const address = await c.getAddress();
    log(`  ${name.padEnd(18)} ${address}`);
    return new Contract(address, abi, deployer);
  };

  const safeAddress = await deploySafe(deployer, KEYS.governanceSigners.map(addr), PARAMS.governanceThreshold);
  log(`  ${"Safe 治理多签".padEnd(14)} ${safeAddress}`);
  const compliance = addr(KEYS.compliance);

  const registry = await create("IdentityRegistry", safeAddress, compliance);
  const equity = await create("EquityToken", "Demo Equity", "DEMO", registry.target, PARAMS.genesisSupply, 0, safeAddress, compliance);
  const oracle = await create("NavOracle", equity.target, 10_000, PARAMS.bandBps, PARAMS.noticePeriod, PARAMS.navValidity,
    safeAddress, addr(KEYS.navSubmitter), addr(KEYS.navReviewer));
  const voucher = await create("DevVoucher", addr(KEYS.treasurer));
  const market = await create("ShareMarket", equity.target, oracle.target, voucher.target, safeAddress, compliance);

  await execAsGovernance({
    safeAddress, signerKeys: KEYS.governanceSigners, sender: deployer, to: equity.target,
    data: equity.interface.encodeFunctionData("grantRole", [await equity.MARKET_ROLE(), market.target]),
  });
  log("  已由多签授予 ShareMarket 交易角色");

  const prototype = { IdentityRegistry: registry, EquityToken: equity, NavOracle: oracle, ShareMarket: market, DevVoucher: voucher };
  return { provider, artifacts, deployedBlock, safeAddress, prototype };
}

/** 从部署结果恢复可调用的合约对象 */
export function attach(deployment, provider) {
  const artifacts = compile();
  return Object.fromEntries(Object.entries(deployment.prototype).map(([n, a]) => [n, new Contract(a, artifacts[n].abi, provider)]));
}

export function toJson({ deployedBlock, safeAddress, prototype }, rpcUrl, chainId) {
  const names = ["AccessManager", "IdentityRegistry", "ShareToken", "NavOracle", "ShareExchange", "CashVoucher",
    "DividendDistributor", "CaseController", "CorporateActions"];
  return {
    stage: "prototype",
    chainId, rpcUrl, deployedBlock,
    contracts: { GovernanceMultisig: safeAddress, ...Object.fromEntries(names.map((n) => [n, null])) },
    prototype: Object.fromEntries(Object.entries(prototype).map(([n, c]) => [n, c.target])),
    params: {
      bandBps: PARAMS.bandBps, noticePeriodSeconds: PARAMS.noticePeriod, navValiditySeconds: PARAMS.navValidity,
      rofrEnabled: PARAMS.rofrEnabled, rofrNoticeSeconds: PARAMS.rofrNotice, genesisSupply: PARAMS.genesisSupply.toString(),
    },
  };
}
