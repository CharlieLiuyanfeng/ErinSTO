#!/usr/bin/env bash
# 部署到共用服务器之前的检查。只读取信息,不安装、不修改、不重启任何东西。
# 用法:sudo bash preflight.sh [加密数据盘的挂载目录]
# 结果里有网站域名和端口,发出前可自行删去不想提供的行。不读取密码、密钥或网站内容。
set -uo pipefail
DIR=${1:-/data/sto}
has() { command -v "$1" >/dev/null 2>&1; }
h() { printf '\n== %s\n' "$1"; }
[[ $(id -u) == 0 ]] || echo "注意:没有用 root 运行,端口对应的程序会显示不全"

h "系统"
. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-未知},$(uname -m),$(nproc) 核,已运行 $(($(cut -d. -f1 /proc/uptime) / 86400)) 天,负载 $(cut -d' ' -f1-3 /proc/loadavg)"
awk '/^MemTotal/{t=$2}/^MemAvailable/{a=$2}/^SwapTotal/{s=$2}END{printf "内存共 %.1f GB,可用 %.1f GB,交换分区 %.1f GB\n",t/1048576,a/1048576,s/1048576; if(a<9*1048576)print "不足:本系统需要约 9 GB 可用内存"}' /proc/meminfo

h "磁盘"
df -hT -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null
has lsblk && lsblk -o NAME,TYPE,SIZE,FSTYPE,MOUNTPOINT
P=$DIR; while [[ ! -d $P ]]; do P=$(dirname "$P"); done
if [[ $(df --output=source "$P" | tail -1) == "$(df --output=source / | tail -1)" ]]; then echo "未就绪:$DIR 还在系统盘上,加密数据盘没有挂载到这里"
else echo "$DIR 在单独的磁盘上。是否已加密,要在阿里云控制台的云盘详情里看"; fi

h "网站程序和端口"
if has ss; then ss -Hltnp | awk '{print $4, $6}' | sort -u; else echo "没有 ss 命令"; fi
for p in nginx apache2 httpd caddy openresty tengine; do pgrep -x "$p" >/dev/null && echo "正在运行:$p"; done
[[ -d /www/server/panel ]] && echo "装有宝塔面板"
has ss && for p in 4600 4601 4602; do ss -Hltn "sport = :$p" | grep -q . && echo "$p 已被占用" || echo "$p 可用"; done
has nginx && { echo "nginx 里的域名:"; nginx -T 2>/dev/null | sed -n 's/^[[:space:]]*server_name[[:space:]]\+\(.*\);.*/\1/p' | sort -u; }

h "Docker 和网段"
if has docker; then docker version --format 'Docker {{.Server.Version}}' 2>&1 | tail -1; docker compose version 2>&1 | tail -1; docker ps --format '容器 {{.Names}}  {{.Image}}  {{.Ports}}' 2>/dev/null
  echo "docker 用户组(等同 root):$(getent group docker | cut -d: -f4)"
else echo "没有安装 Docker"; fi
has ip && ip -4 route | awk '{print $1, $2, $3}'

h "谁能登录"
echo "可登录的账户:$(awk -F: '$7 ~ /sh$/{print $1}' /etc/passwd | xargs)"
echo "sudo 用户组:$(getent group sudo wheel 2>/dev/null | cut -d: -f4 | xargs)"
has sshd && sshd -T 2>/dev/null | grep -Ei '^(passwordauthentication|permitrootlogin) '
echo; echo "检查完毕,没有改动任何设置"
