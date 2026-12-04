#!/usr/bin/env bash
# 136n 收尾：给走查的「改之前」一轮导出一份基点版本的门户（/tmp/136nf/base-wt），不动任何检出。
# 做法：git archive 导出基点上的四个门户目录、共享包目录与根 package.json / lockfile（都是基点的受管文件）；
#       依赖目录用 cp -al 硬链接复制隔离工作区里的（依赖在基点与分支头上一样；硬链接不占空间，也不许在副本里就地改文件）；
#       不拷 .next（那是开发服务器自己的缓存，副本里让它重新生成）。
# 注意：node_modules 不能用软链——Turbopack 见到指向工程根以外的软链会直接崩溃（2026-12-04 实录）。
# 用法：bash /tmp/136nf/make_base_export.sh <基点>
set -euo pipefail
BASE="$1"
W=/home/asus/桌面/ERP/.worktrees/136n-followup
WE=$W/water-erp
B=/tmp/136nf/base-wt
APPS="public-portal web mobile-portal supplier-portal-next"
PKGS="shared config client ukey"

[ -e "$B" ] && { echo "✋ $B 已存在，先处理掉旧的再导出"; exit 3; }
mkdir -p "$B"
git -C "$W" archive "$BASE" water-erp/package.json water-erp/pnpm-lock.yaml water-erp/pnpm-workspace.yaml \
  $(for a in $APPS; do echo "water-erp/apps/$a"; done) water-erp/packages | tar -x -C "$B"
cp -al "$WE/node_modules" "$B/water-erp/node_modules"
for a in $APPS; do
  cp -al "$WE/apps/$a/node_modules" "$B/water-erp/apps/$a/node_modules"
done
for p in $PKGS; do
  cp -al "$WE/packages/$p/dist" "$B/water-erp/packages/$p/dist"
  [ -d "$WE/packages/$p/node_modules" ] && cp -al "$WE/packages/$p/node_modules" "$B/water-erp/packages/$p/node_modules"
done
echo "导出完成：$B（基点 ${BASE:0:9}）"
for f in "water-erp/apps/public-portal/src/app/home-client.tsx" \
         "water-erp/apps/mobile-portal/src/app/(main)/dashboard/page.tsx" \
         "water-erp/apps/web/src/app/(main)/admin/compliance-rules/page.tsx" \
         "water-erp/apps/supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx"; do
  a=$(git -C "$W" rev-parse "$BASE:$f"); b=$(git -C "$W" hash-object "$B/$f")
  [ "$a" = "$b" ] && echo "与基点一致：$f" || { echo "✋ 与基点不一致：$f"; exit 4; }
done
echo "隔离工作区未提交的行数：$(git -C "$W" status --porcelain | wc -l)"
