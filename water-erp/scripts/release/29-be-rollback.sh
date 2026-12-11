#!/usr/bin/env bash
# 后端机（10.60.14.14）· 回退：接口与分析进程（api），或者识别镜像（ocr）
#
# 用法：bash 29-be-rollback.sh api [--tar 旧包] [--yes]
#       bash 29-be-rollback.sh ocr [--to 旧标签] [--tar 旧镜像包] [--ocr-dir /root/ocr] [--compose 文件] [--yes]
#
#   api   默认用 /root/develop-back/water-erp-api.prev.tar——22 步换包时挪开的那份（22 步开头「挪成 …prev.tar」
#         那一行写着它的指纹）。找不到、或者要用更早的版本，就用 --tar 指定旧包：打包机的 ~/桌面/生产包备份/
#         里按指纹.txt 挑一份，拷到这台机器。
#         做法：放进 backend.sh 要找的位置，跑 backend.sh（停删 → 导入 → 迁移 → 起）。
#         数据库迁移不回滚——这次的迁移只是加可空列，旧代码带着新表结构能跑；以后的发布带了别的迁移时，回退前先问开发。
#   ocr   默认 --to 取 /root/ocr/.release-prev-tag 里记的旧标签（23 步换镜像时记下的）；没有这个文件就停下，得用 --to 指定（不猜 1.3.0——这台机器上第一个镜像未必是它）。
#         旧镜像得还在本机（23 步不删旧镜像）；不在就用 --tar 指定旧镜像包，先导入。
#         编排里挂 .env.ocr 的那两行留着不动——旧镜像不认这几个变量，没有影响。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

API_DIR="${API_DIR:-/root/develop-back}"
OCR_DIR="${OCR_DIR:-/root/ocr}"
COMPOSE="docker-compose.ocr-bundled.yml"
TAR=""; TAG=""; ASSUME_YES=0; TAGGED=""
MODE="${1:-}"
case "$MODE" in
    api|ocr) shift ;;
    '') die "要指明回退哪一个：api（接口与分析进程）或 ocr（识别镜像）。--help 看用法" ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "不认识的回退对象：$MODE（只认 api 或 ocr）" ;;
esac
while [ $# -gt 0 ]; do
    case "$1" in
        --tar) TAR="${2:?--tar 后面要带文件}"; shift ;;
        --to) TAG="${2:?--to 后面要带标签}"; shift ;;
        --ocr-dir) OCR_DIR="${2:?--ocr-dir 后面要带目录}"; shift ;;
        --compose) COMPOSE="${2:?--compose 后面要带文件}"; shift ;;
        --yes|-y) ASSUME_YES=1 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
need_cmd docker

if [ "$MODE" = api ]; then
    # ══ 接口与分析进程 ═════════════════════════════════════════════════════════
    API_DIR="$(cd "$API_DIR" 2>/dev/null && pwd)" || die "进不了部署目录：$API_DIR"
    need_cmd docker-compose
    [ -f "$API_DIR/backend.sh" ] || die "${API_DIR} 里没有 backend.sh"
    old="${TAR:-$API_DIR/water-erp-api.prev.tar}"
    [ -f "$old" ] || die "找不到回退用的旧包 ${old}。22 步没有可挪的旧包，或者已经回退过一次——
用 --tar 指定一份：打包机 ~/桌面/生产包备份/ 里按 指纹.txt 挑，拷到这台机器"
    fp="$(api_fp_of_tar "$old")" || die "旧包 ${old} 里读不出 app/BUILD_SHA——包坏了"
    run_fp="$(docker exec water-erp-be-api cat /app/BUILD_SHA 2>/dev/null || echo 取不到)"
    info "现在跑的：${run_fp}"
    info "回退到：  ${fp}（$(basename "$old")）"
    if [ "$fp" = "$run_fp" ] && [ "$(docker inspect -f '{{.State.Status}}' water-erp-be-api 2>/dev/null)" = running ]; then
        say "现在跑的已经是 ${fp}，不用回退"
        exit 0
    fi
    # backend.sh 导入之后按标签名找镜像。包里没带这个标签的（按镜像 ID 导出的包、别的项目拷来的包），
    # 先导入、打上标签、重新导出成带标签的包——不然 backend.sh 走到最后一步会去外网拉取、失败，接口停在半路
    if ! api_tar_tag_ok "$old"; then
        warn "回退包里没有带 ${API_IMAGE} 这个标签（包里的标签：$(tar_tags_text "$old")）。
backend.sh 导入之后按这个标签名找镜像，找不到会去外网拉取、失败。先把这份包转成带标签的：
导入 → 打上标签 → 重新导出（1.3 GB 上下，约 1–2 分钟）"
        confirm "继续？"
        out="$(docker load -i "$old")"
        id="$(printf '%s\n' "$out" | sed -n 's/^Loaded image ID: //p' | head -1)"
        [ -n "$id" ] || die "导入回退包之后没拿到镜像 ID。docker load 的输出：
${out}"
        cur_id="$(docker inspect -f '{{.Image}}' water-erp-be-api 2>/dev/null || true)"    # 现在在跑的镜像
        docker tag "$id" "$API_IMAGE"
        tagged="${old%.tar}.tagged.tar"
        docker save -o "$tagged" "$API_IMAGE"
        [ -z "$cur_id" ] || docker tag "$cur_id" "$API_IMAGE"       # 标签还给在跑的镜像，在被换掉之前保持原样
        docker rmi "$id" >/dev/null 2>&1 || true                    # 刚导入的那份删掉，backend.sh 会从带标签的包重新导入
        old="$tagged"; TAGGED="$tagged"
        ok "转好了：${tagged}"
    fi
    confirm "把接口与分析进程回退到 ${fp}？接口中断 1–3 分钟。数据库迁移不回滚——这次的迁移只是加可空列，旧代码带着新表结构能跑"
    cur="$API_DIR/water-erp-api.tar"
    old_sha="$(sha256_of "$old")"
    if [ -f "$cur" ] && [ "$(sha256_of "$cur")" != "$old_sha" ]; then
        mv -f "$cur" "$API_DIR/water-erp-api.failed.tar"
        info "出问题的包挪成 water-erp-api.failed.tar（留作分析；确认不要了可以删）"
    fi
    [ -f "$cur" ] && [ "$(sha256_of "$cur")" = "$old_sha" ] || cp "$old" "$cur"
    LOG="${HERE}/rollback-api-$(date +%Y%m%d-%H%M%S).log"
    echo "backend.sh 的输出同时写在 ${LOG}"
    ( cd "$API_DIR" && bash ./backend.sh ) 2>&1 | tee "$LOG" \
        || die "backend.sh 没跑完——接口此刻可能是停着的！看上面的输出，完整记录在 ${LOG}"
    t_start
    wait_container water-erp-be-api 300 healthy || die "接口容器 300 秒内没有 healthy（${LAST_STATE}）：
$(docker ps -a --filter name=water-erp-be --format '  {{.Names}}  {{.Status}}' | grep -v 'water-erp-be-ocr ')
$(docker logs --tail 20 water-erp-be-api 2>&1 | sed 's/^/  /')"
    got="$(docker exec water-erp-be-api cat /app/BUILD_SHA | tr -d '\r\n')"
    [ "$got" = "$fp" ] || die "容器里跑的代码指纹是「${got}」，不是 ${fp}——回退没换到预期的镜像"
    [ "$(docker inspect -f '{{.Image}}' water-erp-be-ai-worker)" = "$(docker inspect -f '{{.Image}}' water-erp-be-api)" ] \
        || die "分析进程和接口用的不是同一个镜像——两个一起重建：cd ${API_DIR} && docker-compose -f docker-compose.backend-run.yml up -d --force-recreate api ai-worker"
    say "接口与分析进程已回退：${run_fp} → ${got}（等了 $(elapsed) 秒）"
    [ -z "$TAGGED" ] || info "回退包转成了带标签的 ${TAGGED#$API_DIR/}；原来那份没有标签的和它内容一样，确认不要了可以删一份"
    exit 0
fi

# ══ 识别镜像 ═══════════════════════════════════════════════════════════════════
OCR_DIR="$(cd "$OCR_DIR" 2>/dev/null && pwd)" || die "进不了识别服务的目录：$OCR_DIR"
detect_compose 2
NAME="water-erp-be-ocr"
[ -n "$TAG" ] || { [ -f "$OCR_DIR/.release-prev-tag" ] && TAG="$(tail -1 "$OCR_DIR/.release-prev-tag")"; }
TAG="${TAG#water-erp-ocr:}"      # 记录里存的是完整镜像名，--to 也可能给成完整镜像名
if [ -z "$TAG" ]; then
    die "不知道该退到哪个标签：--to 没给，${OCR_DIR}/.release-prev-tag 也没有（23 步换镜像时会写它，没有多半是从没在这台机器上换过）。
看一眼 docker images water-erp-ocr 挑一个旧标签（23 步不删旧镜像，旧的多半还在），--to <标签> 给出来再跑"
fi
IMAGE="water-erp-ocr:${TAG}"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    [ -n "$TAR" ] || die "本机没有旧镜像 ${IMAGE}（23 步不删旧镜像，没有的话是被清掉了）。用 --tar 指定旧镜像包（先拷到这台机器）"
    info "导入 ${TAR}"
    docker load -i "$TAR"
fi
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "本机还是没有 ${IMAGE}——--tar 给的包里没有这个标签"
cur="$(docker inspect -f '{{.Config.Image}}' "$NAME" 2>/dev/null || true)"
info "现在识别容器用的镜像：${cur:-无}"
info "回退到：              ${IMAGE}"
if [ "$cur" = "$IMAGE" ]; then
    say "识别服务现在用的已经是 ${IMAGE}，不用回退"
    exit 0
fi
confirm "把识别服务回退到 ${IMAGE}？中断不到 1 分钟。接口不用动"
LOG="${HERE}/rollback-ocr-$(date +%Y%m%d-%H%M%S).log"
ocr_swap_tag "$TAG" "$LOG" 0 1 1        # 最后一个 1：回退不改「上一个版本」的记录，再跑一次就是「已经是了」
health="$(http_via "$NAME" python http://127.0.0.1:8100/health || true)"
state="$(json_online_enabled "$health")"
info "回退后 /health 里的 online 段：$([ -n "$state" ] && echo "enabled=${state}" || echo "没有（旧镜像不带在线识别代码）")"
if [ "$state" = true ]; then
    warn "回退到的这个镜像带着在线识别、而且开关是开着的。想关掉：bash ${HERE}/24-be-ocr-online.sh --off"
fi
say "识别服务已回退：${cur:-无} → ${IMAGE}"
