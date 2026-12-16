#!/usr/bin/env python3
"""生成公开招标两份 docx 模板（2026-11-20，spec docs/superpowers/specs/2026-11-20-public-bidding-method-design.md）。

克隆法：以邀请招标两模板为底，XML 级跨 run 文本替换（Word 常把整句拆进多个 <w:t> run，
单节点替换必漏——先例见 apps/api/src/tender-write/tenant-tokens.ts 注释）。
占位符 token（{{采购人名称}} 等）全部保持不变，替换计划引擎零改动复用。

⚠ 公开招标公告模板.docx 已于 2026-11-20 起人工维护（法定口吻八节版：资格审查方式/
  资格条件/招标文件获取三占位符由人工添加，系统侧配套见 buildInvitedBiddingAnnouncementPlan
  与 web PUBLIC_BIDDING_ANNOUNCEMENT_FIELDS）——重跑本脚本会覆盖人工改动，公告模板
  默认跳过，仅 --force-announcement 显式要求时才再生成。

用法：python3 apps/api/scripts/make-public-bidding-templates.py [--dry-run] [--force-announcement]
（默认只写 公开招标文件模板.docx；--dry-run 只打印替换计数不落盘）
"""
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TPL_DIR = ROOT / "模板文件"

# 段落边界哨兵：拼合全文时在跨段落（两 w:t 之间隔 </w:p>）的接缝插入，防替换串
# 跨段落误命中（如上段末「采」+下段首「购人」被拼成一个匹配——哨兵字符永不等于
# 正文，匹配区间一旦跨接缝即被切断）
PARA_SENTINEL = "\x00"

# (正则, 替换) —— 顺序敏感：长串在前，防短串先替换破坏长串匹配
DOC_REPLACEMENTS = [
    # 第一章 招标口吻（邀请→公开欢迎）
    (
        r"采用邀请招标方式进行招标，兹邀请符合本次招标要求的投标人参加投标",
        "采用公开招标方式进行招标，欢迎符合本次招标要求的投标人参加投标",
    ),
    # 第 22 条内部制度声明（2026-12-14 文书裁定：非依法必招口径，法律名称用全称）
    (
        r"本邀请招标系招标人基于内部制度开展的采购活动",
        "本公开招标系招标人基于内部制度开展的采购活动",
    ),
    # 19.1.1 终止情形
    (r"不再符合规定的邀请招标方式适用情形", "不再符合规定的公开招标方式适用情形"),
    # 联合体条款去「被邀请」
    (r"被邀请的投标人以联合体形式参加投标", "投标人以联合体形式参加投标"),
    # 第一章第五节：底稿 2026-12-14 起为「五、邀请方式」（投标邀请书定向邀请、不发公告），
    # 公开招标仍发布招标公告——正文整句还原为官网地址（须排在下方「投标邀请书→招标公告」之前），
    # 目录行与正文标题随之还原
    (
        r"本项目采用邀请招标方式，由\{\{采购人名称\}\}以投标邀请书方式定向邀请特定投标人参加投标，不对外公开发布招标公告。",
        "{{采购人名称}}官网（https://www.scswhi.com.cn/）。",
    ),
    (r"五、邀请方式", "五、发布公告的媒介"),
    # 招标文件获取方式口吻
    (r"在招标文件获取期间下载招标文件", "在招标公告公示期间下载招标文件"),
    # 投标保证金保函段（长串先行）
    (r"不按照邀请招标文件要求提交履约保证金", "不按照招标文件要求提交履约保证金"),
    (r"发生邀请招标文件明确规定", "发生招标文件明确规定"),
    (r"（项目名称）邀请招标，", "（项目名称）公开招标，"),
    # 封面「邀请招标文件」（保函段长串已先行处理，此处余封面等）
    (r"邀请招标文件", "招标文件"),
    # 第一章标题（正文两处 + 目录行）：底稿 2026-12-14 起为「投标邀请书」
    (r"投标邀请书", "招标公告"),
]

ANN_REPLACEMENTS = [
    (r"邀请招标公告", "招标公告"),
    (r"采用邀请招标方式对", "采用公开招标方式对"),
    (r"进行采购，现公示如下", "进行招标，现公告如下"),
    (r"二、采购的货物或者服务的要求", "二、招标内容及要求"),
    (r"采购内容包括", "招标内容包括"),
    # 「采 购 人 / 采购人」→「招 标 人 / 招标人」；{{采购人名称}} 由负向前瞻保护
    (r"采(\s*)购(\s*)人(?!\s*名称)", r"招\1标\2人"),
]

W_T = re.compile(r"<w:t((?:\s[^>]*)?)>(.*?)</w:t>", re.S)


def build_index(xml: str):
    entries = []  # (attrs_start, attrs_end, content_start, content_end)
    for m in W_T.finditer(xml):
        entries.append((m.start(1), m.end(1), m.start(2), m.end(2)))
    parts, index = [], []
    prev_end = None
    for i, (_, _, s, e) in enumerate(entries):
        # 跨段落接缝（两 w:t 之间出现 </w:p>）插哨兵：哨兵字符计入 index 但不指向任何
        # 节点（node=-1）——若替换区间命中哨兵位即视为非法匹配，交由调用方跳过
        if prev_end is not None and "</w:p>" in xml[prev_end:s]:
            parts.append(PARA_SENTINEL)
            index.append((-1, 0))
        seg = xml[s:e]
        parts.append(seg)
        index.extend((i, off) for off in range(len(seg)))
        prev_end = e
    return entries, "".join(parts), index


def write_node(xml: str, entry, new_text: str) -> str:
    """重写单个 <w:t> 内容；新文本带首尾空格且原标签无 xml:space 时补属性（否则 Word 吞空格）。"""
    a_s, a_e, c_s, c_e = entry
    if new_text != new_text.strip() and "xml:space" not in xml[a_s:a_e]:
        xml = xml[:a_e] + ' xml:space="preserve"' + xml[a_e:]
        c_s += len(' xml:space="preserve"')
        c_e += len(' xml:space="preserve"')
    return xml[:c_s] + new_text + xml[c_e:]


def apply_replacements(xml: str, replacements, label: str) -> str:
    counts = {}
    for pattern, repl in replacements:
        while True:
            entries, text, index = build_index(xml)
            m = re.search(pattern, text)
            if not m:
                break
            counts[pattern] = counts.get(pattern, 0) + 1
            s, e = m.span()
            first_i, first_off = index[s]
            last_i, last_off = index[e - 1]
            if first_i == last_i:
                a = entries[first_i]
                node = xml[a[2]:a[3]]
                xml = write_node(xml, a, node[:first_off] + m.expand(repl) + node[last_off + 1:])
            else:
                a = entries[first_i]
                xml = write_node(xml, a, xml[a[2]:a[3]][:first_off] + m.expand(repl))
                entries = build_index(xml)[0]
                for i in range(first_i + 1, last_i):
                    a = entries[i]
                    xml = write_node(xml, a, "")
                    # 逐次重建：清空改变长度，旧坐标会写偏（实测啃掉 '<' 致坏档）
                    entries = build_index(xml)[0]
                a = entries[last_i]
                xml = write_node(xml, a, xml[a[2]:a[3]][last_off + 1:])
    for old, n in counts.items():
        print(f"  [{label}] {n}× /{old[:36]}{'…' if len(old) > 36 else ''}/")
    missed = [p for p, _ in replacements if p not in counts]
    if missed:
        print(f"  [{label}] ⚠ 未命中：{missed}——底稿是否已变更？")
    return xml


def clone(src: Path, dst: Path, replacements, label: str, dry: bool):
    zin = zipfile.ZipFile(src)
    out = {}
    for name in zin.namelist():
        data = zin.read(name)
        if re.fullmatch(r"word/(document|header\d*|footer\d*)\.xml", name):
            data = apply_replacements(data.decode("utf-8"), replacements, f"{label}:{name}").encode("utf-8")
        out[name] = data
    if dry:
        return
    with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for name, data in out.items():
            zout.writestr(name, data)
    print(f"  写出 {dst.name}")


def main():
    dry = "--dry-run" in sys.argv
    force_ann = "--force-announcement" in sys.argv
    print("公开招标文件模板 ← 邀请招标文件模板")
    clone(TPL_DIR / "邀请招标文件模板.docx", TPL_DIR / "公开招标文件模板.docx", DOC_REPLACEMENTS, "文件", dry)
    if force_ann:
        print("公开招标公告模板 ← 邀请招标公告模板（--force-announcement：覆盖人工维护版！）")
        clone(TPL_DIR / "邀请招标公告模板.docx", TPL_DIR / "公开招标公告模板.docx", ANN_REPLACEMENTS, "公告", dry)
    else:
        print("公开招标公告模板：已人工维护（法定口吻八节版），默认跳过——确需再生成加 --force-announcement")


if __name__ == "__main__":
    main()
