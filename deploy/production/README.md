# 正式环境部署(单台服务器)

在一台 Linux 服务器上运行 HECHAIN 正式链(4 个节点)、PostgreSQL、后端和 HTTPS 网站。与 `devnet/` 完全分开:密钥全部重新生成,chainId 也不同。

**录入真实股东和资金之前:** 合约须已定稿,并确认通过第三方审计。多数合约部署后不能修改,之后再改就要重新部署、重新初始化。

## 对外开放什么

只有 80 和 443 端口。节点、数据库和后端都在内部网络里,服务器外面连不到。80 端口只用来申请证书和跳转到 HTTPS。

## 服务器要求

- Ubuntu 24.04 或 26.04,8 核、16 GB 内存、512 GB SSD 足够。4 个节点各限 1 GB Java 内存,实际合计预计 6 至 8 GB。
- 已安装 Docker Engine 和 Compose 插件([官方说明](https://docs.docker.com/engine/install/ubuntu/)),以及 `git`、`age`、`curl`:`apt install git age curl`。
- 域名已解析到这台服务器,并已完成 ICP 备案。
- 云服务商的安全组只放行 80、443,以及只允许管理员固定 IP 访问的 22。Docker 开放的端口会绕过 ufw,所以要在安全组里限制。
- **系统盘和数据盘都已加密**(见下一节)。加密要在部署之前做好,之后再做需要停机迁移。
- 以下命令都用 root 在本目录(`deploy/production`)运行。

## 部署前:加密云盘

主密钥、数据库和链数据都在这块盘上。加密后,单独拿到云盘或快照的人读不出内容。阿里云的加密云盘不另收加密费用,用默认密钥(服务密钥)即可,不需要购买 KMS 实例([官方说明](https://help.aliyun.com/zh/ecs/user-guide/encryption-overview))。

1. 在 ECS 控制台打开这台实例的云盘详情,看系统盘是否写明“已加密”。如果是,本节到此为止。
2. 没有加密时,已有的盘不能直接加密,要更换操作系统([官方步骤](https://help.aliyun.com/zh/ecs/user-guide/replace-the-operating-system-of-an-instance))。**这会清空系统盘,** 只能在确认上面没有需要的东西、且还没有任何正式数据时做。在实例详情页选“全部操作 > 更换操作系统 > 更换系统盘”,选 Ubuntu 镜像,在系统盘设置里启用加密,登录方式选密钥对。系统盘须是 ESSD 系列。
3. 重新打开云盘详情,确认写明“已加密”。确认不再需要后,删除之前未加密的快照。

它防不住已经登录服务器的人,也防不住能操作这个阿里云账号的人。所以阿里云账号要开启多因素登录,日常操作用权限受限的 RAM 用户。以后如需密钥调用记录和随时停用密钥的能力,再考虑购买 KMS 软件实例(2026-12 官网标价每月 2,499 元)。

## 中国大陆的服务器:镜像从别处带过来

大陆服务器直接从 Docker Hub 下载常会失败。阿里云的镜像加速器已停止同步最新镜像,且不允许商业用途,不要依赖它。

做法是在能正常下载的电脑上打包,再传到服务器。电脑和服务器须同为 x86-64;Apple 芯片的电脑要先执行 `export DOCKER_DEFAULT_PLATFORM=linux/amd64`。

```
# 电脑上,在 deploy/production 目录。先按下文第 1 步准备好 .env
docker compose build app
docker compose pull node1 db proxy
docker save sto-app:production hyperledger/besu:26.12.1 postgres:16 caddy:2 | gzip > sto-images.tar.gz
# 传到服务器后
gunzip -c sto-images.tar.gz | docker load
```

## 首次部署

1. **填写配置:** `cp .env.example .env`,逐项填写。股权名称和代码写进合约后不能修改。
2. **生成备份密钥:** 在另一台电脑上运行 `age-keygen -o sto-backup.key`,把显示的公钥(`age1` 开头)填进 `.env` 的 `BACKUP_RECIPIENT`。私钥文件离线保存两份,不要放到服务器上。丢失后所有备份都打不开。
3. **构建镜像:** `docker compose build app`。已经用上一节的方法导入时跳过。
4. **生成正式链的密钥:** `docker compose run --rm --no-deps tools node /sto/deploy/production/scripts/init.mjs`。只能运行一次,已有密钥时会拒绝。
5. **启动节点和数据库:** `docker compose up -d --wait db node1 node2 node3 node4`
6. **登记硬件钱包:** 见下一节。董事和审计机构的地址在部署时写进合约,所以必须先登记。
7. **部署合约:** `docker compose run --rm tools node /sto/devnet/scripts/deploy.mjs`。如果提示连不上节点,等十秒再试。
8. **建立管理账户:** 运行 `docker compose run --rm tools npm run staff:production -- /work/staff.json`。屏幕会显示每人的一次性密码,只显示这一次,7 天内有效。请分别交给本人,不要群发。
9. **启动网站:** `docker compose up -d --wait`,然后打开 `https://域名/admin/`。
10. **马上备份一次:** `scripts/backup.sh`。从第 8 步起,后端保管的岗位私钥只存在数据库里。
11. **设置定时任务:** `crontab -e`,加入下面两行(把路径换成实际位置)。

```
30 3 * * * /opt/sto/deploy/production/scripts/backup.sh >> /var/log/sto-backup.log 2>&1
*/5 * * * * /opt/sto/deploy/production/scripts/monitor.sh >> /var/log/sto-monitor.log 2>&1
```

管理人员第一次登录时,要设自己的登录密码(至少 12 位)和交易密码,并用手机验证器扫码。之后每次登录都要输入动态验证码。之后按管理后台「系统初始化」的步骤办理。

## 登记硬件钱包

5 名董事和审计机构的私钥只在各自的硬件钱包里,服务器上没有。每人一台,各用自己新生成的助记词。

**型号要求:** 能用二维码离线签名,支持 ERC-4527(Keystone 的二维码格式)、EIP-712 和自定义链编号。建议 Keystone 3 Pro,使用支持多币种的固件,不要用只支持比特币的版本;OneKey Pro 采用同样的二维码格式,可作备选。两种都还没有用实机在本系统上试过。**先买一台,走完下面第 1 至 4 步,再采购其余的。** 请从官方渠道购买,收到后先更新固件。

1. 启动登记网页:`docker compose --profile enroll up -d enroll`,再运行 `docker compose up -d --no-deps proxy`。
2. 每人用有摄像头的电脑或手机打开 `https://域名/wallet/`,按提示读取地址,再用正式链的编号试签一份提案和一笔交易。
3. 试签成功后得到一串登记码,发给部署人员。登记码不含私钥。
4. `cp staff.example.json staff.json`,填写 12 人的真实姓名,并把登记码填进 5 名董事和审计机构的 `wallet`。运行 `docker compose run --rm --no-deps tools npm run wallets:check -- /work/staff.json`。
5. **逐一打电话给本人**,核对屏幕列出的地址与其硬件钱包显示的一致。这一步防止登记码在传递途中被换掉,不能省。
6. 停掉登记网页:`docker compose --profile enroll rm -sf enroll proxy`。

只想先试一台钱包时,不需要服务器:在电脑上运行 `npm run build` 和 `CHAIN_ID=20261228 npm run enroll`(在 `apps/sto-app`),打开 `http://127.0.0.1:4600/wallet/`。

**助记词:** 手写或刻在金属板上,离线保存,不拍照、不存电脑。钱包坏了可以用助记词在新的钱包上恢复,地址不变。5 名董事中 3 人签名生效,丢失 1 至 2 把时,其余董事仍可以在链上签署更换,但目前没有操作页面。审计机构只有一把,更换要多签修改两处权限,各等 48 小时。

**签名时:** 网页显示二维码,钱包扫描后显示合约地址和数据,本人确认后网页再扫钱包的二维码。钱包多半不能把数据翻译成中文,网页上“与钱包屏幕逐项核对”列出了同样的内容。

## 先演练,再正式启用

`.env` 里的 `SITE_NOTICE` 会显示在页眉和登录页。演练时写明数据是虚构的。

净值公示期是 24 小时、优先购买期是 30 天,与正式运营相同,所以演练从录入首个净值到启用至少要一天。优先购买期可在「交易规则」临时改短。

演练结束后重新开始:

1. `docker compose down --volumes`。**这会永久删除链和数据库,只能用于演练数据。**
2. 把 `secrets`、`config`、`deployment` 三个目录移到别处,确认不再需要后删除。
3. 清空 `.env` 里的 `SITE_NOTICE`,从第 4 步重新开始。正式链使用全新的密钥。

## 启动检查

后端启动时逐项检查,有一项不符合就拒绝启动,并在 `docker compose logs app` 里列出全部原因:

- 使用 PostgreSQL、HTTPS 专用 Cookie,主密钥来自文件
- 公司户名不是示例名称
- 链不是测试链,部署时的净值公示期不短于 24 小时,升级延时不短于 48 小时
- 治理多签、审计签名人、所有账户钱包和定时任务都没有用公开的测试密钥
- 董事和审计机构的私钥不在服务器上
- 其余岗位私钥的明文已从密钥文件移除
- 每个管理账户都有双重验证,没有人用公开的测试密码

## 备份和恢复

`backup.sh` 把数据库、链数据、密钥和配置打包加密到 `backups/`。备份链数据时会停 node4 几秒,其余 3 个节点继续出块。

**备份必须再送到另一处。** 在 `.env` 的 `BACKUP_UPLOAD` 填一个命令,备份文件路径会作为它的最后一个参数。没有设置时 `monitor.sh` 会一直告警。

恢复要在一台没有数据的服务器上进行:取得同一版本的代码,准备好镜像,再运行

```
scripts/restore.sh 备份文件.tar.age sto-backup.key
```

恢复后登录后台核对股东名册和最近的记录,再把域名指过去。原来的服务器必须先停掉,两边不能同时运行。建议每季度演练一次恢复。

## 日常操作

| 情况 | 做法 |
|---|---|
| 查看状态 | `docker compose ps`、`scripts/monitor.sh` |
| 有人忘记密码或丢失手机 | 先核实本人身份,再运行 `docker compose run --rm tools npm run login:reset -- 用户名`。股东一般在管理后台「准入与股东」办理重置,不用这个命令 |
| 更新网页或后端 | 先备份,更新代码并重新构建镜像,再运行 `docker compose up -d app`。改了合约的版本不能这样更新 |
| 停机维护 | `docker compose stop`,之后 `docker compose up -d --wait` |

`docker compose down` 加上 `--volumes` 会删除全部数据,正式环境不要使用。

## 现阶段的限制

- **能用 root 登录服务器的人,实际上能取得董事和审计机构以外的全部私钥,** 包括股东和其他岗位的。他不能代替董事或审计机构签名,但可以改动网页,让人看到的内容与实际要签的不同。所以签名时要核对钱包屏幕上的合约地址和数据,重大事项请两名董事在不同设备上各自核对。4 个节点也在同一台机器上。主密钥是 `secrets/app/master.key` 里的明文,靠云盘加密防止硬盘外泄。
- 服务器停机,整个系统就停。
- 自持密钥只用模拟钱包测试过,还没有用实机试过。
- 更换管理人员(换人而不是换密码)需要多签修改链上权限,目前没有页面。
- 以后把节点分到各方时,各方自己生成新的节点密钥,同步后由现有节点投票加入,再移除旧节点。那时需要临时打开 QBFT 接口。

## 验证记录

2026-12-28 在 Linux 上用 `localhost` 作域名走过一遍:生成密钥、部署合约、12 个管理账户首次登录、导入 3 名虚构股东、初始发行、加密备份、清空、恢复,恢复后名册一致,并继续提交和复核了净值。没有在 Ubuntu 26.04、阿里云或真实域名证书上试过。

2026-12-28 改为自持密钥后,同样用 `localhost` 重新走了一遍到初始发行:登记 6 个模拟硬件钱包、核对登记码、部署合约、12 个账户首次登录、3 名董事用模拟硬件钱包签署初始发行。没有核对登记码时,部署程序会拒绝。没有用真实的硬件钱包试过。
