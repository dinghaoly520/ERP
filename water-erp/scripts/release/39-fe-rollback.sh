#!/usr/bin/env bash
# 前端机（10.10.7.20）· 回退：把门户换回原来的包
#
# 用法：bash 39-fe-rollback.sh [--tar 旧包] [--front-dir /home/images] [--yes]
#   --tar 旧包   默认用 /home/images/water-erp-portal.prev.tar——30-fe-deploy.sh 换包时挪开的那份
#                （它开头「原来的包挪成 …」那一行写着指纹）。回退过一次、或者要用更早的版本，就用 --tar 指定：
#                打包机 ~/桌面/生产包备份/ 里按 指纹.txt 挑一份，拷到这台机器。
#
# 做什么：读旧包的指纹（不导入镜像）→ 确认机器上没有悬空镜像 → 出问题的包挪成 water-erp-portal.failed.tar、
#        旧包放到 portal.sh 要找的位置 → 跑 portal.sh → 等门户容器健康 → 逐个核对容器里的代码指纹 → 逐个探活。
# 所有门户中断大约 1–3 分钟，接口不用动。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

FRONT_DIR="${FRONT_DIR:-/home/images}"
TAR=""; ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --tar) TAR="${2:?--tar 后面要带文件}"; shift ;;
        --front-dir) FRONT_DIR="${2:?--front-dir 后面要带目录}"; shift ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
FRONT_DIR="$(cd "$FRONT_DIR" 2>/dev/null && pwd)" || die "进不了部署目录：$FRONT_DIR"
need_cmd docker; need_cmd docker-compose "（portal.sh 用的是这个命令）"

old="${TAR:-$FRONT_DIR/water-erp-portal.prev.tar}"
[ -f "$old" ] || die "找不到回退用的旧包 ${old}。30-fe-deploy.sh 没有可挪的旧包，或者已经回退过一次——
用 --tar 指定一份：打包机 ~/桌面/生产包备份/ 里按 指纹.txt 挑，拷到这台机器"
fp="$(portal_fp_of_tar "$old")" || die "旧包 ${old} 里读不出 repo/BUILD_SHA——包坏了（截断？）"
say "回退门户"
info "回退到：${fp}（${old#$FRONT_DIR/}）"
all_same=1
for s in $(list_portal_services); do
    p="${s#portal-}"
    st="$(docker inspect -f '{{.State.Status}}' "water-portal-$p" 2>/dev/null || echo 不存在)"
    cur="$(docker exec "water-portal-$p" cat /repo/BUILD_SHA 2>/dev/null | tr -d '\r\n')"
    if [ "$st" != running ]; then
        info "water-portal-${p}：${st}"; all_same=0
    else
        info "water-portal-${p}：运行中，代码指纹 ${cur:-读不出}"
        [ "$cur" = "$fp" ] || all_same=0
    fi
done
if [ "$all_same" = 1 ]; then
    say "全部门户现在跑的已经是 ${fp}，不用回退（要强制重建门户容器：cd ${FRONT_DIR} && ./portal.sh）"
    exit 0
fi
portal_deploy_tar "$old" "${HERE}/rollback-portal-$(date +%Y%m%d-%H%M%S).log" failed

cat <<NEXT

== 全部门户已回退：${PORTAL_DEPLOYED_FP}

  再换回新版本：  cd /home/images/release-<提交> && bash 30-fe-deploy.sh      （新包还在中转目录里）
NEXT
