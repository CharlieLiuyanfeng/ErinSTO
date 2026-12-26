# 本地 4 节点测试链与合约部署

供合约、后端和前端在本机联调。**所有私钥都是公开的测试密钥,只能用于本机。** 端口只绑定 127.0.0.1,部署脚本拒绝连接非本机地址。

## 需要先安装

- Docker Desktop(或 Docker Engine 加 Compose 插件)
- Node.js 20 或更新版本

不需要安装 Foundry 或 Solidity 编译器。

## 启动

```
cd devnet
npm install
npm run dev
```

第一次会下载 Besu 镜像。完成后有 4 个验证节点在出块,合约地址写在 `deployments/local.json`。

| 命令 | 作用 |
|---|---|
| `npm run dev` | 启动测试链并部署合约 |
| `npm run up` / `npm run deploy` | 只启动 / 只部署一套新合约 |
| `npm run seed` | 可选:登记 6 名虚构股东,发行 1,000,000 枚,发放测试凭证,发布 NAV 10.00。每套合约只能运行一次 |
| `npm run smoke` | 另外部署一套合约,检查 6 个关键流程,约 1 分钟 |
| `npm run drill` | 故障演练:停 1 个、停 2 个节点再恢复,一般 1 至 5 分钟 |
| `npm run status` | 查看各节点高度 |
| `npm run stop` | 停止,保留数据 |
| `npm run reset` | 停止并清空链上数据 |

`deploy`、`seed`、`smoke` 共用测试账户,请依次运行,不要同时运行。

## 连接信息

- RPC:`http://127.0.0.1:8545`,另外三个节点是 8546 至 8548
- WebSocket:`ws://127.0.0.1:9545`
- chainId:20260;约 2 秒出块;零 Gas,发交易用 `gasPrice: 0`

## 输出文件

| 文件 | 内容 |
|---|---|
| `deployments/local.json` | 合约地址、部署区块、参数 |
| `deployments/local-keys.json` | 各测试角色的私钥 |
| `deployments/abi/` | 各合约 ABI |

`local.json` 的 `contracts` 是首版合约的位置,尚未接入的写 `null`。当前部署的是原型合约,地址在 `prototype`。

## 可调参数(环境变量)

| 变量 | 默认值 | 说明 |
|---|---|---|
| `NOTICE_PERIOD_SECONDS` | 10 | NAV 公示期。正式值为 24 小时 |
| `NAV_VALIDITY_SECONDS` | 15552000 | NAV 有效期,180 天 |
| `ROFR_NOTICE_SECONDS` | 60 | 优先购买通知期。原型不含此功能,目前只写入 `local.json` |
| `CONTRACTS_DIR` | `../contracts/sto-contracts` | 合约源码目录 |

真实节点不能快进时间,所以联调时要把时长设短。

## 治理多签

治理地址是真实部署的 Safe 1.4.1,5 名签名人、3 人同意。`lib/safe.mjs` 的 `execAsGovernance` 收集签名并提交。Safe 会把内部错误统一报成 GS013,该函数会先模拟一次,给出真正的原因。

## 与正式环境的差别

- 4 个节点在同一台机器上,没有 RPC 网关、JWT 鉴权和准入白名单,还打开了调试接口。
- 原型合约没有 AccessManager 和双人入金。`DevVoucher` 是临时凭证,由出纳一人发放。
- 测试结果只说明功能可用,不代表性能。

## 完整合约接入时要改的地方

只需要改 `lib/plan.mjs`(部署顺序与角色)、`lib/seed.mjs` 和 `scripts/smoke.mjs`,并删除 `contracts/DevVoucher.sol`。
