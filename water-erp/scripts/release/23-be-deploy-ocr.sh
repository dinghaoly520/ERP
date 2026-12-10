#!/usr/bin/env bash
# 后端机（10.60.14.14）· 第 C 步：换识别镜像（在线开关先关着）
#
# 做什么：
#   导入新镜像，核对其中的来源标签是不是打包提交；
#   备份编排文件，只改识别服务那一块：image 的标签换成新的，没有 env_file 就挂上 .env.ocr；
#   .env.ocr 不存在就新建一份（开关 0、密钥留空、权限 600）——已存在的不动；
#   在原目录、用原文件名 up（只重建识别这一个服务）→ 等健康；
#   核对镜像、/health 的 online 段、容器里的变量名；探一次容器到在线识别端点的出网（给第 D 步铺路）。
# 旧的识别镜像不删，留着回退。
#   本机已有同名的标签、而包里是另一个构建时（三包同源，识别代码没变的发布也会再出一遍同标签的包）不拦：
#   原来那个构建留一个 water-erp-ocr:prev-<标签>-<时间> 的标签；换之前容器跑的就是它的话（容器创建时用的名字已经让给新的构建），
#   导入一出完就把回退记录改指这个留档标签——之后停在哪儿（来源标签核对、「现在重建？」、换完以后的核对），按记录回退都回得到它。
#   在改编排文件之后到「现在重建？」确认之间的任何退出（回答不是 y、没有终端、中途断线/Ctrl-C、改完的编排校验没过）：
#   这一次改过的文件都会还原，容器不动；导入时留的档和回退记录留着。
#
# 用法：bash 23-be-deploy-ocr.sh [--staging 目录] [--ocr-dir /root/ocr] [--compose 文件] [--tag 标签]
#            [--dry-run] [--drill] [--yes]
#   --dry-run  只导出编排文件会怎么改（导入了镜像、核对了来源标签，然后停），不改文件、不动容器
#   --drill    演练：拿本机已有的旧镜像把流程走一遍（没有包也行；不核对来源标签，/health 没有 online 段也算过）
#              必须搭配 --dry-run（只看会怎么改）或 --yes（真把旧镜像换上去练一遍再回退）——光用它不是干跑，
#              会停下说明这一点。上线前想先熟悉一遍就用它，例如 --drill --tag 1.3.0 --dry-run
# 环境变量：OCR_DIR（默认 /root/ocr）
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

OCR_DIR="${OCR_DIR:-/root/ocr}"
COMPOSE="docker-compose.ocr-bundled.yml"; TAG=""
STAGING="$HERE"; ASSUME_YES=0; DRY=0; DRILL=0
while [ $# -gt 0 ]; do
    case "$1" in
        --staging) STAGING="${2:?--staging 后面要带目录}"; shift ;;
        --ocr-dir) OCR_DIR="${2:?--ocr-dir 后面要带目录}"; shift ;;
        --compose) COMPOSE="${2:?--compose 后面要带文件}"; shift ;;
        --tag) TAG="${2:?--tag 后面要带标签}"; shift ;;
        --dry-run) DRY=1 ;;
        --drill) DRILL=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
# --drill 只是放宽核对（拿本机已有的旧镜像走流程），不是干跑——光用它要停下说清楚，
# 别让人看见「演练」两个字就以为不会动真格（改编排、建 .env.ocr、重建容器、写回退记录都是真的）
if [ "$DRILL" = 1 ] && [ "$DRY" != 1 ] && [ "$ASSUME_YES" != 1 ]; then
    die "--drill 不是干跑——不带 --dry-run 就是真换（改编排文件、建 .env.ocr、重建容器、写回退记录）。
只想看会怎么改：加 --dry-run；真要拿旧镜像把换一遍练熟（换完可回退）：再加 --yes"
fi
STAGING="$(cd "$STAGING" 2>/dev/null && pwd)" || die "进不了中转目录：$STAGING"
OCR_DIR="$(cd "$OCR_DIR" 2>/dev/null && pwd)" || die "进不了识别服务的目录：${OCR_DIR}。它在哪，看现有容器：
  docker inspect -f '{{ index .Config.Labels \"com.docker.compose.project.working_dir\" }}' water-erp-be-ocr"
need_cmd docker
detect_compose 2      # 现在的识别容器是 compose 2.24 建的，换它的编排要用 v2

MAN="$STAGING/manifest.txt"
want="$(mval "$MAN" RELEASE_COMMIT)"; want_full="$(mval "$MAN" RELEASE_COMMIT_FULL)"
[ -n "$want" ] && [ -n "$want_full" ] || die "中转目录里没有 manifest.txt（或者缺字段）——它是打包机生成的，要和包放在一起"
[ -n "$TAG" ] || TAG="$(mval "$MAN" OCR_TAG)"
[ -n "$TAG" ] || die "不知道要换成哪个标签：--tag，或者 manifest.txt 里要有 OCR_TAG"
IMAGE="water-erp-ocr:${TAG}"
TAR="$STAGING/water-erp-ocr-${TAG}.tar"
NAME="water-erp-be-ocr"
[ "$DRILL" = 1 ] && warn "演练模式：不核对镜像的来源标签，/health 没有 online 段也算过"
info "要换成的镜像：${IMAGE}（打包提交 ${want}）"
prev_id=""; OCR_REPLACED_TAG=""

# ── 1 镜像 ───────────────────────────────────────────────────────────────────
say "1. 导入镜像"
if [ -f "$TAR" ]; then
    if [ "$DRY" = 1 ]; then
        info "［演练］将执行：sha256 核对 + docker load -i ${TAR}"
        if [ -n "$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || true)" ]; then
            info "［演练］本机已经有 ${IMAGE}。真跑时导入之后它如果换成了别的构建，原来那个构建会留一个回退用的标签（water-erp-ocr:prev-…）"
        fi
    else
        ( cd "$STAGING" && grep " ${TAR##*/}\$" SHA256SUMS.backend | sha256sum -c - ) || die "识别镜像包不完整或被动过——回打包机重拷（12-pack-ship.sh --only backend）"
        prev_id="$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || true)"     # 导入之前这个标签指向的镜像（完整 ID）
        docker load -i "$TAR"
        # 导入一出完就留档、改回退记录，赶在后面所有可能停下的地方之前：docker load 之后被换掉的构建已经没了名字，
        # 这一刻不留档，停在哪儿它都是找不回来的
        if [ -n "$prev_id" ] && ocr_keep_replaced "$IMAGE" "$prev_id"; then
            if [ "$OCR_REPLACED_SAME_LAYERS" = 1 ]; then
                warn "本机原来的 ${IMAGE} 和包里的文件层相同，只差来源标签（每一轮发布都重新构建识别镜像、来源标签是当轮提交号，识别代码没变的发布也会这样）。原来的构建留作 ${OCR_REPLACED_TAG}，回退时可以用它"
            else
                warn "本机原来的 ${IMAGE} 和包里的是两个构建（标签相同、内容不同）。原来的构建留作 ${OCR_REPLACED_TAG}，回退时可以用它"
            fi
        fi
        if ocr_running_name "$NAME" && [ "$OCR_NAME_MOVED" = 1 ]; then
            printf '%s\n' "$OCR_RUNNING_NAME" >"$OCR_DIR/.release-prev-tag"
            info "换之前容器跑的就是被换掉的那个构建，它的名字已经让给包里的构建了——现在叫 ${OCR_RUNNING_NAME}，回退记录指向它（容器没动，照常在跑）"
        fi
    fi
else
    [ "$DRILL" = 1 ] || die "中转目录里没有 ${TAR#$STAGING/}"
    warn "演练：没有镜像包，直接用本机已有的 ${IMAGE}"
fi
if [ "$DRILL" = 1 ]; then
    :                                   # 演练用的是本机现有的旧镜像，不核对来源标签
elif [ "$DRY" = 1 ]; then
    info "［演练］真跑时导入之后会核对：本机有 ${IMAGE}，它的来源标签是打包提交 ${want}"
else
    docker image inspect "$IMAGE" >/dev/null 2>&1 || die "导入之后本机还是没有 ${IMAGE}——包里的标签不对，或者导入失败了"
    got="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE")"
    [ "$got" = "$want_full" ] || die "本机 ${IMAGE} 的来源标签是「${got}」，不是打包提交 ${want}。这个标签名被以前的镜像占着：
确认没有容器在用它之后 docker rmi ${IMAGE}，再重跑本步（包会重新导入）${OCR_REPLACED_TAG:+
导入时被换掉的那个构建留作 ${OCR_REPLACED_TAG}（换之前容器跑的就是它的话，回退记录已经指向它）}"
    ok "镜像 ${IMAGE} 就位，来源 ${want}"
fi

# ── 2 编排文件与重建 ─────────────────────────────────────────────────────────
say "2. 编排文件与重建"
LOG="$STAGING/deploy-ocr-$(date +%Y%m%d-%H%M%S).log"
ocr_swap_tag "$TAG" "$LOG" "$DRY"
if [ "$DRY" = 1 ]; then say "去掉 --dry-run 再跑就是真的"; exit 0; fi
# 回退记录写的是「换之前容器跑的那个构建现在叫什么」。容器创建时用的名字让给别的构建了的那一次（同名换了内容），
# ocr_swap_tag 按旧名字记的不对——导入的时候已经改成留档标签了，这里再写一遍，不让它被旧名字盖掉；
# 其余的时候和它记的是同一个值。名字没变的重建不写（和 ocr_swap_tag 里那条同一个口径）
[ -z "$OCR_RUNNING_NAME" ] || [ "$OCR_RUNNING_NAME" = "$IMAGE" ] || printf '%s\n' "$OCR_RUNNING_NAME" >"$OCR_DIR/.release-prev-tag"

# ── 3 核对 ───────────────────────────────────────────────────────────────────
say "3. 核对"
health="$(http_via "$NAME" python http://127.0.0.1:8100/health || true)"
state="$(json_online_enabled "$health")"
[ -n "$health" ] || die "容器是 healthy，但在这里调 /health 没有应答。手工看一眼：
  docker exec ${NAME} python -c \"import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8100/health',timeout=5).read().decode())\""
if [ "$state" = "" ]; then
    if [ "$DRILL" = 1 ]; then
        info "演练：这个镜像不带在线识别代码，/health 没有 online 段（符合预期）"
    else
        die "容器 healthy，但 /health 里没有 online 段——跑的不是带在线识别代码的新镜像。
看一眼 docker images water-erp-ocr：标签 ${TAG} 是不是指着以前的镜像。回退：bash ${HERE#$STAGING/}/29-be-rollback.sh ocr --to ${OCR_RUNNING_NAME:-${OCR_OLD_TAG:-<旧标签>}}"
    fi
else
    ok "/health 里有 online 段：enabled=${state}（这次换完应该是 false；上线稳定后用第 D 步打开）"
fi
# 两个变量各查各的，不看先后——容器里变量的排列顺序每次重建都可能不一样（2026-12-04 仿真里同一条检查时过时不过）
names="$(container_env_names "$NAME" | tr '\n' ' ')"
missing=""
case "$names" in *"OCR_ONLINE_ENABLED "*) ;; *) missing="${missing} OCR_ONLINE_ENABLED" ;; esac
case "$names" in *"DEEPSEEK_API_KEY "*) ;; *) missing="${missing} DEEPSEEK_API_KEY" ;; esac
if [ -z "$missing" ]; then
    ok "容器读到了 .env.ocr 里的两个变量（OCR_ONLINE_ENABLED、DEEPSEEK_API_KEY）"
else
    die "容器里没有读到 .env.ocr 的变量（缺：${missing# }；现在只有：${names}）——env_file 没挂到「${OCR_SVC}」这个服务上，或者插值文件里没有它。
回退：bash ${HERE#$STAGING/}/29-be-rollback.sh ocr --to ${OCR_RUNNING_NAME:-${OCR_OLD_TAG:-<旧标签>}}"
fi
info "本机的识别镜像（旧的不删，留着回退）："
docker images water-erp-ocr --format '{{.Repository}}:{{.Tag}}  {{.ID}}  {{.Size}}  {{.CreatedSince}}' | sed 's/^/    /'
if [ "$state" != "" ]; then
    say "出网探测（容器到在线识别端点）"
    if ocr_egress_probe "$NAME"; then
        ok "通——第 D 步打开开关后在线识别可用"
    else
        warn "不通。这次换镜像不受影响（开关是关的）；打开在线识别之前要先让网络组放通到 api.deepseek.com（443）"
    fi
fi

cat <<NEXT

== 识别镜像换好了：${OCR_OLD_TAG:-无} → ${IMAGE}$([ "$OCR_REPLACED_SAME_LAYERS" = 1 ] && printf '（同名、文件层相同，只差来源标签——原来的构建留作 %s）' "$OCR_REPLACED_TAG" || { [ -n "$OCR_REPLACED_TAG" ] && printf '（同名换了内容，原来的构建留作 %s）' "$OCR_REPLACED_TAG"; })

  回退：     bash ${HERE#$STAGING/}/29-be-rollback.sh ocr          （按回退记录把编排里的标签改成上一个版本的，再重建；旧镜像还在本机；约 1 分钟）
  下一步：   到前端机 cd /home/images/release-${want} && bash 30-fe-deploy.sh
  稳定以后： 在 ${OCR_DIR}/.env.ocr 里填上密钥，bash ${HERE#$STAGING/}/24-be-ocr-online.sh 打开在线识别
NEXT
