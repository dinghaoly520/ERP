#!/usr/bin/env python3
"""变更/补遗公告模板补「开标时间」节（2026-12-08 用户裁定：无论是否调整都必须载明）。

两模板在「三、轮次」与「四、事由」之间插入新节「四、开标时间：{{开标时间}}」，
后续节序号顺延（事由→五、内容→六、公示期限→七、监督举报→八）。
段落级重写：整段 runs 合并为单 run（保留首 run 的 rPr 字体），防跨 run 文本拆分漏替换。
用法：python3 apps/api/scripts/add-opening-time-to-change-addendum-templates.py [--dry-run]
"""
import re
import sys
import zipfile
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TPL_DIR = ROOT / "模板文件"

# (模板文件, 节词干, 事由节名) —— 两模板节文案不同（变更理由/补遗事由），编号顺延同构
TARGETS = [
    ("变更公告模板.docx", "变更", "变更理由"),
    ("补遗公告模板.docx", "补遗", "补遗事由"),
]

P_RE = re.compile(r"<w:p\b[^>]*>.*?</w:p>", re.S)
T_RE = re.compile(r"<w:t[^>]*>([^<]*)</w:t>")
R_RE = re.compile(r"<w:r\b.*?</w:r>", re.S)
RPR_RE = re.compile(r"<w:rPr>.*?</w:rPr>", re.S)


def para_text(p_xml: str) -> str:
    return "".join(T_RE.findall(p_xml))


def rewrite_para(p_xml: str, new_text: str) -> str:
    """整段重写为单 run（保留段落属性与首 run 的 rPr）。"""
    runs = R_RE.findall(p_xml)
    first_rpr = ""
    m = RPR_RE.search(runs[0]) if runs else None
    if m:
        first_rpr = m.group(0)
    head = p_xml[: p_xml.index(runs[0])] if runs else p_xml[: p_xml.rindex("</w:p>")]
    tail = p_xml[p_xml.rindex(runs[-1]) + len(runs[-1]):] if runs else p_xml[p_xml.rindex("</w:p>"):]
    run = f'<w:r>{first_rpr}<w:t xml:space="preserve">{new_text}</w:t></w:r>'
    return head + run + tail


def transform(xml: str, kind: str, reason_word: str) -> tuple[str, list[str]]:
    log: list[str] = []
    # 1) 节序号顺延（先改后面的，防顺序干扰）
    renumber = {
        f"七、监督举报": "八、监督举报",
        f"六、公示期限：{{{{公示期限}}}}": f"七、公示期限：{{{{公示期限}}}}",
        f"五、{kind}内容：": f"六、{kind}内容：",
        f"四、{reason_word}：{{{{变更理由}}}}": f"五、{reason_word}：{{{{变更理由}}}}",
    }
    out = []
    pos = 0
    round_para_xml = None
    inserts: list[str] = []
    for m in P_RE.finditer(xml):
        p_xml = m.group(0)
        text = para_text(p_xml)
        new_text = renumber.get(text.strip())
        if new_text:
            log.append(f"重编号：{text.strip()} → {new_text}")
            p_xml = rewrite_para(p_xml, new_text)
        elif text.strip() == f"三、{kind}轮次：第{{{{变更轮次}}}}轮":
            round_para_xml = p_xml  # 记录轮次段（新节插它后面），原文不动
        out.append(xml[pos:m.start()])
        out.append(p_xml)
        if round_para_xml is not None and p_xml is round_para_xml:
            inserts.append(len(out))  # 此段之后插入新节
        pos = m.end()
    out.append(xml[pos:])
    if round_para_xml is None:
        raise SystemExit(f"未找到「三、{kind}轮次」段——模板结构与脚本预期不符，中止")
    for idx in reversed(inserts):
        new_para = rewrite_para(round_para_xml, "四、开标时间：{{开标时间}}")
        out.insert(idx, new_para)
    log.append("插入新节：四、开标时间：{{开标时间}}")
    return "".join(out), log


def main() -> None:
    dry = "--dry-run" in sys.argv
    for fname, kind, reason_word in TARGETS:
        path = TPL_DIR / fname
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8")
            names = z.namelist()
        if "{{开标时间}}" in xml:
            print(f"== {fname}\n    已含 {{开标时间}} 占位符，跳过（幂等防重复插入）")
            continue
        new_xml, log = transform(xml, kind, reason_word)
        print(f"== {fname}")
        for line in log:
            print("  ", line)
        if dry:
            continue
        tmp = path.with_suffix(".docx.tmp")
        with zipfile.ZipFile(path) as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
            for name in names:
                data = new_xml.encode("utf-8") if name == "word/document.xml" else zin.read(name)
                zout.writestr(name, data)
        shutil.move(tmp, path)
        print(f"   已写回 {path}")


if __name__ == "__main__":
    main()
