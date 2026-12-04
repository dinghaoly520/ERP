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
A = "AssertionError"  # 断言挂的
E = "Error"  # 用例自己读不懂源码、主动报错
TE = "TypeError"  # 改坏以后用例自己崩了（读 undefined 的属性）
等价 = "等价"
APPEND = "<<追加到文件末尾>>"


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
REG_EXTRA_SPREAD = '\nexport const __x = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\nexport const __y = __x({ placeholder: "提示" });\n'  # 多出一个「属性整个展开」的 <input>，所在的函数有函数调用（辅助函数那一头的检查放得过）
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
T_WRAPPER_SCAN = 'if (tag === "input" || WRAPPER_TAGS.includes(tag)) {'
T_WRAPPER_SCAN_OFF = 'if (tag === "input") {'
T_INLINE_OBJ = "ts.isJsxSpreadAttribute(p) && ts.isObjectLiteralExpression(p.expression)"
T_INLINE_OBJ_OFF = "false"
T_HELPER_SCAN = "if (!TYPE_FROM_CALLER.some(([file, tag]) => file === source.file && !tag)) return [];"
T_HELPER_SCAN_OFF = "if (true) return [];"
T_PARAM_AT = "const paramAt = fn ? fn.parameters.findIndex((p) => p.name.getText(sf) === spread.expression.getText(sf)) : -1;"
T_PARAM_AT_OFF = "const paramAt = fn ? fn.parameters.length - 1 : -1;"
T_PARAM_MUST = "if (paramAt < 0 || !name) {"
T_PARAM_MUST_OFF = "if (false) {"
T_CALL_NAME = 'if (call.expression.getText(sf) !== name) continue;'
T_CALL_NAME_OFF = "if (false) continue;"
T_NO_ARG = "      if (!arg) continue;"
T_NO_ARG_OFF = "      if (false) continue;"
T_OBJ_ARG = "if (!ts.isObjectLiteralExpression(arg)) {"
T_OBJ_ARG_OFF = "if (false) {"
T_HELPER_USED = "if (asComponent || !calls.some((c) => c.expression.getText(sf) === name)) {"
T_HELPER_USED_OFF = "if (false) {"
T_DYN_EXEMPT = 'if (type.kind === "expr" && !type.literals) return false;'
T_DYN_EXEMPT_OFF = "if (false) return false;"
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
T_RAW_REG = 'if (!TYPE_FROM_CALLER.some(([file]) => file === tag.file)) {'
T_RAW_REG_OFF = "if (false) {"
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
BINDING = "(sourceOf(file)?.src ?? \"\").includes(`function ${wrapperTag}(`),"
BINDING_OFF = "(sourceOf(file)?.src ?? \"\").length >= 0,"
# 用例里的样本行和期望（双变异体用：删掉样本行、或者把期望改了，看改坏的那一处是不是正被这一行拦着）
T4_INLINE_SAMPLE = '''        '<input {...{ type: "number", step: 0.5 }} />',\n'''
T4_TEXT_INLINE_SAMPLE = '''        '<input type="text" {...{ className: "x" }} />',\n'''
T4_CASE_SAMPLE = '''        '<input type="Number" step={0.5} />',\n'''
T4_RAW_EXPECT = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "21:0.5", "23:0.5", "25:"],' + "\n"
T4_RAW_EXPECT_NO21_22 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "21:0.5", "23:"],' + "\n"  # 第 21、22 行都删了，后面的提前两行
T4_RAW_EXPECT_NO20 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:", "16:", "17:", "18:0.5", "19:0.5", "20:0.5", "22:0.5", "24:"],' + "\n"  # 删掉第 20 行以后，后面的提前一行
T4_WRAP_EXPECT = '    ["2:", "3:0.5"],\n'
T4_HELPER_EXPECT = '    ["6:", "7:0.5", "9:0.5"],\n'
T4_EMPTY_EXPECT = "    [],\n"
T4_PAREN_A = '''        '<input type={(a ? "text" : "password")} />',\n'''
T4_PAREN_B = '''        '<input type={(mode === "num" ? "number" : "text")} step={0.25} />',\n'''
T4_PAREN_C = '''        '<input type={("a)")} />',\n'''  # 括号里包的是一个字面
T4_DYN_EXPECT = '''    ["2:0.5", "3:0.01", "5:0.25", "7:0.5"],\n'''
T4_DYN_EXPECT_NO5 = '''    ["2:0.5", "3:0.01", "5:0.5"],\n'''  # 删掉第 4、5 行以后，第 7 行成了第 5 行
T4_CREATE_EXPECT = '    ["b.tsx:1", "c.tsx:1", "d.tsx:1"],\n'
T1_STEP = '    price[0].step,\n    "0.0001",\n'
T1_STEP_BLIND = '    price[0].step,\n    price[0].step,\n'
T2_BLIND = 'assert.equal(price[0].step, "0.01",'
T2_BLIND_OFF = 'assert.equal(price[0].step, price[0].step, "0.01",'
T3_MISSING = "    missing,\n    [],\n"
T3_MISSING_OFF = "    [],\n    [],\n"
# 「判不了的」样本里的各行（原文；删掉整行用）
U = {
    "没写 type、只带展开属性": r'''    ["样本.tsx", "<input {...props} />;", /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "展开属性排在 type 后面的文本框": r'''    ["样本.tsx", '<input type="text" {...props} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "夹在两个展开属性中间": r'''    ["样本.tsx", '<input {...a} type="number" step={0.5} {...b} />;', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "展开属性排在 type 后面的数字框": r'''    ["样本.tsx", '<input type="number" step={0.5} {...rest} />;', /样本\.tsx:1：<input> 的属性是展开传进来.*TYPE_FROM_CALLER/],''' + "\n",
    "步长写在展开属性前面": r'''    ["样本.tsx", '<input step="0.01" {...rest} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],''' + "\n",
    "没写步长、后面跟展开属性": r'''    ["样本.tsx", '<input {...a} type="number" />;', /样本\.tsx:1.*展开属性排在步长的后面.*把 step 写到展开属性的后面/],''' + "\n",
    "包装件上的动态 type 带展开属性": r'''    ["components/ui.tsx", "<SpInput type={kind} {...p} />;", /components\/ui\.tsx:1：<SpInput> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "登记页里没人调用的组件": r'''    ["app/register/page.tsx", "const k = (p: string, kind: string) => <input type={kind} {...p} />;", /app\/register\/page\.tsx:1：k .*没有对它的函数调用.*TYPE_FROM_CALLER/],''' + "\n",
    "辅助函数被当组件写": r'''    ["app/register/page.tsx", `${helper}\nconst v = <inp value={basic.name} />;`, /app\/register\/page\.tsx:2：inp .*把它当组件写在 JSX 里.*TYPE_FROM_CALLER/],''' + "\n",
    "辅助函数没人调用": r'''    ["app/register/page.tsx", 'const inp = (v: string, extra: React.InputHTMLAttributes<HTMLInputElement>) => <input value={v} {...extra} />;', /app\/register\/page\.tsx:1：inp .*没有对它的函数调用.*TYPE_FROM_CALLER/],''' + "\n",
    "包装件上的动态 type": r'''    ["components/ui.tsx", `${wrapper}\n<SpInput type={kind} />;`, /components\/ui\.tsx:7：<SpInput> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "包装件属性整个展开": r'''    ["components/ui.tsx", "<SpInput {...props} />;", /components\/ui\.tsx:1：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "包装件展开属性在 type 后": r'''    ["components/ui.tsx", '<SpInput type="text" {...props} />;', /components\/ui\.tsx:1：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "辅助函数调用处的动态 type": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { type: props.kind });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的 type 是动态值（props\.kind）.*DYNAMIC_TYPE_NOT_NUMBER/],''' + "\n",
    "辅助函数参数不是对象字面量": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", extra);`, /app\/register\/page\.tsx:11：inp\(…\) 的第 4 个参数不是对象字面量（extra）/],''' + "\n",
    "辅助函数调用处的展开属性": r'''    ["app/register/page.tsx", `${helper}\nconst f = inp(basic.name, set, "提示", { ...extra });`, /app\/register\/page\.tsx:11：<inp\(…\)> 的属性是展开传进来.*把 type 写出来/],''' + "\n",
    "辅助函数展开的不是参数": r'''    ["app/register/page.tsx", 'const inp = (v, set, ph) => (\n  <input className="reg-inp" {...props.row} />\n);', /app\/register\/page\.tsx:2：<input> 的属性是展开传进来的（\{\.\.\.props\.row\}）.*展开的不是所在函数的参数/],''' + "\n",
    "语法不对的样本": r'''    ["样本.tsx", '<input placeholder="a\\">b" type="number" />;', /读不懂 样本\.tsx:1：语法不对/],''' + "\n",
}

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
    ("W01", PASSWORD, '              type="password"\n              autoComplete="new-password"\n              placeholder="至少 8 位，含字母和数字"\n',
     '              type="number"\n              autoComplete="new-password"\n              placeholder="至少 8 位，含字母和数字"\n', [(T3, A, "password-reset-request-dialog.tsx:")]),
    ("W02", UI, APPEND, '\nexport const __pw = () => <SpInput type="number" />;\n', [(T3, A, "components/ui.tsx:")]),
    ("W03", PROBE_WRAP, None, NEW_SPREAD, [(T3, E, "__probe-wrap.tsx"), (T3, E, "TYPE_FROM_CALLER")]),
    # 包装件内部先写一个默认的 type="text"、展开属性还在后面：调用方照样能盖掉，仍是「type 由调用方给」——不该挂
    ("W04", UI, SP_INPUT, SP_INPUT_FIXED_A, 等价),
    ("W05", UI, SP_INPUT, SP_INPUT_FIXED_B, [(R, A, "登记用不上了")]),
    ("W06", PASSWORD, '              type="password"\n              autoComplete="new-password"\n              placeholder="再次输入新密码"\n',
     "              type={'password'}\n              autoComplete=\"new-password\"\n              placeholder=\"再次输入新密码\"\n", 等价),
    ("W07", UI, APPEND, '\nexport const __pw = () => <SpInput type="number" step={0.5} />;\n', 等价),
    # 辅助函数的调用处传了 type="number"：当数字输入框查步长（以前靠「留空的条目不许出现 "number" 字面」拦，现在查调用处）
    ("W08", REGISTER, REG_INP, REG_INP_NUMBER, [(T3, A, "app/register/page.tsx")]),
    ("W09", UI, APPEND, SECOND_SPREAD, [(R, A, "比登记的多")]),
    ("W10", REGISTER_TMP, TMP_INP, TMP_INP_TEXT, [(R, A, "登记用不上了")]),
    # 展开属性排在 type 后面的（JSX 里后面的盖掉前面的）：包装件调用处、没登记的文件里的原生 <input> 都要报错；
    # 展开属性排在 type 前面的照常判
    ("W18", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput type=\"text\" {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    ("W19", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} type=\"text\" />;\n", 等价),
    ("W20", PROBE_TRAILING, None, "export const P = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input type=\"text\" {...p} />;\n", [(T3, E, "TYPE_FROM_CALLER"), (R, A, "比登记的多")]),
    ("W11", UI, APPEND, "\nexport const __ps = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    # 辅助函数调用处：三元写法两头都是字面判得了，是数字的按没写步长报出来；常量不再是字面，用例不查它了；键加了引号的也算
    ("W12", REGISTER, REG_INP, '"营业执照上的企业全称", { type: isNum ? "number" : "text", onBlur: checkNameForCorrection }', [(T3, A, "app/register/page.tsx")]),
    ("W13", REGISTER_TMP, APPEND, '\nconst NUM = "number";\n', 等价),
    ("W14", REGISTER, REG_INP, '"营业执照上的企业全称", { "type": "number", onBlur: checkNameForCorrection }', [(T3, A, "app/register/page.tsx")]),
    # 包装件改了名，登记没跟
    ("W16", UI, "export function SpInput(", "export function SpTextInput(", [(R, A, "改了名")]),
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
    ("W21", REGISTER, REG_INP, REG_INP_VAR, [(T3, E, "不是对象字面量"), (R, E, "不是对象字面量")]),
    ("W22", REGISTER, REG_INP, REG_INP_SPREAD, [(T3, E, "的属性是展开传进来")]),
    ("W23", REGISTER, REG_HELPER_INPUT, REG_HELPER_NOT_PARAM, [(T3, E, "展开的不是所在函数的参数"), (R, E, "展开的不是所在函数的参数")]),
    ("W41", REGISTER_TMP, TMP_CALL, TMP_CALL_NUMBER, [(T3, A, "app/register-temporary/page.tsx")]),
    ("W40", REGISTER, APPEND, REG_EXTRA_SPREAD, [(R, A, "比登记的多")]),  # 留空的文件里多出一个这样的 <input>：按文件比数目才看得出
    ("W48", REGISTER, APPEND, REG_DYN_TRAILING, [(T3, E, "没有对它的函数调用"), (R, E, "没有对它的函数调用")]),
    # 留空的登记只管当函数调用的辅助函数：被当组件写在 JSX 里、一次都没被调用的——报错，让人按包装件登记标签名
    ("W52", REGISTER, APPEND, REG_INP_AS_COMPONENT, [(T3, E, "当组件写在 JSX 里"), (R, E, "当组件写在 JSX 里")]),
    ("W53", REGISTER_TMP, APPEND, TMP_UNCALLED_HELPER, [(T3, E, "没有对它的函数调用"), (R, E, "没有对它的函数调用")]),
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
    ("S12", TEST, T_SPREAD_POS, T_SPREAD_POS_OFF, [(R, A, "登记用不上了"), (T4, A, "判不了的要报错")]),
    # 包装件不查；对象字面量的展开不拆开
    ("S13", TEST, T_WRAPPER_SCAN, T_WRAPPER_SCAN_OFF, [(T4, A, "")]),
    ("S14", TEST, T_INLINE_OBJ, T_INLINE_OBJ_OFF, [(T4, E, "TYPE_FROM_CALLER")]),
    # 辅助函数：调用处不查；参数的位置一律当成最后一个；展开的不是参数也放过去；调用处的函数名不认；
    # 没传那个参数的不跳过；不是对象字面量的也往下走
    ("S15", TEST, T_HELPER_SCAN, T_HELPER_SCAN_OFF, [(T4, A, "")]),
    ("S16", TEST, T_PARAM_AT, T_PARAM_AT_OFF, [(T4, A, "")]),
    ("S17", TEST, T_PARAM_MUST, T_PARAM_MUST_OFF, [(T4, A, "判不了的要报错")]),
    ("S18", TEST, T_CALL_NAME, T_CALL_NAME_OFF, [(T3, E, "不是对象字面量"), (R, E, "不是对象字面量"), (T4, A, "")]),
    ("S19", TEST, T_NO_ARG, T_NO_ARG_OFF, [(T3, TE, ""), (R, TE, ""), (T4, TE, "")]),  # 报错那一句自己读了 undefined 的属性
    ("S20", TEST, T_OBJ_ARG, T_OBJ_ARG_OFF, [(T4, A, "判不了的要报错")]),
    # 「type 由调用方给」：动态 type 的先让路去掉；只认没写 type 的；大小比较反了
    # 动态 type 的先让路去掉：SpDateInput 内部那一个（登记过的动态 type，后面又跟着展开属性）被数成「type 由调用方给」，比登记的多
    ("S21", TEST, T_DYN_EXEMPT, T_DYN_EXEMPT_OFF, [(R, A, "比登记的多")]),
    ("S22", TEST, T_AFTER_TYPE, T_AFTER_TYPE_OFF, [(T4, A, "判不了的要报错")]),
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
    # ───── 双变异体：把用例里的一条断言弄瞎，同时做上面一个源码改动——用例应当全过 ─────
    # 「判不了的输入框都登记了」里的断言各弄瞎一次
    ("D01", [(TEST, NOT_REG, NOT_REG_OFF), (UI, APPEND, SECOND_SPREAD)], None, None, 等价),
    ("D02", [(TEST, NO_LONGER, NO_LONGER_OFF), (UI, SP_INPUT, SP_INPUT_FIXED_B)], None, None, 等价),
    ("D03", [(TEST, NOT_REG, NOT_REG_OFF), (REGISTER, APPEND, REG_EXTRA_SPREAD)], None, None, 等价),
    ("D04", [(TEST, PROOF, PROOF_OFF), (UI, 'type?: "date" | "datetime-local" | "time" | "month"', 'type?: "date" | "datetime-local" | "time" | "month" | "number"')], None, None, 等价),
    ("D05", [(TEST, ONLY_ONE, ONLY_ONE_OFF), (UI, APPEND, "\nexport const D2 = ({ type }: { type: string }) => <input type={type} />;\n")], None, None, 等价),
    ("D06", [(TEST, BINDING, BINDING_OFF), (UI, "export function SpInput(", "export function SpTextInput(")], None, None, 等价),
    # 提交页、多轮报价页、门户三条用例里比对步长的那一处弄瞎：步长写错、别的文件里新写数字输入框就没人报了
    ("D08", [(TEST, T1_STEP, T1_STEP_BLIND), (SUBMIT, 'step="0.0001"', 'step="0.01"')], None, None, 等价),
    ("D09", [(TEST, T2_BLIND, T2_BLIND_OFF), (QUOTE, "step={0.01}", "step={1}")], None, None, 等价),
    ("D10", [(TEST, T3_MISSING, T3_MISSING_OFF), (PROBE, None, probe('<input type="number" min={0} />'))], None, None, 等价),
    # 改坏用例 + 把拦着它的那一行样本删掉（或者把期望改了）——还全过，说明那一行样本正是拦住这个改坏的
    ("D11", [(TEST, T_INLINE_OBJ, T_INLINE_OBJ_OFF), (TEST, T4_INLINE_SAMPLE, ""), (TEST, T4_TEXT_INLINE_SAMPLE, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_NO21_22)], None, None, 等价),
    ("D12", [(TEST, T_CASE, T_CASE_OFF), (TEST, T4_CASE_SAMPLE, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_NO20)], None, None, 等价),
    ("D22", [(TEST, T_PAREN, T_PAREN_OFF), (TEST, T4_PAREN_A, ""), (TEST, T4_PAREN_B, ""), (TEST, T4_PAREN_C, ""), (TEST, T4_DYN_EXPECT, T4_DYN_EXPECT_NO5)], None, None, 等价),
    # 辅助函数的几处改坏：把辅助函数那一段样本的期望清空、连着的「判不了」样本删掉——还全过
    ("D13", [(TEST, T_PARAM_AT, T_PARAM_AT_OFF), (TEST, T4_HELPER_EXPECT, T4_EMPTY_EXPECT), (TEST, U["辅助函数调用处的动态 type"], ""), (TEST, U["辅助函数参数不是对象字面量"], ""), (TEST, U["辅助函数调用处的展开属性"], ""), (TEST, U["辅助函数展开的不是参数"], "")], None, None, 等价),
    ("D21", [(TEST, T_HELPER_SCAN, T_HELPER_SCAN_OFF), (TEST, T4_HELPER_EXPECT, T4_EMPTY_EXPECT), (TEST, U["辅助函数调用处的动态 type"], ""), (TEST, U["辅助函数参数不是对象字面量"], ""), (TEST, U["辅助函数调用处的展开属性"], ""), (TEST, U["辅助函数展开的不是参数"], ""), (TEST, U["辅助函数被当组件写"], ""), (TEST, U["辅助函数没人调用"], ""), (TEST, U["登记页里没人调用的组件"], "")], None, None, 等价),
    ("D14", [(TEST, T_STEP_OVERRIDE, T_STEP_OVERRIDE_OFF), (TEST, U["步长写在展开属性前面"], ""), (TEST, U["没写步长、后面跟展开属性"], "")], None, None, 等价),
    ("D15", [(TEST, T_DIAG, T_DIAG_OFF), (TEST, U["语法不对的样本"], "")], None, None, 等价),
    ("D16", [(TEST, T_CREATE, T_CREATE_OFF), (TEST, T4_CREATE_EXPECT, T4_EMPTY_EXPECT)], None, None, 等价),
    ("D17", [(TEST, T_OBJ_ARG, T_OBJ_ARG_OFF), (TEST, U["辅助函数参数不是对象字面量"], "")], None, None, 等价),
    ("D18", [(TEST, T_PARAM_MUST, T_PARAM_MUST_OFF), (TEST, U["辅助函数展开的不是参数"], "")], None, None, 等价),
    ("D19", [(TEST, T_DYN_EXEMPT, T_DYN_EXEMPT_OFF), (TEST, NOT_REG, NOT_REG_OFF)], None, None, 等价),
    ("D20", [(TEST, T_WRAPPER_SCAN, T_WRAPPER_SCAN_OFF), (TEST, T4_WRAP_EXPECT, T4_EMPTY_EXPECT), (TEST, U["包装件上的动态 type"], ""), (TEST, U["包装件上的动态 type 带展开属性"], ""), (TEST, U["包装件属性整个展开"], ""), (TEST, U["包装件展开属性在 type 后"], "")], None, None, 等价),
    ("D23", [(TEST, T_WRAP_THROW, T_WRAP_THROW_OFF), (TEST, U["包装件属性整个展开"], ""), (TEST, U["包装件展开属性在 type 后"], ""), (TEST, U["辅助函数调用处的展开属性"], "")], None, None, 等价),
    ("D24", [(TEST, T_RAW_REG, T_RAW_REG_OFF), (TEST, U["没写 type、只带展开属性"], ""), (TEST, U["展开属性排在 type 后面的文本框"], ""), (TEST, U["夹在两个展开属性中间"], ""), (TEST, U["展开属性排在 type 后面的数字框"], "")], None, None, 等价),
    ("D25", [(TEST, T_AFTER_TYPE, T_AFTER_TYPE_OFF), (TEST, U["展开属性排在 type 后面的文本框"], ""), (TEST, U["夹在两个展开属性中间"], ""), (TEST, U["展开属性排在 type 后面的数字框"], ""), (TEST, U["包装件展开属性在 type 后"], "")], None, None, 等价),
    ("D26", [(TEST, T_HELPER_USED, T_HELPER_USED_OFF), (TEST, U["辅助函数被当组件写"], ""), (TEST, U["辅助函数没人调用"], ""), (TEST, U["登记页里没人调用的组件"], "")], None, None, 等价),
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
        if failed or code != 0 or ran != 5:
            return "eq_fail", [f"{mid}  等价·误报（挂了 {len(failed)} 条，跑完 {ran} 条）  {change}"] + tail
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
    assert len(rows) == 5 and not bad and code == 0, f"原样对照应是 5 条全过，实际：{[(r[0], r[1]) for r in rows]}"
    print("原样对照：5 条全过")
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
