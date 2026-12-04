#!/usr/bin/env bash
# 136n 收尾：换基以后的最终提交上，从头跑一遍全部核对（顺序固定，单个后台任务；只读隔离工作区，写 /tmp）：
#   1 导出基点（走查「改之前」用）→ 2 第一批（基点红改后绿、变异自查）→ 3 全量（六个门户用例、类型检查、lint、四道闸）
#   → 4 走查「改之前」→ 5 走查「改之后」→ 6 两轮逐项对照 → 7 走查以后的类型检查。
# 用法：bash /tmp/136nf/run_all_final.sh > /tmp/136nf/logs/run-all-final.out 2>&1
set -u
W=/home/asus/桌面/ERP/.worktrees/136n-followup
L=/tmp/136nf/logs
BASE=$(git -C "$W" merge-base main HEAD); HEAD=$(git -C "$W" rev-parse HEAD)
echo "最终一轮：分支头 ${HEAD:0:9} 基点 ${BASE:0:9}；开始 $(date '+%F %T')"
[ -z "$(git -C "$W" status --porcelain)" ] || { echo "✋ 工作区不干净，停"; git -C "$W" status --short; exit 3; }

echo "== 1 导出基点（$(date '+%T')）"
bash /tmp/136nf/make_base_export.sh "$BASE" 2>&1 | tail -7
[ "${PIPESTATUS[0]}" = 0 ] || { echo "✋ 导出失败"; exit 4; }

echo "== 2 第一批：基点红改后绿 + 变异自查（$(date '+%T')）"
bash /tmp/136nf/run_final_part1.sh "$L/final" > "$L/final-part1.out" 2>&1
echo "退出码=$?"; cat "$L/final-part1.out"

echo "== 3 全量（$(date '+%T')）"
bash /tmp/136nf/verify_final.sh

echo "== 4 走查：改之前（$(date '+%T')）"
bash /tmp/136nf/before_round.sh > "$L/walk3-before.out" 2>&1
echo "退出码=$?"; tail -4 "$L/walk3-before.out"

echo "== 5 走查：改之后（$(date '+%T')）"
bash /tmp/136nf/after_round.sh > "$L/walk3-after.out" 2>&1
echo "退出码=$?"; tail -3 "$L/walk3-after.out"

echo "== 6 两轮逐项对照（$(date '+%T')）"
python3 -B /tmp/136nf/compare_walk.py "$L/walk3-对照.txt" > "$L/walk3-compare.out" 2>&1
echo "退出码=$?"; head -3 "$L/walk3-对照.txt"; tail -3 "$L/walk3-对照.txt"

echo "== 7 走查以后的类型检查（.next 还在）"
for p in public-portal web mobile-portal supplier-portal-next; do
  ( cd "$W/water-erp/apps/$p" && node_modules/.bin/tsc --noEmit ) > "$L/post-walk-tsc-$p.log" 2>&1
  echo "tsc $p：退出码=$?；输出 $(wc -l < "$L/post-walk-tsc-$p.log") 行"
done
echo "结束 $(date '+%F %T')；工作区未提交的行数：$(git -C "$W" status --porcelain | wc -l)"
