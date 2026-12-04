"""多路识别结果的合并——纯文本函数，不碰图像与识别引擎。

两件事：
1. `fuse_lines`：同一页认了几遍，怎么合成一份。规则是保守的、只添不删：
   - 底稿（现状那一遍）的行一行不动；
   - 其余来源只往里添行。一行要添进来，得像一行字、不与已有行重复，并且有旁证——
     另外至少一个来源也认出了几乎相同的这一行，或者这一行里带着一个校验位正确的统一社会信用代码（底稿里没有）。
   - 在线读到的行和本机读数同等对待：只有在线读到、本机哪一路都没有的行添不进来（单一来源的字不进证据）；
   - 添的行用哪种写法：读出来一致的来源最多的那种（平票取先出现的）——与这几路谁先谁后没有关系。
2. `merge_strip_texts`：上下两条各认了一遍，拼回一页，去掉重叠带里重复的行。只去接缝两侧按顺序对得上的那几行；
   对上的行里得有一行是独一份的才认这个对法，否则（表格里每行都一样的格子）按重叠带的行数估计去掉——
   重叠带之外、内容相同的行是内容，不是重复。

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
# 上下两条各占整页的一半多一点，中间重叠这么多（占整页高的比例）。page_image.split_strips 按它切，这里按它估重叠带里有几行
STRIP_OVERLAP = 0.10
# 重叠带占每一条的比例：每条占整页的 (1 + 重叠比例) ÷ 2
STRIP_OVERLAP_SHARE = STRIP_OVERLAP / ((1 + STRIP_OVERLAP) / 2)
# 拼两条时只在顶条的末尾与底条的开头各这么大一段里找接缝（重叠带在每条的两头，行密时占得多一些）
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


# 18 位身份证号的形状：前 17 位全是数字，第 7–14 位是出生日期（年 1800–2099、月 1–12、日 1–31）
_ID_NUMBER_SHAPE = re.compile(r"[0-9]{6}(?:1[89][0-9]{2}|20[0-9]{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])[0-9]{3}[0-9X]")


def looks_like_id_number(code: str) -> bool:
    """这一串（已归一化）像不像 18 位身份证号。

    两种编号的校验位算法不同，约 3% 的身份证号恰好能过统一社会信用代码的校验位。真的信用代码里前 17 位全是
    数字、第 7–14 位又是出生日期的极少见（第 7–8 位是行政区划的末两位，得正好是 18、19、20）：像身份证号的不当信用代码用。
    """
    return len(code) == 18 and _ID_NUMBER_SHAPE.fullmatch(code) is not None


def valid_uscc_in(norm: str):
    """这一行（归一化后）里带着的、校验位正确的统一社会信用代码；没有返回 None。像身份证号的不算。"""
    for match in _USCC.finditer(norm):
        if uscc_check_digit_ok(match.group()) and not looks_like_id_number(match.group()):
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


def _same_line(a: str, b: str):
    """两条里的这两行是不是页面上同一行的两次读数：'same'（去掉底条的那一行）或 'part'（一个是另一个的一截，
    去掉短的那个）；不是返回 None。不足 3 个字符的行不比——太短了，相同也说明不了什么。"""
    if len(a) < 3 or len(b) < 3:
        return None
    if _same_content(a, b):
        return "same"
    return "part" if _one_is_part_of_the_other(a, b) else None


def _overlap_budget(top_count: int, bottom_count: int) -> int:
    """重叠带里大约有几行：按两条里较短的那条的行数估（取整；至少 1 行）。"""
    return max(1, round(STRIP_OVERLAP_SHARE * min(top_count, bottom_count)))


def _pinned(top_window: list, bottom_window: list, offset: int, run: int) -> bool:
    """按这个错位对上的 run 行里，有没有哪一对把错位钉住了：

    - 两条里一字不差、且各自在比对窗口里只出现一次的一行（编号、姓名、长句这类）；
    - 或者一行只认出一截、另一条里是整行，而整行够长、在自己这条的窗口里只出现一次、对方窗口里没有第二个。

    「只出现一次」要在整个比对窗口里数，不能只数对上的这几行：窗口里别的行也有它，就钉不住。
    差一两个字的那一对不算：表格里相邻两行的名称常常就差一个序号（「第6项」「第7项」），按它钉会钉到错的错位上。
    """
    tail = top_window[len(top_window) - offset:]
    for a, b in zip(tail[:run], bottom_window[:run]):
        if a == b and top_window.count(a) == 1 and bottom_window.count(b) == 1:
            return True
        longer = a if len(a) >= len(b) else b
        own, other = (top_window, bottom_window) if longer is a else (bottom_window, top_window)
        if (len(longer) >= STRIP_SAME_MIN_LEN and own.count(longer) == 1 and other.count(longer) == 0
                and _one_is_part_of_the_other(a, b)):
            return True
    return False


def _seam_overlap(top_window: list, bottom_window: list, budget: int) -> tuple:
    """找出重叠带：返回 (对齐用的错位, 要去掉的底条行数)；对不上返回 (0, 0)。两个窗口都已归一化；budget 见 _overlap_budget。

    底条开头第 j 行对应顶条倒数第 k − j 行（k = 重叠的行数）。k 取 1…K 逐个试：从底条第 0 行起连续对上几行。

    对上了几行，还得看这几行靠不靠得住（_pinned）：
    - 有钉得住的错位：取其中对上最多的那个（对上的一样多时取小的——重叠得越少，去掉的越少），按对上的算。
      重叠带里的行有疏有密，对上的行数可以比估计的多；
    - 哪个错位都钉不住（表格里每行都一样的格子）：换个错位也对得上，对不齐——取对上最多的那个错位，但只按重叠带的
      行数估计去掉（_overlap_budget）。
    """
    best_run, best_offset = 0, 0
    pinned_run, pinned_offset = 0, 0
    for offset in range(1, min(len(top_window), len(bottom_window)) + 1):
        run = 0
        while run < offset and _same_line(top_window[len(top_window) - offset + run], bottom_window[run]):
            run += 1
        if run > best_run:
            best_run, best_offset = run, offset
        if run > pinned_run and _pinned(top_window, bottom_window, offset, run):
            pinned_run, pinned_offset = run, offset
    if pinned_run:
        return pinned_offset, pinned_run
    if not best_run:
        return 0, 0
    return best_offset, min(best_run, budget)


def merge_strip_texts(top: str, bottom: str) -> str:
    """上下两条的文本拼回一页：重叠带里两边都读到的行只留一次，被切开的半行让给整行。

    只去掉重叠带里的行（接缝两侧按顺序对得上的那几行）。表格里连续几行一样的格子是内容：接缝两边的行逐两比对、
    逢相同就去掉的话，重叠带之外那些行的格子会被当成重复去掉。
    """
    top_lines = (top or "").split("\n")
    bottom_lines = (bottom or "").split("\n")
    if not (top or "").strip():
        return bottom or ""
    if not (bottom or "").strip():
        return top or ""
    # 向上取整；按整数算，不用小数（20 × 0.35 在浮点里比 7 大一点，取整会多出一行）
    top_window = max(2, -(-len(top_lines) * OVERLAP_WINDOW_PERCENT // 100))
    bottom_window = max(2, -(-len(bottom_lines) * OVERLAP_WINDOW_PERCENT // 100))
    top_norm = [normalize_line(line) for line in top_lines]
    bottom_norm = [normalize_line(line) for line in bottom_lines]
    offset, overlap = _seam_overlap(top_norm[max(0, len(top_lines) - top_window):], bottom_norm[:bottom_window],
                                    _overlap_budget(len(top_lines), len(bottom_lines)))
    drop_top, drop_bottom = set(), set()
    for j in range(overlap):
        i = len(top_lines) - offset + j
        if _same_line(top_norm[i], bottom_norm[j]) == "part" and len(top_norm[i]) < len(bottom_norm[j]):
            drop_top.add(i)     # 顶条这一行只有一截：让给底条的整行
        else:
            drop_bottom.add(j)
    return "\n".join([line for k, line in enumerate(top_lines) if k not in drop_top]
                     + [line for k, line in enumerate(bottom_lines) if k not in drop_bottom])
