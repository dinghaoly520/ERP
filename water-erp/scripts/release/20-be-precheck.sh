#!/usr/bin/env bash
# 后端机（10.60.14.14）· 第 A 步：只读预检，并把现在的运行状态记下来
#
# 做什么：什么都不改——
#   核对中转目录里的包完整（sha256）、指纹和打包机记的一致（不导入镜像，直接从包里读）；
#   看本机的 docker、compose、磁盘够不够；
#   把现跑的接口容器、识别容器的状态和指纹写进中转目录的 notes-<时间>.txt（回退时对照用）。
#
# 用法：bash 20-be-precheck.sh [--staging 目录]
#   --staging 目录  放包的中转目录，默认取本脚本所在目录
# 环境变量：API_DIR（默认 /root/develop-back）OCR_DIR（默认 /root/ocr）
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

API_DIR="${API_DIR:-/root/develop-back}"
OCR_DIR="${OCR_DIR:-/root/ocr}"
STAGING="$HERE"
while [ $# -gt 0 ]; do
    case "$1" in
        --staging) STAGING="${2:?--staging 后面要带目录}"; shift ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
STAGING="$(cd "$STAGING" 2>/dev/null && pwd)" || die "进不了中转目录：$STAGING"

say "1. 包完整吗（sha256，按打包机给的 SHA256SUMS.backend）"
for c in docker sha256sum tar; do need_cmd "$c"; done
( cd "$STAGING" && sha256sum -c SHA256SUMS.backend ) || die "有文件缺失或和打包机的不一样——拷贝中断了。
回打包机重拷：bash scripts/release/12-pack-ship.sh --only backend"
ok "接口包、识别镜像包、合成扫描件都完整"

say "2. 包里的指纹（不导入镜像，直接从包里读）"
MAN="$STAGING/manifest.txt"
[ -f "$MAN" ] || die "中转目录里没有 manifest.txt——它是打包机生成的，要和包放在一起"
want="$(mval "$MAN" RELEASE_COMMIT)"; want_full="$(mval "$MAN" RELEASE_COMMIT_FULL)"
want_fp="$(mval "$MAN" RELEASE_FP)"; tag="$(mval "$MAN" OCR_TAG)"
[ -n "$want" ] && [ -n "$want_full" ] && [ -n "$want_fp" ] && [ -n "$tag" ] || die "manifest.txt 里缺字段"
OCR_TAR="$STAGING/water-erp-ocr-${tag}.tar"
[ -f "$OCR_TAR" ] || die "中转目录里没有 ${OCR_TAR#$STAGING/}"
got="$(api_fp_of_tar "$STAGING/water-erp-api.tar")" || die "接口包里读不到 app/BUILD_SHA——包坏了，或者不是这套出包脚本出的"
[ "$got" = "$want_fp" ] || die "接口包的指纹是 ${got}，清单记的是 ${want_fp}——包和清单不是同一轮的"
got="$(tar_label "$OCR_TAR" org.opencontainers.image.revision || true)"
[ "$got" = "$want_full" ] || die "识别镜像包的来源标签是「${got:-没有}」，清单记的是 ${want}——包和清单不是同一轮的"
ok "接口包、识别镜像包都出自提交 ${want}（${want_fp}）"

say "3. docker、compose"
docker info >/dev/null 2>&1 || die "docker 守护进程连不上"
need_cmd docker-compose "（这台机器上的 backend.sh 用的是 docker-compose 命令）"
info "docker-compose：$(docker-compose version --short 2>/dev/null || echo 版本不详)"
detect_compose 2   # 识别服务现在那个容器是 compose 2.24 建的，换它的编排要用 v2

say "4. 磁盘"
need=$(( ($(file_bytes "$STAGING/water-erp-api.tar") + $(file_bytes "$OCR_TAR")) * 5 / 2 ))
free="$(free_bytes "$API_DIR")"
[ "$free" -ge "$need" ] || die "${API_DIR} 所在磁盘只剩 $(human_bytes "$free")，这次要 $(human_bytes "$need") 以上"
droot="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
free="$(free_bytes "$droot")"
[ "$free" -ge "$need" ] || die "docker 数据目录 ${droot} 所在磁盘只剩 $(human_bytes "$free")，这次要 $(human_bytes "$need") 以上（导入两个镜像、旧镜像先留着回退）"
ok "部署目录与 docker 数据目录都够（各要 $(human_bytes "$need")）"

say "5. 记下现在的运行状态"
NOTES="$STAGING/notes-$(date +%Y%m%d-%H%M%S).txt"
run_fp="$(docker exec water-erp-be-api cat /app/BUILD_SHA 2>/dev/null || echo 取不到)"
run_img="$(docker inspect -f '{{.Image}}' water-erp-be-api 2>/dev/null || true)"; run_img="${run_img:-取不到}"
read_ocr_labels water-erp-be-ocr
ocr_img="$(docker inspect -f '{{.Config.Image}}' water-erp-be-ocr 2>/dev/null || true)"; ocr_img="${ocr_img:-取不到}"
ocr_health="$(http_via water-erp-be-ocr python http://127.0.0.1:8100/health || true)"
ocr_online="$(json_online_enabled "$ocr_health")"
cur_tar_fp="（${API_DIR} 下没有旧包）"
if [ -f "$API_DIR/water-erp-api.tar" ]; then
    cur_tar_fp="$(api_fp_of_tar "$API_DIR/water-erp-api.tar" 2>/dev/null || echo 读不出指纹)"
    api_tar_tag_ok "$API_DIR/water-erp-api.tar" || cur_tar_fp="${cur_tar_fp}——包里没有带 ${API_IMAGE} 标签（29 步回退时会先转成带标签的包）"
fi
{
    echo "后端机 $(hostname) · $(date '+%F %T') · 预检时记下的状态（回退时对照）"
    echo
    echo "【接口与分析进程】"
    { docker ps -a --filter name=water-erp-be --format '  {{.Names}}  {{.Image}}  {{.Status}}' 2>/dev/null | grep -v 'water-erp-be-ocr ' || echo "  （没有接口与分析进程的容器）"; }
    echo "  接口容器里的代码指纹：${run_fp}"
    echo "  接口容器用的镜像：${run_img}"
    echo "  标签 ${API_IMAGE} 现在指向：$(docker image inspect -f '{{.Id}}' "${API_IMAGE}" 2>/dev/null || echo 没有这个标签)"
    echo "  ${API_DIR}/water-erp-api.tar 的指纹：${cur_tar_fp}"
    echo
    echo "【识别服务】"
    echo "  容器：$(docker ps -a --filter name=water-erp-be-ocr --format '{{.Image}}  {{.Status}}' 2>/dev/null)"
    echo "  镜像：${ocr_img}"
    echo "  compose 项目=${OCR_LABEL_PROJECT:-（没有 compose 标签）} 服务=${OCR_LABEL_SVC:-无} 工作目录=${OCR_LABEL_WORKDIR:-无}"
    echo "  compose 编排=${OCR_LABEL_CONFIG:-无} 插值文件=${OCR_LABEL_ENVFILE:-无}"
    echo "  /health 里的 online 段：$([ "$ocr_online" = "" ] && echo 没有（不带在线识别代码的旧镜像） || echo "enabled=${ocr_online}")"
    echo "  容器环境变量名：$(container_env_names water-erp-be-ocr 2>/dev/null | tr '\n' ' ')"
    echo "  ${OCR_DIR} 下的编排文件：$(ls "${OCR_DIR}"/*.yml "${OCR_DIR}"/*.yaml 2>/dev/null | tr '\n' ' ')"
    echo "  ${OCR_DIR}/.env.ocr：$([ -f "${OCR_DIR}/.env.ocr" ] && echo 有 || echo 没有)"
    echo "  本机的识别镜像："
    docker images water-erp-ocr --format '{{.Repository}}:{{.Tag}}  {{.ID}}  {{.Size}}  {{.CreatedSince}}' 2>/dev/null | sed 's/^/    /' || true
    echo
    echo "【这次要上的】"
    echo "  接口与分析进程：${want}（${want_fp}）"
    echo "  识别镜像：water-erp-ocr:${tag}"
} >"$NOTES" 2>&1
cat "$NOTES"
echo
if [ "$run_fp" = "$want_fp" ]; then
    warn "接口现在跑的已经是 ${want}——接口不用再换（跳过 21、22 步），只换识别镜像"
else
    ok "接口现在跑 ${run_fp}，这次换成 ${want}"
fi
[ "$ocr_img" != "water-erp-ocr:${tag}" ] || warn "识别容器现在用的已经是 water-erp-ocr:${tag}——确认这个标签在本机确实指向新导入的镜像（23 步会核对来源标签）"
ok "状态已记在 ${NOTES}"

say "预检通过。下一步：bash ${HERE#$STAGING/}/21-be-migrate.sh（只导入镜像并跑迁移，旧服务不停）"
