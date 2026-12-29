# 封闭式股权 STO 系统

供一家公司内部使用的股权登记与转让系统,运行在名为 HECHAIN 的许可链上,股东不超过 50 人。

**`devnet/` 和默认启动方式只用于本机测试,不能录入真实股权或资金。** 正式环境见 [deploy/production/README.md](deploy/production/README.md)。

## 目录

| 目录 | 内容 |
|---|---|
| `contracts/v1/` | 智能合约、部署库和测试:名册、股权代币、净值、挂单交易、资金凭证、分红、公司行为、股东会 |
| `devnet/` | 本地 4 节点测试链和部署脚本 |
| `apps/sto-app/` | 股东门户、管理后台和后端 |
| `deploy/production/` | 正式环境:单台服务器的部署、备份、恢复和监控 |

这几个目录按相对路径互相读取,请不要改变位置。

## 在本机启动

需要 Docker 和 Node.js 22.18 或更新版本。先启动测试链并部署合约:

```
cd devnet
npm ci
npm run dev
```

再启动网页和后端:

```
cd ../apps/sto-app
npm ci
npm run build
npm run seed
npm start
```

`npm run seed` 会用虚构公司自动走完系统初始化。要在页面上亲手走一遍,改为运行 `npm run staff`。

打开 http://127.0.0.1:4600/portal/ (股东门户)和 http://127.0.0.1:4600/admin/ (管理后台)。测试账户和测试步骤见 [apps/sto-app/README.md](apps/sto-app/README.md)。

`devnet` 自带的 `npm run seed` 供单独测试合约时使用,不要与 `sto-app` 的 `seed` 用在同一套合约上。

## 运行合约测试

需要 Foundry。依赖不入库,安装和测试命令见 [contracts/v1/README.md](contracts/v1/README.md)。

## 密钥

`devnet/config/nodes/` 里的节点密钥和 `devnet/lib/env.mjs` 里的助记词是公开的测试密钥,**只能用于本机测试链**,不要向对应地址转入任何真实资产。正式环境的密钥、`.env` 文件和股东个人信息一律不得提交。
