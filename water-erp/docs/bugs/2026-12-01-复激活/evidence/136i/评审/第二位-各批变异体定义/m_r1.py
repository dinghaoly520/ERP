#!/usr/bin/env python3
"""第五批（对着 f2e53d6a175aa764）：新逻辑里的「放在什么位置上」——花括号里、属性里，哪些该跟、哪些不该报。
每个样本都对着真实的提交页改：改完以后页面上确实多出一行浅色小字（或者不多出，写明是对照）。"""
from m_page import SUBMIT, H_SPAN, H_ALERT_DOC, REACT_IMPORT, HINT_TEXT

HERO = 'import { SpPageHero } from "@/components/sp-page-hero";'
ACCEPT = '  function acceptRecovery() {'
TITLE = '''                  title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}
'''
ROW = '''                  <div className="flex flex-wrap items-center gap-3">
                    <SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>'''
GRAY_SPAN = '<span className="text-xs text-[var(--fg-3)]">' + HINT_TEXT + '</span>'
PLAIN_SPAN = '<span className="text-xs">' + HINT_TEXT + '</span>'
TITLE_GRAY = '<span className="text-[var(--fg-3)]">检测到本地草稿，是否恢复？</span>'


def top(code):
    """模块级、放在 BAlert 前面"""
    return (SUBMIT, H_ALERT_DOC, code + '\n\n' + H_ALERT_DOC)


def inner(code):
    """组件里面、放在 acceptRecovery 前面（缩进两格）"""
    return (SUBMIT, ACCEPT, code + '\n' + ACCEPT)


def react(*names):
    return (SUBMIT, REACT_IMPORT, 'import { ' + ', '.join(names) + ', Suspense, useEffect, useRef, useState } from "react";')


def new_file(path, body):
    return (path, None, body)


MUTANTS = [
    # ── 花括号里直接调一个返回文字的函数（真实改动：给小字加一个保存时间）──
    ('Q01', '误报候选：小字里加保存时间——{recoveryTs ? dayjs(recoveryTs).format("HH:mm") : "--"}（方法调用，返回文字；颜色没动）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {recoveryTs ? dayjs(recoveryTs).format("HH:mm") : "--"}，仅含报价等文字信息</span>')]),
    ('Q02', '误报候选：小字里调别处导入的格式化函数——{formatBidPrice(123456)}（返回文字）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs">草稿里的报价 {formatBidPrice(123456)}，仅含报价等文字信息</span>')]),
    ('Q03', '误报候选：小字里调值上的方法——{new Date(recoveryTs ?? 0).toLocaleTimeString("zh-CN")}（返回文字）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {new Date(recoveryTs ?? 0).toLocaleTimeString("zh-CN")}，仅含报价等文字信息</span>')]),
    ('Q04', '对照：同一个位置调内置函数——{String(recoveryTs)}（在你列的例外里，应当不报）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {String(recoveryTs)}，仅含报价等文字信息</span>')]),
    ('Q05', '对照：同一个调用放进模板串——{`草稿保存于 ${dayjs(recoveryTs).format("HH:mm")}…`}（不直接在花括号里，应当不报）', 'EQ',
     [(SUBMIT, H_SPAN, '<span className="text-xs">{`草稿保存于 ${recoveryTs ? dayjs(recoveryTs).format("HH:mm") : "--"}，仅含报价等文字信息`}</span>')]),
    ('Q06', '误报候选：调本文件的函数、它返回一段不带颜色的小字，里面有一处方法调用（应当不报）', 'EQ',
     [top('function savedAtNode(ts: number | null) {\n  return <span className="tabular-nums">{ts ? dayjs(ts).format("HH:mm") : "--"}</span>;\n}'),
      (SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {savedAtNode(recoveryTs)}，仅含报价等文字信息</span>')]),
    ('Q07', '对照：小字放进 useMemo 的常量，提示条里写 {recoveryHint}（里面带 text-[var(--fg-3)]，应当挂）', 'KILL',
     [react('useMemo'),
      inner('  const recoveryHint = useMemo(() => ' + GRAY_SPAN + ', []);'),
      (SUBMIT, H_SPAN, '{recoveryHint}')]),
    ('Q08', '对照：调本文件里一个返回文字的箭头函数（登记成了「组件」，进去查不到元素，应当不报）', 'EQ',
     [inner('  const savedAtText = (ts: number | null) => dayjs(ts).format("HH:mm");'),
      (SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {savedAtText(recoveryTs)}，仅含报价等文字信息</span>')]),

    # ── 引用的东西没跟过去 ──
    ('Q10', '小字放在查表对象的一个属性上——{RECOVERY_NOTES.short}（对象字面量里放着带色的元素）', 'KILL',
     [top('const RECOVERY_NOTES = {\n  short: ' + GRAY_SPAN + ',\n};'),
      (SUBMIT, H_SPAN, '{RECOVERY_NOTES.short}')]),
    ('Q11', '同上，下标写法——{RECOVERY_NOTES["short"]}', 'KILL',
     [top('const RECOVERY_NOTES = {\n  short: ' + GRAY_SPAN + ',\n};'),
      (SUBMIT, H_SPAN, '{RECOVERY_NOTES["short"]}')]),
    ('Q12', '小字先放进 let、在 if 的两支里各赋一次（一支带色），提示条里写 {recoveryHint}', 'KILL',
     [(SUBMIT, H_SPAN, '{recoveryHint}'),
      inner('  let recoveryHint: React.ReactNode;\n  if (recoveryTs) recoveryHint = ' + GRAY_SPAN + ';\n  else recoveryHint = ' + PLAIN_SPAN + ';')]),
    ('Q13', '放着元素的常量后面带 as const——const RECOVERY_HINT = <…带色…/> as const，提示条里写 {RECOVERY_HINT}', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ' as const;'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q14', '三元里选一个、外面套 as React.ReactNode——const RECOVERY_HINT = (cond ? <…带色…/> : null) as React.ReactNode', 'KILL',
     [top('const RECOVERY_HINT = (typeof window === "undefined" ? ' + GRAY_SPAN + ' : null) as React.ReactNode;'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q15', '小字挪进另一个文件里的组件——import { DraftRecoveryHint }，提示条里写 <DraftRecoveryHint />（那个组件里带色）', 'KILL',
     [new_file('src/components/draft-recovery-hint.tsx',
               '/** 草稿恢复提示条里的小字 */\nexport function DraftRecoveryHint() {\n  return ' + GRAY_SPAN + ';\n}\n'),
      (SUBMIT, HERO, HERO + '\nimport { DraftRecoveryHint } from "@/components/draft-recovery-hint";'),
      (SUBMIT, H_SPAN, '<DraftRecoveryHint />')]),
    ('Q16', '小字挪进另一个文件里的常量——import { RECOVERY_HINT }，提示条里写 {RECOVERY_HINT}（那个常量带色）', 'KILL',
     [new_file('src/components/draft-recovery-note.tsx', 'export const RECOVERY_HINT = ' + GRAY_SPAN + ';\n'),
      (SUBMIT, HERO, HERO + '\nimport { RECOVERY_HINT } from "@/components/draft-recovery-note";'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q17', '小字经属性展开塞进去——小字的位置写一个 <div {...hintProps} />，对象里是 children: <…带色…/>（12-07 改过：原来写在带子元素的 div 上，渲染出来子元素压过展开里的 children，小字根本不出来，不算）', 'KILL',
     [top('const hintProps = { children: ' + GRAY_SPAN + ' };'),
      (SUBMIT, H_SPAN, '<div {...hintProps} />')]),
    ('Q18', '引用的后面带 satisfies——{RECOVERY_HINT satisfies React.ReactNode}（常量带色）', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT satisfies React.ReactNode}')]),
    ('Q19', '调本文件的函数、带可选链——{renderHint?.()}（函数返回带色的小字）', 'KILL',
     [top('const renderHint = () => ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{renderHint?.()}')]),

    # ── 别的属性里 ──
    ('Q20', '对照：短标题调本文件的函数——title={recoveryTitle()}（函数返回带色的元素，应当挂）', 'KILL',
     [top('function recoveryTitle() {\n  return ' + TITLE_GRAY + ';\n}'),
      (SUBMIT, TITLE, '                  title={recoveryTitle()}\n')]),
    ('Q21', '短标题调本文件对象上的方法——title={hintFactory.make()}（返回带色的元素；花括号里这么写会报认不出，属性里呢）', 'KILL',
     [top('const hintFactory = {\n  make: () => ' + TITLE_GRAY + ',\n};'),
      (SUBMIT, TITLE, '                  title={hintFactory.make()}\n')]),
    ('Q22', '短标题调另一个文件里的函数——title={draftRecoveryTitle()}（那个函数返回带色的元素）', 'KILL',
     [new_file('src/components/draft-recovery-title.tsx', 'export function draftRecoveryTitle() {\n  return ' + TITLE_GRAY + ';\n}\n'),
      (SUBMIT, HERO, HERO + '\nimport { draftRecoveryTitle } from "@/components/draft-recovery-title";'),
      (SUBMIT, TITLE, '                  title={draftRecoveryTitle()}\n')]),
    ('Q23', '对照：短标题写成一个函数的名字——title={TitleNode}（函数不会被渲染成元素，按设计不进；应当不报）', 'EQ',
     [top('function TitleNode() {\n  return ' + TITLE_GRAY + ';\n}'),
      (SUBMIT, TITLE, '                  title={TitleNode}\n')]),
    ('Q24', '对照：本文件组件的 render 属性里放着带色的元素常量——<HintSlot render={GRAY_NOTE} />（应当挂）', 'KILL',
     [top('function HintSlot({ render }: { render: React.ReactNode }) {\n  return <div className="text-xs">{render}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + HINT_TEXT + '</span>;'),
      (SUBMIT, H_SPAN, '<HintSlot render={GRAY_NOTE} />')]),
    ('Q25', '对照：属性名不是 children、render——<HintSlot note={GRAY_NOTE} />（属性里认放着元素的常量，应当挂）', 'KILL',
     [top('function HintSlot({ note }: { note: React.ReactNode }) {\n  return <div className="text-xs">{note}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + HINT_TEXT + '</span>;'),
      (SUBMIT, H_SPAN, '<HintSlot note={GRAY_NOTE} />')]),

    # ── 隔着一层的写法（对照）──
    ('Q26', '对照：引用的后面带 as——{RECOVERY_HINT as React.ReactNode}（常量带色，应当挂）', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT as React.ReactNode}')]),
    ('Q27', '对照：花括号里隔着 &&——{recoveryTs !== null && <…带色…/>}（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '{recoveryTs !== null && ' + GRAY_SPAN + '}')]),
    ('Q28', '对照：包在空片里——<><…带色…/></>（应当挂）', 'KILL',
     [(SUBMIT, H_SPAN, '<>' + GRAY_SPAN + '</>')]),
    ('Q29', '对照：花括号里是立刻执行的箭头函数——{(() => <…带色…/>)()}（报认不出）', 'KILL',
     [(SUBMIT, H_SPAN, '{(() => ' + GRAY_SPAN + ')()}')]),
]
