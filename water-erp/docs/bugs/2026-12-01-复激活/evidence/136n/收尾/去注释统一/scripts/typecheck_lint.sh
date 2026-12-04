#!/usr/bin/env bash
# 五个门户的 tsc --noEmit（与 CI validate 同款命令）+ 改动文件的 eslint（信息门户没有 eslint 配置，不跑）
set -uo pipefail
W=/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp
cd "$W"
for p in public-portal web expert-portal bid-portal mobile-portal; do
  log="/tmp/136sc/logs/tsc-$p.log"
  pnpm --filter "$p" exec tsc --noEmit > "$log" 2>&1
  rc=$?
  errs=$(grep -c 'error TS' "$log")
  echo "[tsc] $p 退出码=$rc  error TS 行数=$errs"
  [ "$rc" = 0 ] || grep 'error TS' "$log" | head -12
done
for p in web expert-portal bid-portal mobile-portal; do
  case "$p" in
    # 工作台的用例放在 src/lib/ 下（它的用例脚本不进 __tests__），辅助文件照旧在 __tests__/helpers/——第一遍把用例的路径写错了，归档的这一份已改
    web) files="src/lib/__tests__/helpers/strip-comments.ts src/lib/strip-comments.test.ts src/lib/refresh-button-wording.test.ts src/lib/compliance-rules-retry.test.ts";;
    *) files="src/lib/__tests__/helpers/strip-comments.ts src/lib/__tests__/strip-comments.test.ts src/lib/__tests__/refresh-button-wording.test.ts $( [ "$p" = mobile-portal ] && echo src/lib/__tests__/dashboard-retry.test.ts )";;
  esac
  log="/tmp/136sc/logs/eslint-$p.log"
  (cd "apps/$p" && pnpm exec eslint $files) > "$log" 2>&1
  rc=$?
  echo "[eslint] $p 退出码=$rc  $(grep -E 'problem|error|warning' "$log" | tail -1)"
  [ "$rc" = 0 ] || tail -15 "$log"
done
echo "tsc 以后工作区多出来的未跟踪文件：$(git status --porcelain | /usr/bin/grep -a -v -E 'strip-comments|refresh-button-wording|dashboard-retry|home-announce-block|compliance-rules-retry|helpers/$' | tr '\n' ' ')"
