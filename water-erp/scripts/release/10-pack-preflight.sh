#!/usr/bin/env bash
# 打包机 · 第 0 步：出包前预检
#
# 做什么：
#   只读检查——在 main 上、指纹不带 -dirty、没有会进镜像的未提交文件、已推送且 CI 绿、
#             磁盘够、没有别的出包在跑；
#   把现有的包备份到「生产包备份」目录，并记下每个包的指纹（旧包是回退手段，
#             第 1 步的两个打包脚本一上来就会删旧 tar）；
#   建本轮发布目录（默认 ~/桌面/部署/release/<时间>-g<提交>）并写 env.sh，后面的步骤都读它。
#
# 用法：bash scripts/release/10-pack-preflight.sh [--skip-ci] [--allow-untracked] [--ocr-tag 1.4.0]
#   --skip-ci          不查「已推送」与「CI 绿」——确实要打未推送的提交时用，清单里会记上没核对
#   --allow-untracked  工作区里有没提交、又会被打进镜像的文件时照常往下走（清单里记下这些文件）
#   --ocr-tag 标签     识别镜像的标签。不带就是 services/ocr/main.py 里的版本号（app = FastAPI(… version="x.y.z")）——
#                      版本号是标签的唯一来源：改了进镜像的代码，先升版本号再出包
#
# 环境变量（都有默认值）：
#   REPO          ERP 仓库根
#   DEPLOY_DIR    放包的目录（两个打包脚本也在这里）
#   BACKUP_ROOT   旧包备份到哪
#   GIT_PROXY     访问远端仓库走的代理
#   GH_PROXY      查 CI 用的 http 代理
#   CI_REPO_SLUG  查 CI 用哪个 GitHub 仓库（owner/名字），默认从 origin 的地址取
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

REPO="${REPO:-/home/asus/桌面/ERP}"
WE="$REPO/water-erp"
DEPLOY_DIR="${DEPLOY_DIR:-/home/asus/桌面/部署}"
BACKUP_ROOT="${BACKUP_ROOT:-/home/asus/桌面/生产包备份}"
REL_ROOT="$DEPLOY_DIR/release"
GIT_PROXY="${GIT_PROXY:-socks5://127.0.0.1:7897}"
GH_PROXY="${GH_PROXY:-http://127.0.0.1:7897}"
NEED_FREE_BYTES=$((30 * 1024 * 1024 * 1024))
err="$(umask 077; mktemp)"; on_exit "rm -f '$err'"   # 存放 git / gh 的报错原文，只在出错时取头几行给人看
n=0

SKIP_CI=0; ALLOW_UNTRACKED=0; OCR_TAG=""; OCR_TAG_SET=0
while [ $# -gt 0 ]; do
    case "$1" in
        --skip-ci) SKIP_CI=1 ;;
        --allow-untracked) ALLOW_UNTRACKED=1 ;;
        --ocr-tag) OCR_TAG="${2:?--ocr-tag 后面要带标签}"; OCR_TAG_SET=1; shift ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
# 标签的唯一来源是代码里的版本号（services/ocr/main.py）；显式给了 --ocr-tag 才用给的
if [ "$OCR_TAG_SET" = 0 ]; then
    OCR_TAG="$(ocr_service_version "$WE/services/ocr" || true)"
    case "$OCR_TAG" in
        '') die "读不出识别服务的版本号——${WE}/services/ocr/main.py 里应有 app = FastAPI(title=\"OCR Service\", version=\"x.y.z\") 这一行。
请核对那一行；确实要指定标签：--ocr-tag 标签" ;;
        *[!0-9.]*) die "识别服务的版本号是「${OCR_TAG}」，不像 x.y.z（只有数字和点）——${WE}/services/ocr/main.py。
请核对那一行；确实要指定标签：--ocr-tag 标签" ;;
    esac
fi
if [ "$OCR_TAG_SET" = 1 ]; then
    case "$OCR_TAG" in ''|*[!A-Za-z0-9._-]*) die "--ocr-tag「${OCR_TAG}」不是合法的镜像标签（只能有字母、数字、点、横线、下划线）" ;; esac
fi

# ── 1 工具与出包脚本 ──────────────────────────────────────────────────────────
say "1. 工具与出包脚本"
for c in git docker sha256sum tar gzip; do need_cmd "$c"; done
docker info >/dev/null 2>&1 || die "docker 守护进程连不上（docker info 失败）"
for f in backend.sh front.sh; do
    [ -f "$DEPLOY_DIR/$f" ] || die "${DEPLOY_DIR} 里没有 ${f}——第 1 步是包着它跑的，不替代它"
done
# 两个出包脚本写死的构建目录
[ -d "$WE/backend" ] || die "找不到 ${WE}/backend（backend.sh 在这里构建接口镜像）"
[ -f "$WE/backend/docker-compose.backend.yml" ] || die "找不到 ${WE}/backend/docker-compose.backend.yml"
[ -f "$WE/docker-compose.frontend.yml" ] || die "找不到 ${WE}/docker-compose.frontend.yml（front.sh 在这里构建门户镜像）"
[ -f "$WE/.env.frontend" ] || die "找不到 ${WE}/.env.frontend（front.sh 构建门户镜像要用）"
[ -f "$WE/services/ocr/Dockerfile" ] || die "找不到 ${WE}/services/ocr/Dockerfile"
ok "工具齐全，docker 守护进程能连上，出包脚本和它们要用的文件都在"

# ── 2 分支与指纹 ─────────────────────────────────────────────────────────────
say "2. 分支与代码指纹"
branch="$(git -C "$REPO" rev-parse --abbrev-ref HEAD)"
[ "$branch" = main ] || die "现在在分支「${branch}」上。发布只从 main 出包；要打别的分支请手工跑 ${DEPLOY_DIR} 里的两个脚本"

fp="$(git -C "$REPO" describe --always --dirty)"
full="$(git -C "$REPO" rev-parse HEAD)"
case "$fp" in
    *-dirty)
        die "代码指纹带着 -dirty（${fp}）：已跟踪的文件里有没提交的改动，会被打进镜像而指纹看不出来。先提交或撤掉：
$(git -C "$REPO" -c core.quotePath=false status --porcelain | grep -v '^??' | head -20)" ;;
esac
short="$(fp_commit "$fp")"
case "$full" in "$short"*) ;; *) die "指纹「${fp}」里的提交号对不上 HEAD（${full}）" ;; esac
ok "分支 main，提交 ${short}，指纹 ${fp}"

# ── 3 未提交的文件 ───────────────────────────────────────────────────────────
say "3. 没提交、又会被打进镜像的文件"
untracked="$(untracked_in_context | sed '/^[[:space:]]*$/d' | sort || true)"
if [ -n "$untracked" ]; then
    n="$(printf '%s\n' "$untracked" | wc -l)"
    if [ "$ALLOW_UNTRACKED" = 1 ]; then
        warn "有 ${n} 个未提交文件会进镜像，按 --allow-untracked 放行（清单里会记下）："
        printf '%s\n' "$untracked" | head -20 | sed 's/^/     /'
    else
        die "下面这些文件没提交、又不在 .dockerignore 的排除范围里，会被打进镜像而指纹里看不出来（共 ${n} 个）。
提交它们，或者挪出仓库目录；确实要带上就用 --allow-untracked：
$(printf '%s\n' "$untracked" | head -20)"
    fi
else
    ok "没有"
fi
# 记下这份清单的样子：第 1 步出包前后各核对一次，打包中途多出没提交的文件就停
untracked_sha="$(printf '%s' "$untracked" | sha256sum | cut -d' ' -f1)"

# ── 4 已推送、CI 绿 ──────────────────────────────────────────────────────────
say "4. 已推送、CI 绿"
ci_line="未核对（--skip-ci）"
if [ "$SKIP_CI" = 1 ]; then
    warn "跳过了「已推送」与「CI 绿」的核对——出的包没有 CI 背书，清单里会记上"
else
    need_cmd gh "（查 CI）"; need_cmd jq "（读 CI 的结果）"
    remote_head="$(git -C "$REPO" -c http.proxy="$GIT_PROXY" -c https.proxy="$GIT_PROXY" \
        ls-remote origin refs/heads/main 2>"$err" | awk '{print $1}' || true)"
    [ -n "$remote_head" ] || die "连不上远端仓库（代理 ${GIT_PROXY}）：$(head -c 300 "$err")。确认网络后重试，或用 --skip-ci"
    if [ "$remote_head" != "$full" ]; then
        git -C "$REPO" -c http.proxy="$GIT_PROXY" -c https.proxy="$GIT_PROXY" fetch -q origin main 2>/dev/null || true
        ab="$(git -C "$REPO" rev-list --left-right --count "${full}...${remote_head}" 2>/dev/null || true)"
        die "本地 main 和远端 main 不是同一个提交：本地 ${short}，远端 ${remote_head:0:9}$([ -n "$ab" ] && printf '（本地领先 %s、落后 %s）' "${ab%%[[:space:]]*}" "${ab##*[[:space]]}")。
先推送、等 CI 绿了再出包——CI 核对的是远端上的提交。确实要打本地这个提交，用 --skip-ci"
    fi
    slug="${CI_REPO_SLUG:-}"
    if [ -z "$slug" ]; then
        remote_url="$(git -C "$REPO" remote get-url origin)"
        case "$remote_url" in
            git@github.com:*) slug="${remote_url#git@github.com:}" ;;
            ssh://git@github.com/*) slug="${remote_url#ssh://git@github.com/}" ;;
            https://github.com/*) slug="${remote_url#https://github.com/}" ;;
            *) die "认不出 origin 的地址属于哪个 GitHub 仓库（${remote_url}）。用环境变量 CI_REPO_SLUG=owner/名字 指定" ;;
        esac
        slug="${slug%.git}"
    fi
    runs="$(env HTTPS_PROXY="$GH_PROXY" https_proxy="$GH_PROXY" \
        gh api "repos/${slug}/actions/runs?head_sha=${full}&per_page=30" 2>"$err")" \
        || die "查 CI 失败（gh 没登录，或代理 ${GH_PROXY} 不通）：$(head -c 300 "$err")。网络问题解决后重试，或用 --skip-ci"
    ci_line="$(printf '%s' "$runs" | jq -r '
        [.workflow_runs[] | select(.path == ".github/workflows/ci.yml")]
        | sort_by(.run_number) | last
        | if . == null then "none" else "\(.id)|\(.status)|\(.conclusion)|\(.html_url)" end' 2>"$err")" \
        || die "读不懂 GitHub 回的 CI 记录：$(head -c 300 "$err")"
    [ "$ci_line" != none ] || die "远端上没有提交 ${short} 的 CI 记录——刚推送的话等一分钟再试"
    IFS='|' read -r run_id run_status run_conclusion run_url <<<"$ci_line"
    if [ "$run_status" != completed ]; then
        die "提交 ${short} 的 CI 还没跑完（${run_status}）：${run_url}
CI 两个作业大约要 7 分钟，等它跑完再出包"
    fi
    [ "$run_conclusion" = success ] || die "提交 ${short} 的 CI 没过（${run_conclusion}）：${run_url}"
    jobs="$(env HTTPS_PROXY="$GH_PROXY" https_proxy="$GH_PROXY" \
        gh api "repos/${slug}/actions/runs/${run_id}/jobs?per_page=100" 2>"$err" \
        | jq -r '[.jobs[] | "\(.name)=\(.conclusion)"] | join(" ")' 2>"$err")" \
        || die "查 CI 作业明细失败：$(head -c 300 "$err")"
    v=""; e=""
    for j in $jobs; do
        case "$j" in validate=*) v="${j#validate=}" ;; e2e=*) e="${j#e2e=}" ;; esac
    done
    [ "$v" = success ] && [ "$e" = success ] || die "CI 的两个作业没有都通过（${jobs}）：${run_url}"
    ok "已推送，CI 绿（${jobs}）"
    ci_line="${run_url}"
fi

# ── 5 没有别的出包在跑 ──────────────────────────────────────────────────────
say "5. 有没有别的出包在跑"
mkdir -p "$REL_ROOT"
busy="$(packing_now || true)"
[ -z "$busy" ] || die "出包脚本正在跑（${busy}）——两个脚本同时跑会同时写同一个 tar。等它跑完再来"
take_lock "$REL_ROOT/.lock"
ok "没有"

# ── 6 磁盘 ───────────────────────────────────────────────────────────────────
say "6. 磁盘"
free="$(free_bytes "$DEPLOY_DIR")"
[ "$free" -ge "$NEED_FREE_BYTES" ] || die "${DEPLOY_DIR} 所在磁盘只剩 $(human_bytes "$free")，出三个包（含备份旧包、镜像层）要 $(human_bytes "$NEED_FREE_BYTES") 以上"
ok "放包的目录所在磁盘剩余 $(human_bytes "$free")"
docker_free="$(free_bytes "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)")"
[ "$docker_free" -ge "$NEED_FREE_BYTES" ] || die "docker 数据目录所在磁盘只剩 $(human_bytes "$docker_free")，要 $(human_bytes "$NEED_FREE_BYTES") 以上"

# ── 7 备份现有的包 ───────────────────────────────────────────────────────────
say "7. 备份现有的包到 ${BACKUP_ROOT}"
bk="$BACKUP_ROOT/$(date +%Y%m%d-%H%M%S)-发布前"
for t in "$DEPLOY_DIR"/water-erp-*.tar; do
    [ -e "$t" ] || continue
    name="$(basename "$t")"
    size="$(file_bytes "$t")"
    sha="$(sha256_of "$t")"
    done_before=""
    while IFS= read -r cand; do
        if [ "$(sha256_of "$cand")" = "$sha" ]; then done_before="$(dirname "$cand")"; break; fi
    done < <(find "$BACKUP_ROOT" -mindepth 2 -maxdepth 2 -type f -name "$name" -size "${size}c" 2>/dev/null)
    if [ -n "$done_before" ]; then
        info "${name}：备份里已有一模一样的（$(tilde "$done_before")）"
        continue
    fi
    mkdir -p "$bk"
    cp -p "$t" "$bk/"
    case "$name" in
        water-erp-api.tar) f="$(api_fp_of_tar "$t" || echo 读不出指纹)" ;;
        water-erp-portal.tar) f="$(portal_fp_of_tar "$t" || echo 读不出指纹)" ;;
        *) f="$(tar_label "$t" org.opencontainers.image.revision || echo 没有来源标签)" ;;
    esac
    printf '%s  %s  %s  %s\n' "$name" "$f" "$(human_bytes "$size")" "$(date -r "$t" '+%F %T')" >>"$bk/指纹.txt"
    info "${name}（$(human_bytes "$size")）→ $(tilde "$bk")   指纹 ${f}"
done
if [ -d "$bk" ]; then
    ok "备份完成，各自的指纹记在 $(tilde "$bk")/指纹.txt"
    warn "旧包的指纹：$(tr -s ' \n' ' ' <"$bk/指纹.txt")——生产机上现跑的版本如果不是其中最新的一个，回退包要从别处找"
else
    ok "没有需要备份的旧包"
fi

# 同一个标签以前出过包没有：出包目录里现有的同标签识别包，和这次要出的装的是不是同一份代码。
# 标签来自版本号，而第 1 步每一轮都重新构建识别镜像（三包同源）——识别代码没变的发布，再出一遍同标签的包是常态；
# 代码变了、版本号没升才是问题：同一个标签不装两份不同的代码。放在备份之后：旧包先备份好再停
say "7 附：识别镜像同标签的旧包"
old_ocr="$DEPLOY_DIR/water-erp-ocr-${OCR_TAG}.tar"
old="$( [ -f "$old_ocr" ] && tar_label "$old_ocr" org.opencontainers.image.revision || true)"
if [ ! -f "$old_ocr" ]; then
    info "出包目录里没有 water-erp-ocr-${OCR_TAG}.tar——这个标签第一次出包"
elif [ -z "$old" ]; then
    info "现有的 water-erp-ocr-${OCR_TAG}.tar 没有来源标签，判断不了识别代码变没变，往下走"
elif [ "$old" = "$full" ]; then
    info "现有的 water-erp-ocr-${OCR_TAG}.tar 就是这次提交出的（上一轮没发出去，或中途中断后重来）"
elif ! git -C "$REPO" cat-file -e "${old}^{commit}" 2>/dev/null; then
    warn "现有的 water-erp-ocr-${OCR_TAG}.tar 的来源提交 ${old:0:9} 在本地找不到，判断不了识别代码变没变，往下走"
else
    srcs="$(ocr_image_sources "$WE/services/ocr" | sed "s|^|$WE/services/ocr/|" | tr '\n' ' ')"
    changed=""
    if ! changed="$(git -C "$REPO" diff --name-only "$old" "$full" -- $srcs 2>/dev/null)"; then
        warn "和现有的 water-erp-ocr-${OCR_TAG}.tar 比对没做成（git diff 没跑成），判断不了识别代码变没变，往下走"
    else
        changed="$(printf '%s' "$changed" | tr '\n' ' ')"
        # 方向：这次的提交比旧包的来源新才说「新」——从旧分支出热修包时 HEAD 反而更旧，停是对的，话只说「不同」
        if git -C "$REPO" merge-base --is-ancestor "$old" "$full" 2>/dev/null; then dirm="新"; else dirm="不同（这次的提交不比旧包的来源新——比如从旧分支出热修包）"; fi
        if [ -z "$changed" ]; then
            info "现有的 water-erp-ocr-${OCR_TAG}.tar（来源 ${old:0:9}）之后进镜像的文件没有变化——这次只是随三包重新构建"
        elif [ "$OCR_TAG_SET" = 1 ]; then
            warn "进镜像的文件和现有的 water-erp-ocr-${OCR_TAG}.tar（来源 ${old:0:9}）${dirm}：${changed% }
按 --ocr-tag 的指定用同一个标签"
        elif [ "$dirm" = 新 ]; then
            die "识别镜像的代码变了，版本号没升。进镜像的文件比现有的 water-erp-ocr-${OCR_TAG}.tar（来源 ${old:0:9}）新：
    ${changed% }
同一个标签不装两份不同的代码。两条路：
  · 升版本号：改 ${WE}/services/ocr/main.py 里的 version=\"…\"（两份编排里的默认标签、Dockerfile 头注释里的构建命令一并改），
    提交、推送、等 CI 绿，从第 0 步重新开始；
  · 确认就用这个标签（比如现有那个包没发出去、不要了）：--ocr-tag ${OCR_TAG}"
        else
            die "识别镜像的代码和现有的 water-erp-ocr-${OCR_TAG}.tar ${dirm}。有变化的文件：
    ${changed% }
同一个标签不装两份不同的代码。两条路：
  · 升版本号：改 ${WE}/services/ocr/main.py 里的 version=\"…\"（两份编排里的默认标签、Dockerfile 头注释里的构建命令一并改），
    提交、推送、等 CI 绿，从第 0 步重新开始；
  · 确认就用这个标签（确认旧包作废、不再用它）：--ocr-tag ${OCR_TAG}"
        fi
    fi
fi

# ── 8 建本轮发布目录 ─────────────────────────────────────────────────────────
say "8. 本轮发布目录"
REL="$REL_ROOT/$(date +%Y%m%d-%H%M%S)-g${short}"
mkdir -p "$REL"
cat >"$REL/env.sh" <<EOF
# 本轮发布——由 10-pack-preflight.sh 生成；11、12 步都读它。手工改这里等于改发布基线，别改。
RELEASE_TS="$(date '+%F %T')"
RELEASE_BRANCH="${branch}"
RELEASE_COMMIT="${short}"
RELEASE_COMMIT_FULL="${full}"
RELEASE_FP="${fp}"
UNTRACKED_SHA="${untracked_sha}"
OCR_TAG="${OCR_TAG}"
CI_CHECK="${ci_line}"
UNTRACKED_NOTE="$([ "$ALLOW_UNTRACKED" = 1 ] && printf '放行了 %s 个未提交文件' "$n" || echo 无)"
EOF
ok "已写 $(tilde "$REL")/env.sh"

say "预检通过"
cat <<EOF
     打包提交   ${short}（${fp}）
     CI         ${ci_line}
     识别镜像   water-erp-ocr:${OCR_TAG}$([ "$OCR_TAG_SET" = 1 ] || printf '（取自 main.py 的版本号）')
     发布目录   ${REL}

下一步：bash $(tilde "$HERE")/11-pack-build.sh
（三个包串行出，第一次要几十分钟到一个多小时，层有缓存就快；建议放在 tmux 里跑，终端断了脚本会跟着停）
EOF
