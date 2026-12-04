#!/usr/bin/env bash
# 136n 收尾：在隔离工作区的最终提交上全量验证（六个门户的全量用例；动过的四个门户的类型检查与 lint；
# 供应商门户全量（CI validate 跑它）；文案巡检闸及其自测；红牌闸）。日志落 /tmp/136nf/logs/final-*.log，汇总落 final-summary.txt。
# 用法：bash /tmp/136nf/verify_final.sh
set -u
WT=/home/asus/桌面/ERP/.worktrees/136n-followup
WE=$WT/water-erp
L=/tmp/136nf/logs
BASE=$(git -C "$WT" merge-base main HEAD)
S=$L/final-summary.txt
: > "$S"
say() { echo "$*" | tee -a "$S"; }

cd "$WT" || exit 3
say "提交：$(git rev-parse --short HEAD)（$(git log -1 --format='%s' | cut -c1-60)）；基点 ${BASE:0:9}；工作区未提交的行数：$(git status --porcelain | wc -l)"
say "开始：$(date '+%F %T')"

suite() { # 名称 目录 命令…
  local name=$1 dir=$2; shift 2
  ( cd "$dir" && "$@" ) > "$L/final-$name.log" 2>&1
  local rc=$?
  local stats skips
  stats=$(/usr/bin/grep -aE '^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) ' "$L/final-$name.log" | sed -E 's/^ℹ //' | tr '\n' ' ')
  say "用例 $name：退出码 $rc；$stats"
  skips=$(/usr/bin/grep -aE "^﹣ " "$L/final-$name.log" | sed -E 's/ \([0-9.]+ms\)//' | head -8 | tr '\n' ';')
  [ -z "$skips" ] || say "    跳过的：$skips"
  if /usr/bin/grep -aqE "^(TypeError|ReferenceError|SyntaxError|RangeError)\b" "$L/final-$name.log"; then say "    ⚠ 日志里有非断言报错"; fi
}
quiet() { # 名称 目录 命令…
  local name=$1 dir=$2; shift 2
  ( cd "$dir" && "$@" ) > "$L/final-$name.log" 2>&1
  local rc=$?
  say "$name：退出码 $rc；输出 $(wc -l < "$L/final-$name.log") 行"
  return $rc
}

# ── 全量用例（六个门户）──
suite tests-public  "$WE/apps/public-portal" node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/*.test.ts"
suite tests-web      "$WE/apps/web"           node_modules/.bin/tsx --test "src/**/*.test.ts"
suite tests-expert   "$WE/apps/expert-portal" node --test src/lib/__tests__/*.test.ts
suite tests-bid      "$WE/apps/bid-portal"    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/__tests__/*.test.ts"
suite tests-mobile   "$WE/apps/mobile-portal" node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/__tests__/*.test.ts"
suite tests-supplier "$WE/apps/supplier-portal-next" node_modules/.bin/tsx --test src/lib/__tests__/*.test.ts src/components/__tests__/*.test.tsx src/utils/__tests__/*.test.ts

# ── 类型检查（动过的四个门户）──
for p in public-portal web mobile-portal supplier-portal-next; do
  quiet "tsc-$p" "$WE/apps/$p" node_modules/.bin/tsc --noEmit
done

# ── lint：本分支改过的源码与新增用例（逐门户原样跑；与基点的逐文件对照另见 lint_compare.py）──
git -c core.quotepath=false diff --name-only "$BASE" HEAD -- water-erp/apps | sed 's#^water-erp/##' > "$L/final-changed-files.txt"
say "本分支改动的文件：$(wc -l < "$L/final-changed-files.txt") 个"
for p in public-portal web mobile-portal supplier-portal-next; do
  files=$(/usr/bin/grep -a "^apps/$p/" "$L/final-changed-files.txt" | sed "s#^apps/$p/##" | /usr/bin/grep -aE '\.(ts|tsx)$' | tr '\n' ' ')
  [ -n "$files" ] || continue
  quiet "eslint-$p" "$WE/apps/$p" node_modules/.bin/eslint $files
done

# ── 三道闸（含 12-04 新增的手写类颜色工具类闸）──
quiet copy-lint "$WE" bash scripts/copy-lint.sh --ci
quiet copy-lint-selftest "$WE" bash scripts/copy-lint.selftest.sh
if [ -f "$WE/scripts/check-hand-class-color.selftest.mjs" ]; then
  quiet hand-class-color-selftest "$WE" node scripts/check-hand-class-color.selftest.mjs
  quiet hand-class-color "$WE" node scripts/check-hand-class-color.mjs --ci
fi
quiet redcards "$WE" bash scripts/check-cgzxui-redcards.sh --ci

say "结束：$(date '+%F %T')"
say "工作区未提交的行数（跑完以后）：$(git status --porcelain | wc -l)"
