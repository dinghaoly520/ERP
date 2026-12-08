#!/usr/bin/env python3
"""第五批再补几个（对着 f2e53d6a175aa764）：按前两批的结果往下问的——
定义的里面（不在花括号里的位置）引用放着元素的常量、map 列表、属性里的文字函数、类名经工具函数拼。"""
from m_page import SUBMIT, H_SPAN, HINT_TEXT
from m_r1 import top, GRAY_SPAN

MUTANTS = [
    ('Q93', '误报候选：提示条里列一组说明——{notes.map((n) => <span key={n} className="text-xs">{n}</span>)}（都不带颜色）', 'EQ',
     [top('const NOTES = ["草稿仅含报价等文字信息", "标书文件需重新选择"];'),
      (SUBMIT, H_SPAN, '{NOTES.map((n) => <span key={n} className="text-xs">{n}</span>)}')]),
    ('Q94', '对照：短标题调一个返回文字的函数——title={t("draft.recoverTitle")}（属性里「其余的不管」，应当不报）', 'EQ',
     [top('function t(key: string): string {\n  return key;\n}'),
      ('src/app/(main)/bids/[id]/submit/page.tsx', '                  title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}\n',
       '                  title={t("draft.recoverTitle")}\n')]),
    ('Q95', '口径对照：提示条的类名经工具函数拼——className={cn("mb-5")}（类名认不出，按设计要报）', 'KILL',
     [(SUBMIT, '                  className="mb-5"\n                  title={`检测到本地草稿', '                  className={cn("mb-5")}\n                  title={`检测到本地草稿')]),
    ('Q96', '本文件组件的 return 里放着元素的常量——const RECOVERY_HINT = <…带色…/>; function DraftHint() { return RECOVERY_HINT; }，提示条里写 <DraftHint />', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';\nfunction DraftHint() {\n  return RECOVERY_HINT;\n}'),
      (SUBMIT, H_SPAN, '<DraftHint />')]),
    ('Q96b', 'render 属性里是箭头函数、它返回放着元素的常量——<HintSlot render={() => GRAY_NOTE} />', 'KILL',
     [top('function HintSlot({ render }: { render: () => React.ReactNode }) {\n  return <div className="text-xs">{render()}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + HINT_TEXT + '</span>;'),
      (SUBMIT, H_SPAN, '<HintSlot render={() => GRAY_NOTE} />')]),
    ('Q96c', '本文件组件里用 map 从带色的常量生成一组小字——const NOTE = <…带色…/>; function DraftHint() { return [1].map(() => NOTE); }', 'KILL',
     [top('const NOTE = ' + GRAY_SPAN.replace('<span ', '<span key="note" ') + ';\nfunction DraftHint() {\n  return [1].map(() => NOTE);\n}'),
      (SUBMIT, H_SPAN, '<DraftHint />')]),
]

MUTANTS += [
    ('Q97', '花括号里是数组、里面放着带色的元素常量——{[RECOVERY_HINT]}', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{[RECOVERY_HINT]}')]),
    ('Q98', '花括号里是对象字面量取属性、属性值是带色的元素常量——{({ node: RECOVERY_HINT }).node}', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{({ node: RECOVERY_HINT }).node}')]),
    ('Q99', '花括号里隔着 &&、两边是带色的元素常量——{recoveryTs !== null && RECOVERY_HINT}（应当挂）', 'KILL',
     [top('const RECOVERY_HINT = ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{recoveryTs !== null && RECOVERY_HINT}')]),
]

MUTANTS += [
    ('Q100', '对照：提示条的类名改成三元——className={showRecovery ? "mb-5" : ""}（认得出来，应当不报）', 'EQ',
     [(SUBMIT, '                  className="mb-5"\n                  title={`检测到本地草稿', '                  className={showRecovery ? "mb-5" : ""}\n                  title={`检测到本地草稿')]),
    ('Q101', '对照：小字挪进本文件的组件，组件里不带颜色——function DraftHint() { return <span className="text-xs">…</span>; }（应当不报）', 'EQ',
     [(SUBMIT, H_SPAN, '<DraftHint />'),
      top('function DraftHint() {\n  return <span className="text-xs">' + HINT_TEXT + '</span>;\n}')]),
]
