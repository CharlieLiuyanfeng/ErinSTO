import { Contract, ContractFactory, Interface, Signature, Wallet, ZeroAddress } from "ethers";
import { createRequire } from "node:module";
import { TX } from "./env.mjs";

const require = createRequire(import.meta.url);
const artifact = (path) => require(`@safe-global/safe-contracts/build/artifacts/contracts/${path}`);
const SAFE = artifact("SafeL2.sol/SafeL2.json");
const FACTORY = artifact("proxies/SafeProxyFactory.sol/SafeProxyFactory.json");
const HANDLER = artifact("handler/CompatibilityFallbackHandler.sol/CompatibilityFallbackHandler.json");

const SAFE_TX = {
  SafeTx: [
    { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

/** 部署 Safe 1.4.1 多签,返回地址 */
export async function deploySafe(deployer, owners, threshold) {
  const create = async (a) => {
    const c = await new ContractFactory(a.abi, a.bytecode, deployer).deploy(TX);
    await c.waitForDeployment();
    return c;
  };
  const singleton = await create(SAFE);
  const factory = await create(FACTORY);
  const handler = await create(HANDLER);
  const setup = new Interface(SAFE.abi).encodeFunctionData("setup", [
    owners, threshold, ZeroAddress, "0x", await handler.getAddress(), ZeroAddress, 0, ZeroAddress,
  ]);
  const args = [await singleton.getAddress(), setup, 0];
  const address = await factory.createProxyWithNonce.staticCall(...args);
  await (await factory.createProxyWithNonce(...args, TX)).wait();
  return address;
}

/**
 * 以治理多签的身份调用合约。取前 N 名签名人离线签名(N 为多签门槛),由 sender 提交。
 * @param signerKeys 签名人私钥;不足门槛时报错
 */
export async function execAsGovernance({ safeAddress, signerKeys, sender, to, data }) {
  const provider = sender.provider;
  const safe = new Contract(safeAddress, SAFE.abi, sender);
  const threshold = Number(await safe.getThreshold());
  if (signerKeys.length < threshold) throw new Error(`需要 ${threshold} 个签名,只提供了 ${signerKeys.length} 个`);
  // Safe 会把内部错误统一成 GS013,先模拟一次以便看到真正的原因
  await provider.call({ from: safeAddress, to, data });

  const tx = {
    to, value: 0n, data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n,
    gasToken: ZeroAddress, refundReceiver: ZeroAddress, nonce: await safe.nonce(),
  };
  const domain = { chainId: (await provider.getNetwork()).chainId, verifyingContract: safeAddress };
  const signers = signerKeys.slice(0, threshold).map((k) => new Wallet(k))
    .sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  const signatures = "0x" + (await Promise.all(signers.map(async (s) =>
    Signature.from(await s.signTypedData(domain, SAFE_TX, tx)).serialized.slice(2)))).join("");
  const sent = await safe.execTransaction(
    tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures, TX);
  return sent.wait();
}
