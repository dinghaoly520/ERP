#!/usr/bin/env bash
# 136n：「改之前」那一轮走查。把隔离工作区里五个门户的 src 临时换回分支基点，跑走查，换回来，核对工作区干净。
# 用法：bash /tmp/136n/before-round.sh [--only 门户,门户] [--ids 编号,编号] [--shots]
set -u
WT=/home/asus/桌面/ERP/.worktrees/136n-portals
BR=fix/136n-refresh-wording
PATHS="water-erp/apps/public-portal/src water-erp/apps/web/src water-erp/apps/expert-portal/src water-erp/apps/bid-portal/src water-erp/apps/mobile-portal/src"
BASE=$(git -C "$WT" merge-base main "$BR")
[ -n "$BASE" ] || { echo "✋ 算不出分支基点"; exit 3; }
restore() {
  git -C "$WT" checkout HEAD -- $PATHS
  local n
  n=$(git -C "$WT" status --porcelain | wc -l)
  echo "换回以后的提交：$(git -C "$WT" rev-parse --short HEAD)；工作区未提交的行数：$n（应为 0）"
  if [ "$n" != 0 ]; then echo "✋ 工作区不干净，停下来看"; exit 4; fi
}
trap restore EXIT
[ -z "$(git -C "$WT" status --porcelain)" ] || { echo "✋ 开跑前工作区不干净"; exit 3; }
HEAD0=$(git -C "$WT" rev-parse --short HEAD)
echo "基点 ${BASE:0:9}，工作区提交 $HEAD0；$(date '+%H:%M:%S') 把五个门户的 src 换回基点"
git -C "$WT" checkout "$BASE" -- $PATHS
echo "换回的文件数：$(git -C "$WT" diff --cached --name-only | wc -l)"
node /tmp/136n/walk2.cjs --round before --shots "$@" > /tmp/136n/logs/walk2-before.log 2>&1
rc=$?
echo "走查退出码：$rc"; tail -2 /tmp/136n/logs/walk2-before.log
