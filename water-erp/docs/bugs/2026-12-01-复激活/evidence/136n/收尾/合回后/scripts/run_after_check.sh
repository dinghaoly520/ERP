#!/usr/bin/env bash
# 136n 收尾合回以后的核对：起 after_check.cjs。移动驾驶舱页面闸白名单里的那个用户名从仓库根 CLAUDE.md 里取，
# 只放进环境变量，不打印、不落盘。
# 用法：bash /tmp/136nf/run_after_check.sh
set -u
U=$(/usr/bin/grep -aoE '`1[0-9]{10}`→系统管理员' /home/asus/桌面/ERP/CLAUDE.md | head -1 | tr -d '`' | sed 's/→系统管理员//')
[ "${#U}" = 11 ] || { echo "✋ 从 CLAUDE.md 取不到那个用户名（长度 ${#U}）"; exit 3; }
echo "开始 $(date '+%F %T')；main=$(git -C /home/asus/桌面/ERP rev-parse --short main)"
WALK_MOBILE_USER="$U" node /tmp/136nf/after_check.cjs
rc=$?
unset U
echo "after_check 退出码=$rc；结束 $(date '+%F %T')"
