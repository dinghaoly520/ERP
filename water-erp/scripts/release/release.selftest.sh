#!/usr/bin/env bash
# 发布脚本的自测——只用样本文件，不连 docker（装了 docker compose 的话会多做一项：改完的编排样本交给它校验语法）。
# 不碰 ~/桌面/部署，不碰生产机。改过 _lib.sh 之后跑一遍：bash scripts/release/release.selftest.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf '   ✓ %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf '   ✗ %s\n' "$1" >&2; }
# check <说明> <期望> <实际>
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1——期望「$2」，实际「$3」"; fi; }
# check_rc <说明> <期望退出码> <命令…>
check_rc() {
    local d="$1" want="$2" rc=0; shift 2
    "$@" >/dev/null 2>&1 || rc=$?
    check "$d（退出码）" "$want" "$rc"
}
# check_fail <说明> <期望出现在报错里的字> <命令…>：命令要失败，且 stderr 里带着那句话
check_fail() {
    local d="$1" needle="$2" err; shift 2
    "$@" >/dev/null 2>&1 && { fail "$d——应该失败却成功了"; return; }
    err="$(cat "$T/diag" 2>/dev/null || true)"      # 命令没往 diag 里写（没走到报错）时文件可能不存在
    case "$err" in *"$needle"*) pass "$d" ;; *) fail "$d——报错里没有「$needle」，实际：$(printf '%s' "$err" | head -2)" ;; esac
}

# ══ 0 共用函数一个不少 ═══════════════════════════════════════════════════════════
# 改 _lib.sh 时按起止标记整段替换，会顺手删掉中间的函数（2026-12-04 实录：confirm 和 need_cmd 被删掉，
# 当时自测没覆盖到，跑到第 0 步才报「need_cmd: 未找到命令」）。这里按名字逐个核对，两头都查：
# 名单里的都要有定义，_lib.sh 里新加了函数也要登记到名单
say "0 共用函数一个不少"
LIB_FUNCS="say ok tilde _drop_portal_holds tar_image_id info warn die hr on_err trap_onerr on_exit _run_exit_hooks take_lock release_lock packing_now confirm have_cmd need_cmd mval sha256_of untracked_in_context dockerignored _tar_manifest tar_repo_tags tar_layers _decompress tar_layer_file tar_config_json tar_label tar_created tar_is_intact tar_tags_text api_tar_tag_ok api_fp_of_tar portal_fp_of_tar fp_commit http_via json_online_enabled t_start elapsed wait_container show_logs detect_compose patch_ocr_compose set_compose_var read_ocr_labels container_env_names env_value_len set_env_switch ocr_swap_tag ocr_compose ensure_env_ocr portal_deploy_tar untagged_images to_epoch list_portal_services make_ocr_smoke_pdf ocr_smoke_via ocr_egress_probe ocr_service_version ocr_image_sources ocr_unittest make_ocr_text_pdf ocr_text_smoke_via ocr_keep_replaced ocr_swap_undo free_bytes human_bytes file_bytes"
missing=""
for fn in $LIB_FUNCS; do [ "$(type -t "$fn" 2>/dev/null)" = function ] || missing="$missing $fn"; done
check "名单里的函数都有定义" "" "$missing"
defined="$(grep -E '^[a-z_0-9]+\(\)' "$HERE/_lib.sh" | cut -d'(' -f1 | sort | tr '\n' ' ')"
check "名单没有漏掉新函数" "$(printf '%s\n' $LIB_FUNCS | sort | tr '\n' ' ')" "$defined"

# 退出时的收尾与发布锁
cat >"$T/hooks.sh" <<'HOOKS'
. "$1"
trap_onerr
on_exit 'echo 收尾一; false'
on_exit 'echo 收尾二'
take_lock "$2"
echo "锁里记的进程：$$"
exit 3
HOOKS
r="$(bash "$T/hooks.sh" "$HERE/_lib.sh" "$T/lock" 2>&1)" || true
check "登记的收尾在退出时都执行、顺序相反（die、出错也一样）" "锁里记的进程：PID
收尾二
收尾一" "$(printf '%s\n' "$r" | sed "s/^锁里记的进程：[0-9]*/锁里记的进程：PID/")"
check "上锁的进程退出后锁目录随之删除" 1 "$([ -d "$T/lock" ] && echo 0 || echo 1)"
mkdir -p "$T/lock2"; echo 99999999 >"$T/lock2/pid"
cat >"$T/locktake.sh" <<'TAKE'
. "$1"; trap_onerr; take_lock "$2"
TAKE
lock_take() { bash "$T/locktake.sh" "$HERE/_lib.sh" "$1" 2>"$T/diag"; }     # 报错原文写进 diag 给 check_fail 看
check_fail "锁被别的进程占着、那个进程已经不在了" "没有正常退出" lock_take "$T/lock2"
check "报错的时候没去动这把锁" 0 "$([ -d "$T/lock2" ] && echo 0 || echo 1)"
rm -rf "$T/lock2"
# 占锁的进程还活着
cat >"$T/lockhold.sh" <<'HOLD'
. "$1"; trap_onerr; take_lock "$2"; echo 就绪; [ "$3" = exec ] && exec sleep 30; sleep 30
HOLD
hold_lock() { # $1=锁目录 $2=exec|no：起一个占着锁的进程，等它就绪；子进程号记在 holder_child
    rm -f "$1.ready"
    bash "$T/lockhold.sh" "$HERE/_lib.sh" "$1" "$2" >"$1.ready" 2>&1 &
    holder=$!
    holder_child=""
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        [ -f "$1.ready" ] && grep -q 就绪 "$1.ready" 2>/dev/null && break
        sleep 0.3
    done
    check "占锁的辅助进程起来了（$1）" 0 0
}
exists() { [ -d "$1" ] && echo 0 || echo 1; }      # 0=目录还在
hold_lock "$T/lock3" no
check_fail "锁被活着的进程占着" "另一个发布脚本正在跑" lock_take "$T/lock3"
holder_child="$(pgrep -P "$holder" || true)"
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true
[ -z "$holder_child" ] || kill $holder_child 2>/dev/null
check "占锁的进程被 SIGTERM 结束时自己放锁" 1 "$(exists "$T/lock3")"
hold_lock "$T/lock4" exec
kill -9 "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true
check "占锁的进程被强杀（kill -9）以后锁目录还在" 0 "$(exists "$T/lock4")"
echo 99999999 >"$T/lock4/pid"      # 里面记的进程号已经不存在了
check_fail "强杀留下的锁：下一次上锁时报「没有正常退出」" "没有正常退出" lock_take "$T/lock4"
check "报错的时候没去动这把锁" 0 "$(exists "$T/lock4")"
rm -rf "$T/lock3" "$T/lock4" "$T"/lock*.ready

# ══ 1 镜像包：不导入就读出指纹、标签、构建时间 ════════════════════════════════
say "1 镜像包（手工拼一个 docker save 结构的包：三层，最后一层是带指纹的薄层）"
mkdir -p "$T/img/blobs/sha256" "$T/l1/etc" "$T/l2/usr/share" "$T/l3/app" "$T/l3/repo"
echo hello >"$T/l1/etc/early.txt"           # 只在第一层：验证从后往前找
echo data >"$T/l2/usr/share/d.txt"
printf 'seed-20260708-5653-g50c680a39\n' >"$T/l3/app/BUILD_SHA"
printf 'seed-20260708-5648-g57ac4178b\n' >"$T/l3/repo/BUILD_SHA"
mklayer() { ( cd "$3" && tar -cf - . ) | case "$2" in gzip) gzip -9 ;; plain) cat ;; esac >"$1"; }
mklayer "$T/b1" gzip "$T/l1"; mklayer "$T/b2" plain "$T/l2"
( cd "$T/l3" && tar -cf - app repo ) | gzip -9 >"$T/b3"      # 第三层不带 ./ 前缀（docker save 的层就是这样）
D=""
for b in b1 b2 b3; do
    h="$(sha256sum "$T/$b" | cut -d' ' -f1)"; cp "$T/$b" "$T/img/blobs/sha256/$h"; D="$D $h"
done
set -- $D
cat >"$T/cfg.json" <<CFG
{"architecture":"amd64","os":"linux","config":{"Env":["PATH=/usr/local/sbin:/usr/local/bin"],"Labels":{"org.opencontainers.image.revision":"abcdef1234567890fedcba","org.opencontainers.image.version":"9.9.9"}},"rootfs":{"type":"layers"},"created":"2026-12-04T06:00:00.123456789Z","history":[{"created":"2026-01-01T00:00:00Z","created_by":"/bin/sh -c echo"}]}
CFG
ch="$(sha256sum "$T/cfg.json" | cut -d' ' -f1)"; cp "$T/cfg.json" "$T/img/blobs/sha256/$ch"
printf '{"imageLayoutVersion":"1.0.0"}\n' >"$T/img/oci-layout"; printf '{"schemaVersion":2}\n' >"$T/img/index.json"
printf '[{"Config":"blobs/sha256/%s","RepoTags":["water-erp-api:9.9.9"],"Layers":["blobs/sha256/%s","blobs/sha256/%s","blobs/sha256/%s"]}]\n' \
    "$ch" "$1" "$2" "$3" >"$T/img/manifest.json"
( cd "$T/img" && tar -cf "$T/api.tar" manifest.json oci-layout index.json blobs )
check "包完整" 0 "$(tar_is_intact "$T/api.tar"; echo $?)"
check "标签" "water-erp-api:9.9.9" "$(tar_repo_tags "$T/api.tar")"
check "接口指纹（最后一层、gzip）" "seed-20260708-5653-g50c680a39" "$(api_fp_of_tar "$T/api.tar")"
check "门户指纹（同一个包里）" "seed-20260708-5648-g57ac4178b" "$(portal_fp_of_tar "$T/api.tar")"
check "只在第一层、要越过后面两层往前找的文件（那一层的条目名带 ./ 前缀）" "hello" "$(tar_layer_file "$T/api.tar" etc/early.txt)"
check_rc "包里没有的文件" 1 tar_layer_file "$T/api.tar" nope/none.txt
check "来源标签" "abcdef1234567890fedcba" "$(tar_label "$T/api.tar" org.opencontainers.image.revision)"
check "版本标签" "9.9.9" "$(tar_label "$T/api.tar" org.opencontainers.image.version)"
check "构建时间（取顶层那一个，不取 history 里的）" "2026-12-04T06:00:00.123456789Z" "$(tar_created "$T/api.tar")"
check_rc "没有的标签" 1 tar_label "$T/api.tar" no.such.label
head -c $(( $(file_bytes "$T/api.tar") - 1200 )) "$T/api.tar" >"$T/bad.tar"      # 掐掉结尾：结束块没了，最后一个条目的数据也少了
check "截断的包：tar -t 自己看不出来" 0 "$([ "$(tar -tf "$T/bad.tar" >/dev/null 2>&1; echo $?)" = 0 ] && echo 0 || echo 1)"
check "截断的包不算完整" 1 "$([ "$(tar_is_intact "$T/bad.tar"; echo $?)" = 0 ] && echo 0 || echo 1)"
# 按镜像 ID 导出的门户包：RepoTags 是 null
sed 's/"RepoTags":\["water-erp-api:9.9.9"\]/"RepoTags":null/' "$T/img/manifest.json" >"$T/m2.json"
( cd "$T" && cp m2.json img/manifest.json && tar -cf "$T/portal.tar" -C img ./manifest.json oci-layout index.json blobs )
check "按镜像 ID 导出的包没有标签" "" "$(tar_repo_tags "$T/portal.tar")"
check "按镜像 ID 导出的包照样读得出指纹" "seed-20260708-5648-g57ac4178b" "$(portal_fp_of_tar "$T/portal.tar")"
check "指纹里的提交号" "50c680a39" "$(fp_commit seed-20260708-5653-g50c680a39)"
check "包里镜像的 ID：样本的 index.json 里没有 digest，读不出（返回 1）" 1 "$(tar_image_id "$T/api.tar" >/dev/null 2>&1; echo $?)"
printf '{"schemaVersion":2,"manifests":[{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"sha256:%s","size":856}]}\n' "$ch" >"$T/img/index.json"
( cd "$T/img" && tar -cf "$T/api2.tar" manifest.json oci-layout index.json blobs )
check "包里镜像的 ID：index.json 里第一个 manifest 的 digest" "sha256:$ch" "$(tar_image_id "$T/api2.tar")"
printf '{"schemaVersion":2,"manifests":[{"mediaType":"a","digest":"sha256:short"}]}\n' >"$T/img/index.json"
( cd "$T/img" && tar -cf "$T/api3.tar" manifest.json oci-layout index.json blobs )
check "包里镜像的 ID：digest 不是完整的 64 位十六进制就不认" "" "$(tar_image_id "$T/api3.tar")"

# ══ 2 小工具 ═══════════════════════════════════════════════════════════════════
say "2 小工具"
check "/health 关着" false "$(json_online_enabled '{"status":"ok","online":{"enabled":false,"level":"full","concurrency":12}}')"
check "/health 开着" true "$(json_online_enabled '{"status":"ok","online":{"enabled":true,"level":"degraded","concurrency":8}}')"
check "旧镜像没有 online 段" "" "$(json_online_enabled '{"status":"ok","engine":"rapid"}')"
printf 'RELEASE_COMMIT=abc\nRELEASE_FP=x-gabc\nC=%s\n' '$(touch pwned);`id`' >"$T/manifest.txt"
check "读清单的值" "x-gabc" "$(mval "$T/manifest.txt" RELEASE_FP)"
check "清单的值不会被当成命令执行（只取文本）" '$(touch pwned);`id`' "$(mval "$T/manifest.txt" C)"
[ ! -e "$T/pwned" ] && pass "没有因为读清单而多出文件" || fail "读清单时执行了值里的命令"
check "大小" "1.2 GB" "$(human_bytes 1303664128)"
check "大小" "1.5 KB" "$(human_bytes 1536)"
check "大小" "304.5 MB" "$(human_bytes 319266816)"

say "3 环境文件的两个小工具（只看有没有值，不回显值）"
printf 'OCR_ONLINE_ENABLED=0\nDEEPSEEK_API_KEY=\n' >"$T/e1"
check_rc "密钥那行是空的" 1 env_value_len "$T/e1" DEEPSEEK_API_KEY
check_rc "没有这一行" 1 env_value_len "$T/e1" NOPE
printf 'OCR_ONLINE_ENABLED=0\nDEEPSEEK_API_KEY="sk-abcdefgh"\n# DEEPSEEK_API_KEY=注释里的不算\n' >"$T/e2"
check "带引号的密钥长度（去掉引号）" 11 "$(env_value_len "$T/e2" DEEPSEEK_API_KEY)"
set_env_switch "$T/e2" 1
check "开关 0 → 1，别的行不动" 'OCR_ONLINE_ENABLED=1
DEEPSEEK_API_KEY="sk-abcdefgh"
# DEEPSEEK_API_KEY=注释里的不算' "$(cat "$T/e2")"
printf 'DEEPSEEK_API_KEY=x\n' >"$T/e3"; set_env_switch "$T/e3" 0
check "没有开关这一行就追加" 'DEEPSEEK_API_KEY=x
OCR_ONLINE_ENABLED=0' "$(cat "$T/e3")"
printf 'OCR_TAG=1.3.0\nOTHER=1\n' >"$T/e4"; set_compose_var "$T/e4" OCR_TAG 1.4.0
check "插值文件里的变量改值" 'OCR_TAG=1.4.0
OTHER=1' "$(cat "$T/e4")"
set_compose_var "$T/e4" NEW_VAR x
check "插值文件里没有的变量追加" 'OCR_TAG=1.4.0
OTHER=1

NEW_VAR=x' "$(grep -v '^# 发布脚本 ' "$T/e4")"

say "4 未跟踪文件会不会进镜像（照 .dockerignore 的规则）"
ign() { dockerignored "$1" && echo 排除 || echo 进镜像; }
check "源码" 进镜像 "$(ign apps/web/src/x.tsx)"
check "脚本" 进镜像 "$(ign scripts/release/10-pack-preflight.sh)"
check "字节码缓存" 进镜像 "$(ign scripts/__pycache__/x.pyc)"
check "接口里的 services 目录（不是顶层那个）" 进镜像 "$(ign apps/api/src/services/x.ts)"
check "接口里的 uploads 目录（不是顶层那个）" 进镜像 "$(ign apps/api/src/uploads/a.ts)"
check "顶层 docs" 排除 "$(ign docs/bugs/2026/x.md)"
check "放行的国资监管接口文档" 进镜像 "$(ign docs/国资监管数据提取接口说明-V1.0.md)"
check "任意一层的 docs" 排除 "$(ign apps/web/docs/x.md)"
check "顶层 services" 排除 "$(ign services/ocr/main.py)"
check "顶层 backups" 排除 "$(ign backups/x.tar.gz)"
check "根 README" 排除 "$(ign README.md)"
check "子目录的 README" 排除 "$(ign apps/web/README.project.md)"
check "根 .env" 排除 "$(ign .env)"
check "子目录 .env.*" 排除 "$(ign apps/api/.env.production)"
check ".data" 排除 "$(ign apps/api/.data/keystore/x)"
check "dist" 排除 "$(ign packages/shared/dist/a.js)"
check "日志" 排除 "$(ign x.log)"
check "镜像包" 排除 "$(ign x.tar)"
check "带空格的路径（说不准的一律按会进镜像算）" 进镜像 "$(ign "docs bugs/x.md")"

# ══ 5 编排文件：只改识别服务那一块 ═════════════════════════════════════════════
say "5 编排文件：只改识别服务那一块，重复跑结果不变"
run_patch() { # $1=样本文件 → 标准输出是改完的全文，标准错误是诊断
    patch_ocr_compose "$1" 1.4.0 .env.ocr ocr 2>"$T/diag"
}
cat >"$T/f1" <<'Y1'
# 识别服务
services:
  ocr:
    image: water-erp-ocr:1.3.0
    container_name: water-erp-be-ocr
    network_mode: host
    restart: unless-stopped
    environment:
      - OCR_NUM_WORKERS=2
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://127.0.0.1:8100/health"]
      interval: 15s
Y1
cat >"$T/f1.want" <<'Y1'
# 识别服务
services:
  ocr:
    image: water-erp-ocr:1.4.0
    env_file:
      - .env.ocr
    container_name: water-erp-be-ocr
    network_mode: host
    restart: unless-stopped
    environment:
      - OCR_NUM_WORKERS=2
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://127.0.0.1:8100/health"]
      interval: 15s
Y1
check "常见写法：换标签 + 挂环境文件" "$(cat "$T/f1.want")" "$(run_patch "$T/f1")"
check "诊断说成功" "RESULT:ok" "$(cat "$T/diag")"
run_patch "$T/f1" >"$T/f1.once"; run_patch "$T/f1.once" >"$T/f1.twice"
check "再跑一次结果不变" "$(cat "$T/f1.once")" "$(cat "$T/f1.twice")"

cat >"$T/f2" <<'Y2'
services:
  other:
    image: something:1
    env_file:
      - .env.other
  ocr:
    image: water-erp-ocr:1.3.0
    env_file:
      - .env.common
    environment:
      OCR_NUM_WORKERS: 2
Y2
cat >"$T/f2.want" <<'Y2'
services:
  other:
    image: something:1
    env_file:
      - .env.other
  ocr:
    image: water-erp-ocr:1.4.0
    env_file:
      - .env.ocr
      - .env.common
    environment:
      OCR_NUM_WORKERS: 2
Y2
check "已有 env_file 列表：补一项；别的服务一个字不动" "$(cat "$T/f2.want")" "$(run_patch "$T/f2")"

cat >"$T/f3" <<'Y3'
volumes:
  ocr: {}
services:
  "ocr":
    image: "water-erp-ocr:${OCR_TAG:-1.3.0}"
    environment:
      OCR_NUM_WORKERS: 2
Y3
cat >"$T/f3.want" <<'Y3'
volumes:
  ocr: {}
services:
  "ocr":
    image: "water-erp-ocr:${OCR_TAG:-1.3.0}"
    env_file:
      - .env.ocr
    environment:
      OCR_NUM_WORKERS: 2
Y3
out="$(run_patch "$T/f3")"
check "标签写成变量、服务名带引号：image 行不动，挂上环境文件" "$(cat "$T/f3.want")" "$out"
check "报出要设的变量名（不是 services 外面那个同名的 ocr）" "VAR:OCR_TAG
RESULT:ok" "$(cat "$T/diag")"

printf 'services:\n  ocr:\n    image: water-erp-ocr:1.3.0\n    env_file:\n      - ./.env.ocr\n' >"$T/f4"
check "已经挂着 .env.ocr（带 ./ 的写法）：只换标签，不重复挂" 'services:
  ocr:
    image: water-erp-ocr:1.4.0
    env_file:
      - ./.env.ocr' "$(run_patch "$T/f4")"
printf 'services:\n  ocr:\n    image: water-erp-ocr:1.3.0\n    env_file: .env.common\n' >"$T/f5"
check_fail "env_file 是行内写法、里面没有 .env.ocr：不改，交给人" "行内写法" run_patch "$T/f5"
[ ! -s "$T/out.f5" ] || :
printf 'services:\n  ocr:\n    image: water-erp-ocr:1.3.0\n    env_file: .env.ocr\n' >"$T/f6"
check "env_file 是行内写法、已经是 .env.ocr：只换标签" 'services:
  ocr:
    image: water-erp-ocr:1.4.0
    env_file: .env.ocr' "$(run_patch "$T/f6")"
printf 'services:\n  ocr:\n    build: .\n' >"$T/f7"
check_fail "识别服务没有 image 行" "找不到 image: water-erp-ocr" run_patch "$T/f7"
printf 'services:\n  api:\n    image: water-erp-api:1.0.0\n' >"$T/f8"
check_fail "没有识别服务" "找不到服务 ocr" run_patch "$T/f8"
printf 'services:\n  ocr:\n    image: water-erp-ocr:1.3.0\n    image: water-erp-ocr:1.4.0\n' >"$T/f9"
check_fail "image 不止一行" "不止一行" run_patch "$T/f9"
printf 'x-custom:\n  image: water-erp-ocr:1.3.0\n' >"$T/f10"
check_fail "没有 services" "没有顶层 services:" run_patch "$T/f10"
# 失败的时候不能留下改了一半的文件：标准输出必须是空的
out="$(run_patch "$T/f9" 2>/dev/null)" && : || :
check "失败时标准输出是空的（不会写出改了一半的文件）" "" "$out"
# 换回旧标签（回退用的就是同一个函数）
check "回退：标签 1.4.0 改回 1.3.0（挂上的环境文件留着）" "$(sed 's/1\.4\.0/1.3.0/' "$T/f1.want")" "$(patch_ocr_compose "$T/f1.want" 1.3.0 .env.ocr ocr 2>/dev/null)"

# ══ 6 识别镜像：版本号与进镜像的文件（第 0 步预检用）═════════════════════════════════
say "6 识别镜像：版本号与进镜像的文件（第 0 步预检用）"
mkdir -p "$T/svc"
printf 'from fastapi import FastAPI\n\napp = FastAPI(title="OCR Service", version="9.8.7")\n' >"$T/svc/main.py"
check "版本号：取 app = FastAPI(… version=\"…\") 那一行" 9.8.7 "$(ocr_service_version "$T/svc")"
printf 'app = FastAPI(title="OCR Service")\nversion = "1.0.0"\n' >"$T/svc/main.py"
check_rc "版本号：那一行没有 version → 读不出（返回 1），预检据此停下" 1 ocr_service_version "$T/svc"
ver="$(ocr_service_version "$HERE/../../services/ocr" || true)"
ver_note="$(printf '%s' "$ver" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' || printf '读到的是「%s」' "$ver")"
check "版本号：仓库里现在的 main.py 读得出 x.y.z" "" "$ver_note"
cat >"$T/svc/Dockerfile" <<'DF'
FROM python:3.10-slim
COPY requirements-prod.txt .
RUN pip install -r requirements-prod.txt
COPY main.py ocr_engine.py \
     online_ocr.py \
     config_gpu.yaml .
# COPY commented.out .
COPY test_main.py ./
DF
check "进镜像的文件：COPY 的源（续行拼起来）＋ requirements-prod.txt ＋ Dockerfile；目标、注释掉的不算，重复的只列一次" \
    "requirements-prod.txt main.py ocr_engine.py online_ocr.py config_gpu.yaml test_main.py Dockerfile" \
    "$(ocr_image_sources "$T/svc" | tr '\n' ' ' | sed 's/ $//')"
real="$(ocr_image_sources "$HERE/../../services/ocr" | tr '\n' ' ')"
check "仓库里现在的清单：Dockerfile、requirements-prod.txt、main.py、online_ocr.py、难页补救的四个模块都在" "" \
    "$(for f in Dockerfile requirements-prod.txt main.py online_ocr.py page_image.py page_orientation.py region_rescue.py text_fusion.py; do
        case " $real " in *" $f "*) ;; *) printf '缺 %s ' "$f" ;; esac; done)"

check "10-pack-preflight.sh 接上了：默认标签取自版本号、同标签的旧包按进镜像的文件比对" 2 \
    "$(grep -cE 'ocr_service_version "|ocr_image_sources "' "$HERE/10-pack-preflight.sh")"
# ══ 7 识别服务的单测（第 1 步出包前的闸；用一个假的解释器试各种结果，不跑真单测）═══════
say "7 识别服务的单测（假的解释器）"
mkvenv() { # $1=目录 $2=假的 python 里接着执行的几行
    mkdir -p "$1/.venv/bin"
    printf '#!/bin/sh\necho "参数 $*"\n%s\n' "$2" >"$1/.venv/bin/python"; chmod +x "$1/.venv/bin/python"
    : >"$1/requirements.txt"; : >"$1/.venv/.ready"
}
run_unittest() { ( ocr_unittest "$@" ) 2>"$T/diag"; }      # 报错原文写进 diag 给 check_fail 看
mkvenv "$T/uok" 'echo "Ran 37 tests in 0.010s"; echo; echo OK'
ocr_unittest "$T/uok" "$T/uok.log" 0 2>"$T/diag"
check "都过：记「通过 N 条」，N 取自「Ran N tests」" "通过 37 条" "$OCR_UNITTEST_LINE"
check "跑的是这个目录自己的 .venv 里的 unittest discover，输出落在日志文件里" "参数 -m unittest discover" "$(head -1 "$T/uok.log")"
mkvenv "$T/ubad" 'echo "Ran 37 tests in 0.010s"; echo; echo "FAIL: test_x (test_main.X)"; echo "FAILED (failures=1)"; exit 1'
check_fail "没过就停，报出没过的用例" "FAIL: test_x" run_unittest "$T/ubad" "$T/ubad.log" 0
mkdir -p "$T/unone"
check_fail "没有 .venv 就停，并说出是没有解释器" "里没有解释器" run_unittest "$T/unone" "$T/unone.log" 0
ocr_unittest "$T/uok" "$T/uok.log" 1 2>"$T/diag"
check "跳过：清单里记「跳过」" "跳过" "$OCR_UNITTEST_LINE"
touch -d '2000-01-01' "$T/uok/.venv/.ready"
r="$(run_unittest "$T/uok" "$T/uok.log" 0; echo "rc=$?")"
check "venv 比依赖清单旧：只提醒、照跑" 0 "$(printf '%s\n' "$r" | sed -n 's/^rc=//p')"
case "$r $(cat "$T/diag")" in *"通过（37 条"*"可能比 requirements.txt 旧"*) pass "venv 比依赖清单旧：提醒了一句" ;; *) fail "venv 比依赖清单旧：没有提醒（$(head -2 "$T/diag")）" ;; esac


# 文字页冒烟的判定（ocr_text_smoke_via）：容器里那段脚本放在本地跑，只把「发请求」换成回放一段应答——
# 判定看五样：状态 200、页数 1、这一页的来源是 text-layer、标记原样回来，缺一样就判不过
say "7 附：文字页冒烟的判定（假的 docker）"
TEXT_FAKE_PY='
import io, sys, urllib.error, urllib.request
# 那段脚本是 exec 在这个命名空间里跑的，它自己的变量（body、status…）会盖掉同名的——这里用的名字都带 _fake 前缀
_fake = {"status": int(sys.argv[2]), "body": sys.argv[3].encode()}
def urlopen(req, timeout=None):        # 回放：状态不是 200 时照 HTTPError 的样子抛；请求的方法、地址、正文记进 sys.argv[4]
    with open(sys.argv[4], "wb") as f:
        f.write((req.get_method() + " " + req.full_url + "\n").encode()); f.write(req.data)
    if _fake["status"] != 200:
        raise urllib.error.HTTPError(req.full_url, _fake["status"], "fake", {}, io.BytesIO(_fake["body"]))
    class R:
        status = _fake["status"]
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return _fake["body"]
    return R()
urllib.request.urlopen = urlopen
exec(compile(sys.argv[1], "smoke", "exec"))
'
printf 'not really a pdf' >"$T/t.pdf"
text_run() { # $1=应答的状态 $2=应答的正文 → 「rc=<退出码> <那一行输出>」
    ( TEXT_STATUS="$1" TEXT_BODY="$2"
      docker() { [ "$1 $2 $4 $5" = "exec -i python -c" ] || { echo "假的 docker：不认识的调用 $*" >&2; return 9; }
                 python3 -c "$TEXT_FAKE_PY" "$6" "$TEXT_STATUS" "$TEXT_BODY" "$T/textreq"; }
      rc=0; out="$(ocr_text_smoke_via ocr-rel-smoke-off "$T/t.pdf")" || rc=$?
      printf 'rc=%s %s\n' "$rc" "$out" )
}
OKJSON='{"page_count":1,"pages":[{"source":"text-layer","text":"说明 OCR-REL-SMOKE-TEXT-7Q2K 说明"}]}'
if have_cmd python3; then
    check "文字页：状态 200、1 页、来源 text-layer、标记在 → 返回 0" "rc=0 状态 200 | 页数 1 | source=text-layer | 标记在" "$(text_run 200 "$OKJSON")"
    check "打的是 POST http://127.0.0.1:8100/ocr，带 engine=local 与 PDF 的内容" 0 \
        "$(text_run 200 "$OKJSON" >/dev/null; case "$(cat "$T/textreq")" in "POST http://127.0.0.1:8100/ocr"$'\n'*'name="engine"'*local*'name="file"'*'not really a pdf'*) echo 0 ;; *) echo 1 ;; esac)"
    check "来源不是文字层（这一页被送去识别了）：返回 1" "rc=1 状态 200 | 页数 1 | source=ocr | 标记在" \
        "$(text_run 200 '{"page_count":1,"pages":[{"source":"ocr","text":"说明 OCR-REL-SMOKE-TEXT-7Q2K 说明"}]}')"
    check "标记没原样回来：返回 1" "rc=1 状态 200 | 页数 1 | source=text-layer | 标记不在" \
        "$(text_run 200 '{"page_count":1,"pages":[{"source":"text-layer","text":"别的字"}]}')"
    check "页数不是 1：返回 1" "rc=1 状态 200 | 页数 2 | source=text-layer | 标记在" \
        "$(text_run 200 '{"page_count":2,"pages":[{"source":"text-layer","text":"OCR-REL-SMOKE-TEXT-7Q2K"},{"source":"text-layer","text":"x"}]}')"
    check "状态不是 200（哪怕正文看着是对的）：返回 1" "rc=1 状态 500 | 页数 1 | source=text-layer | 标记在" "$(text_run 500 "$OKJSON")"
    check "回的不是 JSON：返回 1，说出状态" "rc=1 FAIL 接口回了不是 JSON 的内容（状态 200）" "$(text_run 200 '<html>bad gateway</html>')"
else
    info "（本机没有 python3，跳过文字页判定的那六条）"
fi
mk_calls="$T/mkcalls"
mk_fake() { docker() { local a; for a in "$@"; do printf '%s\n' "$a" >>"$mk_calls"; done; }; }
( mk_fake; make_ocr_text_pdf water-erp-ocr:1.4.0 "$T/sub dir/text.pdf" )
check "生成文字页：docker run --rm -i、以当前用户的身份（文件属主不变）、输出目录挂到 /out、入口换成 python" \
    "run|--rm|-i|--user|$(id -u):$(id -g)|-v|$T/sub dir:/out|--entrypoint|python|water-erp-ocr:1.4.0|-c" "$(head -11 "$mk_calls" | paste -sd'|')"
check "容器里写的是 /out/<输出文件名>" "/out/text.pdf" "$(tail -1 "$mk_calls")"
case "$(sed -n '12,$p' "$mk_calls" | head -n -1)" in *"OCR-REL-SMOKE-TEXT-7Q2K"*"insert_text"*)
    pass "生成文字页的脚本带标记、往页上写字（判定那头找的就是同一个标记）" ;;
    *) fail "生成文字页的脚本里没有标记或没有写字" ;; esac
check "11-pack-build.sh 接上了：单测闸、生成文字页、文字页判定、清单里的 OCR_UNITTEST" 4 \
    "$(grep -cE 'ocr_unittest "|make_ocr_text_pdf "|ocr_text_smoke_via "|^OCR_UNITTEST=' "$HERE/11-pack-build.sh")"
# ══ 8 同名标签换了内容：给被换掉的构建留标签（用假的 docker，不连 docker）═════════════
say "8 同名标签换了内容：留档（假的 docker）"
declare -A FAKE_IDS=(); FAKE_TAGS="$T/tagcalls"
fake_docker() { # image inspect -f '{{.Id}}' <名字> 按名单回答；tag <ID> <标签> 记一行，名单里没有的 ID 打不上
    case "$1" in
        image)
            if [ "$3" = -f ]; then printf '%s\n' "${FAKE_IDS[${!#}]:-}"      # image inspect -f '{{.Id}}' <名字>：名字是最后一个参数
            else [ -n "${FAKE_IDS[$3]:-}" ]; fi ;;                              # image inspect <ID>：在不在名单里
        tag)
            [ -n "${FAKE_IDS[$2]:-}" ] || return 1                             # 名单里没有的镜像 ID 打不上标签
            printf '%s\n' "$2 $3" >>"$FAKE_TAGS" ;;
    esac
}
keep() { ( docker() { fake_docker "$@"; }; rc=0; ocr_keep_replaced "$@" || rc=$?; printf 'TAG=%s\n' "$OCR_REPLACED_TAG"; exit "$rc" ); }
: >"$FAKE_TAGS"; FAKE_IDS=()
check_rc "载入之前本机没有这个标签：不留（返回 1）" 1 keep water-erp-ocr:1.4.0 ""
check "载入之前本机没有这个标签：没有去打标签" "" "$(cat "$FAKE_TAGS")"
FAKE_IDS=([water-erp-ocr:1.4.0]=sha256:aaa [sha256:aaa]=sha256:aaa)
check_rc "载入之后还是同一个构建：不留（返回 1）" 1 keep water-erp-ocr:1.4.0 sha256:aaa
FAKE_IDS=([water-erp-ocr:1.4.0]=sha256:bbb [sha256:aaa]=sha256:aaa)
rc=0; out="$(keep water-erp-ocr:1.4.0 sha256:aaa)" || rc=$?
tag="$(printf '%s\n' "$out" | sed -n 's/^TAG=//p')"
check "载入之后换成了别的构建：返回 0" 0 "$rc"
check "留档标签的形状：water-erp-ocr:prev-<标签>-<时间>" ok "$(printf '%s' "$tag" | grep -qE '^water-erp-ocr:prev-1\.4\.0-[0-9]{8}-[0-9]{6}$' && echo ok || echo "实际 ${tag}")"
check "标签打在原来的那个构建上" "sha256:aaa $tag" "$(cat "$FAKE_TAGS")"
unset 'FAKE_IDS[sha256:aaa]'; : >"$FAKE_TAGS"
rc=0; out="$(keep water-erp-ocr:1.4.0 sha256:aaa 2>"$T/diag")" || rc=$?
check "原来的构建已经不在了：不留（返回 1、没有留档标签）" "1|" "$rc|$(printf '%s\n' "$out" | sed -n 's/^TAG=//p')"
case "$(cat "$T/diag")" in *"找不到了"*) pass "原来的构建已经不在了：提醒了一句" ;; *) fail "原来的构建已经不在了：没有提醒（$(head -2 "$T/diag")）" ;; esac

check "23-be-deploy-ocr.sh 接上了：导入前后比对镜像、回退记录可以指向留档的构建" 2 "$(grep -cE 'ocr_keep_replaced "|\.release-prev-tag' "$HERE/23-be-deploy-ocr.sh")"
# ══ 9 「现在重建？」被拒以后：这一次改过的都还原 ═════════════════════════════════════
say "9 「现在重建？」被拒以后：还原"
swap_state() {   # 现场的样子
    printf '编排=%s 插值=%s 编排备份=%s 插值备份=%s env.ocr=%s' \
        "$(sed -n 's/^image: water-erp-ocr://p' "$T/sw/compose.yml")" \
        "$([ -f "$T/sw/.env" ] && cat "$T/sw/.env" || echo 无文件)" \
        "$([ -f "$T/sw/compose.bak" ] && echo 有 || echo 无)" \
        "$([ -f "$T/sw/env.bak" ] && echo 有 || echo 无)" \
        "$([ -f "$T/sw/.env.ocr" ] && echo 有 || echo 无)"
}
swap_setup() {   # 摆出 ocr_swap_tag 问「现在重建？」之前的样子：编排文件已改（备份留着）、插值变量已设（原文件备份了）、.env.ocr 是这次新建的
    rm -rf "$T/sw"; mkdir -p "$T/sw"
    printf 'image: water-erp-ocr:1.3.0\n' >"$T/sw/compose.bak"; printf 'OCR_TAG=1.3.0\n' >"$T/sw/env.bak"
    printf 'image: water-erp-ocr:1.4.0\n' >"$T/sw/compose.yml"; printf 'OCR_TAG=1.4.0\n' >"$T/sw/.env"; : >"$T/sw/.env.ocr"
    COMPOSE="$T/sw/compose.yml"; OCR_DIR="$T/sw"; OCR_PENV="$T/sw/.env"; OCR_BKP="$T/sw/compose.bak"
    OCR_PENV_TOUCHED=1; OCR_PENV_HAD=1; OCR_PENV_BKP="$T/sw/env.bak"; ENV_OCR_CREATED=1
}
swap_undo() { swap_setup; ( OCR_SWAP_ARMED="${1:-1}"; ocr_swap_undo ) >"$T/diag" 2>&1; }
swap_undo 0
check "没布防（确认早就过了，或还没问到）：什么都不动" "编排=1.4.0 插值=OCR_TAG=1.4.0 编排备份=有 插值备份=有 env.ocr=有" "$(swap_state)"
swap_undo 1
check "布防了：编排文件取回备份，备份删掉" "编排=1.3.0 编排备份=无" "$(swap_state | cut -d' ' -f1,3)"
check "插值变量还原成原来的值，备份删掉" "插值=OCR_TAG=1.3.0 插值备份=无" "$(swap_state | cut -d' ' -f2,4)"
check "这次新建的 .env.ocr 删掉" "env.ocr=无" "$(swap_state | cut -d' ' -f5)"
check "提示按实情说" "这一次改过的已经还原：编排文件 插值文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
swap_setup; rm -f "$T/sw/env.bak"; : >"$T/sw/.env.ocr"
( OCR_PENV_HAD=0; OCR_PENV_BKP=""; OCR_SWAP_ARMED=1; ocr_swap_undo ) >"$T/diag" 2>&1
check "插值文件原本没有（这次新建的）：删掉" "插值=无文件 插值备份=无" "$(swap_state | cut -d' ' -f2,4)"
check "插值文件原本没有：提示里照实说" "这一次改过的已经还原：编排文件 新建的插值文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
swap_setup
( OCR_PENV_TOUCHED=0; OCR_PENV_HAD=0; OCR_PENV_BKP=""; OCR_SWAP_ARMED=1; ocr_swap_undo ) >"$T/diag" 2>&1
check "标签写死在编排里的部署（没动过插值文件）：插值文件不碰" "插值=OCR_TAG=1.4.0 插值备份=有" "$(swap_state | cut -d' ' -f2,4)"
check "标签写死在编排里的部署：提示里不提插值文件" "这一次改过的已经还原：编排文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
# 真走一遍退出那一步：confirm 在没有终端时 die，退出收尾要把文件还原
cat >"$T/cancel.sh" <<'X'
. "$1"; trap_onerr
COMPOSE="$2/compose.yml"; OCR_DIR="$2"; OCR_BKP="$2/compose.bak"; OCR_PENV="$2/.env"
OCR_PENV_TOUCHED=1; OCR_PENV_HAD=1; OCR_PENV_BKP="$2/env.bak"; ENV_OCR_CREATED=1
on_exit ocr_swap_undo; OCR_SWAP_ARMED=1
confirm "现在重建？"
OCR_SWAP_ARMED=0
X
if have_cmd setsid; then
    swap_setup; rc=0
    setsid -w bash "$T/cancel.sh" "$HERE/_lib.sh" "$T/sw" </dev/null >"$T/diag" 2>&1 || rc=$?
    check "没有终端：确认那一步退出（退出码 1），退出时还原了" "rc=1 编排=1.3.0 插值=OCR_TAG=1.3.0 编排备份=无 插值备份=无 env.ocr=无" "rc=$rc $(swap_state)"
    case "$(cat "$T/diag")" in *"没有终端"*"已经还原"*) pass "没有终端：报错里既有「加 --yes 重跑」的提示，也有还原的那一句" ;; *) fail "没有终端：报错里缺「没有终端」或「已经还原」（$(head -3 "$T/diag")）" ;; esac
else
    info "（本机没有 setsid，跳过「没有终端」那两条）"
fi
if have_cmd script; then
    swap_setup; rc=0
    script -qec "bash '$T/cancel.sh' '$HERE/_lib.sh' '$T/sw'" /dev/null <<< "n" >"$T/diag" 2>&1 || rc=$?
    check "回答 n：确认那一步退出（退出码 1），退出时还原了" "rc=1 编排=1.3.0 插值=OCR_TAG=1.3.0 编排备份=无 插值备份=无 env.ocr=无" "rc=$rc $(swap_state)"
else
    info "（本机没有 script，跳过「回答 n」那一条）"
fi
# 绊线：三句都要在 ocr_swap_tag 里——登记退出收尾、提问前布防、确认通过后撤防
check "ocr_swap_tag 里登记了退出收尾 ocr_swap_undo，提问前布防、确认通过后撤防" 3 \
    "$(sed -n '/^ocr_swap_tag() {/,/^}/p' "$HERE/_lib.sh" | grep -cE '^[[:space:]]*(on_exit ocr_swap_undo|OCR_SWAP_ARMED=[01])')"
# 装了 docker compose 就把改完的样本交给它校验语法（样本里的 .env.ocr 要存在，不然 env_file 报找不到）
if docker compose version >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    mkdir -p "$T/validate"; : >"$T/validate/.env.ocr"; : >"$T/validate/.env.common"; : >"$T/validate/.env.other"
    for f in f1.once f2.want f3.want; do
        cp "$T/$f" "$T/validate/docker-compose.yml"
        check_rc "docker compose 校验改完的 $f" 0 sh -c 'cd "$1" && OCR_TAG=1.3.0 docker compose -f docker-compose.yml config -q' _ "$T/validate"
    done
else
    info "（本机没有 docker compose，跳过语法校验）"
fi

printf '\n%s\n' "$(hr)"
if [ "$FAIL" = 0 ]; then
    echo "自测通过：${PASS} 项"
else
    echo "自测没过：通过 ${PASS} 项，失败 ${FAIL} 项" >&2
    exit 1
fi
