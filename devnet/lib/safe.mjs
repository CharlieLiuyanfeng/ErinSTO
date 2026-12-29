import { AbiCoder, Contract, ContractFactory, Interface, Signature, Wallet, ZeroAddress, getCreate2Address, keccak256, solidityPackedKeccak256 } from "ethers";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const artifact = (path) => require(`@safe-global/safe-contracts/build/artifacts/contracts/${path}`);
export const SAFE_ARTIFACTS = {
  singleton: artifact("SafeL2.sol/SafeL2.json"),
  factory: artifact("proxies/SafeProxyFactory.sol/SafeProxyFactory.json"),
  handler: artifact("handler/CompatibilityFallbackHandler.sol/CompatibilityFallbackHandler.json"),
};
const SAFE_ABI = SAFE_ARTIFACTS.singleton.abi;
const PROXY = artifact("proxies/SafeProxy.sol/SafeProxy.json");

const SAFE_TX = {
  SafeTx: [
    { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

/**
 * 由已部署的 Safe 1.4.1 单例、工厂、回调处理器生成多签:返回创建交易和多签地址
 * @param init 建立时以 delegatecall 执行一次的初始化,用来装模块和守卫
 */
export function planSafe({ singleton, factory, handler }, owners, threshold, init = { to: ZeroAddress, data: "0x" }) {
  const setup = new Interface(SAFE_ABI).encodeFunctionData("setup", [owners, threshold, init.to, init.data, handler, ZeroAddress, 0, ZeroAddress]);
  const salt = solidityPackedKeccak256(["bytes32", "uint256"], [keccak256(setup), 0]);
  const initCode = PROXY.bytecode + AbiCoder.defaultAbiCoder().encode(["address"], [singleton]).slice(2);
  return {
    address: getCreate2Address(factory, salt, keccak256(initCode)),
    tx: { to: factory, data: new Interface(SAFE_ARTIFACTS.factory.abi).encodeFunctionData("createProxyWithNonce", [singleton, setup, 0]) },
  };
}

const queues = new Map(); // 同一多签的签名按顺序取序号

/**
 * 以治理多签的身份调用合约。取前 N 名签名人离线签名(N 为多签门槛),由 senderKey 提交。
 * @param sender lib/tx.mjs 的 Sender
 * @param signerKeys 签名人私钥;不足门槛时报错
 */
export async function execAsGovernance(sender, { safeAddress, signerKeys, senderKey, contract, fn, args = [] }) {
  const provider = sender.provider;
  const to = contract.target, data = contract.interface.encodeFunctionData(fn, args);
  const safe = new Contract(safeAddress, SAFE_ABI, provider);
  const previous = queues.get(safeAddress) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    const threshold = Number(await safe.getThreshold());
    if (signerKeys.length < threshold) throw new Error(`需要 ${threshold} 个签名,只提供了 ${signerKeys.length} 个`);
    // Safe 会把内部错误统一成 GS013,先模拟一次以便看到真正的原因
    const refused = await sender.reason(() => provider.call({ from: safeAddress, to, data }));
    if (refused) throw new Error(`多签调用 ${fn} 被拒绝:${refused}`);

    const tx = {
      to, value: 0n, data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n,
      gasToken: ZeroAddress, refundReceiver: ZeroAddress, nonce: await safe.nonce(),
    };
    const domain = { chainId: (await provider.getNetwork()).chainId, verifyingContract: safeAddress };
    const signers = signerKeys.slice(0, threshold).map((k) => new Wallet(k))
      .sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
    const signatures = "0x" + (await Promise.all(signers.map(async (s) =>
      Signature.from(await s.signTypedData(domain, SAFE_TX, tx)).serialized.slice(2)))).join("");
    return sender.sendRaw(senderKey, { to: safeAddress, data: safe.interface.encodeFunctionData("execTransaction",
      [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures]) }, `多签 ${fn}`);
  });
  queues.set(safeAddress, run);
  return run;
}
