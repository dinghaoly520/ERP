#!/usr/bin/env python3
"""第五批补样（对着 f2e53d6a175aa764）：按第一批的结果再往下问的几个——
属性里包在认不出的调用里面的现成元素、外面那层组件里和提示条并排的元素（够不够得着）、属性展开里现成的类名等。"""
from m_page import SUBMIT, BIDS, H_SPAN, H_ALERT_DOC, REACT_IMPORT, HINT_TEXT, READABLE_TAIL, wrap
from m_r1 import top, inner, react, new_file, GRAY_SPAN, HERO, TITLE, TITLE_GRAY, PLAIN_SPAN

JSX_IMPORT = (SUBMIT, REACT_IMPORT, REACT_IMPORT + '\nimport { jsx } from "react/jsx-runtime";')
WRAP_LIB = new_file('src/lib/draft-title.ts', 'import type { ReactNode } from "react";\n\n/** 短标题外面再包一层（示例） */\nexport function wrapTitle(node: ReactNode): ReactNode {\n  return node;\n}\n')
WRAP_IMPORT = (SUBMIT, HERO, HERO + '\nimport { wrapTitle } from "@/lib/draft-title";')

MUTANTS = [
    # ── 属性里：包在认不出的调用、下标里的现成元素 ──
    ('Q83', '短标题里有一段现成的带色元素，外面调了一个别处导入的函数——title={wrapTitle(<…带色…/>)}（元素就写在提示条这一段里）', 'KILL',
     [WRAP_LIB, WRAP_IMPORT,
      (SUBMIT, TITLE, '                  title={wrapTitle(' + TITLE_GRAY + ')}\n')]),
    ('Q88', '对照：同一个调用放在花括号里——{wrapTitle(<…带色…/>)}（报认不出）', 'KILL',
     [WRAP_LIB, WRAP_IMPORT,
      (SUBMIT, H_SPAN, '{wrapTitle(' + GRAY_SPAN + ')}')]),
    ('Q89', '短标题取查表对象的一个属性——title={TITLE_NODES.main}（对象里放着带色的元素）', 'KILL',
     [top('const TITLE_NODES = {\n  main: ' + TITLE_GRAY + ',\n};'),
      (SUBMIT, TITLE, '                  title={TITLE_NODES.main}\n')]),
    ('Q23b', '对照：短标题写成一个类的名字——title={TitleNode}（类不会被渲染成元素，按设计不进；应当不报）', 'EQ',
     [react('Component'),
      top('class TitleNode extends Component {\n  render() {\n    return ' + TITLE_GRAY + ';\n  }\n}'),
      (SUBMIT, TITLE, '                  title={TitleNode}\n')]),

    # ── 花括号里别的现成写法（对照）──
    ('Q80', '对照：map 的回调里现写的小字带色——{[1].map((n) => <span key={n} className="text-xs text-[var(--fg-3)]">…</span>)}（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '{[1].map((n) => <span key={n} className="text-xs text-[var(--fg-3)]">' + HINT_TEXT + '</span>)}')]),
    ('Q81', '对照：调本文件的函数、它返回一组小字——{hintLines()}（应当挂）', 'KILL',
     [top('function hintLines() {\n  return [' + GRAY_SPAN.replace('<span ', '<span key="hint" ') + '];\n}'),
      (SUBMIT, H_SPAN, '{hintLines()}')]),
    ('Q82', '对照：花括号里是对象字面量取属性、元素现写——{({ node: <…带色…/> }).node}（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '{({ node: ' + GRAY_SPAN + ' }).node}')]),
    ('Q90', '小字的类名经属性展开、对象现写——<span {...{ className: "text-xs text-[var(--fg-3)]" }}>…</span>', 'KILL',
     [(SUBMIT, H_SPAN, '<span {...{ className: "text-xs text-[var(--fg-3)]" }}>' + HINT_TEXT + '</span>')]),
    ('Q91', '对照：小字的类名本来就现写、后面另展开一个对象——<span className="text-xs" {...rest}>（应当报认不出）', 'KILL',
     [(SUBMIT, H_SPAN, '<span className="text-xs" {...rest}>' + HINT_TEXT + '</span>')]),

    # ── 外面那层组件里，和提示条并排的元素 ──
    ('Q86', '误报候选：外面那层组件里有一个和提示条并排的标签——<span className="!text-[var(--danger)]">本地草稿</span>{children}（并排的，够不着提示条里面）', 'EQ',
     wrap('<DimWrap>', '</DimWrap>') +
     [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="rounded-xl border p-4">\n      <span className="!text-[var(--danger)]">本地草稿</span>\n      {children}\n    </section>\n  );\n}')]),
    ('Q87', '误报候选：外面那层组件里有一张并排的说明列表——<ul className="**:text-[var(--fg-3)]">…</ul>{children}（并排的）', 'EQ',
     wrap('<DimWrap>', '</DimWrap>') +
     [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="rounded-xl border p-4">\n      <ul className="**:text-[var(--fg-3)]">\n        <li>恢复后文件要重新选择</li>\n      </ul>\n      {children}\n    </section>\n  );\n}')]),
    ('Q84', '外面那层组件里没有 JSX 写法的元素，用 jsx() 造——jsx("div", { className: "**:text-[var(--fg-3)]", children })', 'KILL',
     wrap('<DimWrap>', '</DimWrap>') +
     [JSX_IMPORT,
      top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return jsx("div", { className: "**:text-[var(--fg-3)]", children });\n}')]),
    ('Q85', '外面那层 div 带手写类 recovery-dim，样式表里它重新定义 --foreground——.recovery-dim { --foreground: var(--fg-3) }（没有直接写颜色）', 'KILL',
     wrap('<div className="recovery-dim">', '</div>') +
     [(BIDS, READABLE_TAIL, READABLE_TAIL + '.recovery-dim { --foreground: var(--fg-3); }\n')]),
    ('Q92', '对照：外面那层组件里带 ! 的标签包着 children——<span className="!text-[var(--danger)]">{children}</span>（真的够得着，应当挂）', 'KILL',
     wrap('<DimWrap>', '</DimWrap>') +
     [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return <span className="!text-[var(--danger)]">{children}</span>;\n}')]),
]
