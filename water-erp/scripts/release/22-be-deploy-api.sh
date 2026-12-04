#!/usr/bin/env bash
# 后端机（10.60.14.14）· 第 B2 步：换接口与分析进程
#
# 包着这台机器上原有的 /root/develop-back/backend.sh 跑，不另起一套：
#   把新包放到 backend.sh 要找的位置（旧包挪成 water-erp-api.prev.tar 留作回退）→
#   跑 backend.sh（停删旧容器 → 删旧镜像 → 导入 → 迁移[已跑过的话是空操作] → 起 api 与 ai-worker）→
#   等接口健康、核对容器里的代码指纹、看两个容器的日志。
# 接口中断大约 1–2 分钟。
#
# 用法：bash 22-be-deploy-api.sh [--staging 目录] [--yes]
# 环境变量：API_DIR（默认 /root/develop-back）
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

NEW="$STAGING/water-erp-api.tar"
CUR="$API_DIR/water-erp-api.tar"
PREV="$API_DIR/water-erp-api.prev.tar"
LOG="$STAGING/deploy-api-$(date +%Y%m%d-%H%M%S).log"

say "1. 核对"
for c in docker docker-compose; do need_cmd "$c"; done
[ -f "$API_DIR/backend.sh" ] || die "${API_DIR} 里没有 backend.sh——这个脚本只是包着它跑，不替代它"
[ -f "$API_DIR/docker-compose.backend-run.yml" ] || die "${API_DIR} 里没有 docker-compose.backend-run.yml"
[ -f "$API_DIR/.env.backend" ] || die "${API_DIR} 里没有 .env.backend"
( cd "$STAGING" && grep ' water-erp-api\.tar$' SHA256SUMS.backend | sha256sum -c - ) || die "接口包不完整或被动过——回打包机重拷（12-pack-ship.sh --only backend）"
want="$(mval "$STAGING/manifest.txt" RELEASE_COMMIT)"
want_fp="$(mval "$STAGING/manifest.txt" RELEASE_FP)"
[ -n "$want" ] && [ -n "$want_fp" ] || die "中转目录里没有 manifest.txt，或者缺字段"
got="$(api_fp_of_tar "$NEW")" || die "接口包里读不到 app/BUILD_SHA"
[ "$got" = "$want_fp" ] || die "接口包的指纹是 ${got}，清单记的是 ${want_fp}"
api_tar_tag_ok "$NEW" || die "接口包里没有带 ${API_IMAGE} 这个标签（包里的标签：$(tar_tags_text "$NEW")）。
backend.sh 导入之后按 ${API_IMAGE} 找镜像，找不到会去外网拉取、失败——停下来的时候接口已经停了。
回打包机重新出包"
ok "接口包完整，出自提交 ${want}（${want_fp}）"

run_fp="$(docker exec water-erp-be-api cat /app/BUILD_SHA 2>/dev/null || echo 取不到)"
if [ "$run_fp" = "$want_fp" ] && [ "$(docker inspect -f '{{.State.Status}}' water-erp-be-api 2>/dev/null)" = running ] \
   && [ "$(docker inspect -f '{{.Image}}' water-erp-be-ai-worker 2>/dev/null)" = "$(docker inspect -f '{{.Image}}' water-erp-be-api 2>/dev/null)" ]; then
    say "接口和分析进程现在跑的已经是 ${want}，用的是同一个镜像——不用换，退出"
    exit 0
fi

say "2. 把新包放到 backend.sh 要找的位置"
if [ -f "$CUR" ] && [ "$(sha256_of "$CUR")" != "$(sha256_of "$NEW")" ]; then
    mv -f "$CUR" "$PREV"
    ok "原来的包挪成 ${PREV#$API_DIR/}（指纹 $(api_fp_of_tar "$PREV" || echo 读不出)）——回退就用它：bash 29-be-rollback.sh api"
fi
cp "$NEW" "$CUR"
[ "$(sha256_of "$CUR")" = "$(sha256_of "$NEW")" ] || die "拷到 ${CUR} 之后哈希对不上，磁盘有问题？"
ok "${CUR#$API_DIR/} 已就位"

say "3. 换服务"
cat <<NOTE
接下来由 ${API_DIR}/backend.sh 执行：
  停并删掉接口与分析进程两个容器 → 删掉旧的 ${API_IMAGE} 镜像 → 导入新镜像
  → 跑数据库迁移（21 步跑过的话这里是空操作）→ 起接口与分析进程
接口中断大约 1–2 分钟，这段时间各门户登录、查询都会失败。
现在跑的版本：${run_fp}
要换成的版本：${want_fp}
NOTE
confirm "现在换？"
echo "backend.sh 的输出同时写在 ${LOG}"
( cd "$API_DIR" && bash ./backend.sh ) 2>&1 | tee "$LOG" || die "backend.sh 没跑完——接口此刻可能是停着的！先看上面的输出；要退回旧版本：
  bash ${HERE#$STAGING/}/29-be-rollback.sh api"

say "4. 等接口健康"
t_start
if wait_container water-erp-be-api 300 healthy; then
    ok "接口容器 healthy（等了 $(elapsed) 秒）"
else
    warn "接口容器 300 秒内没有 healthy，现在的状态：${LAST_STATE}"
    docker ps -a --filter name=water-erp-be --format '  {{.Names}}  {{.Image}}  {{.Status}}' | grep -v 'water-erp-be-ocr '
    show_logs water-erp-be-api 40
    die "接口没起来。回退：bash ${HERE#$STAGING/}/29-be-rollback.sh api"
fi

say "5. 核对"
got="$(docker exec water-erp-be-api cat /app/BUILD_SHA | tr -d '\r\n')"
[ "$got" = "$want_fp" ] || die "容器里跑的代码指纹是「${got}」，不是 ${want_fp}——换上去的不是这次的镜像。回退：bash ${HERE#$STAGING/}/29-be-rollback.sh api"
ok "接口容器里的代码指纹：${got}"
[ "$(docker inspect -f '{{.State.Status}}' water-erp-be-ai-worker 2>/dev/null)" = running ] || die "分析进程容器不在运行：
$(docker ps -a --filter name=water-erp-be-ai-worker --format '{{.Status}}')"
ok "分析进程容器在运行"
ai_img="$(docker inspect -f '{{.Image}}' water-erp-be-ai-worker)"
api_img="$(docker inspect -f '{{.Image}}' water-erp-be-api)"
[ "$ai_img" = "$api_img" ] || die "分析进程和接口用的不是同一个镜像（${ai_img:0:19} 与 ${api_img:0:19}）——分析进程会继续跑旧代码。
按生产机 backend.sh 注释里的办法两个一起重建：cd ${API_DIR} && docker-compose -f docker-compose.backend-run.yml up -d --force-recreate api ai-worker"
ok "接口与分析进程用的是同一个镜像"
sleep 8
if http_via water-erp-be-api node http://127.0.0.1:4001/api/health >/dev/null; then
    ok "容器里访问 /api/health 有应答"
else
    warn "容器里访问 /api/health 没应答——看下面的日志；容器状态是 healthy 的话多半是还在启动"
fi
echo
echo "接口日志的最后几行："
docker logs --tail 12 water-erp-be-api 2>&1 | sed 's/^/  /'
echo "分析进程日志的最后几行："
docker logs --tail 8 water-erp-be-ai-worker 2>&1 | sed 's/^/  /'
echo
if docker logs water-erp-be-api 2>&1 | grep -q 'Nest application successfully started'; then
    ok "接口日志里有启动成功的记录"
else
    warn "接口日志里还没看到「Nest application successfully started」，稍后用 docker logs water-erp-be-api 再看一眼"
fi
if docker logs water-erp-be-ai-worker 2>&1 | grep -q '已启动'; then
    ok "分析进程日志里有启动成功的记录"
else
    warn "分析进程日志里还没看到「已启动」，稍后用 docker logs water-erp-be-ai-worker 再看一眼"
fi
echo
cat <<NEXT

== 接口与分析进程换好了：${run_fp} → ${want_fp}

  出问题回退：  bash ${HERE#$STAGING/}/29-be-rollback.sh api
                用 ${PREV#$API_DIR/}，约 3 分钟。数据库迁移不回滚——这次的迁移只是加可空列，
                旧代码带着新表结构能跑。
  下一步：      bash ${HERE#$STAGING/}/23-be-deploy-ocr.sh      换识别镜像（在线开关先关着）
NEXT
