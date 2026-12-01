#!/usr/bin/env bash
# copy-lint.sh 契约自测：拿临时样例树跑真实闸，逐条断言退出码与报告里的说法。
# 对齐 dev-api-guard.selftest.sh 先例——跑真实脚本、不 mock；样例树放在临时目录，不扫仓库。
# 闸自己坏了会静默放行，所以 CI 在 copy-lint 之前先跑这一份。用法：bash scripts/copy-lint.selftest.sh
set -u
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0

# run <基线文件> <传给闸的路径与旗标…>：输出存 OUT、退出码存 CODE
run() {
  local base="$1"; shift
  OUT="$(COPY_LINT_BASELINE="$base" bash scripts/copy-lint.sh "$@" 2>&1)"
  CODE=$?
}
fail() {
  echo "  FAIL $1"
  echo "$OUT" | sed 's/^/      /' | head -14
  FAIL=$((FAIL + 1))
}
# expect <用例名> <期望退出码；不判退出码写 -> [报告里应出现的原文]：不给原文时，要求报告里没有任何规则标签
expect() {
  # 先声明再赋值：macOS 自带 bash 3.2 的 local 带值声明会把中文参数拆坏（2026-12-01 本机跑自测实录）
  local name want needle
  name="$1"; want="$2"; needle="${3:-}"
  if [[ "$want" != '-' && "$CODE" != "$want" ]]; then fail "$name：退出码 $CODE，期望 $want"; return; fi
  if [[ -n "$needle" ]]; then
    if ! grep -qF -- "$needle" <<< "$OUT"; then fail "$name：报告里没有「$needle」"; return; fi
  elif grep -qE '\[(U|S|A)[0-9]+\]' <<< "$OUT"; then fail "$name：不该有命中"; return; fi
  PASS=$((PASS + 1))
  echo "  PASS $name"
}
# has-not <用例名> <报告里不该出现的正则>
has_not() {
  if grep -qE -- "$2" <<< "$OUT"; then fail "$1"; return; fi
  PASS=$((PASS + 1))
  echo "  PASS $1"
}
# assert <用例名> <命令…>：直接断言文件内容
assert() {
  local name
  name="$1"; shift
  if "$@"; then PASS=$((PASS + 1)); echo "  PASS $name"
  else echo "  FAIL $name：$*"; FAIL=$((FAIL + 1)); fi
}
missing() { ! grep -qF -- "$1" "$2"; }

# ── 样例 ────────────────────────────────────────────────────────────────────
mkdir -p "$TMP/clean/apps/web" "$TMP/clean/apps/api/src"
cat > "$TMP/clean/apps/web/good.tsx" <<'EOF'
import { ApiError } from '@water-erp/client';

export function Good({ e, err, error, start, fallback }: any) {
  console.error('加载失败', e?.message);
  console.error('保存失败', { detail: e?.message });
  const main = typeof e.message === 'string' ? e.message : String(e);
  const safe = err instanceof ApiError ? err.message : fallback;
  const own = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const range = `${start} ~ ${e}`;
  if (sizeErr) toast.error(`${f.name}：${sizeErr}`);
  if (error instanceof Error && !error.message.includes('网络')) throw error;
  fetch(`${process.env.NEXT_PUBLIC_API_BASE_URL ?? '/api'}/project-management/1/summary`, { label: '项目列表' });
  if (process.env.NODE_ENV === 'development') setError('仅开发环境可用');
  return (
    <div>
      <th title="表头文字放不下时把完整名称放进悬浮提示，这是数据表格的常规做法">项目</th>
      <button title="查看详情">查看</button>
      <p>服务暂时不可用，请稍后重试或联系系统维护人员</p>
    </div>
  );
}
EOF
cat > "$TMP/clean/apps/api/src/good.ts" <<'EOF'
import { ConflictException } from '@nestjs/common';

export class GoodService {
  private readonly logger = new Logger(GoodService.name);

  async remove(id: string, error: unknown) {
    this.logger.warn(`DeepSeek summary error: ${error instanceof Error ? error.message : String(error)}`);
    throw new ConflictException('该项目已有进行中的投标，不能删除');
  }

  health(kms: string) {
    if (!kms) return { ok: false, error: '没有配置加密密钥' };
    return { ok: true };
  }
}
EOF

mkdir -p "$TMP/dirty/apps/web" "$TMP/dirty/apps/api/src"
cat > "$TMP/dirty/apps/web/bad.tsx" <<'EOF'
export function Bad({ e, err, name }: any) {
  toast.error(`分析队列读取失败`);
  setError('由DeepSeek大模型语义匹配');
  alert('请配置DEEPSEEK_API_KEY后重试');
  toast.error('后端没起来：pnpm dev:api');
  toast.error(String(e));
  toast.error(`保存失败：${err}`);
  toast.error(e?.message || '失败');
  toast.error(typeof e.message === 'string' ? e.message : String(e));
  setError((e as Error).message);
  showToast(e instanceof Error ? e.message : '失败', 'err');
  return (
    <div>
      <button title="撤销仅适用于主持登记的纸质签字；电子签名撤销须重新生成整包">撤销</button>
      <button title={`${name}：远程解除该专家的平板配对，平板即时断开并回到配对页`}>解除</button>
    </div>
  );
}
EOF
cat > "$TMP/dirty/apps/api/src/bad.ts" <<'EOF'
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';

export function bad() {
  throw new ServiceUnavailableException('Redis未就绪');
}

export function bad2() {
  throw new BadRequestException({ code: 'REDIS_DOWN', error: '请在.env配置DEEPSEEK_API_KEY' });
}

export function bad3() {
  throw new ConflictException(
    '当前队列未就绪，请稍后重试',
  );
}

export function health() {
  if (!process.env.KMS_SECRET) return { ok: false, error: 'KMS_SECRET未配置' };
  return { ok: true };
}
EOF
# 好坏混在一起：计数必须正好是坏样例的条数（好样例一条都不许被算进去）
mkdir -p "$TMP/mixed/apps/web" "$TMP/mixed/apps/api/src"
cp "$TMP/clean/apps/web/good.tsx" "$TMP/dirty/apps/web/bad.tsx" "$TMP/mixed/apps/web/"
cp "$TMP/clean/apps/api/src/good.ts" "$TMP/dirty/apps/api/src/bad.ts" "$TMP/mixed/apps/api/src/"

# 只有一条 .message 进提示的样例（基线用例）
mkdir -p "$TMP/s2/apps/web"
printf '%s\n' "toast.error(e?.message || '失败');" > "$TMP/s2/apps/web/one.tsx"

mkdir -p "$TMP/allow/apps/web"
cat > "$TMP/allow/apps/web/allow.tsx" <<'EOF'
export const a = "规则兜底"; // copy-lint-allow: 自测——行尾豁免
export const b = /* copy-lint-allow: 自测——行内豁免 */ "规则兜底";
toast.error(e?.message || '失败'); // copy-lint-allow: 自测——结构规则同样豁免
EOF

mkdir -p "$TMP/ignore/apps/web/__tests__"
printf '%s\n' "export const t = '测试账号';" > "$TMP/ignore/apps/web/sample.test.ts"
printf '%s\n' "export const t = '测试账号';" > "$TMP/ignore/apps/web/sample.test.tsx"
printf '%s\n' "export const t = '测试账号';" > "$TMP/ignore/apps/web/__tests__/a.ts"

# ── 用例 ────────────────────────────────────────────────────────────────────
echo "== 干净样例 =="
run "$TMP/none" "$TMP/clean/apps/web" "$TMP/clean/apps/api/src"
expect "好写法一条都不报" 0

echo "== 词表（命中即红）=="
run "$TMP/none" "$TMP/mixed/apps/web" "$TMP/mixed/apps/api/src"
expect "U3 增补的研发黑话" 1 "[U3] 1 处"
expect "U8 厂商/产品名" - "[U8] 1 处"
expect "U9 环境细节（process.env.X 的代码引用不算）" - "[U9] 2 处"

echo "== 结构规则（命中数）=="
expect "S1 整体异常进提示（日志取原文的写法不算）" - "[S1] 2 处"
expect "S2 异常的 .message 直接进提示" - "[S2] 4 处"
expect "S3 解释只写在悬浮提示里（th 的不算）" - "[S3] 2 处"
expect "A1 API 异常文案（含跨行写法；日志行不算）" - "[A1] 4 处"

echo "== 只扫后端路径：前端词表不套到后端源码上 =="
run "$TMP/none" "$TMP/mixed/apps/api/src"
expect "只有 A1" 1 "[A1] 4 处"
has_not "后端路径不套前端规则" '\[(U|S)[0-9]+\]'

echo "== 基线（只减不增）=="
run "$TMP/none" "$TMP/s2/apps/web"
expect "基线里没有：算新增，拦下" 1 "[S2] 1 处"
printf 'S2\t%s/apps/web/one.tsx\ttoast.error(e?.message || %s);\n' "$TMP/s2" "'失败'" > "$TMP/base-s2"
run "$TMP/base-s2" "$TMP/s2/apps/web"
expect "基线里有：放行" 0
# 基线多出一条已经消失的：放行并提示收紧
printf 'S2\t%s/apps/web/one.tsx\tsetError(e.message);\n' "$TMP/s2" > "$TMP/base-stale"
printf 'S2\t%s/apps/web/one.tsx\ttoast.error(e?.message || %s);\n' "$TMP/s2" "'失败'" >> "$TMP/base-stale"
run "$TMP/base-stale" "$TMP/s2/apps/web"
expect "基线里有已消失的条目：放行并提示" 0 "已消失"
run "$TMP/base-stale" "$TMP/s2/apps/web" --prune-baseline
expect "收紧基线：删掉已消失的条目" 0
assert "基线只剩还在的那一条" grep -qF -- "toast.error(e?.message || '失败');" "$TMP/base-stale"
assert "已消失的那条不在了" missing "setError(e.message);" "$TMP/base-stale"
# 收紧不会把新命中写进基线（基线里另有一条已消失的，所以这次真的会重写基线文件）
printf 'S2\t%s/apps/web/one.tsx\tsetError(e.message);\n' "$TMP/s2" > "$TMP/base-new"
run "$TMP/base-new" "$TMP/s2/apps/web" --prune-baseline
expect "有新命中时收紧仍然拦下" 1 "[S2] 1 处"
assert "新命中没被写进基线" missing "toast.error(e?.message || '失败');" "$TMP/base-new"
# 同一文件里两行一模一样是两处：基线记一条只放一行
mkdir -p "$TMP/dup/apps/web"
printf '%s\n%s\n' "toast.error(e?.message || '失败');" "toast.error(e?.message || '失败');" > "$TMP/dup/apps/web/two.tsx"
printf 'S2\t%s/dup/apps/web/two.tsx\ttoast.error(e?.message || %s);\n' "$TMP" "'失败'" > "$TMP/base-dup1"
run "$TMP/base-dup1" "$TMP/dup/apps/web"
expect "两行一样、基线只记一条：第二行算新增" 1 "[S2] 1 处"
printf 'S2\t%s/dup/apps/web/two.tsx\ttoast.error(e?.message || %s);\n' "$TMP" "'失败'" >> "$TMP/base-dup1"
run "$TMP/base-dup1" "$TMP/dup/apps/web"
expect "两行一样、基线记两条：放行" 0
# 只改行尾注释不算改了写法
mkdir -p "$TMP/cmt/apps/web"
printf '%s\n' "setError(e.message); // 2026-11-30 只改了这句注释" > "$TMP/cmt/apps/web/a.tsx"
printf 'S2\t%s/cmt/apps/web/a.tsx\tsetError(e.message);\n' "$TMP" > "$TMP/base-cmt"
run "$TMP/base-cmt" "$TMP/cmt/apps/web"
expect "只改行尾注释：不算新增" 0
# 同一句换了文件：按原文配对，不算新增，基线路径跟着改
mkdir -p "$TMP/move/apps/web"
printf '%s\n' "toast.error(e?.message || '失败');" > "$TMP/move/apps/web/new.tsx"
printf 'S2\t%s/move/apps/web/old.tsx\ttoast.error(e?.message || %s);\n' "$TMP" "'失败'" > "$TMP/base-move"
run "$TMP/base-move" "$TMP/move/apps/web"
expect "同一句换了文件：不算新增" 0
run "$TMP/base-move" "$TMP/move/apps/web" --prune-baseline
assert "基线路径跟着搬到新文件" grep -qF -- "move/apps/web/new.tsx" "$TMP/base-move"
# 这次没扫到的规则：基线条目原样保留
printf 'A1\t%s/x/y.ts\tsome old line\n' "$TMP" > "$TMP/base-partial"
run "$TMP/base-partial" "$TMP/s2/apps/web" --prune-baseline
assert "没扫的后端条目不被删" grep -qF -- "some old line" "$TMP/base-partial"

echo "== 写在下一行的、其余写法 =="
mkdir -p "$TMP/s2m/apps/web" "$TMP/s3m/apps/web" "$TMP/u9/apps/web" "$TMP/u3/apps/web" "$TMP/a1/apps/api/src" "$TMP/cond/apps/web"
printf '%s\n' 'toast.error(' '  e.message' ');' > "$TMP/s2m/apps/web/a.tsx"
run "$TMP/none" "$TMP/s2m/apps/web"
expect ".message 写在提示调用的下一行" 1 "[S2] 1 处"
printf '%s\n' '<button' '  title={' "    '撤销仅适用于主持登记的纸质签字，电子签名撤销须重新生成整包'" '  }' '>' > "$TMP/s3m/apps/web/a.tsx"
run "$TMP/none" "$TMP/s3m/apps/web"
expect "悬浮提示的长句写在下一行" 1 "[S3] 1 处"
printf '%s\n' "toast.error('请在 .env 里配置');" > "$TMP/u9/apps/web/a.tsx"
run "$TMP/none" "$TMP/u9/apps/web"
expect "U9 认 .env" 1 "[U9] 1 处"
printf '%s\n%s\n' 'sub={`副本 ${up}/${total} 可用`}' '<span>P95 耗时</span>' > "$TMP/u3/apps/web/a.tsx"
run "$TMP/none" "$TMP/u3/apps/web"
expect 'U3 认模板串里的「副本」与 P95' 1 "[U3] 2 处"
printf '%s\n%s\n%s\n' "emit('x', { message: '请先启动 Redis' });" "throw new Error('KMS_SECRET 未配置');" "return { error: '请检查 DEEPSEEK_API_KEY' };" > "$TMP/a1/apps/api/src/a.ts"
run "$TMP/none" "$TMP/a1/apps/api/src"
expect "A1 认 message: 与 new Error('…') 两种写法" 1 "[A1] 3 处"
printf '%s\n' "<button title={open ? '这一句很长但只是条件表达式里的一句话' : '另一句也很长的话'}>展开</button>" "<button title={t('撤销仅适用于主持登记的纸质签字，电子签名撤销须重新生成整包')}>撤销</button>" > "$TMP/cond/apps/web/a.tsx"
run "$TMP/none" "$TMP/cond/apps/web"
expect "title 里是条件表达式或函数调用：看不出文案，不报" 0
# 建档：把当前全部存量打成基线（不给基线文件也行；零容忍规则不进基线）
run "$TMP/none" "$TMP/s2/apps/web" "$TMP/s3m/apps/web" "$TMP/u9/apps/web" --dump-baseline
expect "建档：退出码 0" 0
assert "建档：带表头" grep -qF -- '# 文案巡检结构规则基线（只减不增）' <<< "$OUT"
assert "建档：S2 存量在" grep -qF -- "S2	$TMP/s2/apps/web/one.tsx	toast.error(e?.message || '失败');" <<< "$OUT"
assert "建档：S3 存量在" grep -qF -- "S3	$TMP/s3m/apps/web/a.tsx" <<< "$OUT"
assert "建档：U9 是零容忍，不进基线" bash -c "! grep -q '^U9' <<< \"\$OUT\""

echo "== 全量扫描：基线条目不在本次命中里就算消失 =="
LINES="$TMP/lines"; printf '%s\t%s\t%s\n' "apps/web/gone.tsx" 1 "toast.error(e?.message || '失败');" > "$LINES"
printf 'S2\t%s\t%s\nS2\t%s\t%s\n' "apps/web/old.tsx" "setError(e.message);" "apps/web/gone.tsx" "toast.error(e?.message || '失败');" > "$TMP/base-full"
OUT="$(python3 scripts/copy-lint-structure.py --front-lines "$LINES" --api-lines "$TMP/none" --baseline "$TMP/base-full" --full)"; CODE=$?
expect "全量：改掉的算消失、换文件的算搬走" 0 "1 条已消失"
OUT="$(python3 scripts/copy-lint-structure.py --front-lines "$LINES" --api-lines "$TMP/none" --baseline "$TMP/base-full")"; CODE=$?
has_not "只扫一部分：没扫到的文件的条目不当作消失" '已消失'
OUT="$(python3 scripts/copy-lint-structure.py --front-lines "$LINES" --api-lines "$TMP/none" --baseline "$TMP/base-full" --full --prune-baseline)"; CODE=$?
expect "全量收紧" 0
assert "消失的那条被删" missing "setError(e.message);" "$TMP/base-full"
assert "收紧后基线只剩搬走的那条" bash -c "grep -c '^S2' '$TMP/base-full' | grep -qx 1"

echo "== 豁免与排除 =="
run "$TMP/none" "$TMP/allow/apps/web"
expect "copy-lint-allow：行尾与行内两种写法都豁免" 0
run "$TMP/none" "$TMP/ignore/apps/web"
expect "测试文件不扫" 0

echo
if [[ $FAIL -gt 0 ]]; then echo "✗ copy-lint 自测：$PASS 过、$FAIL 败"; exit 1; fi
echo "✓ copy-lint 自测：$PASS 项全过"
