#!/usr/bin/env bash
# 136n 收尾走查的「改之前」一轮：跑 git archive 导出的基点版本（/tmp/136nf/base-wt），不动任何检出——
# 评审者在读隔离工作区的时候也可以跑。（早先的做法是把四个页面临时换回基点版本再换回来，已弃用。）
# 导出：make_base_export.sh（git archive 导出基点上的受管文件，依赖目录用 cp -al 硬链接复制隔离工作区里的——
#       依赖在基点与分支头上一样；node_modules 不能用软链，Turbopack 见到指向工程根以外的软链会直接崩溃）。
# 用法：bash /tmp/136nf/before_round.sh [walk3 的其它参数…]
set -u
W=/home/asus/桌面/ERP/.worktrees/136n-followup
EXPORT=/tmp/136nf/base-wt
BASE=$(git -C "$W" merge-base main HEAD)
FILES=(
  "water-erp/apps/public-portal/src/app/home-client.tsx"
  "water-erp/apps/mobile-portal/src/app/(main)/dashboard/page.tsx"
  "water-erp/apps/web/src/app/(main)/admin/compliance-rules/page.tsx"
  "water-erp/apps/supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx"
)
[ -d "$EXPORT/water-erp/apps" ] || { echo "✋ 没有导出目录 $EXPORT"; exit 3; }
echo "基点 ${BASE:0:9}，分支头 $(git -C "$W" rev-parse --short HEAD)；改之前的源码取自 git archive 导出的 $EXPORT"
for f in "${FILES[@]}"; do
  a=$(git -C "$W" rev-parse "$BASE:$f"); b=$(git -C "$W" hash-object "$EXPORT/$f")
  [ "$a" = "$b" ] || { echo "✋ 导出里的不是基点版本：$f"; exit 3; }
done
echo "导出里的四个页面与基点逐字节一致"
WALK_APPS="$EXPORT/water-erp/apps" node /tmp/136nf/walk3.cjs --round before --shots "$@"
rc=$?
echo "round=before 退出码=$rc；隔离工作区未提交的行数：$(git -C "$W" status --porcelain | wc -l)（$(date '+%H:%M:%S')）"
