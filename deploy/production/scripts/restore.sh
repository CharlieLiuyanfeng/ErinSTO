#!/usr/bin/env bash
# 在一台空的服务器上从加密备份恢复。已有密钥或数据时拒绝运行,不会覆盖。
# 用法:scripts/restore.sh 备份文件.tar.age 备份私钥文件 [--dedicated]
# --dedicated:从共用服务器迁到专用服务器,改用自带的 HTTPS 网站和默认数据位置
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
[[ $# == 2 || ( $# == 3 && $3 == --dedicated ) ]] || { echo "用法:scripts/restore.sh 备份文件.tar.age 备份私钥文件 [--dedicated]"; exit 1; }
for f in secrets config deployment .env; do [[ ! -e $f ]] || { echo "$f 已存在,拒绝覆盖"; exit 1; }; done
[[ -z $(docker volume ls -q --filter name=^sto-production_) ]] || { echo "已有 sto-production 数据卷,拒绝覆盖"; exit 1; }
TMP=$(mktemp -d "$PWD/.restore.XXXXXX"); trap 'rm -rf "$TMP"' EXIT
age -d -i "$2" "$1" | tar -C "$TMP" -xf -
echo "备份时的代码版本:$(cat "$TMP/version")。当前:$(git rev-parse HEAD 2>/dev/null || echo 未知)"
[[ ${3:-} != --dedicated ]] || sed -i -E 's/^(COMPOSE_FILE|DATA_DIR|APP_PORT)=/#&/' "$TMP/.env"
DATA=$(sed -n 's/^DATA_DIR=//p' "$TMP/.env" | tail -1)
if [[ -n $DATA ]]; then
  [[ -z $(find "$DATA" -mindepth 2 -print -quit 2>/dev/null) ]] || { echo "$DATA 里已有数据,拒绝覆盖"; exit 1; }
  mkdir -p "$DATA"/{node1,node2,node3,node4,db}
fi
cp -a "$TMP/secrets" "$TMP/config" "$TMP/deployment" "$TMP/.env" .
docker image inspect sto-app:production >/dev/null 2>&1 || docker compose build app
docker compose create node1 node2 node3 node4 db >/dev/null 2>&1
for i in 1 2 3 4; do
  docker compose run --rm --no-deps -T --entrypoint tar -v "sto-production_node$i-data:/chain" tools -C /chain -xf - < "$TMP/chain.tar"
done
docker compose up -d --wait db
docker compose exec -T db pg_restore -U sto -d sto --no-owner --exit-on-error < "$TMP/db.dump"
docker compose up -d --wait node1 node2 node3 node4
docker compose up -d --wait
echo "已恢复并启动。请登录管理后台核对股东名册和最近的记录。"
