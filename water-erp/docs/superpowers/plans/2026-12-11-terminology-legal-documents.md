# 法定文书术语对照与落地·批次 2 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 对 19 份 docx 模板与代码里生成文书的文本出「原文 → 改后 → 依据」对照表，用户确认后落地，使法定文书符合法规用语、同一份文书内不再两套用语混用。

**Architecture:** 模板的固定文本是代码的契约——`tender-write.template.ts` 有 297 处 `targetText` 靠段落原文定位替换点，若干 spec 直接读模板文本。所以先提取全文、盘清代码依赖，再出对照表；落地用只改文字节点的脚本，改模板与改代码两侧同步。有一道用户确认闸：对照表出来后停下，确认后才动模板。

**Tech Stack:** Python 3（`lxml`、`python-docx` 本机已装）；TypeScript；jest。

**Spec:** `docs/superpowers/specs/2026-12-11-system-terminology-consistency-design.md` §4.1 第②层
**判定依据:** `docs/术语基线-平台口径与法规用语对照表.md`；法规用语与条文见 `docs/术语基线-法规与成熟平台用语调研-2026-12-11.md`

## Global Constraints

- 只在用户确认对照表之后才改模板与文书文本。已裁定点明的「中标单位为…」→「中标人为…」不需要再确认。
- 不动：docx 的占位符名（`{{…}}`）及其顺序；表格结构、样式、编号、图片；`targetText` 以外靠段落原文定位的逻辑（改模板前先查清）；`apps/api/模板文件/` 里现成的 `.bak4` 文件。
- 改模板的任何一段固定文本，都要同步改掉代码里以它定位的 `targetText` 与读它的 spec。
- 平台口径与法规用语的整体性差异（基线第 4 节）在这里不借机改掉，只在对照表里列为「需裁定」。
- 工具脚本是一次性的，放 `/tmp/term-sweep/`，不进仓库。模板操作在 `/tmp/term-sweep/docx-work/` 的副本上做，核对无误再拷回。
- 模板目录实际是 19 份 `.docx`（另有 1 份 `中标通知书台账.xlsx` 只看不改、1 份 `.bak4` 备份与 `.DS_Store` 不要动）。替换脚本依赖 lxml，系统 `python3 -I` 隔离模式下找不到这个包——跑 `docx_replace.py` 一律用 `services/ocr/.venv/bin/python3 -I /tmp/term-sweep/docx_replace.py …`（保持隔离；提取脚本只用标准库，`python3 -I` 即可）。
- 行号仅参考，定位一律用原文片段。

---

### Task 1: 提取与替换工具、模板全文

**Files:**
- Create（仓库外）: `/tmp/term-sweep/docx_extract.py`、`/tmp/term-sweep/docx_replace.py`
- Create（仓库外）: `/tmp/term-sweep/docx-text/*.txt`、`/tmp/term-sweep/docx-orig/*.docx`

**Interfaces:**
- Produces: `python3 -I /tmp/term-sweep/docx_extract.py <文件.docx>` 输出 `部件名#段落号<TAB>段落全文`；`python3 -I /tmp/term-sweep/docx_replace.py <文件.docx> <替换表.tsv>`，替换表每行 `部件名<TAB>段落号<TAB>旧串<TAB>新串`。

- [ ] **Step 1: 写提取脚本**

`/tmp/term-sweep/docx_extract.py`：

```python
#!/usr/bin/env python3
"""docx 全文提取：把正文与页眉页脚里的段落按顺序编号输出（只读）。
用法: python3 -I docx_extract.py <文件.docx>
输出每行: 部件名#段落号<TAB>段落全文   （段落号与 docx_replace.py 同一套，表格与文本框里的段落也算）
"""
import re
import sys
import zipfile
from xml.etree import ElementTree as ET

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
PART = re.compile(r'word/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$')


def main():
    with zipfile.ZipFile(sys.argv[1]) as archive:
        parts = [n for n in archive.namelist() if PART.match(n)]
        parts.sort(key=lambda n: (0 if 'document' in n else 1, n))
        for name in parts:
            root = ET.fromstring(archive.read(name))
            for number, paragraph in enumerate(root.iter(W + 'p'), 1):
                text = ''.join(t.text or '' for t in paragraph.iter(W + 't'))
                if text.strip():
                    print(f'{name}#{number}\t{text}')


if __name__ == '__main__':
    main()
```

- [ ] **Step 2: 写替换脚本**

`/tmp/term-sweep/docx_replace.py`：

```python
#!/usr/bin/env python3
"""docx 文本替换（跨 run 生效）：只改 w:t 里的文字，不动其余结构、样式与命名空间声明。
用法: python3 -I docx_replace.py <文件.docx> <替换表.tsv>
替换表每行四列、制表符分隔：部件名<TAB>段落号<TAB>旧串<TAB>新串（取自 docx_extract.py 的输出）。
约束：旧串在指定段落的全文里必须恰好出现一次；替换不得改变占位符 {{…}} 的集合与顺序。
任何一条不满足，整体不写盘并以非零状态退出。
"""
import re
import shutil
import sys
import zipfile
from lxml import etree

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
XML_SPACE = '{http://www.w3.org/XML/1998/namespace}space'
TOKEN = re.compile(r'\{\{[^}]+\}\}')


def replace_in_paragraph(paragraph, old, new):
    nodes = list(paragraph.iter(W + 't'))
    texts = [node.text or '' for node in nodes]
    full = ''.join(texts)
    count = full.count(old)
    if count != 1:
        raise ValueError(f'「{old}」在该段落出现 {count} 次，应恰好一次')
    start = full.index(old)
    end = start + len(old)
    updated = full[:start] + new + full[end:]
    if TOKEN.findall(full) != TOKEN.findall(updated):
        raise ValueError(f'「{old}」→「{new}」会改变占位符')
    position = 0
    first = True
    for node, text in zip(nodes, texts):
        begin, finish = position, position + len(text)
        position = finish
        if finish <= start or begin >= end:
            continue
        low = max(start, begin) - begin
        high = min(end, finish) - begin
        if first:
            node.text = text[:low] + new + text[high:]
            first = False
        else:
            node.text = text[:low] + text[high:]
        node.set(XML_SPACE, 'preserve')


def main():
    path, table = sys.argv[1], sys.argv[2]
    edits = {}
    with open(table, encoding='utf-8') as handle:
        for line in handle:
            line = line.rstrip('\n')
            if not line or line.startswith('#'):
                continue
            part, number, old, new = line.split('\t')
            edits.setdefault(part, []).append((int(number), old, new))
    if not edits:
        print('替换表为空')
        sys.exit(2)

    with zipfile.ZipFile(path) as source:
        infos = source.infolist()
        payload = {info.filename: source.read(info.filename) for info in infos}

    done = 0
    for part, items in edits.items():
        root = etree.fromstring(payload[part])
        paragraphs = {number: p for number, p in enumerate(root.iter(W + 'p'), 1)}
        for number, old, new in items:
            replace_in_paragraph(paragraphs[number], old, new)
            done += 1
        payload[part] = etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)

    temporary = path + '.tmp'
    with zipfile.ZipFile(temporary, 'w') as target:
        for info in infos:
            target.writestr(info, payload[info.filename])
    shutil.move(temporary, path)
    print(f'{path}: 已替换 {done} 处')


if __name__ == '__main__':
    main()
```

- [ ] **Step 3: 备份并提取 19 份模板**

```bash
mkdir -p /tmp/term-sweep/docx-orig /tmp/term-sweep/docx-work /tmp/term-sweep/docx-text
cp apps/api/模板文件/*.docx /tmp/term-sweep/docx-orig/
cp apps/api/模板文件/*.docx /tmp/term-sweep/docx-work/
for f in /tmp/term-sweep/docx-orig/*.docx; do
  python3 -I /tmp/term-sweep/docx_extract.py "$f" > "/tmp/term-sweep/docx-text/$(basename "$f" .docx).txt"
done
wc -l /tmp/term-sweep/docx-text/*.txt
```

预期：19 个文本文件；公告类模板各几十行，采购文件模板各几百行。

- [ ] **Step 4: 在副本上试跑替换脚本**

```bash
cp /tmp/term-sweep/docx-orig/流标公示模板.docx /tmp/term-sweep/trial.docx
python3 -I /tmp/term-sweep/docx_extract.py /tmp/term-sweep/trial.docx | head -5
```

从输出里取标题那一行的部件名与段落号，写一张只含这一行的替换表（旧串取该段全文里的一小段），执行：

```bash
printf 'word/document.xml\t<段落号>\t流标公示\t流标公示（试跑）\n' > /tmp/term-sweep/trial.tsv
python3 -I /tmp/term-sweep/docx_replace.py /tmp/term-sweep/trial.docx /tmp/term-sweep/trial.tsv
python3 -I /tmp/term-sweep/docx_extract.py /tmp/term-sweep/trial.docx | head -5
unzip -t /tmp/term-sweep/trial.docx | tail -1
python3 -c "import docx; docx.Document('/tmp/term-sweep/trial.docx'); print('python-docx 可打开')"
```

预期：提示「已替换 1 处」；重新提取后标题带「（试跑）」；`unzip -t` 报 `No errors detected`；python-docx 能打开。再故意把旧串写成段落里出现两次或零次的串跑一遍，预期脚本报错且不写盘。试跑文件用完删掉。

---

### Task 2: 盘点代码侧对模板固定文本的依赖

**Files:**
- Create: `docs/术语巡查-2026-12/文书-代码依赖清单.md`

- [ ] **Step 1: 列出靠段落原文定位的代码**

```bash
python3 -I scripts/term-sweep.py "targetText: '" apps/api/src/tender-write/tender-write.template.ts --tests > /tmp/term-sweep/target-text.txt
wc -l /tmp/term-sweep/target-text.txt
grep -n -E '固定文本|原文命中|includes\(|indexOf\(' apps/api/src/project-management/project-management.service.ts | grep -E "评审报告|商谈|备案" | head
```

把 `targetText` 的 297 处按模板归并（每个替换计划函数服务哪份模板，看函数名与上方注释），列成「模板 → 依赖的段落原文」清单。再找出其他靠模板原文定位的逻辑：`project-management.service.ts` 里对「直接采购评审报告模板」固定文本的命中、公告与通知书生成里按段落原文替换的地方。

- [ ] **Step 2: 列出读模板文本的 spec**

```bash
grep -rln -E "模板文件/|\.docx" apps/api/src --include='*.spec.ts'
```

对每个 spec 记下它读哪份模板、断言了哪些固定文本（这些文本改了，spec 要同步）。

- [ ] **Step 3: 写清单**

`docs/术语巡查-2026-12/文书-代码依赖清单.md`：两张表——「模板 → 代码里依赖的段落原文（文件与函数）」、「spec → 读了哪份模板、钉了哪些文本」。Task 3 出对照表时，凡动到清单里的段落，都要标成「代码依赖，两侧同步」。

---

### Task 3: 出对照表（两个子代理并行，产出的文件由主会话合并）

**Files:**
- Create: `docs/术语巡查-2026-12/文书对照表-采购文件.md`（Task 3a）
- Create: `docs/术语巡查-2026-12/文书对照表-公告与通知书.md`（Task 3b）

**只读任务，不改任何模板与代码。** 对照表是给用户逐条确认的，要让人不看原文也能判断。

**每一行的格式**：

| 编号 | 位置 | 原文 | 改后 | 依据 | 类别 |
|---|---|---|---|---|---|

- 「位置」：模板用 `文件名 部件#段落号`；代码侧用 `文件路径` 加原文片段。
- 「类别」：**A** 同一文书内两套用语混用、从别的模板克隆后的残留（建议直接改）；**B** 涉及方式与阶段语义，需要裁定；**C** 这一段被代码按原文定位（Task 2 清单里有的），改的时候两侧同步。
- 同一处原文在文书中重复出现很多遍的（如采购文件正文里的「供应商」），按「段落号列表」合并成一行，不要一行一段。

**Task 3a：六份采购文件模板**（`邀请招标文件模板`、`公开招标文件模板`、`谈判采购文件模板`、`询比采购文件模板`、`竞价采购文件模板`、`直接采购模板`）。逐份通读提取的全文，按基线第 2 节的三套词（招标：招标人／投标人／投标文件／评标委员会／评标报告／中标人／投标保证金；非招标：采购人／供应商／响应文件／评审小组或谈判小组／评审报告／成交供应商／保证金）核对。已知的线索，要逐处落实成行：

- 邀请招标与公开招标文件：「采购人」约 10 处、「成交」约 17 处、「评审」约 16 处混在招标用语里；章节名《评审程序和评定成交的标准》出现在招标文件里；「中标人」与「供应商」「成交人」并存。按招标投标法第十九条、第四十条，12 号令第四十二条，逐处判断：招标文件里应统一成招标系用语。
- 询比采购文件：「中标供应商」约 18 处对「成交供应商」约 7 处、「成交人」约 6 处；「中标通知书」1 处对「成交通知书」5 处。按 GB/T 43711—2024 第 3.5 条、第 7.4 条，非招标方式应统一成采购系用语（成交供应商）；通知书的名字属于 B 类——采购文件里写的是成交通知书，平台实际发出的是中标通知书。
- 竞价采购文件：从招标模板克隆后残留「评标委员会」约 21 处、「评标」约 51 处，章节名《综合评分法评标标准》；「中标」约 51 处对「成交」约 27 处。同上。
- 直接采购模板：「谈判小组」约 10 处、「开标」约 9 处、「投标人」「投标文件」各约 3 处对「响应文件」约 31 处。直接采购没有开标环节，这里的「开标」要逐处看指的是什么（B 类居多）。
- 六份里都有的：评标委员会负责人的叫法（12 号令第九条是「评标委员会负责人」）；异议的表述；「报名」一词（平台没有报名这个动作，按实际动作改写成拟参与或获取文件，B 类）；「投标保证金」用在非招标方式里（基线第 4 节已保留，不改，只核对前后一致）。

**Task 3b：十三份公告、通知书、评审报告、备案表模板 + 代码侧文书文本**（`中标公告模板`、`流标公示模板`、`变更公告模板`、`补遗公告模板`、`公开招标公告模板`、`邀请招标公告模板`、`谈判采购公告模板`、`询比采购公告模板`、`竞价采购公告模板`、`直接采购公告模板`、`中标通知书模板`、`直接采购评审报告模板`、`直接采购备案表模板`；`中标通知书台账.xlsx` 只看不改）。已知的线索：

- 中标公告模板：标题「中标公示」（法定没有这个名字）；第五段「中标候选人公示信息」（定标前）与第六段「中标结果公示信息」（定标后）合在一份文书里，而平台的公示在定标之后；表格里「中标候选人名称」下面的值叫「投标单位」；「按规定招标流程进行了开标、评标、定标」对非招标项目不成立；「采购限价：最高限价」（招标投标法定词是「最高投标限价」，条例第二十七条）；「监督举报」一节缺「提出异议的渠道和方式」（10 号令第六条）。这些大多是 B 类。
- 流标公示模板：标题「流标公示」与正文「流标原因」——法规正文没有「流标」，对应「重新招标」「终止招标」「终止采购」（12 号令第二十七条、条例第三十一条、GB/T 43711 第 7.3.3 条）。B 类。
- 变更公告与补遗公告：法规用语是「澄清或者修改」（招标投标法第二十三条、条例第二十一条）；正文里的「公示期限」基线口径是「公示期」；「监督部门／监督人」保留。标题是 B 类，正文用词是 A 类。
- 邀请招标公告模板：「采用邀请招标方式…现公示如下」「三、报名方式及条件」——邀请招标的法定文书是投标邀请书（招标投标法第十七条），不发公告。B 类；「采购人」在招标文书里应为「招标人」是 A 类。
- 各公告模板的「公示期限」「监督举报」、落款「采购人名称」：招标类文书的落款应为招标人（A 类）；「公示期限」→「公示期」。
- 中标通知书模板：「中标单位」「采购人」「评标」各 1 处 → 中标人、招标人（招标项目）/采购人、评标。
- 直接采购评审报告模板：「开标」2 处、评审组织的叫法、监督人员签字栏（「监督人员」是模板固定文本，代码按它替换，保留）。
- 代码侧文书文本：`apps/api/src/tender-write/tender-write.template.ts` 里生成文书的替换文本（公告标题与正文生成句、中标通知书正文、商谈报告）；`apps/api/src/bid/bid-sign-packet.service.ts` 与 `opening-sign.service.ts` 的 PDF 文本（《评标报告》十项法定内容的标题、评标专家声明、个人评分确认表、异议工单、澄清纪要、动议决议）；`apps/api/src/announcement` 里生成公告标题与正文的句子；`apps/api/src/ai-bid-analysis` 报告 DOCX 的固定标题。逐处核对与基线第 2、3 节是否一致；「动议」「决议」「异议裁决」在文书里的法定表述（基线第 4 节）列为 B 类。

- [ ] **Step 1: 两个子代理各出各的对照表**，文首写「读法」与统计（A、B、C 各多少行）。
- [ ] **Step 2: 主会话合并核对**：抽样回看原文，确认每行的原文片段确实在提取文本里（`grep -c` 一下）。

---

### Task 4: 用户确认闸

主会话把两份对照表交给用户：A 类整体确认（或指出要留的行），B 类逐条裁定，C 类说明两侧同步的做法。**用户确认之前不做 Task 5、Task 6。** 裁定结果记进 `docs/术语巡查台账-2026-12.md` 的待裁定清单。

---

### Task 5: 落地——docx 模板

**Files:**
- Modify: `apps/api/模板文件/*.docx`（获批的行）
- Modify: `apps/api/src/tender-write/tender-write.template.ts` 与相关服务里以原文定位的 `targetText`（C 类行）
- Test: Task 2 清单里的 spec

**Interfaces:**
- Consumes: Task 1 的两个脚本；Task 3 对照表里获批的行。
- Produces: 模板新文本；与之同步的 `targetText`。

- [ ] **Step 1: 生成替换表**

从对照表获批的行生成每份模板一个 `.tsv`（四列：部件名、段落号、旧串、新串）。同一行的新串里不能再含本表其他行的旧串，同一段落的多行互不重叠。

- [ ] **Step 2: 在副本上替换并核对**

```bash
for t in /tmp/term-sweep/tsv/*.tsv; do
  name=$(basename "$t" .tsv)
  python3 -I /tmp/term-sweep/docx_replace.py "/tmp/term-sweep/docx-work/$name.docx" "$t"
  unzip -t "/tmp/term-sweep/docx-work/$name.docx" | tail -1
  python3 -c "import docx; docx.Document('/tmp/term-sweep/docx-work/$name.docx')" && echo "$name 可打开"
  diff <(python3 -I /tmp/term-sweep/docx_extract.py "/tmp/term-sweep/docx-orig/$name.docx") \
       <(python3 -I /tmp/term-sweep/docx_extract.py "/tmp/term-sweep/docx-work/$name.docx")
done
```

预期：每份「已替换 N 处」的 N 与替换表行数一致；`unzip -t` 无错；都能打开；`diff` 的差异行与对照表逐条对应，没有计划外的差异。

- [ ] **Step 3: 同步代码里按原文定位的字符串**

对照表里标了 C 类的行，逐条改 `tender-write.template.ts` 等处的 `targetText`（以及清单里其他靠原文定位的地方）。

- [ ] **Step 4: 拷回并跑测试**

```bash
cp /tmp/term-sweep/docx-work/*.docx apps/api/模板文件/
pnpm --filter api exec jest src/tender-write src/project-management/project-management.service.spec.ts
```

钉了旧文本的 spec 同步改。预期：全部通过，或失败数不超过改动前的基线。

- [ ] **Step 5: 留下给人核对的差异文件**

```bash
mkdir -p /tmp/term-sweep/diff
for f in /tmp/term-sweep/docx-orig/*.docx; do
  name=$(basename "$f" .docx)
  diff <(python3 -I /tmp/term-sweep/docx_extract.py "$f") \
       <(python3 -I /tmp/term-sweep/docx_extract.py "/tmp/term-sweep/docx-work/$name.docx") \
       > "/tmp/term-sweep/diff/$name.diff"
done
```

`tender-write` 的 spec 本身就读真实模板做渲染（评分标准注入、综合评分表删留等用例），Step 4 跑过即覆盖了「模板与代码仍对得上」。生成件的肉眼核对放到验收：用户在采购文件编写页导出一份、在开标确认面板出一份中标通知书，对照 `/tmp/term-sweep/diff/` 里的差异看。

- [ ] **Step 6: 交回主会话提交**

```bash
git add apps/api/模板文件/*.docx apps/api/src/tender-write/tender-write.template.ts <同步过的 spec>
git commit -m "fix(copy): 法定文书模板术语按对照表落地（2026-12-11 用户裁定）"
```

---

### Task 6: 落地——代码侧文书文本与公告列举句

**Files:**
- Modify: `apps/api/src/tender-write/tender-write.template.ts`（公告列举句与获批的生成文本）
- Modify: `apps/web/src/components/tender-write/announcement-preview-document.tsx`（列举句两处）、`tender-preview-document.tsx`
- Modify: `apps/api/src/bid/bid-sign-packet.service.ts`、`opening-sign.service.ts`、`apps/api/src/announcement/` 的生成句、`apps/api/src/ai-bid-analysis/` 报告固定标题
- Modify: `apps/supplier-portal-next/src/constants/agreement.ts`
- Test: `apps/api/src/tender-write/announcement-amount-text.spec.ts`、`apps/web/src/lib/multi-winner-letters.test.ts`、`apps/api/src/ai-bid-analysis/utils/report-copy.spec.ts`、签字包相关 spec

- [ ] **Step 1: 公告列举句（已裁定，不需要再确认）**

`tender-write.template.ts` 里六处模板串与两处注释、`announcement-preview-document.tsx` 的两处：「的中标单位为」→「的中标人为」。`announcement-amount-text.spec.ts` 里所有「中标单位为」同步成「中标人为」，用例标题里的引文也改。跑：

```bash
pnpm --filter api exec jest src/tender-write/announcement-amount-text.spec.ts
pnpm --filter web test 2>&1 | tail -30
```

- [ ] **Step 2: 其余获批的文书文本逐条落地**，钉住的 spec 同步。

- [ ] **Step 3: 验证**

```bash
pnpm --filter api exec tsc --noEmit && pnpm --filter web exec tsc --noEmit
pnpm --filter api exec jest src/tender-write src/bid src/announcement src/ai-bid-analysis/utils/report-copy.spec.ts
pnpm --filter supplier-portal-next test 2>&1 | tail -20
```

- [ ] **Step 4: 台账与提交**

台账「批次 2」一节填上对照表的落地情况；提交信息 `fix(copy): 文书生成文本术语落地（2026-12-11 用户裁定）`，只 add 改过的文件。
