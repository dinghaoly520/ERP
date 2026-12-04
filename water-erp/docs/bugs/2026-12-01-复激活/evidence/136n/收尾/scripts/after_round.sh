#!/usr/bin/env bash
# 136n 收尾走查的「改之后」一轮：分支头的源码原样跑 walk3 --round after。不动工作区里的任何文件。
# 用法：bash /tmp/136nf/after_round.sh [walk3 的其它参数…]
set -u
W=/home/asus/桌面/ERP/.worktrees/136n-followup
[ -z "$(git -C "$W" status --porcelain)" ] || { echo "✋ 工作区不干净，停"; git -C "$W" status --short; exit 3; }
echo "分支头 $(git -C "$W" rev-parse --short HEAD)（$(git -C "$W" log -1 --format='%s' | python3 -c 'import sys; print(sys.stdin.read().strip()[:48])')）"
node /tmp/136nf/walk3.cjs --round after --shots "$@"
rc=$?
[ -z "$(git -C "$W" status --porcelain)" ] || { echo "✋ 跑完以后工作区不干净"; git -C "$W" status --short; exit 4; }
echo "round=after 退出码=$rc；工作区干净（$(date '+%H:%M:%S')）"
