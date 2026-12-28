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
- 以下命令都用 root 在本目录(`deploy/production`)运行。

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
6. **部署合约:** `docker compose run --rm tools node /sto/devnet/scripts/deploy.mjs`。如果提示连不上节点,等十秒再试。
7. **建立管理账户:** `cp staff.example.json staff.json`,填写 5 名董事和 7 个岗位的真实姓名,然后运行 `docker compose run --rm tools npm run staff:production -- /work/staff.json`。屏幕会显示每人的一次性密码,只显示这一次,7 天内有效。请分别交给本人,不要群发。
8. **启动网站:** `docker compose up -d --wait`,然后打开 `https://域名/admin/`。
9. **马上备份一次:** `scripts/backup.sh`。从第 7 步起,岗位私钥只存在数据库里。
10. **设置定时任务:** `crontab -e`,加入下面两行(把路径换成实际位置)。

```
30 3 * * * /opt/sto/deploy/production/scripts/backup.sh >> /var/log/sto-backup.log 2>&1
*/5 * * * * /opt/sto/deploy/production/scripts/monitor.sh >> /var/log/sto-monitor.log 2>&1
```

管理人员第一次登录时,要设自己的登录密码(至少 12 位)和交易密码,并用手机验证器扫码。之后每次登录都要输入动态验证码。之后按管理后台「系统初始化」的步骤办理。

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
- 岗位私钥的明文已从密钥文件移除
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

- **能用 root 登录服务器的人,实际上能取得全部私钥。** 4 个节点、主密钥和数据库都在同一台机器上,多签和岗位分离防不住这个人。主密钥目前是 `secrets/app/master.key` 里的明文,建议改用云服务商的 KMS 保护。
- 服务器停机,整个系统就停。
- 董事和审计机构的私钥由后端加密保管,还不是由本人保管。
- 更换管理人员(换人而不是换密码)需要多签修改链上权限,目前没有页面。
- 以后把节点分到各方时,各方自己生成新的节点密钥,同步后由现有节点投票加入,再移除旧节点。那时需要临时打开 QBFT 接口。

## 验证记录

2026-12-28 在 Linux 上用 `localhost` 作域名走过一遍:生成密钥、部署合约、12 个管理账户首次登录、导入 3 名虚构股东、初始发行、加密备份、清空、恢复,恢复后名册一致,并继续提交和复核了净值。没有在 Ubuntu 26.04、阿里云或真实域名证书上试过。
