#!/usr/bin/env bash
# 136n 收尾：最终提交上的第一批核对（评审在读工作区的时候也能跑——三个脚本都只读工作区，写 /tmp 镜像与日志）：
#   ① 五条用例「基点红、改后绿」对照；② 四条新用例的变异自查；③ 提示条可读性用例（W4）的变异自查。
# 用法：bash /tmp/136nf/run_final_part1.sh <输出目录>
set -u
OUT="$1"
W=/home/asus/桌面/ERP/.worktrees/136n-followup
P=water-erp/apps/supplier-portal-next
mkdir -p "$OUT"
echo "分支头 $(git -C "$W" rev-parse --short HEAD)；基点 $(git -C "$W" merge-base main HEAD | cut -c1-9)；开始 $(date '+%T')"
echo "== ① 基点红、改后绿"
bash /tmp/136nf/red_green.sh "$OUT" > "$OUT/red-green.out" 2>&1
echo "   退出码=$?"
echo "== ② 四条新用例的变异自查"
python3 -B /tmp/136nf/mut_tests.py "$OUT/mut-tests" > "$OUT/mut-tests.out" 2>&1
echo "   退出码=$?"
echo "== ③ W4 变异自查（先核对镜像里两份用例就是基点与分支头上的）"
git -C "$W" show "main:$P/src/components/__tests__/bid-alert-readability.test.tsx" > /tmp/136nf/mirror-s/src/components/__tests__/bid-alert-readability.base.test.tsx
cp "$W/$P/src/components/__tests__/bid-alert-readability.test.tsx" /tmp/136nf/mirror-s/src/components/__tests__/bid-alert-readability.new.test.tsx
git -C "$W" show "main:$P/src/app/(main)/bids/[id]/page.tsx" > "/tmp/136nf/mirror-s/src/app/(main)/bids/[id]/page.tsx"
python3 -B /tmp/136nf/mut_w4.py bid-alert-readability.base.test.tsx bid-alert-readability.new.test.tsx "$OUT/mut-w4" > "$OUT/mut-w4.out" 2>&1
echo "   退出码=$?"
echo "结束 $(date '+%T')；工作区未提交的行数：$(git -C "$W" status --porcelain | wc -l)"
