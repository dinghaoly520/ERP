#!/usr/bin/env bash
# 发布脚本的自测——只用样本文件，不连 docker 进程；只有「9 附」末尾一处落在真的 docker 上：把改完的编排样本交给
# docker compose 校验语法，三句都是只读的查询（docker compose version、docker info、docker compose config -q）。
# PATH 上排第一的 docker 是假的时那三项跳过。
# 「6 附」「9 附」两段把 10、23 两个脚本真跑一遍：假的 docker、临时 git 仓库，真跑之前先核对 PATH 上排第一的 docker、
# docker-compose 都是假的（2026-12-09 出过一次假 docker 漏了分支、落到真的 docker-compose 上、真起了一个容器的事故）。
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
LIB_FUNCS="say ok tilde _drop_portal_holds tar_image_id info warn die hr on_err trap_onerr on_exit _run_exit_hooks take_lock release_lock packing_now confirm have_cmd need_cmd mval sha256_of untracked_in_context dockerignored _tar_manifest tar_repo_tags tar_layers _decompress tar_layer_file tar_config_json tar_label tar_created tar_is_intact tar_tags_text api_tar_tag_ok api_fp_of_tar portal_fp_of_tar fp_commit http_via json_online_enabled t_start elapsed wait_container show_logs detect_compose patch_ocr_compose set_compose_var read_ocr_labels container_env_names env_value_len set_env_switch ocr_swap_tag ocr_compose ensure_env_ocr portal_deploy_tar untagged_images to_epoch list_portal_services make_ocr_smoke_pdf ocr_smoke_via ocr_egress_probe ocr_service_version ocr_image_sources ocr_unittest make_ocr_text_pdf ocr_text_smoke_via ocr_keep_replaced ocr_running_name ocr_fail_hint ocr_swap_undo free_bytes human_bytes file_bytes"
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
check "接口的附件本地目录（.dockerignore 里的 apps/api/uploads，2026-12-17）" 排除 "$(ign apps/api/uploads/project-management/x.pdf)"
check "附件本地目录下的深层路径" 排除 "$(ign apps/api/uploads/tender-doc-versions/a/b/c.docx)"
check "附件本地目录里的路径带空格也算排除（docker 不看空格）" 排除 "$(ign "apps/api/uploads/需求 文件.pdf")"
check "名字带前缀的别的目录不算" 进镜像 "$(ign apps/api/uploads-old/x.pdf)"
check "别的模块下的 api/uploads 不算（只从仓库根算起）" 进镜像 "$(ign apps/web/api/uploads/x.ts)"
check "接口上传模块的源码目录不算" 进镜像 "$(ign apps/api/src/upload/x.ts)"
# backend/.dockerignore 是给 backend/setup_backend.sh 第 1 步拷到仓库根用的（整份覆盖）：两份要逐字相同。
# 不相同的话，一跑那个脚本，仓库根这份的规则就被换回旧的（2026-12-17 核到：11-10 加的 *.tar 那一块只改了仓库根）
if [ -f "$HERE/../../backend/.dockerignore" ]; then
    if cmp -s "$HERE/../../.dockerignore" "$HERE/../../backend/.dockerignore"; then
        pass "backend/.dockerignore 与仓库根那份逐字相同"
    else
        fail "backend/.dockerignore 与仓库根那份不一样——setup_backend.sh 会拿它盖掉仓库根的"
    fi
else
    fail "backend/.dockerignore 不存在——setup_backend.sh 第 1 步要拷它（拷不到，那一步直接报错中止）"
fi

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
COPY --chown=1000:1000 flagged.txt /app/
COPY test_main.py ./
DF
check "进镜像的文件：COPY 的源（续行拼起来）＋ requirements-prod.txt ＋ Dockerfile；目标、注释掉的不算，--chown 之类参数不算，重复的只列一次" \
    "requirements-prod.txt main.py ocr_engine.py online_ocr.py config_gpu.yaml flagged.txt test_main.py Dockerfile" \
    "$(ocr_image_sources "$T/svc" | tr '\n' ' ' | sed 's/ $//')"
real="$(ocr_image_sources "$HERE/../../services/ocr" | tr '\n' ' ')"
check "仓库里现在的清单：Dockerfile、requirements-prod.txt、main.py、online_ocr.py、难页补救的四个模块都在" "" \
    "$(for f in Dockerfile requirements-prod.txt main.py online_ocr.py page_image.py page_orientation.py region_rescue.py text_fusion.py; do
        case " $real " in *" $f "*) ;; *) printf '缺 %s ' "$f" ;; esac; done)"

check "10-pack-preflight.sh 接上了：默认标签取自版本号、同标签的旧包按进镜像的文件比对" 2 \
    "$(grep -cE 'ocr_service_version "|ocr_image_sources "' "$HERE/10-pack-preflight.sh")"
# 仓库里现在的 Dockerfile：bash 的 ocr_image_sources 与 test_dockerfile.copied_files() 两个实现必须对得上——
# Dockerfile 改了写法（JSON 数组、参数、续行）时哪一边认错了，这一条就红（评审 Minor 8）
if have_cmd python3; then
    py="$( (cd "$HERE/../../services/ocr" && python3 -c 'import test_dockerfile; print("\n".join(sorted(test_dockerfile.copied_files())))') 2>/dev/null || true)"
    sh="$(ocr_image_sources "$HERE/../../services/ocr" | grep -vEx 'Dockerfile' | sort | paste -sd' ')"
    check "仓库里现在的 Dockerfile：ocr_image_sources 与 test_dockerfile.copied_files() 列出同一份清单" \
        "$(printf '%s\n' "$py" | paste -sd' ')" "$sh"
else
    info "（本机没有 python3，跳过 ocr_image_sources 与 copied_files() 的对照那一条）"
fi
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
mkvenv "$T/uzero" 'echo "Ran 0 tests in 0.000s"; echo; echo OK'
check_fail "一条用例都没跑（Ran 0 tests）：不算通过" "一条都没跑" run_unittest "$T/uzero" "$T/uzero.log" 0
mkvenv "$T/unoran" 'echo OK'
check_fail "数不出跑了几条（输出里没有「Ran N tests」这一行）：不算通过" "数不出" run_unittest "$T/unoran" "$T/unoran.log" 0
touch -d '2000-01-01' "$T/uok/.venv/.ready"
r="$(run_unittest "$T/uok" "$T/uok.log" 0; echo "rc=$?")"
check "venv 比依赖清单旧：只提醒、照跑" 0 "$(printf '%s\n' "$r" | sed -n 's/^rc=//p')"
case "$r $(cat "$T/diag")" in *"通过（37 条"*"可能比 requirements.txt 旧"*) pass "venv 比依赖清单旧：提醒了一句" ;; *) fail "venv 比依赖清单旧：没有提醒（$(head -2 "$T/diag")）" ;; esac

# 单测挂住：有超时（OCR_UNITTEST_TIMEOUT 可调），到点停下并指路完整输出——不能让第 1 步一直等一个没人看的日志
mkvenv "$T/uhang" 'sleep 5'
rcu=0; OCR_UNITTEST_TIMEOUT=2 run_unittest "$T/uhang" "$T/uhang.log" 0 || rcu=$?
check "单测挂住（2 秒没跑完）：停下（退出码 1）" 1 "$rcu"
case "$(cat "$T/diag")" in *"2 秒没跑完"*"完整输出"*) pass "单测挂住：报错里说了几秒没跑完、看完整输出" ;;
    *) fail "单测挂住：报错里没有超时那句（$(head -2 "$T/diag")）" ;; esac
# 失败了、输出里却没有 FAIL/ERROR 行（解释器起不来、进程崩溃）：别给一份空列表，说「没跑起来」并给重建 .venv 的办法
mkvenv "$T/ucrash" 'echo "Traceback (most recent call last):"; exit 1'
check_fail "单测没跑起来（输出里没有失败用例行）：停下，报错说「没跑起来」" "没跑起来" run_unittest "$T/ucrash" "$T/ucrash.log" 0
case "$(cat "$T/diag")" in *"venv --clear"*) pass "单测没跑起来：报错里带着重建 .venv 的那条命令" ;;
    *) fail "单测没跑起来：报错里没有重建 .venv 的命令（$(head -3 "$T/diag")）" ;; esac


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
check "11-pack-build.sh 交给单测闸的是识别服务自己的目录（用那里的 .venv、在那里发现用例）" 1 \
    "$(grep -c 'ocr_unittest "\$WE/services/ocr" ' "$HERE/11-pack-build.sh")"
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
check "提示按实情说" "提问之前改过的文件已经还原：编排文件 插值文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
swap_setup; rm -f "$T/sw/env.bak"; : >"$T/sw/.env.ocr"
( OCR_PENV_HAD=0; OCR_PENV_BKP=""; OCR_SWAP_ARMED=1; ocr_swap_undo ) >"$T/diag" 2>&1
check "插值文件原本没有（这次新建的）：删掉" "插值=无文件 插值备份=无" "$(swap_state | cut -d' ' -f2,4)"
check "插值文件原本没有：提示里照实说" "提问之前改过的文件已经还原：编排文件 新建的插值文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
swap_setup
( OCR_PENV_TOUCHED=0; OCR_PENV_HAD=0; OCR_PENV_BKP=""; OCR_SWAP_ARMED=1; ocr_swap_undo ) >"$T/diag" 2>&1
check "标签写死在编排里的部署（没动过插值文件）：插值文件不碰" "插值=OCR_TAG=1.4.0 插值备份=有" "$(swap_state | cut -d' ' -f2,4)"
check "标签写死在编排里的部署：提示里不提插值文件" "提问之前改过的文件已经还原：编排文件 新建的 .env.ocr。容器没动" "$(sed 's/^ *//' "$T/diag")"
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
    # 评审 Minor 3 的另一半：回答 n 的那一句只说「已取消」，不说「什么都没改」——后面紧跟「已经还原」，两句会打架
    case "$(cat "$T/diag")" in
        *"已取消"*) case "$(cat "$T/diag")" in *"什么都没改"*) fail "回答 n：还说「什么都没改」，和后面「已经还原」打架" ;;
            *) pass "回答 n：只说「已取消」，没有「什么都没改」" ;; esac ;;
        *) fail "回答 n：报错里没有「已取消」（$(head -2 "$T/diag")）" ;; esac
else
    info "（本机没有 script，跳过「回答 n」那两条）"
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
    info "（docker compose 用不了〔没装，或 PATH 上排第一的 docker 是假的〕，跳过语法校验）"
fi

# ══ 自测用的假 docker 与几个摆现场的函数（给下面「6 附」「9 附」真跑脚本用）═══════════════
# 假的 docker 用文件摆现场：
#   tags.txt   每行「镜像名 构建ID 来源提交」   ids.txt   每行「构建ID 来源提交」（没了标签的构建也在这里）
#   ctr.txt    一行「容器名 构建ID 镜像名」      mode      up / exec 的行为（ok、upfail、noonline、noenv）
mkdir -p "$T/bin"
cat >"$T/bin/docker" <<'DK'
#!/usr/bin/env bash
d="${FAKE_DK:?}"; printf '%s\n' "$@" >>"$d/calls.txt"
mode() { cat "$d/mode" 2>/dev/null || echo ok; }
id_of()     { awk -v n="$1" '$1==n{print $2; exit}' "$d/tags.txt" 2>/dev/null; }
label_of()  { awk -v n="$1" '$1==n{print $3; exit}' "$d/tags.txt" 2>/dev/null; }
rev_of_id() { awk -v n="$1" '$1==n{print $2; exit}' "$d/ids.txt" 2>/dev/null; }
ctr_field() { awk -v n="$1" -v f="$2" '$1==n{print $f; exit}' "$d/ctr.txt" 2>/dev/null; }
all=" | $(printf '%s | ' "$@")"
case "$1" in
    info) [ $# -eq 1 ] || echo "$d"; exit 0 ;;      # docker info：连通；带 -f {{.DockerRootDir}}：给一个本机目录
    images)
        repo=""; fmt="{{.Repository}}:{{.Tag}}"
        while [ $# -gt 1 ]; do case "$2" in --format) fmt="$3"; shift 2 ;; -*) shift ;; *) repo="$2"; shift ;; esac; done
        while read -r n i r; do
            [ -z "$repo" ] || [ "${n%%:*}" = "$repo" ] || continue
            s12="${i#sha256:}"; s12="${s12:0:12}"
            out="${fmt//\{\{.Repository\}\}/${n%%:*}}"; out="${out//\{\{.Tag\}\}/${n#*:}}"; out="${out//\{\{.ID\}\}/$s12}"
            out="${out//\{\{.Size\}\}/1.2GB}"; out="${out//\{\{.CreatedSince\}\}/2 hours ago}"
            printf '%s\n' "$out"
        done <"$d/tags.txt"
        exit 0 ;;
    image)
        [ "$2" = inspect ] || { echo "假的 docker：不认识的调用 $*" >&2; exit 9; }
        if [ "$3" = -f ]; then fmt="$4"; ref="$5"; else fmt=""; ref="$3"; fi
        case "$ref" in sha256:*) id="$ref"; rev="$(rev_of_id "$ref")" ;; *) id="$(id_of "$ref")"; rev="$(label_of "$ref")" ;; esac
        [ -n "$id" ] || { echo "Error: No such image: $ref" >&2; exit 1; }
        if [ -z "$fmt" ]; then exit 0; fi
        case "$fmt" in
            '{{.Id}}') echo "$id" ;;
            *'org.opencontainers.image.revision'*) echo "${rev:-}" ;;
            '{{json .RootFS.Layers}}')
                lay="$(awk -v n="$id" '$1==n{print $3; exit}' "$d/ids.txt" 2>/dev/null)"
                [ -n "$lay" ] || { echo "假的 docker：这个构建（$id）没记文件层" >&2; exit 1; }
                echo "[$lay]" ;;
            *) echo "假的 docker：不认识的格式 $fmt" >&2; exit 9 ;;
        esac
        exit 0 ;;
    load)
        tar=""; while [ $# -gt 1 ]; do [ "$2" = -i ] && tar="$3"; shift; done
        m="$(tar -xOf "$tar" manifest.json | tr -d '\n')"; cfg="$(printf '%s' "$m" | grep -o '"Config":"[^"]*"' | cut -d'"' -f4)"
        name="$(printf '%s' "$m" | grep -o '"RepoTags":\["[^"]*"\]' | sed 's/.*\["//; s/"\]//')"
        rev="$(tar -xOf "$tar" "$cfg" | grep -o '"org.opencontainers.image.revision":"[^"]*"' | cut -d'"' -f4)"
        lay="$(tar -xOf "$tar" "$cfg" | grep -o '"x-fake-layers":"[^"]*"' | cut -d'"' -f4)"
        id="sha256:$(sha256sum "$tar" | cut -d' ' -f1)"
        grep -q "^$id " "$d/ids.txt" 2>/dev/null || printf '%s %s %s\n' "$id" "$rev" "$lay" >>"$d/ids.txt"
        { [ -f "$d/tags.txt" ] && grep -v "^$name " "$d/tags.txt"; printf '%s %s %s\n' "$name" "$id" "$rev"; } >"$d/tags.tmp"
        mv -f "$d/tags.tmp" "$d/tags.txt"
        echo "Loaded image: $name"; exit 0 ;;
    tag)
        rev="$(rev_of_id "$2")"
        [ -n "$rev" ] || { echo "Error: No such image: $2" >&2; exit 1; }
        printf '%s %s %s\n' "$3" "$2" "$rev" >>"$d/tags.txt"; exit 0 ;;
    inspect)
        name="${@: -1}"
        [ -n "$(ctr_field "$name" 1)" ] || { echo "Error: No such object: $name" >&2; exit 1; }
        [ "$2" = -f ] || exit 0
        case "$3" in
            '{{.Image}}') ctr_field "$name" 2 ;;
            '{{.Config.Image}}') ctr_field "$name" 3 ;;
            '{{.State.Status}}') echo running ;;
            '{{.State.Status}} '*) echo "running healthy" ;;
            '{{range $k, $v := .Config.Labels}}'*)
                printf 'com.docker.compose.project=ocr\ncom.docker.compose.project.working_dir=%s\ncom.docker.compose.project.config_files=%s/docker-compose.ocr-bundled.yml\ncom.docker.compose.service=ocr\n' "$FAKE_OCR_DIR" "$FAKE_OCR_DIR" ;;
            '{{range .Config.Env}}{{println .}}{{end}}')
                [ "$(mode)" = noenv ] || printf 'PATH=/usr/bin\nOCR_ONLINE_ENABLED=0\nDEEPSEEK_API_KEY=\n' ;;
            *) echo "假的 docker：不认识的格式 $3" >&2; exit 9 ;;
        esac
        exit 0 ;;
    compose)
        case "$all" in
            *" | version | --short "*) echo 2.40.3; exit 0 ;;
            *" | version "*) echo "Docker Compose version v2.40.3"; exit 0 ;;
            *" | config | -q "*) [ "$(mode)" = cfgfail ] && { echo "fake compose: config 不合法（模拟）" >&2; exit 1; }; exit 0 ;;
            *" | up "*)
                [ "$(mode)" = upfail ] && { echo "fake compose: up failed" >&2; exit 1; }
                id="$(id_of "$FAKE_UP_IMAGE")"
                [ -n "$id" ] || { echo "fake compose: 拉不到镜像 $FAKE_UP_IMAGE" >&2; exit 1; }
                printf 'water-erp-be-ocr %s %s\n' "$id" "$FAKE_UP_IMAGE" >"$d/ctr.txt"; exit 0 ;;
        esac
        echo "假的 docker：不认识的 compose 调用 $*" >&2; exit 9 ;;
    exec)
        case "$all" in *httpx*) echo 401 ;;
            *) [ "$(mode)" = noonline ] && echo '{"status":"ok","engine":"rapid"}' \
               || echo '{"status":"ok","online":{"enabled":false,"level":"full","concurrency":12}}' ;;
        esac
        exit 0 ;;
    *) echo "假的 docker：不认识的调用 $*" >&2; exit 9 ;;
esac
DK
# detect_compose 找不到「docker compose」时会退回去找 docker-compose——也放一个假的挡在本机那个真的前面
# （2026-12-09 实录：假 docker 的 version 分支漏了 exit 0，这里又没有假的 docker-compose，一场自测真的 up 起了一个容器、占了 8100）
printf '#!/usr/bin/env bash\nexec docker compose "$@"   # v1 的调用形状换成 v2 的，交给上面那个假 docker\n' >"$T/bin/docker-compose"
chmod +x "$T/bin/docker" "$T/bin/docker-compose"
fake_first() {   # 真跑脚本之前核对：PATH 上排第一的 docker、docker-compose 都是假的；不是就不跑（退出码 99）
    [ "$(command -v docker)" = "$T/bin/docker" ] && [ "$(command -v docker-compose)" = "$T/bin/docker-compose" ] && return 0
    echo "自测：PATH 上排第一的 docker / docker-compose 不是假的（$(command -v docker) / $(command -v docker-compose 2>/dev/null || echo 没有)）——这一条不真跑" >&2
    return 99
}
# 假 git：一切都转发给真 git，只有 FAKE_GIT_FAIL_DIFF=1 时把 diff 弄失败（6 附里试「7 附」的比对没做成那一场）。
# 不设这个变量时与真 git 行为相同——真跑 10 的那些条目照常走真的 git
REAL_GIT="$(command -v git || true)"
if [ -n "$REAL_GIT" ]; then
    cat >"$T/bin/git" <<FG
#!/usr/bin/env bash
case " \$* " in
    *" diff "*) [ "\${FAKE_GIT_FAIL_DIFF:-0}" = 1 ] && { echo "fake git: diff 失败（模拟）" >&2; exit 1; } ;;
esac
exec $REAL_GIT "\$@"
FG
    chmod +x "$T/bin/git"
fi
mk_img_tar() {   # $1=输出 $2=镜像名 $3=来源提交 [$4=文件层（逗号隔的层名，进 config 的 x-fake-layers，假 docker 读它）]：只有清单与配置的 docker save 结构的包（上面的假 docker 读它）
    local d="${1%.tar}.d" cfg
    mkdir -p "$d/blobs/sha256"
    printf '{"config":{"Labels":{"org.opencontainers.image.revision":"%s"}},"rootfs":{"type":"layers","x-fake-layers":"%s"}}' "$3" "${4:-}" >"$d/cfg.json"
    cfg="$(sha256sum "$d/cfg.json" | cut -d' ' -f1)"; mv "$d/cfg.json" "$d/blobs/sha256/$cfg"
    printf '[{"Config":"blobs/sha256/%s","RepoTags":["%s"],"Layers":[]}]\n' "$cfg" "$2" >"$d/manifest.json"
    printf '{"imageLayoutVersion":"1.0.0"}\n' >"$d/oci-layout"; printf '{"schemaVersion":2}\n' >"$d/index.json"
    ( cd "$d" && tar -cf "$1" manifest.json oci-layout index.json blobs ) && rm -rf "$d"
}
REV_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; REV_C=cccccccccccccccccccccccccccccccccccccccc
e23_setup() {   # $1=编排里 image 那一行 $2=包的来源提交（清单里写的打包提交是 REV_B：要来源标签核对过得上的给 REV_B，过不上的给 REV_C）[$3=包里构建的文件层]
    local o="$T/e23/ocr"
    rm -rf "$T/e23"; mkdir -p "$T/e23/stg" "$o" "$T/e23/dk"; : >"$T/e23/dk/tags.txt"; : >"$T/e23/dk/ids.txt"
    printf 'services:\n  ocr:\n    %s\n' "$1" >"$o/docker-compose.ocr-bundled.yml"
    printf 'RELEASE_COMMIT=bbbbbbbbb\nRELEASE_COMMIT_FULL=%s\nOCR_TAG=1.4.0\n' "$REV_B" >"$T/e23/stg/manifest.txt"
    mk_img_tar "$T/e23/stg/water-erp-ocr-1.4.0.tar" water-erp-ocr:1.4.0 "$2" "${3:-}"
    ( cd "$T/e23/stg" && sha256sum water-erp-ocr-1.4.0.tar >SHA256SUMS.backend )
    UPIMG=water-erp-ocr:1.4.0
}
e23_newtar() {   # $1=新标签 $2=来源提交：接着已有现场，在中转目录里另放一个包、清单改成它
    mk_img_tar "$T/e23/stg/water-erp-ocr-$1.tar" "water-erp-ocr:$1" "$2"
    printf 'RELEASE_COMMIT=bbbbbbbbb\nRELEASE_COMMIT_FULL=%s\nOCR_TAG=%s\n' "$REV_B" "$1" >"$T/e23/stg/manifest.txt"
    ( cd "$T/e23/stg" && sha256sum "water-erp-ocr-$1.tar" >SHA256SUMS.backend )
    UPIMG="water-erp-ocr:$1"
}
dk_tag() { printf '%s %s %s\n' "$1" "sha256:$2" r >>"$T/e23/dk/tags.txt"; printf 'sha256:%s r %s\n' "$2" "${3:-}" >>"$T/e23/dk/ids.txt"; }   # $1=镜像名 $2=构建（12 位）[$3=文件层]
dk_ctr() { printf 'water-erp-be-ocr sha256:%s %s\n' "$1" "$2" >"$T/e23/dk/ctr.txt"; }                                       # 容器在跑 $2（名字），构建是 $1
e23_run() {     # 真跑 23，没有终端（setsid）；参数原样传给它。退出码在 rc23，输出在 $T/e23.out
    rc23=0
    ( export PATH="$T/bin:$PATH" FAKE_DK="$T/e23/dk" FAKE_OCR_DIR="$T/e23/ocr" FAKE_UP_IMAGE="$UPIMG"; cd "$T"; fake_first
      setsid -w bash "$HERE/23-be-deploy-ocr.sh" --staging "$T/e23/stg" --ocr-dir "$T/e23/ocr" "$@" </dev/null >"$T/e23.out" 2>&1 ) || rc23=$?
    sed -i -E 's/prev-1\.4\.0-[0-9]{8}-[0-9]{6}/prev-1.4.0-T/g; s/bak(-release)?-[0-9]{8}-[0-9]{6}/bak-T/g' "$T/e23.out"
}
e23_state() {   # 现场的样子（留档标签名里的时间换成 T；一项里没有空格）
    local o="$T/e23/ocr" kept rec
    kept="$(awk '$1 ~ /^water-erp-ocr:prev-/ {print $1"="$2}' "$T/e23/dk/tags.txt" | sed -E 's/-[0-9]{8}-[0-9]{6}=/-T=/' | paste -sd+)"
    rec="$(cat "$o/.release-prev-tag" 2>/dev/null || echo 无)"            # 回退记录里的留档标签名：时间也换成 T
    rec="$(printf '%s' "$rec" | sed -E 's/-[0-9]{8}-[0-9]{6}$/-T/')"
    printf 'rc=%s 编排=%s 插值=%s env.ocr=%s 记录=%s 留档=%s 备份=%s' "$rc23" \
        "$(sed -n 's/^ *image: /image=/p' "$o/docker-compose.ocr-bundled.yml")" \
        "$([ -f "$o/.env" ] && tr '\n' ';' <"$o/.env" || echo 无文件)" \
        "$([ -f "$o/.env.ocr" ] && echo 有 || echo 无)" \
        "$rec" \
        "${kept:-无}" \
        "$(cd "$o" && { ls -A | grep -c '\.bak-[0-9]' || true; })/$(cd "$o" && { ls -A | grep -c 'bak-release-' || true; })"
}
dk_prev_n() { awk '$1 ~ /^water-erp-ocr:prev-/' "$T/e23/dk/tags.txt" | wc -l; }   # 留档标签有几个
# ══ 6 附：真跑一遍 10-pack-preflight.sh（假的 docker、临时 git 仓库）══════════════════
# 第 6 节末尾那一条只数 10 里有没有那两个函数名；这里把真的 10 跑到「7 附」，看它判得对不对、该停的停不停
say "6 附：真跑一遍 10-pack-preflight.sh（假的 docker、临时 git 仓库）"
e10_main() {   # $1=版本号（no=那一行没有 version）
    local f="$T/e10/repo/water-erp/services/ocr/main.py"
    if [ "$1" = no ]; then printf 'from fastapi import FastAPI\n\napp = FastAPI(title="OCR Service")\n' >"$f"
    else printf 'from fastapi import FastAPI\n\napp = FastAPI(title="OCR Service", version="%s")\n' "$1" >"$f"; fi
}
e10_repo() {   # 临时仓库：main 分支、一个提交；出包目录与备份目录是空的
    rm -rf "$T/e10"; mkdir -p "$T/e10/dk" "$T/e10/deploy" "$T/e10/backup" "$T/e10/repo/water-erp/backend" "$T/e10/repo/water-erp/services/ocr"
    local w="$T/e10/repo/water-erp"
    : >"$w/backend/docker-compose.backend.yml"; : >"$w/docker-compose.frontend.yml"; : >"$w/.env.frontend"
    : >"$T/e10/deploy/backend.sh"; : >"$T/e10/deploy/front.sh"
    e10_main "$1"; printf 'FROM x\nCOPY main.py .\n' >"$w/services/ocr/Dockerfile"; : >"$w/services/ocr/requirements-prod.txt"
    git -C "$T/e10/repo" init -q 2>/dev/null; git -C "$T/e10/repo" checkout -q -b main; e10_commit
}
e10_commit() { git -C "$T/e10/repo" add -A; git -C "$T/e10/repo" -c user.name=selftest -c user.email=selftest@example.invalid commit -q -m 自测; }
e10_run() {    # 真跑 10（--skip-ci）；参数原样传。退出码在 rc10，输出在 $T/e10.out
    rc10=0
    ( export PATH="$T/bin:$PATH" FAKE_DK="$T/e10/dk" REPO="$T/e10/repo" DEPLOY_DIR="$T/e10/deploy" BACKUP_ROOT="$T/e10/backup"; cd "$T"; fake_first
      bash "$HERE/10-pack-preflight.sh" --skip-ci "$@" </dev/null >"$T/e10.out" 2>&1 ) || rc10=$?
}
e10_rels() { ls -d "$T"/e10/deploy/release/*-g* 2>/dev/null | wc -l; }   # 建了几个发布目录
e10_oldtar() {   # $1=旧包的来源提交 → 在出包目录里造一份同标签的旧包
    mk_img_tar "$T/e10/deploy/water-erp-ocr-9.8.7.tar" water-erp-ocr:9.8.7 "$1"
}
if have_cmd git && [ "$(free_bytes "$T")" -ge $((30 * 1024 * 1024 * 1024)) ]; then
    e10_repo 9.8.7; e10_run
    check "第一次出这个标签（出包目录里没有同标签的包）：通过" 0 "$rc10"
    check "摘要：标签取自 main.py 的版本号" 1 "$(grep -c '识别镜像   water-erp-ocr:9.8.7（取自 main.py 的版本号）' "$T/e10.out")"
    check "env.sh 里记的标签" '"9.8.7"' "$(mval "$T/e10/deploy/release/"*-g*/env.sh OCR_TAG)"
    case "$(cat "$T/e10.out")" in *"这个标签第一次出包"*) pass "摘要：说了这个标签第一次出包" ;; *) fail "摘要：没说这个标签第一次出包" ;; esac

    e10_oldtar "$(git -C "$T/e10/repo" rev-parse HEAD)"
    printf '\n# 改了进镜像的代码，版本号没升\n' >>"$T/e10/repo/water-erp/services/ocr/main.py"; e10_commit
    rels="$(e10_rels)"; e10_run
    check "同标签的旧包之后改了进镜像的文件、版本号没升：停（退出码 1），没有建发布目录" "1|$rels" "$rc10|$(e10_rels)"
    case "$(cat "$T/e10.out")" in *"识别镜像的代码变了，版本号没升"*"water-erp/services/ocr/main.py"*"--ocr-tag 9.8.7"*)
        pass "停下时点名改了的文件，出路两条（升版本号、--ocr-tag 9.8.7）都在报错里" ;;
        *) fail "停下时报错里没有「代码变了，版本号没升」、改了的文件或 --ocr-tag 那条出路" ;; esac
    check "旧包先备份好了再停" 1 "$(ls "$T/e10/backup/"*/water-erp-ocr-9.8.7.tar 2>/dev/null | wc -l)"
    e10_run --ocr-tag 9.8.7
    check "同上、显式 --ocr-tag 9.8.7：放行（退出码 0）" 0 "$rc10"
    case "$(cat "$T/e10.out")" in *"按 --ocr-tag 的指定用同一个标签"*) pass "显式 --ocr-tag：提醒了一句是按指定沿用同一个标签" ;;
        *) fail "显式 --ocr-tag：没有提醒是按指定沿用同一个标签" ;; esac

    e10_repo 9.8.7; e10_oldtar "$(git -C "$T/e10/repo" rev-parse HEAD)"
    printf '和识别镜像无关的改动\n' >"$T/e10/repo/water-erp/README.note"; e10_commit
    e10_run
    check "同标签的旧包之后只改了别的文件（进镜像的文件没变）：放行（退出码 0）" 0 "$rc10"
    case "$(cat "$T/e10.out")" in *"进镜像的文件没有变化"*) pass "没变：说了只是随本轮重新构建" ;; *) fail "没变：没有说进镜像的文件没有变化" ;; esac
    e10_repo 9.8.7; e10_oldtar 0123456789abcdef0123456789abcdef01234567; e10_run
    check "旧包的来源提交在本地找不到：判断不了，放行（退出码 0）" 0 "$rc10"
    case "$(cat "$T/e10.out")" in *"在本地找不到，判断不了"*) pass "来源提交找不到：提醒了一句判断不了" ;; *) fail "来源提交找不到：没有提醒判断不了" ;; esac

    # 没提交的文件挡不挡预检（2026-12-17）：被 .dockerignore 排除的不算「会进镜像」；没被排除的照旧停、并点名
    e10_repo 9.8.7; mkdir -p "$T/e10/repo/water-erp/apps/api/uploads/project-management"
    printf 'x' >"$T/e10/repo/water-erp/apps/api/uploads/project-management/summary.json"; e10_run
    check "没提交、但被 .dockerignore 排除的 apps/api/uploads 下的文件：不算会进镜像，放行（退出码 0）" 0 "$rc10"
    e10_repo 9.8.7; mkdir -p "$T/e10/repo/water-erp/apps/api"; printf 'x' >"$T/e10/repo/water-erp/apps/api/notes.txt"; e10_run
    check "没提交又没被排除的文件：停（退出码 1）" 1 "$rc10"
    case "$(cat "$T/e10.out")" in *"apps/api/notes.txt"*) pass "停下时点名了那个没提交的文件" ;; *) fail "停下时没点名那个没提交的文件" ;; esac

    # 评审 Minor 7：git diff 没做成不能按「没有变化」放行——要说「比对没做成，往下走」（假 git 只弄失败 diff）
    e10_repo 9.8.7; e10_oldtar "$(git -C "$T/e10/repo" rev-parse HEAD)"
    printf '\n# 改了进镜像的代码，版本号没升\n' >>"$T/e10/repo/water-erp/services/ocr/main.py"; e10_commit
    FAKE_GIT_FAIL_DIFF=1 e10_run
    check "比对没做成（git diff 失败）：提醒一句、放行（退出码 0）" 0 "$rc10"
    case "$(cat "$T/e10.out")" in
        *"比对没做成"*) case "$(cat "$T/e10.out")" in *"没有变化"*) fail "比对没做成：却说了「没有变化」" ;;
            *) pass "比对没做成：说了「比对没做成」，没说「没有变化」" ;; esac ;;
        *) fail "比对没做成：没有提醒「比对没做成」（$(tail -3 "$T/e10.out")）" ;; esac

    # 评审 Minor 7 的另一半：旧包反而是从更旧的提交出的（从旧分支出热修包）——停是对的，话不能说成「比现有的新」
    e10_repo 9.8.7
    h1="$(git -C "$T/e10/repo" rev-parse HEAD)"
    printf '\n# 改动\n' >>"$T/e10/repo/water-erp/services/ocr/main.py"; e10_commit
    h2="$(git -C "$T/e10/repo" rev-parse HEAD)"
    git -C "$T/e10/repo" reset -q --hard "$h1"
    e10_oldtar "$h2"; e10_run
    check "旧包的来源提交比 HEAD 新（旧分支出热修包的样子）：停（退出码 1）" 1 "$rc10"
    case "$(cat "$T/e10.out")" in
        *"不比旧包的来源新"*) case "$(cat "$T/e10.out")" in *"比现有的"*) fail "方向反了：还是说「比现有的新」" ;;
            *) pass "方向反了的时候：说「这次的提交不比旧包的来源新」，没说「比现有的新」" ;; esac ;;
        *) fail "方向反了的时候：没有「不比旧包的来源新」的说法（$(tail -3 "$T/e10.out")）" ;; esac

    e10_repo no; e10_run
    check "main.py 读不出版本号、没带 --ocr-tag：停（退出码 1）" 1 "$rc10"
    case "$(cat "$T/e10.out")" in *"读不出识别服务的版本号"*"--ocr-tag"*) pass "读不出版本号：报错里说了怎么核对、怎么指定标签" ;;
        *) fail "读不出版本号：报错里没有「读不出识别服务的版本号」" ;; esac
    e10_repo '9.8.7-rc1'; e10_run
    check "版本号里只有数字和点以外的字符（9.8.7-rc1）、没带 --ocr-tag：停（退出码 1）" 1 "$rc10"
    e10_repo no; e10_run --ocr-tag 1.2.3
    check "读不出版本号、显式 --ocr-tag 1.2.3：照给的标签走（退出码 0）" 0 "$rc10"
    check "清单来源：env.sh 里记的是给的那个标签" '"1.2.3"' "$(mval "$T/e10/deploy/release/"*-g*/env.sh OCR_TAG)"
    rm -rf "$T/e10"
else
    info "（本机没有 git，或临时目录所在的磁盘剩得不到 30 GB，跳过真跑 10 的那几条）"
fi
# ══ 9 附：真走一遍 23-be-deploy-ocr.sh（假的 docker）═════════════════════════════════
# 第 8、9 节测的是函数本身；这一节把真的 23 跑到「现在重建？」、跑到换完，看它把函数接对没有：
# 导入前后比对、留档、回退记录、取消时还原、失败时的提示。假的 docker 用文件摆现场（上面的假 docker、mk_img_tar）
say "9 附：真走一遍 23-be-deploy-ocr.sh（假的 docker）"
mkdir -p "$T/e23"
# 打留档标签失败要停：接着换容器的话，换了以后回退不到被换掉的那个构建
tag_fail_die() {
    ( docker() { case "$1" in image) [ "$3" = -f ] && printf 'sha256:bbb\n'; return 0 ;; tag) return 1 ;; esac; }
      OCR_REPLACED_TAG=没动; ocr_keep_replaced water-erp-ocr:1.4.0 sha256:aaa 2>"$T/diag"; echo 不该走到这里 >>"$T/diag" )
}
rc=0; tag_fail_die || rc=$?
check "打留档标签失败（docker tag 报错）：停下（退出码 1）" 1 "$rc"
check_fail "打留档标签失败：报错里带着手工打标签的办法，没有接着往下走" "手工打上再重跑本步" tag_fail_die
check "23-be-deploy-ocr.sh 接上了：导入前记下原构建、导入后留档、换之前容器在跑的构建现在叫什么、回退记录" 4 \
    "$(grep -cE 'ocr_keep_replaced "|ocr_running_name "|\.release-prev-tag' "$HERE/23-be-deploy-ocr.sh")"
check "23 里的次序：导入之前先记下原构建；留档与回退记录紧跟在导入之后、排在来源标签核对之前" 1 \
    "$(awk '/prev_id="\$\(docker image inspect/{a=NR} /docker load -i/{b=NR} /ocr_keep_replaced "/{c=NR} /ocr_running_name "/{d=NR} /不是打包提交/{e=NR}
          END{print (a && b && c && d && e && a < b && b < c && c < d && d < e) ? 1 : 0}' "$HERE/23-be-deploy-ocr.sh")"
# ocr_fail_hint：按这一次的实际情况多说两句；轮不到它说的时候什么都不输出
check "ocr_fail_hint：轮不到它说的时候什么都不输出" "" "$(OCR_NAME_MOVED=0 OCR_PENV_TOUCHED=0 ocr_fail_hint 9.9.9)"
case "$(OCR_NAME_MOVED=1 OCR_REPLACED_TAG=water-erp-ocr:prev-9.9.9-T OCR_PENV_TOUCHED=0 ocr_fail_hint 9.9.9)" in
    *"同名换了内容"*"29-be-rollback.sh ocr --to water-erp-ocr:prev-9.9.9-T"*)
        pass "ocr_fail_hint：容器创建时用的名字让出去了 → 说了要按留档标签回退" ;;
    *) fail "ocr_fail_hint：名字让出去了的时候没说按留档标签回退" ;; esac
case "$(OCR_NAME_MOVED=0 OCR_PENV_TOUCHED=1 OCR_PENV_HAD=0 OCR_PENV=/x/ocr/.env ocr_fail_hint 9.9.9)" in
    *"插值文件 /x/ocr/.env 是这一次新建的"*"还原 rm '/x/ocr/.env'"*) pass "ocr_fail_hint：插值文件是这一次新建的 → 说的是删掉它" ;;
    *) fail "ocr_fail_hint：插值文件是新建的时候没说删掉它" ;; esac
case "$(OCR_NAME_MOVED=0 OCR_PENV_TOUCHED=1 OCR_PENV_HAD=1 OCR_PENV=/x/ocr/.env OCR_PENV_BKP=/x/ocr/.env.bak-release-T ocr_fail_hint 9.9.9)" in
    *"插值文件 /x/ocr/.env 里的标签也已经改成 9.9.9"*"还原 cp -p '/x/ocr/.env.bak-release-T' '/x/ocr/.env'"*)
        pass "ocr_fail_hint：插值文件原本就有 → 说的是按备份还原" ;;
    *) fail "ocr_fail_hint：插值文件原本就有的没说按备份还原" ;; esac
e23_setup 'image: water-erp-ocr:1.3.0' "$REV_B"      # 先把假的 docker 的现场目录建出来（下面几条函数级的用例都用它）
# 评审 Minor 10：编排文件的备份不在了（手工清理之类）——不能什么都不说，读的人还以为全还原了
undo_nobkp() { ( COMPOSE=/x/ocr/docker-compose.yml OCR_BKP=/x/ocr/docker-compose.yml.bak-T
                  OCR_SWAP_ARMED=1 OCR_PENV_TOUCHED=0 ENV_OCR_CREATED=0 ocr_swap_undo ) 2>"$T/diag"; }
undo_nobkp
case "$(cat "$T/diag")" in *"备份"*"不在"*) pass "ocr_swap_undo：编排文件的备份不在了 → 提醒了一句" ;;
    *) fail "ocr_swap_undo：备份不在了却什么都没说（$(cat "$T/diag")）" ;; esac
case "$(cat "$T/diag")" in *"已经还原"*) fail "ocr_swap_undo：备份不在了还说「已经还原」" ;; *) pass "ocr_swap_undo：备份不在了不说「已经还原」" ;; esac
rn_tag_fail() { ( export PATH="$T/bin:$PATH" FAKE_DK="$T/e23/dk" FAKE_OCR_DIR="$T/e23/ocr"; fake_first
                  rm -f "$T/e23/dk/ctr.txt"; dk_ctr ffffffffffff water-erp-ocr:9.9.9      # 容器在跑的构建在本机没有登记，docker tag 打不上
                  [ -f "$T/e23/dk/ctr.txt" ] || { echo "自测：现场没摆好（$T/e23/dk 不存在）" >&2; exit 98; }   # 这个函数跑在 || 左边，摆现场失败不会自己停
                  OCR_REPLACED_TAG=没动; OCR_RUNNING_NAME=没动; ocr_running_name water-erp-be-ocr 2>"$T/diag"; echo 不该走到这里 >>"$T/diag" ) }
rc=0; rn_tag_fail || rc=$?
check "ocr_running_name：留档标签打不上（docker tag 报错）：停下（退出码 1），不留下一个空名字" 1 "$rc"
check_fail "ocr_running_name：留档标签打不上：报错里带着手工打标签的办法，没有接着往下走" "手工打上再重跑本步" rn_tag_fail

if have_cmd setsid; then
    e23_setup 'image: water-erp-ocr:1.3.0' "$REV_B"; dk_tag water-erp-ocr:1.3.0 cccccccccccc; dk_ctr cccccccccccc water-erp-ocr:1.3.0
    e23_run --yes
    check "首次换 1.3.0 → 1.4.0（--yes）：换好，回退记录是 1.3.0；没有留档（编排文件的备份照旧留着，没有插值文件的备份）" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:1.3.0 留档=无 备份=1/0" "$(e23_state)"

    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"
    cp -p "$T/e23/ocr/docker-compose.ocr-bundled.yml" "$T/e23/compose.pristine"
    e23_run
    check "同名换了内容、没有终端：停在「现在重建？」（退出码 1），编排文件没变、没建 .env.ocr、不留备份" \
        "rc=1 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=无" "$(e23_state | cut -d' ' -f1-4)"
    check "编排文件和跑之前逐字节一样" 0 "$(cmp -s "$T/e23/compose.pristine" "$T/e23/ocr/docker-compose.ocr-bundled.yml" && echo 0 || echo 1)"
    check "同名换了内容、没有终端：被换掉的构建已经留了档（只留一个），回退记录已经指向它——停在半路也对" \
        "记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=0/0" "$(e23_state | cut -d' ' -f5-)"
    case "$(cat "$T/e23.out")" in *"没有终端"*"已经还原"*) pass "同名换了内容、没有终端：报错里既有「加 --yes 重跑」，也有还原的那一句" ;;
        *) fail "同名换了内容、没有终端：报错里缺「没有终端」或「已经还原」" ;; esac
    # 评审 Minor 3：取消时两句别打架——不说「什么都没改」（后面紧跟「已经还原」）；还原那句说清是提问之前改的；
    # 镜像已经导入这件事要提，并给「让标签指回原来的构建」的那条命令
    case "$(cat "$T/e23.out")" in
        *"提问之前改过的文件已经还原"*) case "$(cat "$T/e23.out")" in *"什么都没改"*) fail "取消：还说「什么都没改」，和「已经还原」打架" ;;
            *) pass "取消：还原那句说清了是提问之前改的，没有「什么都没改」" ;; esac ;;
        *) fail "取消：没有「提问之前改过的文件已经还原」的说法" ;; esac
    case "$(cat "$T/e23.out")" in
        *"镜像已经导入"*"docker tag water-erp-ocr:prev-1.4.0-T water-erp-ocr:1.4.0"*) pass "取消：提了镜像已导入，给了让标签指回原来构建的命令" ;;
        *) fail "取消：没提镜像已导入、或没有 docker tag 那条命令（$(grep -A1 镜像 "$T/e23.out" | head -2)）" ;; esac
    e23_run --yes
    check "接着带 --yes 重跑：换好；回退记录还指着留档的构建，没有再打第二个留档标签" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=1/0" "$(e23_state)"
    case "$(cat "$T/e23.out")" in *"识别镜像换好了：water-erp-ocr:1.4.0 → water-erp-ocr:1.4.0（同名换了内容，原来的构建留作 water-erp-ocr:prev-1.4.0-T）"*)
        pass "重跑那一次：末尾写着「同名换了内容」和留档标签" ;; *) fail "重跑那一次：末尾没有「同名换了内容」和留档标签" ;; esac
    # 再跑一次：同一个构建再导一遍（中途中断后重来之类），容器已经在跑它——等于按原来的名字重建，回退记录不能被新名字盖掉
    e23_run --yes
    check "同一个构建重复导入、名字没变：等于重建；回退记录还是留档的构建，没有第二个留档标签" \
        "rc=0 记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa" "$(e23_state | cut -d' ' -f1,5,6)"   # 不看备份数：同一秒里连换两次，备份文件名重名

    # 同名换了内容的那一次停在了「现在重建？」，之后不续它、直接换成另一个标签：换之前容器用的那个名字（1.4.0）已经指着
    # 一个没上过线的构建，回退记录不能被它盖掉，还得是留档的构建
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"
    e23_run                                   # 没有终端 → 停在「现在重建？」
    e23_newtar 1.5.0 "$REV_B"; e23_run --yes
    check "同名换了内容的那次停在提问上、之后改换 1.5.0：换好；回退记录是留档的构建，不是已经让出去的那个名字" \
        "rc=0 编排=image=water-erp-ocr:1.5.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=1/0" "$(e23_state)"

    # 评审 Minor 4：识别代码没变的发布也会算「两个构建」（每一轮都重新构建、来源标签是当轮提交号）——
    # 文件层相同时那行警示不说「内容不同」，说清只是来源标签不同；文件层真不同才说「内容不同」
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B" L1,L2; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa L1,L2; dk_tag water-erp-ocr:1.3.0 cccccccccccc L1,L2
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0
    e23_run --yes
    case "$(cat "$T/e23.out")" in
        *"文件层相同"*"只差来源标签"*) case "$(cat "$T/e23.out")" in
            *"标签相同、内容不同"*) fail "文件层相同：还说「内容不同」" ;;
            *"识别镜像换好了：water-erp-ocr:1.4.0 → water-erp-ocr:1.4.0（同名、文件层相同"*) pass "文件层相同：警示说清只差来源标签，末尾汇总也不说「换了内容」" ;;
            *) fail "文件层相同：末尾汇总的措辞不对（$(grep 识别镜像换好了 "$T/e23.out")）" ;; esac ;;
        *) fail "文件层相同：没有「文件层相同、只差来源标签」的说法" ;; esac
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B" L1,L3; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa L1,L2; dk_tag water-erp-ocr:1.3.0 cccccccccccc L1,L2
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0
    e23_run --yes
    case "$(cat "$T/e23.out")" in *"标签相同、内容不同"*) pass "文件层不同：才说「标签相同、内容不同」" ;;
        *) fail "文件层不同：没有「标签相同、内容不同」的说法" ;; esac

    # 本机留着好几份留档标签：认的是和容器在跑的构建相同的那一份，不是排在头一个的那一份
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:prev-1.4.0-20260101000001 dddddddddddd
    dk_tag water-erp-ocr:1.4.0 bbbbbbbbbbbb; dk_tag water-erp-ocr:prev-1.4.0-20260102000002 aaaaaaaaaaaa
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0
    e23_run --yes
    check "本机留着好几份留档标签：回退记录认的是和容器在跑的构建相同的那一份" water-erp-ocr:prev-1.4.0-20260102000002 "$(cat "$T/e23/ocr/.release-prev-tag")"

    # 评审重点 4：同名的标签被别的构建占着，容器跑的是另一个名字（1.3.0）——留档照留，回退记录仍是 1.3.0
    e23_setup 'image: water-erp-ocr:1.3.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 dddddddddddd; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr cccccccccccc water-erp-ocr:1.3.0
    e23_run --yes
    check "同名的 1.4.0 被别的构建占着、容器在 1.3.0：留档照留，回退记录是 1.3.0（不是留档标签）" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:1.3.0 留档=water-erp-ocr:prev-1.4.0-T=sha256:dddddddddddd 备份=1/0" "$(e23_state)"

    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"
    e23_run --yes
    check "本机没有识别容器（第一次部署）：换好；不写回退记录、不留档" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=无 留档=无 备份=1/0" "$(e23_state)"

    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa
    e23_run --yes
    check "没有容器、同名的标签换成了别的构建：留档照留；不写回退记录" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=无 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=1/0" "$(e23_state)"

    # 镜像写成 ${OCR_TAG}、插值文件原本就有、.env.ocr 原本就有（里面是经办人填的）
    e23_setup 'image: "water-erp-ocr:${OCR_TAG:-1.3.0}"' "$REV_B"; dk_tag water-erp-ocr:1.3.0 cccccccccccc; dk_ctr cccccccccccc water-erp-ocr:1.3.0
    printf 'OTHER=1\nOCR_TAG=1.3.0\n' >"$T/e23/ocr/.env"; printf 'OCR_ONLINE_ENABLED=1\nDEEPSEEK_API_KEY=zz\n' >"$T/e23/ocr/.env.ocr"
    cp -p "$T/e23/ocr/docker-compose.ocr-bundled.yml" "$T/e23/compose.pristine"; cp -p "$T/e23/ocr/.env" "$T/e23/env.pristine"
    cp -p "$T/e23/ocr/.env.ocr" "$T/e23/envocr.pristine"
    e23_run
    check '镜像写成 ${OCR_TAG}、没有终端：停在「现在重建？」；插值文件逐字节还原、不留 .bak-release-*；原本就有的 .env.ocr 还在' \
        'rc=1 编排=image="water-erp-ocr:${OCR_TAG:-1.3.0}" 插值=OTHER=1;OCR_TAG=1.3.0; env.ocr=有 记录=无 留档=无 备份=0/0' "$(e23_state)"
    check '镜像写成 ${OCR_TAG}：编排文件、插值文件、.env.ocr 三个都和跑之前逐字节一样（没有删掉经办人的 .env）' 0 \
        "$(cmp -s "$T/e23/compose.pristine" "$T/e23/ocr/docker-compose.ocr-bundled.yml" && cmp -s "$T/e23/env.pristine" "$T/e23/ocr/.env" \
          && cmp -s "$T/e23/envocr.pristine" "$T/e23/ocr/.env.ocr" && echo 0 || echo 1)"
    e23_run --yes
    check '镜像写成 ${OCR_TAG}（--yes）：换好，回退记录是 1.3.0，换完插值文件的备份删掉' \
        'rc=0 编排=image="water-erp-ocr:${OCR_TAG:-1.3.0}" 插值=OTHER=1;OCR_TAG=1.4.0; env.ocr=有 记录=water-erp-ocr:1.3.0 留档=无 备份=1/0' "$(e23_state)"
    check '.env.ocr 里经办人填的内容没被改' 0 "$(cmp -s "$T/e23/envocr.pristine" "$T/e23/ocr/.env.ocr" && echo 0 || echo 1)"

    # 评审 Minor 2：改完的编排校验没过（提问之前）——退出收尾要把这一次改过的都还原：插值文件按备份还原、
    # 新建的 .env.ocr 删掉、两个备份都不留；报错里不再说插值文件里设的标签「无害」
    e23_setup 'image: "water-erp-ocr:${OCR_TAG:-1.3.0}"' "$REV_B"; dk_tag water-erp-ocr:1.3.0 cccccccccccc; dk_ctr cccccccccccc water-erp-ocr:1.3.0
    printf 'OTHER=1\nOCR_TAG=1.3.0\n' >"$T/e23/ocr/.env"; echo cfgfail >"$T/e23/dk/mode"
    e23_run
    check '校验没过（提问之前停）：停下；插值文件还原、新建的 .env.ocr 删掉、两个备份都不留' \
        'rc=1 编排=image="water-erp-ocr:${OCR_TAG:-1.3.0}" 插值=OTHER=1;OCR_TAG=1.3.0; env.ocr=无 记录=无 留档=无 备份=0/0' "$(e23_state)"
    case "$(cat "$T/e23.out")" in
        *"校验没过"*) case "$(cat "$T/e23.out")" in
            *"无害"*) fail "校验没过：还说插值文件里设的标签「无害」" ;;
            *"已经还原：编排文件 插值文件 新建的 .env.ocr"*) pass "校验没过：退出收尾把改过的三样都还原了、没说「无害」" ;;
            *) fail "校验没过：退出收尾的还原清单不对（$(grep 已经还原 "$T/e23.out" | head -1)）" ;; esac ;;
        *) fail "校验没过：没有「校验没过」那句（$(tail -3 "$T/e23.out")）" ;; esac

    # up 以后的失败不还原（约束），报错里的办法要走得通
    e23_setup 'image: "water-erp-ocr:${OCR_TAG:-1.3.0}"' "$REV_B"; dk_tag water-erp-ocr:1.3.0 cccccccccccc; dk_ctr cccccccccccc water-erp-ocr:1.3.0
    printf 'OTHER=1\nOCR_TAG=1.3.0\n' >"$T/e23/ocr/.env"; echo upfail >"$T/e23/dk/mode"
    e23_run --yes
    check '镜像写成 ${OCR_TAG}、up 没成功：不还原——插值文件里还是新标签，两个备份都留着' \
        'rc=1 插值=OTHER=1;OCR_TAG=1.4.0; 备份=1/1' "$(e23_state | cut -d' ' -f1,3,7)"
    case "$(cat "$T/e23.out")" in *"插值文件"*"还原 cp -p"*) pass '镜像写成 ${OCR_TAG}、up 没成功：报错里说了插值文件怎么还原' ;;
        *) fail '镜像写成 ${OCR_TAG}、up 没成功：报错里没说插值文件里的标签已经改了、怎么还原' ;; esac

    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"; echo upfail >"$T/e23/dk/mode"
    e23_run --yes
    check "同名换了内容、up 没成功：回退记录指着留档的构建；编排文件照旧留着改过的样子（多了 env_file 两行）" \
        "rc=1 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=1/0" "$(e23_state)"
    check "同名换了内容、up 没成功：编排文件比原来多了挂 .env.ocr 的两行（没有还原）" 2 \
        "$(grep -cE 'env_file:|^ *- \.env\.ocr' "$T/e23/ocr/docker-compose.ocr-bundled.yml")"
    case "$(cat "$T/e23.out")" in *"29-be-rollback.sh ocr --to water-erp-ocr:prev-1.4.0-T"*)
        pass "同名换了内容、up 没成功：报错里的回退办法指向留档的构建（按「还原编排文件换回旧的」回不去）" ;;
        *) fail "同名换了内容、up 没成功：报错里没有「29-be-rollback.sh ocr --to <留档标签>」" ;; esac

    for m in noonline noenv; do
        e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
        dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"; echo "$m" >"$T/e23/dk/mode"
        e23_run --yes
        check "同名换了内容、核对没过（$m）：停下，报错里的回退办法指向留档的构建" "rc=$rc23|$(
            case "$(cat "$T/e23.out")" in *"29-be-rollback.sh ocr --to water-erp-ocr:prev-1.4.0-T"*) echo 有 ;; *) echo 没有 ;; esac)" "rc=1|有"
    done

    # 来源标签核对没过：镜像已经导入、名字已经挪给包里的构建——留档和回退记录也得在这之前就位
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_C"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"
    e23_run --yes
    check "同名换了内容、来源标签核对没过：停下（不动文件）；留档和回退记录已经就位" \
        "rc=1 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=无 记录=water-erp-ocr:prev-1.4.0-T 留档=water-erp-ocr:prev-1.4.0-T=sha256:aaaaaaaaaaaa 备份=0/0" "$(e23_state)"
    case "$(cat "$T/e23.out")" in *"不是打包提交"*) pass "来源标签核对没过：报错说的是来源标签" ;; *) fail "来源标签核对没过：报错里没说来源标签对不上" ;; esac

    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa; dk_tag water-erp-ocr:1.3.0 cccccccccccc
    dk_ctr aaaaaaaaaaaa water-erp-ocr:1.4.0; printf 'water-erp-ocr:1.3.0\n' >"$T/e23/ocr/.release-prev-tag"
    e23_run --dry-run
    check "--dry-run：不改文件、不留档、不动回退记录" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=无 记录=water-erp-ocr:1.3.0 留档=无 备份=0/0" "$(e23_state)"

    # 遗留三件之 2：「演练」两个字不能让人以为 --drill 是干跑——不带 --dry-run 就是真换，光用它要停下说明
    e23_setup 'image: water-erp-ocr:1.4.0' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa
    e23_run --drill
    check "光 --drill：停下（退出码 1），什么都没动" \
        "rc=1 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=无 记录=无 留档=无 备份=0/0" "$(e23_state)"
    case "$(cat "$T/e23.out")" in
        *"--dry-run"*"--yes"*) pass "光 --drill：报错里说全了两条路——加 --dry-run（只看会怎么改）或 --yes（真练一遍）" ;;
        *) fail "光 --drill：报错里没把 --dry-run/--yes 两条路说全（$(head -3 "$T/e23.out")）" ;; esac
    e23_setup 'image: water-erp-ocr:9.9.9' "$REV_B"; dk_tag water-erp-ocr:1.4.0 aaaaaaaaaaaa
    rm "$T/e23/stg/water-erp-ocr-1.4.0.tar"; sed -i '/water-erp-ocr-1\.4\.0\.tar/d' "$T/e23/stg/SHA256SUMS.backend"
    e23_run --drill --dry-run
    check "--drill --dry-run：没有包也行，只看不改" \
        "rc=0 编排=image=water-erp-ocr:9.9.9 插值=无文件 env.ocr=无 记录=无 留档=无 备份=0/0" "$(e23_state)"
    dk_tag water-erp-ocr:9.9.9 eeeeeeeeeeee; dk_ctr eeeeeeeeeeee water-erp-ocr:9.9.9
    e23_run --drill --yes
    check "--drill --yes：真练——来源标签对不上也放行，换好、回退记录写换之前的" \
        "rc=0 编排=image=water-erp-ocr:1.4.0 插值=无文件 env.ocr=有 记录=water-erp-ocr:9.9.9 留档=无 备份=1/0" "$(e23_state)"

    # 函数本身：ocr_running_name
    run_rn() { ( export PATH="$T/bin:$PATH" FAKE_DK="$T/e23/dk" FAKE_OCR_DIR="$T/e23/ocr"; fake_first
                 rm -f "$T/e23/dk/ctr.txt"; [ -z "$1" ] || dk_ctr "$1" "$2"; OCR_REPLACED_TAG=""; OCR_RUNNING_NAME=""
                 rc=0; ocr_running_name water-erp-be-ocr 2>/dev/null || rc=$?; echo "rc=$rc 名字=${OCR_RUNNING_NAME:-无} 留档=${OCR_REPLACED_TAG:-无} 留档数=$(dk_prev_n)" ) \
                 | sed -E 's/-[0-9]{8}-[0-9]{6} /-T /g'; }
    check "ocr_running_name：没有这个容器 → 返回 1" "rc=1 名字=无 留档=无 留档数=0" "$(run_rn "")"
    dk_tag water-erp-ocr:9.9.9 eeeeeeeeeeee; sed -i '/^water-erp-ocr:9.9.9 /d' "$T/e23/dk/tags.txt"      # 构建在，名字没了（标签被删）
    check "ocr_running_name：容器创建时用的名字已经谁都不指着 → 给它打一个留档标签，名字就是它" \
        "rc=0 名字=water-erp-ocr:prev-9.9.9-T 留档=water-erp-ocr:prev-9.9.9-T 留档数=1" "$(run_rn eeeeeeeeeeee water-erp-ocr:9.9.9)"
    dk_tag water-erp-ocr:9.9.9 eeeeeeeeeeee
    check "ocr_running_name：名字还指着它在跑的构建 → 就是这个名字，不打标签" "rc=0 名字=water-erp-ocr:9.9.9 留档=无 留档数=1" "$(run_rn eeeeeeeeeeee water-erp-ocr:9.9.9)"
    check "ocr_running_name：名字不是 water-erp-ocr:… 的样子、又不指着它在跑的构建 → 定不出留档标签，返回 1、不打标签" \
        "rc=1 名字=无 留档=无 留档数=1" "$(run_rn eeeeeeeeeeee registry.example.com/ocr:9.9.9)"

    # 遗留三件之 3：29 在「--to 没给、也没有回退记录」时不再静默缺省 1.3.0——停下来问；23 报错里的回退命令也不再拿 1.3.0 兜底
    rm -rf "$T/e29"; mkdir -p "$T/e29/ocr" "$T/e29/dk"; : >"$T/e29/dk/tags.txt"; : >"$T/e29/dk/ids.txt"
    printf 'services:\n  ocr:\n    image: water-erp-ocr:1.4.0\n' >"$T/e29/ocr/docker-compose.ocr-bundled.yml"
    run29() { rc29=0
        ( export PATH="$T/bin:$PATH" FAKE_DK="$T/e29/dk" FAKE_OCR_DIR="$T/e29/ocr"; cd "$T"; fake_first
          setsid -w bash "$HERE/29-be-rollback.sh" ocr --ocr-dir "$T/e29/ocr" "$@" </dev/null >"$T/e29.out" 2>&1 ) || rc29=$?; }
    run29
    check "29：--to 没给、也没有回退记录 → 停下（退出码 1），编排不动" \
        "rc=1 编排=image=water-erp-ocr:1.4.0" "rc=$rc29 编排=$(sed -n 's/^ *image: /image=/p' "$T/e29/ocr/docker-compose.ocr-bundled.yml")"
    case "$(cat "$T/e29.out")" in
        *"不知道该退到哪个标签"*"--to"*) pass "29：报错里说了缺什么（--to 没给、记录没有）、怎么办（看 docker images 挑一个）" ;;
        *) fail "29：报错里没把「--to 没给怎么办」说清楚（$(head -2 "$T/e29.out")）" ;; esac
    printf 'water-erp-ocr:1.3.0\n' >"$T/e29/ocr/.release-prev-tag"
    run29
    case "$(cat "$T/e29.out")" in
        *"本机没有旧镜像 water-erp-ocr:1.3.0"*) pass "29：有回退记录 → 按记录走到镜像核对那一步（不是被当成没有记录拦下）" ;;
        *"不知道该退到哪个标签"*) fail "29：有回退记录也被当成没有" ;;
        *) fail "29：有回退记录的路径输出不对（$(grep -m1 '镜像\|回退' "$T/e29.out")）" ;; esac
    rm -f "$T/e29/ocr/.release-prev-tag"
    run29 --to 9.9.9
    case "$(cat "$T/e29.out")" in
        *"本机没有旧镜像 water-erp-ocr:9.9.9"*) pass "29：--to 给了就按它走（本机没有这个镜像时停在导入那一步）" ;;
        *) fail "29：--to 的路径输出不对（$(head -2 "$T/e29.out")）" ;; esac
    check "23 的报错里不再拿 1.3.0 兜底当旧标签（认不出时留占位，让经办自己挑）" 0 "$(grep -c ':-1\.3\.0' "$HERE/23-be-deploy-ocr.sh")"

    # 遗留三件之 1：根 CLAUDE.md 的生产配置与核数说法对上现状（发布脚本的 env_file 做法、现网容器限额 8 核）
    CL="$HERE/../../../CLAUDE.md"
    if [ -f "$CL" ]; then
        case "$(grep -m1 '生产容器不读该文件' "$CL")" in
            *"env_file"*) pass "CLAUDE.md：生产配置的说法对上发布脚本（.env.ocr＋env_file，不是 compose environment）" ;;
            *"environment"*) fail "CLAUDE.md：还说生产经 compose environment 注入——23 挂的是 env_file（.env.ocr）" ;;
            *) fail "CLAUDE.md：生产配置那一句变了，这条守卫要跟着看一眼" ;; esac
        check "CLAUDE.md：不再写「6核预算」（现网识别容器限额实测 8 核，线程预算 2×3 见 ARCHITECTURE）" 0 "$(grep -c '6核预算' "$CL")"
    else
        info "（仓库根没有 CLAUDE.md，跳过那两条）"
    fi
else
    info "（本机没有 setsid，跳过真走 23 的那几条）"
fi
rm -rf "$T/e23"

# ══ 10 附：文档跟着代码走（评审 Minor 6、11）════════════════════════════════════════
say "10 附：文档跟着代码走（Minor 6、11 与遗留三件）"
OCRDOC="$HERE/../../services/ocr"
ex="$(grep -m1 'docker compose -f docker-compose.backend.yml -f docker-compose.ocr.yml up' "$OCRDOC/docker-compose.ocr.yml")"
case "$ex" in
    *"OCR_TAG=1.3.0"*) fail "docker-compose.ocr.yml 的用法示例还带着写死的旧标签（$ex）" ;;
    *"up -d"*) pass "docker-compose.ocr.yml：用法示例不带写死的旧标签" ;;
    *) fail "docker-compose.ocr.yml 的用法示例改了样子，对着改这条（$ex）" ;; esac
check "docker-compose.ocr.yml：不再说「离线部署线 docker save/load」" 0 "$(grep -c '离线部署线' "$OCRDOC/docker-compose.ocr.yml")"
arch_line="$(grep -m1 '确认要沿用同一个标签' "$OCRDOC/ARCHITECTURE.md")"
case "$arch_line" in
    *"第 0 步预检时带"*) pass "ARCHITECTURE §8.4：--ocr-tag 说的是第 0 步预检时带" ;;
    *) fail "ARCHITECTURE §8.4：--ocr-tag 的时机没说成第 0 步预检（$arch_line）" ;; esac
case "$(grep -A3 '识别镜像的代码变了、版本号没升' "$HERE/README.md" | tr '\n' ' ')" in
    *"第一次出包"*"上一轮"*) pass "README：写了第一次出包停在这一点多半是出包目录里留着上一轮的同标签包" ;;
    *) fail "README：没写第一次出包停在「7 附」的那段话" ;; esac

printf '\n%s\n' "$(hr)"
if [ "$FAIL" = 0 ]; then
    echo "自测通过：${PASS} 项"
else
    echo "自测没过：通过 ${PASS} 项，失败 ${FAIL} 项" >&2
    exit 1
fi
