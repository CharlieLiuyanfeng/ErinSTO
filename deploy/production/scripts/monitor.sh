#!/usr/bin/env bash
# 每 5 分钟由 cron 运行:检查出块、各容器、磁盘和备份,有问题就发到告警群。同一问题每小时最多发一次。
set -uo pipefail
cd "$(dirname "$0")/.."
get() { sed -n "s/^$1=//p" .env | tail -1; }
HOOK=$(get ALERT_WEBHOOK); BAD=()
for s in $(docker compose config --services 2>/dev/null || echo node1 node2 node3 node4 db app); do [[ -n $(docker compose ps -q --status running "$s" 2>/dev/null) ]] || { [[ $s == node4 && -n $(ls -d backups/.tmp.* 2>/dev/null) ]] || BAD+=("$s 没有运行"); }; done
docker compose exec -T app node -e "fetch('http://127.0.0.1:4600/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" >/dev/null 2>&1 || BAD+=("后端无响应,或两分钟没有新区块")
USED=$(df --output=pcent . | tail -1 | tr -dc 0-9); (( USED < 85 )) || BAD+=("磁盘已用 ${USED}%")
[[ -n $(find backups -name 'sto-*.tar.age' -mmin -1560 2>/dev/null) ]] || BAD+=("26 小时内没有成功的备份")
[[ -z $(get BACKUP_UPLOAD) ]] && BAD+=("备份没有送到另一处") || [[ -n $(find backups/.uploaded -mmin -1560 2>/dev/null) ]] || BAD+=("26 小时内备份没有成功送到另一处")
(( ${#BAD[@]} )) || { rm -f backups/.alerted; echo "正常"; exit 0; }
MSG="STO 系统告警:$(IFS=';'; echo "${BAD[*]}")"; echo "$MSG"
[[ -n $HOOK ]] || exit 1
[[ -n $(find backups/.alerted -mmin -60 2>/dev/null) && $(cat backups/.alerted) == "$MSG" ]] && exit 1
curl -fsS -m 10 -H 'content-type: application/json' -d "{\"msgtype\":\"text\",\"text\":{\"content\":\"$MSG\"}}" "$HOOK" >/dev/null && { mkdir -p backups; echo "$MSG" > backups/.alerted; }
exit 1
