#!/usr/bin/env bash
# 打包机 · 第 1 步：出三个包，逐个验证
#
#   接口包    包着现有的 ~/桌面/部署/backend.sh 跑（删旧镜像 → 构建 → 核对指纹 → 导出）
#   门户包    包着现有的 ~/桌面/部署/front.sh 跑
#   识别镜像  先跑 services/ocr 的单测，再在它下面构建、打上来源标签，本机起临时容器冒烟
#             （开关关：合成扫描件 + 文字页；开：合成扫描件），再导出
#
# 三个包串行出，每出一包前后都核对 main 还停在预检记下的那个提交上、工作区没被改——
# 打包期间别的会话提交了代码就停，否则两个包会来自不同的提交（出过一次：接口包和门户包的指纹差了 5 个提交）。
#
# 最后生成 manifest.txt（指纹、大小、冒烟结果）与 SHA256SUMS*，把生产机要用的脚本收进发布目录。
#
# 用法：bash scripts/release/11-pack-build.sh [--release 目录] [--skip-api] [--skip-portal] [--skip-ocr]
#            [--skip-ocr-tests] [--skip-online-smoke] [--dry-run] [--yes]
#   --release 目录       第 0 步建的发布目录（默认取最新的一个）
#   --skip-api 等        这一个不重新构建，直接用 ~/桌面/部署 里现有的包（照样验证指纹，不对就停）
#   --skip-ocr-tests     不跑识别服务的单测。默认每次出包前都跑（用 services/ocr/.venv，半分钟上下；带 --skip-ocr 也跑），
#                        结果记进清单的 OCR_UNITTEST
#   --skip-online-smoke  不做「开关打开」的那次冒烟（它会用开发密钥真调一次在线识别，3 页，几分钱）
#   --dry-run            只做核对、列出要跑的命令，不构建、不导出、不生成清单
#   --yes                不问「开始构建？」
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

REPO="${REPO:-/home/asus/桌面/ERP}"
WE="$REPO/water-erp"
DEPLOY_DIR="${DEPLOY_DIR:-/home/asus/桌面/部署}"
REL_ROOT="$DEPLOY_DIR/release"

REL=""; SKIP_API=0; SKIP_PORTAL=0; SKIP_OCR=0; SKIP_OCR_TESTS=0; SKIP_ONLINE=0; DRY=0; ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --release) REL="${2:?--release 后面要带目录}"; shift ;;
        --skip-api) SKIP_API=1 ;;
        --skip-portal) SKIP_PORTAL=1 ;;
        --skip-ocr) SKIP_OCR=1 ;;
        --skip-ocr-tests) SKIP_OCR_TESTS=1 ;;
        --skip-online-smoke) SKIP_ONLINE=1 ;;
        --dry-run) DRY=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done

API_TAR="$DEPLOY_DIR/water-erp-api.tar"
PORTAL_TAR="$DEPLOY_DIR/water-erp-portal.tar"

# ── 读第 0 步的记录 ──────────────────────────────────────────────────────────
if [ -z "$REL" ]; then
    REL="$(ls -1d "$REL_ROOT"/*-g* 2>/dev/null | sort | tail -1 || true)"
    [ -n "$REL" ] && [ -d "$REL" ] || die "找不到发布目录。先跑第 0 步：bash $(tilde "$HERE")/10-pack-preflight.sh"
fi
REL="$(cd "$REL" 2>/dev/null && pwd)" || die "进不了发布目录：${REL}"
[ -f "$REL/env.sh" ] || die "${REL} 里没有 env.sh。先跑第 0 步：bash $(tilde "$HERE")/10-pack-preflight.sh"
. "$REL/env.sh"
case "$OCR_TAG" in ''|*[!A-Za-z0-9._-]*) die "env.sh 里的 OCR_TAG「${OCR_TAG}」不是合法的镜像标签。从第 0 步重新开始" ;; esac
OCR_TAR="$DEPLOY_DIR/water-erp-ocr-${OCR_TAG}.tar"
img="water-erp-ocr:${OCR_TAG}"

say "本轮发布"
cat <<EOF
     发布目录   $(tilde "$REL")
     打包提交   ${RELEASE_COMMIT}（${RELEASE_FP}）
     CI         ${CI_CHECK}
     识别镜像   ${img}
EOF
reuse=""
[ "$SKIP_API" = 1 ] && reuse="${reuse} 接口包"
[ "$SKIP_PORTAL" = 1 ] && reuse="${reuse} 门户包"
[ "$SKIP_OCR" = 1 ] && reuse="${reuse} 识别镜像包"
if [ "$DRY" = 1 ]; then
    info "演练：不构建、不导出、不生成清单"
elif [ -n "$reuse" ]; then
    warn "沿用现有的包（不重新构建）：${reuse# }——只核对它们的指纹"
fi

mkdir -p "$REL_ROOT"
take_lock "$REL_ROOT/.lock"      # 第 0 步退出时已经放锁；出包期间这里一直占着，别的发布脚本进不来

# 打包按工作区构建：每出一包前后都确认 main 还在那个提交上、工作区没被改
recheck_head() { # $1=「接口」「门户」「识别」「包」
    local what="$1" now list
    now="$(git -C "$REPO" rev-parse HEAD)"
    [ "$now" = "$RELEASE_COMMIT_FULL" ] || die "出${what}前后核对：main 已经不在预检记下的提交上了（预检 ${RELEASE_COMMIT}，现在 ${now:0:9}）。
这样出的包和 CI 核对过的提交对不上。等代码稳定后从第 0 步重新开始——已出的包留着无碍，第 0 步会先备份"
    now="$(git -C "$REPO" describe --always --dirty)"
    [ "$now" = "$RELEASE_FP" ] || die "出${what}前后核对：工作区出现了没提交的改动（指纹 ${now}）。提交或撤掉以后从第 0 步重新开始"
    if [ -n "${UNTRACKED_SHA:-}" ]; then
        list="$(untracked_in_context | sed '/^[[:space:]]*$/d' | sort || true)"
        if [ "$(printf '%s' "$list" | sha256sum | cut -d' ' -f1)" != "$UNTRACKED_SHA" ]; then
            die "出${what}前后核对：会进镜像的未提交文件和预检时不一样了。$([ -n "$list" ] && printf '现在有这些：\n%s\n' "$(printf '%s\n' "$list" | head -10)" || echo '现在一个也没有了。')
这些文件会被打进镜像而指纹里看不出来。提交或撤掉以后从第 0 步重新开始"
        fi
    fi
}
recheck_head "包"

for c in docker sha256sum tar gzip; do need_cmd "$c"; done
docker info >/dev/null 2>&1 || die "docker 守护进程连不上"

run_logged() { # $1=要跑的脚本 $2=日志文件：输出同时上屏并落日志；失败时报出日志位置
    local log="$2"
    if ! bash "$1" 2>&1 | tee "$log"; then
        die "「$(basename "$1")」没跑完（退出码不是 0）。完整输出在 $(tilde "$log")"
    fi
}
# 把「演练」与真跑统一起来：run 命令… ；drun 日志 脚本
run() { if [ "$DRY" = 1 ]; then info "［演练］将执行：$*"; else "$@"; fi; }
drun() { # $1=日志文件 $2=脚本
    if [ "$DRY" = 1 ]; then info "［演练］将执行：bash $2（输出同时写入 $1）"; return 0; fi
    run_logged "$2" "$1"
}
need_tar() { # $1=包：存在、完整（不是截断的）、不小于 $2 字节
    [ -f "$1" ] || die "找不到包 $1"
    tar_is_intact "$1" || die "$1 不完整（按条目头算出的长度和文件实际长度对不上，是截断的包）"
    [ "$(file_bytes "$1")" -ge "$2" ] || die "$1 只有 $(human_bytes "$(file_bytes "$1")")，比应有的大小小得多"
}
# 演练时这一个会不会重新构建：会的话，磁盘上现在那份旧包说明不了什么，不去核对它
fresh() { [ "$DRY" = 1 ] && [ "$1" = 0 ]; }
tar_line() { printf '%s，%s，构建于 %s' "$1" "$(human_bytes "$(file_bytes "$2")")" "$(tar_created "$2" 2>/dev/null || echo 时间不详)"; }

# ── 1 接口包 ─────────────────────────────────────────────────────────────────
say "1/3 接口包（含 ai-worker，同一个镜像）"
recheck_head "接口"
if [ "$SKIP_API" = 0 ]; then
    [ -f "$DEPLOY_DIR/backend.sh" ] || die "找不到 $DEPLOY_DIR/backend.sh"
    [ "$DRY" = 1 ] || confirm "开始构建接口镜像？几分钟到十几分钟（层有缓存就快）；会先删掉本机现有的 ${API_IMAGE} 镜像和旧 tar"
    drun "$REL/build-api.log" "$DEPLOY_DIR/backend.sh"
    recheck_head "接口"
fi
API_FP=""
if fresh "$SKIP_API"; then
    info "［演练］构建完成后会核对新包：完整、指纹是 ${RELEASE_FP}、带 ${API_IMAGE} 标签"
else
    need_tar "$API_TAR" $((900 * 1024 * 1024))
    fp="$(api_fp_of_tar "$API_TAR")" || die "接口包里读不到 app/BUILD_SHA——不是这套出包脚本出的包"
    [ "$fp" = "$RELEASE_FP" ] || die "接口包的指纹是 ${fp}，本轮打包提交是 ${RELEASE_COMMIT}（${RELEASE_FP}）。
$([ "$SKIP_API" = 1 ] && echo '现有的是以前出的包，去掉 --skip-api 重新构建' || echo '重跑本步；仍不对就 FORCE_NO_CACHE=1 重跑')"
    api_tar_tag_ok "$API_TAR" || die "接口包里的标签是「$(tar_tags_text "$API_TAR")」，生产机导入后按 ${API_IMAGE} 找镜像。重跑本步"
    API_FP="$fp"
    ok "接口包：$(tar_line "指纹 ${fp}" "$API_TAR")"
fi

# ── 2 门户包 ─────────────────────────────────────────────────────────────────
say "2/3 门户包（6 个门户共用一个镜像）"
recheck_head "门户"
if [ "$SKIP_PORTAL" = 0 ]; then
    [ -f "$DEPLOY_DIR/front.sh" ] || die "找不到 $DEPLOY_DIR/front.sh"
    [ "$DRY" = 1 ] || confirm "开始构建门户镜像？要几十分钟上下（层有缓存就快）；会先删掉本机现有的 water-erp-portal:1.0.0 镜像"
    drun "$REL/build-portal.log" "$DEPLOY_DIR/front.sh"
    recheck_head "门户"
fi
PORTAL_FP=""
if fresh "$SKIP_PORTAL"; then
    info "［演练］构建完成后会核对新包：完整、指纹和接口包是同一个提交"
else
    need_tar "$PORTAL_TAR" $((900 * 1024 * 1024))
    fp="$(portal_fp_of_tar "$PORTAL_TAR")" || die "门户包里读不到 repo/BUILD_SHA——不是这套出包脚本出的包"
    if [ -n "$API_FP" ] && [ "$fp" != "$API_FP" ]; then
        die "门户包的指纹（${fp}）和接口包（${API_FP}）不是同一个提交。两个包必须出自同一个提交：
去掉 --skip-portal / --skip-api 重新构建落下的那一个"
    fi
    [ "$fp" = "$RELEASE_FP" ] || die "门户包的指纹是 ${fp}，本轮打包提交是 ${RELEASE_COMMIT}（${RELEASE_FP}）。去掉 --skip-portal 重新构建"
    PORTAL_FP="$fp"
    info "这个包是按镜像 ID 导出的、不带标签——前端机的 portal.sh 导入后会自己打上 water-erp-portal:1.0.0"
    ok "门户包：$(tar_line "指纹 ${fp}" "$PORTAL_TAR")"
fi

# ── 3 识别镜像 ───────────────────────────────────────────────────────────────
say "3/3 识别镜像 ${img}（镜像里不含密钥，在线开关默认关）"
recheck_head "识别"
# 识别服务的单测：每次出包都跑（清单是这一次写的，要记这一次的结果——带 --skip-ocr 也跑），没过就不构建
if [ "$DRY" = 1 ]; then
    info "［演练］出识别镜像之前会先跑识别服务的单测（services/ocr/.venv，半分钟上下）$([ "$SKIP_OCR_TESTS" = 1 ] && printf '；按 --skip-ocr-tests 跳过')"
else
    ocr_unittest "$WE/services/ocr" "$REL/ocr-unittest.log" "$SKIP_OCR_TESTS"
fi
if [ "$SKIP_OCR" = 0 ]; then
    [ -f "$WE/services/ocr/Dockerfile" ] || die "找不到 $WE/services/ocr/Dockerfile"
    grep -qx '.env' "$WE/services/ocr/.dockerignore" || die "$WE/services/ocr/.dockerignore 里没有排除 .env——开发密钥会被打进镜像，先补上"
    [ "$DRY" = 1 ] || confirm "开始构建识别镜像？几分钟（基础镜像换了版本、要重装系统包的话一刻钟上下）"
    # 与两个打包脚本同款：构建容器直连出网，不带 shell 里的代理
    if [ "$DRY" = 1 ]; then
        info "［演练］将执行：docker build --label org.opencontainers.image.revision=${RELEASE_COMMIT_FULL} --label org.opencontainers.image.version=${OCR_TAG} -t ${img} ${WE}/services/ocr"
    else
        ( unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
          docker build \
              --label "org.opencontainers.image.revision=${RELEASE_COMMIT_FULL}" \
              --label "org.opencontainers.image.version=${OCR_TAG}" \
              -t "$img" "$WE/services/ocr" ) 2>&1 | tee "$REL/build-ocr.log" \
            || die "识别镜像构建失败，完整输出在 $(tilde "$REL")/build-ocr.log"
    fi
    recheck_head "识别"
fi
if [ "$DRY" = 0 ]; then
    docker image inspect "$img" >/dev/null 2>&1 || die "本机没有镜像 ${img}"
    got="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$img")"
    [ "$got" = "$RELEASE_COMMIT_FULL" ] || die "镜像 ${img} 的来源标签是「${got}」，不是本轮打包提交 ${RELEASE_COMMIT}——它是以前构建的，去掉 --skip-ocr 重新构建"
    docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$img" | cut -d= -f1 | grep -qx DEEPSEEK_API_KEY \
        && die "镜像 ${img} 里带着 DEEPSEEK_API_KEY——不该有（.env 应被 .dockerignore 排除）。别把这个包发出去"
    docker run --rm --entrypoint sh "$img" -c 'test -f /app/online_ocr.py && python -c "import httpx, pymupdf, online_ocr"' >/dev/null 2>&1 \
        || die "镜像 ${img} 里缺在线识别要用的文件或模块（online_ocr.py / httpx / pymupdf）"
    ok "镜像 ${img}：来源 ${RELEASE_COMMIT}，不含密钥，在线识别的文件与模块齐全"
fi

if [ "$DRY" = 1 ]; then
    if ! fresh "$SKIP_OCR"; then
        need_tar "$OCR_TAR" $((200 * 1024 * 1024))
        [ "$(tar_label "$OCR_TAR" org.opencontainers.image.revision)" = "$RELEASE_COMMIT_FULL" ] \
            || die "识别镜像包里的来源标签不是本轮打包提交 ${RELEASE_COMMIT}——不是这个提交出的包，去掉 --skip-ocr 重来"
        ok "识别镜像包（现有的）：$(tar_line "来源 ${RELEASE_COMMIT}" "$OCR_TAR")"
    else
        info "［演练］构建完成后会：起临时容器冒烟（开关关、开各一次）→ 导出 $(basename "$OCR_TAR") → 核对来源标签"
    fi
    recheck_head "包"
    say "演练结束：没有构建、没有导出、没有生成清单"
    cat <<EOF
真跑：去掉 --dry-run 再执行一遍（要问「开始构建？」；加 --yes 就不问）
之后：bash $(tilde "$HERE")/12-pack-ship.sh
EOF
    exit 0
fi

# 冒烟：在本机起临时容器，完后删。不映射端口——请求从容器自己内部发（ocr_smoke_via 走 docker exec）
# 结果留在 SMOKE_OUT（一行）与 SMOKE_LOG（容器日志的最后几行，失败时给人看）
SMOKE_OUT=""; SMOKE_LOG=""
smoke_container() { # $1=容器名 $2=engine 参数 [docker run 的额外参数…]
    local name="$1" engine="$2" health="" state rc=0 text_out
    shift 2
    SMOKE_OUT=""; SMOKE_LOG=""
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker run -d --name "$name" "$@" "$img" >/dev/null
    for _ in $(seq 1 45); do
        health="$(http_via "$name" python http://127.0.0.1:8100/health)" && [ -n "$health" ] && break
        sleep 2
    done
    if [ -z "$health" ]; then
        SMOKE_OUT="容器 90 秒内没应答 /health"
        rc=1
    else
        state="$(json_online_enabled "$health")"
        SMOKE_OUT="$(ocr_smoke_via "$name" "$REL/ocr-smoke-3p.pdf" "$engine")" || rc=1
        SMOKE_OUT="${SMOKE_OUT:-没有输出} | /health 的 online 段：$([ "$state" = "" ] && echo 没有 || echo "enabled=${state}")"
        if [ "$engine" = local ]; then        # 冒烟一多验一条：有文字层的页直接读文字层，不走识别
            text_out="$(ocr_text_smoke_via "$name" "$REL/ocr-smoke-text.pdf")" || rc=1
            SMOKE_OUT="${SMOKE_OUT}
文字页：${text_out:-没有输出}"
        fi
    fi
    SMOKE_LOG="$(docker logs --tail 15 "$name" 2>&1 || true)"
    docker rm -f "$name" >/dev/null 2>&1 || true
    return $rc
}

say "  合成扫描件（在镜像里生成：3 页纯图片、没有文字层）"
make_ocr_smoke_pdf "$img" "$REL/ocr-smoke-3p.pdf"

say "  文字页（在镜像里生成：1 页带文字层，够走快速路径的字符数）"
make_ocr_text_pdf "$img" "$REL/ocr-smoke-text.pdf" || die "生成冒烟用的文字页失败（上面是 docker 的输出）。重跑本步；仍不行就看看镜像里的 pymupdf"

say "  冒烟一：开关关着（生产上第一次换镜像就是这个状态）"
info "临时容器 ocr-rel-smoke-off …"
OFF_SMOKE="没过"
# 两项都要有：合成扫描件按本机识别出了关键词（engine=local）；文字页读的是文字层（source=text-layer）
if smoke_container ocr-rel-smoke-off local \
   && case "$SMOKE_OUT" in *"engine=local "*) true ;; *) false ;; esac \
   && case "$SMOKE_OUT" in *"source=text-layer "*) true ;; *) false ;; esac; then
    ok "$SMOKE_OUT"
    OFF_SMOKE="通过"
else
    die "开关关着时冒烟没过（合成扫描件要 engine=local，文字页要 source=text-layer）：${SMOKE_OUT}
容器日志的最后几行：
${SMOKE_LOG}"
fi

say "  冒烟二：开关打开（用开发密钥真调一次在线识别，3 页）"
ON_SMOKE="没做"
if [ "$SKIP_ONLINE" = 1 ]; then
    warn "按 --skip-online-smoke 跳过"
else
    key="$(grep -E '^DEEPSEEK_API_KEY=' "$WE/apps/api/.env" 2>/dev/null | tail -1 | cut -d= -f2- \
        | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^['\"]//" -e "s/['\"]\$//")"
    [ -n "$key" ] || die "$(tilde "$WE")/apps/api/.env 里没找到 DEEPSEEK_API_KEY，在线冒烟做不了（用 --skip-online-smoke 跳过）"
    tmpenv="$(umask 077; mktemp "$REL/.online-env.XXXXXX")"
    on_exit "rm -f '$tmpenv'"      # 这个临时文件里是密钥明文，中途出错也要删掉
    printf 'OCR_ONLINE_ENABLED=1\nDEEPSEEK_API_KEY=%s\n' "$key" >"$tmpenv"
    unset key
    info "临时容器 ocr-rel-smoke-on（密钥经临时环境文件传进去，验完即删）…"
    if smoke_container ocr-rel-smoke-on auto --env-file "$tmpenv" && case "$SMOKE_OUT" in *"engine=deepseek "*) true ;; *) false ;; esac; then
        ok "$SMOKE_OUT"
        ON_SMOKE="通过"
    else
        ON_SMOKE="没过（${SMOKE_OUT}）"
        warn "开关打开时冒烟没过：${SMOKE_OUT}"
        warn "  冒烟一已经过了，镜像本身没问题——多半是本机到在线识别端点的网络，或者密钥。容器日志的最后几行："
        printf '%s\n' "$SMOKE_LOG" | sed 's/^/    /'
    fi
    rm -f "$tmpenv"
fi
if ls "$REL"/.online-env.* >/dev/null 2>&1; then warn "临时环境文件没删干净（里面是密钥），手工删：$(tilde "$REL")/.online-env.*"; fi

say "  导出"
rm -f "$OCR_TAR"
docker save -o "$OCR_TAR" "$img"
chmod 644 "$OCR_TAR"
need_tar "$OCR_TAR" $((200 * 1024 * 1024))
[ "$(tar_label "$OCR_TAR" org.opencontainers.image.revision)" = "$RELEASE_COMMIT_FULL" ] \
    || die "识别镜像包里的来源标签不是本轮打包提交 ${RELEASE_COMMIT}——不是刚导出的包，重跑本步"
case " $(tar_repo_tags "$OCR_TAR" | tr '\n' ' ') " in *" ${img} "*) ;; *) die "识别镜像包里的标签不是 ${img}，后端机导入后找不到镜像。重跑本步" ;; esac
ok "识别镜像包：$(tilde "$OCR_TAR")，$(human_bytes "$(file_bytes "$OCR_TAR")")，冒烟（关/开）${OFF_SMOKE}/${ON_SMOKE}"
recheck_head "包"

# ── 4 清单、哈希、待发脚本 ───────────────────────────────────────────────────
say "清单与哈希"
( cd "$DEPLOY_DIR" && sha256sum "$(basename "$API_TAR")" "$(basename "$PORTAL_TAR")" "$(basename "$OCR_TAR")" >"$REL/SHA256SUMS" )
grep 'water-erp-api\.tar' "$REL/SHA256SUMS" >"$REL/SHA256SUMS.backend"
grep 'water-erp-ocr-' "$REL/SHA256SUMS" >>"$REL/SHA256SUMS.backend"
( cd "$REL" && sha256sum ocr-smoke-3p.pdf >>SHA256SUMS.backend )
grep 'water-erp-portal\.tar' "$REL/SHA256SUMS" >"$REL/SHA256SUMS.front"
cat >"$REL/manifest.txt" <<EOF
RELEASE_TS=${RELEASE_TS}
RELEASE_BRANCH=${RELEASE_BRANCH}
RELEASE_COMMIT=${RELEASE_COMMIT}
RELEASE_COMMIT_FULL=${RELEASE_COMMIT_FULL}
RELEASE_FP=${RELEASE_FP}
CI_CHECK=${CI_CHECK}
UNTRACKED_NOTE=${UNTRACKED_NOTE}
OCR_TAG=${OCR_TAG}
API_FP=${API_FP}
PORTAL_FP=${PORTAL_FP}
API_TAR=$(basename "$API_TAR")
PORTAL_TAR=$(basename "$PORTAL_TAR")
OCR_TAR=$(basename "$OCR_TAR")
OCR_SMOKE_OFF=${OFF_SMOKE}
OCR_SMOKE_ON=${ON_SMOKE}
OCR_UNITTEST=${OCR_UNITTEST_LINE}
EOF
mkdir -p "$REL/scripts"
rm -f "$REL"/scripts/*.sh
cp "$HERE/_lib.sh" "$HERE"/2[0-9]-be-*.sh "$HERE"/3[0-9]-fe-*.sh "$REL/scripts/"
chmod +x "$REL/scripts/"*.sh
[ -f "$HERE/README.md" ] && cp "$HERE/README.md" "$REL/README.md"
cat <<EOF

== 三个包都出好了
     接口包    $(tilde "$API_TAR")     $(human_bytes "$(file_bytes "$API_TAR")")   ${API_FP}
     门户包    $(tilde "$PORTAL_TAR")  $(human_bytes "$(file_bytes "$PORTAL_TAR")")   ${PORTAL_FP}
     识别镜像  $(tilde "$OCR_TAR")     $(human_bytes "$(file_bytes "$OCR_TAR")")   ${img}（来源 ${RELEASE_COMMIT}）
     冒烟      开关关：${OFF_SMOKE}；开关开：${ON_SMOKE}
     单测      ${OCR_UNITTEST_LINE}
     清单      $(tilde "$REL")/manifest.txt、SHA256SUMS{,.backend,.front}

下一步：bash $(tilde "$HERE")/12-pack-ship.sh
EOF
