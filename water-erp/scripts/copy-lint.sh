#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# 文案巡检闸 —— 开发黑话 / 内部代号 / AI 痕迹防回归
#
# 规范源：docs/superpowers/plans/2026-10-16-copy-jargon-remediation.md
# （2026-10-16 全项目文案排查→整改；本闸将当次口径固化为 CI 硬闸，2026-10-18 加强，2026-11-30 补结构规则）
#
# 用法：
#   bash scripts/copy-lint.sh                  # 全量（前端 8 门户 + packages；apps/api/src 异常文案）
#   bash scripts/copy-lint.sh <路径…>          # 只扫指定文件/目录（本地预检）；路径落在 apps/api 下的只做异常文案扫描
#   bash scripts/copy-lint.sh --ci             # 同全量（旗标与红牌闸风格对齐）
#   bash scripts/copy-lint.sh --prune-baseline # 全量，并从基线删掉已消失的条目（只减不增；不会写入新命中）
#   bash scripts/copy-lint.selftest.sh         # 本闸的契约自测（CI 在本闸之前先跑）
#   bash scripts/copy-lint.sh --dump-baseline  # 把当前全部存量打成基线，写到标准输出（建档用；先人工逐条看过）
#
# 词表规则（命中即 exit 1；研发黑话、厂商名两份词表在 scripts/copy-lint-structure.py，与后端异常文案共用）：
#   U1 端口号入散文      （:3007）| 在 :3007 | 由 :3005 …
#   U2 内部工单/规范代号 （A-129，|（A-102）| 分工 v3 | BID-P3-02
#   U3 研发黑话          规则兜底 | LLM 综合 | 幂等 | 回滚 | 透传 | payloadHash(schema=) 入散文
#                        + 队列 | 进程 | 心跳 | 载荷 | 端点 | 兜底 | 重建索引 … | P95 | 副本 x/y
#   U4 英文 tab 混排     「…」tab | 对应 tab 操作
#   U5 散文内嵌机器码    （EXCEPTION）
#   U6 emoji 当图标      🔓 ⚠ ✅ ⬜ ✏ ⭐（.impeccable.md 禁 emoji-as-icons）
#   U7 占位/演示痕迹     测试账号 | 测试: | 即将上线
#   U8 厂商与产品名      Redis | MinIO | DeepSeek | vLLM | pgvector | 阿里云 …（名称写功能、不写厂商）
#
# 结构规则（scripts/copy-lint-structure.py，读同一份剥掉注释后的代码行）：
#   U9 环境细节进了中文文案  pnpm / npm run / 环境变量名 / .env                        —— 命中即红
#   S1 整个异常对象进了提示  toast.error(String(e))                                  —— 命中即红
#   S2 .message 直接进提示   toast.error(e?.message || '失败')                       —— 基线只减不增
#   S3 解释只写在悬浮提示里  title="一长句说明"                                      —— 基线只减不增
#   A1 后端异常文案内部说法  XException('…') / error: '…' / message: '…' 里的产品名、
#                           环境变量名、开发命令、研发黑话（另有只查后端的「终局态」）  —— 基线只减不增
#   基线：scripts/copy-lint-baseline.txt（一行一条：规则\t文件\t代码行）
#
# 扫描范围：
#   词表与 U9/S1/S2/S3 → 前端门户（public-portal/supplier-portal-next/web/expert-portal/
#           bid-portal/assistant/bigscreen/mobile-portal）+ packages 的 ts/tsx
#   A1                → apps/api/src 的 ts
#   （apps/api 的 console/Swagger/注释不在 U 范围——内部件，黑话合法；后端源码也不套前端词表）
#   测试文件不扫：*.spec.ts(x) / *.test.ts(x) / __tests__/ / test/
#
# 注释豁免（awk 状态机）：//、*、/* 行与跨行 /* */ 块、行尾 //（避开 URL "://"）、
# 行内 /*...*/ 段均剔除后才匹配。确属误报时在**同一代码行**写 copy-lint-allow（行尾 // 或行内 /* */，
# 附理由），该行的词表规则与结构规则一并豁免。
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail
cd "$(dirname "$0")/.."

FRONTEND=(apps/public-portal apps/supplier-portal-next apps/web \
  apps/expert-portal apps/bid-portal apps/assistant apps/bigscreen apps/mobile-portal)
BASELINE="${COPY_LINT_BASELINE:-scripts/copy-lint-baseline.txt}"
STRUCTURE=scripts/copy-lint-structure.py

ARGS=("$@")
PATHS=()
PRUNE_BASELINE=0
DUMP_BASELINE=0
for a in "${ARGS[@]:-}"; do
  [[ -n "$a" ]] || continue
  if [[ "$a" == "--ci" ]]; then continue; fi
  if [[ "$a" == "--prune-baseline" ]]; then PRUNE_BASELINE=1; continue; fi
  if [[ "$a" == "--dump-baseline" ]]; then DUMP_BASELINE=1; continue; fi
  PATHS+=("$a")
done
FULL_RUN=0
if [[ ${#PATHS[@]} -eq 0 ]]; then
  PATHS=("${FRONTEND[@]}" packages)
  FULL_RUN=1
fi
for p in "${PATHS[@]}"; do
  [[ -e "$p" ]] || { echo "✗ copy-lint：路径不存在——$p"; exit 2; }
done

# 传了路径时：落在 apps/api 下的走异常文案扫描（A1），其余走词表与结构规则
FRONT_PATHS=()
API_PATHS=()
for p in "${PATHS[@]}"; do
  if [[ "$p" == "apps/api" || "$p" == "apps/api/"* || "$p" == */apps/api || "$p" == */apps/api/* ]]; then
    API_PATHS+=("$p")
  else
    FRONT_PATHS+=("$p")
  fi
done
if [[ $FULL_RUN -eq 1 ]]; then API_PATHS=(apps/api/src); fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "✗ copy-lint 需要 python3（结构规则在 $STRUCTURE）"
  exit 2
fi
JARGON=$(python3 "$STRUCTURE" --jargon-pattern) || exit 2
VENDORS=$(python3 "$STRUCTURE" --vendor-pattern) || exit 2

RULES=(
  'U1|（:300[0-9]|\p{Han} :300[0-9]'
  'U2|（A-1[0-9]{2}[，）]|分工 v[0-9]|BID-P[0-9]'
  'U3|规则兜底|LLM 综合|幂等|回滚|透传|[\p{Han}\d] payloadHash|（payloadHash）|payloadHash（|schema=[a-z]|'"$JARGON"'|P9[059](?![0-9])|副本 [0-9]+/|副本 \$\{'
  'U4|」tab|\p{Han} tab \p{Han}'
  'U5|（EXCEPTION）'
  'U6|🔓|⚠|✅|⬜|✏|⭐|⏳|🔒|📢|📭|📩|🏆|📎|📄|📍|📖|💬'
  'U7|测试账号|测试: |即将上线'
  'U8|'"$VENDORS"
)

# ── 注释感知行过滤器：stdin=文件列表(argv)，stdout=文件<TAB>行号<TAB>代码行 ──
# 豁免标记要看原始行：先剥注释再找标记，会把写在注释里的标记一起剥掉，豁免就成了空话（2026-11-30 修）。
AWK_FILTER='
BEGIN { inb = 0; RE_INLINE = "/\\*[^*]*\\*([^/*][^*]*\\*)*/" }  # 行内 /*…*/ 段；动态正则——字面量里的 [^/*] 在 BSD awk 会提前截断（2026-12-01）
function isblank(s) { return s ~ /^[ \t]*$/ }
FNR == 1 { inb = 0 }
index($0, "copy-lint-allow") { next }
{
  l = $0
  if (inb) {                                  # 块注释内部
    if (match(l, /\*\//)) { inb = 0; l = substr(l, RSTART + 2) }   # 丢弃 */ 前的注释体
    else next
  }
  if (l ~ /^[ \t]*(\/\/|\*)/) next            # // 行与 * 续行
  if (l ~ /^[ \t]*\/\*/) {                    # /* 行首
    if (l !~ /\*\//) { inb = 1; next }
    sub(/\/\*.*\*\//, "", l)                  # 同行闭合
  }
  while (l ~ RE_INLINE) sub(RE_INLINE, "", l)   # 行内闭合段
  if (l ~ /\/\*/ && l !~ /\*\//) { sub(/\/\*.*$/, "", l); inb = 1 }   # 未闭合：保前段
  if (match(l, /(^|[^:])\/\//)) {             # 行尾 //（避开 URL）
    pos = RSTART + RLENGTH - 2
    l = (pos > 0) ? substr(l, 1, pos + 1) : ""
  }
  if (isblank(l)) next
  printf "%s\t%d\t%s\n", FILENAME, FNR, l
}'

LINES_FRONT="/tmp/copylint-front.$$"
LINES_API="/tmp/copylint-api.$$"
trap 'rm -f "$LINES_FRONT" "$LINES_API"' EXIT

collect_lines() {  # $@=路径；stdout=文件<TAB>行号<TAB>代码行（已剥注释、已剔除豁免行与测试文件）
  # 以 NUL 分隔喂 xargs：BSD xargs（macOS）没有 -r/-d，此前整条管道静默失败、扫描结果为空文件，
  # 词表与结构规则全部空跑却照样打 ✓（2026-12-01 实录：S2 新增 7 处漏到 CI 才被抓到）
  find "$@" -type f \( -name '*.ts' -o -name '*.tsx' \) \
    ! -path '*/node_modules/*' ! -path '*/dist/*' ! -path '*/.next/*' \
    ! -name '*.spec.ts' ! -name '*.spec.tsx' ! -name '*.test.ts' ! -name '*.test.tsx' \
    ! -path '*/__tests__/*' ! -path '*/test/*' \
    ! -path '*/.superpowers/*' ! -path '*/.claude/*' 2>/dev/null \
    | LC_ALL=C sort | tr '\n' '\0' | xargs -0 awk "$AWK_FILTER"
}

violations=0
if [[ ${#FRONT_PATHS[@]} -gt 0 ]]; then collect_lines "${FRONT_PATHS[@]}" > "$LINES_FRONT"; fi
if [[ ${#API_PATHS[@]} -gt 0 ]]; then collect_lines "${API_PATHS[@]}" > "$LINES_API"; fi
# 全量扫描结果为空＝管道坏了，不是「没有命中」：退出 2，不得往下打 ✓（按路径小范围扫描时过滤后可能本来就没有代码行，不判）
if [[ $FULL_RUN -eq 1 && ! -s "$LINES_FRONT" ]]; then echo "✗ copy-lint：前端代码行收集为空（collect_lines 失败）"; exit 2; fi
if [[ $FULL_RUN -eq 1 && ! -s "$LINES_API" ]]; then echo "✗ copy-lint：后端代码行收集为空（collect_lines 失败）"; exit 2; fi

# 词表规则用 PCRE（\p{Han}）：GNU grep -P 在 macOS 自带的 BSD grep 上不存在——退到 perl；两者都没有退出 2
PCRE=''
if printf 'x\n' | grep -Pq x >/dev/null 2>&1; then PCRE=grep
elif command -v perl >/dev/null 2>&1; then PCRE=perl
else echo "✗ copy-lint：本机既无 grep -P 也无 perl，词表规则无法执行"; exit 2; fi
pcre_lines() {  # $1=PCRE 模式；stdin=代码行；stdout=命中行
  if [[ "$PCRE" == grep ]]; then grep -P "$1"; else perl -CSA -ne 'BEGIN { $p = shift @ARGV } print if /$p/' -- "$1"; fi
}

if [[ $DUMP_BASELINE -eq 1 ]]; then
  python3 "$STRUCTURE" --front-lines "$LINES_FRONT" --api-lines "$LINES_API" --dump-baseline
  exit $?
fi

echo "── copy-lint: 扫描前端+packages（词表 U1-U8、结构 U9/S1-S3）与 apps/api/src 异常文案（A1）"
if [[ ${#FRONT_PATHS[@]} -gt 0 ]]; then
  for entry in "${RULES[@]}"; do
    label="${entry%%|*}"; pattern="${entry#*|}"
    hits=$(pcre_lines "$pattern" < "$LINES_FRONT" | head -5 | awk -F'\t' '{print $1":"$2":"$3}')
    if [[ -n "$hits" ]]; then
      n=$(pcre_lines "$pattern" < "$LINES_FRONT" | wc -l | tr -d ' ')
      echo "  [$label] ${n} 处（最多列 5）："
      while IFS= read -r line; do echo "    $line"; done <<< "$hits"
      violations=$((violations+1))
    fi
  done
fi

STRUCT_ARGS=(--front-lines "$LINES_FRONT" --api-lines "$LINES_API" --baseline "$BASELINE")
[[ $FULL_RUN -eq 1 ]] && STRUCT_ARGS+=(--full)
[[ $PRUNE_BASELINE -eq 1 ]] && STRUCT_ARGS+=(--prune-baseline)
python3 "$STRUCTURE" "${STRUCT_ARGS[@]}" || violations=$((violations+1))

if [[ $violations -gt 0 ]]; then
  echo "✗ 文案巡检不通过——修文案，或在代码行写 copy-lint-allow 豁免（附理由）"
  exit 1
fi
echo "✓ 文案巡检通过"
