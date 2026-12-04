#!/usr/bin/env bash
# 前端机（10.10.7.20）· 换门户（6 个门户共用一个镜像）
#
# 包着这台机器上原有的 /home/images/portal.sh 跑，不另起一套：
#   核对包完整、指纹和打包机记的一致（不导入镜像，直接从包里读）→ 确认机器上没有悬空镜像 →
#   把新包放到 portal.sh 要找的位置（旧包挪成 water-erp-portal.prev.tar 留作回退）→ 跑 portal.sh →
#   等门户容器健康 → 逐个核对容器里的代码指纹 → 逐个探活。
# 所有门户中断大约 1–3 分钟（停删 → 导入 → 起），接口不受影响。
#
# 用法：bash 30-fe-deploy.sh [--staging 目录] [--front-dir /home/images] [--dry-run] [--yes]
#   --dry-run  只做核对、列出现状，不动任何东西
#   --yes      不问「现在换？」
# 环境变量：FRONT_DIR（默认 /home/images，里面要有 docker-compose.portal-run.yml、portal.sh）
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

FRONT_DIR="${FRONT_DIR:-/home/images}"
STAGING="$HERE"; DRY=0; ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --staging) STAGING="${2:?--staging 后面要带目录}"; shift ;;
        --front-dir) FRONT_DIR="${2:?--front-dir 后面要带目录}"; shift ;;
        --dry-run) DRY=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
STAGING="$(cd "$STAGING" 2>/dev/null && pwd)" || die "进不了中转目录：$STAGING"
FRONT_DIR="$(cd "$FRONT_DIR" 2>/dev/null && pwd)" || die "进不了部署目录：$FRONT_DIR"
TAR="$STAGING/water-erp-portal.tar"
PORTAL_SERVICES=""      # 从编排文件读出来的门户服务名

say "1. 包完整吗（sha256，按打包机给的 SHA256SUMS.front）"
for c in docker docker-compose sha256sum tar; do need_cmd "$c"; done
( cd "$STAGING" && sha256sum -c SHA256SUMS.front ) || die "门户包缺失或者和打包机的不一样——拷贝中断了。
回打包机重拷：bash scripts/release/12-pack-ship.sh --only front"
ok "完整"

say "2. 指纹（不导入镜像，直接从包里读）"
want="$(mval "$STAGING/manifest.txt" RELEASE_COMMIT)"
want_fp="$(mval "$STAGING/manifest.txt" RELEASE_FP)"
[ -n "$want" ] && [ -n "$want_fp" ] || die "中转目录里没有 manifest.txt（或者缺字段）——它是打包机生成的，要和包放在一起"
got="$(portal_fp_of_tar "$TAR")" || die "门户包里读不到 repo/BUILD_SHA——包坏了，或者不是这套出包脚本出的"
[ "$got" = "$want_fp" ] || die "门户包的指纹是 ${got}，清单记的是 ${want_fp}——包和清单不是同一轮的"
ok "门户包出自提交 ${want}（${want_fp}），$(human_bytes "$(file_bytes "$TAR")")"

say "3. 现在的状态"
info "要换成：${want_fp}（全部门户）"
all_same=1
for s in $(list_portal_services); do
    p="${s#portal-}"
    st="$(docker inspect -f '{{.State.Status}}' "water-portal-$p" 2>/dev/null || echo 不存在)"
    fp="$(docker exec "water-portal-$p" cat /repo/BUILD_SHA 2>/dev/null | tr -d '\r\n')"
    if [ "$st" != running ]; then
        info "water-portal-${p}：${st}"
        all_same=0
    else
        info "water-portal-${p}：运行中，代码指纹 ${fp:-读不出}"
        [ "$fp" = "$want_fp" ] || all_same=0
    fi
done
if [ "$all_same" = 1 ]; then
    say "全部门户现在跑的已经是 ${want}、容器都在——不用换"
    exit 0
fi

if [ "$DRY" = 1 ]; then
    say "演练结束，什么都没动。去掉 --dry-run 再跑就是真的：由 ${FRONT_DIR}/portal.sh 停删并重建全部门户，中断 1–3 分钟"
    exit 0
fi
portal_deploy_tar "$TAR" "$STAGING/deploy-portal-$(date +%Y%m%d-%H%M%S).log" prev

cat <<NEXT

== 门户换好了：${want_fp}

  回退：  bash ${HERE}/39-fe-rollback.sh          （用 ${FRONT_DIR}/water-erp-portal.prev.tar，中断 1–3 分钟）
  最后：  在浏览器里把各个门户登录走一遍（供应商门户提交页、开评标端、专家端这次都有改动）
NEXT
