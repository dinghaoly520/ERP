#!/usr/bin/env bash
# 跑一个门户的用例，日志落 /tmp/136sc/logs/<标签>-<门户>.log，并打印汇总行与失败的用例名
# 用法：bash /tmp/136sc/step.sh <标签> <门户>…
set -uo pipefail
W=/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp
tag=$1; shift
for p in "$@"; do
  log="/tmp/136sc/logs/$tag-$p.log"
  (cd "$W" && pnpm --filter "$p" test) > "$log" 2>&1
  rc=$?
  summ=$(grep -E '^# (tests|pass|fail|skipped) ' "$log" | tr '\n' ' ')
  echo "[$tag] $p 退出码=$rc  $summ"
  if [ "$rc" != 0 ]; then
    echo "  失败的用例／文件："
    grep -E '^not ok|^# Subtest|^  error:|Cannot find module|ERR_MODULE_NOT_FOUND' "$log" | cut -c1-230 | head -40
  fi
done
