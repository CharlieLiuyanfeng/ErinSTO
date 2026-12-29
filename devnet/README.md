# 本地 4 节点测试链与合约部署

链的名称是 HECHAIN,正式上线后沿用;正式链另行新建,使用新的密钥和 chainId,见 `deploy/production/`。这里是它的本地测试版,供合约、后端和前端在本机联调。**所有私钥都是公开的测试密钥,只能用于本机。** 端口只绑定 127.0.0.1,部署脚本拒绝连接非本机地址。

## 需要先安装

- Docker Desktop(或 Docker Engine 加 Compose 插件)
- Node.js 20 或更新版本

不需要安装 Foundry 或 Solidity 编译器。

macOS 注意事项(脚本只在 Linux 上实际运行过,macOS 尚未实测):

- Apple 芯片可以直接用,Besu 镜像有 arm64 版本,不需要 Rosetta。
- 4 个节点实测各用约 300 至 400 MB 内存,Docker Desktop 的内存建议不低于 4 GB(Settings → Resources)。
- 请解压到普通目录,例如 `~/sto-dev`,不要放在 OneDrive 或 iCloud 同步目录里运行,否则 `node_modules` 会被同步,文件也可能只存在云端。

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
| `npm run seed` | 可选:登记 6 名虚构股东,发行 1,000,000 枚,双人入金,发布 NAV 10.00。每套合约只能运行一次。要连接股东门户和管理后台时不要运行,它们有自己的虚构数据脚本 |
| `npm run smoke` | 另外部署一套合约,用 50 名虚构股东检查 13 个流程(含股东会和更换董事),约 100 秒 |
| `npm run drill` | 故障演练:停 1 个、停 2 个节点再恢复,一般 1 至 5 分钟 |
| `npm run status` | 查看各节点高度 |
| `npm run stop` | 停止,保留数据 |
| `npm run reset` | 停止并清空链上数据 |

`deploy`、`seed`、`smoke` 共用测试账户,请依次运行,不要同时运行。

## 连接信息

- RPC:`http://127.0.0.1:8545`,另外三个节点是 8546 至 8548
- WebSocket:`ws://127.0.0.1:9545`
- 链名:HECHAIN;chainId:20260;约 2 秒出块;零 Gas,发交易用 `gasPrice: 0`

## 输出文件

| 文件 | 内容 |
|---|---|
| `deployments/local.json` | 合约地址、部署区块、参数 |
| `deployments/local-keys.json` | 各测试角色的私钥 |
| `deployments/abi/` | 各合约 ABI |

运行 `seed` 后还有 `deployments/seed.json`:虚构股东的编号、钱包、持股,以及公司资金账户编号。

单位:结算货币为人民币(`CNY`),股数没有小数,价格和金额以分计,`navPerToken` 有 6 位小数。

## 部署过程

- 部署顺序和构造参数在 `lib/plan.mjs`,须与 `contracts/v1/script/StoDeployment.sol` 的 `deployAll` 保持一致。
- 权限表没有另写一份:`contracts/DevConfigurator.sol` 在构造函数里直接执行 `StoDeployment` 的 `configure` 和 `handOver`。
- 结束时检查部署者和授权执行器都不再是管理员。
- `lib/actions.mjs` 有各岗位的调用示例,包括审计机构对 NAV 报告的 EIP-712 签名,可供后端参考。

## 可调参数(环境变量)

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SHARE_NAME`、`SHARE_SYMBOL` | Demo Equity、DEMO | 股权名称和代码。写进合约,部署后不能修改 |
| `NOTICE_PERIOD_SECONDS` | 10 | NAV 公示期。正式值为 24 小时 |
| `NAV_VALIDITY_SECONDS` | 15552000 | NAV 有效期,180 天 |
| `ROFR_NOTICE_SECONDS` | 60 | 优先购买通知期。功能默认开启。正式建议值为 30 天,也是合约允许的上限。部署后可在管理后台「交易规则」修改 |
| `MEETING_NOTICE_SECONDS` | 60 | 股东会通知期。正式值为 15 天 |
| `MEETING_VOTING_SECONDS` | 60 | 股东会最短投票时间。正式值为 24 小时 |
| `ADMIN_DELAY_SECONDS` | 172800 | 升级合约和改权限的延时,48 小时 |
| `CONTRACTS_DIR` | `../contracts/v1` | 合约源码目录 |

真实节点不能快进时间,所以联调时要把时长设短。

## 治理多签

治理地址是真实部署的 Safe 1.4.1,5 名签名人、3 人同意。部署时已启用股东会模块并装上守卫,更换签名人须先有股东会决议。`lib/safe.mjs` 的 `execAsGovernance` 收集签名并提交。Safe 会把内部错误统一报成 GS013,该函数会先模拟一次,给出真正的原因。

## 与正式环境的差别

- 4 个节点在同一台机器上,没有 RPC 网关、JWT 鉴权和准入白名单,还打开了调试接口。
- 合约未经审计。NAV 公示期默认只有 10 秒。
- 创世文件的区块 Gas 上限远高于正式建议值,但脚本的每笔交易都限制在 3,000 万以内。
- 测试结果只说明功能可用,不代表性能。
