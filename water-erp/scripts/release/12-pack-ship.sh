#!/usr/bin/env bash
# 打包机 · 第 2 步：把包拷到两台生产机，并在那头核对哈希
#
#   后端机  接口包、识别镜像包、合成扫描件、清单、后端机要用的脚本
#           → /root/develop-back/release-<提交>/
#   前端机  门户包、清单、前端机要用的脚本
#           → /home/images/release-<提交>/
#
# 包先放在各自的中转目录里，不直接盖掉生产机上的旧包——旧包是回退手段，由那头的脚本在换的时候挪开。
# 拷完在那头逐个核对 sha256（出过截断的包：拷贝中断，到生产机 docker load 才报 short read）。
#
# 打包机 ssh 不通生产机的话，这一步可以不做：把下面列出的文件用别的办法传到生产机的同一个中转目录，
# 到了那头 20-be-precheck.sh（后端机）、30-fe-deploy.sh（前端机）照样会逐个核对 sha256。
#
# 用法：bash scripts/release/12-pack-ship.sh [--release 目录] [--only backend|front] [--dry-run] [--yes]
# 环境变量（都有默认值）：
#   BACKEND_SSH / BACKEND_DIR   后端机的登录地址 / 部署目录
#   FRONT_SSH   / FRONT_DIR     前端机的登录地址 / 部署目录
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

DEPLOY_DIR="${DEPLOY_DIR:-/home/asus/桌面/部署}"
REL_ROOT="$DEPLOY_DIR/release"
BACKEND_SSH="${BACKEND_SSH:-root@10.60.14.14}"
BACKEND_DIR="${BACKEND_DIR:-/root/develop-back}"
FRONT_SSH="${FRONT_SSH:-root@10.10.7.20}"
FRONT_DIR="${FRONT_DIR:-/home/images}"

REL=""; ONLY=all; DRY=0; ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --release) REL="${2:?--release 后面要带目录}"; shift ;;
        --only) case "${2:?--only 后面要带 backend 或 front}" in backend|front) ONLY="$2" ;; *) die "--only 只认 backend 或 front" ;; esac; shift ;;
        --dry-run) DRY=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done

if [ -z "$REL" ]; then
    REL="$(ls -1d "$REL_ROOT"/*-g* 2>/dev/null | sort | tail -1 || true)"
    [ -n "$REL" ] && [ -d "$REL" ] || die "找不到发布目录。先跑第 0 步：bash $(tilde "$HERE")/10-pack-preflight.sh"
fi
REL="$(cd "$REL" 2>/dev/null && pwd)" || die "进不了发布目录：${REL}"
for f in env.sh manifest.txt SHA256SUMS SHA256SUMS.backend SHA256SUMS.front ocr-smoke-3p.pdf; do
    [ -f "$REL/$f" ] || die "$(tilde "$REL") 里没有 ${f}——第 1 步没跑完。bash $(tilde "$HERE")/11-pack-build.sh"
done
. "$REL/env.sh"
for f in RELEASE_COMMIT RELEASE_COMMIT_FULL RELEASE_FP OCR_TAG; do
    [ -n "${!f:-}" ] || die "$(tilde "$REL")/env.sh 里缺 ${f}。从第 0 步重新开始"
done
ls "$REL/scripts/_lib.sh" "$REL"/scripts/2[0-9]-be-*.sh "$REL"/scripts/3[0-9]-fe-*.sh >/dev/null 2>&1 \
    || die "$(tilde "$REL")/scripts 里缺生产机要用的脚本——重跑第 1 步（可以三个 --skip-… 都带上，只重新收脚本和清单）"

if [ "$DRY" = 0 ]; then
    need_cmd ssh "（从打包机连生产机）"; need_cmd scp
fi
need_cmd sha256sum

# ── 本机先对一遍哈希 ─────────────────────────────────────────────────────────
say "本机核对（按 $(tilde "$REL")/SHA256SUMS）"
( cd "$DEPLOY_DIR" && sha256sum -c "$REL/SHA256SUMS" ) || die "本机的包和第 1 步记的哈希对不上——第 1 步之后包被动过。重跑第 1 步（可以三个 --skip-… 都带上，只重新核对和生成清单）"
( cd "$REL" && grep ' ocr-smoke-3p\.pdf$' SHA256SUMS.backend | sha256sum -c - ) || die "ocr-smoke-3p.pdf 和清单里记的哈希对不上"
ok "三个包、合成扫描件都没被动过"

API_TAR="$DEPLOY_DIR/water-erp-api.tar"
PORTAL_TAR="$DEPLOY_DIR/water-erp-portal.tar"
OCR_TAR="$DEPLOY_DIR/water-erp-ocr-${OCR_TAG}.tar"
BE_STAGE="$BACKEND_DIR/release-${RELEASE_COMMIT}"
FE_STAGE="$FRONT_DIR/release-${RELEASE_COMMIT}"
SSH_OPTS=(-o ConnectTimeout=20 -o ServerAliveInterval=30)

run() { if [ "$DRY" = 1 ]; then info "［演练］将执行：$*"; else "$@"; fi; }
# ship <登录地址> <中转目录> <校验文件名> <要拷的文件…>：建目录 → 拷 → 在那头核对 sha256
ship() {
    local host="$1" stage="$2" sums="$3"; shift 3
    say "→ ${host}:${stage}/"
    run ssh "${SSH_OPTS[@]}" "$host" "mkdir -p '${stage}'" || return 1
    run scp -p "${SSH_OPTS[@]}" "$@" "${host}:${stage}/" || return 1
    run ssh "${SSH_OPTS[@]}" "$host" "cd '${stage}' && sha256sum -c '${sums}' && chmod +x ./*.sh && echo && ls -la" || return 1
    if [ "$DRY" = 1 ]; then info "［演练］真跑到这一步，会在这里逐个核对那一头的 sha256"; else ok "那一头的 sha256 都对上了"; fi
}

cat <<SUMMARY

本轮发布 ${RELEASE_COMMIT}（${RELEASE_FP}）要拷到：
     后端机  ${BACKEND_SSH}:${BE_STAGE}/
             ${API_TAR##*/}、${OCR_TAR##*/}、ocr-smoke-3p.pdf、manifest.txt、SHA256SUMS.backend、后端机脚本（20–24、29）
     前端机  ${FRONT_SSH}:${FE_STAGE}/
             ${PORTAL_TAR##*/}、manifest.txt、SHA256SUMS.front、前端机脚本（30、39）
SUMMARY
if [ "$DRY" = 1 ]; then
    info "演练：下面只列出要执行的命令，不连生产机"
else
    warn "没有配 ssh 免密登录的话，每台机器会要输 3 次登录密码。连不上的话这一步可以不做，见脚本开头的说明"
    confirm "开始拷贝？（两个大包各 1.3 GB 上下，按网速要几分钟到十几分钟）"
fi

if [ "$ONLY" = all ] || [ "$ONLY" = backend ]; then
    ship "$BACKEND_SSH" "$BE_STAGE" SHA256SUMS.backend \
        "$API_TAR" "$OCR_TAR" "$REL/ocr-smoke-3p.pdf" "$REL/SHA256SUMS.backend" "$REL/manifest.txt" \
        "$REL/scripts/_lib.sh" "$REL"/scripts/2[0-9]-be-*.sh \
        || die "拷到后端机没成功（连不上、密码错、或者传到一半断了）。那一头的中转目录里可能有不完整的文件——
重跑本步会整份覆盖；或者按脚本开头的说明用别的办法传。生产机上现在跑的东西没有被动过"
fi
if [ "$ONLY" = all ] || [ "$ONLY" = front ]; then
    ship "$FRONT_SSH" "$FE_STAGE" SHA256SUMS.front \
        "$PORTAL_TAR" "$REL/SHA256SUMS.front" "$REL/manifest.txt" \
        "$REL/scripts/_lib.sh" "$REL"/scripts/3[0-9]-fe-*.sh \
        || die "拷到前端机没成功（连不上、密码错、或者传到一半断了）。那一头的中转目录里可能有不完整的文件——
重跑本步会整份覆盖；或者按脚本开头的说明用别的办法传。生产机上现在跑的东西没有被动过"
fi

if [ "$DRY" = 1 ]; then say "演练结束，什么都没拷"; exit 0; fi

cat <<NEXT

== 拷完了，两头的哈希都对上了

接下来到生产机上去做（从网页运维终端或 ssh 登录，root）：
  后端机   cd ${BE_STAGE}
           bash 20-be-precheck.sh         只读预检，记下现跑的版本
           bash 21-be-migrate.sh          只导入镜像并跑数据库迁移，旧服务不停
           bash 22-be-deploy-api.sh       换接口与分析进程（接口中断 1–2 分钟）
           bash 23-be-deploy-ocr.sh       换识别镜像（在线开关先关着）
  前端机   cd ${FE_STAGE}
           bash 30-fe-deploy.sh           换 6 个门户（中断 1–3 分钟）
  稳定以后 bash 24-be-ocr-online.sh       打开在线识别（先在 /root/ocr/.env.ocr 里填密钥）

出问题回退：后端机 bash 29-be-rollback.sh api|ocr，前端机 bash 39-fe-rollback.sh
NEXT
