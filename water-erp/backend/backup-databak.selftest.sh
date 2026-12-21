#!/usr/bin/env bash
# 生产每日备份脚本（backend/backup-databak.sh）的自测——只用临时目录、假的 docker 和假的 mountpoint，不连真的 docker，不碰生产机。
# 改过 backup-databak.sh 之后跑一遍：bash backend/backup-databak.selftest.sh
# 用例 0 先核对 PATH 上排第一的 docker 是假的，不是就终止：发布脚本的自测 2026-12-09 出过假 docker 漏了分支、落到真的 docker 上的事故。
#
# 假 docker（本文件自己造的，排到 PATH 最前）：
#   - 每次调用的参数记进 FAKE_DOCKER_LOG（一次一行），拿到的两个凭据记进 FAKE_DOCKER_ENV；
#   - -c 后面那段脚本是真执行的，mc 用 shell 函数顶替：alias set 记下拿到的账号、口令（FAKE_MC_ENV），空的就失败（真的 mc 拒收）；
#     mirror 把假桶目录（FAKE_MINIO_ROOT）拷进挂载目录——带了 --overwrite 就覆盖同名文件，没带就不动（mc 的行为）；
#     FAKE_MC_RC 不是 0 就以它失败、一个文件都不拷（备份盘写满、MinIO 半路挂掉）。脚本自己得把 mc 的失败带成容器的退出码；
#   - 参数里出现 --remove 就以 9 退出（备份不许删文件）；FAKE_DOCKER_RC 不是 0 就是 docker run 自己失败（镜像拉不下来）。
# 假 mountpoint：FAKE_MOUNTED 里用空格列出的目录算已挂载。
# cronbin：照定时任务的 PATH 造的目录——常用命令都有，唯独没有 docker（生产上 docker 在 /usr/local/bin，不在定时任务的默认 PATH 里）。
#   用例 17、18 用它当 PATH，不直接用 /usr/bin:/bin：开发机上那里面有真的 docker 与 mountpoint，不能让脚本够得着。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/backup-databak.sh"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
say() { printf '\n== %s ==\n' "$1"; }
pass() { PASS=$((PASS + 1)); printf '   ✓ %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf '   ✗ %s\n' "$1" >&2; }
# check <说明> <期望> <实际>
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1——期望「$2」，实际「$3」"; fi; }
# check_rc <说明> <期望退出码>：核对刚跑完那次的退出码，不一致时带出输出的头两行
check_rc() {
    if [ "$2" = "$RC" ]; then pass "$1（退出码）"
    else fail "$1（退出码）——期望 $2，实际 $RC；输出开头：$(head -n 2 "$OUT" 2>/dev/null | tr '\n' ' ')"; fi
}

# ── 小工具 ──
is_there() { if [ -e "$1" ]; then echo 在; else echo 不在; fi; }                # 断言里写「在」「不在」
nfiles() { if [ -d "$1" ]; then find "$1" -type f | wc -l; else echo 0; fi; }   # 目录下普通文件的个数
nlines() { if [ -f "$1" ]; then wc -l <"$1"; else echo 0; fi; }                 # 文件的行数
has_text() {    # <说明> <文件> <子串>：文件里要有这段文字
    case "$(cat "$2" 2>/dev/null)" in *"$3"*) pass "$1" ;; *) fail "$1——$(basename "$2") 里没有「$3」" ;; esac
}
lacks_text() {  # <说明> <文件> <子串>：文件里不能有这段文字
    case "$(cat "$2" 2>/dev/null)" in *"$3"*) fail "$1——$(basename "$2") 里出现了「$3」" ;; *) pass "$1" ;; esac
}
last_starts() { # <说明> <文件> <前缀>：文件最后一行去掉行首的时间戳（[YYYY-MM-DD HH:MM:SS] ）以后，以这段文字开头
    local last; last="$(tail -n 1 "$2" 2>/dev/null)"
    case "$last" in "["*"] "*) last="${last#*] }" ;; esac
    case "$last" in "$3"*) pass "$1" ;; *) fail "$1——末行是「$last」，不以「$3」开头" ;; esac
}

# ── 假的 docker 与 mountpoint ──
mkdir -p "$T/bin"
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# -c 后面那段脚本是真的执行一遍的：mc 用下面的函数顶替——脚本里把 mc 的失败带不出来，这里就跟着报成功
printf '%s\n' "${*//$'\n'/ }" >>"${FAKE_DOCKER_LOG:?}"     # 一次调用记一行（容器里执行的命令是多行的，压成一行）
printf 'AK=%s\nSK=%s\n' "${MINIO_ACCESS_KEY:-}" "${MINIO_SECRET_KEY:-}" >>"${FAKE_DOCKER_ENV:?}"
# FAKE_DOCKER_WAIT_FOR 指了一个文件：等它出现再往下（用例 28 要看脚本跑的中途是什么样）
if [ -n "${FAKE_DOCKER_WAIT_FOR:-}" ]; then
    i=0; while [ ! -e "$FAKE_DOCKER_WAIT_FOR" ] && [ "$i" -lt 400 ]; do i=$((i + 1)); sleep 0.05; done
fi
bak=""; cpath=""; script=""; prev=""
for a in "$@"; do
    case "$a" in *--remove*) exit 9 ;; esac
    if [ "$prev" = -v ]; then bak="${a%%:*}"; cpath="${a#*:}"; fi
    [ "$prev" = -c ] && script="$a"
    prev="$a"
done
[ "${FAKE_DOCKER_RC:-0}" = 0 ] || exit "$FAKE_DOCKER_RC"
mc() {
    case "$1" in
        alias)
            case "$2" in
                set)     # mc alias set <别名> <地址> <账号> <口令>：账号、口令有一个是空的就失败（真的 mc 拒收）；记下 mc 拿到的两个值
                    { [ -n "$5" ] && [ -n "$6" ]; } || return 1
                    printf 'AK=%s\nSK=%s\n' "$5" "$6" >>"${FAKE_MC_ENV:?}"
                    MC_SRC=1 ;;
                rm) MC_SRC="" ;;
                *) return 1 ;;
            esac ;;
        mirror)         # 别名没设好、目标不是挂进去的那个目录，都失败；FAKE_MC_RC 不是 0 就回它（拷到一半失败），一个文件都不拷
            { [ -n "${MC_SRC:-}" ] && [ "${@: -1}" = "$cpath" ]; } || return 1
            [ "${FAKE_MC_RC:-0}" = 0 ] || { echo "mc: <ERROR> 模拟拷到一半失败" >&2; return "$FAKE_MC_RC"; }
            case "$*" in *--overwrite*) ov=-a ;; *) ov=-an ;; esac
            mkdir -p "$bak" && cp "$ov" "${FAKE_MINIO_ROOT:?}/." "$bak/" ;;
        *) return 1 ;;
    esac
}
[ -n "$script" ] || exit 0             # 没给 -c：容器里什么也没跑
eval "$script"
FAKE
cat >"$T/bin/mountpoint" <<'FAKE'
#!/usr/bin/env bash
# 调用形式：mountpoint -q <目录>
case " ${FAKE_MOUNTED:-} " in *" $2 "*) exit 0 ;; esac
exit 1
FAKE
chmod +x "$T/bin/docker" "$T/bin/mountpoint"
export PATH="$T/bin:$PATH"

# cronbin：常用命令各一条软链到真的，mountpoint 链到假的；没有 docker
mkdir -p "$T/cronbin"
for t in bash env sed tail tr find wc cp mkdir date flock mv rm chmod; do ln -s "$(command -v "$t")" "$T/cronbin/$t"; done
ln -s "$T/bin/mountpoint" "$T/cronbin/mountpoint"

# ══ 0 PATH 上排第一的 docker 是假的 ═════════════════════════════════════════════
say "0 PATH 上排第一的 docker 是假的"
first_docker="$(command -v docker)"
if [ "$first_docker" != "$T/bin/docker" ]; then
    printf '   ✗ PATH 上第一个 docker 是「%s」，不是自测的假 docker——终止自测，不往下跑\n' "$first_docker" >&2
    exit 2
fi
printf '   ✓ %s\n' "$first_docker"

# new_case <编号>：一套独立目录与样本数据（路径都在变量里，run_backup 原样交给脚本）
#   app/.env.backend 三行依次是：带双引号、带回车、同名键取后者
new_case() {
    C="$T/c$1"; DATA="$C/data"; BAK="$C/bak"; APP="$C/app"; LOGD="$C/log"; LOCKD="$C/lock"; STATUS="$C/status"
    mkdir -p "$DATA/water-erp/api-uploads/project-management" "$BAK" "$APP/data/api-data/admin-keystore" "$LOGD" "$LOCKD" "$STATUS" \
        "$C/minio-src/water-erp/x" "$C/minio-src/water-erp/y"
    printf 'MINIO_ACCESS_KEY="ak-1"\r\nMINIO_SECRET_KEY=sk-first\nMINIO_SECRET_KEY=sk-last\r\n' >"$APP/.env.backend"
    echo "services: {}" >"$APP/docker-compose.backend-run.yml"
    echo k1 >"$APP/data/api-data/admin-keystore/k1.pem"
    echo a >"$DATA/water-erp/api-uploads/project-management/a.pdf"
    echo a >"$C/minio-src/water-erp/x/a.txt"
    echo b >"$C/minio-src/water-erp/y/b.bin"
    DLOG="$C/docker.log"; DENV="$C/docker.env"; MCENV="$C/docker.mc"; OUT="$C/out.txt"
    MOUNTED="$DATA $BAK"
}
# run_backup [VAR=值 …] bash <脚本> <脚本参数…>：按用例的路径与假环境跑脚本；输出（含标准错误）进 $OUT，退出码进 $RC
#   调用处带 9>&-：自测自己占着 9 号描述符（用例 8）时不传给脚本——定时任务那边没有可继承的描述符
run_backup() {
    RC=0
    env FAKE_DOCKER_LOG="$DLOG" FAKE_DOCKER_ENV="$DENV" FAKE_MC_ENV="$MCENV" FAKE_MINIO_ROOT="$C/minio-src" \
        FAKE_MOUNTED="$MOUNTED" \
        DATA_DIR="$DATA" BAK_DIR="$BAK" APP_HOME="$APP" LOG_FILE="$LOGD/backup.log" LOCK_FILE="$LOCKD/backup.lock" \
        STATUS_DIR="$STATUS" \
        MINIO_IMAGE="minio/minio:selftest" MINIO_URL="http://minio-selftest:9000" "$@" >"$OUT" 2>&1 || RC=$?
}
# run_as_cron <docker 目录> [脚本参数…]：按定时任务的环境跑脚本——环境变量清空，PATH 上只有 cronbin（没有 docker 的目录）。
#   docker 的目录（<docker 目录>）经 DOCKER_BIN_DIR 交给脚本，由脚本自己补进 PATH；给一个空目录就是「找不到 docker」。
run_as_cron() {
    RC=0
    env -i HOME="$C/home" LOGNAME=root SHELL=/bin/sh PATH="$T/cronbin" \
        FAKE_DOCKER_LOG="$DLOG" FAKE_DOCKER_ENV="$DENV" FAKE_MC_ENV="$MCENV" FAKE_MINIO_ROOT="$C/minio-src" \
        FAKE_MOUNTED="$MOUNTED" \
        DATA_DIR="$DATA" BAK_DIR="$BAK" APP_HOME="$APP" LOG_FILE="$LOGD/backup.log" LOCK_FILE="$LOCKD/backup.lock" \
        STATUS_DIR="$STATUS" \
        MINIO_IMAGE="minio/minio:selftest" MINIO_URL="http://minio-selftest:9000" DOCKER_BIN_DIR="$1" \
        bash "$SCRIPT" "${@:2}" 9>&- >"$OUT" 2>&1 || RC=$?
}
# status_of <键>：这一份结果文件里该键的值（没有这一行就是空）
status_of() { sed -n "s/^$1=//p" "$STATUS/last-run" 2>/dev/null | head -n 1; }

# ══ 1 数据盘没挂上 ═════════════════════════════════════════════════════════════
say "1 数据盘没挂上：不备份，不碰备份盘"
new_case 1; MOUNTED="$BAK"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "数据盘没挂上" 1
has_text "输出写明是哪块盘没挂上" "$OUT" "备份失败｜数据盘 $DATA 没挂上"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"

# ══ 2 备份盘没挂上 ═══════════════════════════════════════════════════════════
say "2 备份盘没挂上：不备份，不调用 docker"
new_case 2; MOUNTED="$DATA"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "备份盘没挂上" 1
has_text "输出写明是哪块盘没挂上" "$OUT" "备份失败｜备份盘 $BAK 没挂上"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"

# ══ 3 正常备份 ═══════════════════════════════════════════════════════════════
say "3 正常备份"
new_case 3
touch -d '2020-01-02 03:04:05' "$APP/docker-compose.backend-run.yml"     # 部署配置的副本要保留修改时间
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "正常备份" 0
check "docker 恰好调用 1 次" 1 "$(nlines "$DLOG")"
has_text "走宿主机网络" "$DLOG" "--network host"
has_text "容器用完即删" "$DLOG" "--rm"
has_text "凭据按变量名传给容器" "$DLOG" "-e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY"
lacks_text "口令不出现在命令行里" "$DLOG" "sk-last"
lacks_text "账号不出现在命令行里" "$DLOG" "ak-1"
has_text "挂的是备份盘上的镜像目录" "$DLOG" "-v $BAK/water-erp/minio:/backup"
has_text "用指定的 MinIO 镜像" "$DLOG" "minio/minio:selftest"
has_text "在容器里连指定的地址" "$DLOG" "mc alias set src \"http://minio-selftest:9000\""
check "容器里拿到的凭据（去了引号、去了回车、同名键取后者）" "$(printf 'AK=ak-1\nSK=sk-last')" "$(cat "$DENV")"
check "容器里的 mc 拿到的凭据与传进容器的相同" "$(printf 'AK=ak-1\nSK=sk-last')" "$(cat "$MCENV")"
check "MinIO 镜像落到备份盘（2 个文件）" 2 "$(nfiles "$BAK/water-erp/minio")"
check "私钥目录的副本在" 在 "$(is_there "$BAK/water-erp/api-data/admin-keystore/k1.pem")"
check "附件目录的副本在" 在 "$(is_there "$BAK/water-erp/api-uploads/project-management/a.pdf")"
check "部署配置的副本（编排、env 两个文件）" 2 "$(nfiles "$BAK/water-erp/config")"
check "编排副本的文件名保留" 在 "$(is_there "$BAK/water-erp/config/docker-compose.backend-run.yml")"
check "env 副本的文件名保留" 在 "$(is_there "$BAK/water-erp/config/.env.backend")"
check "部署配置的副本保留修改时间" "$(stat -c %Y "$APP/docker-compose.backend-run.yml")" "$(stat -c %Y "$BAK/water-erp/config/docker-compose.backend-run.yml")"
has_text "交代镜像落了多少个文件" "$OUT" "MinIO 镜像｜备份盘上 2 个文件"
last_starts "末行汇报数量" "$OUT" "备份完成｜MinIO 对象 2｜附件文件 1｜"
tail -n 1 "$OUT" >"$C/last.txt"
lacks_text "两样都备了，末行不带「没备份」" "$C/last.txt" "没备份"

# ══ 4 只增不删（接着用例 3 的目录）═══════════════════════════════════════════
say "4 只增不删：源里删掉的留在备份里，改掉的更新，新写的补上（接着用例 3 的目录）"
rm "$DATA/water-erp/api-uploads/project-management/a.pdf"
echo b2 >"$DATA/water-erp/api-uploads/project-management/b.pdf"
rm "$C/minio-src/water-erp/y/b.bin"
echo changed >"$C/minio-src/water-erp/x/a.txt"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "只增不删的第二轮" 0
check "源里删掉的附件，备份里还在" 在 "$(is_there "$BAK/water-erp/api-uploads/project-management/a.pdf")"
check "新写的附件补上了" 在 "$(is_there "$BAK/water-erp/api-uploads/project-management/b.pdf")"
check "源里改过的对象，备份里是新内容" changed "$(cat "$BAK/water-erp/minio/water-erp/x/a.txt")"
check "源里删掉的对象，备份里还在" 在 "$(is_there "$BAK/water-erp/minio/water-erp/y/b.bin")"
last_starts "末行汇报的是备份盘上的数量" "$OUT" "备份完成｜MinIO 对象 2｜附件文件 2｜"

# ══ 5 读不到凭据 ═══════════════════════════════════════════════════════════
say "5 读不到凭据：不调用 docker"
new_case 5
printf 'MINIO_ACCESS_KEY="ak-1"\r\n' >"$APP/.env.backend"     # 没有口令这一行
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "env 里没有口令" 1
has_text "输出说明读不到凭据" "$OUT" "备份失败｜读不到 MinIO 的账号或口令"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
printf 'MINIO_SECRET_KEY=sk-last\n' >"$APP/.env.backend"       # 没有账号这一行
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "env 里没有账号" 1
has_text "输出说明读不到凭据" "$OUT" "备份失败｜读不到 MinIO 的账号或口令"

# ══ 6 MinIO 镜像出错 ════════════════════════════════════════════════════════
say "6 MinIO 镜像出错：不能报成功"
new_case 6
run_backup FAKE_DOCKER_RC=1 bash "$SCRIPT" --stdout 9>&-
check_rc "镜像出错" 1
has_text "输出说明是镜像出错" "$OUT" "备份失败｜MinIO 镜像出错"
lacks_text "没有谎报完成" "$OUT" "备份完成"

# ══ 7 干跑 ══════════════════════════════════════════════════════════════════
say "7 干跑：只列出要执行的命令"
new_case 7
run_backup bash "$SCRIPT" --dry-run --stdout 9>&-
check_rc "干跑" 0
head -n 1 "$OUT" >"$C/first.txt"
has_text "第一行写明这是干跑" "$C/first.txt" "干跑"
has_text "列出 docker 那条命令" "$OUT" "[干跑] docker run"
has_text "列出复制附件的命令（每轮整份重拷）" "$OUT" "[干跑] cp -a $DATA/water-erp/api-uploads/. $BAK/water-erp/api-uploads/"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
last_starts "末行照常汇报" "$OUT" "备份完成｜"

# ══ 8 上一轮还没结束 ════════════════════════════════════════════════════════
say "8 上一轮还没结束：不并行跑"
new_case 8
exec 9>"$LOCKD/backup.lock"
if flock -n 9; then printf '   ✓ 自测自己占住了锁\n'; else fail "自测自己没占住锁"; fi
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "锁被占着" 1
has_text "输出说明上一轮还没结束" "$OUT" "备份失败｜上一轮备份还没结束"
check "结果文件记下了这一回没跑成" "上一轮备份还没结束" "$(status_of REASON)"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
flock -u 9; exec 9>&-

# ══ 9 复制附件失败 ══════════════════════════════════════════════════════════
say "9 复制附件失败（备份盘写不进去）：不能报成功"
new_case 9
mkdir -p "$DATA/water-erp/api-uploads/sub"; echo s >"$DATA/water-erp/api-uploads/sub/s.txt"
mkdir -p "$BAK/water-erp/api-uploads"; echo f >"$BAK/water-erp/api-uploads/sub"   # 同名位置上是个文件，复制不过去
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "复制附件失败" 1
has_text "输出说明是复制附件出错" "$OUT" "备份失败｜复制附件目录出错"
lacks_text "没有谎报完成" "$OUT" "备份完成"

# ══ 10 复制部署配置失败 ═════════════════════════════════════════════════════
say "10 复制部署配置失败：不能报成功"
new_case 10
rm "$APP/docker-compose.backend-run.yml"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "复制部署配置失败" 1
has_text "输出说明是复制部署配置出错" "$OUT" "备份失败｜复制部署配置出错"
lacks_text "没有谎报完成" "$OUT" "备份完成"

# ══ 11 定时任务的跑法（不带 --stdout）═══════════════════════════════════════
say "11 不带 --stdout（定时任务那种跑法）：屏幕上只留开头两行，其余进日志文件；日志是接着写的"
new_case 11
run_backup bash "$SCRIPT" 9>&-
check_rc "定时任务的跑法" 0
check "屏幕上只有开头两行" 2 "$(nlines "$OUT")"
has_text "第二行交代日志写到哪儿" "$OUT" "$LOGD/backup.log"
has_text "日志里有备份过程" "$LOGD/backup.log" "MinIO"
last_starts "日志末行汇报数量" "$LOGD/backup.log" "备份完成｜MinIO 对象 2｜附件文件 1｜"
head -n 1 "$LOGD/backup.log" >"$C/first-run.txt"
run_backup bash "$SCRIPT" 9>&-
check_rc "定时任务第二天再跑" 0
check "日志是接着写的：两轮都在" 2 "$(grep -c '备份完成｜' "$LOGD/backup.log")"
check "第一轮的开头一行还在" 相同 "$(cmp -s "$C/first-run.txt" <(head -n 1 "$LOGD/backup.log") && echo 相同 || echo 不同)"

# ══ 12 干跑不带 --stdout ════════════════════════════════════════════════════
say "12 干跑不带 --stdout：命令打到屏幕上，不写日志文件、不建锁文件、不写结果文件"
new_case 12
run_backup bash "$SCRIPT" --dry-run 9>&-
check_rc "干跑（不带 --stdout）" 0
has_text "命令打到屏幕上" "$OUT" "[干跑] docker run"
check "日志文件没有被写" 不在 "$(is_there "$LOGD/backup.log")"
check "锁文件没有被建" 不在 "$(is_there "$LOCKD/backup.lock")"
check "结果文件没有被写" 不在 "$(is_there "$STATUS/last-run")"

# ══ 13 锁文件打不开 ═════════════════════════════════════════════════════════
say "13 锁文件打不开：停下，不说成「上一轮没结束」"
new_case 13
LOCKD="$C/no-such-dir"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "锁文件打不开" 1
has_text "输出说明是锁文件打不开" "$OUT" "备份失败｜打不开锁文件"
lacks_text "不误报成上一轮没结束" "$OUT" "上一轮备份还没结束"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
has_text "结果文件记下了这一回没跑成" "$STATUS/last-run" "REASON=打不开锁文件"

# ══ 14 不认识的参数 ═════════════════════════════════════════════════════════
say "14 不认识的参数（比如 --dryrun 拼错）：停下，不当成真备份去跑"
new_case 14
run_backup bash "$SCRIPT" --dryrun --stdout 9>&-
check_rc "不认识的参数" 1
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
check "不算一轮备份，结果文件没有被写" 不在 "$(is_there "$STATUS/last-run")"

# ══ 15 私钥目录不存在 ════════════════════════════════════════════════════════
say "15 私钥目录不存在：停下——这一份丢了补不回来，不能报成功"
new_case 15
rm -rf "$APP/data"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "私钥目录不存在" 1
has_text "输出说明是私钥目录不存在" "$OUT" "备份失败｜私钥目录不存在（$APP/data/api-data）"
lacks_text "没有谎报完成" "$OUT" "备份完成"

# ══ 16 附件目录不存在 ════════════════════════════════════════════════════════
say "16 附件目录不存在（迁移之前会这样）：其余照备，末行带出没备的那一项"
new_case 16
rm -rf "$DATA/water-erp"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "附件目录不存在" 0
has_text "日志里说明跳过了哪一项" "$OUT" "跳过｜附件目录：目录不存在（$DATA/water-erp/api-uploads）"
check "MinIO 照备了" 2 "$(nfiles "$BAK/water-erp/minio")"
check "私钥目录照备了" 在 "$(is_there "$BAK/water-erp/api-data/admin-keystore/k1.pem")"
last_starts "末行照常以数量开头" "$OUT" "备份完成｜MinIO 对象 2｜附件文件 0｜"
tail -n 1 "$OUT" >"$C/last.txt"
has_text "末行带出没备份的那一项" "$C/last.txt" "｜没备份：附件目录"

# ══ 17 定时任务的环境 ══════════════════════════════════════════════════════════
say "17 定时任务的环境（环境变量清空、PATH 里没有 docker 的目录）：脚本自己把 docker 的目录补进 PATH，照常备份"
new_case 17; mkdir -p "$C/home"
has_text "docker 的目录，默认写的是生产上它在的那个（自测里才换成假 docker 的目录）" "$SCRIPT" 'DOCKER_BIN_DIR="${DOCKER_BIN_DIR:-/usr/local/bin}"'
run_as_cron "$T/bin" --stdout
check_rc "定时任务的环境" 0
check "docker 恰好调用 1 次" 1 "$(nlines "$DLOG")"
has_text "挂的是备份盘上的镜像目录" "$DLOG" "-v $BAK/water-erp/minio:/backup"
last_starts "末行汇报数量" "$OUT" "备份完成｜MinIO 对象 2｜附件文件 1｜"
check "定时任务的跑法也写结果文件" "OK" "$(status_of STATUS)"

# ══ 18 找不到 docker ════════════════════════════════════════════════════════
say "18 找不到 docker：说清楚是找不到 docker，不说成镜像出错；干跑不需要 docker"
new_case 18; mkdir -p "$C/home" "$C/no-docker"
run_as_cron "$C/no-docker" --stdout
check_rc "找不到 docker" 1
has_text "输出说明找不到 docker" "$OUT" "备份失败｜找不到 docker 命令"
lacks_text "不说成镜像出错" "$OUT" "MinIO 镜像出错"
lacks_text "没有谎报完成" "$OUT" "备份完成"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
run_as_cron "$C/no-docker" --dry-run --stdout
check_rc "干跑不需要 docker" 0
last_starts "干跑照常汇报" "$OUT" "备份完成｜"

# ══ 19 镜像里的 mc 拷失败了 ═══════════════════════════════════════════════════
say "19 镜像里的 mc 拷到一半失败（备份盘写满、MinIO 半路挂掉）：不能报成功"
new_case 19
run_backup FAKE_MC_RC=1 bash "$SCRIPT" --stdout 9>&-
check_rc "mc mirror 失败" 1
has_text "输出说明是镜像出错" "$OUT" "备份失败｜MinIO 镜像出错"
lacks_text "没有谎报完成" "$OUT" "备份完成"
check "没有往下复制私钥目录" 不在 "$(is_there "$BAK/water-erp/api-data")"
check "没有往下复制附件目录" 不在 "$(is_there "$BAK/water-erp/api-uploads")"
check "没有往下复制部署配置" 不在 "$(is_there "$BAK/water-erp/config")"

# ══ 20 成功一轮写了结果文件 ══════════════════════════════════════════════════
# 结果文件是给接口看的（接口每 5 分钟读一次，失败就给管理员发站内通知；手册 Task 8）
say "20 成功一轮写了结果文件：成功、世界时到秒、三个数都在；目录里不留临时文件"
new_case 20
T0="$(date -u +%s)"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "正常备份" 0
check "结果文件在" 在 "$(is_there "$STATUS/last-run")"
check "版本号" "1" "$(status_of VERSION)"
check "状态是成功" "OK" "$(status_of STATUS)"
check "开始时刻、结束时刻都是世界时到秒" 2 "$(grep -cE '^(STARTED_AT|FINISHED_AT)=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' "$STATUS/last-run")"
check "开始时刻不早于这一轮、不晚于现在" 在 "$(
    s="$(date -u -d "$(status_of STARTED_AT)" +%s 2>/dev/null || echo 0)"
    if [ "$s" -ge "$T0" ] && [ "$s" -le "$(date -u +%s)" ]; then echo 在; else echo 不在; fi)"
check "结束时刻不早于开始时刻" 在 "$(
    if [ "$(date -u -d "$(status_of FINISHED_AT)" +%s)" -ge "$(date -u -d "$(status_of STARTED_AT)" +%s)" ]; then echo 在; else echo 不在; fi)"
check "三个数" "MINIO_OBJECTS=2 ATTACHMENT_FILES=1" "$(grep -E '^(MINIO_OBJECTS|ATTACHMENT_FILES)=' "$STATUS/last-run" | tr '\n' ' ' | sed 's/ $//')"
check "有耗时" 1 "$(grep -cE '^SECONDS=[0-9]+$' "$STATUS/last-run")"
check "成功不带原因" "" "$(status_of REASON)"
check "目录里只有结果文件，没有临时文件" 1 "$(nfiles "$STATUS")"
check "每行都是「键=值」" 0 "$(grep -cvE '^[A-Z_]+=[^[:cntrl:]]*$' "$STATUS/last-run")"
check "末尾有换行" 1 "$(tail -c 1 "$STATUS/last-run" | wc -l)"
lacks_text "结果文件里没有凭据" "$STATUS/last-run" "sk-last"
lacks_text "结果文件里没有账号" "$STATUS/last-run" "ak-1"

# ══ 21 失败一轮写了失败和原因 ════════════════════════════════════════════════
say "21 失败一轮写了失败和原因：接口照着这句给管理员发通知"
new_case 21; MOUNTED="$DATA"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "备份盘没挂上" 1
check "状态是失败" "FAILED" "$(status_of STATUS)"
check "原因与输出里那句相同" "备份盘 $BAK 没挂上" "$(status_of REASON)"
check "有结束时刻" 1 "$(grep -cE '^FINISHED_AT=[0-9]{4}-' "$STATUS/last-run")"
lacks_text "失败不带数量" "$STATUS/last-run" "MINIO_OBJECTS="

# ══ 22 干跑什么都不落盘 ══════════════════════════════════════════════════════
say "22 干跑什么都不落盘：不写结果文件、不建锁文件、不写日志、不动备份盘"
new_case 22
run_backup bash "$SCRIPT" --dry-run --stdout 9>&-
check_rc "干跑" 0
check "结果文件没有被写" 不在 "$(is_there "$STATUS/last-run")"
check "锁文件没有被建" 不在 "$(is_there "$LOCKD/backup.lock")"
check "日志文件没有被写" 不在 "$(is_there "$LOGD/backup.log")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
# 上一轮留下了「失败」，干跑不许把它盖掉
printf 'VERSION=1\nSTATUS=FAILED\nSTARTED_AT=2026-12-17T20:10:01Z\nREASON=上一轮的事\n' >"$STATUS/last-run"
run_backup bash "$SCRIPT" --dry-run 9>&-
check_rc "干跑（不带 --stdout）" 0
check "上一轮的结果文件原样留着" "上一轮的事" "$(status_of REASON)"

# ══ 23 测试告警 ══════════════════════════════════════════════════════════════
say "23 测试告警：只写一份「失败」的结果、不跑备份；上一轮还在跑就拒绝；真备份把它盖成成功"
new_case 23
run_backup bash "$SCRIPT" --test-alert --stdout 9>&-
check_rc "测试告警" 0
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "备份盘上没有建任何东西" 不在 "$(is_there "$BAK/water-erp")"
check "状态是失败" "FAILED" "$(status_of STATUS)"
check "原因写明是人工测试" "测试告警：人工触发，不是真的备份失败" "$(status_of REASON)"
has_text "屏幕上交代接口最迟多久发通知" "$OUT" "5 分钟"
has_text "屏幕上交代怎么恢复" "$OUT" "--stdout"
exec 9>"$LOCKD/backup.lock"
if flock -n 9; then pass "自测自己占住了锁"; else fail "自测自己没占住锁"; fi
cp "$STATUS/last-run" "$C/before.txt"
run_backup bash "$SCRIPT" --test-alert --stdout 9>&-
check_rc "上一轮还在跑时拒绝测试告警" 1
check "结果文件没被改" 相同 "$(cmp -s "$C/before.txt" "$STATUS/last-run" && echo 相同 || echo 不同)"
flock -u 9; exec 9>&-
run_backup bash "$SCRIPT" --test-alert 9>&-
check_rc "测试告警（定时任务那种跑法）" 0
has_text "日志里记了一笔" "$LOGD/backup.log" "测试告警"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "之后的真备份" 0
check "真备份之后状态是成功" "OK" "$(status_of STATUS)"

# ══ 24 日志文件写不进 ════════════════════════════════════════════════════════
say "24 日志文件写不进：照常备份，屏幕上说一句（没日志比没备份好；结果文件照写，告警不靠日志）"
new_case 24; LOGD="$C/no-such-dir"
run_backup bash "$SCRIPT" 9>&-
check_rc "日志写不进也照常备份" 0
has_text "屏幕上第二行说明日志写不进" "$OUT" "日志文件 $LOGD/backup.log 写不进"
check "备份照常做了" 2 "$(nfiles "$BAK/water-erp/minio")"
check "结果文件照常写了" "OK" "$(status_of STATUS)"

# ══ 25 拷了一半的文件下一轮补全 ══════════════════════════════════════════════
say "25 拷了一半的文件下一轮补全（断电、被杀、盘写满时留下的；修改时间看着还是原来的）"
new_case 25
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "第一轮" 0
A="$BAK/water-erp/api-uploads/project-management/a.pdf"; AS="$DATA/water-erp/api-uploads/project-management/a.pdf"
K="$BAK/water-erp/api-data/admin-keystore/k1.pem"; KS="$APP/data/api-data/admin-keystore/k1.pem"
: >"$A"; touch -r "$AS" "$A"          # 备份里的附件被截断了，修改时间还是源文件的
printf 'k' >"$K"; touch -r "$KS" "$K"  # 备份里的私钥只写了半截
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "第二轮" 0
check "截断的附件补全了，与源文件逐字节相同" 相同 "$(cmp -s "$AS" "$A" && echo 相同 || echo 不同)"
check "半截的私钥补全了，与源文件逐字节相同" 相同 "$(cmp -s "$KS" "$K" && echo 相同 || echo 不同)"

# ══ 26 建不了镜像目录 ════════════════════════════════════════════════════════
say "26 建不了备份盘上的镜像目录：说清楚是建不了目录，不说成镜像出错"
new_case 26
echo not-a-directory >"$BAK/water-erp"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "建不了目录" 1
has_text "输出说明是建不了目录" "$OUT" "备份失败｜建不了备份盘上的镜像目录"
lacks_text "不说成镜像出错" "$OUT" "MinIO 镜像出错"
check "没有调用 docker" 不在 "$(is_there "$DLOG")"
check "结果文件记下了这一回没跑成" "FAILED" "$(status_of STATUS)"

# ══ 27 结果文件写不进去 ══════════════════════════════════════════════════════
say "27 结果文件写不进去：不影响备份，退出码照旧是 0"
new_case 27
rmdir "$STATUS"; echo not-a-directory >"$STATUS"
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "结果文件写不进去也照常备份" 0
has_text "输出说明结果文件没写成" "$OUT" "结果文件没写成"
check "备份照常做了" 2 "$(nfiles "$BAK/water-erp/minio")"

# ══ 28 跑的中途 ══════════════════════════════════════════════════════════════
say "28 跑的中途：结果文件先写「正在跑」、没有结束时刻；跑完才换成成功。接口据此认得出「开始后一直没结束」"
new_case 28
FAKE_DOCKER_WAIT_FOR="$C/go" run_backup bash "$SCRIPT" --stdout 9>&- &
BPID=$!
i=0
while [ "$(status_of STATUS)" != RUNNING ] && [ "$i" -lt 200 ]; do i=$((i + 1)); sleep 0.05; done
check "跑的中途状态是正在跑" "RUNNING" "$(status_of STATUS)"
lacks_text "跑的中途没有结束时刻" "$STATUS/last-run" "FINISHED_AT="
lacks_text "跑的中途不带数量" "$STATUS/last-run" "MINIO_OBJECTS="
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "跑的中途再来一轮：被锁挡住" 1
: >"$C/go"
wait "$BPID"; RC=$?
check_rc "放开之后跑完" 0
check "跑完状态是成功" "OK" "$(status_of STATUS)"
check "跑完有结束时刻" 1 "$(grep -cE '^FINISHED_AT=[0-9]{4}-' "$STATUS/last-run")"
check "目录里只剩结果文件" 1 "$(nfiles "$STATUS")"

# ══ 29 结果文件的权限 ══════════════════════════════════════════════════════════
say "29 结果文件的权限不看这一轮的 umask：接口容器里的进程不是 root，目录要进得去、文件要读得到"
new_case 29
STATUS="$C/status-umask"                    # 这个目录还没有：由脚本自己建（umask 077 下建出来会是 700）
run_backup bash -c 'umask 077; exec bash "$0" --stdout' "$SCRIPT" 9>&-
check_rc "umask 077 下照常备份" 0
check "脚本自己建的目录是 755" 755 "$(stat -c %a "$STATUS")"
check "结果文件是 644" 644 "$(stat -c %a "$STATUS/last-run")"
check "这一轮写成了成功" "OK" "$(status_of STATUS)"
mkdir -m 700 -p "$C/status-old"
STATUS="$C/status-old"                     # 目录早先建成了 700（别的 umask 下留的）：这一轮把它放开
run_backup bash "$SCRIPT" --stdout 9>&-
check_rc "目录原先是 700 也照常备份" 0
check "原先 700 的目录改成 755" 755 "$(stat -c %a "$STATUS")"
check "结果文件是 644" 644 "$(stat -c %a "$STATUS/last-run")"
check "结果文件写进去了" "OK" "$(status_of STATUS)"
mv "$T/cronbin/chmod" "$T/cronbin/chmod.off"      # 这一台上没有 chmod 这一个命令：备份照做，退出码不算成失败
run_as_cron "$T/bin" --stdout
CH_RC=$RC; mv "$T/cronbin/chmod.off" "$T/cronbin/chmod"
check "没有 chmod 这个命令也照常备份" 0 "$CH_RC"
check "这时结果文件照样写成了" "OK" "$(status_of STATUS)"

printf '\n自测通过：%d 项，失败 %d 项\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
