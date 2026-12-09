#!/usr/bin/env python3
"""第五批（对着 f2e53d6a175aa764）：本文件组件、跟着查的那一段（登记范围、递归、去重），外面那几层（checkOuterTree）。"""
from m_page import SUBMIT, BIDS, H_SPAN, H_ALERT_DOC, REACT_IMPORT, HINT_TEXT, READABLE_TAIL, wrap
from m_r1 import top, inner, react, new_file, GRAY_SPAN, HERO

MUTANTS = [
    # ── localComponents 的登记范围、follow 的递归 ──
    ('Q30', '对照：组件名转了三道——const HintA = HintB; const HintB = HintC; function HintC() {…带色…}，提示条里写 <HintA />', 'KILL',
     [top('const HintA = HintB;\nconst HintB = HintC;\nfunction HintC() {\n  return ' + GRAY_SPAN + ';\n}'),
      (SUBMIT, H_SPAN, '<HintA />')]),
    ('Q31', '对照：React.memo(React.forwardRef(…))，带 React. 前缀，提示条里写 <DraftHint />', 'KILL',
     [top('const DraftHint = React.memo(React.forwardRef<HTMLSpanElement>((_props, ref) => <span ref={ref} className="text-xs text-[var(--fg-3)]">' + HINT_TEXT + '</span>));'),
      (SUBMIT, H_SPAN, '<DraftHint />')]),
    ('Q32', '两个组件互相引用成环（HintRow → HintLeaf → HintRow），带色的小字在其中一支里：要查出它、也不能转不出来', 'KILL',
     [top('const HintRow = () => <HintLeaf />;\nfunction HintLeaf() {\n  return typeof window === "undefined" ? <HintRow /> : ' + GRAY_SPAN + ';\n}'),
      (SUBMIT, H_SPAN, '<HintRow />')]),
    ('Q33', '对照：名字转了一道、成环（const CycleA = CycleB; const CycleB = CycleA; const SelfCycle = SelfCycle;），都没用到——不该转不出来，也不该误报', 'EQ',
     [top('const CycleA = CycleB;\nconst CycleB = CycleA;\nconst SelfCycle = SelfCycle;')]),
    ('Q34', '对照：放着元素的常量互相引用成环、都不到带色的东西，也都没用到', 'EQ',
     [top('const NodeA = typeof window === "undefined" ? NodeB : null;\nconst NodeB = typeof window === "undefined" ? <NodeC /> : null;\nfunction NodeC() {\n  return <NodeA />;\n}')]),
    ('Q35', '对照：useCallback 包着的函数，提示条里写 {renderHint()}（返回带色的小字，应当挂）', 'KILL',
     [react('useCallback'),
      inner('  const renderHint = useCallback(() => ' + GRAY_SPAN + ', []);'),
      (SUBMIT, H_SPAN, '{renderHint()}')]),
    ('Q36', '对照：?? 里选一个的常量——const RECOVERY_HINT = undefined ?? <…带色…/>，提示条里写 {RECOVERY_HINT}', 'KILL',
     [top('const RECOVERY_HINT = undefined ?? ' + GRAY_SPAN + ';'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q37', '对照：按钮的 onClick 换成箭头函数包一层——onClick={() => discardRecovery()}（应当不报）', 'EQ',
     [(SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={() => discardRecovery()}>丢弃</SpButton>')]),
    ('Q38', '对照：花括号里调本文件对象上的方法——{hintFactory.make()}（返回带色的小字；报认不出）', 'KILL',
     [top('const hintFactory = {\n  make: () => ' + GRAY_SPAN + ',\n};'),
      (SUBMIT, H_SPAN, '{hintFactory.make()}')]),
    ('Q39', '常量是调函数得来的——const RECOVERY_HINT = cond ? makeHint() : null;（makeHint 返回带色的小字），提示条里写 {RECOVERY_HINT}', 'KILL',
     [top('function makeHint() {\n  return ' + GRAY_SPAN + ';\n}\nconst RECOVERY_HINT = typeof window === "undefined" ? makeHint() : null;'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q39b', '同上，不带条件——const RECOVERY_HINT = makeHint();', 'KILL',
     [top('function makeHint() {\n  return ' + GRAY_SPAN + ';\n}\nconst RECOVERY_HINT = makeHint();'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q39c', '常量是 jsx() 造出来的——const RECOVERY_HINT = jsx("span", {…带色…})，提示条里写 {RECOVERY_HINT}', 'KILL',
     [(SUBMIT, REACT_IMPORT, REACT_IMPORT + '\nimport { jsx } from "react/jsx-runtime";'),
      top('const RECOVERY_HINT = jsx("span", { className: "text-xs text-[var(--fg-3)]", children: "' + HINT_TEXT + '" });'),
      (SUBMIT, H_SPAN, '{RECOVERY_HINT}')]),
    ('Q39d', '小字放在 state 里——const [hintNode] = useState<React.ReactNode>(<…带色…/>)，提示条里写 {hintNode}', 'KILL',
     [inner('  const [hintNode] = useState<React.ReactNode>(' + GRAY_SPAN + ');'),
      (SUBMIT, H_SPAN, '{hintNode}')]),

    # ── 外面那几层 ──
    ('Q40', '外面那层是本文件组件，它不给自己的元素写类名，用 cloneElement 把 **:text-[var(--fg-3)] 加到提示条上', 'KILL',
     wrap('<DimWrap>', '</DimWrap>') +
     [react('cloneElement'),
      top('function DimWrap({ children }: { children: React.ReactElement }) {\n  return cloneElement(children, { className: "**:text-[var(--fg-3)]" });\n}')]),
    ('Q41', '对照：外面那层是本文件的类组件，根节点带 **:text-[var(--fg-3)]（应当挂）', 'KILL',
     wrap('<DimWrap>', '</DimWrap>') +
     [react('Component'),
      top('class DimWrap extends Component<{ children: React.ReactNode }> {\n  render() {\n    return <div className="**:text-[var(--fg-3)]">{this.props.children}</div>;\n  }\n}')]),
    ('Q42', '对照：外面那层组件把属性里的类名写到里层元素上——<DimWrap boxClassName="[&_span]:text-[var(--fg-3)]">（应当挂）', 'KILL',
     wrap('<DimWrap boxClassName="[&_span]:text-[var(--fg-3)]">', '</DimWrap>') +
     [top('function DimWrap({ boxClassName, children }: { boxClassName?: string; children: React.ReactNode }) {\n  return <div className={boxClassName}>{children}</div>;\n}')]),
    ('Q43', '对照：外面那层 div 写了内联的文字颜色 style={{ color: "var(--fg-3)" }}（提示条根节点自己有颜色，压不进去；应当不报）', 'EQ',
     wrap('<div style={{ color: "var(--fg-3)" }}>', '</div>')),
    ('Q44', '外面那层 div 用内联样式重新定义 --foreground——style={{ "--foreground": "var(--fg-3)" }}（提示条根节点的颜色取的就是它）', 'KILL',
     wrap('<div style={{ "--foreground": "var(--fg-3)" } as React.CSSProperties}>', '</div>')),
    ('Q45', '外面那层 div 带一个手写类 recovery-dim，样式表里写 .recovery-dim * { color: var(--fg-3) }（子孙全变浅）', 'KILL',
     wrap('<div className="recovery-dim">', '</div>') +
     [(BIDS, READABLE_TAIL, READABLE_TAIL + '.recovery-dim * { color: var(--fg-3); }\n')]),
    ('Q46', '样式表里直接写 .b-alert--readable .text-xs { color: var(--fg-3) }（提示条里的小字全变浅；按「自带颜色的手写类」应当挂）', 'KILL',
     [(BIDS, READABLE_TAIL, READABLE_TAIL + '.b-alert--readable .text-xs { color: var(--fg-3); }\n')]),
    ('Q47', '样式表里写 .b-alert-body span:not(.b-alert-title) { color: var(--fg-3) }（正文里的小字变浅；选择器的最后一段里没有类名）', 'KILL',
     [(BIDS, READABLE_TAIL, READABLE_TAIL + '.b-alert-body span:not(.b-alert-title) { color: var(--fg-3); }\n')]),
    ('Q48', '对照：外面两层都是本文件组件，里层那个的根节点带 [&_.text-xs]:text-[var(--fg-3)]（应当挂）', 'KILL',
     wrap('<OuterBox><InnerBox>', '</InnerBox></OuterBox>') +
     [top('function OuterBox({ children }: { children: React.ReactNode }) {\n  return <section className="rounded-xl">{children}</section>;\n}\nfunction InnerBox({ children }: { children: React.ReactNode }) {\n  return <div className="[&_.text-xs]:text-[var(--fg-3)]">{children}</div>;\n}')]),
    ('Q49', '对照：外面那层组件按属性决定类名——className={dim ? "**:text-[var(--fg-3)]" : ""}，调用处写 <DimWrap dim>（应当挂）', 'KILL',
     wrap('<DimWrap dim>', '</DimWrap>') +
     [top('function DimWrap({ dim, children }: { dim?: boolean; children: React.ReactNode }) {\n  return <div className={dim ? "**:text-[var(--fg-3)]" : ""}>{children}</div>;\n}')]),
    ('Q50', '外面那层是另一个文件里的组件（根节点带 **:text-[var(--fg-3)]）——import { DimWrap } from "@/components/dim-wrap"', 'KILL',
     wrap('<DimWrap>', '</DimWrap>') +
     [new_file('src/components/dim-wrap.tsx', 'export function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="**:text-[var(--fg-3)]">{children}</div>;\n}\n'),
      (SUBMIT, HERO, HERO + '\nimport { DimWrap } from "@/components/dim-wrap";')]),
]
