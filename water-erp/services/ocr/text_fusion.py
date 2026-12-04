"""多路识别结果的合并——纯文本函数，不碰图像与识别引擎。

两件事：
1. `fuse_lines`：同一页认了几遍，怎么合成一份。规则是保守的、只添不删：
   - 底稿（现状那一遍）的行一行不动；
   - 其余来源只往里添行。一行要添进来，得像一行字、不与已有行重复，并且有旁证——
     另外至少一个来源也认出了几乎相同的这一行，或者这一行里带着一个校验位正确的统一社会信用代码（底稿里没有）。
   - 在线读到的行和本机读数同等对待：只有在线读到、本机哪一路都没有的行添不进来（单一来源的字不进证据）；
   - 添的行用哪种写法：读出来一致的来源最多的那种（平票取先出现的）——与这几路谁先谁后没有关系。
2. `merge_strip_texts`：上下两条各认了一遍，拼回一页，去掉重叠带里重复的行。

规则出自 2026-12-04 在五份真实难页上的实验；改动后跑 `python ocr_quality_check.py`。
"""
import re

# 统一社会信用代码（GB 32100）：字符表与每位权重；校验位 = 31 − (加权和 mod 31)，得 31 记 0
USCC_CHARS = "0123456789ABCDEFGHJKLMNPQRTUWXY"
USCC_WEIGHTS = (1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28)
# 两行相似到了这个数，算「认出了同一行」（多路合并时找旁证用）
NEAR = 0.75
# 拼上下两条时，重叠带里两行要像到这个数才算同一条的两次读数——并且只对够长的行这么比：
# 短行差一个字多半是两行不同的字（「上半页结果」「下半页结果」），不能去掉
STRIP_SAME = 0.9
STRIP_SAME_MIN_LEN = 12
# 添进来的行放在与它有这么像的那一行后面；再不像就接在末尾
WEAK = 0.4
MIN_LINE_CHARS = 4
MIN_CJK_CHARS = 2
MIN_ALNUM_CHARS = 6
# 拼两条时只看顶条的末尾与底条的开头各这么大一段（重叠带在每条的两头，行密时占得多一些）
OVERLAP_WINDOW_PERCENT = 35

# 全角字符（ＡＢＣ、１２３、：／－ 及全角小写）→ 对应的半角
_WIDE = {0xFF01 + offset: chr(0x21 + offset) for offset in range(0x5E)}
_WHITESPACE = re.compile(r"\s+")
_CJK = re.compile(r"[㐀-䶿一-鿿]")
_ALNUM = re.compile(r"[0-9A-Za-z]")     # 大小写都算：没归一化就传进来的行也不至于被判成「不像一行字」
# 登记管理部门代码（1 机构编制、5 民政、9 工商、Y 其他）+ 机构类别与行政区划 7 位数字 + 10 位字母数字；
# 前后不能再接字母数字——18 位以上的是别的编号
_USCC = re.compile(r"(?<![0-9A-Z])[159Y][0-9]{7}[0-9A-Z]{10}(?![0-9A-Z])")


def uscc_check_digit_ok(code: str) -> bool:
    """18 位、字符都在表里、校验位对得上。只认大写原样，比较前先 `normalize_line`。"""
    if len(code) != 18 or any(c not in USCC_CHARS for c in code):
        return False
    total = sum(USCC_CHARS.index(c) * w for c, w in zip(code[:17], USCC_WEIGHTS))
    return USCC_CHARS[(31 - total % 31) % 31] == code[17]


def normalize_line(line: str) -> str:
    """去空白、全角转半角、字母转大写——只为比较用。"""
    return _WHITESPACE.sub("", line.translate(_WIDE)).upper()


def line_is_plausible(norm: str) -> bool:
    """像一行字：去空白后不少于 4 个字符，且至少 2 个汉字或 6 个字母数字。标点、单个字、零碎的数字不算。"""
    if len(norm) < MIN_LINE_CHARS:
        return False
    return len(_CJK.findall(norm)) >= MIN_CJK_CHARS or len(_ALNUM.findall(norm)) >= MIN_ALNUM_CHARS


def _bounded_edit_distance(a: str, b: str, limit: int) -> int:
    """编辑距离；超过 limit 就返回 limit + 1（带状算法，只算对角线附近）。"""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        row = [limit + 1] * (len(b) + 1)
        row[0] = min(i, limit + 1)
        best = row[0]
        for j in range(max(1, i - limit), min(len(b), i + limit) + 1):
            cost = 0 if ca == b[j - 1] else 1
            row[j] = min(previous[j - 1] + cost, previous[j] + 1, row[j - 1] + 1)
            best = min(best, row[j])
        if best > limit:
            return limit + 1
        previous = row
    return previous[len(b)]


def line_similarity(a: str, b: str) -> float:
    """两行（归一化后）有多像：1 完全相同，0 差得远。差了不到四分之一算「有点像」。"""
    longer = max(len(a), len(b))
    if longer == 0:
        return 1.0
    if a == b:
        return 1.0
    if min(len(a), len(b)) >= 3 and (a in b or b in a):
        return 1.0 - abs(len(a) - len(b)) / longer
    limit = max(1, int(longer * 0.25))
    distance = _bounded_edit_distance(a, b, limit)
    return 1.0 - distance / longer if distance <= limit else 0.0


def valid_uscc_in(norm: str):
    """这一行（归一化后）里带着的、校验位正确的统一社会信用代码；没有返回 None。"""
    for match in _USCC.finditer(norm):
        if uscc_check_digit_ok(match.group()):
            return match.group()
    return None


def fuse_lines(primary_text, alternate_texts) -> tuple:
    """几路读数合成一份。→ (合并后的文本, 添了几行)。

    `primary_text` 是底稿（现状那一遍）；`alternate_texts` 是其余来源，每个一份整页文本。
    """
    head = primary_text.split("\n") if isinstance(primary_text, str) and primary_text.strip() else []
    # [归一化的行, 原行]；底稿的空行也留着，位置不变
    kept = [[normalize_line(line), line] for line in head]
    if isinstance(alternate_texts, str):
        alternate_texts = [alternate_texts]
    sources = []          # 每一路：[(归一化的行, 原行)]
    raw_of = {}           # 归一化的行 → 这一路原来的写法
    seen = set()
    order = []            # 候选行，按先出现的次序
    for text in alternate_texts or []:
        if not isinstance(text, str):
            continue
        lines = []
        for line in text.split("\n"):
            norm = normalize_line(line)
            if norm:
                lines.append((norm, line.strip()))
                raw_of.setdefault(norm, line.strip())
        sources.append(lines)
        for norm, _raw in lines:
            if norm not in seen:
                seen.add(norm)
                order.append(norm)

    added = 0
    for norm in order:
        if not line_is_plausible(norm):
            continue
        # 已有几乎相同的行、或本行是已有行的一部分：不添
        best_index, best_score = -1, 0.0
        contained = False
        for index, (existing, _raw) in enumerate(kept):
            if len(norm) >= 2 and norm in existing:
                contained = True
                break
            score = line_similarity(norm, existing)
            if score > best_score:
                best_index, best_score = index, score
        if contained or best_score >= NEAR:
            continue
        # 旁证：还有几路也认出了几乎相同的这一行（每路各算一票），以及各路读出来的是哪种写法
        support = 0
        writings = {}      # 归一化的写法 → 这样写的有几路
        for lines in sources:
            near = {other for other, _raw in lines if len(other) >= 3 and line_similarity(norm, other) >= NEAR}
            if near:
                support += 1
            for other in near:
                writings[other] = writings.get(other, 0) + 1
        code = valid_uscc_in(norm)
        if support < 2 and not (code and code not in "".join(existing for existing, _raw in kept)):
            continue
        # 写法取读出来一致的来源最多的那种（平票取先出现的）：和这几路谁先谁后没有关系
        writing = max(writings, key=writings.get) if writings else norm
        kept.insert(best_index + 1 if best_score >= WEAK else len(kept), [norm, raw_of.get(writing, writing)])
        added += 1
    return "\n".join(raw for _norm, raw in kept), added


def _same_content(a: str, b: str) -> bool:
    if a == b:
        return True
    return min(len(a), len(b)) >= STRIP_SAME_MIN_LEN and line_similarity(a, b) >= STRIP_SAME


def _one_is_part_of_the_other(a: str, b: str) -> bool:
    """一个串在另一个里面（含开头、结尾），且短的那个不长——是同一条被切开的，或者只认出了一截。"""
    shorter, longer = (a, b) if len(a) <= len(b) else (b, a)
    return len(shorter) >= 4 and len(shorter) <= 0.6 * len(longer) and shorter in longer


def merge_strip_texts(top: str, bottom: str) -> str:
    """上下两条的文本拼回一页：重叠带里两边都读到的行只留一次，被切开的半行让给整行。"""
    top_lines = (top or "").split("\n")
    bottom_lines = (bottom or "").split("\n")
    if not (top or "").strip():
        return bottom or ""
    if not (bottom or "").strip():
        return top or ""
    # 向上取整；按整数算，不用小数（20 × 0.35 在浮点里比 7 大一点，取整会多出一行）
    top_window = max(2, -(-len(top_lines) * OVERLAP_WINDOW_PERCENT // 100))
    bottom_window = max(2, -(-len(bottom_lines) * OVERLAP_WINDOW_PERCENT // 100))
    drop_top, drop_bottom = set(), set()
    for i in range(max(0, len(top_lines) - top_window), len(top_lines)):
        a = normalize_line(top_lines[i])
        if len(a) < 3:
            continue
        for j in range(min(len(bottom_lines), bottom_window)):
            b = normalize_line(bottom_lines[j])
            if len(b) < 3:
                continue
            if _same_content(a, b):
                drop_bottom.add(j)
            elif _one_is_part_of_the_other(a, b):
                (drop_top if len(a) < len(b) else drop_bottom).add(i if len(a) < len(b) else j)
    return "\n".join([line for k, line in enumerate(top_lines) if k not in drop_top]
                     + [line for k, line in enumerate(bottom_lines) if k not in drop_bottom])
