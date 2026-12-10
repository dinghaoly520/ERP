# -*- coding: utf-8 -*-
"""136q 两份新用例的变异自查驱动（第六版：五轮评审以后补的规矩一并守；只在 /tmp 镜像里改，不碰仓库）。
每个变异体：从干净副本恢复 → 只改一处（断言确实改了）→ 跑两份用例 → 记哪条红、第一句报错原因 → 恢复。
期望红的必须至少红一条，且红的原因里出现预期的关键字；期望绿的必须全绿（对照：等价变异、写明的看不见的写法）。
一关没跑成（用例数对不上基线）不算过；改源码文件的变异体改完还要能解析，解析不了记「没做成」——
页面文件有语法错时用例照样全绿（它读的是文本），「用例数对不上基线」那一关不会触发（第五位评审者指出的）。"""
import json, os, re, shutil, subprocess, sys, time

BASE = open('/tmp/136q-work/mut-base.txt').read().strip()
PR, MI = f'{BASE}/pristine/src', f'{BASE}/mirror/src'
TESTS = {'A': 'src/components/__tests__/bid-tag-readability.test.tsx', 'B': 'src/lib/__tests__/weak-text-color.test.ts'}
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/136q-work/mutation-result.json'

HALL = 'app/(main)/my-bids/[projectId]/opening-hall/page.tsx'
ANN_D = 'app/(main)/announcements/[id]/page.tsx'
ANN_L = 'app/(main)/announcements/page.tsx'
DET = 'app/(main)/bids/[id]/page.tsx'
ACSS, OCSS, G = 'styles/pages/announcements.css', 'styles/pages/opening.css', 'app/globals.css'
TAGTEST, WEAK = 'components/__tests__/bid-tag-readability.test.tsx', 'lib/__tests__/weak-text-color.test.ts'
SELFTEST, UKEY, LOGIN, BIND = 'components/profile/ca-selftest-dialog.tsx', 'app/(main)/profile/ukey/page.tsx', 'components/ca-login-card.tsx', 'components/ca-binding-wizard.tsx'

HALL_SELF = '<span className="hall-tag hall-tag--sm hall-tag--info self-tag">本司</span>'
HALL_SIGN = 'hall-tag hall-tag--sm hall-tag--success gap-1'
HALL_SAME_ATTR = 'className="hall-tag hall-tag--sm hall-tag--success ml-1.5"'   # 「与投递一致」三处
HALL_OK = '.hall-tag--success { background: color-mix(in oklch, var(--success) 12%, transparent); border-color: color-mix(in oklch, var(--success) 30%, transparent); }'
HALL_STYLE = '                      <span className="hall-tag hall-tag--sm" style={{\n                        background: `color-mix(in oklch, ${decryptStatus === "SUCCESS"'
HALL_BASE = '.hall-tag { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border-radius: 4px; border: 1px solid; font-size: 12px; line-height: 1; white-space: nowrap; color: var(--foreground); }'
ANN_BASE = 'font-weight: 600; color: var(--foreground);\n  border: 1px solid; border-radius: 8px;'
PILL_2 = '                        color: "var(--foreground)",\n                        background: `color-mix(in oklch, ${OUTCOME_META[outcome.outcome]?.cls} 12%, transparent)`,'
PILL_1 = '                        color: "var(--foreground)",\n'
PILL_CLS = 'className="rounded-full px-2.5 py-1 text-xs font-semibold"'
WAIT = "<span className=\"text-xs text-[var(--fg-2)]\">待测</span>"
CANCEL = '<button onClick={cancel} className="mt-3 text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]">取消</button>'


def R(mid, file, old, new, expect, by, why):
    return {'id': mid, 'kind': 'replace', 'files': [file], 'old': old, 'new': new, 'expect': expect, 'by': by, 'why': why}


def C(mid, file, content, expect, by, why):
    return {'id': mid, 'kind': 'create', 'files': [file], 'content': content, 'expect': expect, 'by': by, 'why': why}


def J(mid, file, extra, expect, by, why):
    return {'id': mid, 'kind': 'append', 'files': [file], 'extra': extra, 'expect': expect, 'by': by, 'why': why}


M = [
    # ───── 样式表 ─────
    R('A01', ACSS, ANN_BASE, 'font-weight: 600;\n  border: 1px solid; border-radius: 8px;', 'red', ['.ann-tag'], '公告标签的基础类去掉文字颜色'),
    R('A02', ACSS, '.ann-tag--success { background: #fff; border-color: #b3e19d; }', '.ann-tag--success { color: #67c23a; background: #fff; border-color: #b3e19d; }', 'red', ['.ann-tag--success'], '公告标签某个变体把同色浅字加回来'),
    R('A03', OCSS, '.hall-tag--info { background: #f4f4f5; border-color: #e9e9eb; }', '.hall-tag--info { background: #f4f4f5; color: #909399; border-color: #e9e9eb; }', 'red', ['.hall-tag--info'], '大厅标签的变体把同色浅字加回来'),
    R('A04', OCSS, HALL_BASE, HALL_BASE.replace(' color: var(--foreground);', '') + '\n@media (max-width: 960px) {\n  .hall-tag { color: var(--foreground); }\n}\n', 'red', ['.hall-tag', 'opening.css'], '大厅标签基础类的文字颜色挪进条件块（不是顶层规则）'),
    R('A05', ACSS, ANN_BASE, ANN_BASE.replace('var(--foreground)', 'var(--fg-2)'), 'red', ['.ann-tag'], '公告标签基础类的文字颜色改成次级文字色'),
    R('A06', ACSS, ANN_BASE, ANN_BASE.replace('var(--foreground);', 'var(--foreground) !important;'), 'green', [], '带不带 !important 不改变颜色（等价变异，用例按规矩不报）'),
    R('A07', ACSS, '.ann-tag--warning { background: #fff; border-color: #f3d19e; }\n', '', 'red', ['其余标签·样式：各变体'], '公告标签的 warning 变体整条规则删掉（色调丢了）'),
    R('A08', ACSS, '.ann-tag--success { background: #fff; border-color: #b3e19d; }', '.ann-tag--success { background: #fff; border-color: #a0cfff; }', 'red', ['其余标签·样式：各变体'], '公告标签 success 变体改成和 primary 一模一样（分不出色调）'),
    R('A09', OCSS, '.hall-tag--warning-plain { background: transparent; border-color: #e6a23c; }', '.hall-tag--warning-plain { background: #f4f4f5; border-color: #e9e9eb; }', 'red', ['其余标签·样式：各变体'], '大厅标签 warning-plain 变体改成和 info 一模一样'),
    R('A10', ACSS, '.ann-tag--sm { height: 20px; padding: 0 7px; }', '.ann-tag--sm { height: 20px; padding: 0 7px; color: #409eff; }', 'red', ['.ann-tag--sm'], '尺寸变体里夹带文字颜色'),
    J('A11', G, '\n.ann-tag { color: #909399; }\n', 'red', ['.ann-tag'], '别的样式表（globals.css）里给公告标签设文字颜色'),
    J('A12', ACSS, '\n.ann-tag:hover { color: #409eff; }\n', 'red', ['.ann-tag:hover'], '给公告标签写悬停时的文字颜色'),
    R('A13', OCSS, '.hall-tag--sm { height: 20px; padding: 0 7px; }', '.hall-tag--sm { height: 20px; padding: 0 7px; color: #909399; }', 'red', ['.hall-tag--sm'], '大厅标签的尺寸变体里夹带文字颜色'),
    # ───── 页面：大厅 ─────
    R('A20', HALL, HALL_STYLE, HALL_STYLE.replace('style={{\n', 'style={{\n                        color: "var(--success)",\n', 1), 'red', ['opening-hall/page.tsx', 'color'], '大厅里解密状态标签的行内样式把文字颜色加回来'),
    R('A21', HALL, 'hall-tag hall-tag--sm hall-tag--success gap-1', 'hall-tag hall-tag--sm hall-tag--success gap-1 text-success', 'red', ['opening-hall/page.tsx'], '大厅里「签名」标签带 text-success'),
    R('A22', HALL, 'hall-tag hall-tag--sm hall-tag--success gap-1', 'hall-tag hall-tag--sm hall-tag--success gap-1 !text-success', 'red', ['opening-hall/page.tsx'], '大厅里「签名」标签带 !text-success'),
    R('A23', HALL, HALL_SELF, '<span className="hall-tag--sm hall-tag--info self-tag">本司</span>', 'red', ['基础类'], '大厅标签没带基础类'),
    {'id': 'A24', 'kind': 'multi', 'parts': [(HALL, HALL_SELF, '<span className={SELF}>本司</span>'), (HALL, "import dayjs", 'const SELF = "hall-tag hall-tag--sm hall-tag--info self-tag";\nimport dayjs')], 'files': [HALL], 'expect': 'red', 'by': ['只写在标签的 className 上'], 'why': '大厅标签的类名经过变量（变量里写着这组类名）'},
    R('A25', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag mismatch">本司</span>', 'red', ['自带文字颜色的手写类'], '大厅标签带了自带文字颜色的手写类'),
    R('A26', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag" {...props}>本司</span>', 'red', ['展开了属性'], '大厅标签上展开属性'),
    R('A27', HALL, HALL_STYLE, HALL_STYLE.replace('style={{\n', 'style={{ ...base,\n', 1), 'red', ['认不出'], '大厅标签的行内样式对象里有展开'),
    R('A28', HALL, HALL_STYLE, HALL_STYLE.replace('style={{\n', 'style={{\n                        opacity: 0.5,\n', 1), 'red', ['内联样式里写了 opacity'], '大厅标签的行内样式里写透明度'),
    R('A29', HALL, HALL_STYLE, HALL_STYLE.replace('style={{\n', 'style={{\n                        "--foreground": "red",\n', 1), 'red', ['内联样式里写了 --foreground'], '大厅标签的行内样式里改 --foreground'),
    R('A30', HALL, '                      {row.bidSupplierId === record?.bidSupplierId && (\n                        <span className="hall-tag hall-tag--sm hall-tag--info self-tag">本司</span>\n                      )}', '                      {row.bidSupplierId === record?.bidSupplierId && (\n                        <>\n                          <span className="hall-tag hall-tag--sm hall-tag--info self-tag">本司</span>\n                          <i className="text-success">说明</i>\n                        </>\n                      )}', 'green', [], '对照：标签旁边的普通元素带文字颜色工具类，不拦'),
    R('A31', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag" data-testid="hall-tag">本司</span>', 'green', [], '对照：data-* 里写着这组类名，不算类名'),
    R('A32', HALL, HALL_SELF, '<span className={`hall-tag hall-tag--sm hall-tag--${"info"} self-tag`}>本司</span>', 'green', [], '对照：类名是模板串里拼出来的，拼出来的结果认得出（变体类也在里'),
    J('A33', HALL, '\nexport const SEL = ".hall-tag";\n', 'red', ['只写在标签的 className 上'], '大厅页里把标签类名写进别的字符串（比如查询用的选择器）'),
    R('A34', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag text-[var(--primary)]">本司</span>', 'red', ['设文字颜色的工具类'], '大厅标签带不带 ! 的方括号文字颜色工具类'),
    C('A35', 'components/zz-mutant-tag.tsx', 'export function X() {\n  return <span className="hall-tag hall-tag--sm">说明</span>;\n}\n', 'red', ['清单没有漏'], '新文件用到了大厅标签，清单里没登记'),
    # ───── 页面：公告 ─────
    R('A40', ANN_L, 'BID_NOTICE: { label: "采购公告", type: "primary" },', 'BID_NOTICE: { label: "采购公告", type: "primary text-danger" },', 'red', ['设文字颜色的工具类'], '公告标签的色调从本文件对照表取，表里的一项夹带文字颜色工具类'),
    R('A41', ANN_L, 'const typeTagMap: Record<string, { label: string; type: string }> = {', 'let typeTagMap: Record<string, { label: string; type: string }> = {', 'red', ['类名认不出'], '对照表改成 let（初值以后可能被改）'),
    R('A42', ANN_D, '<span className="ann-tag ann-tag--sm ann-tag--info">{announcement.attachments.length} 个</span>', '<span className="ann-tag ann-tag--sm ann-tag--info mismatch">{announcement.attachments.length} 个</span>', 'red', ['自带文字颜色的手写类'], '公告标签带了自带文字颜色的手写类'),
    R('A43', ANN_D, '<span className={`ann-tag ann-tag--lg ann-tag--${typeTagType[announcement.type] || "info"}`}>', '<span className={`ann-tag ann-tag--${typeTagType[announcement.type] || "info"} text-[var(--primary)]`}>', 'red', ['设文字颜色的工具类'], '公告详情页标签在模板串里带文字颜色工具类'),
    R('A44', ANN_L, 'BID_NOTICE: { label: "采购公告", type: "primary" },', 'BID_NOTICE: { label: "采购公告", type: "info" },', 'green', [], '对照：对照表里换一个色调，不拦（色调怎么配不是这里管）'),
    # ───── 页面：详情页结果标签 ─────
    R('A50', DET, PILL_2, PILL_2.replace('"var(--foreground)"', '"var(--fg-2)"'), 'red', ['结果标签的文字颜色'], '结果标签的文字颜色改成次级文字色'),
    R('A51', DET, PILL_1, '', 'red', ['只有文字颜色和底色两项'], '结果标签去掉行内文字颜色（会落到外面那层的次级文字色上）'),
    R('A52', DET, PILL_1, PILL_1.replace('"var(--foreground)"', 'OUTCOME_META[outcome.outcome]?.cls'), 'red', ['结果标签的文字颜色'], '结果标签的文字颜色又从对照表取'),
    R('A53', DET, PILL_CLS, PILL_CLS.replace('font-semibold"', 'font-semibold !text-success"'), 'red', ['设文字颜色的工具类'], '结果标签带 ! 的文字颜色工具类'),
    R('A54', DET, PILL_CLS, PILL_CLS.replace('font-semibold"', 'font-semibold mismatch"'), 'red', ['自带文字颜色的手写类'], '结果标签带自带文字颜色的手写类'),
    R('A55', DET, PILL_CLS, PILL_CLS.replace('font-semibold"', 'font-semibold" {...rest}'), 'red', ['展开了属性'], '结果标签上展开属性'),
    # ───── 弱化色小字 ─────
    R('B01', SELFTEST, WAIT, WAIT.replace('var(--fg-2)', 'var(--fg-3)'), 'red', ['ca-selftest-dialog.tsx'], '自检弹窗的「待测」改回弱化色'),
    R('B02', UKEY, '<div className="text-[11px] text-[var(--fg-2)]">{certCn(subject ?? undefined)}</div>', '<div className="text-[11px] text-[var(--fg-3)]">{certCn(subject ?? undefined)}</div>', 'red', ['profile/ukey/page.tsx'], '证书页绿底盒里的使用单位改回弱化色'),
    R('B03', LOGIN, CANCEL, CANCEL.replace('text-[var(--fg-2)]', 'text-[var(--fg-3)]'), 'red', ['ca-login-card.tsx'], '「取消」改回弱化色'),
    R('B04', BIND, CANCEL, CANCEL.replace('text-[var(--fg-2)]', 'text-[var(--fg-3)]'), 'red', ['ca-binding-wizard.tsx'], '绑定向导的「取消」改回弱化色'),
    R('B05', LOGIN, '<span className="flex items-center text-xs text-[var(--fg-3)]">', '<span className="flex items-center text-xs text-[var(--fg-3)]">说明', 'red', ['ca-login-card.tsx'], '只有图标的那个元素里放了字'),
    R('B06', SELFTEST, WAIT, WAIT.replace('text-[var(--fg-2)]', '!text-[var(--fg-3)]'), 'red', ['ca-selftest-dialog.tsx'], '弱化色写成带 ! 的'),
    R('B07', SELFTEST, WAIT, WAIT.replace('text-[var(--fg-2)]', 'text-(--fg-3)'), 'red', ['ca-selftest-dialog.tsx'], '弱化色写成圆括号的'),
    R('B08', LOGIN, CANCEL, CANCEL.replace('hover:text-[var(--fg)]', 'hover:text-[var(--fg-3)]'), 'red', ['ca-login-card.tsx'], '弱化色写成带悬停前缀的'),
    C('B09', 'components/zz-mutant-weak.tsx', 'const cls = "text-[var(--fg-3)]";\nexport function X() {\n  return <span className={cls}>说明</span>;\n}\n', 'red', ['认不出'], '弱化色写在变量里'),
    C('B10', 'components/zz-mutant-icon.tsx', "import { KeyRound } from 'lucide-react';\nexport function X() {\n  return <KeyRound className=\"text-[var(--fg-3)]\" />;\n}\n", 'green', [], '对照：只有图标，留着弱化色'),
    C('B11', 'components/zz-mutant-icon-text.tsx', "import { Check } from 'lucide-react';\nexport function X() {\n  return <span className=\"ann-tag text-[var(--fg-3)]\"><Check size={12} />已签收</span>;\n}\n", 'red', ['zz-mutant-icon-text.tsx'], '图标后面跟着字'),
    C('B12', 'components/zz-mutant-expr.tsx', 'export function X({ note }: { note: string }) {\n  return <p className="text-xs text-[var(--fg-3)]">{note}</p>;\n}\n', 'red', ['zz-mutant-expr.tsx'], '花括号里的表达式可能渲染出字'),
    C('B13', 'components/zz-mutant-comment.tsx', "import { ChevronRight } from 'lucide-react';\nexport function X() {\n  return <span className=\"a text-[var(--fg-3)]\">{/* 说明 */}<ChevronRight size={14} /></span>;\n}\n", 'green', [], '对照：只有注释和图标'),
    C('B14', 'components/zz-mutant-other.tsx', 'export function X() {\n  return <span className="text-xs text-gray-400">别的浅色写法</span>;\n}\n', 'green', [], '写明的看不见的写法：换了别的浅色写法（text-gray-400）'),
    R('B15', SELFTEST, WAIT, WAIT.replace('text-[var(--fg-2)]', 'text-[var(--fg-${3})]'), 'green', [], '写明的看不见的写法：弱化色是模板串里拼出来的'),
    R('B16', G, '--fg-3: oklch(0.6 0.03 258);', '--fg-3: oklch(0.3 0.03 258);', 'green', [], '写明的看不见的写法：令牌 --fg-3 自己的值变了'),
    R('A45', ANN_D, '<span className="ann-tag ann-tag--sm ann-tag--info">{announcement.attachments.length} 个</span>', '<span className="ann-tag ann-tag--sm ann-tag--info" style={{ color: "red" }}>{announcement.attachments.length} 个</span>', 'red', ['announcements/[id]/page.tsx', '内联样式里写了 color'], '公告标签写了行内文字颜色'),
    R('A46', HALL, HALL_SELF, '<span class="hall-tag hall-tag--sm hall-tag--info self-tag !text-danger">本司</span>', 'red', ['设文字颜色的工具类'], '大厅标签用 HTML 的 class 写类名、带 ! 的文字颜色工具类'),
    R('A47', HALL, HALL_SELF, '<span className={`hall-tag hall-tag--sm ${tone}`}>本司</span>', 'red', ['类名认不出'], '大厅标签的类名里有一段经过变量'),
    R('A48', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag [color:var(--success)]">本司</span>', 'red', ['设文字颜色的工具类'], '大厅标签带方括号任意属性写法 的文字颜色'),
    R('A49', HALL, HALL_SELF, '<span className="hall-tag hall-tag--sm hall-tag--info self-tag text-xs">本司</span>', 'green', [], '对照：标签带字号工具类 text-xs，不是文字颜色'),
    R('A56', DET, PILL_2, PILL_2.replace('background: `color-mix', 'WebkitTextFillColor: "red",\n                        background: `color-mix', 1), 'red', ['只有文字颜色和底色两项'], '结果标签的行内样式里多写一项文字填充色'),
    R('A57', ANN_D, '<span className="ann-tag ann-tag--sm ann-tag--info">{announcement.attachments.length} 个</span>', '<span className="ann-tag ann-tag--sm ann-tag--info font-bold">{announcement.attachments.length} 个</span>', 'green', [], '对照：公告标签带字重工具类，不是文字颜色'),
    R('B18', 'app/(main)/bids/[id]/submit/page.tsx', '<p className="mt-2 text-xs text-[var(--fg-2)]">PIN 仅用于本次盾签名，不缓存</p>', '<p className="mt-2 text-xs text-[var(--fg-3)]">PIN 仅用于本次盾签名，不缓存</p>', 'red', ['submit/page.tsx'], '提交页 PIN 提示改回弱化色'),
    R('B19', BIND, '<span className="flex items-center gap-1.5 text-xs text-[var(--fg-2)]">', '<span className="flex items-center gap-1.5 text-xs text-[var(--fg-3)]">', 'red', ['ca-binding-wizard.tsx'], '绑定向导的容器号改回弱化色'),

    # ───── 用例自己的那段代码（校准用例要有牙）─────
    R('H01', 'components/__tests__/bid-tag-readability.test.tsx', 'found.length === 1 && found[0].top && found[0].const && found[0].init', 'found.length === 1 && found[0].top && found[0].init', 'red', ['不是 const 的不认'], '用例代码：取对照表不再要求 const'),
    R('H02', 'components/__tests__/bid-tag-readability.test.tsx', 'found.length === 1 && found[0].top && found[0].const && found[0].init', 'found.length === 1 && found[0].const && found[0].init', 'red', ['只在里层定义过的 const 不跟'], '用例代码：取对照表不再要求写在顶层'),
    R('H03', 'components/__tests__/bid-tag-readability.test.tsx', 'if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return classOutcomes(expr.right, used, decls);', 'if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return [...classOutcomes(expr.left, used, decls), ...classOutcomes(expr.right, used, decls)];', 'red', ['&& 只算右边'], '用例代码：&& 连着的两边都算'),
    R('H04', 'components/__tests__/bid-tag-readability.test.tsx', 'if (kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) return [...classOutcomes(expr.left, used, decls), ...classOutcomes(expr.right, used, decls)];', 'if (kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken) return classOutcomes(expr.right, used, decls);', 'red', ['模板串里从本文件顶层的对照表取一项'], '用例代码：|| 、?? 只算右边'),
    R('H05', 'components/__tests__/bid-tag-readability.test.tsx', "    if (ts.isSpreadAssignment(p)) return { kind: 'unreadable', why: '的样式对象里有展开（{...}）' };\n", '', 'red', ['对象里有展开的认不出'], '用例代码：内联样式对象里的展开不再当成认不出'),
    R('H08', 'components/__tests__/bid-tag-readability.test.tsx', "    if (table.properties.length === 0) return null; // 空表：一项都没有，取出来是什么认不出\n", '', 'red', ['空表'], '用例代码：空表当成认得出'),
    R('H09', 'components/__tests__/bid-tag-readability.test.tsx', "    else if (ts.isParameter(node)) bind(node.name, { init: undefined, top: false, const: false });\n", '', 'red', ['参数遮住了它'], '用例代码：参数不再算声明'),
    R('H11', 'components/__tests__/bid-tag-readability.test.tsx', 'const table = found.length === 1 &&', 'const table = found.length >= 1 &&', 'red', ['参数遮住了它'], '用例代码：同名定义了几处也当只有一处'),
    R('H12', 'components/__tests__/bid-tag-readability.test.tsx', 'if (kind === ts.SyntaxKind.PlusToken) return classOutcomes(expr.left, used, decls).flatMap((a) => classOutcomes(expr.right, used, decls).map((b) => a + b));', 'if (kind === ts.SyntaxKind.PlusToken) return [...classOutcomes(expr.left, used, decls), ...classOutcomes(expr.right, used, decls)];', 'red', ['加号拼的：每种组合都算'], '用例代码：加号拼的不再按组合算'),
    R('H13', 'components/__tests__/bid-tag-readability.test.tsx', "  if (ts.isIdentifier(expr) && expr.text === 'undefined' && !decls.has('undefined')) return [''];\n", '', 'red', ['undefined 当空'], '用例代码：undefined 不再当空'),
    R('H17', 'components/__tests__/bid-tag-readability.test.tsx', 'out = out.flatMap((prefix) => options.map((part) => prefix + part + span.literal.text));', 'out = out.flatMap((prefix) => options.map((part) => prefix + part));', 'red', ['模板串里表达式前后的字面都留着'], '用例代码：模板串里表达式后面那段字面丢了'),
    R('H20', 'lib/__tests__/weak-text-color.test.ts', "/text-[^\"'`\s]*--fg-3(?![\w-])|", "/text-[^\"'`\s]*--fg-3|", 'red', ['别的变量'], '用例代码：弱化色的认法不再排除 --fg-33'),
    R('H21', 'lib/__tests__/weak-text-color.test.ts', "      if (child.text.trim()) return '元素里写着字';\n", '', 'red', ['元素里写着字'], '用例代码：标签之间写着字不算'),
    R('H22', 'lib/__tests__/weak-text-color.test.ts', "  if (tag !== 'svg') return false;", "  if (tag !== 'svg') return true;", 'red', ['<span className="text-xs text-[var(--fg-3)]">待测</span>'], '用例代码：不是 svg 的元素也当成图标（校准用例第一个样本就不报了）'),
    R('H23', 'lib/__tests__/weak-text-color.test.ts', "  if (icons.names.has(tag)) return true;", "  if (icons.names.has(tag) && icons.names.size < 0) return true;", 'red', ['<KeyRound> 不是图标'], '用例代码：从图标库引进来的不当图标'),
    R('H24', 'lib/__tests__/weak-text-color.test.ts', 'const holder: ts.Node | undefined = attr.parent?.parent;', 'const holder: ts.Node | undefined = attr.parent;', 'red', ['元素里写着字'], '用例代码：找弱化色所在的元素时少往上一层'),
    R('H25', 'lib/__tests__/weak-text-color.test.ts', "node.expression && ts.isJsxElement(node.parent)) drawsText = true;", "node.expression && ts.isJsxElement(node.parent) && false) drawsText = true;", 'red', ['<path d="M0 0" />{label}</svg>'], '用例代码：svg 子节点位置上的花括号表达式不算字'),
    R('H26', 'lib/__tests__/weak-text-color.test.ts', "  if (ts.isJsxSelfClosingElement(el)) return `<${tagNameOf(sf, el)} /> 不是图标`;", "  if (ts.isJsxSelfClosingElement(el)) return true;", 'red', ['<span /> 不是图标'], '用例代码：自闭合的元素不看是不是图标'),
    R('H27', 'lib/__tests__/weak-text-color.test.ts', "        if ((name === 'className' || name === 'class') && owner) {", "        if (name === 'className' && owner) {", 'red', ['写成 HTML 的 class 的'], '用例代码：HTML 的 class 属性不再当类名'),

    # ───── 评审以后补的：标签的边框色要有来源、底色边框不用工具类写 ─────
    R('A60', HALL, HALL_SIGN, 'hall-tag hall-tag--sm gap-1', 'red', ['边框色没有来源'], '大厅「签名」标签去掉成功色调的变体类（边框色就没有来源了）'),
    {'id': 'A61', 'kind': 'multi', 'parts': [(HALL, HALL_SAME_ATTR, 'className="hall-tag hall-tag--sm ml-1.5"')], 'files': [HALL], 'expect': 'red', 'by': ['边框色没有来源'], 'why': '大厅「与投递一致」标签去掉成功色调的变体类'},
    R('A62', HALL, '<span className="hall-tag hall-tag--info">已签到 ', '<span className="hall-tag">已签到 ', 'red', ['边框色没有来源'], '大厅「已签到」标签去掉信息色调的变体类'),
    R('A63', 'app/(main)/award-letters/page.tsx', '<span className="ann-tag ann-tag--light-info">待推送</span>', '<span className="ann-tag">待推送</span>', 'red', ['边框色没有来源'], '中标通知书「待推送」标签去掉变体类'),
    {'id': 'A64', 'kind': 'multi', 'parts': [(HALL, HALL_SAME_ATTR, 'className={cond ? "hall-tag hall-tag--sm hall-tag--success ml-1.5" : "hall-tag hall-tag--sm ml-1.5"}')], 'files': [HALL], 'expect': 'red', 'by': ['边框色没有来源'], 'why': '大厅「与投递一致」标签的三元里有一支没带变体类'},
    R('A65', ANN_D, '<span className="ann-tag ann-tag--sm ann-tag--info">{announcement.attachments.length} 个</span>', '<span className="ann-tag ann-tag--sm ann-tag--info md:!bg-[#fff]">{announcement.attachments.length} 个</span>', 'red', ['底色、边框用工具类写'], '公告标签带条件前缀、带 ! 的底色工具类'),
    R('A66', HALL, HALL_SIGN, HALL_SIGN + ' border-[color:var(--success)]', 'red', ['底色、边框用工具类写'], '大厅「签名」标签带边框工具类'),
    {'id': 'A67', 'kind': 'multi', 'parts': [(HALL, HALL_SAME_ATTR, 'className={cond ? "hall-tag hall-tag--sm hall-tag--success ml-1.5" : undefined}')], 'files': [HALL], 'expect': 'green', 'by': [], 'why': '对照：三元另一支是 undefined 的，那一支不是标签，不要求带基础类'},
    R('A68', OCSS, HALL_OK + '\n', '', 'red', ['其余标签·样式：各变体'], '大厅标签 success 变体整条规则删掉'),
    R('A69', OCSS, HALL_OK, '.hall-tag--success { background: color-mix(in oklch, var(--success) 12%, transparent); }', 'red', ['边框色还在'], '大厅标签 success 变体去掉边框色（边框又跟着文字色走）'),
    R('A70', OCSS, HALL_OK, '.hall-tag--success { background: #f4f4f5; border-color: #e9e9eb; }', 'red', ['其余标签·样式：各变体'], '大厅标签 success 变体改成和 info 一模一样'),
    R('A71', OCSS, HALL_OK, HALL_OK.replace('.hall-tag--success { ', '.hall-tag--success { color: #67c23a; '), 'red', ['.hall-tag--success'], '大厅标签 success 变体把同色浅字加回来'),
    R('A72', HALL, HALL_SELF, '<span className={`hall-${"tag"}`}>本司</span>', 'red', ['边框色没有来源'], '本司标签只剩模板串里拼出来的基础类（没有变体类、没有行内边框）'),
    # ───── 评审以后补的：弱化色的方括号属性写法、写在 svg 上的弱化色 ─────
    C('B20', 'components/zz-mutant-bracket.tsx', 'export function X() {\n  return <p className="text-xs [color:var(--fg-3)]">方括号里只写 color 的</p>;\n}\n', 'red', ['落在字上'], '弱化色写成不带前缀的方括号属性 [color:var(--fg-3)]'),
    C('B21', 'components/zz-mutant-bracket2.tsx', 'export function X() {\n  return <p className="text-xs ![-webkit-text-fill-color:var(--fg-3)]">方括号里写填充色的</p>;\n}\n', 'red', ['落在字上'], '弱化色写成方括号属性 [-webkit-text-fill-color:var(--fg-3)]'),
    C('B22', 'components/zz-mutant-bg.tsx', 'export function X() {\n  return <p className="text-xs [background-color:var(--fg-3)]">底色</p>;\n}\n', 'green', [], '对照：方括号属性设的是底色，不是文字颜色'),
    C('B23', 'components/zz-mutant-svg-text.tsx', 'export function X() {\n  return <svg className="a text-[var(--fg-3)]"><path d="M0 0" /><text>字</text></svg>;\n}\n', 'red', ['svg 里不只是图形'], '弱化色写在画着字的 svg 上'),
    C('B24', 'components/zz-mutant-svg-attr.tsx', 'export function X({ w, d }: { w: number; d: string }) {\n  return <svg className="a text-[var(--fg-3)]" width={w}><path d={d} /></svg>;\n}\n', 'green', [], '对照：弱化色写在只有图形的 svg 上，属性里有表达式的不算字'),
    C('B25', 'components/zz-mutant-svg-group.tsx', 'export function X({ cx }: { cx: number }) {\n  return <svg className="a text-[var(--fg-3)]"><g><circle cx={cx} cy="2" r="1" /></g></svg>;\n}\n', 'green', [], '对照：svg 里套着 g、circle 的也是只有图形'),
    C('B26', 'components/zz-mutant-svg-expr.tsx', 'export function X({ label }: { label: string }) {\n  return <svg className="a text-[var(--fg-3)]"><path d="M0 0" />{label}</svg>;\n}\n', 'red', ['svg 里不只是图形'], 'svg 的子节点位置上有花括号表达式'),
    C('B27', 'components/zz-mutant-svg-html.tsx', 'export function X() {\n  return <svg className="a text-[var(--fg-3)]"><g dangerouslySetInnerHTML={{ __html: "<text>字</text>" }} /></svg>;\n}\n', 'red', ['svg 里不只是图形'], 'svg 里带现成的 HTML'),
    # ───── 评审以后补的用例代码（校准用例要有牙）─────
    R('H30', TAGTEST, "filter((raw) => /^(?:bg|border)-/.test(bareUtility(raw)))", "filter((raw) => /^/.test(raw))", 'red', ['bg-、border- 开头的工具类'], '用例代码：底色边框的工具类不按 bg-、border- 开头认'),
    R('H31', TAGTEST, "filter((raw) => /^(?:bg|border)-/.test(bareUtility(raw)))", "filter((raw) => /^(?:bg|border)-/.test(raw))", 'red', ['带 ! 的、带条件前缀的都算'], '用例代码：底色边框的工具类不先去掉条件前缀和感叹号'),
    R('H32', TAGTEST, "  if (!family.mention(outcome)) return [];\n", "", 'red', ['三元另一支的空串'], '用例代码：不是标签的那一支也要求带基础类'),
    R('H33', TAGTEST, "TAG_VARIANTS.map(([selector]) => selector.slice(1)).filter(family.isOwn)", "TAG_VARIANTS.map(([selector]) => selector.slice(1))", 'red', ['别组的变体不算'], '用例代码：边框色的来源不再分是哪一组的变体'),
    R('H34', TAGTEST, "tagOutcomes.length > 0 && tagOutcomes.every(", "tagOutcomes.length > 0 && tagOutcomes.some(", 'red', ['有一支没带变体类'], '用例代码：边框色的来源只要求有一支带变体类'),
    R('H35', TAGTEST, "const tagOutcomes = outcomes.filter(family.mention);", "const tagOutcomes = outcomes;", 'red', ['另一支是空串的'], '用例代码：边框色的来源不看它是不是标签的那几支'),
    R('H36', TAGTEST, "    if (p !== 'border' && p !== 'borderColor') continue;", "    if (p !== 'borderColor') continue;", 'red', ['行内写了边框简写'], '用例代码：行内的边框简写不算边框色的来源'),
    R('H37', TAGTEST, "  if (state === 'colour' || (variantBorder && state !== 'plain')) return undefined;", "  if (variantBorder && state !== 'plain') return undefined;", 'red', ['行内写了边框色'], '用例代码：行内样式不看，只看变体类'),
    R('H40', WEAK, "else if (ts.isJsxExpression(node) && node.expression && ts.isJsxElement(node.parent)) drawsText = true;", "else if (ts.isJsxExpression(node) && node.expression) drawsText = true;", 'red', ['width={w} height={h}'], '用例代码：svg 属性里的表达式又当成字'),
    R('H41', WEAK, '  if (isIcon(el, sf, icons, paint)) return true;\n  if (ts.isJsxSelfClosingElement(el))', '  if (ts.isJsxSelfClosingElement(el))', 'red', ['<KeyRound size={13} strokeWidth={1.75} className="ml-2 shrink-0 text-[var(--fg-3)]" />'], '用例代码：弱化色写在图标自己身上时，不先看它是不是图标'),
    R('H42', WEAK, 'const WEAK_TEXT_CLASS = /text-[^"\'`\\s]*--fg-3(?![\\w-])|\\[\\s*(?:color|-webkit-text-fill-color)\\s*:[^\\]]*--fg-3(?![\\w-])/;', 'const WEAK_TEXT_CLASS = /text-[^"\'`\\s]*--fg-3(?![\\w-])|\\[\\s*(?:color|-webkit-text-fill-color)\\s*:[^\\]]*--fg-30(?![\\w-])/;', 'red', ['方括号里只写 color 的'], '用例代码：弱化色的认法里方括号属性那一种对不上'),
    R('H43', WEAK, '(?:color|-webkit-text-fill-color)\\s*:[^\\]]*--fg-3(?![\\w-])/;', '[^\\]]*--fg-3(?![\\w-])/;', 'red', ['<path className="a fill-[var(--fg-3)]" d="M0 0" />'], '用例代码：文字颜色那一种的方括号属性不限定是文字颜色的属性（填充、描边的也被当成文字颜色那一种）'),
    R('H44', WEAK, "    else if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') drawsText = true;\n", "", 'red', ['dangerouslySetInnerHTML'], '用例代码：svg 里的现成 HTML 不算字'),
    R('H45', WEAK, "  if (tag !== 'svg') return false;", "  if (true) return false;", 'red', ['<svg width="10" height="10">'], '用例代码：只画图形的 svg 不当图标'),
    R('H46', TAGTEST, "const TAG_STYLE_OK = new Set(['background', 'backgroundColor', 'border', 'borderColor', 'borderWidth', 'borderStyle']);", "const TAG_STYLE_OK = new Set(['background', 'backgroundColor', 'border', 'borderColor', 'borderWidth', 'borderStyle', 'color']);", 'red', ['标签的内联样式里写了 color'], '用例代码：内联样式的白名单里放进文字颜色'),
    R('H47', TAGTEST, "  if (style.kind === 'unreadable') return [`标签上的内联样式${style.why}——里面有没有写文字颜色，这份用例认不出`];", "  if (style.kind === 'unreadable') return [];", 'red', ['写成字符串的认不出'], '用例代码：内联样式认不出时不报'),
    R('H48', TAGTEST, "    .filter((p) => !TAG_STYLE_OK.has(p))", "    .filter(() => false)", 'red', ['标签的内联样式里写了 borderRadius'], '用例代码：内联样式里底色边框以外的属性不报'),
    R('H49', WEAK, "      for (const specifier of clause.namedBindings.elements) names.add(specifier.name.text);", "      for (const specifier of clause.namedBindings.elements) names.add((specifier.propertyName ?? specifier.name).text);", 'red', ['换个名字引进来的'], '用例代码：换个名字引进来的图标，按原来的名字算'),
    R('H50', WEAK, "['text', 'tspan', 'foreignObject']", "['text', 'foreignObject']", 'red', ['<tspan />'], '用例代码：svg 里的 tspan 不算字'),
    R('H51', WEAK, "['text', 'tspan', 'foreignObject']", "['text', 'tspan']", 'red', ['<foreignObject />'], '用例代码：svg 里的 foreignObject 不算字'),
    R('H52', TAGTEST, "  if (!classes.includes(family.base)) out.push(`标签没带基础类 ${family.base}（${outcome}）——文字颜色是它设的`);\n", "", 'red', ['写了这组类名、没带基础类'], '用例代码：类名里的问题不再要求带基础类'),
    R('H53', TAGTEST, "  const toning = textColorClasses(outcome);\n  if (toning.length) out.push(`标签自己带了设文字颜色的工具类（${toning.join(' ')}）——带 ! 的会盖过样式里的常规文字色；不带 ! 的压不过它、不起作用`);\n", "", 'red', ['设文字颜色的工具类'], '用例代码：类名里的问题不再报设文字颜色的工具类'),
    R('H54', TAGTEST, "          const problems = outcomeProblems(outcome, family, ownColor);\n          assert.deepEqual(problems, [], `${at}：${problems.join('；')}`);\n", "          const problems: string[] = [];\n          assert.deepEqual(problems, [], `${at}：${problems.join('；')}`);\n", 'green', [], '写明的钉不住：页面用例不再拿类名里的问题去判（真实源码里没有违规的标签，拿掉调用看不出差别）'),
    R('H55', TAGTEST, "        const border = borderProblem(outcomes, style, family);\n        assert.equal(border, undefined, `${at}：${border}`);\n", "        const border: string | undefined = undefined;\n        assert.equal(border, undefined, `${at}：${border}`);\n", 'green', [], '写明的钉不住：页面用例不再判边框色的来源（同上）'),
    R('H56', TAGTEST, "        for (const problem of inlineStyleProblems(style)) assert.fail(`${at}：${problem}`);\n", "        for (const problem of [] as string[]) assert.fail(`${at}：${problem}`);\n", 'green', [], '写明的钉不住：页面用例不再判内联样式（同上）'),
    R('H57', WEAK, 'const WEAK_TEXT_CLASS = /text-[^"\'`\\s]*--fg-3(?![\\w-])|', 'const WEAK_TEXT_CLASS = /text-[^"\'\\s]*--fg-3(?![\\w-])|', 'green', [], '等价变异：正则里放过反引号（正则是按每个字面量自己的文字试的，字面量里不会带着定自己的那个反引号）'),
    # ───── 第二轮评审以后补的规矩（行内边框色的值；填充色、描边色写法的弱化色）─────
    R('A73', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'borderColor: decryptStatus === "DANGER" ? undefined : `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'red', ['标签的边框色可能没有来源'], '大厅页解密状态标签的行内边框色改成条件：有一支是 undefined（评审第二位的做法）'),
    R('A74', HALL, 'borderColor: `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 30%, transparent)`,', 'borderColor: record.confirmStatus === "供应商已确认" ? undefined : `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 30%, transparent)`,', 'red', ['标签的边框色可能没有来源'], '大厅页确认状态标签的行内边框色改成条件：没有值的那一支写在前面'),
    R('A75', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ borderColor: ok ? undefined : "x" }}', 'green', [], '对照：行内边框色是条件，但标签带着设了色调的变体类'),
    R('A76', HALL, 'background: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 12%, transparent)`,', 'background: decryptStatus === "DANGER" ? undefined : `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 12%, transparent)`,', 'green', [], '对照：可能没有值的是底色，边框色直接写了'),
    R('A77', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'borderColor: decryptStatus === "DANGER" ? "var(--danger)" : `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'green', [], '对照：行内边框色是三元，两支都直接写了'),
    C('B28', 'components/zz-mutant-paint-text.tsx', 'export function X() {\n  return <svg><text className="a fill-[var(--fg-3)]">字</text></svg>;\n}\n', 'red', ['元素里写着字'], '弱化色的填充色写在画字的 text 上'),
    C('B29', 'components/zz-mutant-paint-svg.tsx', 'export function X() {\n  return <svg className="a fill-[var(--fg-3)]"><path d="M0 0" /><text>字</text></svg>;\n}\n', 'red', ['svg 里不只是图形'], '弱化色的填充色写在画着字的 svg 上'),
    C('B30', 'components/zz-mutant-paint-bracket.tsx', 'export function X() {\n  return <span className="text-xs [fill:var(--fg-3)]">待测</span>;\n}\n', 'red', ['元素里写着字'], '弱化色写成方括号属性 [fill:var(--fg-3)]'),
    C('B31', 'components/zz-mutant-paint-tspan.tsx', 'export function X({ label }: { label: string }) {\n  return <svg><tspan className="a stroke-[var(--fg-3)]">{label}</tspan></svg>;\n}\n', 'red', ['花括号里的表达式'], '弱化色的描边色写在画字的 tspan 上、里面是表达式'),
    C('B32', 'components/zz-mutant-paint-span.tsx', 'export function X() {\n  return <span className="a hover:fill-[var(--fg-3)]">评分</span>;\n}\n', 'red', ['元素里写着字'], '弱化色的填充色带条件前缀、写在 HTML 元素上'),
    C('B33', 'components/zz-mutant-paint-icon.tsx', 'export function X() {\n  return <svg className="a fill-[var(--fg-3)]"><path d="M0 0" /></svg>;\n}\n', 'green', [], '对照：弱化色的填充色写在只画图形的 svg 上，是图形色'),
    C('B34', 'components/zz-mutant-paint-path.tsx', 'export function X() {\n  return <path className="a fill-[var(--fg-3)]" d="M0 0" />;\n}\n', 'green', [], '对照：弱化色的填充色写在图形元素上'),
    C('B35', 'components/zz-mutant-paint-other.tsx', 'export function X() {\n  return <svg><text className="a fill-[var(--success)]">字</text></svg>;\n}\n', 'green', [], '对照：别的颜色的填充，不是弱化色'),
    R('H58', TAGTEST, '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue);', 'red', ['三元：有一支没有值'], '用例代码：三元只看写在前面的一支'),
    R('H59', TAGTEST, '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenFalse);', 'red', ['三元：没有值的那一支写在前面也算'], '用例代码：三元只看写在后面的一支'),
    R('H60', TAGTEST, '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return true;', 'red', ['三元：有一支没有值'], '用例代码：三元一律当一定有值'),
    R('H61', TAGTEST, '      unsure.push(name);\n', '', 'red', ['三元：有一支没有值'], '用例代码：不记可能没有值的项'),
    R('H62', TAGTEST, '    const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;', '    const value = p.name;', 'red', ['直接写的对象：列出各项'], '用例代码：把属性名当成了值'),
    R('H63', TAGTEST, '  if (ts.isTemplateExpression(expr) || ts.isNumericLiteral(expr)) return true;', '  if (ts.isNumericLiteral(expr)) return true;', 'red', ['模板串（大厅里的写法）'], '用例代码：模板串不当一定有值'),
    R('H64', TAGTEST, '  if (ts.isTemplateExpression(expr) || ts.isNumericLiteral(expr)) return true;', '  if (ts.isTemplateExpression(expr)) return true;', 'red', ['直接写的对象：列出各项'], '用例代码：数字不当一定有值'),
    R('H65', TAGTEST, "function alwaysSet(expr: ts.Expression): boolean {\n  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';", "function alwaysSet(expr: ts.Expression): boolean {\n  if (ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';", 'red', ['直接写的对象：列出各项'], '用例代码：字符串不当一定有值'),
    R('H66', TAGTEST, '  if (ts.isPrefixUnaryExpression(expr)) return alwaysSet(expr.operand);\n', '', 'red', ['带负号的数字'], '用例代码：带负号的数字不当一定有值'),
    R('H67', TAGTEST, '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return alwaysSet(expr.expression);', '  if (ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return alwaysSet(expr.expression);', 'red', ['括号、as 不碍事'], '用例代码：括号里的表达式不往下看'),
    R('H68', TAGTEST, '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return alwaysSet(expr.expression);', '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) return alwaysSet(expr.expression);', 'red', ['括号套括号、非空断言不碍事'], '用例代码：非空断言里的表达式不往下看'),
    R('H69', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = 'colour';", 'red', ['行内边框色是条件、变量'], '用例代码：行内边框色不看值是不是一定有'),
    R('H70', TAGTEST, "  if (state === 'colour' || (variantBorder && state !== 'plain')) return undefined;", "  if (state !== 'none' || variantBorder) return undefined;", 'red', ['行内边框色是条件、变量'], '用例代码：行内写了边框色（哪怕可能没有值）就不报'),
    R('H71', TAGTEST, '    return `标签的边框色可能没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色），或者带一个设了色调的变体类`;', '    return `标签的边框色没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色），或者带一个设了色调的变体类`;', 'red', ['行内边框色是条件、变量'], '用例代码：边框色可能没有来源时报成了另一种'),
    R('H72', TAGTEST, "  if (state === 'void') {\n    return `标签的边框色可能没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色），或者带一个设了色调的变体类`;\n  }\n", '', 'red', ['行内边框色是条件、变量'], '用例代码：边框色可能没有来源时不报'),
    R('H73', WEAK, '      const paintForm = !textForm && WEAK_PAINT_CLASS.test(node.text);', '      const paintForm = false;', 'red', ['<svg><text className="a fill-[var(--fg-3)]">字</text></svg>'], '用例代码：不认填充色、描边色那一种'),
    R('H74', WEAK, 'const WEAK_PAINT_CLASS = /(?:fill|stroke)-[^"\'`\\s]*--fg-3(?![\\w-])|\\[\\s*(?:fill|stroke)\\s*:[^\\]]*--fg-3(?![\\w-])/;', 'const WEAK_PAINT_CLASS = /fill-[^"\'`\\s]*--fg-3(?![\\w-])|\\[\\s*(?:fill|stroke)\\s*:[^\\]]*--fg-3(?![\\w-])/;', 'red', ['<tspan className="a stroke-[var(--fg-3)]">'], '用例代码：填充色、描边色那一种里漏了描边色'),
    R('H75', WEAK, 'const WEAK_PAINT_CLASS = /(?:fill|stroke)-[^"\'`\\s]*--fg-3(?![\\w-])|\\[\\s*(?:fill|stroke)\\s*:[^\\]]*--fg-3(?![\\w-])/;', 'const WEAK_PAINT_CLASS = /(?:fill|stroke)-[^"\'`\\s]*--fg-3(?![\\w-])/;', 'red', ['<span className="a [fill:var(--fg-3)]">'], '用例代码：填充色、描边色那一种里漏了方括号属性的写法'),
    R('H76', WEAK, '  if (paint && SVG_SHAPES.has(tag)) return true;', '  if (SVG_SHAPES.has(tag)) return true;', 'red', ['<path className="a text-[var(--fg-3)]" d="M0 0" />'], '用例代码：图形上的豁免不看是不是填充、描边那一种'),
    R('H77', WEAK, '  if (paint && SVG_SHAPES.has(tag)) return true;\n', '', 'red', ['<path className="a fill-[var(--fg-3)]" d="M0 0" />'], '用例代码：图形上不豁免'),
    R('H78', WEAK, '            const holds = holdsOnlyIcons(owner, sf, icons, paintForm);', '            const holds = holdsOnlyIcons(owner, sf, icons, false);', 'red', ['<path className="a fill-[var(--fg-3)]" d="M0 0" />'], '用例代码：判落在哪儿时不告诉它这是填充、描边色那一种'),
    R('H79', WEAK, '      if (!isIcon(child, sf, icons, paint)) return `里面的 <${tagNameOf(sf, child)}> 不是图标`;', '      if (!isIcon(child, sf, icons, false)) return `里面的 <${tagNameOf(sf, child)}> 不是图标`;', 'red', ['<g className="a stroke-[var(--fg-3)]"><circle cx={cx} cy={2} r={1} /></g>'], '用例代码：里面装着的图形元素不按填充、描边色那一种认'),
    R('H80', WEAK, '      const paintForm = !textForm && WEAK_PAINT_CLASS.test(node.text);', '      const paintForm = WEAK_PAINT_CLASS.test(node.text);', 'red', ['<path className="a text-[var(--fg-3)] fill-[var(--fg-3)]" d="M0 0" />'], '用例代码：两种写法写在同一行时不按文字颜色那一种算'),
    R('H81', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon', 'path']);", 'green', [], '等价变异：图形元素名单换个顺序'),
    R('H82', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", 'red', ['<path className="a fill-[var(--fg-3)]" d="M0 0" />'], '用例代码：图形元素名单里漏了 path'),
    R('H83', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", 'red', ['<g className="a stroke-[var(--fg-3)]"><circle cx={cx} cy={2} r={1} /></g>'], '用例代码：图形元素名单里漏了 circle'),
    R('H84', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'circle', 'line', 'rect', 'polyline', 'polygon']);", 'red', ['<ellipse className="a fill-[var(--fg-3)]" cx={cx} cy={2} rx={3} ry={1} />'], '用例代码：图形元素名单里漏了 ellipse'),
    R('H85', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'rect', 'polyline', 'polygon']);", 'red', ['<line className="a stroke-[var(--fg-3)]" x1={0} y1={0} x2={w} y2={h} />'], '用例代码：图形元素名单里漏了 line'),
    R('H86', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);", 'red', ['<rect className="a fill-[var(--fg-3)]" x={0} y={0} width={w} height={h} />'], '用例代码：图形元素名单里漏了 rect'),
    R('H87', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polygon']);", 'red', ['<polyline className="a stroke-[var(--fg-3)]" points="0,0 1,1 2,0" />'], '用例代码：图形元素名单里漏了 polyline'),
    R('H88', WEAK, "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline', 'polygon']);", "const SVG_SHAPES = new Set(['path', 'circle', 'ellipse', 'line', 'rect', 'polyline']);", 'red', ['<polygon className="a fill-[var(--fg-3)]" points="0,0 1,1 2,0" />'], '用例代码：图形元素名单里漏了 polygon'),
    # ───── 第三轮评审以后补的规矩（行内 border 简写里写没写颜色；用户 2026-12-09 裁定收）─────
    R('A78', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: "1px solid",', 'red', ['标签的边框色没有来源'], '大厅页解密状态标签的行内边框色换成 border 简写、里面没有写颜色（第三位评审者的做法）'),
    R('A79', HALL, 'borderColor: `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 30%, transparent)`,', 'border: `1px solid ${tone}`,', 'red', ['标签的边框色没有来源'], '大厅页确认状态标签的行内边框色换成 border 简写、颜色在模板串的表达式里'),
    R('A80', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: `1px solid color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'green', [], '对照：行内写的是 border 简写、里面带着颜色'),
    R('A81', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ border: "1px solid" }}', 'red', ['行内样式压过变体类'], '大厅「签名」标签带着变体类，行内又写了没颜色的 border 简写（第四位评审者的做法：行内压过变体类）'),
    R('A82', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'borderColor: "var(--success)", border: "1px solid",', 'red', ['标签的边框色没有来源'], '大厅页解密状态标签：没写颜色的 border 简写排在 borderColor 后面，把它盖掉了'),
    # ───── 第四轮评审以后补的规矩（看不见颜色的简写一定生效；可能没有值的项排在后面会清掉前面的边框色）─────
    R('A83', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ border: "none" }}', 'red', ['行内样式压过变体类'], '大厅「签名」标签带着变体类，行内写 border: "none"（边框整个没了）'),
    {'id': 'A84', 'kind': 'multi', 'parts': [('app/(main)/my-bids/[projectId]/opening-hall/page.tsx', 'className="hall-tag hall-tag--sm hall-tag--success ml-1.5"', 'style={{ border: "1px solid" }} className="hall-tag hall-tag--sm hall-tag--success ml-1.5"'), ('app/(main)/my-bids/[projectId]/opening-hall/page.tsx', 'className="hall-tag hall-tag--sm hall-tag--success ml-1.5"', 'style={{ border: "1px solid" }} className="hall-tag hall-tag--sm hall-tag--success ml-1.5"'), ('app/(main)/my-bids/[projectId]/opening-hall/page.tsx', 'className="hall-tag hall-tag--sm hall-tag--success ml-1.5"', 'style={{ border: "1px solid" }} className="hall-tag hall-tag--sm hall-tag--success ml-1.5"')], 'files': ['app/(main)/my-bids/[projectId]/opening-hall/page.tsx'], 'expect': 'red', 'by': ['行内样式压过变体类'], 'why': '大厅三处「与投递一致」标签带着变体类，行内又写了没颜色的 border 简写'},
    R('A85', 'app/(main)/award-letters/page.tsx', '<span className="ann-tag ann-tag--light-success"><Check size={12} strokeWidth={2.5} />已签收</span>', '<span className="ann-tag ann-tag--light-success" style={{ border: "1px solid" }}><Check size={12} strokeWidth={2.5} />已签收</span>', 'red', ['行内样式压过变体类'], '中标通知书页「已签收」标签带着变体类，行内又写了没颜色的 border 简写'),
    R('A86', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: "1px solid var(--success)", borderColor: undefined,', 'red', ['标签的边框色可能没有来源'], '大厅页解密状态标签：带颜色的简写在前、没有值的 borderColor 排在后（挂上去把颜色清掉了）'),
    R('A87', HALL, 'borderColor: `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 30%, transparent)`,', 'border: "1px solid var(--success)", borderColor: record.confirmStatus === "供应商已确认" ? undefined : "var(--warning)",', 'red', ['标签的边框色可能没有来源'], '大厅页确认状态标签：带颜色的简写在前、没有值的那一支是条件的 borderColor 排在后'),
    R('A88', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ border: "1px solid", borderColor: "var(--success)" }}', 'green', [], '对照：看不见颜色的简写后面又写了 borderColor，以后面的为准'),
    R('A89', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ border: "1px solid var(--success)", borderColor: undefined }}', 'green', [], '对照：可能没有值的项排在后面，但标签带着变体类（落回变体类的边框色）'),
    R('A90', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: "1px solid var(--success)", borderWidth: undefined,', 'green', [], '对照：可能没有值的是边框宽度，不影响边框色'),
    # ───── 用例代码：简写里写没写颜色怎么认、按写的顺序怎么算 ─────
    R('H89', TAGTEST, '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return HAS_COLOR.test(expr.text);', '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return true;', 'red', ['简写里没有写颜色的记进看不见颜色'], '用例代码：字符串的值不看写没写颜色'),
    R('H90', TAGTEST, "  if (ts.isTemplateExpression(expr)) return HAS_COLOR.test(expr.head.text + expr.templateSpans.map((span) => span.literal.text).join(''));", '  if (ts.isTemplateExpression(expr)) return true;', 'red', ['边框简写是模板串、颜色在表达式里'], '用例代码：模板串不看字面里写没写颜色'),
    R('H91', TAGTEST, 'const HAS_COLOR = /[#(]/;', 'const HAS_COLOR = /#/;', 'red', ['简写里带着颜色的不记'], '用例代码：括号开头的颜色（var(…)、color-mix(…)）不认'),
    R('H92', TAGTEST, 'const HAS_COLOR = /[#(]/;', 'const HAS_COLOR = /\\(/;', 'red', ['简写里带着颜色（十六进制）'], '用例代码：十六进制的颜色不认'),
    R('H93', TAGTEST, '  if (ts.isConditionalExpression(expr)) return writtenColor(expr.whenTrue) && writtenColor(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return writtenColor(expr.whenTrue);', 'red', ['简写是三元、有一支没带颜色'], '用例代码：三元只看写在前面的一支带没带颜色'),
    R('H94', TAGTEST, '  if (ts.isConditionalExpression(expr)) return writtenColor(expr.whenTrue) && writtenColor(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return writtenColor(expr.whenFalse);', 'red', ['简写是三元、没带颜色的那一支写在前面也算'], '用例代码：三元只看写在后面的一支带没带颜色'),
    R('H95', TAGTEST, '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return writtenColor(expr.expression);\n', '', 'red', ['简写套着括号、as 不碍事'], '用例代码：套着括号、as、非空断言的值不往下看'),
    R('H96', TAGTEST, "    } else if (name === 'border' && !writtenColor(value)) {", '    } else if (false) {', 'red', ['简写里没有写颜色的记进看不见颜色'], '用例代码：border 简写不看写没写颜色'),
    R('H97', TAGTEST, "  for (const p of style.props) {\n    if (p !== 'border' && p !== 'borderColor') continue;", "  for (const p of [...style.props].reverse()) {\n    if (p !== 'border' && p !== 'borderColor') continue;", 'red', ['没写颜色的简写排在 borderColor 后面，把它盖掉了'], '用例代码：按写的顺序倒着算'),
    R('H98', TAGTEST, "    } else if (name === 'border' && !writtenColor(value)) {", "    } else if (name !== 'border' && !writtenColor(value)) {", 'red', ['直接写的对象：列出各项'], '用例代码：写没写颜色不去看 border，反去看别的属性'),
    R('H99', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'void' : 'colour';", 'red', ['边框简写里没有写颜色'], '用例代码：看不见颜色的简写一律当带着颜色'),
    R('H100', TAGTEST, 'const HAS_COLOR = /[#(]/;', 'const HAS_COLOR = /[#(]|none|transparent/;', 'red', ['简写里写的是 none'], '用例代码：简写里写 none、transparent 的当成带着颜色'),
    R('H101', TAGTEST, '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return HAS_COLOR.test(expr.text);', '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return HAS_COLOR.test(expr.text) && !/^var\\(--[\\w-]+\\)$/.test(expr.text);', 'red', ['简写的值整个从 CSS 变量来'], '用例代码：值整个从 CSS 变量来的不按带着颜色算'),
    R('H102', TAGTEST, 'const HAS_COLOR = /[#(]/;', 'const HAS_COLOR = /[#(]|transparent/;', 'red', ['简写里写的是 transparent'], '用例代码：简写里写 transparent 的单独当成带着颜色（和 none 分开证）'),
    R('H103', TAGTEST, "  if (state === 'colour' || (variantBorder && state !== 'plain')) return undefined;", "  if (state === 'colour' || variantBorder) return undefined;", 'red', ['简写里没有写颜色：带着设了色调的变体类也救不回来'], '用例代码：看不见颜色的简写也让变体类救'),
    R('H104', TAGTEST, "  if (state === 'colour' || (variantBorder && state !== 'plain')) return undefined;", "  if (state === 'colour') return undefined;", 'red', ['app/(main)/announcements/[id]/page.tsx 第 274 行：标签的边框色没有来源'], '用例代码：可能没有值的行内边框色不让变体类救（页面用例先红：带着变体类、行内没写边框的标签全被报了）'),
    R('H105', TAGTEST, '    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;', '    return `标签的边框色可能没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;', 'red', ['边框简写里没有写颜色'], '用例代码：看不见颜色的简写报成了「可能」'),
    R('H106', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = false ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", 'red', ['行内边框色是条件、变量'], '用例代码：按顺序算的时候不看值是不是一定有'),
    R('H107', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'plain' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", 'red', ['行内边框色是条件、变量'], '用例代码：可能没有值的项当成看不见颜色的简写（带着变体类也报）'),
    R('H108', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';\n    break;", 'red', ['没写颜色的简写排在 borderColor 后面，把它盖掉了'], '用例代码：只算写在最前面的那一项'),
    R('H109', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? (state === 'colour' ? state : 'void') : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", 'red', ['可能没有值的 borderColor 排在后面：把简写里的颜色清掉了'], '用例代码：可能没有值的项排在后面不清掉前面的颜色'),
    # ───── 用例代码：第四位评审者说没钉住的三处（模板串后一段的字面、非空断言、没有替换的模板串）─────
    R('H110', TAGTEST, "  if (ts.isTemplateExpression(expr)) return HAS_COLOR.test(expr.head.text + expr.templateSpans.map((span) => span.literal.text).join(''));", '  if (ts.isTemplateExpression(expr)) return HAS_COLOR.test(expr.head.text);', 'red', ['简写是模板串、颜色在后一段的字面里'], '用例代码：模板串只看 head、不看各段字面'),
    R('H111', TAGTEST, '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return writtenColor(expr.expression);\n', '  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) return writtenColor(expr.expression);\n', 'red', ['简写套着非空断言、里面带着颜色：不碍事'], '用例代码：写没写颜色不往下看非空断言'),
    R('H112', TAGTEST, '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return HAS_COLOR.test(expr.text);', '  if (ts.isStringLiteral(expr)) return HAS_COLOR.test(expr.text);', 'red', ['简写是没有替换的模板串：和字符串一样看'], '用例代码：没有替换的模板串不走字符串那一支'),
    # ───── 用例代码：三句原因各自指的路（看不见颜色的简写那句不建议带变体类——第四位评审者指出照着做边框还是深色）─────
    R('H115', TAGTEST, '  if (state === \'plain\') {\n    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;\n', '  if (state === \'plain\' && false) {\n    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;\n', 'red', ['看不见颜色的简写：不建议带变体类（带着也没用）'], '用例代码：看不见颜色的简写不单独说，落回「带一个变体类」那句'),
    R('H116', TAGTEST, '    return `标签的边框色可能没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色），或者带一个设了色调的变体类`;', '    return `标签的边框色可能没有来源${whose}——行内边框色的值可能没有（写成条件、变量的，或者是空串）。挂在页面上以后，没有值的项、空串都会被赋成空串，行内边框色就没了——连排在它前面的 border、borderColor 写的颜色一起；没有变体类的边框色就落回基础类，跟着文字色走，就是深色的。值直接写出来（写 borderColor，或者简写里带上颜色）`;', 'red', ['可能没有值的排在后面：建议带变体类（救得回来）'], '用例代码：可能没有值的那句不说带变体类救得回来'),
    R('H117', TAGTEST, '  return `标签的边框色没有来源${whose}——带一个设了色调的变体类，或者在行内样式里写 borderColor。基础类里的 border 简写让边框色跟着文字色走，文字是常规文字色，边框就是深色的`;', '  return `标签的边框色没有来源${whose}——或者在行内样式里写 borderColor。基础类里的 border 简写让边框色跟着文字色走，文字是常规文字色，边框就是深色的`;', 'red', ['行内什么都没写：建议带变体类'], '用例代码：行内什么都没写的那句不建议带变体类'),
    R('H118', TAGTEST, '    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;', '    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor，或者带一个设了色调的变体类`;', 'red', ['看不见颜色的简写：不建议带变体类（带着也没用）'], '用例代码：看不见颜色的简写那句又建议带变体类（第四位评审者指出会带偏人）'),
    R('H119', TAGTEST, '    return `标签的边框色没有来源${whose}——行内写的 border 简写里看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;', '    return `标签的边框色没有来源${whose}——看不见颜色（border: "1px solid"，或者条件里有一支是这样；写 none、transparent 的连边框也没有了）。行内样式压过变体类，边框色跟着文字色走，就是深色的，带着设了色调的变体类也没用。简写里带上颜色，或者去掉这一项、改写 borderColor`;', 'red', ['看不见颜色的简写：说清是行内简写里看不见颜色'], '用例代码：看不见颜色的简写那句不说清是行内简写里看不见颜色'),

    # ───── 用例代码：按写的顺序的另外几个方向、空串算没有值（第五位评审者指出：「可能没有值的状态一出现就不再被后面的项盖掉」原来没有样本红）─────
    R('H120', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    if (state !== 'void') state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", 'red', ['可能没有值的简写排在 borderColor 前面：后面的边框色是来源'], '用例代码：可能没有值的状态一出现就不再被后面的项盖掉（第五位评审者的变异，原来没有样本红）'),
    R('H121', TAGTEST, "  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';", '  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return true;', 'red', ['空串：和没有值一样'], '用例代码：字符串、没有替换的模板串一律当一定有值（空串也算）'),
    R('H122', TAGTEST, "  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';", "  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return ts.isNoSubstitutionTemplateLiteral(expr) || expr.text.trim() !== '';", 'red', ['空的模板串：和没有值一样'], '用例代码：没有替换的模板串不走空串那一支'),
    R('H123', TAGTEST, "  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.trim() !== '';", "  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text !== '';", 'red', ['只有空白的字符串：和没有值一样'], '用例代码：只有空白的字符串当成写着的（React 赋成空串）'),
    R('H124', TAGTEST, '  if (ts.isConditionalExpression(expr)) return alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse);', '  if (ts.isConditionalExpression(expr)) return ts.isStringLiteral(expr.whenTrue) || ts.isStringLiteral(expr.whenFalse) || (alwaysSet(expr.whenTrue) && alwaysSet(expr.whenFalse));', 'red', ['三元：有一支没有值'], '用例代码：三元里有一支是字符串字面量就算一定有值（先红的是排在前面的「三元：有一支没有值」）'),
    R('H125', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? (state === 'plain' ? state : 'void') : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", 'red', ['看不见颜色的简写排在前面、后面是没有值的边框色：以后面的为准'], '用例代码：看不见颜色的简写排在前面时，后面可能没有值的项不算'),
    R('H126', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? (state === 'colour' ? state : 'plain') : 'colour';", 'red', ['没写颜色的简写排在 borderColor 后面，把它盖掉了'], '用例代码：看不见颜色的简写排在后面不盖掉前面的边框色'),
    R('H127', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : (state === 'plain' ? state : 'colour');", 'red', ['borderColor 排在简写后面：盖不掉它'], '用例代码：边框色排在后面不盖掉看不见颜色的简写'),
    R('H128', TAGTEST, "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? 'plain' : 'colour';", "    state = style.unsure.includes(p) ? 'void' : p === 'border' && style.plain.includes(p) ? (state === 'void' ? state : 'plain') : 'colour';", 'red', ['可能没有值的边框色排在前面、后面是看不见颜色的简写：简写一定生效'], '用例代码：看不见颜色的简写排在后面不盖掉前面可能没有值的项'),
    # ───── 页面：行内边框色写空串（第五位评审者的做法：React 把空串赋成空串，挂上去就是深色边框，原来用例不报）─────
    R('A91', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'borderColor: "",', 'red', ['标签的边框色可能没有来源'], '大厅页解密状态标签（没有变体类）的行内边框色写成空串'),
    R('A92', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: undefined, borderColor: "var(--success)",', 'green', [], '对照：可能没有值的简写排在前面、后面是带颜色的 borderColor'),
    R('A93', HALL, 'borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,', 'border: "1px solid var(--success)", borderColor: "",', 'red', ['标签的边框色可能没有来源'], '大厅页解密状态标签：带颜色的简写在前、空串的 borderColor 排在后（挂上去把颜色清掉了）'),
    R('A94', HALL, '<span className="hall-tag hall-tag--sm hall-tag--success gap-1"', '<span className="hall-tag hall-tag--sm hall-tag--success gap-1" style={{ borderColor: "" }}', 'green', [], '对照：空串的行内边框色，但标签带着变体类（落回变体类的边框色）'),
]


def restore(files):
    for rel in files:
        src, dst = os.path.join(PR, rel), os.path.join(MI, rel)
        if os.path.exists(src):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(src, dst)
        elif os.path.exists(dst):
            os.remove(dst)


def run(which):
    r = subprocess.run(['node_modules/.bin/tsx', '--test', TESTS[which]], cwd=f'{BASE}/mirror', capture_output=True, text=True, timeout=240)
    out = r.stdout + r.stderr
    def count(key):
        m = re.search(r'^ℹ %s (\d+)$' % key, out, flags=re.M)
        return int(m.group(1)) if m else -1
    names, first, blocks = [], '', []
    seen = set()
    for block in re.split(r'^test at ', out, flags=re.M)[1:]:
        name = re.search(r'\n✖ (.+?) \([\d.]+ms\)', '\n' + block)
        if not name:
            continue
        msg = re.search(r'AssertionError[^\n]*?: ([^\n]*)', block) or re.search(r'(\w*Error[^\n]*)', block)
        if name.group(1) not in seen:
            seen.add(name.group(1))
            names.append(name.group(1))
            blocks.append(block)
            if not first:
                first = (msg.group(1) if msg else block.strip().split('\n')[-1])[:300]
    return {'tests': count('tests'), 'pass': count('pass'), 'fail': count('fail'), 'red': names, 'first': first, 'blocks': blocks, 'raw_head': out[:400] if count('tests') < 0 else ''}


PARSE_JS = ("const ts=require('typescript'),fs=require('fs');const f=process.argv[1];const t=fs.readFileSync(f,'utf8');"
            "const sf=ts.createSourceFile(f,t,ts.ScriptTarget.Latest,true,f.endsWith('.tsx')?ts.ScriptKind.TSX:ts.ScriptKind.TS);"
            "const bad=sf.parseDiagnostics.filter(d=>d.category===1);"
            "if(bad.length){console.error(bad.slice(0,3).map(d=>(sf.getLineAndCharacterOfPosition(d.start).line+1)+' '+ts.flattenDiagnosticMessageText(d.messageText,' ')).join('；'));process.exit(1)}")


def syntax_errors(rel):
    """改完的源码文件解析不了时回第一处报错；能解析回空串。页面文件有语法错时用例照样全绿（它读的是文本），所以这一关要自己把"""
    probe = subprocess.run(['node', '-e', PARSE_JS, os.path.join(MI, rel)], cwd=os.path.dirname(MI), capture_output=True, text=True)
    return '' if probe.returncode == 0 else (probe.stderr or probe.stdout).strip()[:400]


BASELINE = {k: run(k) for k in TESTS}
for k, b in BASELINE.items():
    assert b['fail'] == 0 and b['tests'] > 0, (k, b)
print('基线：', {k: (b['tests'], b['pass']) for k, b in BASELINE.items()}, flush=True)

results, bad = [], []
t0 = time.time()
for n, m in enumerate(M, 1):
    touched = list(m['files'])
    restore(touched)
    try:
        if m['kind'] == 'replace':
            path = os.path.join(MI, m['files'][0])
            text = open(path, encoding='utf-8').read()
            assert text.count(m['old']) == 1, f"{m['id']}：要替换的原文在这份文件里出现 {text.count(m['old'])} 次（应恰好 1 次）"
            open(path, 'w', encoding='utf-8').write(text.replace(m['old'], m['new']))
        elif m['kind'] == 'multi':
            for rel, old, new in m['parts']:
                path = os.path.join(MI, rel)
                text = open(path, encoding='utf-8').read()
                assert text.count(old) >= 1, f"{m['id']}：要替换的原文不在 {rel} 里"
                open(path, 'w', encoding='utf-8').write(text.replace(old, new, 1))
            path = os.path.join(MI, m['files'][0])
        elif m['kind'] == 'append':
            path = os.path.join(MI, m['files'][0])
            open(path, 'a', encoding='utf-8').write(m['extra'])
        else:
            path = os.path.join(MI, m['files'][0])
            assert not os.path.exists(path), f"{m['id']}：要新建的文件已经存在"
            open(path, 'w', encoding='utf-8').write(m['content'])
        changed = (m['kind'] == 'create') or open(path, 'rb').read() != open(os.path.join(PR, m['files'][0]), 'rb').read()
        assert changed, f"{m['id']}：变异体和原版一样"
        for rel in ([p[0] for p in m['parts']] if m['kind'] == 'multi' else m['files']):
            if rel.endswith(('.ts', '.tsx')):
                err = syntax_errors(rel)
                assert not err, f"{m['id']}：改完的 {rel} 解析不了——{err}"
    except AssertionError as e:
        results.append({'id': m['id'], 'status': '没做成', 'error': str(e), 'why': m['why']})
        bad.append(m['id'])
        restore(touched)
        continue
    runs = {k: run(k) for k in TESTS}
    restore(touched)
    ran_ok = all(runs[k]['tests'] == BASELINE[k]['tests'] for k in TESTS)
    reds = {k: r['red'] for k, r in runs.items() if r['fail'] > 0}
    killed = sum(len(v) for v in reds.values())
    reason = next((r['first'] for r in runs.values() if r['first']), '')
    texts = [t for r in runs.values() for t in r['blocks']]
    by_ok = all(any(key in t for t in texts) for key in m['by'])
    if not ran_ok:
        status = '没跑成'
    elif m['expect'] == 'red':
        status = '抓住' if killed and by_ok else ('红的原因不对' if killed else '存活')
    else:
        status = '照旧绿' if killed == 0 else '对照变红'
    row = {'id': m['id'], 'expect': m['expect'], 'status': status, 'red': {k: v for k, v in reds.items() if v}, 'reason': reason, 'why': m['why']}
    results.append(row)
    if status not in ('抓住', '照旧绿'):
        bad.append(m['id'])
    print(f"[{n:02d}/{len(M)}] {m['id']} {status}  红的用例 {killed} 条｜{m['why']}", flush=True)

json.dump({'baseline': {k: {x: b[x] for x in ('tests', 'pass', 'fail')} for k, b in BASELINE.items()}, 'results': results, 'bad': bad, 'seconds': round(time.time() - t0, 1)}, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(f'\n变异体 {len(M)} 个；期望红 {sum(1 for m in M if m["expect"] == "red")}、期望绿（对照）{sum(1 for m in M if m["expect"] == "green")}；不合格 {len(bad)} 个：{bad}；用时 {round(time.time() - t0, 1)} 秒')
# 收尾核对：镜像已恢复成和干净副本一样
diff = subprocess.run(['diff', '-rq', PR, MI], capture_output=True, text=True).stdout.strip()
print('镜像恢复后与干净副本的差别：', diff or '无')
