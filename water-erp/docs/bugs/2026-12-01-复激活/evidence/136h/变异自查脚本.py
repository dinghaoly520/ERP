#!/usr/bin/env python3
"""136h 变异自查：在 /tmp 镜像里逐个改坏源码，看 number-input-step 这一份用例抓不抓得住。

只动 /tmp/136h-mut 下的副本（从工作区整份拷贝 src，node_modules 是指到工作区的链接——拆的时候先删链接本身）。
每个变异体跑一遍这份用例，记录挂掉的用例、错误的类型和原因。

变异体五项：(编号, 改动, 原文, 改成, 指望)
  · 改动是一个文件（原文、改成是字符串，改一处；原文必须恰好出现一次）——也可以是一张清单
    [(文件, 原文, 改成), …]（几处一起改，用在双变异体上）；
  · 原文写成 APPEND：往文件末尾追加；文件不存在：新建；
  · 指望 = 一张清单 [(用例名片段, 错误类型, 原因片段), …]：这些用例必须挂，错误的类型对得上，原因里有那个片段，
    才算「被守住」——挂了但原因不对不算；
  · 指望 = 等价：按设计不该挂（改写法不改行为）——挂了算误报。双变异体也放这里：把用例里的一条断言弄瞎、
    同时做上面一个源码改动，用例应当全过——说明那个改动正是被这条断言抓住的。

2026-12-04 用例改成从 TypeScript 的语法树上取属性（原来是手写扫描）以后，「改坏用例」的两组（S、D）按新用例重写；
改坏源码的几组（M、E、Q、O、W、N）沿用，按新的判法改了指望的有 W08、W12、W13、O20–O22，新加 W21–W51。

2026-12-04 第二次：用例把包装件、辅助函数内部那个 <input> 写明的属性并进调用处一起算了（自查：只看调用处的话，
内部写死 type="number"、调用处没写步长的会被当成文本框放过），另加了改名导入、导出的辅助函数、不止一个展开属性、
改了名导入的 createElement / jsx-runtime 几处检查。
S46–S69、W54–W64、D01/D06（换过内容）、D27–D30、D32–D37、D40–D46 是这一次的；按新用例改了原文或指望的有 S03、S12、S16、S18、S19、
S22、W16、W40、D13、D16、D20、D21、D23；D25 撤了（那一处现在由「内部写死 type」的样本先拦下，见 S22）；BINDING（按文本找 function 标签名( 的那段断言）已并进用例的 wrapperInner，D06 换成弄瞎那一处检查。
开工前先核对：每个改坏用例的原文、每个删掉的样本行，在用例里都得恰好出现一次。

2026-12-04 第三次（验收时用户裁定两项）：①去掉报价框的箭头微调——步进按钮靠样式 .b-inp-no-spin 藏掉、上下键由 ignoreStepKeys 拦下，
用例加了第三条（提交页报价框不出步进按钮），V 组改坏提交页、样式表、ignore-step-keys，D50–D56 把第三条的断言各弄瞎一次；
②第五轮评审 B4、C1——辅助函数实参里展开的对象字面量也拆开算（visibleProps），按文件比数目只比留空的登记，样本那条用例自带登记表、
不再跟真实登记表纠缠：S70–S87 改坏用例（S87：只删真实登记里 SpInput 那一条，样本那条用例不红），W65／W66 在真实注册页上验 B4，D60／D62／D63 是双变异体；
按新判法改了原文或指望的有 S13、S15、S21、S50、S52、D02、D13、D19、D20、D21、D43、W05、W20。原样对照从 5 条变 6 条。

2026-12-04 第四次（第六轮评审后）：①报价框那条用例（K）改从语法树读属性、运行时引入和同名标识符计数，样式表改用 cssDeclarations 按规则看（注释写在哪儿都算、跳过条件块、同名属性后者覆盖、别的规则不许再动 appearance），X 组 26 个复现评审给出的写法；②样本那条用例挂 t.after 跑完还原登记表与缓存，末尾加第 7 条哨兵用例（C）守还原；③按文件比数目只数 type 由调用方给的辅助函数（typeFromCallerInner），避免「展开后面自己写了 type」的辅助函数误报「比登记的多」；④更新 D50–D55 与 T_CACHE_SIG／T_INSIDE／V07，新增 V07b–d、D52b–d、D55b、D64、S88–S109（含第七轮复审补齐的 X17–X19、S97b、S107–S109）。原样对照从 6 条变 7 条。

用法：python3 -I -B 变异自查脚本.py [编号前缀...]
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys

WORKSPACE_APP = pathlib.Path("/home/asus/桌面/ERP/water-erp/apps/supplier-portal-next")
ROOT = pathlib.Path("/tmp/136h-mut")
assert str(ROOT) == "/tmp/136h-mut" and (WORKSPACE_APP / "src" / "lib").is_dir()
PRISTINE, WORK = ROOT / "pristine", ROOT / "work"
TEST = "src/lib/__tests__/number-input-step.test.ts"

SUBMIT = "src/app/(main)/bids/[id]/submit/page.tsx"
QUOTE = "src/app/(main)/bids/[id]/round-quote/page.tsx"
UI = "src/components/ui.tsx"
LOGIN = "src/app/login/page.tsx"
PASSWORD = "src/components/auth/password-reset-request-dialog.tsx"
REGISTER = "src/app/register/page.tsx"
REGISTER_TMP = "src/app/register-temporary/page.tsx"
PROBE = "src/components/__probe-number.tsx"
PROBE_WRAP = "src/components/__probe-wrap.tsx"
PROBE_TRAILING = "src/components/__probe-trailing.tsx"

T1 = "提交页投标报价框的步长是 0.0001"
T2 = "多轮报价页报价框的步长是 0.01"
T3 = "门户里每个数字输入框都写明步长"
T4 = "取输入框属性的那几个函数"
R = "判不了的输入框都登记了"
C = "样本那条用例跑完不留下东西"
A = "AssertionError"  # 断言挂的
E = "Error"  # 用例自己读不懂源码、主动报错
TE = "TypeError"  # 改坏以后用例自己崩了（读 undefined 的属性）
等价 = "等价"
APPEND = "<<追加到文件末尾>>"
N_TESTS = 7  # 这份用例的条数：原样对照、等价变异体都要跑完这么多条


def probe(jsx):
    """新建一个源码文件，里面是一个返回这个 JSX 的组件"""
    return "export const P = () => (\n  " + jsx + "\n);\n"


# ── 改坏源码用的几段原文 ──
SUBMIT_STEP = '                            step="0.0001"\n'
QUOTE_STEP = "                          step={0.01}\n"
SP_INPUT = '<input className={cn("neu-input", className)} {...rest} />'
SP_INPUT_FIXED_A = '<input type="text" className={cn("neu-input", className)} {...rest} />'
SP_INPUT_FIXED_B = '<input className={cn("neu-input", className)} {...rest} type="text" />'
SECOND_SPREAD = "\nexport const I = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\n"
NEW_SPREAD = "export const W = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\n"
REG_INP = '"营业执照上的企业全称", { onBlur: checkNameForCorrection }'
REG_INP_NUMBER = '"营业执照上的企业全称", { type: "number", onBlur: checkNameForCorrection }'
REG_INP_VAR = '"营业执照上的企业全称", extraAttr'
REG_INP_SPREAD = '"营业执照上的企业全称", { ...extraAttr }'
REG_INP_STEP_FIRST = '"营业执照上的企业全称", { step: 0.5, ...extraAttr, type: "number" }'
REG_HELPER_INPUT = 'onChange={(e) => set(e.target.value)} {...extra} />'
REG_HELPER_NOT_PARAM = 'onChange={(e) => set(e.target.value)} {...props.row} />'
REG_EXTRA_SPREAD = '\nconst __x = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\nconst __y = __x({ placeholder: "提示" });\n'  # 多出一个「属性整个展开」的 <input>，所在的函数有函数调用、没导出（辅助函数那一头的几道检查放得过）
# 包装件、辅助函数内部那个 <input> 写死了 type="number"（调用处没写步长的要报出来）；辅助函数被导出；改名导入
REG_HELPER_TYPED = 'onChange={(e) => set(e.target.value)} type="number" {...extra} />'
SP_INPUT_NUMBER = '<input type="number" className={cn("neu-input", className)} {...rest} />'
SP_INPUT_INLINE_NUMBER = '<input {...{ type: "number" }} className={cn("neu-input", className)} {...rest} />'
SP_INPUT_TWO_SPREADS = '<input {...base} className={cn("neu-input", className)} {...rest} />'
REG_EXPORT = "export const inp = (v: string, set, setKey, ph: string,"
REG_EXPORT_OFF = "const inp = (v: string, set: (s: string) => void, ph: string,"
TMP_EXPORT = "export const inp = (v: string, setKey: (s: string) => void, ph: string,"
TMP_EXPORT_OFF = "const inp = (v: string, setKey: (s: string) => void, ph: string,"
PASSWORD_IMPORT = 'import { SpButton, SpDialog, SpInput } from "@/components/ui";'
PASSWORD_IMPORT_ALIAS = 'import { SpButton, SpDialog, SpInput as SpTextInput } from "@/components/ui";'
PASSWORD_ALIAS_USE = '            <SpInput\n              className="mt-1 w-full"\n              value={form.applicantName}'
PASSWORD_ALIAS_USE_NUMBER = '            <SpTextInput\n              className="mt-1 w-full"\n              type="number"\n              value={form.applicantName}'
REG_DYN_TRAILING = "\nexport const k = (p: string, kind: string) => <input type={kind} {...p} />;\n"
REG_INP_AS_COMPONENT = "\nexport const __u = () => <inp value={basic.name} />;\n"
TMP_UNCALLED_HELPER = "\nexport const __n = (v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) => <input value={v} {...extra} />;\n"
TMP_INP = '<input className="reg-inp" value={v} placeholder={ph} onChange={(e) => setKey(e.target.value)} {...extra} />'
TMP_INP_TEXT = '<input type="text" className="reg-inp" value={v} placeholder={ph} onChange={(e) => setKey(e.target.value)} />'
TMP_CALL = '"18 位代码，注册后与公司名称均可用于登录", { maxLength: 18,'
TMP_CALL_NUMBER = '"18 位代码，注册后与公司名称均可用于登录", { type: "number", maxLength: 18,'

# ── 改坏用例用的几行（原文、改坏） ──
T_DIAG = "  if (bad) {\n"
T_DIAG_OFF = "  if (bad && false) {\n"
T_REPORT = "reportDiagnostics: true"
T_REPORT_OFF = "reportDiagnostics: false"
T_KIND = r"const kind = /\.(tsx|jsx)$/.test(source.file) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(source.file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;"
T_KIND_OFF = "const kind = ts.ScriptKind.TS;"
T_PAREN = "if (ts.isParenthesizedExpression(e)) return literalsOf(e.expression);"
T_PAREN_OFF = "if (false) return literalsOf(e.expression);"
T_COND = "return yes && no ? [...yes, ...no] : null;"
T_COND_NO_ELSE = "return yes && no ? [...yes] : null;"
T_COND_NO_THEN = "return yes && no ? [...no] : null;"
T_COND_ANY = "return [...(yes ?? []), ...(no ?? [])];"
T_OBJKEY = "const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name) ? p.name.text : null;"
T_OBJKEY_OFF = "const name = ts.isIdentifier(p.name) ? p.name.text : null;"
T_EMPTY_EXPR = 'init.expression ? exprAttr(init.expression, at, sf) : { kind: "expr", text: "", at, literals: null }'
T_EMPTY_EXPR_OFF = 'init.expression ? exprAttr(init.expression, at, sf) : { kind: "string", text: "", at }'
T_ELEM_VALUE = 'return [p.name.getText(sf), { kind: "expr", text: init.getText(sf), at, literals: null }];'
T_ELEM_VALUE_OFF = 'return [p.name.getText(sf), { kind: "string", text: "", at }];'
T_LAST_WINS = "if (got) attrs.set(got[0], got[1]);"
T_LAST_WINS_OFF = "if (got) attrs.set(got[0], attrs.get(got[0]) ?? got[1]);"
T_SPREAD_POS = "    else spreads.push(at);\n"
T_SPREAD_POS_OFF = "    else void 0;\n"
T_WRAPPER_SCAN = 'if (tag === "input" || wrapperTags().includes(tag)) {'
T_WRAPPER_SCAN_OFF = 'if (tag === "input") {'
T_INLINE_OBJ = "ts.isJsxSpreadAttribute(p) && ts.isObjectLiteralExpression(p.expression)"
T_INLINE_OBJ_OFF = "false"
T_HELPER_SCAN = 'function fromHelperCalls(source: Source): InputTag[] {\n  if (!blankRegistered(source.file)) return [];'  # 同一行在 blankHelperInners 里也有，带上函数头才唯一
T_HELPER_SCAN_OFF = 'function fromHelperCalls(source: Source): InputTag[] {\n  if (true) return [];'
T_PARAM_AT = "paramAt: fn ? fn.parameters.findIndex((p) => p.name.getText(sf) === spreads[0]) : -1"
T_PARAM_AT_OFF = "paramAt: fn ? fn.parameters.length - 1 : -1"
T_PARAM_MUST = "if (paramAt < 0 || !name) {"
T_PARAM_MUST_OFF = "if (false) {"
T_CALL_NAME = 'if (call.expression.getText(sf) !== inner.name) continue;'
T_CALL_NAME_OFF = "if (false) continue;"
T_NO_ARG = "      const arg = call.arguments[inner.paramAt];\n"
T_NO_ARG_OFF = "      const arg = call.arguments[inner.paramAt];\n      if (!arg) continue;\n"
T_OBJ_ARG = "if (!ts.isObjectLiteralExpression(arg)) {"
T_OBJ_ARG_OFF = "if (false) {"
T_HELPER_USED = "if (asComponent || !calls.some((c) => c.expression.getText(sf) === name)) {"
T_HELPER_USED_OFF = "if (false) {"
T_DYN_CONTINUE = "        // 登记担保的是这一个输入框；排在 type 后面的展开属性也一并算在内（登记的那一处内部就是这样写的）\n        continue;\n"
T_DYN_CONTINUE_OFF = "        // 登记担保的是这一个输入框；排在 type 后面的展开属性也一并算在内（登记的那一处内部就是这样写的）\n"  # 登记过的动态 type 不让路，接着往下判
T_AFTER_TYPE = "return tag.spreads.some((at) => at > type.at);"
T_AFTER_TYPE_OFF = "return type.at === -1 && tag.spreads.length > 0;"
T_AFTER_TYPE_REV = "return tag.spreads.some((at) => at < type.at);"
T_CASE = 's.toLowerCase() === "number";'
T_CASE_OFF = 's === "number";'
T_UNDEF = 'if (value === "undefined" || value === "null") return "";'
T_UNDEF_OFF = 'if (false) return "";'
T_ANY = 'if (/^any$/i.test(value)) return "any";'
T_ANY_OFF = r'if (/^\s*any\s*$/i.test(value)) return "any";'
T_NUM = r"/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i"
T_NUM_SPACES = r"/^\s*-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i"
T_NUM_NO_EXP = r"/^-?(?:\d+\.?\d*|\.\d+)$/i"
T_NUM_NO_DOT5 = r"/^-?(?:\d+\.?\d*)(?:e[+-]?\d+)?$/i"
T_POS = 'return n > 0 ? String(n) : "";'
T_POS_ZERO = 'return n >= 0 ? String(n) : "";'
T_POS_NEG = "return String(n);"
T_STR_STEP = 'if (step.kind === "string") return "";'
T_STR_STEP_OFF = 'if (false) return "";'
T_EXPR_THROW = 'throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的步长写在花括号里、这里看不出是多少（step={${value}}）：写成字面 step={0.01} 或 step="0.01"，用例才认得`);'
T_EXPR_THROW_OFF = "return value;"
T_DYN_REG = "if (!known) {"
T_DYN_REG_OFF = "if (false) {"
T_WRAP_THROW = 'if (tag.tag !== "input") {'
T_WRAP_THROW_OFF = "if (false) {"
T_RAW_REG = "if (!allowed.has(tag.pos)) {"
T_RAW_REG_OFF = "if (false) {"
T_RAW_REG_FILE = "if (!TYPE_FROM_CALLER.some(([file]) => file === tag.file)) {"
T_IS_NUMBER = 'const isNumber = type.kind === "string" ? isNumberType(type.text) : type.kind === "expr" ? (type.literals as string[]).some(isNumberType) : false;'
T_IS_NUMBER_OFF = "const isNumber = true;"
T_IS_NUMBER_FIRST = 'const isNumber = type.kind === "string" ? isNumberType(type.text) : type.kind === "expr" ? (type.literals as string[])[0] === "number" : false;'
T_STEP_OVERRIDE = "if (tag.spreads.some((at) => at > step.at)) {"
T_STEP_OVERRIDE_OFF = "if (false) {"
T_STEP_OVERRIDE_REV = "if (tag.spreads.some((at) => at < step.at)) {"
T_CREATE = 'if (bare === "createElement" || bare === "jsx" || bare === "jsxs") {'
T_CREATE_OFF = "if (false) {"
T_CALLEE = 'ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ""'
T_CALLEE_OFF = 'ts.isIdentifier(callee) ? callee.text : ""'
T_CREATE_RULE = "if (isInput || (!dom && !isInput && !(first && ts.isStringLiteral(first)))) out.push("
T_CREATE_RULE_OFF = "if (isInput) out.push("
T_DOM = "const dom = ts.isPropertyAccessExpression(callee) && "
T_DOM_OFF = "const dom = false && "
# 「判不了的输入框都登记了」那条里的几处断言
NOT_REG = "const notRegistered = Object.keys(inside).filter((f) => inside[f] > (registered[f] || 0));"
NOT_REG_OFF = "const notRegistered: string[] = [];"
NO_LONGER = "const noLonger = Object.keys(registered).filter((f) => registered[f] > (inside[f] || 0));"
NO_LONGER_OFF = "const noLonger: string[] = [];"
PROOF = '      proof.test(source?.src ?? ""),\n'
PROOF_OFF = '      true,\n'
ONLY_ONE = "assert.equal(\n      same.length,\n      1,\n      same.length > 1"
ONLY_ONE_OFF = "assert.ok(\n      same.length >= 1,\n      1,\n      same.length > 1"
# 包装件内部那一个：找不到、不止一个展开属性的要报错；改名导入的包装件
T_WRAP_FOUND = "if (!entry || !source || found.length !== 1) {"
T_WRAP_FOUND_OFF = "if (false) {"
T_WRAP_SPREADS = "if (found[0].spreads.length > 1) {"
T_WRAP_SPREADS_OFF = "if (false) {"
T_ALIAS = "const tag = wrapperAliases(source).get(written) ?? written;"
T_ALIAS_OFF = "const tag = written;"
T_ALIAS_PROP = "if (e.propertyName && wrapperTags().includes(e.propertyName.text)) out.set(e.name.text, e.propertyName.text);"
T_ALIAS_PROP_OFF = "if (e.propertyName && wrapperTags().includes(e.name.text)) out.set(e.name.text, e.propertyName.text);"
# 内部写死的属性并进调用处算（merged）：包装件这一路不并；展开之前写的、之后写的有一头不并；调用处排到最后（盖掉内部展开之后写的）
T_WRAP_INNER = "merged(inner, innerSf, { props, sf })"
T_WRAP_INNER_OFF = "merged({ ...inner, before: [], after: [] }, innerSf, { props, sf })"
T_BEFORE = "const groups: Group[] = [{ props: inner.before, sf }];"
T_BEFORE_OFF = "const groups: Group[] = [{ props: [], sf }];"
T_AFTER = "  groups.push({ props: inner.after, sf });\n  return groups;"
T_AFTER_OFF = "  void inner.after;\n  return groups;"
T_MERGE_ORDER = "  if (callSite) groups.push(callSite);\n  groups.push({ props: inner.after, sf });\n"
T_MERGE_ORDER_OFF = "  groups.push({ props: inner.after, sf });\n  if (callSite) groups.push(callSite);\n"
T_NO_CALLSITE = "callSite = { props: visibleProps(arg.properties), sf };"
T_NO_CALLSITE_OFF = "callSite = { props: [], sf };"
# 内部那个 <input> 自己的属性怎么读
T_INNER_INLINE = "if (ts.isObjectLiteralExpression(p.expression)) (seenSpread ? after : before).push(...p.expression.properties);"
T_INNER_INLINE_OFF = "if (ts.isObjectLiteralExpression(p.expression)) void p;"
T_INNER_LITERAL = "} else (seenSpread ? after : before).push(p);"
T_INNER_LITERAL_OFF = "} else after.push(p);"
T_INNER_NAME = 'fn && fn.name ? fn.name.getText(sf) : fn && fn.parent && ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText(sf) : ""'
T_INNER_NAME_OFF = '""'
T_KNOWN = "  known.set(source.file, source);\n"
T_KNOWN_OFF = "  void 0;\n"
T_CACHE_SIG = r'const key = `${source.file}\n${source.raw}\0${registrySig}\0${wrapperSig}`;'
T_CACHE_SIG_OFF = r'const key = `${source.file}\n${source.raw}`;'
# 辅助函数：不止一个展开属性、被导出的要报错；导出的名字几种写法各认一种
T_HELPER_SPREADS = "if (spreads.length > 1) {\n      throw new Error(`${source.file}:${line}：<input> 不止一个展开属性（"
T_HELPER_SPREADS_OFF = "if (false) {\n      throw new Error(`${source.file}:${line}：<input> 不止一个展开属性（"
T_EXPORTED = "if (exported.has(name)) {"
T_EXPORTED_OFF = "if (false) {"
T_EXPORTED_ALL = "const isExported = (node: ts.Node) => ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some("
T_EXPORTED_ALL_OFF = "const isExported = (node: ts.Node) => ts.canHaveModifiers(node) && true || !!ts.getModifiers(node)?.some("
# 导出的名字只看文件最外层（函数体里的 export 不认）
T_EXPORT_DEPTH = '    if (isExported(node) && ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);\n    ts.forEachChild(node, visit);\n  };\n  visit(sf);\n'
T_EXPORT_DEPTH_OFF = '    if (isExported(node) && ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);\n    void 0;\n  };\n  for (const st of sf.statements) visit(st);\n'
T_EXPORT_FUNC = "if (isExported(node) && ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);"
T_EXPORT_FUNC_OFF = "if (false) names.add(st.name.text);"
T_EXPORT_LIST = "if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) for ("
T_EXPORT_LIST_OFF = "if (false) for ("
T_EXPORT_DEFAULT = "if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) names.add(st.expression.text);"
T_EXPORT_DEFAULT_OFF = "if (false) names.add(st.expression.text);"
# 不经 JSX 的检查：改了名导入的（从 react 引 createElement、从 react/jsx-runtime 引东西）连 import 一起认
T_JSX_IMPORT = '/jsx(-dev)?-runtime$/.test(node.moduleSpecifier.text) || imported.some'
T_JSX_IMPORT_OFF = '/jsx(-dev)?-NEVER$/.test(node.moduleSpecifier.text) || imported.some'
T_ALIAS_CREATE = 'imported.some((e) => (e.propertyName ?? e.name).text === "createElement")'
T_ALIAS_CREATE_OFF = 'imported.some((e) => (e.propertyName ?? e.name).text === "NEVER")'
# 不经 JSX 的检查：改了名导入的（从 react 引 createElement、从 react/jsx-runtime 引东西）连 import 一起认
T_JSX_IMPORT = '/jsx(-dev)?-runtime$/.test(node.moduleSpecifier.text) || imported.some'
T_JSX_IMPORT_OFF = '/jsx(-dev)?-NEVER$/.test(node.moduleSpecifier.text) || imported.some'
T_ALIAS_CREATE = 'imported.some((e) => (e.propertyName ?? e.name).text === "createElement")'
T_ALIAS_CREATE_OFF = 'imported.some((e) => (e.propertyName ?? e.name).text === "NEVER")'
# 用例里的样本行和期望（双变异体用：删掉样本行、或者把期望改了，看改坏的那一处是不是正被这一行拦着）
T4_INLINE_SAMPLE = '''        '<input {...{ type: "number", step: 0.5 }} />',\n'''
T4_TEXT_INLINE_SAMPLE = '''        '<input type="text" {...{ className: "x" }} />',\n'''
T4_CASE_SAMPLE = '''        '<input type="Number" step={0.5} />',\n'''
T4_RAW_EXPECT = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "21:0.5", "23:0.5", "25:"],' + "\n"
T4_RAW_EXPECT_NO21_22 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "21:0.5", "23:"],' + "\n"  # 第 21、22 行都删了，后面的提前两行
T4_RAW_EXPECT_NO20 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "22:0.5", "24:"],' + "\n"  # 删掉第 20 行以后，后面的提前一行
T4_WRAP_EXPECT = '    ["app/other/page.tsx:2:", "components/ui.tsx:4:", "components/ui.tsx:5:0.5"],\n'
T4_WRAP_NO_ALIAS = '    ["components/ui.tsx:4:", "components/ui.tsx:5:0.5"],\n'  # 改名导入的不认了：调用处那一行没了
T4_HELPER_EXPECT = '    ["6:", "7:0.5", "9:0.5"],\n'
T4_TYPED_WRAP_EXPECT = '    ["4:", "5:0.25"],\n'
T4_INLINE_WRAP_EXPECT = '    [[], ["1:"]],\n'
T4_INLINE_WRAP_NONE = '    [[], []],\n'
T4_TYPED_HELPER_EXPECT = '    ["9:0.5", "4:", "5:", "6:0.5", "11:0.5", "12:0.5", "13:0.5"],\n'
T4_TYPED_HELPER_RAW = '    ["9:0.5"],\n'  # 辅助函数那一路整个不查：只剩内部那一个自己（第 9 行）
T4_TYPED_HELPER_NO_NUM = '    ["9:0.5", "11:0.5", "12:0.5", "13:0.5"],\n'  # 展开之前写的不算：num 的三个调用都不是数字输入框了
T4_TYPED_HELPER_NO_PCT = '    ["9:0.5", "4:", "5:", "6:0.5"],\n'  # 展开之后写的不算：pct 的三个调用没了
T4_TYPED_HELPER_STEP1 = '    ["9:0.5", "4:", "5:", "6:0.5", "11:0.5", "12:1"],\n'  # 调用处排到最后：盖掉了内部展开之后写的步长和 type
T4_EMPTY_EXPECT = "    [],\n"
T4_PAREN_A = '''        '<input type={(a ? "text" : "password")} />',\n'''
T4_PAREN_B = '''        '<input type={(mode === "num" ? "number" : "text")} step={0.25} />',\n'''
T4_PAREN_C = '''        '<input type={("a)")} />',\n'''  # 括号里包的是一个字面
T4_DYN_EXPECT = '''    ["2:0.5", "3:0.01", "5:0.25", "7:0.5"],\n'''
T4_DYN_EXPECT_NO5 = '''    ["2:0.5", "3:0.01", "5:0.5"],\n'''  # 删掉第 4、5 行以后，第 7 行成了第 5 行
T4_CREATE_EXPECT = '    ["b.tsx:1", "c.tsx:1", "d.tsx:1", "e.tsx:1", "f.tsx:1"],\n'
T4_CREATE_NO_RUNTIME = '    ["b.tsx:1", "c.tsx:1", "d.tsx:1", "f.tsx:1"],\n'  # jsx-runtime 的 import 不认了：e.tsx 那一行没了
T4_CREATE_NO_ALIAS = '    ["b.tsx:1", "c.tsx:1", "d.tsx:1", "e.tsx:1"],\n'  # 改名导入的 createElement 不认了：f.tsx 那一行没了
T4_CREATE_IMPORT_ONLY = '    ["e.tsx:1", "f.tsx:1"],\n'  # 按函数名查的那一段去掉了：只剩两行 import
T1_STEP = '    price[0].step,\n    "0.0001",\n'
T1_STEP_BLIND = '    price[0].step,\n    price[0].step,\n'
T2_BLIND = 'assert.equal(price[0].step, "0.01",'
T2_BLIND_OFF = 'assert.equal(price[0].step, price[0].step, "0.01",'
T3_MISSING = "    missing,\n    [],\n"
T3_MISSING_OFF = "    [],\n    [],\n"
# 「判不了的」样本里的各行（原文；删掉整行用）
# 「判不了的」样本里的各行（原文；删掉整行用）——2026-12-04 第二次按「只在这一行出现的片段」从用例里抄的，一个字没手改
U = {
    "没写 type、只带展开属性": r'''    ["样本.tsx", "<input {...props} />;", /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "展开属性排在 type 后面的文本框": r'''    ["样本.tsx", '<input type="text" {...props} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "夹在两个展开属性中间": r'''    ["样本.tsx", '<input {...a} type="number" step={0.5} {...b} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "展开属性排在 type 后面的数字框": r'''    ["样本.tsx", '<input type="number" step={0.5} {...rest} />;', /样本\.tsx:1：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "步长写在展开属性前面": r'''    ["样本.tsx", '<input step="0.01" {...rest} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],''' + "\n",
    "没写步长、后面跟展开属性": r'''    ["样本.tsx", '<input {...a} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],''' + "\n",
    "包装件上的动态 type 带展开属性": r'''    ["components/ui.tsx", `${wrapper}\n<SpInput type={kind} {...p} />;`, /components\/ui\.tsx:8：<SpInput> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "登记页里没人调用的组件": r'''    ["app/register/page.tsx", "const k = (p: string, kind: string) => <input type={kind} {...p} />;", /app\/register\/page\.tsx:1：k .*没有对它的函数调用.*TYPE_FROM_CALLER/],''' + "\n",
    "辅助函数被当组件写": r'''    ["app/register/page.tsx", `${helper}\nconst v = <inp value={basic.name} />;`, /app\/register\/page\.tsx:2：inp .*把它当组件写在 JSX 里.*TYPE_FROM_CALLER/],''' + "\n",
    "辅助函数没人调用": r'''    ["app/register/page.tsx", 'const inp = (v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) => <input value={v} {...extra} />;', /app\/register\/page\.tsx:1：inp .*没有对它的函数调用.*TYPE_FROM_CALLER/],''' + "\n",
    "包装件上的动态 type": r'''    ["components/ui.tsx", `${wrapper}\n<SpInput type={kind} />;`, /components\/ui\.tsx:8：<SpInput> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "包装件属性整个展开": r'''    ["components/ui.tsx", `${wrapper}\n<SpInput {...props} />;`, /components\/ui\.tsx:8：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "包装件展开属性在 type 后": r'''    ["components/ui.tsx", `${wrapper}\n<SpInput type="text" {...props} />;`, /components\/ui\.tsx:8：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "登记文件里未登记的展开属性": r'''    ["components/ui.tsx", `${wrapper}\n<input type="text" {...rest} />;`, /components\/ui\.tsx:8：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "包装件改固定type被未登记包装件顶替": r'''    [
      "components/ui.tsx",
      'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...rest} type="text" />;\n}\nexport const SpNum = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="number" {...props} />;',
      /components\/ui\.tsx:4：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/,
    ],''' + "\n",
    "辅助函数调用处的动态 type": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { type: props.kind });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的 type 是动态值（props\.kind）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "辅助函数参数不是对象字面量": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", extra);`, /app\/register\/page\.tsx:11：inp\(…\) 的第 4 个参数不是对象字面量（extra）/],''' + "\n",
    "辅助函数调用处的展开属性": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { ...extra });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "辅助函数展开的不是参数": r'''    ["app/register/page.tsx", 'const inp = (v, set, ph) => (\n  <input className="reg-inp" {...props.row} />\n);', /app\/register\/page\.tsx:2：<input> 的属性是展开传进来的（\{\.\.\.props\.row\}）.*展开的不是所在函数的参数/],''' + "\n",
    "辅助函数展开两个参数": r'''    ["app/register/page.tsx", "const two = (v: string, a: object, extra: object) => (\n  <input value={v} {...a} {...extra} />\n);", /app\/register\/page\.tsx:2：<input> 不止一个展开属性（\{\.\.\.a\}、\{\.\.\.extra\}）.*只展开一个参数/],''' + "\n",
    "辅助函数被导出": r'''    ["app/register/page.tsx", `export ${helper}`, /app\/register\/page\.tsx:2：inp 被导出了.*别的文件里对它的调用这里查不到/],''' + "\n",
    "辅助函数经导出清单导出": r'''    ["app/register/page.tsx", `${helper}\nexport { inp as field };`, /app\/register\/page\.tsx:2：inp 被导出了/],''' + "\n",
    "辅助函数默认导出": r'''    ["app/register/page.tsx", `${helper}\nexport default inp;`, /app\/register\/page\.tsx:2：inp 被导出了/],''' + "\n",
    "辅助函数声明导出": r'''    ["app/register/page.tsx", 'export function inp(v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input value={v} {...extra} />;\n}\nconst a = inp(basic.name, { maxLength: 18 });', /app\/register\/page\.tsx:2：inp 被导出了/],''' + "\n",
    "函数体里的 export": r'''    ["app/register/page.tsx", 'export function Page() {\n  export const inp = (v: string, extra: object) => <input value={v} {...extra} />;\n  return inp(basic.name, { maxLength: 18 });\n}', /app\/register\/page\.tsx:2：inp 被导出了/],''' + "\n",
    "包装件内部找不到": r'''    ["components/ui.tsx", '<SpInput type="number" />;', /登记的包装件 SpInput（components\/ui\.tsx；.*）内部找不到/],''' + "\n",
    "包装件内部两个展开属性": r'''    ["components/ui.tsx", 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...base} {...rest} />;\n}\n<SpInput />;', /components\/ui\.tsx:2：SpInput 内部的 <input> 不止一个展开属性（\{\.\.\.base\}、\{\.\.\.rest\}）/],''' + "\n",
    "包装件内部写死 type 后跟展开属性": r'''    ["components/ui.tsx", `${typedWrapper}\n<SpInput {...p} />;`, /components\/ui\.tsx:7：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "辅助函数内部写死 type 后跟展开属性": r'''    ["app/register/page.tsx", `${typedHelper}\nconst h = num(form.amount, setAmount, { ...p });`, /app\/register\/page\.tsx:14：<num\(…\)> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "语法不对的样本": r'''    ["样本.tsx", '<input placeholder="a\\">b" type="number" />;', /读不懂 样本\.tsx:1：语法不对/],''' + "\n",
    "样本·动态 type·变量": r'''    ["样本.tsx", "<input type={kind} />;", /样本\.tsx:1：<input> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "样本·动态 type·三元": r'''    ["样本.tsx", '<input type={mode ? kind : "text"} />;', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "样本·动态 type·as const": r'''    ["样本.tsx", '<input type={"number" as const} />;', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "样本·动态 type·空花括号": r'''    ["样本.tsx", "<input type={} />;", /样本\.tsx:1：<input> 的 type 是动态值（）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "样本·动态 type·JSX 元素": r'''    ["样本.tsx", "<input type=<b /> />;", /样本\.tsx:1：<input> 的 type 是动态值（<b \/>）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
}

# ── 2026-12-04 第三次：验收时用户裁定两项 ──
# ① 去掉报价框的箭头微调：第三条用例（K）、提交页、样式表、ignoreStepKeys
K = "提交页报价框不出步进按钮"
CSS = "src/styles/pages/bids.css"
KEYS = "src/lib/ignore-step-keys.ts"
SUBMIT_NO_SPIN = '                            className="b-inp-no-spin"\n'
SUBMIT_KEYS = "                            onKeyDown={ignoreStepKeys}\n"
SUBMIT_PLACEHOLDER = '                            placeholder="报价金额（万元），如：1260"\n'
SUBMIT_TYPE_MIN = '                            type="number"\n                            min={0}\n'
SUBMIT_IMPORT = 'import { ignoreStepKeys } from "@/lib/ignore-step-keys";\n'
SUBMIT_GROUP = '                        <div className="b-inp-group">\n                          {/* 步长＝保存草稿的接口接受的最小单位'
SUBMIT_GROUP_SPIN = '                        <div className="b-inp-group b-inp-no-spin">\n                          {/* 步长＝保存草稿的接口接受的最小单位'
SUBMIT_ORDER = "                            onChange={(e) => updateForm({ bidPrice: e.target.value })}\n                            onKeyDown={ignoreStepKeys}\n"
SUBMIT_ORDER_SWAPPED = "                            onKeyDown={ignoreStepKeys}\n                            onChange={(e) => updateForm({ bidPrice: e.target.value })}\n"
CSS_RULE = ".b-inp-no-spin { appearance: textfield; -moz-appearance: textfield; }\n"
CSS_PSEUDO = ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }\n"
KEYS_IF = '  if (e.key === "ArrowUp" || e.key === "ArrowDown") e.preventDefault();\n'
K_CLASS_CHECK = 'className.kind === "string" && className.text.split(/\\s+/).includes("b-inp-no-spin")'
K_KEYS_CHECK = 'onKeyDown.kind === "expr" ? onKeyDown.text : "", "ignoreStepKeys"'
K_IMPORT_CHECK = '    imports.some((im) => resolved(im.from) === "lib/ignore-step-keys" && im.names.some(([imported, local]) => imported === "ignoreStepKeys" && local === "ignoreStepKeys")),\n'
K_COUNT_CHECK = 'assert.equal(identifierCount(tree(page), "ignoreStepKeys"), 2,'
K_CSS_IMPORT_CHECK = 'imports.some((im) => resolved(im.from) === "styles/pages/bids.css")'
K_SPREAD_CHECK = "!price[0].spreads.some((at) => at > attr.at)"
K_BASE1 = 'assert.equal(valueOf(".b-inp-no-spin", "appearance"), "textfield",'
K_BASE2 = 'assert.equal(valueOf(".b-inp-no-spin", "-moz-appearance"), "textfield",'
K_PSEUDO = 'assert.equal(valueOf(`.b-inp-no-spin${pseudo}`, "-webkit-appearance"), "none",'
K_OTHER_RULES = "!/^(?:-webkit-|-moz-)?appearance$/.test(prop) || allowed.has(`${selector}|${prop}`)"
K_LIST_COMPUTED = '    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Tab", "Enter", "Backspace", "Delete", "a", "1", ""].map((key) => `${key || "（空）"}:${blockedTimes(key)}`),\n'
K_LIST_EXPECT = '    ["ArrowUp:1", "ArrowDown:1", "ArrowLeft:0", "ArrowRight:0", "Home:0", "End:0", "PageUp:0", "PageDown:0", "Tab:0", "Enter:0", "Backspace:0", "Delete:0", "a:0", "1:0", "（空）:0"],\n'
# ② 第五轮评审 B4、C1：辅助函数实参里的对象字面量、登记表、按位置放行、按文件比数目
REG_INP_LITERAL_SPREAD = '"营业执照上的企业全称", { ...{ maxLength: 18 }, onBlur: checkNameForCorrection }'
REG_INP_LITERAL_SPREAD_NUMBER = '"营业执照上的企业全称", { ...{ type: "number" }, onBlur: checkNameForCorrection }'
T_VISIBLE = 'return props.flatMap((p) => (ts.isSpreadAssignment(p) && ts.isObjectLiteralExpression(p.expression) ? [...p.expression.properties] : [p]));'
T_VISIBLE_OFF = 'return props.flatMap((p) => [p]);'  # 辅助函数实参里的对象字面量不拆（函数里改；调用处那一行另有一个 S70）
T_CALLSITE_RAW = "callSite = { props: arg.properties, sf };"
T_VISIBLE_DROP = 'return props.flatMap((p) => (ts.isSpreadAssignment(p) ? (ts.isObjectLiteralExpression(p.expression) ? [...p.expression.properties] : []) : [p]));'  # 拆了，但展开的不是字面量的直接丢掉
T_WRAPPER_TAGS = "const wrapperTags = (): string[] => registry().map(([, tag]) => tag).filter(Boolean);"
T_WRAPPER_TAGS_OFF = "const wrapperTags = (): string[] => [];"
T_REG_TABLE = "const registry = () => (sampleEntries.length ? sampleEntries : TYPE_FROM_CALLER);"
T_REG_TABLE_CONCAT = "const registry = () => [...TYPE_FROM_CALLER, ...sampleEntries];"  # 样本的那几条和真实登记表拼在一起
T_REG_TABLE_REAL = "const registry = () => TYPE_FROM_CALLER;"  # 样本不带自己的登记，看真实登记表
T_WRAP_TABLE = "  const entry = registry().find(([, t]) => t === tag);\n"
T_WRAP_TABLE_REAL = "  const entry = TYPE_FROM_CALLER.find(([, t]) => t === tag);\n"
ENTRY_SP = '  ["components/ui.tsx", "SpInput", "SpInput 的内部实现：把 rest 原样转给 <input>"],\n'
T_REG_POS_BLANK = "  for (const inner of blankHelperInners(source)) positions.add(inner.pos);\n"
T_REG_POS_WRAP = "    if (file === source.file && wrapperTag) positions.add(wrapperInner(wrapperTag).inner.pos);\n"
T_BLANK_HELPER = "function blankHelperInners(source: Source): Inner[] {\n  if (!blankRegistered(source.file)) return [];\n"
T_BLANK_HELPER_OFF = "function blankHelperInners(source: Source): Inner[] {\n  if (true) return [];\n"
T_BLANK_HELPER_ALWAYS = "function blankHelperInners(source: Source): Inner[] {\n"  # 不分文件，全算
T_BLANK_REG = "const blankRegistered = (file: string) => registry().some(([f, tag]) => f === file && !tag);"
T_BLANK_REG_FALSE = "const blankRegistered = (file: string) => false;"
T_BLANK_REG_TAGGED = "const blankRegistered = (file: string) => registry().some(([f]) => f === file);"  # 带标签名的登记过的文件也算
T_INSIDE = "  for (const s of all) inside[s.file] = blankHelperInners(s).filter(typeFromCallerInner).length;\n"
T_INSIDE_UNFILTERED = "  for (const s of all) inside[s.file] = blankHelperInners(s).length;\n"
T_PROBLEM_CALL_6 = '      problemsOf("app/register/page.tsx", `${helper}\\nconst __n = (p: object) => <input {...p} type="number" step={0.01} />;\\nconst __u = __n({ placeholder: "数" });`),\n'
T_INSIDE_ZERO = "  for (const s of all) inside[s.file] = 0;\n"
T_REG_COUNT = "  for (const [file, wrapperTag] of registry()) if (!wrapperTag) registered[file] = (registered[file] || 0) + 1;\n"
T_REG_COUNT_ALL = "  for (const [file, wrapperTag] of registry()) registered[file] = (registered[file] || 0) + 1;"  # 带标签名的登记也比数目（C1 改回老样子）
T_PROBLEM_CALL_1 = r'''      problemsOf("components/ui.tsx", 'export function SpInput({ ...rest }: React.InputHTMLAttributes<HTMLInputElement>) {\n  return <input {...rest} type="text" />;\n}'),''' + "\n"
T_PROBLEM_NONE = "      [],\n"  # 期望里对应的那一项就是空数组
T_PROBLEM_CALL_2 = r'      problemsOf("components/ui.tsx", `${wrapper}\n<input type="text" {...rest} />;`),' + "\n"
T_PROBLEM_EXPECT_MORE = '      ["「属性展开传进来、自己不写 type」的原生 <input> 比登记的多（app/register/page.tsx）——多出来的那一个要么在 TYPE_FROM_CALLER 里登记，要么直接写 type 和步长"],\n'
T_PROBLEM_EXPECT_GONE = '      ["登记的「type 由调用方给」的 <input>（app/register/page.tsx）已经不是这种写法——登记用不上了，删掉"],\n'
T_PROBLEM_HEAD = "  assert.deepEqual(\n    [\n" + T_PROBLEM_CALL_1
T_PROBLEM_BLIND = "  Boolean(\n    [\n" + T_PROBLEM_CALL_1  # 那一条断言整个弄瞎：换成一个恒为真的函数调用，逗号后面的实参它不看（写成 void (…) 不行——括号里带结尾逗号语法不对）
R_PROBLEMS_ASSERT = "  assert.deepEqual(registryProblems(all), []);\n"
R_PROBLEMS_NONE = "  assert.deepEqual([], []);\n"
T4_SPREAD_COMPUTED = '    numberInputs([sample("app/register/page.tsx", helperLiteralSpread)]).map((t) => `${t.line}:${t.step}`),\n'
T4_SPREAD_EXPECT = '    ["6:", "7:0.5", "9:0.5", "12:0.5", "13:", "15:"],\n'

MUTANTS = [
    # ───── 改坏源码：提交页 ─────
    # 步长没写、写错
    ("M01", SUBMIT, SUBMIT_STEP, "", [(T1, A, "步长是「没写」"), (T3, A, "submit/page.tsx:")]),
    ("M02", SUBMIT, 'step="0.0001"', 'step="0.01"', [(T1, A, "步长是「0.01」")]),
    ("M03", SUBMIT, 'step="0.0001"', 'step="any"', [(T1, A, "步长是「any」")]),
    ("M04", SUBMIT, 'step="0.0001"', 'step="1"', [(T1, A, "步长是「1」")]),
    ("M05", SUBMIT, 'step="0.0001"', "step={1}", [(T1, A, "步长是「1」")]),
    ("M06", SUBMIT, 'step="0.0001"', 'step="0.001"', [(T1, A, "步长是「0.001」")]),
    ("M07", SUBMIT, 'step="0.0001"', "step={0.00001}", [(T1, A, "步长是「0.00001」")]),
    ("M08", SUBMIT, 'step="0.0001"', "step={Number('0.0001')}", [(T1, E, "看不出是多少"), (T3, E, "看不出是多少")]),
    # 报价框换了写法，用例取不到它——要报出来让人改用例，不能悄悄放过
    ("M10", SUBMIT, 'type="number"', 'type="text"', [(T1, A, "应恰好一个")]),
    # 换个写法、值不变——不该挂
    ("E01", SUBMIT, 'step="0.0001"', 'step = "0.0001"', 等价),
    ("E02", SUBMIT, 'step="0.0001"', "step={'0.0001'}", 等价),
    ("E03", SUBMIT, 'step="0.0001"', "step={0.0001}", 等价),
    ("E04", SUBMIT, 'step="0.0001"', "step='0.0001'", 等价),
    ("E05", SUBMIT, 'type="number"', "type='number'", 等价),
    ("E06", SUBMIT, 'type="number"', 'type={"number"}', 等价),
    ("E07", SUBMIT, "                            min={0}\n", "", 等价),  # 本票不守 min
    ("E08", SUBMIT, 'min={0}\n                            step="0.0001"', 'step="0.0001"\n                            min={0}', 等价),
    ("E09", SUBMIT, 'step="0.0001"', "step={ 0.0001 }", 等价),
    ("E10", SUBMIT, "value={form.bidPrice}", "value={form.bidPriceWan}", 等价),  # 绑定名改了、onChange 里还写着 bidPrice：认出来的还是同一个输入框
    # ───── 改坏源码：多轮报价页（元，接口限 2 位小数） ─────
    ("Q01", QUOTE, QUOTE_STEP, "", [(T2, A, "步长是「没写」"), (T3, A, "round-quote/page.tsx:")]),
    ("Q02", QUOTE, "step={0.01}", "step={1}", [(T2, A, "步长是「1」")]),
    ("Q03", QUOTE, "step={0.01}", "step={0.001}", [(T2, A, "步长是「0.001」")]),
    ("Q04", QUOTE, "step={0.01}", "step={0.0001}", [(T2, A, "步长是「0.0001」")]),
    ("Q05", QUOTE, "step={0.01}", 'step="0.01"', 等价),
    # ───── 改坏源码：别的文件里新写了数字输入框 ─────
    ("O01", UI, APPEND, '\nexport const __probe = () => <input type="number" />;\n', [(T3, A, "components/ui.tsx:")]),
    ("O02", UI, "<input type={type}", "<input type={kind}", [(T3, E, "判不了"), (R, A, "登记用不上")]),
    ("O03", UI, "<input type={type}", '<input type="date"', [(R, A, "登记用不上")]),
    ("O04", LOGIN, 'type={showPwd ? "text" : "password"}', 'type={showPwd ? "text" : "number"}', [(T3, A, "app/login/page.tsx:")]),
    ("O05", UI, APPEND, '\n/* <input type="number" /> */\n', 等价),
    ("O06", UI, APPEND, "\n// <input type=\"number\" min={0} />\n", 等价),
    ("O07", PROBE, None, probe('<input type="number" min={0} />'), [(T3, A, "__probe-number.tsx:")]),
    ("O08", PROBE, None, 'export const P = () => (\n  <input\n    type="number"\n    step={0.5}\n  />\n);\n', 等价),
    ("O09", PROBE, None, 'export const P = () => (\n  <input\n    type="number"\n    min={0}\n  />\n);\n', [(T3, A, "__probe-number.tsx:")]),
    ("O10", PROBE, None, probe('<input type={mode === "num" ? "number" : "text"} step={0.5} />'), 等价),
    ("O11", PROBE, None, probe('<input type={mode === "num" ? "number" : "text"} />'), [(T3, A, "__probe-number.tsx:")]),
    # 评审 H2：登记的依据不成立了 / 同一种写法多出来一个
    ("O12", UI, APPEND, "\nexport const D2 = ({ type }: { type: string }) => <input type={type} />;\n", [(R, A, "现在有 2 个")]),
    ("O13", UI, 'type?: "date" | "datetime-local" | "time" | "month"', 'type?: "date" | "datetime-local" | "time" | "month" | "number"', [(R, A, "依据找不到了")]),
    # 评审 H3：动态 type 里混着别的变量——判不了，要登记
    ("O14", PROBE, None, probe('<input type={kind ?? "text"} />'), [(T3, E, "动态值")]),
    # 评审 B7：用例文件不算源码
    ("O16", "src/lib/announcement-prose.test.ts", APPEND, "\nexport const __t = () => <input type=\"number\" />;\n", 等价),
    ("O17", "src/components/__probe-number.spec.ts", None, "export const P = () => <input type=\"number\" />;\n", 等价),
    # 评审给的样本：属性里的正则字面量带了引号、后面属性值里又有 >——手写扫描时标签在那里收早了，数字输入框被悄悄放过。
    # 语法树没有这个问题：读得到 type，按没写步长报出来
    ("O20", PROBE, None, probe('''<input onChange={(e) => set(v.replace(/'/g, ''))} placeholder='} >' type="number" />'''), [(T3, A, "__probe-number.tsx:")]),
    # 属性字符串里的反斜杠不是转义（typescript 的语法规则）：这个写法语法不对，整个文件读不懂——报错，不猜
    ("O21", PROBE, None, probe('<input placeholder="a\\">b" type="number" />'), [(T3, E, "语法不对")]),
    ("O22", PROBE, None, probe('<input placeholder="a\\">b" type="text" />'), [(T3, E, "语法不对")]),
    # 不用 JSX、用 createElement 造的数字输入框：扫描看不到，出现就报错
    ("O23", PROBE, None, 'export const el = createElement("input", { type: "number" });\n', [(T3, A, "createElement")]),
    # ───── 改坏源码：type 由调用方给的 <input>（属性里带展开属性）——包装件 SpInput、注册页的 inp 辅助函数 ─────
    ("W01", PASSWORD, '              type="password"\n              autoComplete="new-password"\n              placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"\n',
     '              type="number"\n              autoComplete="new-password"\n              placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"\n', [(T3, A, "password-reset-request-dialog.tsx:")]),
    ("W02", UI, APPEND, '\nexport const __pw = () => <SpInput type="number" />;\n', [(T3, A, "components/ui.tsx:")]),
    ("W03", PROBE_WRAP, None, NEW_SPREAD, [(T3, E, "__probe-wrap.tsx"), (T3, E, "TYPE_FROM_CALLER")]),
    # 包装件内部先写一个默认的 type="text"、展开属性还在后面：调用方照样能盖掉，仍是「type 由调用方给」——不该挂
    ("W04", UI, SP_INPUT, SP_INPUT_FIXED_A, 等价),
    ("W05", UI, SP_INPUT, SP_INPUT_FIXED_B, 等价),  # 2026-12-04 第三次：按文件比数目只比留空的登记（第五轮评审 C1），包装件内部换了写法不再叫人删登记——登记还在，页面上 <SpInput …> 的调用处照样有人查
    ("W06", PASSWORD, '              type="password"\n              autoComplete="new-password"\n              placeholder="再次输入新密码"\n',
     "              type={'password'}\n              autoComplete=\"new-password\"\n              placeholder=\"再次输入新密码\"\n", 等价),
    ("W07", UI, APPEND, '\nexport const __pw = () => <SpInput type="number" step={0.5} />;\n', 等价),
    # 辅助函数的调用处传了 type="number"：当数字输入框查步长（以前靠「留空的条目不许出现 "number" 字面」拦，现在查调用处）
    ("W08", REGISTER, REG_INP, REG_INP_NUMBER, [(T3, A, "app/register/page.tsx")]),
    ("W09", UI, APPEND, SECOND_SPREAD, [(T3, E, "TYPE_FROM_CALLER")]),
    ("W10", REGISTER_TMP, TMP_INP, TMP_INP_TEXT, [(R, A, "登记用不上了")]),
    # 展开属性排在 type 后面的（JSX 里后面的盖掉前面的）：包装件调用处、没登记的文件里的原生 <input> 都要报错；
    # 展开属性排在 type 前面的照常判
    ("W18", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput type=\"text\" {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    ("W19", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} type=\"text\" />;\n", 等价),
    ("W20", PROBE_TRAILING, None, "export const P = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input type=\"text\" {...p} />;\n", [(T3, E, "TYPE_FROM_CALLER")]),  # 2026-12-04 第三次：没登记的文件不比数目了（只比留空的登记），按位置放行那一处当场报错
    ("W11", UI, APPEND, "\nexport const __ps = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    # 辅助函数调用处：三元写法两头都是字面判得了，是数字的按没写步长报出来；常量不再是字面，用例不查它了；键加了引号的也算
    ("W12", REGISTER, REG_INP, '"营业执照上的企业全称", { type: isNum ? "number" : "text", onBlur: checkNameForCorrection }', [(T3, A, "app/register/page.tsx")]),
    ("W13", REGISTER_TMP, APPEND, '\nconst NUM = "number";\n', 等价),
    ("W14", REGISTER, REG_INP, '"营业执照上的企业全称", { "type": "number", onBlur: checkNameForCorrection }', [(T3, A, "app/register/page.tsx")]),
    # 包装件改了名，登记没跟
    ("W16", UI, "export function SpInput(", "export function SpTextInput(", [(T1, E, "内部找不到")]),  # 包装件改了名：提交页第一个写 <SpInput …> 的地方就找不到内部那一个
    # ───── 改坏源码：步长写了但不算数（浏览器按步长 1 算）——要当成没写 ─────
    ("N01", PROBE, None, probe('<input type="number" step={undefined} />'), [(T3, A, "__probe-number.tsx:")]),
    ("N02", PROBE, None, probe('<input type="number" step={null} />'), [(T3, A, "__probe-number.tsx:")]),
    ("N03", PROBE, None, probe('<input type="number" step={-1} />'), [(T3, A, "__probe-number.tsx:")]),
    ("N04", PROBE, None, probe('<input type="number" step={0} />'), [(T3, A, "__probe-number.tsx:")]),
    ("N05", PROBE, None, probe('<input type="number" step="abc" />'), [(T3, A, "__probe-number.tsx:")]),
    ("N06", PROBE, None, probe('<input type="number" step="any" />'), 等价),
    ("N07", PROBE, None, probe('<input type="number" step={1e-4} />'), 等价),
    ("N08", PROBE, None, probe('<input type="number" step={STEP} />'), [(T3, E, "看不出是多少")]),
    # 步长带空格、带加号——浏览器不认，要当没写；.5、ANY 浏览器认
    ("N09", PROBE, None, probe('<input type="number" step=" any " />'), [(T3, A, "__probe-number.tsx:")]),
    ("N10", PROBE, None, probe('<input type="number" step=" 0.5" />'), [(T3, A, "__probe-number.tsx:")]),
    ("N11", PROBE, None, probe('<input type="number" step="+0.5" />'), [(T3, A, "__probe-number.tsx:")]),
    ("N12", PROBE, None, probe('<input type="number" step=".5" />'), 等价),
    ("N13", PROBE, None, probe('<input type="number" step="ANY" />'), 等价),
    # 带括号的三元判得了——不该报「判不了」
    ("O18", PROBE, None, probe('<input type={(a ? "text" : "password")} />'), 等价),
    ("O19", PROBE, None, probe('<input type={(a ? "text" : "number")} />'), [(T3, A, "__probe-number.tsx:")]),
    # ───── 改坏源码：第三轮评审的 a1、c3、c4、c5 与语法树带来的新判法 ─────
    # 辅助函数：那个参数得是对象字面量；展开的不是所在函数的参数——都判不了，报错
    ("W21", REGISTER, REG_INP, REG_INP_VAR, [(T3, E, "不是对象字面量")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("W22", REGISTER, REG_INP, REG_INP_SPREAD, [(T3, E, "的属性是展开传进来")]),
    ("W23", REGISTER, REG_HELPER_INPUT, REG_HELPER_NOT_PARAM, [(T3, E, "展开的不是所在函数的参数")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("W41", REGISTER_TMP, TMP_CALL, TMP_CALL_NUMBER, [(T3, A, "app/register-temporary/page.tsx")]),
    ("W40", REGISTER, APPEND, REG_EXTRA_SPREAD, [(R, A, "比登记的多")]),  # 留空的文件里多出一个这样的 <input>：按文件比数目才看得出
    ("W48", REGISTER, APPEND, REG_DYN_TRAILING, [(T3, E, "没有对它的函数调用"), (R, A, "比登记的多")]),  # 2026-12-04 第三次：多出来的那一个也被数进去，第五条改报「比登记的多」（原来是跟着第三条一起抛错）
    # 留空的登记只管当函数调用的辅助函数：被当组件写在 JSX 里、一次都没被调用的——报错，让人按包装件登记标签名
    ("W52", REGISTER, APPEND, REG_INP_AS_COMPONENT, [(T3, E, "当组件写在 JSX 里")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("W53", REGISTER_TMP, APPEND, TMP_UNCALLED_HELPER, [(T3, E, "没有对它的函数调用"), (R, A, "比登记的多")]),  # 同上
    # 步长后面跟了展开属性（a1：步长可能被盖掉、或者由它给）——报错；展开属性排在 type 和步长前面的照常判
    ("W24", PROBE, None, probe('<input step="0.01" {...p} type="number" />'), [(T3, E, "展开属性排在步长的后面")]),
    ("W25", PROBE, None, probe('<input {...p} type="number" />'), [(T3, E, "展开属性排在步长的后面")]),
    ("W26", PROBE, None, probe('<input {...p} type="number" step={0.5} />'), 等价),
    ("W44", REGISTER, REG_INP, REG_INP_STEP_FIRST, [(T3, E, "展开属性排在步长的后面")]),
    ("W45", UI, APPEND, '\nexport const __ps3 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput step="0.01" {...p} type="number" />;\n', [(T3, E, "展开属性排在步长的后面")]),
    # type 不分大小写（c4）
    ("W27", PROBE, None, probe('<input type="Number" step={0.5} />'), 等价),
    ("W28", PROBE, None, probe('<input type="Number" />'), [(T3, A, "__probe-number.tsx:")]),
    # 展开的是一个对象字面量的：里面的属性看得见
    ("W29", PROBE, None, probe('<input {...{ type: "number", step: 0.5 }} />'), 等价),
    ("W30", PROBE, None, probe('<input {...{ type: "number" }} />'), [(T3, A, "__probe-number.tsx:")]),
    ("W31", PROBE, None, probe('<input type="number" {...{ className: "x" }} />'), [(T3, A, "__probe-number.tsx:")]),
    # 属性字符串里的反斜杠不是转义（b1）：placeholder="C:\" 是对的写法，步长照读；花括号里的 JS 字符串才是转义
    ("W32", PROBE, None, probe('<input placeholder="C:\\" type="number" step={0.5} />'), 等价),
    ("W33", PROBE, None, probe('<input placeholder={"a\\">b"} type="number" step={0.5} />'), 等价),
    # 不经过 JSX 造 input 的几种写法（c5）：标签名是个变量的、document.createElement 造 input 的都报出来；
    # document.createElement 带变量的不拦（crypto-overlay.ts 里造提示层的小工具）
    ("W34", PROBE, None, "export const e = React.createElement(tag, {});\n", [(T3, A, "createElement")]),
    ("W35", PROBE, None, 'export const f = document.createElement("input");\n', [(T3, A, "createElement")]),
    ("W36", PROBE, None, "export const f = document.createElement(tag);\n", 等价),
    ("W37", PROBE, None, 'export const g = jsx("input", {});\n', [(T3, A, "createElement")]),
    ("W47", PROBE, None, 'export const h = React.jsxs("input", {});\n', [(T3, A, "createElement")]),
    # 文件语法不对：整个文件读不懂，报错指出文件和行
    ("W38", PROBE, None, "export const P = () => null;\nconst broken = ;\n", [(T3, E, "语法不对")]),
    # 标签名大写的是组件引用、不是原生标签
    ("W39", PROBE, None, probe('<INPUT type="number" />'), 等价),
    # 花括号里是空的、属性值直接是个 JSX 元素：判不了
    ("W42", PROBE, None, probe("<input type={} />"), [(T3, E, "动态值")]),
    ("W43", PROBE, None, probe("<input type=<b /> />"), [(T3, E, "动态值")]),
    # 两个输入框上下挨着（c2：手写扫描时第一个的步长借了第二个的）——第一个没写步长
    ("W46", PROBE, None, probe('<div>\n    <input type="number" placeholder="a\\" />\n    <input step="0.5" />\n  </div>'), [(T3, A, "__probe-number.tsx:")]),
    # 同名属性写了两遍：后面的盖掉前面的
    ("W50", PROBE, None, probe('<input type="text" type="number" />'), [(T3, A, "__probe-number.tsx:")]),
    ("W51", PROBE, None, probe('<input type="number" type="text" step={0.5} />'), 等价),
    # ───── 改坏源码：包装件、辅助函数内部那个 <input> 写死了属性（2026-12-04 自查：只看调用处的话，内部写死 type="number"、
    # 调用处没写步长的会被当成文本框放过——拿探针实跑过）；辅助函数被导出、内部不止一个展开属性；改名导入 ─────
    ("W54", REGISTER, REG_HELPER_INPUT, REG_HELPER_TYPED, [(T3, A, "app/register/page.tsx")]),
    ("W55", UI, SP_INPUT, SP_INPUT_NUMBER, [(T3, A, "数字输入框没有写步长")]),
    ("W59", UI, SP_INPUT, SP_INPUT_INLINE_NUMBER, [(T3, A, "数字输入框没有写步长")]),
    ("W58", UI, SP_INPUT, SP_INPUT_TWO_SPREADS, [(T1, E, "不止一个展开属性")]),
    ("W56", REGISTER, REG_EXPORT_OFF, REG_EXPORT, [(T3, E, "被导出了")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("W57", REGISTER_TMP, TMP_EXPORT_OFF, TMP_EXPORT, [(T3, E, "被导出了")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    # 改了名导入的按函数名查不到，连 import 一起认：从 react/jsx-runtime 引 jsx、从 react 引 createElement
    ("W62", PROBE, None, 'import { jsx as h } from "react/jsx-runtime";\nexport const el = h("input", { type: "number" });\n', [(T3, A, "createElement")]),
    ("W63", PROBE, None, 'import { createElement as h } from "react";\nexport const el = h("input", { type: "number" });\n', [(T3, A, "createElement")]),
    # 第五轮评审 A1：SpInput 改为展开后写死 type="text"、同文件另加未登记 SpNum 顶名额
    ("W64", [(UI, SP_INPUT, SP_INPUT_FIXED_B), (UI, APPEND, '\nexport const SpNum = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="number" {...props} />;\n')], None, None, [(T3, E, "TYPE_FROM_CALLER")]),
    ("W60", [(PASSWORD, PASSWORD_IMPORT, PASSWORD_IMPORT_ALIAS), (PASSWORD, PASSWORD_ALIAS_USE, PASSWORD_ALIAS_USE_NUMBER)], None, None, [(T3, A, "password-reset-request-dialog.tsx")]),
    ("W61", [(PASSWORD, PASSWORD_IMPORT, PASSWORD_IMPORT_ALIAS)], None, None, 等价),  # 只改名导入、属性不变
    # ───── 改坏用例本身：样本用例、登记断言要能察觉 ─────
    # 语法不对的检查弄瞎（两处：报错的分支、要诊断的开关）；.tsx 不按 JSX 解析
    ("S01", TEST, T_DIAG, T_DIAG_OFF, [(T4, A, "判不了的要报错")]),
    ("S02", TEST, T_REPORT, T_REPORT_OFF, [(T4, A, "判不了的要报错")]),
    # .tsx 不按 JSX 解析：语法树里没有 JSX 元素，一个输入框都取不到——靠「应恰好一个」「没有扫到」那两处断言报出来
    ("S03", TEST, T_KIND, T_KIND_OFF, [(T1, A, "应恰好一个"), (T3, A, "没有扫到"), (R, A, "登记用不上了"), (T4, A, "")]),
    # 动态 type 的取值：包在括号里的不认；三元只认一个分支；有一个分支判不了也当判得了
    ("S04", TEST, T_PAREN, T_PAREN_OFF, [(T4, E, "动态值")]),
    ("S05", TEST, T_COND, T_COND_NO_ELSE, [(T4, A, "")]),
    ("S06", TEST, T_COND, T_COND_NO_THEN, [(T4, A, "")]),
    ("S07", TEST, T_COND, T_COND_ANY, [(T4, A, "判不了的要报错")]),
    # 对象字面量里键加了引号的不认；花括号里是空的、属性值是个 JSX 元素的当成空字符串
    ("S08", TEST, T_OBJKEY, T_OBJKEY_OFF, [(T4, E, "展开传进来")]),
    ("S09", TEST, T_EMPTY_EXPR, T_EMPTY_EXPR_OFF, [(T4, A, "判不了的要报错")]),
    ("S10", TEST, T_ELEM_VALUE, T_ELEM_VALUE_OFF, [(T4, A, "判不了的要报错")]),
    # 同名属性改成前面的盖掉后面的；展开属性的位置不记
    ("S11", TEST, T_LAST_WINS, T_LAST_WINS_OFF, [(T4, A, "")]),
    ("S12", TEST, T_SPREAD_POS, T_SPREAD_POS_OFF, [(T4, A, "内部写死的属性也并进来算")]),  # 展开属性的位置不记：内部带着展开属性的那一个被当成自己写死了 type="number"
  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这一处只剩样本那条红
    # 包装件不查；对象字面量的展开不拆开
    ("S13", TEST, T_WRAPPER_SCAN, T_WRAPPER_SCAN_OFF, [(T4, A, "")]),
    ("S14", TEST, T_INLINE_OBJ, T_INLINE_OBJ_OFF, [(T4, E, "TYPE_FROM_CALLER")]),
    # 辅助函数：调用处不查；参数的位置一律当成最后一个；展开的不是参数也放过去；调用处的函数名不认；
    # 没传那个参数的不跳过；不是对象字面量的也往下走
    ("S15", TEST, T_HELPER_SCAN, T_HELPER_SCAN_OFF, [(T4, A, "")]),
    ("S16", TEST, T_PARAM_AT, T_PARAM_AT_OFF, [(T4, A, "")]),
    ("S17", TEST, T_PARAM_MUST, T_PARAM_MUST_OFF, [(T4, A, "判不了的要报错")]),
    ("S18", TEST, T_CALL_NAME, T_CALL_NAME_OFF, [(T3, E, "不是对象字面量"), (T4, A, "")]),  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("S19", TEST, T_NO_ARG, T_NO_ARG_OFF, [(T4, A, "")]),  # 没传那个参数的调用不当输入框：内部写死了 type="number" 的那两行样本就没人报
    ("S20", TEST, T_OBJ_ARG, T_OBJ_ARG_OFF, [(T4, A, "判不了的要报错")]),
    # 「type 由调用方给」：登记过的动态 type 不让路；只认没写 type 的；大小比较反了
    # 登记过的动态 type 不让路：SpDateInput 内部那一个（登记过的动态 type，后面又跟着展开属性）被当成没登记的，按位置放行那一处当场报错；
    # 样本里动态 type 的几行也不报错了。typeFromCaller 里原先那行让路用不到（动态 type 在 numberInputs 里先走了），2026-12-04 第三次从用例里删了
    ("S21", TEST, T_DYN_CONTINUE, T_DYN_CONTINUE_OFF, [(T3, E, "TYPE_FROM_CALLER")]),
    ("S22", TEST, T_AFTER_TYPE, T_AFTER_TYPE_OFF, [(T4, E, "展开属性排在步长的后面")]),  # 只认没写 type 的：内部写死了 type、后面又跟展开属性的那一个不再交给调用处，自己报了步长的错
    ("S23", TEST, T_AFTER_TYPE, T_AFTER_TYPE_REV, [(T4, E, "TYPE_FROM_CALLER")]),
    # type 分大小写
    ("S24", TEST, T_CASE, T_CASE_OFF, [(T4, A, "")]),
    # 步长的判法：undefined、null 不当没写；any、数字带空格也认；0、负数也认；不是数的字符串报错；
    # 看不出是多少的不报错；指数写法、.5 写法不认
    ("S25", TEST, T_UNDEF, T_UNDEF_OFF, [(T4, E, "看不出是多少")]),
    ("S26", TEST, T_ANY, T_ANY_OFF, [(T4, A, "")]),
    ("S27", TEST, T_NUM, T_NUM_SPACES, [(T4, A, "")]),
    ("S28", TEST, T_POS, T_POS_ZERO, [(T4, A, "")]),
    ("S29", TEST, T_POS, T_POS_NEG, [(T4, A, "")]),
    ("S30", TEST, T_STR_STEP, T_STR_STEP_OFF, [(T4, E, "看不出是多少")]),
    ("S31", TEST, T_EXPR_THROW, T_EXPR_THROW_OFF, [(T4, A, "判不了的要报错")]),
    ("S32", TEST, T_NUM, T_NUM_NO_EXP, [(T4, E, "看不出是多少")]),
    ("S33", TEST, T_NUM, T_NUM_NO_DOT5, [(T4, A, "")]),  # 带引号的 ".5" 不认时按「不是数的字符串」当没写，是比对出来的
    # 数字输入框的判定：动态 type 不查登记；包装件、原生 <input> 的登记检查去掉；一律当数字；分支只看第一个；
    # 展开属性排在步长后面的检查去掉、大小比较反了
    ("S34", TEST, T_DYN_REG, T_DYN_REG_OFF, [(T4, A, "判不了的要报错")]),
    ("S35", TEST, T_WRAP_THROW, T_WRAP_THROW_OFF, [(T4, A, "判不了的要报错")]),
    ("S36", TEST, T_RAW_REG, T_RAW_REG_OFF, [(T4, A, "判不了的要报错")]),
    ("S37", TEST, T_IS_NUMBER, T_IS_NUMBER_OFF, [(T3, A, "数字输入框没有写步长"), (T4, A, "")]),
    ("S38", TEST, T_IS_NUMBER, T_IS_NUMBER_FIRST, [(T4, A, "")]),
    ("S39", TEST, T_STEP_OVERRIDE, T_STEP_OVERRIDE_OFF, [(T4, A, "判不了的要报错")]),
    ("S40", TEST, T_STEP_OVERRIDE, T_STEP_OVERRIDE_REV, [(T4, E, "展开属性排在步长的后面")]),
    # 不经过 JSX 造的 input：整段检查去掉；只认不带对象的函数名；标签名是变量的不报；document.createElement 不放过
    ("S41", TEST, T_CREATE, T_CREATE_OFF, [(T4, A, "")]),
    ("S42", TEST, T_CALLEE, T_CALLEE_OFF, [(T4, A, "")]),
    ("S43", TEST, T_CREATE_RULE, T_CREATE_RULE_OFF, [(T4, A, "")]),
    ("S44", TEST, T_DOM, T_DOM_OFF, [(T3, A, "crypto-overlay.ts"), (T4, A, "")]),
    # 辅助函数没被调用、被当组件写的检查去掉
    ("S45", TEST, T_HELPER_USED, T_HELPER_USED_OFF, [(T4, A, "判不了的要报错")]),
    # 包装件：内部写死的属性不并进来；并进来但展开之前写的不算、之后写的不算；调用处排到最后（盖掉内部展开之后写的）；
    # 调用处的属性不并进来；改名导入不认（两处：不查改名表、查表时认的是改名后的名字）；内部找不到、不止一个展开属性也放过去；
    # 登记的文件没记下；缓存键不带包装件的内容
    ("S46", TEST, T_WRAP_INNER, T_WRAP_INNER_OFF, [(T4, A, "")]),
    ("S47", TEST, T_BEFORE, T_BEFORE_OFF, [(T4, A, "")]),
    ("S48", TEST, T_AFTER, T_AFTER_OFF, [(T4, A, "")]),
    ("S49", TEST, T_MERGE_ORDER, T_MERGE_ORDER_OFF, [(T4, A, "")]),
    ("S50", TEST, T_NO_CALLSITE, T_NO_CALLSITE_OFF, [(T4, A, "")]),
    ("S51", TEST, T_ALIAS, T_ALIAS_OFF, [(T4, A, "")]),
    ("S52", TEST, T_ALIAS_PROP, T_ALIAS_PROP_OFF, [(T4, A, "")]),
    ("S53", TEST, T_WRAP_FOUND, T_WRAP_FOUND_OFF, [(T4, A, "")]),
    ("S54", TEST, T_WRAP_SPREADS, T_WRAP_SPREADS_OFF, [(T4, A, "")]),
    ("S55", TEST, T_KNOWN, T_KNOWN_OFF, [(T1, E, "内部找不到")]),
    ("S56", TEST, T_CACHE_SIG, T_CACHE_SIG_OFF, [(T4, A, "")]),
    # 内部那个 <input> 的属性：对象字面量的展开不拆开（直接丢掉）；字面属性一律算到展开后面；函数名取不到
    ("S57", TEST, T_INNER_INLINE, T_INNER_INLINE_OFF, [(T4, A, "")]),
    ("S58", TEST, T_INNER_LITERAL, T_INNER_LITERAL_OFF, [(T4, A, "")]),
    ("S59", TEST, T_INNER_NAME, T_INNER_NAME_OFF, [(T1, E, "内部找不到")]),
    # 辅助函数：不止一个展开属性、导出的检查去掉；导出的名字：每个声明都算导出；function 声明、导出清单、export default 三种写法各不认
    ("S60", TEST, T_HELPER_SPREADS, T_HELPER_SPREADS_OFF, [(T4, A, "")]),
    ("S61", TEST, T_EXPORTED, T_EXPORTED_OFF, [(T4, A, "")]),
    ("S62", TEST, T_EXPORTED_ALL, T_EXPORTED_ALL_OFF, [(T3, E, "被导出了")]),  # 每个声明都算导出：两个注册页里的 inp 就报了
  # 2026-12-04 第三次：「判不了的都登记了」那条不再经手辅助函数的检查（按文件比数目只数 spreadInputs 里的那几个），这几处只剩第三条红
    ("S68", TEST, T_EXPORT_DEPTH, T_EXPORT_DEPTH_OFF, [(T4, A, "")]),  # 只看最外层：函数体里的 export 不认
    ("S63", TEST, T_EXPORT_FUNC, T_EXPORT_FUNC_OFF, [(T4, A, "")]),
    ("S64", TEST, T_EXPORT_LIST, T_EXPORT_LIST_OFF, [(T4, A, "")]),
    ("S65", TEST, T_EXPORT_DEFAULT, T_EXPORT_DEFAULT_OFF, [(T4, A, "")]),
    # 不经 JSX 的检查：jsx-runtime 的 import、改名导入的 createElement 各不认
    ("S66", TEST, T_JSX_IMPORT, T_JSX_IMPORT_OFF, [(T4, A, "")]),
    ("S67", TEST, T_ALIAS_CREATE, T_ALIAS_CREATE_OFF, [(T4, A, "")]),
    # 放行退回按文件认（不再按那一处本身）
    ("S69", TEST, T_RAW_REG, T_RAW_REG_FILE, [(T4, A, "判不了的要报错")]),
    # ───── 双变异体：把用例里的一条断言弄瞎，同时做上面一个源码改动——用例应当全过 ─────
    # 「判不了的输入框都登记了」里的断言各弄瞎一次（D01：按那一处本身放行退回按文件＋顶掉名额）
    ("D01", [(TEST, T_RAW_REG, T_RAW_REG_FILE), (TEST, U["登记文件里未登记的展开属性"], ""), (TEST, U["包装件改固定type被未登记包装件顶替"], ""), (UI, SP_INPUT, SP_INPUT_FIXED_B), (UI, APPEND, '\nexport const SpNum = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="number" {...props} />;\n')], None, None, 等价),
    ("D02", [(TEST, NO_LONGER, NO_LONGER_OFF), (TEST, T_PROBLEM_EXPECT_GONE, T_PROBLEM_NONE), (REGISTER_TMP, TMP_INP, TMP_INP_TEXT)], None, None, 等价),  # 「登记的那个不在了」只比留空的登记：临时注册页的 inp 不再展开属性、样本里第 5 个（指望报「登记用不上了」），这两处弄瞎才全过（包装件那一处已不比，见 W05）
    ("D03", [(TEST, NOT_REG, NOT_REG_OFF), (TEST, T_PROBLEM_EXPECT_MORE, T_PROBLEM_NONE), (REGISTER, APPEND, REG_EXTRA_SPREAD)], None, None, 等价),  # 「比登记的多」去掉：真实源码上多出一个、样本里第 4 个（指望报「比登记的多」），这两处弄瞎才全过
    ("D04", [(TEST, PROOF, PROOF_OFF), (UI, 'type?: "date" | "datetime-local" | "time" | "month"', 'type?: "date" | "datetime-local" | "time" | "month" | "number"')], None, None, 等价),
    ("D05", [(TEST, ONLY_ONE, ONLY_ONE_OFF), (UI, APPEND, "\nexport const D2 = ({ type }: { type: string }) => <input type={type} />;\n")], None, None, 等价),
    ("D06", [(TEST, T_WRAP_FOUND, T_WRAP_FOUND_OFF), (TEST, U["包装件内部找不到"], "")], None, None, 等价),
    # 提交页、多轮报价页、门户三条用例里比对步长的那一处弄瞎：步长写错、别的文件里新写数字输入框就没人报了
    ("D08", [(TEST, T1_STEP, T1_STEP_BLIND), (SUBMIT, 'step="0.0001"', 'step="0.01"')], None, None, 等价),
    ("D09", [(TEST, T2_BLIND, T2_BLIND_OFF), (QUOTE, "step={0.01}", "step={1}")], None, None, 等价),
    ("D10", [(TEST, T3_MISSING, T3_MISSING_OFF), (PROBE, None, probe('<input type="number" min={0} />'))], None, None, 等价),
    # 改坏用例 + 把拦着它的那一行样本删掉（或者把期望改了）——还全过，说明那一行样本正是拦住这个改坏的
    ("D11", [(TEST, T_INLINE_OBJ, T_INLINE_OBJ_OFF), (TEST, T4_INLINE_SAMPLE, ""), (TEST, T4_TEXT_INLINE_SAMPLE, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_NO21_22)], None, None, 等价),
    ("D12", [(TEST, T_CASE, T_CASE_OFF), (TEST, T4_CASE_SAMPLE, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_NO20)], None, None, 等价),
    ("D22", [(TEST, T_PAREN, T_PAREN_OFF), (TEST, T4_PAREN_A, ""), (TEST, T4_PAREN_B, ""), (TEST, T4_PAREN_C, ""), (TEST, T4_DYN_EXPECT, T4_DYN_EXPECT_NO5)], None, None, 等价),
    # 辅助函数的几处改坏：把辅助函数那一段样本的期望清空、连着的「判不了」样本删掉——还全过
    ("D13", [(TEST, T_PARAM_AT, T_PARAM_AT_OFF), (TEST, T4_HELPER_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_SPREAD_COMPUTED, T4_SPREAD_EXPECT), (TEST, U["辅助函数调用处的动态 type"], ""), (TEST, U["辅助函数参数不是对象字面量"], ""), (TEST, U["辅助函数调用处的展开属性"], ""), (TEST, U["辅助函数展开的不是参数"], "")], None, None, 等价),
    ("D21", [(TEST, T_HELPER_SCAN, T_HELPER_SCAN_OFF), (TEST, T4_HELPER_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_SPREAD_COMPUTED, T4_SPREAD_EXPECT), (TEST, T4_TYPED_HELPER_EXPECT, T4_TYPED_HELPER_RAW), (TEST, U["辅助函数调用处的动态 type"], ""), (TEST, U["辅助函数参数不是对象字面量"], ""), (TEST, U["辅助函数调用处的展开属性"], ""), (TEST, U["辅助函数展开的不是参数"], ""), (TEST, U["辅助函数被当组件写"], ""), (TEST, U["辅助函数没人调用"], ""), (TEST, U["登记页里没人调用的组件"], ""), (TEST, U["辅助函数展开两个参数"], ""), (TEST, U["辅助函数被导出"], ""), (TEST, U["辅助函数经导出清单导出"], ""), (TEST, U["辅助函数默认导出"], ""), (TEST, U["辅助函数声明导出"], ""), (TEST, U["函数体里的 export"], ""), (TEST, U["辅助函数内部写死 type 后跟展开属性"], "")], None, None, 等价),
    ("D14", [(TEST, T_STEP_OVERRIDE, T_STEP_OVERRIDE_OFF), (TEST, U["步长写在展开属性前面"], ""), (TEST, U["没写步长、后面跟展开属性"], "")], None, None, 等价),
    ("D15", [(TEST, T_DIAG, T_DIAG_OFF), (TEST, U["语法不对的样本"], "")], None, None, 等价),
    ("D16", [(TEST, T_CREATE, T_CREATE_OFF), (TEST, T4_CREATE_EXPECT, T4_CREATE_IMPORT_ONLY)], None, None, 等价),
    ("D17", [(TEST, T_OBJ_ARG, T_OBJ_ARG_OFF), (TEST, U["辅助函数参数不是对象字面量"], "")], None, None, 等价),
    ("D18", [(TEST, T_PARAM_MUST, T_PARAM_MUST_OFF), (TEST, U["辅助函数展开的不是参数"], "")], None, None, 等价),
    ("D19", [(TEST, T_DYN_CONTINUE, T_DYN_CONTINUE_OFF), (TEST, T_RAW_REG, T_RAW_REG_OFF), (TEST, U["没写 type、只带展开属性"], ""), (TEST, U["展开属性排在 type 后面的文本框"], ""), (TEST, U["夹在两个展开属性中间"], ""), (TEST, U["展开属性排在 type 后面的数字框"], ""), (TEST, U["登记文件里未登记的展开属性"], ""), (TEST, U["包装件改固定type被未登记包装件顶替"], ""), (TEST, U["样本·动态 type·变量"], ""), (TEST, U["样本·动态 type·三元"], ""), (TEST, U["样本·动态 type·as const"], ""), (TEST, U["样本·动态 type·空花括号"], ""), (TEST, U["样本·动态 type·JSX 元素"], ""), (TEST, U["包装件上的动态 type 带展开属性"], ""), (TEST, U["包装件上的动态 type"], ""), (TEST, U["辅助函数调用处的动态 type"], "")], None, None, 等价),  # 登记过的动态 type 不让路：真实文件里 SpDateInput 内部那一个由按位置放行那一处拦下、样本里动态 type 的 8 行不再报错——这两处都弄瞎／删掉才全过
    ("D20", [(TEST, T_WRAPPER_SCAN, T_WRAPPER_SCAN_OFF), (TEST, T4_WRAP_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_TYPED_WRAP_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_INLINE_WRAP_EXPECT, T4_INLINE_WRAP_NONE), (TEST, U["包装件上的动态 type"], ""), (TEST, U["包装件上的动态 type 带展开属性"], ""), (TEST, U["包装件属性整个展开"], ""), (TEST, U["包装件展开属性在 type 后"], ""), (TEST, U["包装件内部找不到"], ""), (TEST, U["包装件内部两个展开属性"], ""), (TEST, U["包装件内部写死 type 后跟展开属性"], "")], None, None, 等价),
    ("D23", [(TEST, T_WRAP_THROW, T_WRAP_THROW_OFF), (TEST, U["包装件属性整个展开"], ""), (TEST, U["包装件展开属性在 type 后"], ""), (TEST, U["辅助函数调用处的展开属性"], ""), (TEST, U["包装件内部写死 type 后跟展开属性"], ""), (TEST, U["辅助函数内部写死 type 后跟展开属性"], "")], None, None, 等价),
    ("D24", [(TEST, T_RAW_REG, T_RAW_REG_OFF), (TEST, U["没写 type、只带展开属性"], ""), (TEST, U["展开属性排在 type 后面的文本框"], ""), (TEST, U["夹在两个展开属性中间"], ""), (TEST, U["展开属性排在 type 后面的数字框"], ""), (TEST, U["登记文件里未登记的展开属性"], ""), (TEST, U["包装件改固定type被未登记包装件顶替"], "")], None, None, 等价),
    ("D26", [(TEST, T_HELPER_USED, T_HELPER_USED_OFF), (TEST, U["辅助函数被当组件写"], ""), (TEST, U["辅助函数没人调用"], ""), (TEST, U["登记页里没人调用的组件"], "")], None, None, 等价),
    # ───── 双变异体（2026-12-04 第二次：内部写死的属性并进调用处算、导出、改名导入） ─────
    # 改坏用例 + 把拦着它的那一行样本的期望改掉（或者删掉「判不了」的那一行）——还全过
    ("D27", [(TEST, T_WRAP_INNER, T_WRAP_INNER_OFF), (TEST, T4_TYPED_WRAP_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_INLINE_WRAP_EXPECT, T4_INLINE_WRAP_NONE)], None, None, 等价),
    ("D28", [(TEST, T_BEFORE, T_BEFORE_OFF), (TEST, T4_TYPED_WRAP_EXPECT, T4_EMPTY_EXPECT), (TEST, T4_INLINE_WRAP_EXPECT, T4_INLINE_WRAP_NONE), (TEST, T4_TYPED_HELPER_EXPECT, T4_TYPED_HELPER_NO_NUM)], None, None, 等价),
    ("D29", [(TEST, T_AFTER, T_AFTER_OFF), (TEST, T4_TYPED_HELPER_EXPECT, T4_TYPED_HELPER_NO_PCT)], None, None, 等价),
    ("D30", [(TEST, T_MERGE_ORDER, T_MERGE_ORDER_OFF), (TEST, T4_TYPED_HELPER_EXPECT, T4_TYPED_HELPER_STEP1)], None, None, 等价),
    ("D32", [(TEST, T_ALIAS, T_ALIAS_OFF), (TEST, T4_WRAP_EXPECT, T4_WRAP_NO_ALIAS)], None, None, 等价),
    ("D43", [(TEST, T_ALIAS_PROP, T_ALIAS_PROP_OFF), (TEST, T4_WRAP_EXPECT, T4_WRAP_NO_ALIAS)], None, None, 等价),
    ("D33", [(TEST, T_CACHE_SIG, T_CACHE_SIG_OFF), (TEST, T4_INLINE_WRAP_EXPECT, T4_INLINE_WRAP_NONE)], None, None, 等价),
    ("D37", [(TEST, T_INNER_INLINE, T_INNER_INLINE_OFF), (TEST, T4_INLINE_WRAP_EXPECT, T4_INLINE_WRAP_NONE), (TEST, "    [true, true, false, false, false],\n", "    [true, true, false, true, true],\n")], None, None, 等价),
    ("D34", [(TEST, T_EXPORTED, T_EXPORTED_OFF), (TEST, U["辅助函数被导出"], ""), (TEST, U["辅助函数经导出清单导出"], ""), (TEST, U["辅助函数默认导出"], ""), (TEST, U["辅助函数声明导出"], ""), (TEST, U["函数体里的 export"], "")], None, None, 等价),
    ("D40", [(TEST, T_EXPORT_FUNC, T_EXPORT_FUNC_OFF), (TEST, U["辅助函数声明导出"], "")], None, None, 等价),
    ("D41", [(TEST, T_EXPORT_LIST, T_EXPORT_LIST_OFF), (TEST, U["辅助函数经导出清单导出"], "")], None, None, 等价),
    ("D42", [(TEST, T_EXPORT_DEFAULT, T_EXPORT_DEFAULT_OFF), (TEST, U["辅助函数默认导出"], "")], None, None, 等价),
    ("D35", [(TEST, T_HELPER_SPREADS, T_HELPER_SPREADS_OFF), (TEST, U["辅助函数展开两个参数"], "")], None, None, 等价),
    ("D36", [(TEST, T_WRAP_SPREADS, T_WRAP_SPREADS_OFF), (TEST, U["包装件内部两个展开属性"], "")], None, None, 等价),
    ("D44", [(TEST, T_JSX_IMPORT, T_JSX_IMPORT_OFF), (TEST, T4_CREATE_EXPECT, T4_CREATE_NO_RUNTIME)], None, None, 等价),
    ("D45", [(TEST, T_ALIAS_CREATE, T_ALIAS_CREATE_OFF), (TEST, T4_CREATE_EXPECT, T4_CREATE_NO_ALIAS)], None, None, 等价),
    ("D46", [(TEST, T_RAW_REG, T_RAW_REG_FILE), (TEST, U["登记文件里未登记的展开属性"], ""), (TEST, U["包装件改固定type被未登记包装件顶替"], "")], None, None, 等价),
    # ───── 2026-12-04 第三次：验收时用户裁定去掉箭头微调——提交页报价框、样式表、ignoreStepKeys ─────
    # 报价框不带那个类、类挂到外层、不接上下键、接错了事件、不引入：第三条用例当场红
    ("V01", SUBMIT, SUBMIT_NO_SPIN, "", [(K, A, "要带 b-inp-no-spin")]),
    ("V02", SUBMIT, SUBMIT_NO_SPIN, '                            className="b-inp"\n', [(K, A, "要带 b-inp-no-spin")]),
    ("V03", [(SUBMIT, SUBMIT_GROUP, SUBMIT_GROUP_SPIN), (SUBMIT, SUBMIT_NO_SPIN, "")], None, None, [(K, A, "要带 b-inp-no-spin")]),  # 类挂到外层的 div 上：选择器管的是输入框自己，挂外层藏不掉
    ("V04", SUBMIT, SUBMIT_KEYS, "", [(K, A, "要把 onKeyDown 接到 ignoreStepKeys")]),
    ("V05", SUBMIT, SUBMIT_KEYS, "                            onKeyDown={(e) => e.stopPropagation()}\n", [(K, A, "要把 onKeyDown 接到 ignoreStepKeys")]),
    ("V06", SUBMIT, SUBMIT_KEYS, "                            onKeyUp={ignoreStepKeys}\n", [(K, A, "要把 onKeyDown 接到 ignoreStepKeys")]),  # 接在 keyup 上：按下去的时候浏览器已经把值加了
    ("V07", SUBMIT, SUBMIT_IMPORT, "", [(K, A, "按这个名字引入")]),
    ("V07b", SUBMIT, SUBMIT_IMPORT, 'import { ignoreStepKeys } from "@/lib/other";\n', [(K, A, "按这个名字引入")]),
    ("V07c", SUBMIT, SUBMIT_IMPORT, 'import type { ignoreStepKeys } from "@/lib/ignore-step-keys";\n', [(K, A, "按这个名字引入")]),
    ("V07d", SUBMIT, SUBMIT_IMPORT, 'import { other as ignoreStepKeys } from "@/lib/ignore-step-keys";\n', [(K, A, "按这个名字引入")]),
    # ignoreStepKeys：只拦一个方向、拦多了、不拦、拦错了方法、条件永远不成立
    ("V10", KEYS, KEYS_IF, '  if (e.key === "ArrowUp") e.preventDefault();\n', [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V11", KEYS, KEYS_IF, '  if (e.key === "ArrowDown") e.preventDefault();\n', [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V12", KEYS, KEYS_IF, '  if (e.key.startsWith("Arrow")) e.preventDefault();\n', [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V13", KEYS, KEYS_IF, "", [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V14", KEYS, KEYS_IF, "  e.preventDefault();\n", [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V15", KEYS, KEYS_IF, '  if (e.key === "ArrowUp" && e.key === "ArrowDown") e.preventDefault();\n', [(K, A, "ignoreStepKeys 只拦上下键")]),
    ("V16", KEYS, KEYS_IF, '  if (e.key === "ArrowUp" || e.key === "ArrowDown") e.stopPropagation();\n', [(K, A, "ignoreStepKeys 只拦上下键")]),
    # 换个写法、行为不变——不该挂
    ("V20", KEYS, KEYS_IF, '  if (["ArrowUp", "ArrowDown"].includes(e.key)) e.preventDefault();\n', 等价),
    ("V21", KEYS, KEYS_IF, '  if (e.key === "ArrowDown" || e.key === "ArrowUp") e.preventDefault();\n', 等价),
    ("V22", SUBMIT, SUBMIT_ORDER, SUBMIT_ORDER_SWAPPED, 等价),
    ("V23", SUBMIT, SUBMIT_NO_SPIN, '                            className="wide b-inp-no-spin"\n', 等价),  # 类名里多一个别的类：用例认的是「带着它」
    # 样式表：两条 appearance、两个伪元素、注释掉
    ("V30", CSS, CSS_RULE, "", [(K, A, "的 appearance: textfield")]),
    ("V31", CSS, CSS_RULE, ".b-inp-no-spin { -moz-appearance: textfield; }\n", [(K, A, "的 appearance: textfield")]),
    ("V32", CSS, CSS_RULE, ".b-inp-no-spin { appearance: textfield; }\n", [(K, A, "-moz-appearance: textfield")]),
    ("V33", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }\n", [(K, A, "::-webkit-inner-spin-button")]),
    ("V34", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }\n", [(K, A, "::-webkit-outer-spin-button")]),
    ("V35", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: auto; margin: 0; }\n", [(K, A, "::-webkit-inner-spin-button")]),
    ("V36", CSS, CSS_PSEUDO, ".b-inp-nospin::-webkit-inner-spin-button,\n.b-inp-nospin::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }\n", [(K, A, "::-webkit-inner-spin-button")]),
    ("V37", CSS, CSS_PSEUDO, "/* " + CSS_PSEUDO + " */\n", [(K, A, "::-webkit-inner-spin-button")]),
    ("V38", CSS, CSS_RULE, "/* " + CSS_RULE + " */\n", [(K, A, "的 appearance: textfield")]),
    # 换个写法、样式不变——不该挂
    ("V39", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button { -webkit-appearance: none; }\n.b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }\n", 等价),  # 两条规则分开写
    ("V40", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-outer-spin-button,\n.b-inp-no-spin::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }\n", 等价),  # 谁先谁后
    ("V41", CSS, CSS_RULE, ".b-inp-no-spin { -moz-appearance: textfield; appearance: textfield; }\n", 等价),
    ("V42", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: none; }\n", 等价),  # margin 与藏不藏无关
    ("V43", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button {\n  -webkit-appearance: none;\n  margin: 0;\n}\n", 等价),
    # 双变异体：第三条用例的断言各弄瞎一次，同时做上面一个源码改动——用例应当全过
    ("D50", [(TEST, K_CLASS_CHECK, "true"), (SUBMIT, SUBMIT_NO_SPIN, "")], None, None, 等价),
    ("D51", [(TEST, K_KEYS_CHECK, '"ignoreStepKeys", "ignoreStepKeys"'), (SUBMIT, SUBMIT_KEYS, "                            onKeyUp={ignoreStepKeys}\n")], None, None, 等价),
    ("D52", [(TEST, K_IMPORT_CHECK, "    true,\n"), (SUBMIT, SUBMIT_IMPORT, 'import { ignoreStepKeys } from "@/lib/other";\n')], None, None, 等价),
    ("D52b", [(TEST, K_COUNT_CHECK, "assert.equal(2, 2,"), (SUBMIT, "function BidSubmitInner() {\n", "function BidSubmitInner() {\n  const ignoreStepKeys = () => {};\n")], None, None, 等价),
    ("D52c", [(TEST, K_CSS_IMPORT_CHECK, "true"), (SUBMIT, 'import "@/styles/pages/bids.css";\n', "")], None, None, 等价),
    ("D52d", [(TEST, K_SPREAD_CHECK, "true"), (SUBMIT, SUBMIT_TYPE_MIN + SUBMIT_STEP + SUBMIT_NO_SPIN, SUBMIT_NO_SPIN + "                            {...form}\n" + SUBMIT_TYPE_MIN + SUBMIT_STEP)], None, None, 等价),
    ("D53", [(TEST, K_BASE1, 'assert.equal("textfield", "textfield",'), (CSS, CSS_RULE, ".b-inp-no-spin { -moz-appearance: textfield; }\n")], None, None, 等价),
    ("D54", [(TEST, K_BASE2, 'assert.equal("textfield", "textfield",'), (CSS, CSS_RULE, ".b-inp-no-spin { appearance: textfield; }\n")], None, None, 等价),
    ("D55", [(TEST, K_PSEUDO, 'assert.equal("none", "none",'), (CSS, CSS_PSEUDO, "")], None, None, 等价),
    ("D55b", [(TEST, K_OTHER_RULES, "true"), (CSS, APPEND, ".b-inp.b-inp-no-spin { appearance: auto; }\n")], None, None, 等价),
    ("D56", [(TEST, K_LIST_COMPUTED, K_LIST_EXPECT), (KEYS, KEYS_IF, '  if (e.key === "ArrowUp") e.preventDefault();\n')], None, None, 等价),
    # ───── 2026-12-04 第三次：第五轮评审 B4、C1（用户裁定要改）——改坏用例 ─────
    # 辅助函数实参里的对象字面量不拆（两处）；拆了但不是字面量的展开直接丢掉
    ("S70", TEST, T_NO_CALLSITE, T_CALLSITE_RAW, [(T4, E, "展开传进来")]),
    ("S86", TEST, T_VISIBLE, T_VISIBLE_OFF, [(T4, E, "展开传进来")]),
    ("S71", TEST, T_VISIBLE, T_VISIBLE_DROP, [(T4, A, "判不了的要报错")]),
    # 登记表：包装件那几个标签名取不到
    ("S76", TEST, T_WRAPPER_TAGS, T_WRAPPER_TAGS_OFF, [(T4, A, "登记的包装件按输入框查")]),
    # 样本那条用例自带的登记表（C1）：换成「和真实登记表拼在一起」，样本里登记的数目对不上，样本那条用例自己红
    ("S83", TEST, T_REG_TABLE, T_REG_TABLE_CONCAT, [(T4, A, "按文件比数目只管留空的登记")]),
    # 下面两个是「改坏用例＋把真实登记里 SpInput 那条删掉」两处一起改：样本那条用例得红——说明样本是不是真的不看真实登记表
    # （只改用例不删登记，原样源码上看不出分别：这正是要守的性质，所以两处一起改）
    ("S84", [(TEST, T_REG_TABLE, T_REG_TABLE_REAL), (TEST, ENTRY_SP, "")], None, None, [(T3, E, "TYPE_FROM_CALLER"), (T4, E, "展开传进来")]),  # 样本那条用例也跟着红：样本写的是 SpInput，真实登记里没了它，样本里的内部 <input> 就成了没登记的
    ("S85", [(TEST, T_WRAP_TABLE, T_WRAP_TABLE_REAL), (TEST, ENTRY_SP, "")], None, None, [(T4, E, "内部找不到")]),
    # 只把真实登记里 SpInput 那一条删掉（源码不动）：第三条红（ui.tsx 里 SpInput 内部那个 <input {...rest} /> 没登记了），
    # 样本那条用例不红——改以前样本那条跟着红（第五轮评审 C1「两条报错打架」的第二步：照提示删了登记，第五条又红）
    ("S87", TEST, ENTRY_SP, "", [(T3, E, "TYPE_FROM_CALLER")]),
    # 放行的位置：留空登记的那几个不认、带标签名的那一个不认——登记的内部实现当场被当成没登记
    ("S77", TEST, T_REG_POS_BLANK, "", [(T3, E, "TYPE_FROM_CALLER")]),
    ("S78", TEST, T_REG_POS_WRAP, "", [(T3, E, "TYPE_FROM_CALLER")]),
    # 归留空登记管的内部 <input>：一个都不算；不分文件全算。文件是不是留空登记过的：一律不是；带标签名的也算
    ("S72", TEST, T_BLANK_HELPER, T_BLANK_HELPER_OFF, [(T3, E, "TYPE_FROM_CALLER"), (R, A, "登记用不上了"), (T4, E, "展开传进来")]),
    ("S73", TEST, T_BLANK_HELPER, T_BLANK_HELPER_ALWAYS, [(R, A, "比登记的多"), (T4, A, "按文件比数目只管留空的登记")]),
    ("S74", TEST, T_BLANK_REG, T_BLANK_REG_FALSE, [(T3, E, "TYPE_FROM_CALLER"), (R, A, "登记用不上了"), (T4, E, "展开传进来")]),
    ("S75", TEST, T_BLANK_REG, T_BLANK_REG_TAGGED, [(T3, E, "展开的不是所在函数的参数"), (R, E, "展开的不是所在函数的参数"), (T4, A, "按文件比数目只管留空的登记")]),  # ui.tsx 算留空登记的文件：SpDateInput 内部那一个（展开的是解构出来的 rest）被当成辅助函数，它展开的不是所在函数的参数
    # 按文件比数目（只比留空的登记）：里面有的一律记 0；带标签名的登记也比；多出来的、不在了的两个方向各去掉一个
    ("S79", TEST, T_INSIDE, T_INSIDE_ZERO, [(R, A, "登记用不上了"), (T4, A, "按文件比数目只管留空的登记")]),
    ("S80", TEST, T_REG_COUNT, T_REG_COUNT_ALL, [(R, A, "登记用不上了"), (T4, A, "按文件比数目只管留空的登记")]),
    ("S81", TEST, NOT_REG, NOT_REG_OFF, [(T4, A, "按文件比数目只管留空的登记")]),
    ("S82", TEST, NO_LONGER, NO_LONGER_OFF, [(T4, A, "按文件比数目只管留空的登记")]),
    # 双变异体：把拦着的断言弄瞎/删掉，同时做上面一个改坏——用例应当全过
    ("D60", [(TEST, T_VISIBLE, T_VISIBLE_OFF), (TEST, T4_SPREAD_COMPUTED, T4_SPREAD_EXPECT)], None, None, 等价),
    ("D62", [(TEST, T_REG_COUNT, T_REG_COUNT_ALL), (TEST, T_PROBLEM_HEAD, T_PROBLEM_BLIND), (TEST, R_PROBLEMS_ASSERT, R_PROBLEMS_NONE)], None, None, 等价),  # 带标签名的登记也比数目（第五轮评审 C1 的老样子）：真实源码上 ui.tsx「登记用不上了」、样本那一条断言的五项里有四项跟着变——这两处弄瞎才全过
    ("D63", [(TEST, T_BLANK_HELPER, T_BLANK_HELPER_ALWAYS), (TEST, T_PROBLEM_CALL_2, T_PROBLEM_NONE), (TEST, R_PROBLEMS_ASSERT, R_PROBLEMS_NONE), (TEST, U["没写 type、只带展开属性"], ""), (TEST, U["展开属性排在 type 后面的文本框"], ""), (TEST, U["夹在两个展开属性中间"], ""), (TEST, U["展开属性排在 type 后面的数字框"], ""), (TEST, U["登记文件里未登记的展开属性"], ""), (TEST, U["包装件改固定type被未登记包装件顶替"], "")], None, None, 等价),  # 不分文件全算：没登记的文件里那些 <input {...p} /> 也被按位置放行——真实源码上 ui.tsx「比登记的多」、样本里第 2 个、还有六行「展开传进来」的样本，这几处都弄瞎／删掉才全过
    # ───── 真实注册页上验 B4：inp(…) 的实参里展开对象字面量的，不是数字输入框的不报（改以前报「展开传进来」）、是数字的照查步长 ─────
    ("W65", REGISTER, REG_INP, REG_INP_LITERAL_SPREAD, 等价),
    ("W66", REGISTER, REG_INP, REG_INP_LITERAL_SPREAD_NUMBER, [(T3, A, "app/register/page.tsx")]),
    # ───── 2026-12-04 第四次：第六轮评审给的写法（X 组）——改坏源码。评审在 05f76c0c2 的用例上实跑过：X01–X06、X09–X13 全过（用例没拦住），X07、X08、X14 开头的是误红 ─────
    # 提交页不引入 bids.css；把那两个属性注释掉（行注释、块注释）；页面里另定义一个同名的把引入的盖住；后面再写一遍把它们盖掉
    ("X01", SUBMIT, 'import "@/styles/pages/bids.css";\n', "", [(K, A, "bids.css")]),
    ("X02", [(SUBMIT, SUBMIT_NO_SPIN, '                            // className="b-inp-no-spin"\n'), (SUBMIT, SUBMIT_KEYS, "                            // onKeyDown={ignoreStepKeys}\n")], None, None, [(K, A, "b-inp-no-spin")]),
    ("X02a", SUBMIT, SUBMIT_NO_SPIN, '                            // className="b-inp-no-spin"\n', [(K, A, "b-inp-no-spin")]),
    ("X02b", SUBMIT, SUBMIT_KEYS, "                            // onKeyDown={ignoreStepKeys}\n", [(K, A, "ignoreStepKeys")]),
    ("X03", SUBMIT, SUBMIT_KEYS, "                            /* onKeyDown={ignoreStepKeys} */\n", [(K, A, "ignoreStepKeys")]),
    ("X03a", SUBMIT, SUBMIT_NO_SPIN, '                            /* className="b-inp-no-spin" */\n', [(K, A, "b-inp-no-spin")]),
    ("X04", SUBMIT, "function BidSubmitInner() {\n", "function BidSubmitInner() {\n  const ignoreStepKeys = () => {};\n", [(K, A, "恰好两处")]),
    ("X05", SUBMIT, SUBMIT_PLACEHOLDER, SUBMIT_PLACEHOLDER + '                            className=""\n', [(K, A, "b-inp-no-spin")]),
    ("X06", SUBMIT, SUBMIT_PLACEHOLDER, SUBMIT_PLACEHOLDER + "                            onKeyDown={undefined}\n", [(K, A, "ignoreStepKeys")]),
    ("X09", SUBMIT, 'import "@/styles/pages/bids.css";\n', 'import "@/styles/pages/other.css";\n', [(K, A, "bids.css")]),
    ("X16", SUBMIT, SUBMIT_TYPE_MIN + SUBMIT_STEP + SUBMIT_NO_SPIN, SUBMIT_NO_SPIN + "                            {...form}\n" + SUBMIT_TYPE_MIN + SUBMIT_STEP, [(K, A, "后面跟了展开属性")]),  # className 后面跟了展开属性，可能被它盖掉（type、步长也挪到展开属性后面，不然先撞上「属性是展开传进来」那一道）
    # 样式表：包进条件块；写在后面的规则把外观改回去；注释紧跟在数字后面；别的选择器也动这个类的外观
    ("X10", [(CSS, CSS_RULE, "@media print {\n" + CSS_RULE), (CSS, CSS_PSEUDO, CSS_PSEUDO + "}\n")], None, None, [(K, A, "appearance")]),
    ("X11", CSS, APPEND, ".b-inp-no-spin { appearance: auto; -moz-appearance: auto; }\n.b-inp-no-spin::-webkit-inner-spin-button, .b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: inner-spin-button; }\n", [(K, A, "appearance")]),
    ("X11b", CSS, APPEND, ".b-inp.b-inp-no-spin { appearance: auto; }\n", [(K, A, "appearance")]),
    ("X12", CSS, CSS_RULE, ".b-inp-no-spin { margin: 0/* appearance: textfield; -moz-appearance: textfield; */ }\n", [(K, A, "appearance")]),
    ("X12b", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { margin: 0/* -webkit-appearance: none; */ }\n", [(K, A, "appearance")]),
    ("X13", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { margin: 0/*-webkit-appearance: none;*/ }\n", [(K, A, "appearance")]),
    # 换写法不改行为的：类名写在花括号里、引入用单引号、块末不写分号、注释正常写在声明之间、别的规则里带分号花括号的字符串、别的条件块（前、后）、注册页多一个「展开后面自己写了 type 和步长」的辅助函数
    ("X07", SUBMIT, SUBMIT_NO_SPIN, '                            className={"b-inp-no-spin"}\n', 等价),
    ("X08", SUBMIT, SUBMIT_IMPORT, "import { ignoreStepKeys } from '@/lib/ignore-step-keys';\n", 等价),
    ("X14", CSS, CSS_RULE, ".b-inp-no-spin { -moz-appearance: textfield; appearance: textfield }\n", 等价),
    ("X14b", CSS, CSS_PSEUDO, ".b-inp-no-spin::-webkit-inner-spin-button,\n.b-inp-no-spin::-webkit-outer-spin-button { -webkit-appearance: none }\n", 等价),
    ("X14c", CSS, CSS_RULE, ".b-inp-no-spin { margin: 0; /* appearance 写在这里 */ appearance: textfield; -moz-appearance: textfield; }\n", 等价),
    ("X14d", CSS, CSS_RULE, '.__x::after { content: "a;{/*b}c\\"d"; color: red; }\n' + CSS_RULE, 等价),
    ("X14e", CSS, CSS_RULE, "@media (max-width: 640px) { .__y { color: red } }\n" + CSS_RULE, 等价),
    ("X14f", CSS, APPEND, "@media print {\n  .b-inp-no-spin { appearance: auto; }\n}\n", 等价),  # 只在打印时改回去：屏幕上照样藏掉
    ("X15", REGISTER, APPEND, '\nconst __extraNum = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} type="number" step={0.01} />;\nconst __useNum = () => __extraNum({ placeholder: "数" });\n', 等价),
    # 第七轮评审（审 1cf4b9eb7）给的写法：规则体内原生嵌套块后的覆盖/合法写法、只带内联 type 的具名导入绕过 bids.css、注释拆断属性名
    ("X17", CSS, APPEND, ".b-inp-no-spin { &:focus { outline: none; } appearance: auto; -moz-appearance: auto; }\n", [(K, A, "appearance")]),
    ("X17b", CSS, CSS_RULE, ".b-inp-no-spin { &:focus { outline: none; } appearance: textfield; -moz-appearance: textfield; }\n", 等价),
    ("X18", SUBMIT, 'import "@/styles/pages/bids.css";\n', 'import { type Unused } from "@/styles/pages/bids.css";\n', [(K, A, "bids.css")]),
    ("X19", CSS, CSS_RULE, ".b-inp-no-spin { ap/**/pearance: text/**/field; -moz-appearance: textfield; }\n", [(K, A, "appearance")]),
    # ───── 2026-12-04 第四次：第六轮评审后新加的辅助函数与还原——改坏用例 ─────
    # 样本跑完不还原：哨兵用例（第 7 条）当场红
    ("S88", TEST, "    sampleEntries.length = 0;\n", "", [(C, A, "sampleEntries")]),
    ("S89", TEST, "    known.clear();\n", "", [(C, A, "缓存里")]),
    # 按文件比数目只数 type 由调用方给的辅助函数
    ("S90", TEST, "const typeFromCallerInner = (inner: Inner) =>\n  !inner.after.some(", "const typeFromCallerInner = (inner: Inner) =>\n  Boolean(inner) || !inner.after.some(", [(T4, A, "")]),
    ("S91", TEST, ': ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : "") === "type",', ': "") === "type",', [(T4, A, "")]),
    ("S92", TEST, T_INSIDE, T_INSIDE_UNFILTERED, [(T4, A, "按文件比数目只管留空的登记")]),
    ("D64", [(TEST, T_INSIDE, T_INSIDE_UNFILTERED), (TEST, T_PROBLEM_CALL_6, T_PROBLEM_NONE)], None, None, 等价),
    # cssDeclarations 的几条规矩各弄坏一处：样本那条用例当场红
    ("S93", TEST, 'if (c === "/" && css[i + 1] === "*") {', 'if (false && c === "/" && css[i + 1] === "*") {', [(T4, A, "样式表按规则看")]),
    ("S94", TEST, 'if (c === "/" && css[i + 1] === "*") {', 'if (c === "/" && css[i + 1] === "*" && !/[0-9A-Za-z]/.test(css[i - 1] ?? "")) {', [(T4, A, "样式表按规则看")]),  # 退回 JS 口径：数字后面紧跟的 /* 不当注释
    ("S95", TEST, 'else if (c === \'"\' || c === "\'") {', 'else if (false && (c === \'"\' || c === "\'")) {', [(T4, A, "样式表按规则看")]),
    ("S96", TEST, 'if (selectors[0].trimStart().startsWith("@")) {', 'if (false && selectors[0].trimStart().startsWith("@")) {', [(T4, A, "样式表按规则看")]),
    ("S97", TEST, 'else if (c === ";" && parens <= 0 && selectors[0].trimStart().startsWith("@")) selectors = [""];', 'else if (false && c === ";" && parens <= 0 && selectors[0].trimStart().startsWith("@")) selectors = [""];', [(T4, A, "样式表按规则看")]),
    ("S97b", TEST, 'else if (c === ";" && parens <= 0 && selectors[0].trimStart().startsWith("@")) selectors = [""];', 'else if (c === ";" && selectors[0].trimStart().startsWith("@")) selectors = [""];', [(T4, A, "样式表按规则看")]),  # @import 无引号 url 里的分号提前截断
    ("S98a", TEST, 'else if (c === "," && parens <= 0) selectors.push("");', 'else if (c === ",") selectors.push("");', [(T4, A, "样式表按规则看")]),
    ("S98b", TEST, 'else if (c === ";" && parens <= 0) declarations.push("");', 'else if (c === ";") declarations.push("");', [(T4, A, "样式表按规则看")]),
    ("S99", TEST, 'props.set(decl.slice(0, colon).trim().toLowerCase(), squash(decl.slice(colon + 1).replace(/!\\s*important\\s*$/i, "")));', 'if (!props.has(decl.slice(0, colon).trim().toLowerCase())) props.set(decl.slice(0, colon).trim().toLowerCase(), squash(decl.slice(colon + 1).replace(/!\\s*important\\s*$/i, "")));', [(T4, A, "样式表按规则看")]),  # 前面的盖过后面的（反了）
    ("S100", TEST, "decl.slice(0, colon).trim().toLowerCase()", "decl.slice(0, colon).trim()", [(T4, A, "样式表按规则看")]),
    ("S101", TEST, '.replace(/!\\s*important\\s*$/i, "")', "", [(T4, A, "样式表按规则看")]),
    # identifierCount、importsOf、resolveImport 各弄坏一处
    ("S102", TEST, "    ts.forEachChild(node, visit);\n  };\n  visit(sf);\n  return n;\n", "    void node;\n  };\n  visit(sf);\n  return n;\n", [(K, A, "恰好两处"), (T4, A, "数的是语法树里的标识符")]),
    ("S103", TEST, "|| st.importClause?.isTypeOnly) return [];", "|| false) return [];", [(T4, A, "顶层的运行时 import")]),
    ("S104", TEST, ".filter((e) => !e.isTypeOnly)", ".filter(() => true)", [(T4, A, "顶层的运行时 import")]),
    ("S105", TEST, 'if (from.startsWith("@/")) return from.slice(2);', 'if (false && from.startsWith("@/")) return from.slice(2);', [(K, A, "按这个名字引入"), (T4, A, "顶层的运行时 import")]),
    ("S106", TEST, 'if (from.startsWith("./") || from.startsWith("../")) return posix.normalize(posix.join(posix.dirname(file), from));', 'if (false && from.startsWith("./")) return posix.normalize(posix.join(posix.dirname(file), from));', [(T4, A, "顶层的运行时 import")]),
    # 第七轮评审补强：规则体内嵌套跳过、注释换成空格、只带内联 type 的具名引入擦除
    ("S107", TEST, '    } else if (c === "{") {\n      nested = 1;\n      declarations[declarations.length - 1] = "";', '    } else if (false && c === "{") {\n      nested = 1;\n      declarations[declarations.length - 1] = "";', [(T4, A, "样式表按规则看")]),
    ("S108", TEST, '      if (!skipping && !nested) {\n        if (inBody) declarations[declarations.length - 1] += " ";\n        else selectors[selectors.length - 1] += " ";\n      }\n', "", [(T4, A, "样式表按规则看")]),
    ("S109", TEST, "    if (st.importClause && !st.importClause.name && !(bindings && ts.isNamespaceImport(bindings)) && names.length === 0) return [];\n", "", [(T4, A, "顶层的运行时 import")]),
]


def build_mirror():
    if ROOT.exists():
        for p in ROOT.rglob("node_modules"):
            if p.is_symlink():
                p.unlink()
        shutil.rmtree(ROOT)
    ROOT.mkdir(parents=True)
    PRISTINE.mkdir()
    shutil.copytree(WORKSPACE_APP / "src", PRISTINE / "src")
    for name in ("package.json", "tsconfig.json"):
        shutil.copy2(WORKSPACE_APP / name, PRISTINE / name)
    n = sum(1 for _ in (PRISTINE / "src").rglob("*") if _.is_file())
    return n


def fresh_work():
    if WORK.exists():
        if (WORK / "node_modules").is_symlink():
            (WORK / "node_modules").unlink()
        shutil.rmtree(WORK)
    shutil.copytree(PRISTINE, WORK)
    os.symlink(WORKSPACE_APP / "node_modules", WORK / "node_modules")


def parse(out):
    """node:test 的 TAP：每条用例 → (ok / not ok, 名字，错误类型，那一段原文)"""
    rows = []
    lines = out.split("\n")
    i = 0
    while i < len(lines):
        m = re.match(r"^(ok|not ok) (\d+) - (.*)$", lines[i])
        if not m:
            i += 1
            continue
        block = []
        j = i + 1
        while j < len(lines) and not block_end(lines[j]) and not lines[j].startswith("#"):
            block.append(lines[j])
            j += 1
        text = "\n".join(block)
        km = re.search(r"^\s+name: '(.*)'$", text, re.M)
        # 断言挂的块里有 name: 'AssertionError'；用例里直接抛出来的普通错误没有这一行，按 Error 认
        rows.append((m.group(1), m.group(3), km.group(1) if km else E, text))
        i = j
    return rows


def block_end(line):
    """每条用例后面的块到「两个空格加 ...」那一行为止。
    断言差异长的时候 node 拿一行省略号（缩进四个空格的 ...）代替中间几行——那不是块的结束。只看去了空格等不等于 ... 会把块截在
    name: 之前，断言挂的就被记成用例自己抛的 Error（2026-12-04 实录：步长样本加到 14 行以后 S13、S14 被记成「红的原因不对」）"""
    return line.rstrip() == "  ..."


def run():
    r = subprocess.run(
        ["node_modules/.bin/tsx", "--test", "--test-reporter=tap", TEST],
        cwd=WORK, capture_output=True, text=True, timeout=180,
    )
    return parse(r.stdout + r.stderr), r.returncode


def apply(changes):
    """按清单改镜像里的文件，返回改动说明"""
    notes = []
    for rel, old, new in changes:
        path = WORK / rel
        if old is None:
            assert not path.exists(), f"{rel} 已存在"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(new, encoding="utf-8")
            notes.append(f"新建 {rel}")
            continue
        src = path.read_text(encoding="utf-8")
        if old == APPEND:
            path.write_text(src + new, encoding="utf-8")
            notes.append(f"{rel} 末尾追加 {new.strip()[:70]!r}")
            continue
        assert src.count(old) == 1, f"原文在 {rel} 里出现 {src.count(old)} 次，应恰好一次：{old[:60]!r}"
        path.write_text(src.replace(old, new), encoding="utf-8")
        notes.append(f"{rel}：{old.strip()[:70]!r} → {new.strip()[:70]!r}")
    return "；".join(notes)


def judge(mid, change, expect, rows, code):
    """按指望给这一个变异体的结果归类，返回 (类别, 要打印的几行)"""
    failed = [r for r in rows if r[0] != "ok"]
    ran = len(rows)
    tail = [f"      ✖ {r[1]}（{r[2]}）" for r in failed]
    if expect is 等价:
        if failed or code != 0 or ran != N_TESTS:
            return "eq_fail", [f"{mid}  等价·误报（挂了 {len(failed)} 条，应跑完 {N_TESTS} 条、实际 {ran} 条）  {change}"] + tail
        return "eq_pass", [f"{mid}  等价·通过  {change}"]
    misses = []
    for name, kind, snippet in expect:
        hit = next((r for r in failed if name in r[1]), None)
        if hit is None:
            misses.append(f"「{name}」没挂")
        elif kind and hit[2] != kind:
            misses.append(f"「{name}」挂的是 {hit[2]}，应是 {kind}")
        elif snippet and snippet not in hit[3]:
            misses.append(f"「{name}」原因里没有 {snippet!r}")
    if not failed:
        return "survived", [f"{mid}  存活（全过）  {change}"]
    if misses:
        return "wrong", [f"{mid}  挂了但原因不对：{'；'.join(misses)}  {change}"] + tail
    return "killed", [f"{mid}  杀死  {change}"] + tail


def main(prefixes):
    n = build_mirror()
    print(f"镜像：从工作区拷了 {n} 个源码文件；每跑一个变异体重拷一份")
    fresh_work()
    rows, code = run()
    bad = [r for r in rows if r[0] != "ok"]
    assert len(rows) == N_TESTS and not bad and code == 0, f"原样对照应是 {N_TESTS} 条全过，实际：{[(r[0], r[1]) for r in rows]}"
    print(f"原样对照：{N_TESTS} 条全过")
    # 用例里要改坏的每一行原文、要删掉的每一行样本，都得在用例里恰好出现一次——写错一个字，那个变异体就成了原样（会被记成「存活」或者「等价·通过」）
    pristine_test = (PRISTINE / TEST).read_text(encoding="utf-8")
    for mid, spec, old, new, expect in MUTANTS:
        for rel, o, n in spec if isinstance(spec, list) else [(spec, old, new)]:
            if rel == TEST and o not in (None, APPEND):
                cnt = pristine_test.count(o)
                assert cnt == 1, f"{mid}：用例里的原文出现 {cnt} 次，应恰好一次：{o[:70]!r}"
    print("开工前核对：改坏用例、删样本用的原文都在用例里恰好出现一次")
    counts = {"killed": 0, "survived": 0, "wrong": 0, "eq_pass": 0, "eq_fail": 0}
    for mid, spec, old, new, expect in MUTANTS:
        if prefixes and not any(mid.startswith(p) for p in prefixes):
            continue
        fresh_work()
        try:
            change = apply(spec if isinstance(spec, list) else [(spec, old, new)])
        except AssertionError as e:
            counts["wrong"] += 1
            print(f"{mid}  改不动：{e}", flush=True)
            continue
        try:
            rows, code = run()
        except subprocess.TimeoutExpired:
            counts["wrong"] += 1
            print(f"{mid}  超时（180 秒）  {change}", flush=True)
            continue
        kind, lines = judge(mid, change, expect, rows, code)
        counts[kind] += 1
        print("\n".join(lines), flush=True)
    total = sum(counts.values())
    print(f"\n变异体 {total}；指望挂的里面杀死 {counts['killed']}、存活 {counts['survived']}、红的原因不对 {counts['wrong']}；等价的里面通过 {counts['eq_pass']}、误报 {counts['eq_fail']}")


if __name__ == "__main__":
    main(sys.argv[1:])
