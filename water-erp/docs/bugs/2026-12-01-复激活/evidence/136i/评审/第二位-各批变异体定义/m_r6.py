#!/usr/bin/env python3
"""第五批再补（对着 f2e53d6a175aa764）：按读代码时想到的四个口子补的样本——
提示条整个挪进本文件组件、小字经属性传进去；外面那层的类名经属性展开；小字类名后面的展开对象（Q91 的能跑的写法）；组件按属性带色（口径）。"""
import pathlib
from m_page import SUBMIT, H_SPAN, HINT_TEXT, H_SHOW, H_END
from m_r1 import top, GRAY_SPAN, PLAIN_SPAN

_page = pathlib.Path('/tmp/136i-review-b2/app-v11/src/app/(main)/bids/[id]/submit/page.tsx').read_text(encoding='utf-8')
_i = _page.index(H_SHOW)
_j = _page.index(H_END) + len('                </BAlert>\n')
BLOCK = _page[_i:_j]            # {showRecovery && ( <BAlert …>…</BAlert )}
assert BLOCK.startswith(H_SHOW) and BLOCK.endswith('                </BAlert>\n') and _page.count(BLOCK) == 1

MUTANTS = [
    ('Q91b', '小字的类名后面另展开一个本文件的对象——<span className="text-xs" {...rest}>，rest = { className: "text-[var(--fg-3)]" }（合起来就是带色的小字）', 'KILL',
     [top('const rest = { className: "text-[var(--fg-3)]" };'),
      (SUBMIT, H_SPAN, '<span className="text-xs" {...rest}>' + HINT_TEXT + '</span>')]),
    ('Q102', '口径对照：本文件的组件按属性决定带不带色——function DraftHint({ dim }) { return dim ? <…带色…/> : <不带色…/>; }，提示条里写 <DraftHint />（这里不带 dim；两支都查，按设计要挂）', 'KILL',
     [(SUBMIT, H_SPAN, '<DraftHint />'),
      top('function DraftHint({ dim }: { dim?: boolean }) {\n  return dim ? ' + GRAY_SPAN + ' : ' + PLAIN_SPAN + ';\n}')]),
    ('Q103b', '同上，按钮那一行也留在组件里、只把小字经属性传进去——function RecoveryAlert({ hint, onAccept, onDiscard }) { return <BAlert …><div className="flex …">两个按钮{hint}</div></BAlert>; }，调用处 <RecoveryAlert hint={<…带色…/>} onAccept={acceptRecovery} onDiscard={discardRecovery} />', 'KILL',
     [top('function RecoveryAlert({ hint, onAccept, onDiscard }: { hint: React.ReactNode; onAccept: () => void; onDiscard: () => void }) {\n'
          '  return (\n'
          '    <BAlert type="success" className="mb-5" title="检测到本地草稿，是否恢复？">\n'
          '      <div className="flex flex-wrap items-center gap-3">\n'
          '        <SpButton variant="xs" onClick={onAccept}>恢复草稿</SpButton>\n'
          '        <SpButton variant="xs" onClick={onDiscard}>丢弃</SpButton>\n'
          '        {hint}\n'
          '      </div>\n'
          '    </BAlert>\n'
          '  );\n'
          '}'),
      (SUBMIT, BLOCK, '              {showRecovery && (\n                <RecoveryAlert hint={' + GRAY_SPAN + '} onAccept={acceptRecovery} onDiscard={discardRecovery} />\n              )}\n')]),
    ('Q103', '提示条整个挪进本文件的组件，小字经属性传进去——{showRecovery && <RecoveryAlert hint={<…带色…/>} />}；function RecoveryAlert({ hint }) { return <BAlert …>{hint}</BAlert>; }', 'KILL',
     [top('function RecoveryAlert({ hint }: { hint: React.ReactNode }) {\n  return (\n    <BAlert type="success" className="mb-5" title="检测到本地草稿，是否恢复？">\n      {hint}\n    </BAlert>\n  );\n}'),
      (SUBMIT, BLOCK, '              {showRecovery && (\n                <RecoveryAlert hint={' + GRAY_SPAN + '} />\n              )}\n')]),
    ('Q104', '外面直接包一层 div，类名经属性展开、对象是本文件的常量——<div {...wrapProps}>，wrapProps = { className: "**:text-[var(--fg-3)]" }', 'KILL',
     [top('const wrapProps = { className: "**:text-[var(--fg-3)]" };'),
      (SUBMIT, BLOCK, BLOCK.replace('                <BAlert\n', '                <div {...wrapProps}>\n                <BAlert\n')
                             .replace('                </BAlert>\n', '                </BAlert>\n                </div>\n'))]),
]
