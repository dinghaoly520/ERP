#!/usr/bin/env bash
# 后端机（10.60.14.14）· 第 B1 步（可选，建议做）：只导入接口镜像并跑数据库迁移，旧服务不停
#
# 为什么单独跑一遍：迁移真有问题的话，在停旧服务之前就暴露出来，接口不中断；
# 后面 22 步换服务时生产机上的 backend.sh 还会再跑一遍迁移，那时是空操作。
# 这一步不改任何在跑的容器。
#
# 用法：bash 21-be-migrate.sh [--staging 目录] [--yes]
# 环境变量：API_DIR（默认 /root/develop-back，里面要有 docker-compose.backend-run.yml 与 .env.backend）
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

API_DIR="${API_DIR:-/root/develop-back}"
STAGING="$HERE"; ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --staging) STAGING="${2:?--staging 后面要带目录}"; shift ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
STAGING="$(cd "$STAGING" 2>/dev/null && pwd)" || die "进不了中转目录：$STAGING"
API_DIR="$(cd "$API_DIR" 2>/dev/null && pwd)" || die "进不了部署目录：$API_DIR"

TAR="$STAGING/water-erp-api.tar"
# 导入后镜像挂的是包里带的标签；必须是 backend.sh 要找的那一个
api_tar_tag_ok "$TAR" || die "接口包里没有带 ${API_IMAGE} 这个标签（包里的标签：$(tar_tags_text "$TAR")）。
生产机的 backend.sh 导入之后按 ${API_IMAGE} 找镜像，找不到会去外网拉取、失败。回打包机重新出包"
IMAGE="$API_IMAGE"
say "1. 核对"
need_cmd docker; need_cmd docker-compose
[ -f "$API_DIR/docker-compose.backend-run.yml" ] || die "${API_DIR} 里没有 docker-compose.backend-run.yml"
[ -f "$API_DIR/.env.backend" ] || die "${API_DIR} 里没有 .env.backend"
( cd "$STAGING" && grep ' water-erp-api\.tar$' SHA256SUMS.backend | sha256sum -c - ) || die "接口包不完整或被动过——回打包机重拷（12-pack-ship.sh --only backend）"
want_fp="$(mval "$STAGING/manifest.txt" RELEASE_FP)"
got="$(api_fp_of_tar "$TAR")" || die "接口包里读不到 app/BUILD_SHA"
[ "$got" = "$want_fp" ] || die "接口包的指纹是 ${got}，清单记的是 ${want_fp}"
ok "接口包完整，指纹 ${got}"

say "2. 导入镜像（旧容器照常在跑，不受影响）"
docker load -i "$TAR"
got="$(docker run --rm --entrypoint sh "$IMAGE" -c 'cat /app/BUILD_SHA' | tr -d '\r\n')"
[ "$got" = "$want_fp" ] || die "导入后 ${IMAGE} 里的指纹是「${got}」，不是 ${want_fp}——这台机器上的 ${IMAGE} 不是刚导入的那个，停下来查"
ok "镜像 ${IMAGE} 现在是 ${got}"

say "3. 数据库迁移"
confirm "现在跑迁移？按清单这次应该只有几条「加可空列」的迁移。在跑的接口不受影响（旧代码带着新表结构跑）。"
LOG="$STAGING/migrate-$(date +%Y%m%d-%H%M%S).log"
echo "迁移输出同时写在 ${LOG}"
( cd "$API_DIR" && docker rm -f water-erp-be-migrate >/dev/null 2>&1
  docker-compose -f docker-compose.backend-run.yml --profile tools run --rm migrate ) 2>&1 | tee "$LOG" \
    || die "迁移没有成功。旧服务没动，照常在跑——把上面的输出和 ${LOG} 发给开发，先别做 22 步。"

echo
ok "迁移完成。日志里和迁移有关的行："
grep -iE 'applic|pending|migration|no pending|already' "$LOG" | sed 's/^/     /' || info "     （日志里没有匹配的行，完整输出见 ${LOG}）"
echo
cat <<NEXT
接下来：bash ${HERE#$STAGING/}/22-be-deploy-api.sh（换接口与分析进程，接口中断 1–2 分钟）
NEXT
