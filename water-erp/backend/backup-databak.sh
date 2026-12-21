#!/usr/bin/env bash
# 生产每日备份：把 MinIO 的全部桶、管理方私钥目录、接口容器的附件目录、部署配置各留一份到备份盘（缺省 /data-bak，生产 vdb）。
# 定时任务每天 04:10 跑一次（root 的 crontab：10 4 * * * /home/develop-back/backup-databak.sh >> /var/log/water-erp-backup.log 2>&1），
# 也可以手工跑。定时任务的 PATH 里没有 docker 也不要紧（见下面「约定」最后一条）。
#
#   backup-databak.sh [--dry-run] [--stdout]
#     --dry-run  只列出要执行的命令，不写任何东西（也不写日志文件）
#     --stdout   输出打到屏幕上；不给的话除开头两行外都进日志文件（缺省 /var/log/water-erp-backup.log）
#   退出码：0 成功，1 失败（失败时有一行「备份失败｜原因」）。
#
# 约定：
#   - 备份只增不删（mc mirror 不带 --remove、复制不删旧文件），源里删掉的文件在备份盘上留着。
#   - 数据盘、备份盘任一没挂上就不备份：不拿系统盘上的空目录当备份盘。
#   - MinIO 的账号、口令从 .env.backend 读，按变量名传给容器，不出现在命令行里。
#   - 同一时间只跑一轮。
#   - 私钥目录找不到就停（这一份丢了补不回来）；附件目录找不到就跳过，末行带出「没备份：附件目录」。
#   - 失败只记日志、退出码记 1，没有别的告警渠道——要看结果查日志末行。
#   - 定时任务给的 PATH 默认只有 /usr/bin:/bin，docker 不在里面（生产在 /usr/local/bin）：脚本自己把它的目录补进 PATH，
#     定时那一行不用另写 PATH，手工跑与定时跑是同一份命令。
#
# 自测：bash backend/backup-databak.selftest.sh（改过本文件之后跑一遍）。
# 设计：docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md
set -uo pipefail

DATA_DIR="${DATA_DIR:-/data}"                      # 数据盘：接口容器的附件目录在 $DATA_DIR/water-erp/api-uploads
BAK_DIR="${BAK_DIR:-/data-bak}"                    # 备份盘：各份备份在 $BAK_DIR/water-erp/ 下
APP_HOME="${APP_HOME:-/home/develop-back}"         # 部署目录：.env.backend、docker-compose.backend-run.yml、data/api-data（私钥目录）
MINIO_IMAGE="${MINIO_IMAGE:-minio/minio:latest}"   # 本机已有的 MinIO 镜像，里面有 mc
MINIO_URL="${MINIO_URL:-http://127.0.0.1:9000}"
LOG_FILE="${LOG_FILE:-/var/log/water-erp-backup.log}"
LOCK_FILE="${LOCK_FILE:-/var/lock/water-erp-backup.lock}"
DOCKER_BIN_DIR="${DOCKER_BIN_DIR:-/usr/local/bin}"  # docker 所在的目录，PATH 里没有它就补到最前（见下）
DRY=0
SKIPPED=""                                      # 这一轮跳过没备的目录（叫法），末行带出来

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"; }
die() { log "备份失败｜$1"; exit 1; }

# run <命令…>：真跑时执行；干跑时只列出命令（挤成一行）
run() {
    if [ "$DRY" = 1 ]; then log "[干跑] $(printf '%s' "$*" | tr -s '[:space:]' ' ')"; return 0; fi
    "$@"
}

# get_env <键> <env 文件>：取该键最后一行的值，去掉回车和首尾成对的单双引号
get_env() {
    local v
    v="$(sed -n "s/^$1=//p" "$2" | tail -n1 | tr -d '\r')"
    case "$v" in
        \"*\") v="${v#\"}"; v="${v%\"}" ;;
        \'*\') v="${v#\'}"; v="${v%\'}" ;;
    esac
    printf '%s\n' "$v"
}

nfiles() { if [ -d "$1" ]; then find "$1" -type f | wc -l; else echo 0; fi; }   # 目录下普通文件的个数

# ensure_mounted <挂载点> <叫法>：没挂上就停
ensure_mounted() { mountpoint -q "$1" || die "$2 没挂上"; }

# backup_minio：起一个一次性容器，用 mc 把 MinIO 上的全部桶镜像到备份盘；失败时返回非 0
#   凭据按变量名传给容器（-e 只写变量名，值取自本进程的环境），命令行里只有变量名
backup_minio() {
    run mkdir -p "$BAK_DIR/water-erp/minio" || return 1
    run docker run --rm --network host -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
        -v "$BAK_DIR/water-erp/minio:/backup" --entrypoint sh "$MINIO_IMAGE" -c '
    mc alias set src "'"$MINIO_URL"'" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null &&
    mc mirror --overwrite src /backup >/dev/null; rc=$?; mc alias rm src >/dev/null; exit $rc'
}

# copy_tree <叫法> <源目录> <目标目录> [必须]：增量复制，不删目标里已有的文件。
#   源目录不存在：带「必须」就停（这一份丢了补不回来，不能报成功）；不带就跳过并记一笔，末行带出「没备份：<叫法>」
copy_tree() {
    local name="$1" src="$2" dst="$3" must="${4:-}"
    if [ ! -d "$src" ]; then
        [ -z "$must" ] || die "${name}不存在（$src）"
        log "跳过｜$name：目录不存在（$src）"; SKIPPED="${SKIPPED:+$SKIPPED、}$name"; return 0
    fi
    run mkdir -p "$dst" || die "复制$name出错"
    run cp -au "$src/." "$dst/" || die "复制$name出错"
    log "$name｜备份盘上 $(nfiles "$dst") 个文件"
}

# copy_config：编排与 env 各留一份副本，每次覆盖；失败时返回非 0
copy_config() {
    run mkdir -p "$BAK_DIR/water-erp/config" || return 1
    run cp -p "$APP_HOME/docker-compose.backend-run.yml" "$APP_HOME/.env.backend" "$BAK_DIR/water-erp/config/" || return 1
}

main() {
    local TO_STDOUT=0 a ak sk head
    for a in "$@"; do
        case "$a" in
            --dry-run) DRY=1 ;;
            --stdout) TO_STDOUT=1 ;;
            *) printf '用法：%s [--dry-run] [--stdout]\n' "${0##*/}" >&2; die "不认识的参数「$a」" ;;
        esac
    done
    head="开始备份｜数据盘 $DATA_DIR｜备份盘 $BAK_DIR"
    [ "$DRY" = 0 ] || head="$head｜干跑：只列出要执行的命令，不写任何东西"
    log "$head"
    if [ "$TO_STDOUT" = 0 ] && [ "$DRY" = 0 ]; then
        log "日志写入 $LOG_FILE"
        exec >>"$LOG_FILE" 2>&1
    fi
    exec 9>"$LOCK_FILE" || die "打不开锁文件 $LOCK_FILE"     # 重定向打不开时 bash 不会自己退出，要在这里停
    flock -n 9 || die "上一轮备份还没结束"
    ensure_mounted "$DATA_DIR" "数据盘 $DATA_DIR"
    ensure_mounted "$BAK_DIR" "备份盘 $BAK_DIR"
    ak="$(get_env MINIO_ACCESS_KEY "$APP_HOME/.env.backend")"
    sk="$(get_env MINIO_SECRET_KEY "$APP_HOME/.env.backend")"
    if [ -z "$ak" ] || [ -z "$sk" ]; then die "读不到 MinIO 的账号或口令"; fi
    export MINIO_ACCESS_KEY="$ak" MINIO_SECRET_KEY="$sk"
    [ "$DRY" = 1 ] || command -v docker >/dev/null 2>&1 || die "找不到 docker 命令"
    backup_minio || die "MinIO 镜像出错"
    log "MinIO 镜像｜备份盘上 $(nfiles "$BAK_DIR/water-erp/minio") 个文件"
    copy_tree "私钥目录" "$APP_HOME/data/api-data" "$BAK_DIR/water-erp/api-data" 必须
    copy_tree "附件目录" "$DATA_DIR/water-erp/api-uploads" "$BAK_DIR/water-erp/api-uploads"
    copy_config || die "复制部署配置出错"
    log "备份完成｜MinIO 对象 $(nfiles "$BAK_DIR/water-erp/minio")｜附件文件 $(nfiles "$BAK_DIR/water-erp/api-uploads")｜耗时 $SECONDS 秒${SKIPPED:+｜没备份：$SKIPPED}"
}

# PATH 里还没有 docker 的目录就补到最前：定时任务的环境与手工登录不一样，这样两边的命令才一样
case ":$PATH:" in
    *":$DOCKER_BIN_DIR:"*) ;;
    *) PATH="$DOCKER_BIN_DIR${PATH:+:$PATH}" ;;
esac
export PATH

main "$@"
