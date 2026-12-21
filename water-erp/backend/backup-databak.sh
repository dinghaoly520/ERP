#!/usr/bin/env bash
# 生产每日备份：把 MinIO 的全部桶、管理方私钥目录、接口容器的附件目录、部署配置各留一份到备份盘（缺省 /data-bak，生产 vdb）。
# 定时任务每天 04:10 跑一次（root 的 crontab：10 4 * * * /home/develop-back/backup-databak.sh >> /var/log/water-erp-backup.log 2>&1），
# 也可以手工跑。定时任务的 PATH 里没有 docker 也不要紧（见下面「约定」最后一条）。
#
#   backup-databak.sh [--dry-run] [--stdout] [--test-alert]
#     --dry-run     只列出要执行的命令，什么都不落盘（不写结果文件、不建锁文件、不写日志）
#     --stdout      输出打到屏幕上；不给的话除开头两行外都进日志文件（缺省 /var/log/water-erp-backup.log）
#     --test-alert  不跑备份，只写一份「失败」的结果文件——发版后用它确认告警这条路是通的（见下「结果文件」）
#   退出码：0 成功，1 失败（失败时有一行「备份失败｜原因」）。
#
# 结果文件（接口据此给管理员发站内通知；手册 Task 8）：
#   每次真跑备份都写一份 $STATUS_DIR/last-run（缺省 /var/lib/water-erp-backup，在系统盘上——备份盘没挂上时也要写得了）。
#   键=值一行一个：VERSION / STATUS=RUNNING|OK|FAILED / STARTED_AT、FINISHED_AT（世界时）/ REASON（失败才有）/
#   成功时的 MINIO_OBJECTS、ATTACHMENT_FILES、SECONDS。先写临时文件再改名，接口不会读到半截的；
#   写不进去只记一句，不影响备份和退出码。干跑不写。
#   目录恒 755、文件恒 644（不看这一轮的 umask）：接口容器里的进程不是 root，靠这两位的读权限读它。
#   接口每 5 分钟读一次：失败、超 6 小时没跑完、超 26 小时没有新的备份，给管理员发站内待办；之后的备份成功后自动办结。
#
# 约定：
#   - 备份只增不删（mc mirror 不带 --remove、复制不删旧文件），源里删掉的文件在备份盘上留着。
#   - 附件与私钥两个目录每轮整份重拷：上一轮拷了一半的文件（断电、被杀、盘写满时留下）这一轮补全。
#   - 数据盘、备份盘任一没挂上就不备份：不拿系统盘上的空目录当备份盘。
#   - MinIO 的账号、口令从 .env.backend 读，按变量名传给容器，不出现在命令行里。
#   - 同一时间只跑一轮。
#   - 私钥目录找不到就停（这一份丢了补不回来）；附件目录找不到就跳过，末行带出「没备份：附件目录」。
#   - 失败记日志、退出码记 1，并写进结果文件——接口读到就给管理员发站内通知。日志文件写不进也照常备份（没日志比没备份好）。
#   - 定时任务给的 PATH 默认只有 /usr/bin:/bin，docker 不在里面（生产在 /usr/local/bin）：脚本自己把它的目录补进 PATH，
#     定时那一行不用另写 PATH，手工跑与定时跑是同一份命令。
#
# 自测：bash backend/backup-databak.selftest.sh（改过本文件之后跑一遍）。
# 设计：docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md、
#       docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md
set -uo pipefail

DATA_DIR="${DATA_DIR:-/data}"                      # 数据盘：接口容器的附件目录在 $DATA_DIR/water-erp/api-uploads
BAK_DIR="${BAK_DIR:-/data-bak}"                    # 备份盘：各份备份在 $BAK_DIR/water-erp/ 下
APP_HOME="${APP_HOME:-/home/develop-back}"         # 部署目录：.env.backend、docker-compose.backend-run.yml、data/api-data（私钥目录）
MINIO_IMAGE="${MINIO_IMAGE:-minio/minio:latest}"   # 本机已有的 MinIO 镜像，里面有 mc
MINIO_URL="${MINIO_URL:-http://127.0.0.1:9000}"
LOG_FILE="${LOG_FILE:-/var/log/water-erp-backup.log}"
LOCK_FILE="${LOCK_FILE:-/var/lock/water-erp-backup.lock}"
STATUS_DIR="${STATUS_DIR:-/var/lib/water-erp-backup}"   # 结果文件 last-run 所在的目录（系统盘；接口容器只读挂进去）
DOCKER_BIN_DIR="${DOCKER_BIN_DIR:-/usr/local/bin}"  # docker 所在的目录，PATH 里没有它就补到最前（见下）
DRY=0
TEST_ALERT=0
STARTED_AT=""                                    # 这一轮开始的时刻（世界时）；参数没解析完之前是空的，这时不写结果文件
N_MINIO=0                                        # 末行与结果文件里的数量
N_ATT=0
SKIPPED=""                                       # 这一轮跳过没备的目录（叫法），末行带出来

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"; }
die() { log "备份失败｜$1"; write_status FAILED "$1"; exit 1; }
utc_now() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

# write_status <RUNNING|OK|FAILED> [原因]：写结果文件。先写临时文件再改名；写不进去只记一句，不影响备份和退出码
#   （告警不能反过来把一次成功的备份变成失败的）。干跑、或者这一轮还没开始计时（参数不对）时不写。
write_status() {
    local tmp
    { [ "$DRY" = 0 ] && [ -n "$STARTED_AT" ]; } || return 0
    if ! mkdir -p "$STATUS_DIR" 2>/dev/null; then log "结果文件没写成：建不了目录 $STATUS_DIR"; return 0; fi
    chmod 755 "$STATUS_DIR" 2>/dev/null || true     # 接口容器里的进程不是 root：目录要进得去，不看这一轮的 umask
    tmp="$STATUS_DIR/.last-run.tmp.$$"
    {
        printf 'VERSION=1\nSTATUS=%s\nSTARTED_AT=%s\n' "$1" "$STARTED_AT"
        if [ "$1" != RUNNING ]; then printf 'FINISHED_AT=%s\n' "$(utc_now)"; fi
        if [ -n "${2:-}" ]; then printf 'REASON=%s\n' "$(printf '%s' "$2" | tr -s '\r\n' '  ')"; fi
        if [ "$1" = OK ]; then
            printf 'MINIO_OBJECTS=%s\nATTACHMENT_FILES=%s\nSECONDS=%s\n' "$N_MINIO" "$N_ATT" "$SECONDS"
        fi
        :     # 命令组以这句收尾：「没有原因」那一行不会让整组的退出码变成非 0
    } >"$tmp" 2>/dev/null || { rm -f "$tmp"; log "结果文件没写成（目录 $STATUS_DIR）"; return 0; }
    if ! mv -f "$tmp" "$STATUS_DIR/last-run" 2>/dev/null; then
        rm -f "$tmp"; log "结果文件没写成（目录 $STATUS_DIR）"; return 0
    fi
    chmod 644 "$STATUS_DIR/last-run" 2>/dev/null || true   # 同上：文件要读得到；成不成都不算这一轮的退出码
}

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

# backup_minio：起一个一次性容器，用 mc 把 MinIO 上的全部桶镜像到备份盘；失败时返回非 0（建不了目录回 2，其余回 docker 的退出码）
#   凭据按变量名传给容器（-e 只写变量名，值取自本进程的环境），命令行里只有变量名
backup_minio() {
    run mkdir -p "$BAK_DIR/water-erp/minio" || return 2
    run docker run --rm --network host -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
        -v "$BAK_DIR/water-erp/minio:/backup" --entrypoint sh "$MINIO_IMAGE" -c '
    mc alias set src "'"$MINIO_URL"'" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null &&
    mc mirror --overwrite src /backup >/dev/null; rc=$?; mc alias rm src >/dev/null; exit $rc'
}

# copy_tree <叫法> <源目录> <目标目录> [必须]：每轮整份重拷，不删目标里已有的文件（上一轮拷了一半的文件这一轮补全）。
#   源目录不存在：带「必须」就停（这一份丢了补不回来，不能报成功）；不带就跳过并记一笔，末行带出「没备份：<叫法>」
copy_tree() {
    local name="$1" src="$2" dst="$3" must="${4:-}"
    if [ ! -d "$src" ]; then
        [ -z "$must" ] || die "${name}不存在（$src）"
        log "跳过｜$name：目录不存在（$src）"; SKIPPED="${SKIPPED:+$SKIPPED、}$name"; return 0
    fi
    run mkdir -p "$dst" || die "复制$name出错"
    run cp -a "$src/." "$dst/" || die "复制$name出错"
    log "$name｜备份盘上 $(nfiles "$dst") 个文件"
}

# copy_config：编排与 env 各留一份副本，每次覆盖；失败时返回非 0
copy_config() {
    run mkdir -p "$BAK_DIR/water-erp/config" || return 1
    run cp -p "$APP_HOME/docker-compose.backend-run.yml" "$APP_HOME/.env.backend" "$BAK_DIR/water-erp/config/" || return 1
}

main() {
    local TO_STDOUT=0 a ak sk head rc
    for a in "$@"; do
        case "$a" in
            --dry-run) DRY=1 ;;
            --stdout) TO_STDOUT=1 ;;
            --test-alert) TEST_ALERT=1 ;;
            *) printf '用法：%s [--dry-run] [--stdout] [--test-alert]\n' "${0##*/}" >&2; die "不认识的参数「$a」" ;;
        esac
    done
    STARTED_AT="$(utc_now)"     # 参数没问题，从这一刻起这一轮算数：没跑成都写进结果文件
    head="开始备份｜数据盘 $DATA_DIR｜备份盘 $BAK_DIR"
    if [ "$TEST_ALERT" = 1 ]; then head="测试告警｜不跑备份，只写一份「失败」的结果文件（$STATUS_DIR/last-run）"; fi
    if [ "$DRY" = 1 ]; then head="$head｜干跑：只列出要执行的命令，什么都不落盘"; fi
    log "$head"
    if [ "$TO_STDOUT" = 0 ] && [ "$DRY" = 0 ]; then
        # 先试一下日志文件写不写得进：写不进也照常备份，只把这一轮的输出留在屏幕上（没日志比没备份好，告警另有结果文件）
        if : >>"$LOG_FILE" 2>/dev/null; then
            log "日志写入 $LOG_FILE"
            exec >>"$LOG_FILE" 2>&1
        else
            log "日志文件 $LOG_FILE 写不进，这一轮的输出只留在屏幕上"
        fi
    fi
    if [ "$DRY" = 0 ]; then
        exec 9>"$LOCK_FILE" || die "打不开锁文件 $LOCK_FILE"     # 重定向打不开时 bash 不会自己退出，要在这里停
    fi
    if [ "$TEST_ALERT" = 1 ] && [ "$DRY" = 0 ]; then
        # 测试告警：抢到锁才写；上一轮还在跑就什么都不动（不盖掉它正在写的结果）。与 --dry-run 一起给时只列命令
        if ! flock -n 9; then log "测试告警｜没写成：上一轮备份还没结束"; exit 1; fi
        write_status FAILED "测试告警：人工触发，不是真的备份失败"
        log "测试告警｜已写一份「失败」的结果，接口最迟 5 分钟后给管理员发站内通知"
        log "测试告警｜之后跑一次真备份（加 --stdout）就恢复，那条待办会自动办结"
        exit 0
    fi
    write_status RUNNING
    if [ "$DRY" = 0 ]; then flock -n 9 || die "上一轮备份还没结束"; fi     # 干跑不开锁（见上），也就不查
    ensure_mounted "$DATA_DIR" "数据盘 $DATA_DIR"
    ensure_mounted "$BAK_DIR" "备份盘 $BAK_DIR"
    ak="$(get_env MINIO_ACCESS_KEY "$APP_HOME/.env.backend")"
    sk="$(get_env MINIO_SECRET_KEY "$APP_HOME/.env.backend")"
    if [ -z "$ak" ] || [ -z "$sk" ]; then die "读不到 MinIO 的账号或口令"; fi
    export MINIO_ACCESS_KEY="$ak" MINIO_SECRET_KEY="$sk"
    [ "$DRY" = 1 ] || command -v docker >/dev/null 2>&1 || die "找不到 docker 命令"
    backup_minio; rc=$?
    if [ "$rc" = 2 ]; then die "建不了备份盘上的镜像目录 $BAK_DIR/water-erp/minio"
    elif [ "$rc" != 0 ]; then die "MinIO 镜像出错"; fi
    log "MinIO 镜像｜备份盘上 $(nfiles "$BAK_DIR/water-erp/minio") 个文件"
    copy_tree "私钥目录" "$APP_HOME/data/api-data" "$BAK_DIR/water-erp/api-data" 必须
    copy_tree "附件目录" "$DATA_DIR/water-erp/api-uploads" "$BAK_DIR/water-erp/api-uploads"
    copy_config || die "复制部署配置出错"
    N_MINIO="$(nfiles "$BAK_DIR/water-erp/minio")"
    N_ATT="$(nfiles "$BAK_DIR/water-erp/api-uploads")"
    log "备份完成｜MinIO 对象 $N_MINIO｜附件文件 $N_ATT｜耗时 $SECONDS 秒${SKIPPED:+｜没备份：$SKIPPED}"
    write_status OK
}

# PATH 里还没有 docker 的目录就补到最前：定时任务的环境与手工登录不一样，这样两边的命令才一样
case ":$PATH:" in
    *":$DOCKER_BIN_DIR:"*) ;;
    *) PATH="$DOCKER_BIN_DIR${PATH:+:$PATH}" ;;
esac
export PATH

main "$@"
