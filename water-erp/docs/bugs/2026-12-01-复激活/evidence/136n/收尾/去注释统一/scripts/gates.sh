#!/usr/bin/env bash
set -uo pipefail
W=/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp
cd "$W"
echo "== 1. copy-lint selftest"
bash scripts/copy-lint.selftest.sh > /tmp/136sc/logs/gate-copylint-self.log 2>&1
echo "  rc=$?  $(tail -2 /tmp/136sc/logs/gate-copylint-self.log | tr '\n' ' ')"

echo "== 2. copy-lint --ci"
bash scripts/copy-lint.sh --ci > /tmp/136sc/logs/gate-copylint.log 2>&1
echo "  rc=$?  $(tail -3 /tmp/136sc/logs/gate-copylint.log | tr '\n' ' ')"

echo "== 3. hand-class-color selftest"
node scripts/check-hand-class-color.selftest.mjs > /tmp/136sc/logs/gate-handcolor-self.log 2>&1
echo "  rc=$?  $(tail -2 /tmp/136sc/logs/gate-handcolor-self.log | tr '\n' ' ')"

echo "== 4. check-hand-class-color --ci"
node scripts/check-hand-class-color.mjs --ci > /tmp/136sc/logs/gate-handcolor.log 2>&1
echo "  rc=$?  $(tail -3 /tmp/136sc/logs/gate-handcolor.log | tr '\n' ' ')"

echo "== 5. check-cgzxui-redcards --ci（预期 4 处，同事 re-extract-modal.tsx → 136o）"
bash scripts/check-cgzxui-redcards.sh --ci > /tmp/136sc/logs/gate-redcards.log 2>&1
echo "  rc=$?  $(grep -E 'FAIL|re-extract-modal|合计|总计|红牌' /tmp/136sc/logs/gate-redcards.log | tail -5 | tr '\n' ' ')"

echo "== 6. supplier-portal-next suite（未改，回归抽查）"
pnpm --filter supplier-portal-next test > /tmp/136sc/logs/gate-supplier-test.log 2>&1
echo "  rc=$?  $(grep -E '^ℹ (tests|pass|fail|skipped) ' /tmp/136sc/logs/gate-supplier-test.log | tr '\n' ' ')"
