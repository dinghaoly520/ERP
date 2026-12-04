#!/usr/bin/env bash
# 136n 收尾：五条新/改用例的「基点红、改后绿」对照（照最终提交重跑）。
# 基点 = 本地 main 的头（分支就是从它长出来的）；改后 = 工作区分支的头。
# 基点那一侧在 /tmp 镜像里跑：基点的页面 + 分支头上的用例副本（真副本，不链接）。
# 用法：bash red_green.sh <输出目录>
set -u
OUT="$1"
W=/home/asus/桌面/ERP/.worktrees/136n-followup
BASE=$(git -C "$W" merge-base main HEAD)
HEAD=$(git -C "$W" rev-parse --short HEAD)
MIR=/tmp/136nf/base-check/apps
TSXS="$W/water-erp/apps/supplier-portal-next/node_modules/.bin/tsx"
TSXW="$W/water-erp/apps/web/node_modules/.bin/tsx"
NODE=(node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test)
mkdir -p "$OUT"
echo "base=$BASE head=$HEAD" | tee "$OUT/red-green-summary.txt"

summary() { # 文件 汇总行
  /usr/bin/grep -aE "^ℹ (tests|pass|fail)" "$1" | tr '\n' ' ' | sed 's/ℹ //g'
}

# ---------- 基点：页面取基点版本，用例取分支头上的 ----------
mkdir -p "$MIR/public-portal/src/lib" "$MIR/public-portal/src/app" \
  "$MIR/mobile-portal/src/lib/__tests__" "$MIR/mobile-portal/src/app/(main)/dashboard" \
  "$MIR/web/src/lib" "$MIR/web/src/app/(main)/admin/compliance-rules" \
  "$MIR/supplier-portal-next/src/lib/__tests__/helpers" "$MIR/supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall"
P=water-erp/apps
git -C "$W" show "$BASE:$P/public-portal/src/app/home-client.tsx" > "$MIR/public-portal/src/app/home-client.tsx"
git -C "$W" show "$BASE:$P/mobile-portal/src/app/(main)/dashboard/page.tsx" > "$MIR/mobile-portal/src/app/(main)/dashboard/page.tsx"
git -C "$W" show "$BASE:$P/web/src/app/(main)/admin/compliance-rules/page.tsx" > "$MIR/web/src/app/(main)/admin/compliance-rules/page.tsx"
git -C "$W" show "$BASE:$P/supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx" > "$MIR/supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx"
cp "$W/$P/public-portal/src/lib/home-announce-block.test.ts" "$MIR/public-portal/src/lib/"
cp "$W/$P/mobile-portal/src/lib/__tests__/dashboard-retry.test.ts" "$MIR/mobile-portal/src/lib/__tests__/"
cp "$W/$P/web/src/lib/compliance-rules-retry.test.ts" "$MIR/web/src/lib/"
cp "$W/$P/supplier-portal-next/src/lib/__tests__/hall-exchange-wording.test.ts" "$MIR/supplier-portal-next/src/lib/__tests__/"
cp "$W/$P/supplier-portal-next/src/lib/__tests__/helpers/strip-comments.ts" "$MIR/supplier-portal-next/src/lib/__tests__/helpers/"

echo "== 基点（页面是基点的，用例是分支头的）——应当红" | tee -a "$OUT/red-green-summary.txt"
( cd "$MIR/public-portal" && "${NODE[@]}" src/lib/home-announce-block.test.ts ) > "$OUT/red-base-public-home-announce.log" 2>&1
echo "public home-announce-block：exit=$? $(summary "$OUT/red-base-public-home-announce.log")" | tee -a "$OUT/red-green-summary.txt"
( cd "$MIR/mobile-portal" && "${NODE[@]}" src/lib/__tests__/dashboard-retry.test.ts ) > "$OUT/red-base-mobile-dashboard-retry.log" 2>&1
echo "mobile dashboard-retry：exit=$? $(summary "$OUT/red-base-mobile-dashboard-retry.log")（其中「主数据的读取仍不跟着重取信号重跑」一条是守现状的，基点上也该绿）" | tee -a "$OUT/red-green-summary.txt"
( cd "$MIR/web" && "$TSXW" --test src/lib/compliance-rules-retry.test.ts ) > "$OUT/red-base-web-compliance-rules-retry.log" 2>&1
echo "web compliance-rules-retry：exit=$? $(summary "$OUT/red-base-web-compliance-rules-retry.log")（其中「跟着 stage 变化自动重读规则」一条是守既有副作用的，基点上也该绿）" | tee -a "$OUT/red-green-summary.txt"
( cd "$MIR/supplier-portal-next" && "$TSXS" --test src/lib/__tests__/hall-exchange-wording.test.ts ) > "$OUT/red-base-supplier-hall-exchange-wording.log" 2>&1
echo "supplier hall-exchange-wording：exit=$? $(summary "$OUT/red-base-supplier-hall-exchange-wording.log")" | tee -a "$OUT/red-green-summary.txt"

# ---------- 改后：工作区分支头，原样跑 ----------
echo "== 分支头 $HEAD——应当全绿" | tee -a "$OUT/red-green-summary.txt"
( cd "$W/$P/public-portal" && "${NODE[@]}" src/lib/home-announce-block.test.ts ) > "$OUT/green-public-home-announce.log" 2>&1
echo "public home-announce-block：exit=$? $(summary "$OUT/green-public-home-announce.log")" | tee -a "$OUT/red-green-summary.txt"
( cd "$W/$P/mobile-portal" && "${NODE[@]}" src/lib/__tests__/dashboard-retry.test.ts ) > "$OUT/green-mobile-dashboard-retry.log" 2>&1
echo "mobile dashboard-retry：exit=$? $(summary "$OUT/green-mobile-dashboard-retry.log")" | tee -a "$OUT/red-green-summary.txt"
( cd "$W/$P/web" && "$TSXW" --test src/lib/compliance-rules-retry.test.ts ) > "$OUT/green-web-compliance-rules-retry.log" 2>&1
echo "web compliance-rules-retry：exit=$? $(summary "$OUT/green-web-compliance-rules-retry.log")" | tee -a "$OUT/red-green-summary.txt"
( cd "$W/$P/supplier-portal-next" && "$TSXS" --test src/lib/__tests__/hall-exchange-wording.test.ts src/components/__tests__/bid-alert-readability.test.tsx ) > "$OUT/green-supplier-hall-wording-and-readability.log" 2>&1
echo "supplier hall-exchange-wording + bid-alert-readability：exit=$? $(summary "$OUT/green-supplier-hall-wording-and-readability.log")" | tee -a "$OUT/red-green-summary.txt"

echo "== 基点那一侧红在哪几句（每份日志的头一条断言）" | tee -a "$OUT/red-green-summary.txt"
for f in red-base-public-home-announce red-base-mobile-dashboard-retry red-base-web-compliance-rules-retry red-base-supplier-hall-exchange-wording; do
  echo "-- $f" | tee -a "$OUT/red-green-summary.txt"
  /usr/bin/grep -aE "^✖ |AssertionError \[ERR_ASSERTION\]" "$OUT/$f.log" | awk '!seen[$0]++' | cut -c1-260 | tee -a "$OUT/red-green-summary.txt"
done
echo "非断言报错（TypeError 之类，应当没有）：" | tee -a "$OUT/red-green-summary.txt"
/usr/bin/grep -alE "TypeError|ReferenceError|SyntaxError|RangeError" "$OUT"/red-base-*.log "$OUT"/green-*.log 2>/dev/null | tee -a "$OUT/red-green-summary.txt"
echo "(end)" | tee -a "$OUT/red-green-summary.txt"
