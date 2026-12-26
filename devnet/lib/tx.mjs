import { Interface, Wallet } from "ethers";
import { TX, sleep } from "./env.mjs";

/**
 * 发送交易的小工具:同一账户可以连续发多笔而不必等上一笔上链,失败时给出合约错误名。
 * @param artifacts 用来解析错误的合约产物
 */
export class Sender {
  #nonces = new Map();
  maxGas = { used: 0n, label: "" };

  constructor(provider, artifacts) {
    this.provider = provider;
    const errors = Object.values(artifacts).flatMap((a) => a.abi.filter((x) => x.type === "error"));
    const seen = new Set();
    this.errors = new Interface(errors.filter((e) => {
      const k = e.name + JSON.stringify(e.inputs.map((i) => i.type));
      return !seen.has(k) && seen.add(k);
    }));
  }

  async nonce(address) {
    if (!this.#nonces.has(address)) this.#nonces.set(address, { next: this.provider.getTransactionCount(address, "pending") });
    const slot = this.#nonces.get(address);
    const mine = slot.next;
    slot.next = mine.then((n) => n + 1);
    return mine;
  }

  /** 发送并等待上链。label 只用于报错 */
  async sendRaw(key, tx, label = "交易") {
    return this.sendAt(key, await this.nonce(new Wallet(key).address), tx, label);
  }

  async sendAt(key, nonce, { to, data }, label) {
    const wallet = new Wallet(key, this.provider);
    const sent = await wallet.sendTransaction({ ...TX, to, data, nonce });
    let receipt;
    while (!(receipt = await this.provider.getTransactionReceipt(sent.hash))) await sleep(250);
    if (receipt.status !== 1) {
      const reason = await this.reason(() => this.provider.call({ from: wallet.address, to, data, blockTag: receipt.blockNumber }));
      throw new Error(`${label} 失败:${reason ?? "原因未知"}`);
    }
    if (receipt.gasUsed > this.maxGas.used) this.maxGas = { used: receipt.gasUsed, label };
    return receipt;
  }

  send(key, contract, fn, ...args) {
    return this.sendRaw(key, { to: contract.target, data: contract.interface.encodeFunctionData(fn, args) }, fn);
  }

  /** 以某地址的身份模拟,返回错误名;成功时返回 null */
  refusal(from, contract, fn, ...args) {
    return this.reason(() => this.provider.call({ from, to: contract.target, data: contract.interface.encodeFunctionData(fn, args) }));
  }

  async reason(call) {
    try {
      await call();
      return null;
    } catch (e) {
      const data = e.data ?? e.info?.error?.data;
      if (!data) return e.shortMessage ?? e.message;
      const parsed = this.errors.parseError(data);
      if (!parsed) return data;
      return parsed.name === "TransferRejected" ? `TransferRejected:${parsed.args[0]}` : parsed.name;
    }
  }

  /** eth_call 使用最新区块的时间戳,所以按区块时间等待 */
  async waitUntil(timestamp) {
    while (BigInt((await this.provider.getBlock("latest")).timestamp) < BigInt(timestamp)) await sleep(300);
  }

  async now() {
    return (await this.provider.getBlock("latest")).timestamp;
  }
}
