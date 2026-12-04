#!/usr/bin/env bash
# 最终代码提交上的整套验证（全部只读工作区；变异与差分在 /tmp 的镜像里）。日志落 /tmp/136sc/logs/final-*
set -uo pipefail
WT=/home/asus/桌面/ERP/.worktrees/136n-strip-comments
W=$WT/water-erp
L=/tmp/136sc/logs
cd "$WT"
echo "== 0. 工作区"; git -c core.quotepath=false status --porcelain | sed 's/^/     /'; echo "     HEAD $(git rev-parse --short=9 HEAD)"
echo "== 1. 只改注释的核对"
node /tmp/136sc/comment_only.mjs "$WT" > $L/final-comment-only.log 2>&1; echo "     退出码=$?  $(tail -1 $L/final-comment-only.log)"
echo "== 2. 五个门户的用例"
bash /tmp/136sc/step.sh final public-portal web expert-portal bid-portal mobile-portal
echo "== 3. 类型检查与 eslint"
bash /tmp/136sc/typecheck_lint.sh 2>&1 | sed 's/^/     /'
for p in web expert-portal bid-portal mobile-portal; do cp "$L/eslint-$p.log" "$L/final-eslint-$p.log"; done
for p in public-portal web expert-portal bid-portal mobile-portal; do cp "$L/tsc-$p.log" "$L/final-tsc-$p.log"; done
echo "== 4. 各份相同"
node /tmp/136sc/sameness.mjs > $L/final-sameness.log 2>&1; echo "     退出码=$?  $(tail -1 $L/final-sameness.log)  不成立 $(/usr/bin/grep -a -c '✗' $L/final-sameness.log) 项"
echo "== 5. 换过去读到的内容变没变（旧写法取自基点原文）"
node /tmp/136sc/equiv_old_vs_new.mjs "$WT" cf1fd8123 > $L/final-equiv-old-vs-new.log 2>&1; echo "     退出码=$?  $(tail -1 $L/final-equiv-old-vs-new.log)"
echo "== 6. 挪走的四条样本用例有没有丢断言（差分）"
node /tmp/136sc/equiv_samples.mjs "$WT" cf1fd8123 > $L/final-equiv-samples.log 2>&1; echo "     退出码=$?  $(tail -1 $L/final-equiv-samples.log)"
echo "== 7. 变异自查（镜像里的 typescript 按门户真实解析路径）"
node /tmp/136sc/mutate.mjs > $L/final-mutation-run.log 2>&1; echo "     退出码=$?  $(head -1 $L/final-mutation-run.log)"
node /tmp/136sc/mutreport.mjs > $L/final-mutation-report.log 2>&1; echo "     核对退出码=$?  $(head -1 $L/final-mutation-report.log) ｜ $(tail -1 $L/final-mutation-report.log)"
cp $L/mutation-results.json $L/final-mutation-results.json; cp $L/mutation-corpus.json $L/final-mutation-corpus.json
echo "== 8. 全量闸"
bash /tmp/136sc/gates.sh 2>&1 | sed 's/^/     /'
for g in copylint-self copylint handcolor-self handcolor redcards supplier-test; do cp "$L/gate-$g.log" "$L/final-gate-$g.log"; done
echo "== 9. 收尾"; git -c core.quotepath=false status --porcelain | wc -l | sed 's/^/     工作区改动文件数（应为 7，都是只改注释的那几个）: /'
echo "DONE $(date '+%F %T')"
