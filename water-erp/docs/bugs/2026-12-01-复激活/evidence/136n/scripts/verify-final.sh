#!/usr/bin/env bash
# 136n：在隔离工作区的最终提交上全量验证（五个门户的全量用例与类型检查、改过的源码与新增用例的 lint、
# 供应商门户全量（CI validate 跑它）、文案巡检闸、红牌闸）。日志落 /tmp/136n/logs/final-*.log，汇总落 final-summary.txt。
# 用法：bash /tmp/136n/verify-final.sh
set -u
WT=/home/asus/桌面/ERP/.worktrees/136n-portals
WE=$WT/water-erp
L=/tmp/136n/logs
BASE=50c680a39
S=$L/final-summary.txt
: > "$S"
say() { echo "$*" | tee -a "$S"; }

cd "$WT" || exit 3
say "提交：$(git rev-parse --short HEAD)（$(git log -1 --format='%s' | cut -c1-60)）；工作区未提交的行数：$(git status --porcelain | wc -l)"
say "开始：$(date '+%F %T')"

suite() { # 名称 目录 命令…
  local name=$1 dir=$2; shift 2
  ( cd "$dir" && "$@" ) > "$L/final-$name.log" 2>&1
  local rc=$?
  local stats
  stats=$(/usr/bin/grep -aE '^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) ' "$L/final-$name.log" | sed -E 's/^ℹ //' | tr '\n' ' ')
  say "用例 $name：退出码 $rc；$stats"
}
quiet() { # 名称 目录 命令…
  local name=$1 dir=$2; shift 2
  ( cd "$dir" && "$@" ) > "$L/final-$name.log" 2>&1
  local rc=$?
  say "$name：退出码 $rc；输出 $(wc -l < "$L/final-$name.log") 行"
  return $rc
}

# ── 全量用例 ──
suite tests-public  "$WE/apps/public-portal" node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/*.test.ts"
suite tests-web      "$WE/apps/web"           node_modules/.bin/tsx --test "src/**/*.test.ts"
suite tests-expert   "$WE/apps/expert-portal" node --test src/lib/__tests__/*.test.ts
suite tests-bid      "$WE/apps/bid-portal"    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/__tests__/*.test.ts"
suite tests-mobile   "$WE/apps/mobile-portal" node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/lib/__tests__/*.test.ts"
suite tests-supplier "$WE/apps/supplier-portal-next" node_modules/.bin/tsx --test src/lib/__tests__/*.test.ts src/components/__tests__/*.test.tsx src/utils/__tests__/*.test.ts

# ── 类型检查 ──
for p in public-portal web expert-portal bid-portal mobile-portal; do
  quiet "tsc-$p" "$WE/apps/$p" node_modules/.bin/tsc --noEmit
done

# ── lint：五份新用例 + 本分支改过的源码（与基点比）──
git -c core.quotepath=false diff --name-only "$BASE" HEAD -- water-erp/apps | sed 's#^water-erp/##' > "$L/final-changed-files.txt"
for p in public-portal web expert-portal bid-portal mobile-portal; do
  files=$(/usr/bin/grep -a "^apps/$p/" "$L/final-changed-files.txt" | sed "s#^apps/$p/##" | /usr/bin/grep -aE '\.(ts|tsx)$' | tr '\n' ' ')
  quiet "eslint-$p" "$WE/apps/$p" node_modules/.bin/eslint $files
done

# ── 两道闸 ──
quiet copy-lint "$WE" bash scripts/copy-lint.sh --ci
quiet copy-lint-selftest "$WE" bash scripts/copy-lint.selftest.sh
quiet redcards "$WE" bash scripts/check-cgzxui-redcards.sh --ci

say "结束：$(date '+%F %T')"
say "工作区未提交的行数（跑完以后）：$(git status --porcelain | wc -l)"
