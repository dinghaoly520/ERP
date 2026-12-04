#!/usr/bin/env bash
# 后端机（10.60.14.14）· 第 D 步（可选）：打开 / 关闭在线识别
#
# 打开之后：识别服务收到的多页扫描 PDF 里需要识别的页会发往在线识别端点——内容外发、按页计费，
# 所以建议发布稳定运行一天之后再做。知识库解析不受影响（那一路恒走本机）。
# 前提：第 C 步已换上新镜像；/root/ocr/.env.ocr 里填了密钥；第 C 步最后的出网探测是通的。
#
# 做什么：把 .env.ocr 里 OCR_ONLINE_ENABLED 改成 1（--off 改回 0）→ 在原目录用原文件名重建识别容器 →
#        等 healthy → 核对 /health 的 online.enabled →（打开时）用合成扫描件真打一次，响应顶层的 engine 应为 deepseek。
# 接口不用动。要关掉就再跑一次 --off（最轻的回退，代码不动）。
#
# 用法：bash 24-be-ocr-online.sh [--off] [--pdf 合成扫描件] [--no-smoke] [--ocr-dir /root/ocr] [--compose 文件] [--yes]
#   --pdf   冒烟用的合成扫描件。不给的话先找中转目录里的 ocr-smoke-3p.pdf，再找以前拷过来的；
#           都没有就跳过冒烟（会提示）。也可以拿一份本地的纯图片 PDF。
# 环境变量：OCR_DIR（默认 /root/ocr）
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_lib.sh"
trap_onerr

OCR_DIR="${OCR_DIR:-/root/ocr}"
COMPOSE="docker-compose.ocr-bundled.yml"; PDF=""; SMOKE=1; OFF=0
ASSUME_YES=0
while [ $# -gt 0 ]; do
    case "$1" in
        --off) OFF=1 ;;
        --pdf) PDF="${2:?--pdf 后面要带文件}"; shift ;;
        --no-smoke) SMOKE=0 ;;
        --ocr-dir) OCR_DIR="${2:?--ocr-dir 后面要带目录}"; shift ;;
        --compose) COMPOSE="${2:?--compose 后面要带文件}"; shift ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "不认识的参数：$1（--help 看用法）" ;;
    esac
    shift
done
OCR_DIR="$(cd "$OCR_DIR" 2>/dev/null && pwd)" || die "进不了识别服务的目录：${OCR_DIR}"
NAME="water-erp-be-ocr"
ENVF="$OCR_DIR/.env.ocr"
need_cmd docker
detect_compose 2

say "1. 现在的状态"
docker inspect "$NAME" >/dev/null 2>&1 || die "本机没有 ${NAME} 这个容器——先做第 C 步：bash 23-be-deploy-ocr.sh"
health="$(http_via "$NAME" python http://127.0.0.1:8100/health || true)"
[ -n "$health" ] || die "在这里调识别容器的 /health 没有应答——容器可能没起来：docker ps -a --filter name=${NAME}"
state="$(json_online_enabled "$health")"
cur_img="$(docker inspect -f '{{.Config.Image}}' "$NAME")"
case "$cur_img" in water-erp-ocr:*) ;; *) die "识别容器用的镜像不是「water-erp-ocr:标签」的形式（现在是 ${cur_img}），本脚本处理不了——手工改 ${OCR_DIR}/${COMPOSE} 里的 image 后重建" ;; esac
[ "$state" != "" ] || die "现在跑的识别镜像不带在线识别代码（/health 里没有 online 段）——先做第 C 步换上新镜像：bash 23-be-deploy-ocr.sh"
[ -f "$ENVF" ] || die "找不到 ${ENVF}——第 C 步会建这个文件；没有的话先跑第 C 步"
info "现在：$([ "$state" = true ] && echo 在线识别开着 || echo 在线识别关着)；编排文件 ${COMPOSE}"

LOG="${HERE}/ocr-online-$(date +%Y%m%d-%H%M%S).log"
# 把「改开关 → 重建 → 核对」写成一段：开和关各走一遍。镜像不变，只按新的环境文件重建容器
flip() { # $1=1 或 0
    local want="$1" tag
    set_env_switch "$ENVF" "$want"
    tag="$(docker inspect -f '{{.Config.Image}}' "$NAME")"; tag="${tag##*:}"
    ocr_swap_tag "$tag" "$LOG" 0 1
    health="$(http_via "$NAME" python http://127.0.0.1:8100/health || true)"
    state="$(json_online_enabled "$health")"
    [ "$state" = "$([ "$want" = 1 ] && echo true || echo false)" ] \
        || die "重建之后 /health 里的 online.enabled 还是「${state}」，没有变成开关设的 ${want}。
手工看一眼 ${ENVF} 里的开关这一行，和容器日志的最后几行：docker logs --tail 30 ${NAME}"
    ok "/health：online.enabled=${state}"
}

if [ "$OFF" = 1 ]; then
    say "2. 关闭在线识别"
    [ "$state" = true ] || { ok "在线识别本来就是关着的，不用动"; exit 0; }
    confirm "把开关改回 0 并重建识别容器？（中断不到 1 分钟，接口不用动）"
    flip 0
    say "在线识别已关闭：现在全部本机识别。接口不用动。"
    exit 0
fi

say "2. 打开之前的三项检查"
if ! env_value_len "$ENVF" DEEPSEEK_API_KEY >/dev/null 2>&1; then
    die "${ENVF} 里 DEEPSEEK_API_KEY 还是空的。先在这台机器上把密钥填进去（只填值），再跑本步：
  vi ${ENVF}
本脚本不代填密钥。"
fi
ok "密钥已填（$(env_value_len "$ENVF" DEEPSEEK_API_KEY) 个字符）"
if ocr_egress_probe "$NAME"; then ok "容器能连到在线识别端点"; EGRESS=0; else EGRESS=1; warn "容器连不到在线识别端点"; fi
if [ "$state" = true ]; then
    ok "在线识别已经开着——不用再改开关，只做一次冒烟"
    ALREADY=1
else
    ALREADY=0
fi

say "3. 打开"
if [ "$ALREADY" = 0 ]; then
    [ "$EGRESS" = 0 ] || warn "出网不通也照样打开的话：在线请求会失败、这些页自动落回本机识别（功能不断，只是在线识别等于没开，并且每次多等一段超时）。建议先解决出网"
    confirm "打开在线识别？从现在起，识别服务收到的多页扫描 PDF 里需要识别的页会发往外部在线识别端点（内容外发、按页计费）。重建识别容器中断不到 1 分钟，接口不用动。"
    flip 1
fi

if [ "$SMOKE" = 1 ]; then
    say "4. 冒烟（真打一份 3 页的合成扫描件，在线识别）"
    if [ -z "$PDF" ]; then
        for cand in "$HERE/ocr-smoke-3p.pdf" "$(ls -1t /root/develop-back/release-*/ocr-smoke-3p.pdf 2>/dev/null | head -1)"; do
            [ -n "$cand" ] && [ -f "$cand" ] && { PDF="$cand"; break; }
        done
    fi
    if [ -z "$PDF" ] || [ ! -f "$PDF" ]; then
        warn "找不到合成扫描件，跳过冒烟。可以用 --pdf 指定一份纯图片 PDF，再跑一遍本步"
    else
        info "用 ${PDF}"
        if out="$(ocr_smoke_via "$NAME" "$PDF" auto)" && case "$out" in *"engine=deepseek "*) true ;; *) false ;; esac; then
            ok "$out"
            ok "在线识别接上了"
        else
            warn "冒烟没过：${out:-没有输出}"
            warn "  响应里的 engine 不是 deepseek，说明在线请求失败、落回了本机识别——功能不断，但在线识别等于没开。
  多半是出网或密钥的问题。看容器日志的最后几行："
            docker logs --tail 20 "$NAME" 2>&1 | sed 's/^/    /'
            warn "  排查好了重跑本步；要先用着本机识别：bash ${HERE}/24-be-ocr-online.sh --off"
        fi
    fi
fi

cat <<NEXT

== 在线识别已打开（$(date '+%F %T')）

  关闭：  bash ${HERE}/24-be-ocr-online.sh --off        （开关改回 0 并重建，接口不动）
  看效果：采购管理工作台的系统健康页里，「OCR 识别服务」卡片的副行从「本机识别」变成「在线识别 · N 路并发」
NEXT
