#!/usr/bin/env python3
"""难页识别的回归清单——本机跑，不联网、不用密钥。

什么时候跑：换了识别模型、改了识别参数（分辨率、去红章阈值、合并规则、朝向判定）之后；开生产在线之前
（在线那一侧要联网、按页计费，没法自动跑——手工步骤见 ARCHITECTURE.md「难页补救」一节）。

    python ocr_quality_check.py                        # 合成样本：脚本自己画，文字全是虚构的
    python ocr_quality_check.py --manifest 清单.json     # 再加上真实难页：页与参考值放在仓库之外，数字钉在清单里

两种都走服务里的同一段本机代码：判朝向（_probe_image → detect_page_rotation）→ 五路图（_hard_page_variants）
→ 本机识别（ocr_images）→ 合并（fuse_lines）。屏幕上只打印角度与字段数，不打印识别出的内容与参考值。
退出码：0 都不低于钉住的数字；1 有退步；2 环境或清单有问题。
"""
import argparse
import collections
import io
import json
import logging
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import pymupdf
from PIL import Image, ImageDraw, ImageFont

import main as service
from ocr_engine import detect_page_rotation, ocr_images
from text_fusion import USCC_CHARS, USCC_WEIGHTS, fuse_lines, line_similarity, normalize_line


class QualityCheckError(Exception):
    """环境或清单有问题——不是识别退步（退出码 2）。"""


# ── 合成样本：文字全是虚构的 ───────────────────────────────────────────────────────
A4_INCHES = (8.27, 11.69)
SAMPLE_DPI = 300            # 样例画成的分辨率（塞进 A4 页，相当于一张 300 DPI 的扫描件）

# 统一社会信用代码的校验位按 GB 32100 算出来，保证是对的——合并规则认它；登记机关与行政区划都用 9，不对应任何真实单位
SYNTHETIC_CODE_BODY = "91999999MA6DEMU00"
SYNTHETIC_CODE = SYNTHETIC_CODE_BODY + USCC_CHARS[
    (31 - sum(USCC_CHARS.index(c) * w for c, w in zip(SYNTHETIC_CODE_BODY, USCC_WEIGHTS)) % 31) % 31]

BODY_LINES = (
    ("code", "统一社会信用代码 " + SYNTHETIC_CODE),
    ("name", "名称 示例测试科技有限公司"),
    ("type", "类型 有限责任公司（自然人投资或控股）"),
    ("addr", "住所 示例省示例市示例区测试路一百号"),
    ("capital", "注册资本 人民币壹仟万元整"),
    ("found", "成立日期 2021年01月21日"),
    ("term", "营业期限 2021年01月21日至长期"),
    ("scope", "经营范围 技术服务、技术开发、技术咨询、技术交流、技术转让、技术推广"),
    ("authority", "登记机关 示例市示例区市场管理局"),
    ("date_issued", "2021年02月08日"),
)
NOTE_LINES = (
    ("note1", "附注一 本样例仅用于识别测试"),
    ("note2", "附注二 文字均为虚构内容"),
    ("note3", "附注三 不对应任何单位"),
)
SEAL_TEXT = "示例测试专用章"

# 2026-12-04 这一版在四个样例上的结果，作为门槛（只许更好）：
# 压章的三页只认一遍会丢 1 个字段——章压着的那一行末尾一个字认错；去红章的四路都读全；合并沿用底稿那一行，所以还是丢 1 个。
SEAL_PASSES_LOST = (1, 0, 0, 0, 0)
SEAL_FUSED_LOST = 1
GREY_PASSES_LOST = (0, 0, 0, 0, 0)
GREY_FUSED_LOST = 0

PASS_NAMES = ("原样", "去红章", "红通道（高清）", "去红章（高清）", "二值化")
# 压章的样例另查一件事：原样那一路读得出章名（引擎看得见红章的字），去红章的三路（上表第 2、4、5 路）就不该再读得出。
# 红通道那一路本来就留着淡淡的章上的红字，不管它。「像章名」的门槛：归一化后与章名有这么像就算
SEAL_NAME_SIMILAR = 0.6
SEALED_PASSES = (1, 3, 4)

Sample = collections.namedtuple("Sample", "key title doc page rotation fields passes_lost fused_lost seal")
PageResult = collections.namedtuple("PageResult", "rotation texts fused added")
ManifestPage = collections.namedtuple("ManifestPage", "key path rotation fields single_lost fused_lost")

FONT_CANDIDATES = (
    ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "SC"),         # 第二个值：要哪一张字面（按字面名找）
    ("/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf", None),
    ("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", None),
    ("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc", None),
    ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", None),         # 哪张字面都行
)


def find_cjk_font() -> tuple:
    """→ (字体文件, 字面序号)。找不到能画汉字的字体时报 QualityCheckError。"""
    for path, wanted in FONT_CANDIDATES:
        if not os.path.isfile(path):
            continue
        if wanted:
            for index in range(8):
                try:
                    font = ImageFont.truetype(path, 20, index=index)
                except OSError:
                    break
                if wanted.lower() in font.getname()[0].lower():
                    return path, index
            continue
        try:
            ImageFont.truetype(path, 20)
        except OSError:
            continue
        return path, 0
    raise QualityCheckError("找不到中文字体（Noto Sans CJK、Droid Sans Fallback、文泉驿任一都行），画不了合成样本")


def _seal(diameter: int, font) -> Image.Image:
    """红章：外圈、五角星、章名一行。不透明——盖在字上，被压住的笔画就没了，像真的章压字。"""
    size = diameter + 8
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    red = (196, 24, 26, 255)
    centre, radius = size / 2, diameter / 2
    draw.ellipse((centre - radius, centre - radius, centre + radius, centre + radius),
                 outline=red, width=max(2, round(diameter * 0.03)))
    star = []
    for k in range(10):
        angle = -math.pi / 2 + k * math.pi / 5
        reach = radius * (0.46 if k % 2 == 0 else 0.19)
        star.append((centre + reach * math.cos(angle), centre + reach * math.sin(angle)))
    draw.polygon(star, fill=red)
    label = font(int(diameter * 0.13))
    box = draw.textbbox((0, 0), SEAL_TEXT, font=label)
    draw.text((centre - (box[2] - box[0]) / 2 - box[0], centre + radius * 0.40), SEAL_TEXT, font=label, fill=red)
    return layer


def _draw_sheet(font_path, font_index, dpi=SAMPLE_DPI, seal=False, grey=False) -> Image.Image:
    """一张「营业执照」样子的页：标题、十行正文；可以压一个红章（压住中间几行），可以叠一层灰字。

    坐标都按比例算、字号按磅换算，画出来的图每次都一样。
    """
    def font(px):
        return ImageFont.truetype(font_path, px, index=font_index)

    width, height = round(A4_INCHES[0] * dpi), round(A4_INCHES[1] * dpi)
    sheet = Image.new("RGB", (width, height), (250, 248, 244))
    draw = ImageDraw.Draw(sheet)
    title = font(round(40 * dpi / 72))
    box = draw.textbbox((0, 0), "营业执照", font=title)
    draw.text(((width - (box[2] - box[0])) / 2 - box[0], height * 0.08), "营业执照", font=title, fill=(20, 20, 20))
    body = font(round(14 * dpi / 72))
    step = round(34 * dpi / 72)
    tops = {}
    y = height * 0.18
    for name, text in BODY_LINES:
        draw.text((width * 0.10, y), text, font=body, fill=(20, 20, 20))
        tops[name] = y
        y += step
    if grey:
        # 一层灰字：斜着的大字压在正文上（半透明灰），底下另有三行小号深灰字
        layer = Image.new("RGBA", sheet.size, (0, 0, 0, 0))
        ImageDraw.Draw(layer).text((width * 0.05, height * 0.30), "样例副本",
                                   font=font(round(90 * dpi / 72)), fill=(110, 110, 110, 150))
        layer = layer.rotate(24, resample=Image.BICUBIC, center=(width / 2, height / 2))
        sheet = Image.alpha_composite(sheet.convert("RGBA"), layer).convert("RGB")
        draw = ImageDraw.Draw(sheet)
        small = font(round(8 * dpi / 72))
        y = height * 0.72
        for _name, text in NOTE_LINES:
            draw.text((width * 0.10, y), text, font=small, fill=(95, 95, 95))
            y += round(8 * 2.2 * dpi / 72)
    if seal:
        stamp = _seal(round(4.2 / 2.54 * dpi), font)
        centre_x = width * 0.56
        centre_y = tops["capital"] + step / 2
        sheet.paste(stamp, (round(centre_x - stamp.size[0] / 2), round(centre_y - stamp.size[1] / 2)), stamp)
    return sheet


def _sheet_page(sheet: Image.Image, landscape=False) -> tuple:
    """把一张扫描图放进一页 A4 PDF（在内存里）→ (文档, 页)。服务按页渲染，和真实扫描件走同一条路。"""
    doc = pymupdf.open()
    wide, tall = (A4_INCHES[1], A4_INCHES[0]) if landscape else A4_INCHES
    page = doc.new_page(width=wide * 72, height=tall * 72)
    buffer = io.BytesIO()
    sheet.save(buffer, format="PNG")
    page.insert_image(page.rect, stream=buffer.getvalue())
    return doc, page


def synthetic_samples() -> list:
    """四个合成样例：压红章、横着扫（转 90°）、倒着放（转 180°）、叠灰字。每个带着应判出的角度与门槛。"""
    font_path, font_index = find_cjk_font()
    sealed = _draw_sheet(font_path, font_index, seal=True)
    plain_fields = list(BODY_LINES)
    pages = {
        "seal": _sheet_page(sealed),
        "turned": _sheet_page(sealed.transpose(Image.Transpose.ROTATE_90), landscape=True),
        "upside": _sheet_page(sealed.transpose(Image.Transpose.ROTATE_180)),
        "grey": _sheet_page(_draw_sheet(font_path, font_index, grey=True)),
    }
    return [
        Sample("seal", "红章压字", *pages["seal"], 0, plain_fields, SEAL_PASSES_LOST, SEAL_FUSED_LOST, True),
        Sample("turned", "横着扫", *pages["turned"], 90, plain_fields, SEAL_PASSES_LOST, SEAL_FUSED_LOST, True),
        Sample("upside", "倒着放", *pages["upside"], 180, plain_fields, SEAL_PASSES_LOST, SEAL_FUSED_LOST, True),
        Sample("grey", "叠灰字", *pages["grey"], 0, BODY_LINES + NOTE_LINES, GREY_PASSES_LOST, GREY_FUSED_LOST, False),
    ]


# ── 逐个字段比对 ────────────────────────────────────────────────────────────────
_NOT_ALNUM = re.compile(r"[^0-9A-Z]")
_DATE = re.compile(r"(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})日?")


def field_found(text, name, value) -> bool:
    """识别出的文本里有没有这个字段。

    叫 `code` 的按连续的字母数字比（中间夹了空格、换行、括号都不算断）；
    名字以 `date` 开头的按日期比（2021-01-21、2021年1月21日、2021.01.21 都算同一个日期）；
    其余去空白、全角转半角、字母转大写后整串包含才算认出。
    """
    flat = normalize_line(text)
    if name == "code":
        code = _NOT_ALNUM.sub("", normalize_line(value))
        return bool(code) and code in _NOT_ALNUM.sub("", flat)
    if name.startswith("date"):
        match = _DATE.fullmatch(normalize_line(value))
        if not match:
            raise QualityCheckError(f"参考值 {name} 要写全年月日（如 2021-01-21），按日期比才比得了")
        year, month, day = match.group(1), int(match.group(2)), int(match.group(3))      # 月、日去掉前导 0：比的时候有没有 0 都算
        return re.search(rf"{year}(?:[-./年])0?{month}(?:[-./月])0?{day}(?!\d)日?", flat) is not None
    return normalize_line(value) in flat


def missing_fields(text, fields) -> list:
    """没认出的字段名，按清单里的次序。"""
    return [name for name, value in fields if not field_found(text, name, value)]


# ── 跑一页 ────────────────────────────────────────────────────────────────────
def run_page(page, dpi=None, detect=None, recognize=None) -> PageResult:
    """对一页走一遍本机这一侧：判朝向 → 五路图 → 识别 → 合并。→ PageResult(判出的角度, 五路文本, 合并后文本, 添了几行)。

    `detect` / `recognize` 缺省就是服务用的那两个函数；给替身只是为了单元测试。
    """
    detect = detect or detect_page_rotation
    recognize = recognize or ocr_images
    rotation = detect(service._probe_image(page))
    try:
        renders = service._hard_page_renders(page, rotation, dpi or service.DEFAULT_DPI)   # (原样, 高分辨率)，与 service 同一个像素上限
        texts = recognize(service._hard_page_variants(*renders))
    except Exception as exc:      # 引擎起不来、模型坏了：这是环境问题，不是识别退步
        raise QualityCheckError("本机识别出错——识别引擎或模型起不来，先看服务能不能启动") from exc
    primary, *alternates = texts
    fused, added = fuse_lines(primary, alternates)
    return PageResult(rotation, list(texts), fused, added)


def dropped_primary_lines(result: PageResult) -> list:
    """底稿里有、合并后没有了的行。合并规则是只添不删，这里应当恒为空。"""
    kept = set(result.fused.split("\n"))
    return [line for line in result.texts[0].split("\n") if line.strip() and line not in kept]


def seal_name_similarity(text) -> float:
    """一路的输出里最像章名的那一行有多像（0 = 一点不像）。"""
    target = normalize_line(SEAL_TEXT)
    return max((line_similarity(target, normalize_line(line)) for line in text.split("\n") if line.strip()), default=0.0)


def _seal_problems(sample: Sample, result: PageResult) -> list:
    """压章的样例：原样那一路要读得出章名，去红章的三路要读不出。读不出章名说明样例压不住、或模型变了——这一条查不下去了，要说出来。"""
    if not sample.seal:
        return []
    if seal_name_similarity(result.texts[0]) < SEAL_NAME_SIMILAR:
        return ["原样那一路读不出章名——样例压不住或识别模型变了，「红章有没有去掉」这一条检查失效"]
    return [f"「{PASS_NAMES[index]}」这一路还读得出章名——红章没去掉"
            for index in SEALED_PASSES if seal_name_similarity(result.texts[index]) >= SEAL_NAME_SIMILAR]


def _turn_problem(found, expected) -> list:
    if found == expected:
        return []
    return [f"判成顺时针转 {found}°，应为 {expected}°"]


def _dropped_problem(result: PageResult) -> list:
    dropped = dropped_primary_lines(result)
    if not dropped:
        return []
    return [f"合并丢了底稿的 {len(dropped)} 行——只添不删的规则被破坏"]


def judge_synthetic(sample: Sample, result: PageResult) -> list:
    """合成样例：角度要判对；五路与合并后丢的字段都不能比钉住的数字多；压章的页红章要去掉；不能丢底稿的行。

    → 问题描述（空 = 没问题）。
    """
    problems = _turn_problem(result.rotation, sample.rotation) + _seal_problems(sample, result)
    for name, text, allowed in zip(PASS_NAMES, result.texts, sample.passes_lost):
        missing = missing_fields(text, sample.fields)
        if len(missing) > allowed:
            problems.append(f"「{name}」这一路丢了 {len(missing)} 个字段（{'、'.join(missing)}），上一版最多丢 {allowed} 个")
    missing = missing_fields(result.fused, sample.fields)
    if len(missing) > sample.fused_lost:
        problems.append(f"合并后丢了 {len(missing)} 个字段（{'、'.join(missing)}），上一版最多丢 {sample.fused_lost} 个")
    return problems + _dropped_problem(result)


def judge_manifest_page(entry: ManifestPage, result: PageResult) -> list:
    """真实难页：角度、只认一遍与合并后认出的字段数都不能比清单里钉的少；不能丢底稿的行。"""
    problems = _turn_problem(result.rotation, entry.rotation)
    total = len(entry.fields)
    for label, text, allowed in (("只认一遍", result.texts[0], entry.single_lost), ("合并后", result.fused, entry.fused_lost)):
        missing = missing_fields(text, entry.fields)
        if len(missing) > allowed:
            problems.append(f"{label}认出 {total - len(missing)}/{total}，上一版 {total - allowed}/{total}：少了 {'、'.join(missing)}")
    return problems + _dropped_problem(result)


# ── 真实难页的清单（放在仓库之外）────────────────────────────────────────────────
def _repo_root() -> str:
    """脚本所在的仓库的根目录（工作树里 .git 是个文件）；找不到就当脚本所在目录。"""
    folder = os.path.dirname(os.path.abspath(__file__))
    while True:
        if os.path.exists(os.path.join(folder, ".git")):
            return folder
        parent = os.path.dirname(folder)
        if parent == folder:
            return os.path.dirname(os.path.abspath(__file__))
        folder = parent


def load_manifest(path) -> list:
    """读清单 → [ManifestPage]。清单与页文件含真实单位信息，放在仓库里的一律不收。

    清单的样子：
        {"note": "…", "pages": [{"key": "乙-10", "file": "yi-10.pdf", "rotation": 0,
                                 "fields": {"code": "…", "addr": "…"}, "baseline": {"single": 4, "fused": 5}}]}
    `rotation` 是上一版判出的角度；`baseline` 是上一版只认一遍、合并后各认出几个字段。
    """
    path = os.path.abspath(path)
    root = _repo_root()
    if os.path.commonpath([root, path]) == root:
        raise QualityCheckError("清单里有真实单位信息，不能放在仓库里——挪到仓库之外的目录再跑")
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except OSError:
        raise QualityCheckError(f"清单读不到：{path}")
    except ValueError:
        raise QualityCheckError("清单不是合法的 JSON")
    pages = data.get("pages") if isinstance(data, dict) else None
    if not isinstance(pages, list) or not pages:
        raise QualityCheckError("清单里要有 pages，至少写一页")
    folder = os.path.realpath(os.path.dirname(path))
    entries = []
    for index, item in enumerate(pages, 1):
        where = f"清单第 {index} 页"
        if not isinstance(item, dict) or not all(isinstance(item.get(key), str) and item[key] for key in ("key", "file")):
            raise QualityCheckError(f"{where}缺 key 或 file")
        rotation = item.get("rotation", 0)
        fields = item.get("fields")
        baseline = item.get("baseline")
        if rotation not in (0, 90, 180, 270):
            raise QualityCheckError(f"{where}（{item['key']}）的 rotation 只能是 0、90、180、270")
        if not isinstance(fields, dict) or not fields or not all(
                isinstance(name, str) and name and isinstance(value, str) and value for name, value in fields.items()):
            raise QualityCheckError(f"{where}（{item['key']}）的 fields 要是「字段名: 参考值」，至少一个")
        if not isinstance(baseline, dict) or not all(
                isinstance(baseline.get(key), int) and not isinstance(baseline.get(key), bool) for key in ("single", "fused")):
            raise QualityCheckError(f"{where}（{item['key']}）的 baseline 要写 single 与 fused 两个整数")
        single, fused = baseline["single"], baseline["fused"]
        if not 0 <= single <= fused <= len(fields):
            raise QualityCheckError(
                f"{where}（{item['key']}）的 baseline 不对：合并只会添行，fused 不会少于 single，两个都不超过字段数")
        page_path = os.path.realpath(os.path.join(folder, item["file"]))
        if os.path.dirname(page_path) != folder:
            raise QualityCheckError(f"{where}（{item['key']}）的页文件要与清单放在同一个目录")
        if not os.path.isfile(page_path):
            raise QualityCheckError(f"{where}（{item['key']}）的页文件不存在：{item['file']}")
        entries.append(ManifestPage(item["key"], page_path, rotation, list(fields.items()),
                                    len(fields) - single, len(fields) - fused))
    return entries


def _open_document(path):
    return pymupdf.open(path)


# ── 两段检查与命令行 ───────────────────────────────────────────────────────────
def _say(line: str) -> None:
    print(line, flush=True)        # 一页要七八秒，逐行刷出来


def check_synthetic(out=_say) -> list:
    """跑四个合成样例。屏幕上逐个打印角度与字段数；→ 问题描述（空 = 没问题）。"""
    out("== 合成样本（文字全是虚构的）==")
    problems = []
    for sample in synthetic_samples():
        result = run_page(sample.page)
        page_problems = judge_synthetic(sample, result)
        lost = "/".join(str(len(missing_fields(text, sample.fields))) for text in result.texts)
        fused_lost = len(missing_fields(result.fused, sample.fields))
        out(f"  {sample.title}  判转 {result.rotation:>3}°（应为 {sample.rotation:>3}°）  五路各丢 {lost}  "
            f"合并后丢 {fused_lost}（最多允许 {sample.fused_lost}）  {'✓' if not page_problems else '✗ 低于上一版'}")
        problems += [f"合成样例「{sample.title}」：{problem}" for problem in page_problems]
    return problems


def check_manifest(path, out=_say) -> list:
    """按清单跑真实难页。屏幕上逐页打印角度与字段数（不打印参考值）；→ 问题描述（空 = 没问题）。"""
    entries = load_manifest(path)
    out(f"== 真实难页（清单：{path}）==")
    problems = []
    single_found = fused_found = total = 0
    for entry in entries:
        with _open_document(entry.path) as document:
            result = run_page(document[0])
        page_problems = judge_manifest_page(entry, result)
        count = len(entry.fields)
        single = count - len(missing_fields(result.texts[0], entry.fields))
        fused = count - len(missing_fields(result.fused, entry.fields))
        single_found, fused_found, total = single_found + single, fused_found + fused, total + count
        out(f"  {entry.key}  判转 {result.rotation:>3}°（上一版 {entry.rotation:>3}°）  "
            f"只认一遍 {single}/{count}（上一版 {count - entry.single_lost}）  "
            f"合并后 {fused}/{count}（上一版 {count - entry.fused_lost}）  {'✓' if not page_problems else '✗ 低于上一版'}")
        problems += [f"{entry.key}：{problem}" for problem in page_problems]
    out(f"  合计  只认一遍 {single_found}/{total}  合并后 {fused_found}/{total}")
    return problems


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="ocr_quality_check.py", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--manifest", metavar="清单.json",
                        help="真实难页的清单（连同页文件放在仓库之外）；不带就只跑合成样本")
    args = parser.parse_args(argv)
    logging.getLogger().setLevel(logging.WARNING)      # 引擎的进度行不上屏
    try:
        problems = check_synthetic()
        if args.manifest:
            problems += check_manifest(args.manifest)
    except QualityCheckError as exc:
        print(f"\n错误：{exc}")
        return 2
    if problems:
        print(f"\n结果：{len(problems)} 处低于上一版钉住的数字——先别换，逐条看：")
        for problem in problems:
            print(f"  - {problem}")
        return 1
    print("\n结果：都不低于上一版钉住的数字。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
