#!/usr/bin/env python3
"""第五批（对着 f2e53d6a175aa764）：别的把小字变淡的路子（透明度、旧标签）、哪几个属性里写到标签算数（第 4、5 条）、
切块那一段对字符串外的反斜杠；外加你补的三个样本（N02h、N02i、M01b）在我这边复跑。"""
from m_css import BIDS, C_DANGER
from m_page import SUBMIT, DETAIL, P_DANGER, H_SPAN, HINT_TEXT, READABLE_TAIL
from m_r1 import new_file, GRAY_SPAN

BS = chr(92)  # 反斜杠

MUTANTS = [
    # ── 别的把小字变淡的路子 ──
    ('Q51', '小字加透明度——<span className="text-xs opacity-60">（绿底上更淡；没动颜色）', 'KILL',
     [(SUBMIT, H_SPAN, '<span className="text-xs opacity-60">' + HINT_TEXT + '</span>')]),
    ('Q52', '口径：小字前面放一个带色调色的图标——<CircleCheck className="mr-1 inline h-3.5 w-3.5 text-[var(--success)]" />（图标不是文字）', 'EQ',
     [(SUBMIT, H_SPAN, '<CircleCheck className="mr-1 inline h-3.5 w-3.5 text-[var(--success)]" />\n                    ' + GRAY_SPAN.replace(' text-[var(--fg-3)]', ''))]),
    ('Q53', '旧写法：小字外面套 <font color="var(--fg-3)">（标签的属性上写颜色）', 'KILL',
     [(SUBMIT, H_SPAN, '<span className="text-xs"><font color="var(--fg-3)">' + HINT_TEXT + '</font></span>')]),
    ('Q54', '对照：方括号任意属性写描边色——[-webkit-text-fill-color:var(--fg-3)]（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '<span className="text-xs [-webkit-text-fill-color:var(--fg-3)]">' + HINT_TEXT + '</span>')]),
    ('Q55', '对照：工具类的新写法——text-(--fg-3)（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '<span className="text-xs text-(--fg-3)">' + HINT_TEXT + '</span>')]),
    ('Q58', '对照：小字带一个自带颜色的手写类——<span className="text-xs muted-note">，样式表里 .muted-note { color: var(--fg-3) }（应当挂）', 'KILL',
     [(BIDS, READABLE_TAIL, READABLE_TAIL + '.muted-note { color: var(--fg-3); }\n'),
      (SUBMIT, H_SPAN, '<span className="text-xs muted-note">' + HINT_TEXT + '</span>')]),
    ('Q59', '对照：小字只多一个不改颜色的类——tabular-nums（应当不报）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs tabular-nums">' + HINT_TEXT + '</span>')]),

    # ── 哪几个属性里写到标签算数（第 4、5 条）──
    ('Q60', '误报候选：没用到标签的文件里有一个链接，地址里有 b-tag——<a href="/help/b-tag.html">（不是类名、不是样式）', 'EQ',
     [new_file('src/components/help-link.tsx', 'export function HelpLink() {\n  return <a href="/help/b-tag.html">标签用法帮助</a>;\n}\n')]),
    ('Q61', '误报候选：没用到标签的文件里有一张图，文件名里有 b-tag——<img src="/img/b-tag.png" />', 'EQ',
     [new_file('src/components/tag-icon.tsx', 'export function TagIcon() {\n  return <img src="/img/b-tag.png" alt="" />;\n}\n')]),
    ('Q62', '不算数（只留个记录，真实页面上不会变）：<object data="data:text/css,.b-tag{color:#909399}">——object 里的样式表不作用到页面上', 'EQ',
     [(DETAIL, P_DANGER, '<object data="data:text/css,.b-tag{color:#909399}" />' + P_DANGER)]),
    ('Q63', '对照：详情页里 <a href="data:text/css,.b-tag{color:#909399}">（地址写在 href 里；应当挂）', 'KILL',
     [(DETAIL, P_DANGER, '<a href="data:text/css,.b-tag{color:#909399}">样式</a>' + P_DANGER)]),
    ('Q64', '对照：没用到标签的文件里，title 属性写着 b-tag——<span title="b-tag 用法说明">（应当不报）', 'EQ',
     [new_file('src/components/tag-help.tsx', 'export function TagHelp() {\n  return <span title="b-tag 用法说明">帮助</span>;\n}\n')]),

    # ── 切块那一段：字符串外的反斜杠 ──
    ('N02h', '你的样本（复跑）：.x-dummy { content: \\" } 换行 .b-tag { color: #909399 } 换行 .x-dummy2 { content: "a" "b"; }（真实 CSS 里 .b-tag 那条是顶层规则）', 'KILL',
     [(BIDS, C_DANGER, C_DANGER + '.x-dummy { content: ' + BS + '" }\n.b-tag { color: #909399 }\n.x-dummy2 { content: "a" "b"; }\n')]),
    ('N02i', '你的样本（复跑）：同上，中间那条换成 .b-tag { padding: 0 }（与颜色无关，应当不报）', 'EQ',
     [(BIDS, C_DANGER, C_DANGER + '.x-dummy { content: ' + BS + '" }\n.b-tag { padding: 0 }\n.x-dummy2 { content: "a" "b"; }\n')]),
    ('M01b', '你的样本（复跑）：转义引号后面留着注释记号——.y { padding: 0/*说明*/; }（应当报读不了）', 'KILL',
     [(BIDS, C_DANGER, C_DANGER + '.x-dummy { content: ' + BS + '" }\n.y { padding: 0/*说明*/; }\n')]),
    ('Q70', '属性名里用转义——.b-tag { col' + BS + 'or: #909399; }（CSS 里等于 color）', 'KILL',
     [(BIDS, C_DANGER, C_DANGER + '.b-tag { col' + BS + 'or: #909399; }\n')]),
    ('Q71', '选择器里转义了一个花括号——.b-tag ' + BS + '{ color: #909399 }（整条都不是样式了）', 'KILL',
     [(BIDS, C_DANGER, C_DANGER + '.b-tag ' + BS + '{ color: #909399 }\n')]),
    ('Q72', '对照：文件末尾一个孤零零的反斜杠（不算什么，也不该崩）', 'EQ',
     [(BIDS, C_DANGER, C_DANGER + '.x-dummy { padding: 0 } ' + BS + '\n')]),
    ('Q73', '对照：值里用反斜杠接行——font-family: Foo' + BS + '（换行）  Bar;', 'EQ',
     [(BIDS, C_DANGER, C_DANGER + '.x-dummy { font-family: Foo' + BS + '\n  Bar; }\n')]),
]
