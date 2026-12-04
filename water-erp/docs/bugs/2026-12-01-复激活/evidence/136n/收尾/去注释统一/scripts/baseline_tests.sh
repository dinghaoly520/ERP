#!/usr/bin/env bash
set -euo pipefail
W=/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp
mkdir -p /tmp/136sc/logs
for p in public-portal web expert-portal bid-portal mobile-portal; do
  echo "=== baseline $p ==="
  (cd "$W" && pnpm --filter "$p" test) > "/tmp/136sc/logs/baseline-$p.log" 2>&1
  tail -12 "/tmp/136sc/logs/baseline-$p.log" | grep -E '^# (tests|suites|pass|fail|skipped|duration)' || tail -8 "/tmp/136sc/logs/baseline-$p.log"
done
