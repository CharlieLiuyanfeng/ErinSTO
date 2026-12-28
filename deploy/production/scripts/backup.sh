#!/usr/bin/env bash
# 每日加密备份:数据库、链数据、密钥和配置。只有持有备份私钥的人能打开。
# 先备数据库再备链:恢复后链比数据库新,后端会自动补齐事件。
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
get() { sed -n "s/^$1=//p" .env | tail -1; }
RECIPIENT=$(get BACKUP_RECIPIENT); KEEP=$(get BACKUP_KEEP); UPLOAD=$(get BACKUP_UPLOAD)
[[ $RECIPIENT == age1* ]] || { echo "没有在 .env 设置 BACKUP_RECIPIENT"; exit 1; }
command -v age >/dev/null || { echo "没有安装 age"; exit 1; }
mkdir -p backups
exec 9>backups/.lock; flock -n 9 || { echo "另一个备份正在运行"; exit 1; }

TMP=$(mktemp -d "$PWD/backups/.tmp.XXXXXX")
cleanup() { docker compose start node4 >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
OUT="backups/sto-$(date +%Y%m%d-%H%M%S).tar.age"

docker compose exec -T db pg_dump -U sto -Fc sto > "$TMP/db.dump"
# 停一个节点取得一致的链数据。其余 3 个节点继续出块
for n in node1 node2 node3; do [[ -n $(docker compose ps -q --status running "$n") ]] || { echo "$n 没有运行,此时停 node4 会停链,先不备份"; exit 1; }; done
docker compose stop node4 >/dev/null 2>&1
docker compose run --rm --no-deps -T --entrypoint tar -v sto-production_node4-data:/chain:ro tools -C /chain -cf - . > "$TMP/chain.tar"
docker compose start node4 >/dev/null 2>&1
git -C . rev-parse HEAD > "$TMP/version" 2>/dev/null || echo unknown > "$TMP/version"
cp -a secrets config deployment .env "$TMP/"
tar -C "$TMP" -cf - . | age -r "$RECIPIENT" -o "$OUT.part"
mv "$OUT.part" "$OUT"
ls -1t backups/sto-*.tar.age | tail -n "+$((${KEEP:-14} + 1))" | xargs -r rm -f --
echo "已备份 $OUT($(du -h "$OUT" | cut -f1))"
if [[ -n $UPLOAD ]]; then $UPLOAD "$OUT"; date +%s > backups/.uploaded; echo "已送到另一处"; else echo "注意:没有设置 BACKUP_UPLOAD,备份只在本机,服务器损坏时会一起丢失"; fi
