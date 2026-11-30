#!/usr/bin/env python3
"""文案巡检的结构规则——copy-lint.sh 的第二段。

词表只能盯单个词，盯不住「写法」。这里管四类写法。输入是 copy-lint.sh 用 awk 剥掉注释之后的代码行
（每行：文件\t行号\t代码；行尾带 copy-lint-allow 的行在 awk 那一段已经剔除，词表规则与结构规则一并豁免）。

命中即红（零容忍）
  U9  环境细节进了中文文案        同一行有中文，又出现 pnpm / npm run / npx 命令、环境变量名、「环境变量」、.env
  S1  整个异常对象进了提示        toast.error(String(e))、`保存失败：${err}`、JSON.stringify(e)

基线只减不增（存量记在 scripts/copy-lint-baseline.txt；新增的拦下）
  S2  异常的 .message 直接进提示  toast.error(e?.message || '失败')——网络层的原始报错（fetch failed）会原样到用户眼前
  S3  解释只写在悬浮提示里        title="一长句说明"——不悬停看不到，触屏上根本看不到
  A1  后端异常文案里的内部说法    XException('…') / error: '…' / message: '…' 里的产品名、环境变量名、开发命令、研发黑话

基线一行一条：规则\t文件\t代码行。配对看「规则 + 原文」：同一句文案换了文件不算新增，所以基线的总条数
只会因为代码真的改掉而减少。日常只用 `bash scripts/copy-lint.sh --prune-baseline` 删掉已消失的条目，
它不会把新命中写进基线。--dump-baseline 把当前全部存量打出来，只在人工逐条看过之后用来建档。
"""
from __future__ import annotations

import argparse
import collections
import os
import re
import sys

HAN = re.compile(r'[\u4e00-\u9fff]')
# 不用 \b：中文也算「单词字符」，「由DeepSeek大模型」两侧没有词边界
_NOT_WORD_START = r'(?<![A-Za-z0-9_])'
_NOT_WORD_END = r'(?![A-Za-z0-9_])'

# 研发黑话——前端词表（copy-lint.sh 的 U3）与后端异常文案（本文件 A1）共用这一份，--jargon-pattern 交给 shell
JARGON = (
    '心跳|进程|队列|载荷|端点|兜底|并桶|格位|统计桶|中间信封|密码副本|降级理由'
    '|重建索引|建索引|已索引|未索引|索引已'
)
# 只在后端词表里：前端 packages/shared 还有一条通知文案没改，等它改完再并进 JARGON
API_ONLY_JARGON = '终局态'
# 厂商与产品名——名称写功能、不写厂商；--vendor-pattern 交给 shell 的 U8
VENDORS = (
    _NOT_WORD_START + r'(?:Redis|MinIO|DeepSeek|vLLM|pgvector|PostgreSQL|KingbaseES|BullMQ|Docker|Nginx|LibreOffice)' + _NOT_WORD_END
    + '|阿里云|腾讯云|华为云|融易达'
)
ENV_TOKEN = re.compile(
    _NOT_WORD_START + r'(?:pnpm\s+\S+|npm\s+run(?=\s)|npx\s+\S+|NEXT_PUBLIC_[A-Z0-9_]+|DEEPSEEK_[A-Z0-9_]+'
    r'|DATABASE_URL|REDIS_URL|KMS_SECRET|[A-Z][A-Z0-9]+_(?:SECRET|API_KEY))' + _NOT_WORD_END
    + r'|环境变量|\.env(?![A-Za-z0-9_])'
)
PROCESS_ENV = re.compile(r'process\.env\.[A-Za-z0-9_]+')

# 异常变量：e / ex / reason / err / error / apiError / loadErr …
_ERR = r'(?:e|ex|reason|\w*[eE]rr(?:or)?)'
MSG_READ = re.compile(
    r'\b' + _ERR + r'\??\.message\b'
    r'|\(\s*\w+\s+as\s+(?:Error|ApiError|unknown)\s*\)\??\.message'
    r'|\b(\w+)\s+instanceof\s+Error\s*\?\s*\1\.message'
)
# 提示的落点之一：提示函数、错误状态的调用
SINK_CALL = re.compile(
    r'\b(?:[\w.]*[tT]oast[\w.]*|setError|set\w*Error|setMsg|set\w*Message|alert|notify[\w.]*|confirm)\s*\('
)
# 提示的落点之二：对象字面量里的文案键、直接渲染、接住它的变量、重新抛出
SINK = re.compile(
    # 「文案键」只认对象字面量里的（前面是 { 或 ,）和写在行首的；三元式里的「? error :」不算
    r'(?:^|[{,(])\s*(?:message|msg|description|detail|reason|note|text|title|label|error)\s*:'
    r'|\bplaceholder\s*=|\bthrow\s+new\b|\bnew\s+(?:Api)?Error\s*\('
    r'|\b(?:title|label|description|alt)\s*=\s*\{|\{\s*(?:\(\s*\w+\s+as\s+\w+\s*\)\??\s*)?' + _ERR + r'\??\.message\s*\}'
    r'|\b(?:const|let|var)\s+(?:msg|message|errMsg|errorMessage|errorText|reason|reasonText|detail|description|text|notice|tip|hint)\b'
)
LOG_LINE = re.compile(r'console\.(?:log|warn|error|info|debug)\b|logger\.')
# 只认最常见的三个异常变量名：名字以 Err 结尾的变量（sizeErr）多半是一句现成的文案，不是异常对象
_WHOLE = r'(?:e|err|error)'
WHOLE_ERROR = re.compile(
    r'String\(\s*' + _WHOLE + r'\s*\)|\$\{' + _WHOLE + r'\}|JSON\.stringify\(\s*' + _WHOLE + r'\b|\b' + _WHOLE + r'\.toString\(\)'
)

TITLE_ATTR = re.compile(r'\btitle\s*=\s*(?:(["\'])(.*?)\1|\{\s*([\'"`])(.*?)\3\s*\})')
STRING_ONLY = re.compile(r'^\s*(["\'`])(.*?)\1\s*,?\s*$')
PLACEHOLDER = re.compile(r'\$\{[^}]*\}')
# 悬浮提示里的汉字数到了这个数，就是一句说明而不是一个名字
TITLE_SENTENCE_HAN = 12

_STR = r'(["\'`])((?:\\.|(?!\1).)*)\1'
KEYED_MESSAGE = re.compile(r'(?:^|[{,(])\s*(?:error|message|msg)\s*:\s*' + _STR)
EXCEPTION_MESSAGE = re.compile(r'\b(?:[A-Z]\w*)?(?:Exception|Error)\s*\(\s*' + _STR)
A1_WORDS = re.compile(
    r'旧轨|新轨|dual-v3|\.env(?![A-Za-z0-9_])|' + _NOT_WORD_START + r'DEEPSEEK' + _NOT_WORD_END + r'|API Key|（[A-Z][A-Z_]{3,}）'
    r'|' + VENDORS
    + r'|' + _NOT_WORD_START + r'(?:[A-Z][A-Z0-9]*_)+[A-Z0-9]+' + _NOT_WORD_END
    + r'|' + _NOT_WORD_START + r'(?:pnpm\s+\S+|npm\s+run(?=\s))' + _NOT_WORD_END
    + r'|环境变量|' + JARGON + '|' + API_ONLY_JARGON
)

HARD_RULES = ('U9', 'S1')
LEDGER_RULES = ('S2', 'S3', 'A1')
TITLE = {
    'U9': '环境细节进了中文文案',
    'S1': '整个异常对象进了提示',
    'S2': '异常的 .message 直接进提示',
    'S3': '解释只写在悬浮提示里',
    'A1': '后端异常文案里的内部说法',
}
HINT = {
    'S2': '接口给的中文说明才给用户看，网络层的原始报错（fetch failed 之类）只进日志——写成 e instanceof ApiError ? e.message : \'加载失败\'，或封成取文案函数；确属例外的行尾加 copy-lint-allow 并写明理由',
    'S3': '不悬停看不到、触屏上看不到——改成页面上看得见的说明文字；表头全名、图标按钮的悬浮标签不在此列，行尾加 copy-lint-allow 并写明理由',
    'A1': '产品名、环境变量名、开发命令和研发黑话不写给用户——启动期自检、只进服务端日志的，行尾加 copy-lint-allow 并写明理由',
}

BASELINE_HEADER = (
    '# 文案巡检结构规则基线（只减不增）——scripts/copy-lint.sh 消费，规则见 scripts/copy-lint-structure.py\n'
    '# 一行一条：规则\\t文件\\t代码行。代码改掉之后跑 `bash scripts/copy-lint.sh --prune-baseline` 删掉对应条目。\n'
    '# 不要手工加行：新命中应当改写法；确属误报的在代码行尾加 copy-lint-allow 并写明理由。\n'
)

Hit = collections.namedtuple('Hit', 'rule path line code text')
Entry = collections.namedtuple('Entry', 'rule path text')


def line_key(code: str) -> str:
    """基线里记的原文：去掉行尾被截断的 // 残片，空白压成一个空格——只改缩进、只改注释不算改了写法"""
    return re.sub(r'\s+', ' ', re.sub(r'\s*//\s*$', '', code)).strip()


def read_rows(lines_file: str | None) -> dict:
    """awk 过滤结果 → {文件: [(行号, 代码), …]}，保持文件内顺序"""
    rows: dict = collections.OrderedDict()
    if not lines_file or not os.path.exists(lines_file):
        return rows
    with open(lines_file, encoding='utf-8', errors='replace') as f:
        for raw in f:
            parts = raw.rstrip('\n').split('\t', 2)
            if len(parts) != 3:
                continue
            path, number, code = parts
            try:
                no = int(number)
            except ValueError:
                continue
            rows.setdefault(path, []).append((no, code))
    return rows


def title_text_han(raw: str) -> int:
    """悬浮提示文案里的汉字数；模板串只数占位符外面的"""
    return len(HAN.findall(PLACEHOLDER.sub('', raw)))


def title_only_explanation(lines: list, i: int) -> bool:
    """title= 里是一句说明（十几个汉字以上），而不是一个名字"""
    number, code = lines[i]
    stripped = code.lstrip()
    if stripped.startswith(('<th', '<td')):
        return False  # 表格单元放不下全名时把全名放进悬浮提示，是常规做法
    for m in TITLE_ATTR.finditer(code):
        raw = m.group(2) if m.group(2) is not None else m.group(4)
        if title_text_han(raw) >= TITLE_SENTENCE_HAN:
            return True
    # 文案写在下一行：title={ 换行 '一长句' 换行 }
    alone = STRING_ONLY.match(code)
    if alone and i > 0:
        prev_number, prev_code = lines[i - 1]
        if number - prev_number <= 2 and prev_code.rstrip().endswith('title={'):
            return title_text_han(alone.group(2)) >= TITLE_SENTENCE_HAN
    return False


def message_into_prompt(lines: list, i: int) -> bool:
    """读了异常的 .message，又把它交给提示；只进日志、只做判断的不算"""
    number, code = lines[i]
    if '.message' not in code or not MSG_READ.search(code):
        return False
    if SINK_CALL.search(code):
        return True  # 交给提示函数的调用：同一行有没有打日志都不管
    if LOG_LINE.search(code):
        return False  # 只进日志
    if SINK.search(code):
        return True
    # 提示函数的调用没闭合，.message 写在下一行
    for j in range(i - 1, max(-1, i - 4), -1):
        prev_number, prev_code = lines[j]
        if number - prev_number > 6 or LOG_LINE.search(prev_code):
            break
        opened = prev_code.count('(') > prev_code.count(')')
        if (SINK_CALL.search(prev_code) or SINK.search(prev_code)) and (opened or prev_code.rstrip().endswith('=')):
            return True
        if prev_code.count('(') != prev_code.count(')'):
            break  # 外面套着别的调用，不是提示
    return False


def front_hits(rows: dict) -> list:
    out = []
    for path, lines in rows.items():
        for i, (number, code) in enumerate(lines):
            if HAN.search(code) and ENV_TOKEN.search(PROCESS_ENV.sub('', code)):
                out.append(Hit('U9', path, number, code, ''))
            if WHOLE_ERROR.search(code) and '.message' not in code and (
                SINK_CALL.search(code) or (SINK.search(code) and not LOG_LINE.search(code))
            ):
                out.append(Hit('S1', path, number, code, ''))
            if message_into_prompt(lines, i):
                out.append(Hit('S2', path, number, code, line_key(code)))
            if ('title=' in code or STRING_ONLY.match(code)) and title_only_explanation(lines, i):
                out.append(Hit('S3', path, number, code, line_key(code)))
    return out


def api_messages(lines: list, i: int) -> list:
    """这一行里的异常文案：XException('…') 的首参、error: / message: '…' 的值；写在下一行的也算"""
    number, code = lines[i]
    texts = [m.group(2) for m in KEYED_MESSAGE.finditer(code)]
    texts += [m.group(2) for m in EXCEPTION_MESSAGE.finditer(code)]
    alone = STRING_ONLY.match(code)
    if alone and i > 0:
        prev_number, prev_code = lines[i - 1]
        tail = prev_code.rstrip()
        if number - prev_number <= 2 and (
            re.search(r'(?:Exception|Error)\s*\($', tail)
            or re.search(r'(?:^|[{,(])\s*(?:error|message|msg)\s*:$', tail)
        ):
            texts.append(alone.group(2))
    return texts


def api_hits(rows: dict) -> list:
    out = []
    for path, lines in rows.items():
        for i, (number, code) in enumerate(lines):
            for text in api_messages(lines, i):
                if A1_WORDS.search(PLACEHOLDER.sub('', text)):
                    out.append(Hit('A1', path, number, code, line_key(code)))
    return out


def load_baseline(path: str | None) -> list:
    entries = []
    if path and os.path.exists(path):
        with open(path, encoding='utf-8') as f:
            for raw in f:
                parts = raw.rstrip('\n').split('\t', 2)
                if len(parts) == 3 and parts[0] in LEDGER_RULES:
                    entries.append(Entry(*parts))
    return entries


def render_baseline(entries: list) -> str:
    return BASELINE_HEADER + ''.join(f'{rule}\t{path}\t{text}\n' for rule, path, text in sorted(entries))


def reconcile(hits: list, entries: list, in_scope) -> tuple:
    """按「规则 + 原文」配对。返回 (新命中, 换了文件的, 已消失的, 收紧后的基线)"""
    pool: dict = collections.defaultdict(list)
    for entry in entries:
        pool[(entry.rule, entry.text)].append(entry)
    new, moved, kept = [], [], []
    for hit in hits:
        same = pool.get((hit.rule, hit.text))
        if same:
            entry = same.pop(0)
            if entry.path != hit.path:
                moved.append((entry, hit))
            kept.append(Entry(hit.rule, hit.path, hit.text))
        else:
            new.append(hit)  # 新命中只报出来，不进基线
    stale, untouched = [], []
    for (rule, _), rest in pool.items():
        for entry in rest:
            (stale if in_scope(entry) else untouched).append(entry)
    return new, moved, stale, kept + untouched


def show(items: list, limit: int = 5) -> None:
    for hit in items[:limit]:
        print(f'    {hit.path}:{hit.line}: {hit.code.strip()}')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='文案巡检的结构规则（copy-lint.sh 调用）')
    parser.add_argument('--jargon-pattern', action='store_true', help='打印研发黑话词表，交给 shell')
    parser.add_argument('--vendor-pattern', action='store_true', help='打印厂商与产品名词表，交给 shell')
    parser.add_argument('--front-lines', help='前端与 packages 剥掉注释后的代码行')
    parser.add_argument('--api-lines', help='apps/api 剥掉注释后的代码行')
    parser.add_argument('--baseline', help='基线文件')
    parser.add_argument('--full', action='store_true', help='全量扫描（没传路径）：基线条目不在本次命中里就算消失')
    parser.add_argument('--prune-baseline', action='store_true', help='从基线删掉已消失的条目；不会写入新命中')
    parser.add_argument('--dump-baseline', action='store_true', help='把当前全部存量打成基线（建档用，先人工逐条看过）')
    args = parser.parse_args(argv)

    if args.jargon_pattern:
        print(JARGON)
        return 0
    if args.vendor_pattern:
        print(VENDORS)
        return 0

    front_rows = read_rows(args.front_lines)
    api_rows = read_rows(args.api_lines)
    hits = front_hits(front_rows) + api_hits(api_rows)
    if args.dump_baseline:
        sys.stdout.write(render_baseline([Entry(h.rule, h.path, h.text) for h in hits if h.rule in LEDGER_RULES]))
        return 0

    violated = False
    for rule in HARD_RULES:
        found = [h for h in hits if h.rule == rule]
        if found:
            print(f'  [{rule}] {len(found)} 处——{TITLE[rule]}（最多列 5）：')
            show(found)
            violated = True

    scanned_front = set(front_rows)
    scanned_api = set(api_rows)
    evaluated = set()
    if args.front_lines and os.path.exists(args.front_lines):
        evaluated |= {'S2', 'S3'}
    if args.api_lines and os.path.exists(args.api_lines):
        evaluated.add('A1')

    def in_scope(entry: Entry) -> bool:
        """这一条归不归本次扫描管：没扫到的规则、没扫到的文件，基线原样保留"""
        if entry.rule not in evaluated:
            return False
        if args.full:
            return True
        return entry.path in (scanned_front if entry.rule in ('S2', 'S3') else scanned_api)

    new, moved, stale, tightened = reconcile(
        [h for h in hits if h.rule in LEDGER_RULES], load_baseline(args.baseline), in_scope)

    for rule in LEDGER_RULES:
        found = [h for h in new if h.rule == rule]
        if found:
            print(f'  [{rule}] {len(found)} 处——{TITLE[rule]}，基线里没有，算新增（最多列 10）：')
            show(found, 10)
            print(f'    ↳ {HINT[rule]}')
            violated = True

    baseline = args.baseline
    prune = args.prune_baseline and baseline and os.path.exists(baseline) and (stale or moved)
    if stale:
        what = f'已从基线删掉 {len(stale)} 条' if prune else '可以收紧基线'
        print(f'  提示：基线里有 {len(stale)} 条已消失（代码已经改掉），{what}'
              + ('' if prune else '：bash scripts/copy-lint.sh --prune-baseline'))
        for entry in stale[:5]:
            print(f'    {entry.rule}\t{entry.path}\t{entry.text[:100]}')
    if moved:
        what = '基线里的路径已更新' if prune else '基线里的路径可以更新'
        print(f'  提示：有 {len(moved)} 条换了文件（同一句文案搬到别的文件，不算新增），{what}'
              + ('' if prune else '：bash scripts/copy-lint.sh --prune-baseline'))
    if prune:
        with open(baseline, 'w', encoding='utf-8') as f:
            f.write(render_baseline(tightened))
        if new:
            print('  新命中没有写进基线')
    return 1 if violated else 0


if __name__ == '__main__':
    sys.exit(main())
