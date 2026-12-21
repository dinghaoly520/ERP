#!/usr/bin/env bash
# 发布脚本共用函数——被各步骤脚本 source，不单独执行。
#
# 依赖：bash 4.2+、coreutils、tar、gzip、docker。jq、python3、curl 只在「有就用」的地方出现：
# 两台生产机上没有 jq / python3，所以解析 JSON 一律在容器里做或按「键名」用 grep 取，
# 不打印整段——/health、compose config、容器环境里都可能带着密钥。
#
# 任何函数都不打印密钥的值：读 .env.ocr 只看「有没有值」，不回显。

# ── 输出 ─────────────────────────────────────────────────────────────────────
say()  { printf '\n== %s\n' "$*"; }
ok()   { printf '   ✓ %s\n' "$*"; }
info() { printf '     %s\n' "$*"; }
warn() { printf '   ! %s\n' "$*" >&2; }
die()  { printf '   ✗ %s\n' "$*" >&2; exit 1; }
hr()   { printf '%s\n' "------------------------------------------------------------"; }

on_err() { printf '   ✗ 中止：%s\n' "$1" >&2; }
# 出错时打印出错的命令（行号在 bash 4.2 里是函数内的相对行号，看命令定位）。
# 不开 set -E：开了以后函数、管道、子 shell 里那些「失败了有人接着处理」的命令也会打印一行「中止」，而脚本其实没停
# （2026-12-04 实录：备份那一步打出五行中止，备份其实是成的）。
# 同时装上「退出时的收尾」——所以各步骤脚本不要再自己 trap … EXIT，那会把收尾冲掉；要收尾就用 on_exit
trap_onerr() {
    trap 'on_err "第 ${LINENO} 行的命令失败了——${BASH_COMMAND}"' ERR
    trap _run_exit_hooks EXIT
}

# 路径写给人看的样子：家目录开头的换成 ~（抄到命令行里、在任何目录下都能直接用；去掉家目录变成相对路径就不行了）
tilde() {
    local p="$1" h="${HOME%/}"
    case "$p" in "$h"/*) printf '~/%s' "${p#"$h"/}" ;; *) printf '%s' "$p" ;; esac
}

# ── 退出时的收尾 ───────────────────────────────────────────────────────────────
# on_exit '一条 shell 命令'：登记退出时要执行的收尾（删带密钥的临时文件之类）。die、出错、正常结束都会执行到，
# 顺序和登记的相反
_EXIT_HOOKS=()
on_exit() { _EXIT_HOOKS+=("$1"); }
_run_exit_hooks() {
    local i
    for (( i = ${#_EXIT_HOOKS[@]} - 1; i >= 0; i-- )); do
        eval "${_EXIT_HOOKS[$i]}" || true
    done
    release_lock
}

# ── 发布锁（打包机的几个步骤脚本共用）─────────────────────────────────────────
# 同一时间只许一个脚本动 ~/桌面/部署 里的包：两个出包脚本同时跑会同时写同一个 tar。
# 锁就是一个目录；上锁的进程退出时自动删掉，只有它自己会删
LOCK_MINE=0; REL_LOCK=""
take_lock() {
    local holder=""
    REL_LOCK="$1"
    if mkdir "$REL_LOCK" 2>/dev/null; then
        LOCK_MINE=1
        printf '%s\n' "$$" >"$REL_LOCK/pid"
        return 0
    fi
    holder="$(cat "$REL_LOCK/pid" 2>/dev/null || true)"
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
        die "另一个发布脚本正在跑（进程 ${holder}，锁目录 ${REL_LOCK}）。等它跑完再来"
    fi
    die "上一次的发布脚本没有正常退出，锁目录 ${REL_LOCK} 还在（里面记的进程${holder:+ ${holder}}已经不在了）。
确认没有发布脚本在跑以后删掉它再试：rm -r '${REL_LOCK}'"
}
release_lock() {
    if [ "${LOCK_MINE:-0}" = 1 ]; then
        rm -f "$REL_LOCK/pid" 2>/dev/null || true
        rmdir "$REL_LOCK" 2>/dev/null || true
    fi
    LOCK_MINE=0
    return 0
}

# 有没有出包脚本（$DEPLOY_DIR 下的 backend.sh / front.sh）正在跑，有就逐个打印出来（标准输出，一行一个）。
# 按 /proc 里的命令行找：脚本路径前面紧挨着的得是 shell 或 sudo、env、nice、timeout 这类包装命令——
# 「bash backend.sh」「sudo bash /…/backend.sh」算在跑；「vim backend.sh」「tail -f backend.sh」不算。
# 不用 pgrep -f 直接当结论：它按关键字匹配，编辑器开着这个文件、甚至调用方自己的命令行里带着这几个字都会命中
packing_now() {    # 用法：busy="$(packing_now || true)"
    local pid arg prev n resolved cwd t1 t2 found=0
    t1="$(readlink -f "$DEPLOY_DIR/backend.sh" 2>/dev/null || true)"
    t2="$(readlink -f "$DEPLOY_DIR/front.sh" 2>/dev/null || true)"
    [ -n "$t1" ] && [ -n "$t2" ] || return 1
    while read -r pid; do
        [ -r "/proc/$pid/cmdline" ] || continue
        n=0; prev=""
        while IFS= read -r -d '' arg; do
            n=$((n + 1)); [ "$n" -le 5 ] || break
            case "$arg" in
                backend.sh|front.sh|*/backend.sh|*/front.sh) ;;
                *) prev="${arg##*/}"; continue ;;
            esac
            case "$prev" in
                ""|bash|sh|dash|zsh|ksh|ash|env|sudo|doas|nice|nohup|setsid|stdbuf|script|timeout|time|command|exec) ;;
                *) break ;;                      # 前面是 vim、tail、grep 之类：只是打开着这个文件
            esac
            arg="${arg#./}"
            if [ "${arg#/}" = "$arg" ]; then          # 相对路径：拿它的工作目录来拼
                cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || break
                resolved="${cwd%/}/${arg}"
            else
                resolved="$arg"
            fi
            resolved="$(readlink -f "$resolved" 2>/dev/null)" || break
            case "$resolved" in
                "$t1"|"$t2")
                    printf '%s  %s\n' "$pid" "$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -c1-100)"
                    found=1 ;;
            esac
            break
        done <"/proc/$pid/cmdline"
    done < <(pgrep -f '(backend|front)\.sh' 2>/dev/null || true)
    [ "$found" = 1 ]
}

# ── 确认 ─────────────────────────────────────────────────────────────────────
# confirm <要做的事>：没有终端可读、又不是 --yes 时直接退出，不挂在没人看的管道里
confirm() {
    if [ "${ASSUME_YES:-0}" = "1" ]; then info "（--yes）$1"; return 0; fi
    if ! { : </dev/tty; } 2>/dev/null; then
        die "这一步要人工确认，但当前没有终端。看过下面的说明、确认无误后加 --yes 重跑：$1"
    fi
    local ans=""
    printf '   ? %s\n     确认请输入 y：' "$1" >&2
    read -r ans </dev/tty || ans=""
    case "$ans" in y|Y|yes|YES) ;; *) die "已取消" ;; esac
}

have_cmd() { command -v "$1" >/dev/null 2>&1; }
# need_cmd <命令> [用来说什么的]
need_cmd() { have_cmd "$1" || die "本机缺少命令「$1」${2:+（$2）}"; }

# ── 清单（manifest.txt，每行「键=值」）────────────────────────────────────────
mval() { grep -E "^$2=" "$1" 2>/dev/null | tail -1 | cut -d= -f2-; }

sha256_of() { sha256sum "$1" | awk '{print $1}'; }

# 没提交、又会被打进镜像的文件（相对 water-erp 的路径），一行一个。
# 两个出包脚本按工作区构建，不是按提交导出：门户镜像把 water-erp 整个 COPY 进去，没被 .dockerignore 排除的
# 未跟踪文件都会进镜像，指纹里看不出来；接口镜像只拷 apps/api 与 packages，也在这个范围里。
# 调用前要有 REPO（仓库根）。排除规则的判定见下面的 dockerignored
untracked_in_context() {
    local f
    git -C "$REPO" -c core.quotePath=false ls-files -o --exclude-standard -z -- water-erp 2>/dev/null \
        | while IFS= read -r -d '' f; do
            f="${f#water-erp/}"
            dockerignored "$f" || printf '%s\n' "$f"
        done
}

# dockerignored <相对构建上下文根的路径>：这个未跟踪文件会不会被 .dockerignore 挡在镜像外面
# （water-erp 与 water-erp/backend 两份 .dockerignore 的排除规则抄在这里——改那两个文件时这里要跟着改）。
# 挡不住的未跟踪文件会被打进镜像，而代码指纹里看不出来（打包按工作区构建）。
dockerignored() {
    local p="$1" first seg
    # .dockerignore 显式放行打入 API 镜像的国资监管接口说明
    [ "$p" = "docs/国资监管数据提取接口说明-V1.0.md" ] && return 1
    case "$p" in apps/api/uploads/*) return 0 ;; esac
    # ↑ 接口的附件本地目录（.dockerignore 里带斜杠的那一条，只从仓库根算起；2026-12-17）——docker 不看路径里有没有空格，所以排在下一行前面
    case "$p" in *[[:space:]]*) return 1 ;; esac      # 路径里带空白：说不准，按「会进镜像」算
    first="${p%%/*}"
    case "$first" in services|backups|uploads|outputs|zhishiku) return 0 ;; esac   # 只有带前导 / 的四五个顶层目录
    case "${p##*/}" in
        .env|.env.*|README*.md|.impeccable.md|*.tsbuildinfo|*.pem|*.key|*.p12|*.pfx|*.log|*.tar|*.tar.gz) return 0 ;;
    esac
    for seg in $(printf '%s' "$p" | tr '/' ' '); do
        case "$seg" in docs|node_modules|.next|out|dist|.data|.tmp|.serena|.claude|.superpowers|.git) return 0 ;; esac
    done
    return 1
}

# ── 镜像包（docker save 的产物）不导入就能读的东西 ─────────────────────────────
# 包的结构：OCI 布局，根下有一份兼容用的 manifest.json——
#   [{"Config":"blobs/sha256/<配置摘要>","RepoTags":["名字:标签"] 或 null,
#     "Layers":["blobs/sha256/…",…]}]
# 层按 Dockerfile 的顺序排列；层内容可能 gzip 压缩、zstd 压缩，也可能没压缩。
# 指纹文件（接口镜像的 app/BUILD_SHA、门户镜像的 repo/BUILD_SHA）在最后一个薄层里，
# 所以从最后一层往前找，第一步就命中；镜像的标签写在配置 JSON 的 config.Labels 里。
#
# 为什么不导入镜像再 docker run 读：门户机上的 portal.sh 导入后会把「第一个悬空镜像」
# 打成 water-erp-portal:1.0.0——提前导入会让旧镜像变成悬空镜像、被它错认成新镜像。

_tar_manifest() {
    # 条目名带不带 ./ 前缀都认：docker save 的包不带，别的工具打的包可能带
    { tar -xOf "$1" manifest.json 2>/dev/null || tar -xOf "$1" ./manifest.json 2>/dev/null; } | tr -d '\n'
}

tar_repo_tags() { # $1=包 → 每行一个标签；按镜像 ID 导出的包没有标签，输出为空
    local m; m="$(_tar_manifest "$1" | grep -o '"RepoTags":\[[^]]*\]' | head -1)"
    [ -n "$m" ] || return 0
    printf '%s' "$m" | sed 's/^"RepoTags":\[//; s/\]$//' | tr ',' '\n' | tr -d '"' | sed '/^$/d'
}

tar_layers() { # $1=包 → 层路径，最后一层在前
    _tar_manifest "$1" | grep -o '"Layers":\[[^]]*\]' | head -1 | sed 's/^"Layers":\[//; s/\]$//' \
        | tr ',' '\n' | tr -d '"' | awk 'NF' | tac
}

_decompress() { # 标准输入 → 标准输出：按头三个字节的魔数选解压方式
    local magic="" hex=""
    LC_ALL=C IFS= read -r -N 3 magic || true
    hex="$(printf '%s' "$magic" | od -An -tx1 | tr -d ' \n')"
    # 读走的三个字节要补回解压器的输入（不是只补回输出）
    case "$hex" in
        1f8b08) { printf '%s' "$magic"; cat; } | gzip -dc ;;
        28b52f) have_cmd zstd || return 1; { printf '%s' "$magic"; cat; } | zstd -dc ;;
        *)      printf '%s' "$magic"; cat ;;
    esac
}

tar_layer_file() { # $1=包 $2=层内路径 → 文件内容（去掉首尾换行）；找不到返回 1
    local layer val
    while IFS= read -r layer; do
        val="$(tar -xOf "$1" "$layer" 2>/dev/null | _decompress 2>/dev/null | tar -xOf - "$2" 2>/dev/null | tr -d '\r\n')" || true
        [ -n "$val" ] || val="$(tar -xOf "$1" "$layer" 2>/dev/null | _decompress 2>/dev/null | tar -xOf - "./$2" 2>/dev/null | tr -d '\r\n')" || true
        if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
    done < <(tar_layers "$1")
    return 1
}

tar_config_json() { # $1=包 → 镜像配置 JSON（单行）
    local cfg; cfg="$(_tar_manifest "$1" | grep -o '"Config":"[^"]*"' | head -1 | cut -d'"' -f4)"
    [ -n "$cfg" ] || return 1
    { tar -xOf "$1" "$cfg" 2>/dev/null || tar -xOf "$1" "./$cfg" 2>/dev/null; } | tr -d '\n'
}

tar_label() { # $1=包 $2=标签名 → 标签值；没有返回 1
    tar_config_json "$1" | grep -o "\"$2\":\"[^\"]*\"" | head -1 | cut -d'"' -f4
}

tar_created() { # $1=包 → 镜像构建时间（UTC）
    tar_config_json "$1" | grep -o '"created":"[^"]*"' | head -1 | cut -d'"' -f4
}

# 包里镜像的 ID（docker images --no-trunc 显示的那一个）：docker save 的包根下有 index.json，
# 其中第一个 manifest 的 digest 就是它（2026-12-04 本机实测，docker 29 + containerd 存储，按镜像 ID 导出的包）。
# 有了它就能在不动镜像的前提下知道「哪个无标签镜像就是包里的这个」。读不出来返回 1
tar_image_id() {
    local idx
    idx="$({ tar -xOf "$1" index.json 2>/dev/null || tar -xOf "$1" ./index.json 2>/dev/null; } | tr -d '\n')"
    printf '%s' "$idx" | grep -o '"digest":"sha256:[0-9a-f]\{64\}"' | head -1 | cut -d'"' -f4
}

# 包完整吗：按每个条目头里的大小算出包应有的长度，和实际长度比。
# 不能靠 tar -t 报错——对能寻址的文件它只读条目头、数据用跳的，数据被截短它不吭声（2026-12-04 实测：
# 掐掉最后一个条目的一大半数据，tar -t 照样返回 0）。docker save 的包结尾是 1024 字节的结束块。
# 只读条目头、不读数据，1.3 GB 的包几秒出结果。
tar_is_intact() {
    local size want=0 tail s
    size="$(file_bytes "$1")" || return 1
    tar -tf "$1" >/dev/null 2>&1 || return 1
    while read -r s; do want=$((want + 512 + (s + 511) / 512 * 512)); done \
        < <(tar -tvf "$1" 2>/dev/null | awk '{print $3}')
    [ "$want" -gt 0 ] || return 1
    tail=$((size - want))
    [ "$tail" -ge 1024 ] && [ "$tail" -le 20480 ] && [ $((tail % 512)) -eq 0 ]
}

# 接口镜像在部署目录里叫什么——生产机的 backend.sh 导入之后按这个标签名找镜像（compose 文件里写的也是它）。
# 仿真的项目可以用环境变量 API_IMAGE 换一个名字
API_IMAGE="${API_IMAGE:-water-erp-api:1.0.0}"

# api_tar_tag_ok <接口包>：包里带的标签里有没有 backend.sh 要找的那个。没有的话 backend.sh 导入之后找不到镜像，
# 会去外网拉取、失败，服务就停着了——所以换之前就要发现
# 包里带的标签，写成一句话里能放的样子（没有就写「没有」）
tar_tags_text() {
    local t
    t="$(tar_repo_tags "$1" | tr '\n' ' ')"
    printf '%s' "${t:-没有}"
}

api_tar_tag_ok() {
    case " $(tar_repo_tags "$1" | tr '\n' ' ') " in *" ${API_IMAGE} "*) return 0 ;; esac
    return 1
}

# 接口镜像的指纹在 app/BUILD_SHA，门户镜像的在 repo/BUILD_SHA
api_fp_of_tar()   { tar_layer_file "$1" app/BUILD_SHA; }
portal_fp_of_tar() { tar_layer_file "$1" repo/BUILD_SHA; }
fp_commit() { local fp="${1%-dirty}"; printf '%s' "${fp##*-g}"; }   # seed-20260708-5653-g50c680a39 → 50c680a39；没有标签的仓库就是整串

# ── 容器里取 HTTP（不依赖宿主机有没有 curl）─────────────────────────────────
# http_via <容器名> <容器内可用的解释器: node|python> <地址> → 正文；失败返回 1
http_via() {
    local name="$1" lang="$2" url="$3"
    case "$lang" in
        node)
            docker exec "$name" node -e \
                "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))" "$url" 2>/dev/null ;;
        python)
            docker exec "$name" python -c \
                "import sys,urllib.request;sys.stdout.write(urllib.request.urlopen(sys.argv[1],timeout=10).read().decode())" "$url" 2>/dev/null ;;
        *) return 2 ;;
    esac
}

# /health 的正文里 online 段的开关：true / false / 空（没有 online 段 = 不带在线识别代码的旧镜像）
json_online_enabled() {
    local seg; seg="$(printf '%s' "$1" | grep -o '"online":{[^}]*}' | head -1)"
    [ -n "$seg" ] || return 0
    if printf '%s' "$seg" | grep -q '"enabled":true'; then echo true; else echo false; fi
}

# ── 等待 ─────────────────────────────────────────────────────────────────────
T0=0
t_start() { T0=$SECONDS; }     # t_start … $(elapsed) = 中间过了几秒
elapsed() { echo $((SECONDS - T0)); }
LAST_STATE=""
# wait_container <容器名> <最多秒> healthy|running：到不了时把最后的状态留在 LAST_STATE 里、返回 1
wait_container() {
    local name="$1" limit="$2" want="$3" t0=$SECONDS
    while :; do
        LAST_STATE="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}无健康检查{{end}}' "$name" 2>/dev/null || echo 不存在)"
        case "$want" in
            healthy) [ "$LAST_STATE" = "running healthy" ] && return 0 ;;
            running) [ "${LAST_STATE%% *}" = "running" ] && return 0 ;;
        esac
        [ $((SECONDS - t0)) -ge "$limit" ] && return 1
        sleep 3
    done
}

# 容器没起来时看日志的最后几行
show_logs() { # <容器名> [行数]
    hr; docker logs --tail "${2:-30}" "$1" 2>&1 | tail -n "${2:-30}"; hr
}

# ── compose 命令 ─────────────────────────────────────────────────────────────
DC=()          # 探测之后是 (docker compose) 或 (docker-compose)；探测之前不要展开
COMPOSE_VER=""
# detect_compose [最低大版本]：优先 docker compose 插件，退而求其次 docker-compose
detect_compose() {
    local major="${1:-0}" v
    DC=(); COMPOSE_VER=""
    if docker compose version >/dev/null 2>&1; then
        DC=(docker compose); COMPOSE_VER="$(docker compose version --short 2>/dev/null || echo '')"
    elif have_cmd docker-compose; then
        DC=(docker-compose); COMPOSE_VER="$(docker-compose version --short 2>/dev/null || echo '')"
    else
        die "找不到 compose 命令：既没有「docker compose」插件，也没有「docker-compose」"
    fi
    info "compose 命令：${DC[*]}（版本 ${COMPOSE_VER:-未知}）"
    v="${COMPOSE_VER#v}"; v="${v%%.*}"
    case "$v" in
        ''|*[!0-9]*) [ "$major" = 0 ] || die "识别不出 compose 的版本号（${COMPOSE_VER:-空}），而这一步要求 v$major 及以上" ;;
        *) [ "$v" -ge "$major" ] || die "这一步要用 compose v$major 及以上，本机是 ${COMPOSE_VER}（命令：${DC[*]}）" ;;
    esac
}

# ── 识别服务的编排文件 ────────────────────────────────────────────────────────
# patch_ocr_compose <编排文件> <镜像标签> <环境文件名> [服务名，默认 ocr]
# 只改这一个服务的块、别的服务不碰；重复跑结果不变。改写后的全文送到标准输出，
# 诊断送到标准错误（RESULT:ok / RESULT:err … / VAR:变量名）。拿不准的写法不改、返回 1。
#   1. 块里 image: water-erp-ocr:<标签> 换成新标签；写成 water-erp-ocr:${变量} 的不改这一行，
#      输出「VAR:变量名」——由调用方去 compose 的插值文件（默认项目目录下的 .env）里设这个变量
#   2. 块里没有 env_file 就在 image 行后面加一段；有列表但缺这个文件就在列表第一项前补一行；
#      行内写法（env_file: xxx 或 env_file: [a, b]）里缺这个文件时不改，交给人处理
patch_ocr_compose() {
    local file="$1" tag="$2" envname="$3" svc="${4:-ocr}"
    awk -v svc="$svc" -v tag="$tag" -v env="$envname" '
        function indent(s) { match(s, /^ */); return RLENGTH }
        function strip(s) { sub(/[[:space:]]+#.*$/, "", s); return s }
        function fail(msg) { printf "RESULT:err %s\n", msg > "/dev/stderr"; exit 1 }
        {
            raw[NR] = $0
            txt[NR] = strip($0)
            ind[NR] = indent(txt[NR])
            n = NR
        }
        END {
            sv = 0
            for (i = 1; i <= n; i++) if (txt[i] ~ /^services:[[:space:]]*$/) { sv = i; break }
            if (!sv) fail("编排里没有顶层 services:")
            cind = -1; send = n + 1
            for (i = sv + 1; i <= n; i++) {
                if (txt[i] ~ /^[[:space:]]*$/) continue
                if (ind[i] == 0) { send = i; break }
                if (cind < 0) cind = ind[i]
            }
            ss = 0
            for (i = sv + 1; i < send; i++) {
                t = txt[i]; sub(/^[[:space:]]*/, "", t)
                if (ind[i] == cind && t ~ ("^\"?" svc "\"?:[[:space:]]*$")) { ss = i; break }
            }
            if (!ss) fail("services 段里找不到服务 " svc)
            se = send
            for (i = ss + 1; i < send; i++) {
                if (txt[i] ~ /^[[:space:]]*$/) continue
                if (ind[i] <= cind) { se = i; break }
            }
            img = 0; ef = 0; listed = 0; inline = 0
            for (i = ss + 1; i < se; i++) {
                if (txt[i] ~ /^[[:space:]]*image:[[:space:]]*["'"'"']?water-erp-ocr([:[:space:]"'"'"']|$)/) {
                    if (img) fail("服务 " svc " 里 image: water-erp-ocr 不止一行")
                    img = i
                }
                if (txt[i] ~ /^[[:space:]]*env_file:[[:space:]]*$/) ef = i
                else if (txt[i] ~ /^[[:space:]]*env_file:[[:space:]]*[^[:space:]]/) inline = i
                t = txt[i]; sub(/^[[:space:]]*-?[[:space:]]*/, "", t); sub(/^env_file:[[:space:]]*/, "", t)
                gsub(/["'"'"']/, "", t)
                if (t == env || t == "./" env) listed = 1
                if (inline && index(txt[i], env) && txt[i] ~ /env_file:/) listed = 1
            }
            if (!img) fail("服务 " svc " 块里找不到 image: water-erp-ocr")
            newimg = ""
            if (raw[img] !~ /water-erp-ocr:[[:space:]]*\$\{/) {
                newimg = raw[img]
                if (!sub(/water-erp-ocr:[^[:space:]"'"'"'#]*/, "water-erp-ocr:" tag, newimg))
                    sub(/water-erp-ocr/, "water-erp-ocr:" tag, newimg)
            } else {
                v = raw[img]; if (match(v, /water-erp-ocr:\$\{[A-Za-z_][A-Za-z0-9_]*/)) {
                    v = substr(v, RSTART, RLENGTH); sub(/.*\$\{/, "", v)
                    printf "VAR:%s\n", v > "/dev/stderr"
                }
            }
            ins_img = ""; ins_ef = ""
            if (!ef) {
                if (inline) {
                    if (!listed) fail("服务 " svc " 的 env_file 是行内写法（后面直接带了文件名），请手工把 " env " 加进去")
                } else {
                    pad = sprintf("%*s", ind[img], "")
                    ins_img = pad "env_file:\n" pad "  - " env
                }
            } else if (!listed) {
                pad = sprintf("%*s", ind[ef] + 2, "")
                ins_ef = pad "- " env
            }
            for (i = 1; i <= n; i++) {
                if (i == img) { print (newimg == "" ? raw[i] : newimg); if (ins_img != "") print ins_img }
                else { print raw[i]; if (i == ef && ins_ef != "") print ins_ef }
            }
            printf "RESULT:ok\n" > "/dev/stderr"
        }' "$file"
}

# set_compose_var <插值文件> <变量名> <值>：有这一行就改，没有就追加
set_compose_var() {
    local f="$1" k="$2" v="$3"
    if grep -qE "^${k}=" "$f" 2>/dev/null; then
        sed -i -E "s|^${k}=.*$|${k}=${v}|" "$f"
    else
        printf '\n# 发布脚本 %s 写入：识别镜像的标签\n%s=%s\n' "$(date '+%F %T')" "$k" "$v" >>"$f"
    fi
}

# 容器是不是这个目录、这份编排管出来的（在别的目录 up 会另起一个同名容器抢 8100 端口）
# 结果留在全局 OCR_LABEL_* 里
OCR_LABEL_PROJECT=""; OCR_LABEL_WORKDIR=""; OCR_LABEL_CONFIG=""; OCR_LABEL_ENVFILE=""; OCR_LABEL_SVC=""
read_ocr_labels() { # $1=容器名
    local name="$1" lbl
    lbl="$(docker inspect -f '{{range $k, $v := .Config.Labels}}{{if or (eq $k "com.docker.compose.project") (eq $k "com.docker.compose.project.working_dir") (eq $k "com.docker.compose.project.config_files") (eq $k "com.docker.compose.project.environment_file") (eq $k "com.docker.compose.service")}}{{$k}}={{$v}}{{"\n"}}{{end}}{{end}}' "$name" 2>/dev/null)" || lbl=""
    OCR_LABEL_PROJECT="$(printf '%s\n' "$lbl" | sed -n 's/^com\.docker\.compose\.project=//p')"
    OCR_LABEL_WORKDIR="$(printf '%s\n' "$lbl" | sed -n 's/^com\.docker\.compose\.project\.working_dir=//p')"
    OCR_LABEL_CONFIG="$(printf '%s\n' "$lbl" | sed -n 's/^com\.docker\.compose\.project\.config_files=//p')"
    OCR_LABEL_ENVFILE="$(printf '%s\n' "$lbl" | sed -n 's/^com\.docker\.compose\.project\.environment_file=//p')"
    OCR_LABEL_SVC="$(printf '%s\n' "$lbl" | sed -n 's/^com\.docker\.compose\.service=//p')"
}

# 容器环境变量里有哪些「名字」（只取等号前面的，值不出口）
container_env_names() { # $1=容器名 → 每行一个名字
    docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | cut -d= -f1
}

# env_value_len <env 文件> <键>：这一行值的长度（没有这一行返回 1）；不回显值
env_value_len() {
    local v
    v="$(grep -E "^$2=" "$1" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^['\"]//" -e "s/['\"]\$//")" || return 1
    [ -n "$v" ] || return 1
    printf '%s' "${#v}"
}

# set_env_switch <env 文件> <开|关：1|0>：OCR_ONLINE_ENABLED 那一行改值，没有这一行就追加
set_env_switch() {
    if grep -qE '^OCR_ONLINE_ENABLED=' "$1"; then
        sed -i -E "s|^OCR_ONLINE_ENABLED=.*$|OCR_ONLINE_ENABLED=$2|" "$1"
    else
        printf 'OCR_ONLINE_ENABLED=%s\n' "$2" >>"$1"
    fi
}

# ── 识别服务：换镜像标签并重建（第 C 步与识别回退共用这一段）──────────────────
# 前提：要换成的镜像已经在本机。用到的全局变量：OCR_DIR（项目目录）、COMPOSE（编排文件，文件名或绝对路径）。
# 做的是——确认现有容器确实是「这个目录、这份编排」的 compose 项目管的 → 备份编排文件 →
#         只改识别服务那一块（image 的标签换成新的，顺带保证 env_file 挂着 .env.ocr）→ 校验 →
#         .env.ocr 没有就新建 → 问一句 → 在原目录、用原文件名、只重建识别这一个服务 → 等 healthy → 核对镜像。
# 成功返回 0：OCR_OLD_TAG（换之前容器用的镜像，可能是空）、OCR_BKP（编排备份）、OCR_SVC 留在全局变量里。
# $3=1 是演练：打印编排文件会怎么改就返回，不动任何东西。失败一律 die。
# $4=1 表示外层已经问过确认、这里不再问（第 D 步开关在线识别时用：镜像标签不变，只按新的环境文件重建）。
# 从改编排文件起到「现在重建？」确认通过之间退出（回答不是 y、没有终端、中途断线/Ctrl-C、改完的编排校验没过），
# 这一次改过的文件由退出收尾 ocr_swap_undo 还原；up 之后的失败不还原，按报错里的办法手工处理
# （同名换了内容、镜像写成 ${变量} 的形式时，那几句办法回不到换之前的样子——报错末尾多说的两句见 ocr_fail_hint）。
ocr_swap_tag() { # $1=新标签 $2=日志文件 $3=演练 0/1 [$4=不再确认 0/1] [$5=不改「上一个版本」的记录 0/1]
    local tag="$1" log="$2" dry="$3" noask="${4:-0}" keep_prev="${5:-0}"
    local name="water-erp-be-ocr" svc penv diag bkp var diag2 msg cmd_text
    read_ocr_labels "$name"
    OCR_OLD_TAG="$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || true)"
    if [ -n "$OCR_OLD_TAG" ]; then
        info "现在的识别容器：镜像 ${OCR_OLD_TAG}，状态 $(docker inspect -f '{{.State.Status}}' "$name")"
        [ -n "$OCR_LABEL_PROJECT" ] || die "现有的识别容器不是 compose 起的（没有 compose 标签）。本脚本只换 compose 项目里的识别服务。
单独用 docker run 起的容器要手工换：docker inspect ${name} 把网络、环境变量、重启策略抄下来，停删后用新镜像照原样再起一个"
        [ "$OCR_LABEL_WORKDIR" = "$OCR_DIR" ] || die "现有的识别容器是在「${OCR_LABEL_WORKDIR}」这个目录下起的项目，而这里要在「${OCR_DIR}」里操作。
在别的目录 up 会另起一个同名容器、抢 8100 端口。改用：--ocr-dir '${OCR_LABEL_WORKDIR}'"
        ok "现有容器是 compose 项目「${OCR_LABEL_PROJECT}」的服务「${OCR_LABEL_SVC:-ocr}」，工作目录 ${OCR_DIR}——对得上"
    else
        warn "本机现在没有 ${name} 这个容器。下面按「它是 ${OCR_DIR} 下这份编排的项目」来处理"
    fi
    case "$COMPOSE" in /*) ;; *) COMPOSE="$OCR_DIR/$COMPOSE" ;; esac
    OCR_COMPOSE_BASE="$(basename "$COMPOSE")"
    [ -f "$COMPOSE" ] || die "找不到编排文件 ${COMPOSE}。现有容器用的是：${OCR_LABEL_CONFIG:-无记录}——用 --compose 指定那个文件"
    if [ -n "$OCR_LABEL_CONFIG" ]; then
        case ",${OCR_LABEL_CONFIG}," in
            *",${OCR_DIR}/${OCR_COMPOSE_BASE},"*) ;;
            *) warn "这次改的编排文件（${COMPOSE}）不是现有容器当时用的那份（${OCR_LABEL_CONFIG}）——两份的内容可能不一样，确认一下" ;;
        esac
    fi
    svc="${OCR_LABEL_SVC:-ocr}"; OCR_SVC="$svc"
    # compose 读插值变量用的文件：现有容器创建时用了哪个就是哪个，没记录就是项目目录下的 .env
    penv="${OCR_LABEL_ENVFILE:-$OCR_DIR/.env}"; penv="${penv%%,*}"; OCR_PENV="$penv"
    OCR_PENV_ARGS=()
    [ "$penv" = "$OCR_DIR/.env" ] || OCR_PENV_ARGS=(--env-file "$penv")

    say "编排文件：备份 → 只改「${svc}」这一块 → 校验"
    bkp="${COMPOSE}.bak-$(date +%Y%m%d-%H%M%S)"
    cp -p "$COMPOSE" "$bkp"; OCR_BKP="$bkp"
    ok "备份：${bkp#$OCR_DIR/}"
    diag="$(mktemp)"; diag2="$(mktemp)"
    if ! patch_ocr_compose "$COMPOSE" "$tag" .env.ocr "$svc" >"${COMPOSE}.tmp-release" 2>"$diag"; then
        msg="$(sed -n 's/^RESULT:err //p' "$diag")"
        rm -f "${COMPOSE}.tmp-release" "$diag" "$diag2"
        die "编排文件没改成功（原样未动）：${msg}
拿不准的写法请手工改两处，都在「${svc}」这个服务下面：
  image: water-erp-ocr:${tag}
  env_file:
    - .env.ocr
改完再跑"
    fi
    var="$(sed -n 's/^VAR://p' "$diag")"
    if [ -n "$var" ]; then
        info "image 写的是 \${${var}} 的形式——标签设进插值文件 ${penv#$OCR_DIR/} 的 ${var}，编排文件这一行不动"
    fi
    echo "编排文件的差异（- 原来的，+ 改完的）："
    diff -u --label 原来的 --label 改完的 "$bkp" "${COMPOSE}.tmp-release" | sed -n '1,40p' || true
    if [ "$dry" = 1 ]; then
        rm -f "${COMPOSE}.tmp-release" "$diag" "$diag2" "$bkp"
        say "演练结束：没改文件、没动容器"
        return 0
    fi
    on_exit ocr_swap_undo
    OCR_SWAP_ARMED=1          # 从这里（第一次动文件：改编排）到确认通过之间退出（回答不是 y、没有终端、中途断线/Ctrl-C、校验没过停下）都算取消——退出收尾还原这一次改过的
    cat "${COMPOSE}.tmp-release" >"$COMPOSE"      # 这样写保留原来的属主与权限
    rm -f "${COMPOSE}.tmp-release"
    if [ -n "$var" ]; then
        # 插值文件先备份：「现在重建？」被拒时按它还原（ocr_swap_undo）；换成了以后备份删掉
        OCR_PENV_TOUCHED=1; OCR_PENV_HAD=0; OCR_PENV_BKP=""
        if [ -f "$penv" ]; then OCR_PENV_HAD=1; OCR_PENV_BKP="${penv}.bak-release-$(date +%Y%m%d-%H%M%S)"; cp -p "$penv" "$OCR_PENV_BKP"; fi
        set_compose_var "$penv" "$var" "$tag"
    fi
    # 环境文件要先建好再校验：编排里挂了它，compose 校验时会去找这个文件
    say "环境文件 ${OCR_DIR}/.env.ocr"
    ensure_env_ocr "$OCR_DIR"
    chmod 600 "$OCR_DIR/.env.ocr"
    if ! ocr_compose config -q 2>"$diag2"; then
        cp -p "$bkp" "$COMPOSE"
        msg="$(head -5 "$diag2")"; rm -f "$diag" "$diag2"
        die "改完的编排文件校验没过，已还原成原来的样子；这一次改过的其余部分（插值文件里设的标签、新建的 .env.ocr）由退出收尾一并还原，见「已经还原」那一句。compose 报的是：
${msg}"
    fi
    rm -f "$diag" "$diag2"
    ok "改完的编排文件校验通过（${OCR_COMPOSE_BASE}）"

    say "重建识别容器"
    cmd_text="${DC[*]}${OCR_PENV_ARGS[@]+ ${OCR_PENV_ARGS[*]}} -f ${OCR_COMPOSE_BASE} up -d --no-deps --force-recreate ${svc}"
    info "将在 ${OCR_DIR} 下执行：${cmd_text}"
    if [ "$noask" != 1 ]; then
        confirm "现在重建？识别服务中断不到 1 分钟——这段时间接口里用到文字识别的功能（上传扫描件的文字提取、AI 分析取正文）会排队或报识别服务不可用，其余功能不受影响。"
    fi
    OCR_SWAP_ARMED=0          # 确认通过（或外层已确认、--yes）：从这往后退出不再走还原——up 之后的失败按报错里的办法手工处理
    ocr_compose up -d --no-deps --force-recreate "$svc" 2>&1 | tee "$log" \
        || die "up 没成功。编排文件已经是改过的——还原：cp -p '${bkp}' '${COMPOSE}'
旧容器可能已经被删了：还原编排文件后 cd ${OCR_DIR} && ${DC[*]} -f ${OCR_COMPOSE_BASE} up -d ${svc} 把旧的起回来（完整输出在 ${log}）$(ocr_fail_hint "$tag")"
    t_start
    if wait_container "$name" 240 healthy; then
        ok "识别容器 healthy（等了 $(elapsed) 秒）"
    else
        warn "识别容器 240 秒内没有 healthy，现在的状态：${LAST_STATE}"
        show_logs "$name" 40
        die "识别服务没起来。把编排文件还原（cp -p '${bkp}' '${COMPOSE}'）后，cd ${OCR_DIR} && ${DC[*]} -f ${OCR_COMPOSE_BASE} up -d --no-deps --force-recreate ${svc} 换回旧的$(ocr_fail_hint "$tag")"
    fi
    local now
    now="$(docker inspect -f '{{.Config.Image}}' "$name")"
    [ "$now" = "water-erp-ocr:${tag}" ] || die "容器用的镜像是「${now}」，不是 water-erp-ocr:${tag}——编排没生效，或者这个标签被别的镜像占着。
把编排文件还原（cp -p '${bkp}' '${COMPOSE}'）后重建可以换回旧的$(ocr_fail_hint "$tag")"
    ok "容器用的镜像：${now}"
    # 只在真的换了镜像时记「上一个版本」——回退脚本拿它当默认值；标签没变的那次重建（开关在线识别）不能覆盖它。
    # 回退本身也不改这份记录（keep_prev）：记的始终是「上一次往前换之前的那一个」。不然回退一次以后记录里就成了
    # 被换掉的那个坏版本，再跑一次回退就又把它换回来（2026-12-04 仿真里实测到：连跑两次，第二次把坏版本换回来了）
    [ "$keep_prev" = 1 ] || [ -z "$OCR_OLD_TAG" ] || [ "$OCR_OLD_TAG" = "water-erp-ocr:${tag}" ] || printf '%s\n' "$OCR_OLD_TAG" >"$OCR_DIR/.release-prev-tag"
    [ -z "$OCR_PENV_BKP" ] || rm -f "$OCR_PENV_BKP"      # 换成了，插值文件的备份用不着了
}

# 在识别服务的目录里执行一条 compose 命令（自动带上它的插值文件与编排文件）
ocr_compose() { ( cd "$OCR_DIR" && "${DC[@]}" ${OCR_PENV_ARGS[@]+"${OCR_PENV_ARGS[@]}"} -f "$OCR_COMPOSE_BASE" "$@" ); }

# ensure_env_ocr <目录>：没有 .env.ocr 就新建（开关 0、密钥留空、权限 600）；已有的不动。
# 新建了把 ENV_OCR_CREATED 设成 1。恒返回 0——在 set -e 的脚本里，用返回值表示「新建了」会让脚本直接中止
ENV_OCR_CREATED=0
ensure_env_ocr() {
    local d="$1"
    ENV_OCR_CREATED=0
    if [ -f "$d/.env.ocr" ]; then
        info "已经有了，不动（开关 $(grep -E '^OCR_ONLINE_ENABLED=' "$d/.env.ocr" | tail -1 | cut -d= -f2-)，密钥$(env_value_len "$d/.env.ocr" DEEPSEEK_API_KEY >/dev/null 2>&1 && echo 已填 || echo 还没填)）"
        return 0
    fi
    ENV_OCR_CREATED=1
    ( umask 077; cat >"$d/.env.ocr" <<ENVEOF
# 识别服务的在线识别开关与密钥——compose 经 env_file 注入容器。权限 600，不要拷进仓库或聊天记录。
# 改完必须重建容器才生效：bash 24-be-ocr-online.sh（开 / 关），或者
#   cd ${d} && ${DC[*]} -f ${OCR_COMPOSE_BASE} up -d --no-deps --force-recreate ${OCR_SVC}
# 开关：1 = 扫描页发往在线识别端点；0 = 全部本机识别
OCR_ONLINE_ENABLED=0
# 在线识别用的密钥：开启前填上，只填值、不加引号
DEEPSEEK_API_KEY=
ENVEOF
    )
    ok "新建好了（开关 0、密钥留空、权限 600）。打开在线识别之前要把密钥填进去"
    return 0
}

# ── 前端机：用一份门户包换掉全部门户（第 30 步与门户回退共用这一段）──────────────
# 前提：调用方已经核对过这份包是完整的、指纹是要上的那个版本。用到的全局变量：FRONT_DIR。
# portal.sh 的做法是：停删全部门户容器 → 删掉所有名字带 portal 的镜像 → 导入包 → 把「第一个无标签镜像」
# 打成 water-erp-portal:1.0.0 → 起全部门户（门户包是按镜像 ID 导出的，导入后本身就是无标签镜像）。
# 「第一个」是 docker 列出来的第一个，也就是最新的那一个。所以导入之后，无标签镜像里最新的那一个必须是包里的镜像：
#   · 现在就在的、不比新包旧的无标签镜像会被错认成新镜像——门户等于没换、跑的是别的镜像，表面上看不出来。
#     其中不是门户容器在用的（谁下的说不清）：停下，交给人处理。
#     其中是门户容器正在用的（上一次有人手工 docker rmi -f 掉了它的标签才会这样）：本步先给它临时挂一个
#     名字里不带 portal 的标签，portal.sh 就不会认错它；换完摘掉。
#   · 带着标签的门户镜像不用管：portal.sh 先停删容器、再删它，那时没有容器用它，整个镜像被删掉，不会留下来。
#   · 比新包旧的无标签镜像不受影响，提一句就行。
#   · 这里不提前导入新包来「先看一眼」——旧镜像会因此变成无标签的，多一个变量。
# 门户镜像在这台机器上叫什么（portal.sh 导入后打的标签；编排文件里写的也是它）。仿真的项目可以换
PORTAL_IMAGE="${PORTAL_IMAGE:-water-erp-portal:1.0.0}"
PORTAL_HOLD_IMAGE="${PORTAL_HOLD_IMAGE:-water-erp-fe-hold}"     # 临时标签的前缀，名字里不能带 portal
HELD_TAGS=""
_drop_portal_holds() {
    local id
    for id in ${HELD_TAGS:-}; do
        docker rmi "${PORTAL_HOLD_IMAGE}:${id:0:12}" >/dev/null 2>&1 \
            || warn "临时标签 ${PORTAL_HOLD_IMAGE}:${id:0:12} 没摘掉（还有容器在用这个镜像）。确认不用了以后：docker rmi ${PORTAL_HOLD_IMAGE}:${id:0:12}"
    done
}
portal_deploy_tar() { # $1=门户包 $2=日志文件 $3=原来的包挪成什么后缀（prev 或 failed）
    local new="$1" log="$2" keep="$3"
    local cur="$FRONT_DIR/water-erp-portal.tar" old="$FRONT_DIR/water-erp-portal.${keep}.tar"
    local services s p path want_fp new_sha bad="" got pkg_created pkg_epoch pkg_id newer older id created size _ running hold c
    need_cmd docker; need_cmd docker-compose "（portal.sh 用的是这个命令）"
    for f in docker-compose.portal-run.yml portal.sh; do
        [ -f "$FRONT_DIR/$f" ] || die "${FRONT_DIR} 里没有 ${f}——这个脚本只是包着 portal.sh 跑，不替代它"
    done
    want_fp="$(portal_fp_of_tar "$new")" || die "门户包 ${new} 里读不到 repo/BUILD_SHA——包坏了，或者不是这套出包脚本出的"
    tar_is_intact "$new" || die "${new} 不完整（列不到底，是截断的包）"
    new_sha="$(sha256_of "$new")"
    pkg_created="$(tar_created "$new")"; pkg_epoch="$(to_epoch "$pkg_created")"    # 取不到按 0 算（这时任何无标签镜像都算危险）
    pkg_id="$(tar_image_id "$new" || true)"                                          # 包里镜像的 ID，读不出来就不做「镜像 ID」那一步核对

    say "机器上没有标签的镜像"
    running="$(docker ps -aq --filter name=water-portal- 2>/dev/null | while read -r c; do docker inspect -f '{{.Image}}' "$c" 2>/dev/null; done | sort -u)"
    newer=""; older=0; hold=""
    while read -r id created size _; do
        [ -n "$id" ] || continue
        [ "$id" != "${pkg_id:-没有}" ] || continue            # 就是包里的镜像自己（上次导入过）：portal.sh 认出它正是对的
        if [ "$(to_epoch "$created")" -lt "$pkg_epoch" ]; then older=$((older + 1)); continue; fi
        case "$running" in
            *"$id"*) hold="${hold} ${id#sha256:}" ;;
            *) newer="${newer}  ${id:7:12}  $(human_bytes "$size")  构建于 ${created}" ;;
        esac
    done < <(untagged_images)
    if [ -n "$newer" ]; then
        die "机器上有不比新包（构建于 ${pkg_created}）旧的无标签镜像：
${newer}
portal.sh 导入新包后，会把 docker 列出的第一个无标签镜像（最新的那一个）打成 ${PORTAL_IMAGE}——
会是上面这些，而不是新包。结果等于门户没换、跑的是别的镜像，而且从表面上看不出来。
处理办法：确认不要了的 docker rmi <镜像ID>；要留着的改一个名字里不带 portal 的标签（portal.sh 会删掉所有名字带 portal 的镜像）：
  docker tag <镜像ID> <名字>:<标签>
处理完再跑"
    fi
    if [ "$older" = 0 ]; then ok "没有"; else info "有 ${older} 个，都比新包旧，不受影响（portal.sh 取的是最新的那一个）。上线稳定后可以清掉：docker image prune"; fi
    if [ -n "$hold" ]; then
        warn "现在门户容器用的镜像（${hold} ）本身没有标签，又不比新包旧：portal.sh 导入之后会把它错认成新包。
本步先给它临时挂一个名字里不带 portal 的标签（${PORTAL_HOLD_IMAGE}:<镜像ID>），portal.sh 就不会动它、也不会认错；
换完以后标签摘掉——那时没有容器再用它，镜像随之删除（和它带着 portal 标签时 portal.sh 的处理一样）"
        for id in $hold; do
            docker tag "sha256:${id}" "${PORTAL_HOLD_IMAGE}:${id:0:12}" || die "给镜像 ${id:0:12} 挂临时标签失败——docker 报的错见上一行。没有改动任何东西"
        done
        HELD_TAGS="$hold"; on_exit _drop_portal_holds
    fi

    say "把包放到 portal.sh 要找的位置"
    if [ -f "$cur" ] && [ "$(sha256_of "$cur")" != "$new_sha" ]; then
        mv -f "$cur" "$old"
        ok "原来的包挪成 ${old#$FRONT_DIR/}（指纹 $(portal_fp_of_tar "$old" || echo 读不出)）"
    fi
    if ! { [ -f "$cur" ] && [ "$(sha256_of "$cur")" = "$new_sha" ]; }; then cp "$new" "$cur"; fi
    [ "$(sha256_of "$cur")" = "$new_sha" ] || die "拷到 ${cur} 之后哈希对不上——磁盘有问题？"
    ok "${cur#$FRONT_DIR/} 已就位（指纹 ${want_fp}）"

    services="$(list_portal_services)"
    info "将由 ${FRONT_DIR}/portal.sh 执行：停删全部门户容器 → 删掉所有名字带 portal 的旧镜像 → 导入新包并打上标签 → 重新启动"
    info "门户：${services}"
    confirm "现在换？所有门户中断 1–3 分钟，这段时间页面打不开（接口不受影响）。"
    ( cd "$FRONT_DIR" && bash ./portal.sh ) 2>&1 | tee "$log" \
        || die "portal.sh 没跑完——门户此刻可能是停着的！先看上面的输出（完整记录在 ${log}）。
原来的包留在 ${old#$FRONT_DIR/}，用它再来一遍：bash ${HERE}/39-fe-rollback.sh"

    say "等门户容器健康"
    t_start; bad=""
    for s in $services; do
        wait_container "water-portal-${s#portal-}" 420 healthy || bad="$bad ${s#portal-}"
    done
    if [ -n "$bad" ]; then
        docker ps -a --filter name=water-portal --format '  {{.Names}}  {{.Status}}'
        for p in $bad; do
            echo "water-portal-${p} 日志的最后几行："
            docker logs --tail 15 "water-portal-$p" 2>&1 | sed 's/^/  /'
        done
        die "这些门户 7 分钟内没有 healthy：${bad}
要把原来的包换回来：bash ${HERE}/39-fe-rollback.sh"
    fi
    ok "${services}都 healthy（等了 $(elapsed) 秒）"

    say "核对每个容器里的代码指纹"
    if [ -n "$pkg_id" ]; then
        bad=""
        for s in $services; do
            p="${s#portal-}"
            got="$(docker inspect -f '{{.Image}}' "water-portal-$p" 2>/dev/null || true)"
            [ "$got" = "$pkg_id" ] || bad="$bad ${p}"
        done
        [ -z "$bad" ] || die "这些容器用的不是包里的镜像（镜像 ID 对不上）：${bad}
——portal.sh 把别的镜像打成了 ${PORTAL_IMAGE}（多半是比新包新的无标签镜像，看 docker images -f dangling=true）。
处理掉那个镜像（docker rmi <镜像ID>，或者改一个名字里不带 portal 的标签）以后，用 39-fe-rollback.sh 换回去，或者重跑本步"
        ok "每个容器用的都是包里的那个镜像（ID ${pkg_id:7:12}）"
    fi
    bad=""
    for s in $services; do
        p="${s#portal-}"
        got="$(docker exec "water-portal-$p" cat /repo/BUILD_SHA 2>/dev/null | tr -d '\r\n')"
        if [ "$got" = "$want_fp" ]; then ok "water-portal-${p}：${got}"; else bad="$bad ${p}（${got:-读不出}）"; fi
    done
    [ -z "$bad" ] || die "这些容器里跑的不是这次的代码：${bad}
——portal.sh 把别的镜像打成了 ${PORTAL_IMAGE}。按上面「无标签镜像」那段处理掉以后，用 39-fe-rollback.sh 换回去，或者重跑本步"

    say "逐个探活（容器里访问自己）"
    for s in $services; do
        p="${s#portal-}"; path="/"; [ "$p" = 3005 ] && path="/login"
        if http_via "water-portal-$p" node "http://127.0.0.1:${p}${path}" >/dev/null; then
            ok "端口 ${p} 有应答"
        else
            warn "端口 ${p} 没应答——稍后从浏览器再探一次；一直不通看 docker logs water-portal-${p}"
        fi
    done
    PORTAL_DEPLOYED_FP="$want_fp"
}

# portal.sh 那条「docker images -f dangling=true」会列出的镜像里，真正没有标签的那些。每行「镜像ID 构建时间(秒) 字节数」。
# 候选必须用 portal.sh 的同一条命令取——两种镜像存储下列表行为不一样（2026-12-04 本机实测：配 containerd 存储的
# docker，不带过滤的 docker images -q 根本不列无标签镜像，带 dangling=true 过滤又会把带标签的列进来），
# 所以再逐个看 RepoTags 把有标签的剔掉。
untagged_images() {
    local id
    docker images -f dangling=true -q 2>/dev/null | sort -u | while read -r id; do
        [ -n "$id" ] || continue
        docker image inspect -f '{{.Id}} {{.Created}} {{.Size}} {{.RepoTags}}' "$id" 2>/dev/null
    done | awk '$NF == "[]" { print $1, $2, $3 }'
}
# 构建时间（docker 给的带时区、包里的是 UTC）统一换成秒再比
to_epoch() { date -d "$1" +%s 2>/dev/null || echo 0; }

# 门户服务名（portal-3002 …）从编排文件里读；读不出来用默认的六个。容器名约定是 water-portal-<端口>
list_portal_services() {
    local s
    s="$(cd "$FRONT_DIR" && if [ -f .env.fronted ]; then docker-compose -f docker-compose.portal-run.yml --env-file .env.fronted config --services
        else docker-compose -f docker-compose.portal-run.yml config --services; fi 2>/dev/null | tr '\n' ' ' || true)"
    printf '%s' "${s:-portal-3002 portal-3004 portal-3005 portal-3006 portal-3007 portal-3011 }"
}

# ── 识别服务：合成扫描件与冒烟 ────────────────────────────────────────────────
# 3 页纯图片 PDF（没有文字层，必须走识别）。每页句子里有一个四位数字，
# 是核对识别结果用的关键词：第 1 页 1234、第 2 页 5678、第 3 页 2468。
OCR_SMOKE_TOKENS="1234 5678 2468"
OCR_PDFGEN_PY='
import os, sys, pymupdf
TEXTS = [
    "第一章 投标函。本项目投标报价为 1234 万元，工期 180 日历天。",
    "第二章 已标价工程量清单。安全文明施工费 5678 元，暂列金额 90 元。",
    "第三章 项目管理机构。项目经理注册证书编号 2468 号，有效期至 2030 年。",
]
out = sys.argv[1]
src = pymupdf.open(); doc = pymupdf.open()
for i, text in enumerate(TEXTS, 1):
    sp = src.new_page(width=595, height=842)
    lines = ["测 试 扫 描 件 第 %d 页" % i] + [text[j:j + 14] for j in range(0, len(text), 14)]
    y = 130
    for line in lines:
        sp.insert_text((60, y), line, fontname="china-s", fontsize=26)
        y += 56
    pix = sp.get_pixmap(dpi=150)
    pg = doc.new_page(width=595, height=842)
    pg.insert_image(pg.rect, pixmap=pix)
doc.save(out, deflate=True)
chk = pymupdf.open(out)
n = sum(len(p.get_text()) for p in chk)
print("合成件 %d 页、文字层字符 %d、%d 字节" % (chk.page_count, n, os.path.getsize(out)))
sys.exit(0 if chk.page_count == 3 and n == 0 else 1)
'

# make_ocr_smoke_pdf <识别镜像> <输出文件>：在镜像里生成（镜子里有 PyMuPDF 与中文字体，打包机不用另装）
make_ocr_smoke_pdf() {
    local img="$1" out="$2"
    docker run --rm -i --user "$(id -u):$(id -g)" -v "$(dirname "$out"):/out" --entrypoint python "$img" \
        -c "$OCR_PDFGEN_PY" "/out/$(basename "$out")"
}

# 在识别容器里打 /ocr（容器自己调自己的 127.0.0.1:8100，不依赖宿主机端口与 curl）
#   ocr_smoke_via <容器名> <PDF 文件> <auto|local>
# 只用标准库。核对前把全角数字归一、去掉空白——本机引擎会把 1234 认成「１234」。
# 输出一行：OK … / FAIL …；返回 0 表示这一路通了
OCR_SMOKE_PY='
import json, re, sys, unicodedata, urllib.error, urllib.request, uuid
data = sys.stdin.buffer.read(); engine = sys.argv[1]; tokens = ["1234", "5678", "2468"]
b = uuid.uuid4().hex; parts = []
def add(name, value, filename=None, ctype=None):
    h = "Content-Disposition: form-data; name=\"%s\"" % name
    if filename: h += "; filename=\"%s\"" % filename
    body = value if isinstance(value, bytes) else value.encode("utf-8")
    parts.append(("--%s\r\n%s\r\n" % (b, h)).encode("utf-8")
                 + (("Content-Type: %s\r\n" % ctype).encode("utf-8") if ctype else b"") + b"\r\n" + body + b"\r\n")
add("engine", engine); add("file", data, "smoke.pdf", "application/pdf")
body = b"".join(parts) + ("--%s--\r\n" % b).encode("utf-8")
req = urllib.request.Request("http://127.0.0.1:8100/ocr", data=body, method="POST",
                             headers={"Content-Type": "multipart/form-data; boundary=%s" % b})
try:
    with urllib.request.urlopen(req, timeout=900) as r: status, raw = r.status, r.read()
except urllib.error.HTTPError as e: status, raw = e.code, e.read()
try: j = json.loads(raw)
except Exception: print("FAIL 接口回了不是 JSON 的内容（状态 %s）" % status); sys.exit(1)
pages = j.get("pages") or []
norm = lambda s: re.sub(r"\s+", "", unicodedata.normalize("NFKC", s or ""))
hit = sum(1 for i, t in enumerate(tokens) if i < len(pages) and t in norm(pages[i].get("text")))
sources = sorted(set(str(p.get("source")) for p in pages))
print("状态 %s | engine=%s | 页数 %s | source=%s | 关键词 %d/%d" % (status, j.get("engine"), j.get("page_count"), ",".join(sources), hit, len(tokens)))
sys.exit(0 if status == 200 and j.get("page_count") == 3 and hit >= 2 else 1)
'
ocr_smoke_via() {
    docker exec -i "$1" python -c "$OCR_SMOKE_PY" "$3" <"$2"
}

# 识别容器的出网探测：容器能不能连到在线识别端点（只打印状态码或异常类名，不带任何密钥）
# 返回 0=通（打印出了 HTTP 状态码）；1=不通；2=容器里没有 httpx（旧镜像，没有在线识别代码）
ocr_egress_probe() { # $1=容器名
    local out
    out="$(docker exec "$1" python -c "
import sys
try:
    import httpx
except ImportError:
    print('NOHTTPX'); sys.exit(2)
try:
    print(httpx.get('https://api.deepseek.com/', timeout=10).status_code)
except Exception as e:
    print(type(e).__name__); sys.exit(1)
" 2>/dev/null)"; local rc=$?
    case "$rc" in
        0) echo "出网探测：通（端点有应答，HTTP ${out}；没带密钥时回 401 一类是正常的）" ;;
        1) echo "出网探测：不通（${out:-连接失败}）" ;;
        2) echo "出网探测：没做（这个镜像里没有在线识别用的 httpx）" ;;
        *) echo "出网探测：没做成（docker exec 失败）" ;;
    esac
    return $rc
}

# ── 识别镜像：版本号、进镜像的文件（第 0 步预检用）────────────────────────────────
# ocr_service_version <services/ocr 目录> → main.py 里 app = FastAPI(… version="x.y.z") 的版本号；读不出来返回 1
ocr_service_version() {
    local v
    v="$(sed -n 's/^app = FastAPI(.*version="\([^"]*\)").*/\1/p' "$1/main.py" | head -1)"
    [ -n "$v" ] || return 1
    printf '%s\n' "$v"
}

# ocr_image_sources <services/ocr 目录> → 每行一个会进镜像的文件（相对这个目录）：Dockerfile 里 COPY 的源文件
# （续行也算，目标不算，--chown 之类参数不算——与 test_dockerfile.py 的 copied_files() 同一口径，自测有对照）＋
# requirements-prod.txt ＋ Dockerfile。「识别镜像的代码变没变」看的就是这些
ocr_image_sources() {
    {
        awk '
            /^[[:space:]]*COPY[[:space:]]/ { incopy = 1; n = 0 }
            incopy {
                line = $0; sub(/\\$/, "", line)
                m = split(line, w, /[[:space:]]+/)
                for (i = 1; i <= m; i++) if (w[i] != "" && w[i] != "COPY" && w[i] !~ /^--/) toks[++n] = w[i]
                if ($0 ~ /\\$/) next
                for (i = 1; i < n; i++) print toks[i]
                incopy = 0
            }' "$1/Dockerfile"
        printf '%s\n' requirements-prod.txt Dockerfile
    } | awk '!seen[$0]++'
}
# ── 识别服务的单测（第 1 步出包前的闸）─────────────────────────────────────────────
# 结果留在 OCR_UNITTEST_LINE（写进清单：通过 N 条 / 跳过）与 OCR_TESTS_RAN（条数）
OCR_UNITTEST_LINE=""; OCR_TESTS_RAN=""
# ocr_unittest <services/ocr 目录> <日志文件> <跳过 0/1>：用这个目录自己的 .venv 跑 unittest discover，完整输出写进日志文件。
# 没过、.venv 里没有解释器 → die。.venv 比依赖清单旧只提醒：克隆、导出会刷新文件时间，不代表依赖真的旧了；
# 出包脚本对 .venv 只读、不碰（start.sh 发现依赖清单更新会把它整个重建，要几分钟）
ocr_unittest() {
    local d="$1" log="$2" skip="${3:-0}"
    OCR_UNITTEST_LINE=""; OCR_TESTS_RAN=""
    if [ "$skip" = 1 ]; then OCR_UNITTEST_LINE="跳过"; warn "按 --skip-ocr-tests 跳过识别服务的单测（清单里记「跳过」）"; return 0; fi
    [ -x "$d/.venv/bin/python" ] || die "${d}/.venv 里没有解释器，识别服务的单测跑不了。在 ${d} 下照 start.sh 的做法建一个（几分钟）：
    python3 -m venv --clear .venv && .venv/bin/pip install --upgrade pip && .venv/bin/pip install -r requirements.txt && touch .venv/.ready
或者这一轮不跑单测：--skip-ocr-tests（清单里记「跳过」）"
    if [ -f "$d/.venv/.ready" ] && [ "$d/requirements.txt" -nt "$d/.venv/.ready" ]; then
        warn "${d}/.venv 可能比 requirements.txt 旧（单测照跑）。依赖确实变过的话在 ${d} 下重建：rm -r .venv && bash start.sh"
    fi
    # 有超时（OCR_UNITTEST_TIMEOUT，缺省 900 秒）：用例挂住时第 1 步不能一直等一个没人看的日志；
    # 本机没有 timeout 命令就照原样跑（不限时）
    local rc=0 tmo="${OCR_UNITTEST_TIMEOUT:-900}"
    if have_cmd timeout; then
        ( cd "$d" && timeout "$tmo" .venv/bin/python -m unittest discover ) >"$log" 2>&1 || rc=$?
    else
        ( cd "$d" && .venv/bin/python -m unittest discover ) >"$log" 2>&1 || rc=$?
    fi
    if [ "$rc" = 124 ]; then
        die "识别服务的单测 ${tmo} 秒没跑完，不出包（多半是用例挂住了）。完整输出在 $(tilde "$log")。修好以后从第 0 步重新开始；确实要跳过：--skip-ocr-tests"
    elif [ "$rc" != 0 ]; then
        local failed
        failed="$(grep -E '^(FAIL|ERROR):' "$log" | head -5)"
        if [ -n "$failed" ]; then
            die "识别服务的单测没过，不出包。没过的用例：
$(printf '%s\n' "$failed" | sed 's/^/    /')
完整输出在 $(tilde "$log")。修好以后从第 0 步重新开始；确实要跳过：--skip-ocr-tests"
        else
            die "识别服务的单测没跑起来（输出里没有用例失败行），不出包。完整输出在 $(tilde "$log")。
多半是解释器或环境坏了——在 ${d} 下照 start.sh 的做法重建 .venv（几分钟）：
    python3 -m venv --clear .venv && .venv/bin/pip install --upgrade pip && .venv/bin/pip install -r requirements.txt && touch .venv/.ready
或者这一轮不跑单测：--skip-ocr-tests（清单里记「跳过」）"
        fi
    fi
    # 退出码是 0 还不够：一条都没跑（Ran 0 tests）、输出里数不出跑了几条，也不算过——这两种情况下「没过」当然不会有
    OCR_TESTS_RAN="$(sed -n 's/^Ran \([0-9]*\) tests\?.*/\1/p' "$log" | tail -1 || true)"
    [ -n "$OCR_TESTS_RAN" ] || die "识别服务的单测跑完了，可数不出跑了几条（输出里没有「Ran N tests」这一行）——不算通过，不出包。
看一眼 $(tilde "$log")；确实要跳过：--skip-ocr-tests"
    [ "$OCR_TESTS_RAN" -gt 0 ] || die "识别服务的单测一条都没跑（Ran 0 tests）——不算通过，不出包。多半是用例文件没被发现。
看一眼 $(tilde "$log")；确实要跳过：--skip-ocr-tests"
    OCR_UNITTEST_LINE="通过 ${OCR_TESTS_RAN} 条"
    ok "识别服务的单测通过（${OCR_UNITTEST_LINE#通过 }；完整输出在 $(tilde "$log")）"
}

# ── 文字页冒烟（第 1 步冒烟一多验的一条：有文字层的页直接读文字层，不走识别）──────────
# make_ocr_text_pdf <识别镜像> <输出文件>：在镜像里生成一页带文字层的 PDF——一行标记加一段说明，够快速路径的
# 字符数（OCR_TEXT_LAYER_MIN_CHARS，缺省 100）。标记固定是 OCR-REL-SMOKE-TEXT-7Q2K，ocr_text_smoke_via 回头找它
OCR_TEXTPDF_PY='
import sys, pymupdf
doc = pymupdf.open(); page = doc.new_page()
page.insert_text((72, 120), "OCR-REL-SMOKE-TEXT-7Q2K")
page.insert_textbox(pymupdf.Rect(72, 150, 540, 400),
    "This page is generated by the release scripts. It checks that a page with a real text layer "
    "is read from that text layer directly, without going through the recognition engine. "
    "The marker OCR-REL-SMOKE-TEXT-7Q2K must come back verbatim.")
doc.save(sys.argv[1]); doc.close()
'
make_ocr_text_pdf() {
    local img="$1" out="$2"
    docker run --rm -i --user "$(id -u):$(id -g)" -v "$(dirname "$out"):/out" --entrypoint python "$img" \
        -c "$OCR_TEXTPDF_PY" "/out/$(basename "$out")"
}

# ocr_text_smoke_via <容器名> <PDF 文件>：在识别容器里以 engine=local 打 /ocr（只用标准库），输出一行；
# 返回 0 = 状态 200、1 页、这一页的来源是 text-layer、标记原样回来了。不看每一页的 engine（文字层那一页的
# 页记录没有这个键；应答顶层的 engine 是 local，比对它说明不了这一页走的哪条路）
OCR_TEXTSMOKE_PY='
import json, sys, urllib.error, urllib.request, uuid
data = sys.stdin.buffer.read(); marker = "OCR-REL-SMOKE-TEXT-7Q2K"
b = uuid.uuid4().hex
def part(name, value, filename=None, ctype=None):
    h = "Content-Disposition: form-data; name=\"%s\"" % name
    if filename: h += "; filename=\"%s\"" % filename
    body = value if isinstance(value, bytes) else value.encode("utf-8")
    return (("--%s\r\n%s\r\n" % (b, h)).encode("utf-8")
            + (("Content-Type: %s\r\n" % ctype).encode("utf-8") if ctype else b"") + b"\r\n" + body + b"\r\n")
body = part("engine", "local") + part("file", data, "text.pdf", "application/pdf") + ("--%s--\r\n" % b).encode("utf-8")
req = urllib.request.Request("http://127.0.0.1:8100/ocr", data=body, method="POST",
                             headers={"Content-Type": "multipart/form-data; boundary=%s" % b})
try:
    with urllib.request.urlopen(req, timeout=120) as r: status, raw = r.status, r.read()
except urllib.error.HTTPError as e: status, raw = e.code, e.read()
try: j = json.loads(raw)
except Exception: print("FAIL 接口回了不是 JSON 的内容（状态 %s）" % status); sys.exit(1)
pages = j.get("pages") or []
src = ",".join(sorted(set(str(p.get("source")) for p in pages)))
hit = marker in "".join(p.get("text") or "" for p in pages)
print("状态 %s | 页数 %s | source=%s | 标记%s" % (status, j.get("page_count"), src, "在" if hit else "不在"))
sys.exit(0 if status == 200 and j.get("page_count") == 1 and src == "text-layer" and hit else 1)
'
ocr_text_smoke_via() {
    docker exec -i "$1" python -c "$OCR_TEXTSMOKE_PY" <"$2"
}
# ── 同名标签换了内容：给被换掉的构建留一个标签（第 C 步用）─────────────────────────────
# docker load 遇到本机已有的同名标签，会把标签挪给新构建，原来那个构建还在、只是没了标签。三包同源，
# 每一轮发布都重新构建识别镜像——识别代码没变、标签不变的那一轮，换下来的就是这个样子
OCR_REPLACED_TAG=""; OCR_REPLACED_IMAGE=""; OCR_REPLACED_SAME_LAYERS=0
# ocr_keep_replaced <镜像名> <载入之前这个标签指向的镜像 ID>：载入之后同一个标签换成了别的构建，
# 就给原来那个构建打 water-erp-ocr:prev-<标签>-<时间>，标签名放进 OCR_REPLACED_TAG、返回 0；
# 载入之前没有这个标签、还是同一个构建、原来的构建已经不在了 → OCR_REPLACED_TAG 为空、返回 1
ocr_keep_replaced() {
    local image="$1" before="$2" now lay_old lay_new
    OCR_REPLACED_TAG=""; OCR_REPLACED_IMAGE=""; OCR_REPLACED_SAME_LAYERS=0
    [ -n "$before" ] || return 1
    now="$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)"
    [ -n "$now" ] && [ "$now" != "$before" ] || return 1
    if ! docker image inspect "$before" >/dev/null 2>&1; then
        warn "本机 ${image} 原来那个构建（${before:7:12}）导入之后找不到了，留不了回退用的标签"
        return 1
    fi
    # 两个构建的文件层（RootFS.Layers）相同 → 只是来源标签不同（每一轮发布都重新构建、带上当轮的提交号），
    # 谈不上「内容不同」；读不到任何一边的文件层时按不同算（说「内容不同」是保守的那一句）
    lay_old="$(docker image inspect -f '{{json .RootFS.Layers}}' "$before" 2>/dev/null || true)"
    lay_new="$(docker image inspect -f '{{json .RootFS.Layers}}' "$now" 2>/dev/null || true)"
    if [ -n "$lay_old" ] && [ "$lay_old" = "$lay_new" ]; then OCR_REPLACED_SAME_LAYERS=1; fi
    OCR_REPLACED_TAG="water-erp-ocr:prev-${image#water-erp-ocr:}-$(date +%Y%m%d-%H%M%S)"
    docker tag "$before" "$OCR_REPLACED_TAG" 2>/dev/null || {
        OCR_REPLACED_TAG=""
        die "给原来的构建（${before:7:12}）打留档标签失败（docker tag）。先别接着换容器——换了以后回退不到它。
手工打上再重跑本步：docker tag ${before} water-erp-ocr:prev-${image#water-erp-ocr:}-$(date +%Y%m%d-%H%M%S)"
    }
    OCR_REPLACED_IMAGE="$image"
}
# ── 换之前容器跑的那个构建，现在叫什么（第 C 步用）────────────────────────────────────
# 同名换了内容的时候，容器创建时用的名字（比如 water-erp-ocr:1.4.0）已经让给新的构建，容器里跑的还是原来那个。
# 回退脚本是按镜像名换的：名字指着别的构建，按它回退就回不到换之前跑的那个。所以导入之后先看一眼——
#   · 名字还指着容器在跑的构建：就是这个名字，什么都不动；
#   · 名字指着别的构建了：这个构建现在叫什么就叫什么——找已有的留档标签（water-erp-ocr:prev-<标签>-<时间>，按镜像 ID 比），
#     没有就打一个；同时记进 OCR_REPLACED_TAG、把 OCR_NAME_MOVED 设成 1（回退记录、失败时的提示都看这两个）。
# 名字定得下来返回 0，结果放在 OCR_RUNNING_NAME；没有这个容器，或者容器创建时用的名字不是 water-erp-ocr:… 的样子而定不下来，返回 1
OCR_RUNNING_NAME=""; OCR_NAME_MOVED=0
ocr_running_name() { # $1=容器名
    local name="$1" cfg id cur t
    OCR_RUNNING_NAME=""; OCR_NAME_MOVED=0
    cfg="$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || true)"   # 容器创建时用的镜像名
    id="$(docker inspect -f '{{.Image}}' "$name" 2>/dev/null || true)"           # 容器里跑的那个镜像（完整 ID）
    [ -n "$cfg" ] && [ -n "$id" ] || return 1
    cur="$(docker image inspect -f '{{.Id}}' "$cfg" 2>/dev/null || true)"        # 这个名字现在指着谁
    if [ "$cur" = "$id" ]; then OCR_RUNNING_NAME="$cfg"; return 0; fi
    case "$cfg" in water-erp-ocr:*) ;; *) return 1 ;; esac      # 别的仓库名、镜像 ID：留档标签的名字定不成 water-erp-ocr:prev-… 的样子
    OCR_NAME_MOVED=1
    for t in $(docker images water-erp-ocr --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true); do
        case "$t" in water-erp-ocr:prev-*) ;; *) continue ;; esac
        [ "$(docker image inspect -f '{{.Id}}' "$t" 2>/dev/null)" = "$id" ] || continue
        OCR_RUNNING_NAME="$t"; OCR_REPLACED_TAG="$t"; OCR_REPLACED_IMAGE="$cfg"; return 0
    done
    OCR_REPLACED_TAG="water-erp-ocr:prev-${cfg#water-erp-ocr:}-$(date +%Y%m%d-%H%M%S)"
    docker tag "$id" "$OCR_REPLACED_TAG" 2>/dev/null || {
        OCR_REPLACED_TAG=""
        die "换之前容器跑的那个构建（${id:7:12}）的名字已经让给别的构建了，给它打留档标签失败（docker tag）。先别接着换容器——换了以后回退不到它。
手工打上再重跑本步：docker tag ${id} water-erp-ocr:prev-${cfg#water-erp-ocr:}-$(date +%Y%m%d-%H%M%S)"
    }
    OCR_RUNNING_NAME="$OCR_REPLACED_TAG"; OCR_REPLACED_IMAGE="$cfg"
}
# ── 换容器以后的失败提示里多说的两句（ocr_swap_tag 里 up 之后的三处报错用）──────────────
# 那三处报错让人「还原编排文件、把旧的起回来」。下面两种情况照做回不到换之前的样子，所以多说一句：
#   · 容器创建时用的名字让给了新的构建（同名换了内容，ocr_running_name 置的 OCR_NAME_MOVED）：编排文件还原了，写的还是那个名字，
#     起回来的还是新的构建——要回去得按留档标签回退；
#   · 镜像写成 ${变量} 的形式（ocr_swap_tag 置的 OCR_PENV_TOUCHED）：插值文件里的标签也改了，编排文件的备份管不到它。
# 结果打到标准输出（接在 die 的消息后面），没有要说的就是空
ocr_fail_hint() { # $1=这次要换成的标签
    local tag="${1:-}" out=""
    if [ "${OCR_NAME_MOVED:-0}" = 1 ] && [ -n "${OCR_REPLACED_TAG:-}" ]; then
        out="
这一次是同名换了内容：water-erp-ocr:${tag} 现在是新的构建，只还原编排文件，起回来的还是它，不是换之前容器跑的那个。要回去：bash ${HERE}/29-be-rollback.sh ocr --to ${OCR_REPLACED_TAG}"
    fi
    if [ "${OCR_PENV_TOUCHED:-0}" = 1 ]; then
        if [ "$OCR_PENV_HAD" = 1 ]; then
            out="${out}
插值文件 ${OCR_PENV} 里的标签也已经改成 ${tag} 了（还原 cp -p '${OCR_PENV_BKP}' '${OCR_PENV}'）"
        else
            out="${out}
插值文件 ${OCR_PENV} 是这一次新建的（还原 rm '${OCR_PENV}'）"
        fi
    fi
    printf '%s' "$out"
}
# ── 「现在重建？」被拒以后还原（ocr_swap_tag 的退出收尾）───────────────────────────────
# ocr_swap_tag 改编排文件、设插值变量、建 .env.ocr 都在问「现在重建？」之前。布防（OCR_SWAP_ARMED=1）从第一次
# 动文件（改编排）起、到确认通过撤防——退出时还布着防（回答不是 y、没有终端、提问之前断线/Ctrl-C、校验没过停下），
# 这里把这一次改过的还原：编排文件取回备份、插值变量还原、这次新建的 .env.ocr 删掉。容器本来就没动。
# up 之后的失败不经过这里——那时旧容器可能已经没了，按报错里的办法手工还原
OCR_SWAP_ARMED=0; OCR_PENV_TOUCHED=0; OCR_PENV_HAD=0; OCR_PENV_BKP=""
ocr_swap_undo() {
    [ "${OCR_SWAP_ARMED:-0}" = 1 ] || return 0
    OCR_SWAP_ARMED=0
    local done=""
    if [ -n "${OCR_BKP:-}" ]; then
        if [ -f "$OCR_BKP" ]; then
            if cat "$OCR_BKP" >"$COMPOSE" 2>/dev/null; then rm -f "$OCR_BKP"; done="${done} 编排文件"
            else warn "编排文件没还原成——手工还原：cp -p '${OCR_BKP}' '${COMPOSE}'"; fi
        else
            warn "编排文件的备份（${OCR_BKP}）不在了，编排文件没还原——要是它已经被手工还原过就没关系；不对的话照当时的差异手工改回"
        fi
    fi
    if [ "${OCR_PENV_TOUCHED:-0}" = 1 ]; then
        OCR_PENV_TOUCHED=0
        if [ "$OCR_PENV_HAD" = 1 ]; then
            if cat "$OCR_PENV_BKP" >"$OCR_PENV" 2>/dev/null; then rm -f "$OCR_PENV_BKP"; done="${done} 插值文件"
            else warn "插值文件没还原成——手工还原：cp -p '${OCR_PENV_BKP}' '${OCR_PENV}'"; fi
        else
            rm -f "$OCR_PENV" && done="${done} 新建的插值文件"
        fi
    fi
    if [ "${ENV_OCR_CREATED:-0}" = 1 ]; then rm -f "$OCR_DIR/.env.ocr"; ENV_OCR_CREATED=0; done="${done} 新建的 .env.ocr"; fi
    [ -z "$done" ] || info "提问之前改过的文件已经还原：${done# }。容器没动"
    # 同名换了内容的那一次：镜像已经导入，这个标签现在指着包里的构建——不说的话，读的人以为「什么都没改」
    if [ -n "${OCR_REPLACED_TAG:-}" ] && [ -n "${OCR_REPLACED_IMAGE:-}" ]; then
        info "镜像已经导入：${OCR_REPLACED_IMAGE} 现在指着包里的构建，原来的构建留作 ${OCR_REPLACED_TAG}（回退记录也指着它）。
要让这个标签指回原来的构建：docker tag ${OCR_REPLACED_TAG} ${OCR_REPLACED_IMAGE}"
    fi
}
# free_bytes <目录>：这个目录所在文件系统还剩多少字节
free_bytes() { df -Pk "$1" | awk 'NR==2{printf "%.0f", $4*1024}'; }   # printf 而不是 print：大数不会被 awk 写成科学计数法
# human_bytes <字节数>
human_bytes() { awk -v b="$1" 'BEGIN{split("B KB MB GB TB",u," ");i=1;while(b>=1024&&i<5){b/=1024;i++}printf "%.1f %s",b,u[i]}'; }
# file_bytes <文件>
file_bytes() { stat -c %s "$1"; }
