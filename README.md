# 封闭式股权 STO 系统

供一家公司内部使用的股权登记与转让系统,运行在许可链上,股东不超过 50 人。

**目前处于开发阶段,合约没有经过第三方安全审计,不能用于真实股权或资金。**

## 目录

| 目录 | 内容 | 状态 |
|---|---|---|
| `contracts/v1/` | 首版完整合约:名册、股权代币、净值、挂单交易、资金凭证、分红、公司行为 | 已完成开发和测试,未审计,尚未接入测试链 |
| `contracts/sto-contracts/` | 合约原型:50 人名额与价格护栏 | 已完成,测试链目前部署的就是它 |
| `apps/sto-app/` | 股东门户、管理后台和后端 | 第一版已完成;需配合首版完整合约,`devnet/` 目前部署的原型不能与它一起使用 |
| `devnet/` | 本地 4 节点测试链和部署脚本 | 第一版已完成 |

## 快速开始

需要 Docker 和 Node.js 20 或更新版本。

```
cd devnet
npm install
npm run dev
```

其他命令见 [devnet/README.md](devnet/README.md)。

## 运行合约测试

需要 Foundry。依赖不入库,第一次运行前先安装:

```
cd contracts/sto-contracts
git clone --depth 1 --branch v5.6.1 https://github.com/OpenZeppelin/openzeppelin-contracts lib/openzeppelin-contracts
git clone --depth 1 --branch v1.9.7 https://github.com/foundry-rs/forge-std lib/forge-std
forge test -vvv
```

以上是合约原型的测试。首版完整合约的安装和测试命令见 [contracts/v1/README.md](contracts/v1/README.md)。

原型的规则与默认参数见 [合约原型说明](contracts/sto-contracts/README.md)。

## 密钥

`devnet/config/nodes/` 里的节点密钥和 `devnet/lib/env.mjs` 里的助记词是公开的测试密钥,**只能用于本机测试链**,不要向对应地址转入任何真实资产。正式环境的密钥、`.env` 文件和股东个人信息一律不得提交。
