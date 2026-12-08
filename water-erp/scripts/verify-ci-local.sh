#!/usr/bin/env bash
# 本地 CI 等价校验——推送前的最后一道闸（2026-12-08 CI 反复红诊断落地）
#
# 背景：近 30 次 push 16 红，三类根因——①双线合并结果零验证就推（构造参数/函数签名
# 漂移、闸与 e2e 夹具错位只在合并后的树上出现）；②一次破坏连续多次红（旧红未修，
# 后续每次推送都替它背锅）；③本地 Asia/Shanghai × CI UTC 的时区差让时区敏感用例
# 本地恒绿（2026-12-08 bid.service.spec 期望 10:00 实收 02:00 实录）。本脚本逐步
# 镜像 .github/workflows/ci.yml 的 validate job，全程 TZ=UTC 与 CI runner 对齐。
#
# 用法：pnpm verify（或 bash scripts/verify-ci-local.sh）
# 时机：任务收尾、尤其【合并之后】push 之前必跑（CLAUDE.md 铁律）。
# 不含：e2e job（需 postgres/redis/minio + 破坏性重灌 seed，按需单独跑
#       `pnpm --filter api test:e2e`）；pnpm install（拉取后先装依赖是既有铁律，不在此重复）。
# 语义：不 fail-fast——跑完全部步骤后汇总失败清单，一次看清要修什么再动手。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 与 CI runner（UTC）对齐——时区敏感用例在本地北京时间下恒绿、到 CI 才红
export TZ=UTC

FAILED=()
STEP_START=0

run_step() { # $1=步骤名（与 CI 步骤名对齐）；其余=命令
  local name="$1"; shift
  STEP_START=$(date +%s)
  printf '\n\033[1m▶ %s\033[0m\n' "$name"
  if "$@"; then
    printf '\033[32m✓ %s（%ss）\033[0m\n' "$name" "$(( $(date +%s) - STEP_START ))"
  else
    printf '\033[31m✗ %s\033[0m\n' "$name" >&2
    FAILED+=("$name")
  fi
}

run_step "Build shared packages (generate 依赖 shared 类型)" bash -c '
  pnpm --filter @water-erp/shared build &&
  pnpm --filter @water-erp/config build &&
  pnpm --filter @water-erp/ukey build &&
  # client 也是 dist 消费（dist 不入库）——漏建则八门户 tsc 全线隐式 any
  pnpm --filter @water-erp/client build
'

run_step "Generate Prisma client" pnpm db:generate
run_step "Validate Prisma schema" pnpm db:validate
run_step "TypeScript type check (api)" pnpm --filter api exec tsc --noEmit

# 2026-09-08 全门户 tsc 闸 + 2026-11-30 mobile-portal 补入——与 ci.yml 同名单
for portal in web bid-portal expert-portal supplier-portal-next public-portal assistant bigscreen mobile-portal; do
  run_step "TypeScript type check ($portal)" pnpm --filter "$portal" exec tsc --noEmit
done

run_step "Lint (api)" pnpm --filter api exec eslint "src/**/*.ts" "test/**/*.ts"
run_step "cgzxui red-card check" bash scripts/check-cgzxui-redcards.sh --ci
run_step "copy-lint selftest (文案巡检闸的契约自测)" bash scripts/copy-lint.selftest.sh
run_step "copy-lint (文案巡检闸)" bash scripts/copy-lint.sh --ci
run_step "hand-class-color selftest (手写类颜色闸的契约自测)" node scripts/check-hand-class-color.selftest.mjs
run_step "check-hand-class-color (手写类上的颜色工具类闸)" node scripts/check-hand-class-color.mjs --ci

run_step "Unit tests (api)" pnpm --filter api test

# shared + 8 门户 node:test 套件——与 ci.yml 同名单
for pkg in @water-erp/shared supplier-portal-next web assistant public-portal bid-portal expert-portal bigscreen mobile-portal; do
  run_step "Unit tests ($pkg, node:test)" pnpm --filter "$pkg" test
done

echo
if [ ${#FAILED[@]} -eq 0 ]; then
  printf '\033[32m✅ verify 全绿——与 CI validate job 等价\033[0m\n'
  exit 0
fi
printf '\033[31m❌ %d 步失败（与 CI validate job 同口径，push 前须全修）：\033[0m\n' "${#FAILED[@]}"
printf '  - %s\n' "${FAILED[@]}"
exit 1
