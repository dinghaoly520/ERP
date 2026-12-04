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

用法：python3 -I 变异自查脚本.py [编号前缀...]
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
等价 = "等价"
APPEND = "<<追加到文件末尾>>"

SUBMIT_STEP = '                            step="0.0001"\n'
QUOTE_STEP = "                          step={0.01}\n"
REGISTRY_LINE = r'  ["components/ui.tsx", "type", /function SpDateInput\(\{[^}]*\}: [^{]*\{ type\?: "date" \| "datetime-local" \| "time" \| "month"(?!\s*\|)/, "SpDateInput：属性把 type 限定为 date / datetime-local / time / month"],' + "\n"
REG_WRAP = '  ["components/ui.tsx", "SpInput", "SpInput 的内部实现：把 rest 原样转给 <input>"],\n'
SP_INPUT = '<input className={cn("neu-input", className)} {...rest} />'
SP_INPUT_FIXED_A = '<input type="text" className={cn("neu-input", className)} {...rest} />'
SP_INPUT_FIXED_B = '<input className={cn("neu-input", className)} {...rest} type="text" />'
SECOND_SPREAD = "\nexport const I = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\n"
NEW_SPREAD = "export const W = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input {...p} />;\n"
REG_INP = '"营业执照上的企业全称", { onBlur: checkNameForCorrection }'
REG_INP_NUMBER = '"营业执照上的企业全称", { type: "number", onBlur: checkNameForCorrection }'
TMP_INP = '<input className="reg-inp" value={v} placeholder={ph} onChange={(e) => setKey(e.target.value)} {...extra} />'
TMP_INP_TEXT = '<input type="text" className="reg-inp" value={v} placeholder={ph} onChange={(e) => setKey(e.target.value)} />'
OBJ_GUARD = """!/["'`]number["'`]/.test("""
OBJ_GUARD_OFF = '!/$a/.test('
NOT_REG = "const notRegistered = Object.keys(inside).filter((f) => inside[f] > (registered[f] || 0));"
NOT_REG_OFF = "const notRegistered: string[] = [];"
NO_LONGER = "const noLonger = Object.keys(registered).filter((f) => registered[f] > (inside[f] || 0));"
NO_LONGER_OFF = "const noLonger: string[] = [];"
PROOF = '      proof.test(source?.src ?? ""),\n'
PROOF_OFF = '      true,\n'
ONLY_ONE = "assert.equal(\n      same.length,\n      1,\n      same.length > 1"
BINDING = "(sourceOf(file)?.src ?? \"\").includes(`function ${wrapperTag}(`),"
BINDING_OFF = "(sourceOf(file)?.src ?? \"\").length >= 0,"
WRAP_THROW = 'if (tag.tag !== "input") {'
WRAP_THROW_OFF = "if (false) {"
ONLY_ONE_OFF = "assert.ok(\n      same.length >= 1,\n      1,\n      same.length > 1"
T4_WRAP_SAMPLE = r'    ["components/ui.tsx", "<SpInput {...props} />", /components\/ui\.tsx:1：<SpInput> 的属性是展开传进来.*把 type 写出来/],' + "\n"
T4_RAW_TRAILING = r'''    ["样本.tsx", '<input type="text" {...props} />', /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],''' + "\n"
T4_WRAP_TRAILING = r'''    ["components/ui.tsx", '<SpInput type="text" {...props} />', /components\/ui\.tsx:1：<SpInput> 的属性是展开传进来.*把 type 写出来/],''' + "\n"
NL = "\n"
# 转义的引号不算引号：inputTags 里那一行（缩进 6 格）、spreadAttrAt 里那一行（缩进 4 格、下一行接 else if (quote)）
ESCAPES_IN_TAGS = r'      if (ch === "\\") i++;' + NL
ESCAPES_IN_SPREAD = r'    if (ch === "\\") i++;' + NL + "    else if (quote) {"
ESCAPES_IN_TAGS_OFF = "      if (false) i++;" + NL
ESCAPES_IN_SPREAD_OFF = "    if (false) i++;" + NL + "    else if (quote) {"
# 标签收尾以后同一行里紧跟着的又像属性 → 报错「标签收早了」
EARLY_END_CHECK = r"""    if (/^[^\n"'`]*['"]\s*[A-Za-z_$][\w$.-]*\s*=/.test(source.src.slice(i + 1, i + 201))) {"""
EARLY_END_OFF = "    if (false) {"
EARLY_SAMPLE = "<input onChange={(e) => set(v.replace(/'/g, ''))} placeholder='} >' type=\"number\" />"
T4_EARLY_UNDECIDABLE = '    ["样本.tsx", `' + EARLY_SAMPLE + "`, /样本\\.tsx:1.*标签收早了/]," + NL
T4_EARLY_THROWS = NL.join([
    "  assert.throws(",
    '    () => inputTags({ file: "坏样本.tsx", src: `' + EARLY_SAMPLE + "` }),",
    r"    /读不懂 坏样本\.tsx:1.*标签收早了/,",
    '    "引号配错了对、后面的属性值里又有 > 的时候，标签会在那里收早了——后面的 type 没读到，数字输入框就成了「没写 type 的」。要报错指出文件与行，不是悄悄放过",',
    "  );",
]) + NL
T4_RAW_ESCAPED_GT = r"""        '<input placeholder="a\\">b" type="number" step={0.5} />',""" + NL
T4_RAW_ESCAPED_SPREAD = r"""        '<input placeholder="a\\" {...p}" />',""" + NL
T4_RAW_EXPECT = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "16:0.5"],' + NL
T4_RAW_EXPECT_NO16 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25"],' + NL
T4_RAW_EXPECT_15 = '    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25", "15:0.5"],' + NL  # 删掉前面一行样本以后，第 16 行成了第 15 行
"      '<SpInput {...props} type=\"password\" />',\n"
T4_WRAP_SPREAD_FIRST = "      '<SpInput {...props} type=\"password\" />',\n"
T4_WRAP_NO_SPREAD = "      '<SpInput type=\"password\" />',\n"
# 四个函数各有一段「引号里的字符不算语法」，各改坏一次。四段长得一样，靠缩进和紧跟的下一行区分是哪一个：
# 找标签结尾的（inputTags，缩进 6 格、下一行认 {）、找展开属性的（hasSpreadAttr，缩进 4 格、下一行认 {）、
# 拆三元的（splitTernary，缩进 4 格、下一行认 ( [ {）、去括号的（unwrapParens，缩进 6 格、下一行认 (）
NO_QUOTES = {  # 函数 → (原文, 改成)
    "inputTags": (
        '''      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;\n      else if (ch === "{") depth++;\n''',
        '''      }\n      else if (ch === "{") depth++;\n''',
    ),
    "hasSpreadAttr": (
        '''    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;\n    else if (ch === "{") {\n''',
        '''    }\n    else if (ch === "{") {\n''',
    ),
    "splitTernary": (
        '''    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;\n    else if (ch === "(" || ch === "[" || ch === "{") depth++;\n''',
        '''    }\n    else if (ch === "(" || ch === "[" || ch === "{") depth++;\n''',
    ),
    "unwrapParens": (
        '''      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;\n      else if (ch === "(") depth++;\n''',
        '''      }\n      else if (ch === "(") depth++;\n''',
    ),
}

MUTANTS = [
    # 提交页：步长没写、写错
    ("M01", SUBMIT, SUBMIT_STEP, "", [(T1, A, "步长是「没写」"), (T3, A, "submit/page.tsx:")]),
    ("M02", SUBMIT, 'step="0.0001"', 'step="0.01"', [(T1, A, "步长是「0.01」")]),
    ("M03", SUBMIT, 'step="0.0001"', 'step="any"', [(T1, A, "步长是「any」")]),
    ("M04", SUBMIT, 'step="0.0001"', 'step="1"', [(T1, A, "步长是「1」")]),
    ("M05", SUBMIT, 'step="0.0001"', "step={1}", [(T1, A, "步长是「1」")]),
    ("M06", SUBMIT, 'step="0.0001"', 'step="0.001"', [(T1, A, "步长是「0.001」")]),
    ("M07", SUBMIT, 'step="0.0001"', "step={0.00001}", [(T1, A, "步长是「0.00001」")]),
    ("M08", SUBMIT, 'step="0.0001"', "step={Number('0.0001')}", [(T1, E, "看不出是多少"), (T3, E, "看不出是多少")]),
    # 提交页：报价框换了写法，用例取不到它——要报出来让人改用例，不能悄悄放过
    ("M10", SUBMIT, 'type="number"', 'type="text"', [(T1, A, "应恰好一个")]),
    # 提交页：换个写法、值不变——不该挂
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
    # 多轮报价页：元，接口限 2 位小数
    ("Q01", QUOTE, QUOTE_STEP, "", [(T2, A, "步长是「没写」"), (T3, A, "round-quote/page.tsx:")]),
    ("Q02", QUOTE, "step={0.01}", "step={1}", [(T2, A, "步长是「1」")]),
    ("Q03", QUOTE, "step={0.01}", "step={0.001}", [(T2, A, "步长是「0.001」")]),
    ("Q04", QUOTE, "step={0.01}", "step={0.0001}", [(T2, A, "步长是「0.0001」")]),
    ("Q05", QUOTE, "step={0.01}", 'step="0.01"', 等价),
    # 别的文件里新写了数字输入框
    ("O01", UI, APPEND, '\nexport const __probe = () => <input type="number" />;\n', [(T3, A, "components/ui.tsx:")]),
    ("O02", UI, "<input type={type}", "<input type={kind}", [(T3, E, "判不了"), (R, A, "登记用不上")]),
    ("O03", UI, "<input type={type}", '<input type="date"', [(R, A, "登记用不上")]),
    ("O04", LOGIN, 'type={showPwd ? "text" : "password"}', 'type={showPwd ? "text" : "number"}', [(T3, A, "app/login/page.tsx:")]),
    ("O05", UI, APPEND, '\n/* <input type="number" /> */\n', 等价),
    ("O06", UI, APPEND, "\n// <input type=\"number\" min={0} />\n", 等价),
    ("O07", PROBE, None, 'export const P = () => <input type="number" min={0} />;\n', [(T3, A, "__probe-number.tsx:")]),
    ("O08", PROBE, None, 'export const P = () => (\n  <input\n    type="number"\n    step={0.5}\n  />\n);\n', 等价),
    ("O09", PROBE, None, 'export const P = () => (\n  <input\n    type="number"\n    min={0}\n  />\n);\n', [(T3, A, "__probe-number.tsx:")]),
    ("O10", PROBE, None, 'export const P = ({ mode }: { mode: string }) => <input type={mode === "num" ? "number" : "text"} step={0.5} />;\n', 等价),
    ("O11", PROBE, None, 'export const P = ({ mode }: { mode: string }) => <input type={mode === "num" ? "number" : "text"} />;\n', [(T3, A, "__probe-number.tsx:")]),
    # type 由调用方给的 <input>（属性里带展开属性）：包装件 SpInput、注册页的 inp 辅助函数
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
    ("W08", REGISTER, REG_INP, REG_INP_NUMBER, [(R, A, "app/register/page.tsx")]),
    ("W09", UI, APPEND, SECOND_SPREAD, [(R, A, "比登记的多")]),
    ("W10", REGISTER_TMP, TMP_INP, TMP_INP_TEXT, [(R, A, "登记用不上了")]),
    # 展开属性排在 type 后面的（JSX 里后面的盖掉前面的）：包装件调用处、没登记的文件里的原生 <input> 都要报错；
    # 展开属性排在 type 前面的照常判。全部是「展开属性盖掉 type」这一条的（增量复审以后自查补的）
    ("W18", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput type=\"text\" {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    ("W19", UI, APPEND, "\nexport const __ps2 = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} type=\"text\" />;\n", 等价),
    ("W20", PROBE_TRAILING, None, "export const P = (p: React.InputHTMLAttributes<HTMLInputElement>) => <input type=\"text\" {...p} />;\n", [(T3, E, "TYPE_FROM_CALLER"), (R, A, "比登记的多")]),
    # 评审 H1：步长写了但不算数（浏览器按步长 1 算）——要当成没写
    ("N01", PROBE, None, "export const P = () => <input type=\"number\" step={undefined} />;\n", [(T3, A, "__probe-number.tsx:")]),
    ("N02", PROBE, None, "export const P = () => <input type=\"number\" step={null} />;\n", [(T3, A, "__probe-number.tsx:")]),
    ("N03", PROBE, None, "export const P = () => <input type=\"number\" step={-1} />;\n", [(T3, A, "__probe-number.tsx:")]),
    ("N04", PROBE, None, "export const P = () => <input type=\"number\" step={0} />;\n", [(T3, A, "__probe-number.tsx:")]),
    ("N05", PROBE, None, "export const P = () => <input type=\"number\" step=\"abc\" />;\n", [(T3, A, "__probe-number.tsx:")]),
    ("N06", PROBE, None, "export const P = () => <input type=\"number\" step=\"any\" />;\n", 等价),
    ("N07", PROBE, None, "export const P = () => <input type=\"number\" step={1e-4} />;\n", 等价),
    ("N08", PROBE, None, "export const P = () => <input type=\"number\" step={STEP} />;\n", [(T3, E, "看不出是多少")]),
    # 评审 H2：登记的依据不成立了 / 同一种写法多出来一个
    ("O12", UI, APPEND, "\nexport const D2 = ({ type }: { type: string }) => <input type={type} />;\n", [(R, A, "现在有 2 个")]),
    ("O13", UI, 'type?: "date" | "datetime-local" | "time" | "month"', 'type?: "date" | "datetime-local" | "time" | "month" | "number"', [(R, A, "依据找不到了")]),
    # 评审 H3：动态 type 里混着别的变量——判不了，要登记
    ("O14", PROBE, None, 'export const P = ({ kind }: { kind: string }) => <input type={kind ?? "text"} />;\n', [(T3, E, "动态值")]),
    # 评审 B7：用例文件不算源码
    ("O16", "src/lib/announcement-prose.test.ts", APPEND, "\nexport const __t = () => <input type=\"number\" />;\n", 等价),
    ("O17", "src/components/__probe-number.spec.ts", None, "export const P = () => <input type=\"number\" />;\n", 等价),
    # 增量复审 H1：包装件调用处的属性里有展开属性（没写 type 的、写了 type 但展开属性排在后面的 W18）——都判不了
    # 标签收早了（增量复审给的样本）：属性里的正则字面量带了引号、引号配错了对，后面的属性值里又有 >——
    # 数字输入框被当成「没写 type 的」悄悄放过。现在报错。转义的引号（属性值里的反斜杠加引号）不算引号：以前会让标签收早
    ("O20", PROBE, None, "export const P = () => " + EARLY_SAMPLE + ";" + NL, [(T3, E, "标签收早了")]),
    ("O21", PROBE, None, 'export const P = () => <input placeholder="a\\">b" type="number" />' + NL, [(T3, A, "__probe-number.tsx:")]),
    ("O22", PROBE, None, 'export const P = () => <input placeholder="a\\">b" type="text" />' + NL, 等价),
    # 不用 JSX、用 createElement 造的数字输入框：扫描看不到，出现就报错
    ("O23", PROBE, None, 'export const el = createElement("input", { type: "number" });' + NL, [(T3, A, "createElement")]),
    ("W11", UI, APPEND, "\nexport const __ps = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} />;\n", [(T3, E, "<SpInput> 的属性是展开传进来")]),
    # 增量复审 H2：留空条目的禁令——三元写法、常量、带引号的键
    ("W12", REGISTER, REG_INP, '"营业执照上的企业全称", { type: isNum ? "number" : "text", onBlur: checkNameForCorrection }', [(R, A, "app/register/page.tsx")]),
    ("W13", REGISTER_TMP, APPEND, '\nconst NUM = "number";\n', [(R, A, "app/register-temporary/page.tsx")]),
    ("W14", REGISTER, REG_INP, '"营业执照上的企业全称", { "type": "number", onBlur: checkNameForCorrection }', [(R, A, "app/register/page.tsx")]),
    # 增量复审 H3：包装件改了名，登记没跟
    ("W16", UI, "export function SpInput(", "export function SpTextInput(", [(R, A, "改了名")]),
    # 增量复审 A：步长带空格、带加号——浏览器不认，要当没写；.5、ANY 浏览器认
    ("N09", PROBE, None, 'export const P = () => <input type="number" step=" any " />;\n', [(T3, A, "__probe-number.tsx:")]),
    ("N10", PROBE, None, 'export const P = () => <input type="number" step=" 0.5" />;\n', [(T3, A, "__probe-number.tsx:")]),
    ("N11", PROBE, None, 'export const P = () => <input type="number" step="+0.5" />;\n', [(T3, A, "__probe-number.tsx:")]),
    ("N12", PROBE, None, 'export const P = () => <input type="number" step=".5" />;\n', 等价),
    ("N13", PROBE, None, 'export const P = () => <input type="number" step="ANY" />;\n', 等价),
    # 增量复审 A：带括号的三元判得了——不该报「判不了」
    ("O18", PROBE, None, 'export const P = ({ a }: { a: boolean }) => <input type={(a ? "text" : "password")} />;\n', 等价),
    ("O19", PROBE, None, 'export const P = ({ a }: { a: boolean }) => <input type={(a ? "text" : "number")} />;\n', [(T3, A, "__probe-number.tsx:")]),
    # 用例自身改坏：样本用例、登记断言要能察觉。四个函数里「引号里的字符不算语法」各改坏一次（S01、S16–S18）——
    # 去掉以后引号里的 > 会让标签提前收尾（报价框的步长读不到），或者把引号里的 {...}、?、) 当成语法（把能判的判成「判不了」，把不是展开的当成展开）
    # 找标签结尾的不认引号：引号里的 > 让标签收早，紧跟着的又像属性——报「标签收早了」（以前是读错步长、断言挂）
    ("S01", TEST, *NO_QUOTES["inputTags"], [(T4, E, "标签收早了")]),
    ("S02", TEST, "(?:^|[\\\\s/])", "", [(T4, A, "")]),
    ("S03", TEST, 'const isNumber = values ? values.includes("number") : type.kind === "literal" && type.value === "number";', "const isNumber = true;", [(T4, A, "")]),
    ("S04", TEST, REGISTRY_LINE, "", [(T3, E, "判不了")]),
    ("S05", TEST, "if (type.kind === \"expr\" && !values) {", "if (false) {", [(T4, A, "")]),
    ("S06", TEST, '''      else if (ch === "{") depth++;\n''', '''      else if (ch === "{") depth += 0;\n''', [(T4, E, "读不懂")]),
    ("S07", TEST, '''} else if (ch === ">" && depth === 0) break;''', '''} else if (ch === ">") break;''', [(T4, A, "")]),
    ("S08", TEST, REG_WRAP, "", [(T3, E, "components/ui.tsx"), (T4, E, "TYPE_FROM_CALLER")]),
    # 展开属性只认写在属性这一层的：去掉「第 0 层」的判断，事件处理函数里的对象展开也算数——app/(main)/dashboard/page.tsx 有一个 <SpInput>
    # 的 onChange 里写着 ({ ...f, … })，会被当成「属性展开传进来」而报错；另有四个文件里没写 type 的原生 <input> 被多算成「该登记的」
    ("S09", TEST, r'if (depth === 0 && /^\{\s*\.\.\./.test(attrs.slice(i))) return i;', r'if (/^\{\s*\.\.\./.test(attrs.slice(i))) return i;',
     [(T3, E, "展开传进来"), (R, A, "比登记的多"), (T4, E, "TYPE_FROM_CALLER")]),
    ("S10", TEST, "const WRAPPER_TAGS = TYPE_FROM_CALLER.map(([, tag]) => tag).filter(Boolean);", "const WRAPPER_TAGS: string[] = [];", [(T4, A, "")]),
    ("S11", TEST, "if (depth < 0) break;", "if (depth < -1000) break;", [(T4, A, "")]),
    ("S12", TEST, "const bare = unwrapParens(expr.trim());", "const bare = expr.trim();", [(T4, E, "动态值")]),
    ("S13", TEST, 'if (/^any$/i.test(value)) return "any";', 'if (/^\\s*any\\s*$/i.test(value)) return "any";', [(T4, A, "")]),
    ("S14", TEST, r'/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i', r'/^\s*-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i', [(T4, A, "")]),
    ("S15", TEST, 'next !== "?" && prev !== "?" &&', 'next !== "?" &&', [(T4, E, "动态值")]),
    ("S16", TEST, *NO_QUOTES["hasSpreadAttr"], [(T4, E, "TYPE_FROM_CALLER")]),
    ("S17", TEST, *NO_QUOTES["splitTernary"], [(T4, E, "动态值")]),
    ("S18", TEST, *NO_QUOTES["unwrapParens"], [(T4, E, "动态值")]),
    # type 由调用方给的判断、属性的位置。S19 退回旧口径——只认没写 type 的，「展开属性排在 type 后面」的被当成 type 写明了的，悄悄放过；
    # S20 把属性的位置一律当成 -1，展开属性排在 type 前面的也被判成「由调用方给」，能判的报了错
    ("S19", TEST, "return type.at < spreadAttrAt(tag.attrs);", "return type.at === -1 && 0 < spreadAttrAt(tag.attrs);", [(T4, A, "")]),
    ("S20", TEST, "const at = m.index;", "const at = -1;", [(T4, E, "<SpInput> 的属性是展开传进来")]),
    # 转义的引号、标签收早了的判断
    ("S21", TEST, ESCAPES_IN_TAGS, ESCAPES_IN_TAGS_OFF, [(T4, E, "标签收早了")]),
    ("S22", TEST, EARLY_END_CHECK, EARLY_END_OFF, [(T4, A, "")]),
    ("S23", TEST, ESCAPES_IN_SPREAD, ESCAPES_IN_SPREAD_OFF, [(T4, E, "TYPE_FROM_CALLER")]),
    # 双变异体：把用例里的一条断言弄瞎，同时做上面一个源码改动——用例应当全过，说明那个改动正是被这条断言抓住的
    ("D01", [(TEST, OBJ_GUARD, OBJ_GUARD_OFF), (REGISTER, REG_INP, REG_INP_NUMBER)], None, None, 等价),
    ("D02", [(TEST, NO_LONGER, NO_LONGER_OFF), (UI, SP_INPUT, SP_INPUT_FIXED_B)], None, None, 等价),
    ("D03", [(TEST, NOT_REG, NOT_REG_OFF), (UI, APPEND, SECOND_SPREAD)], None, None, 等价),
    ("D04", [(TEST, PROOF, PROOF_OFF), (UI, 'type?: "date" | "datetime-local" | "time" | "month"', 'type?: "date" | "datetime-local" | "time" | "month" | "number"')], None, None, 等价),
    ("D05", [(TEST, ONLY_ONE, ONLY_ONE_OFF), (UI, APPEND, "\nexport const D2 = ({ type }: { type: string }) => <input type={type} />;\n")], None, None, 等价),
    ("D06", [(TEST, BINDING, BINDING_OFF), (UI, "export function SpInput(", "export function SpTextInput(")], None, None, 等价),
    # D07 四处一起改：包装件那一处报错弄瞎、样本里验这处报错的两行删掉、源码里加一个属性整个展开的 <SpInput>——
    # 这样还全过，说明源码里那一处正是被「包装件的属性带展开属性、type 可能跟着进来要报错」拦下的（T4 的样本只是验这处报错本身）
    ("D07", [(TEST, WRAP_THROW, WRAP_THROW_OFF), (TEST, T4_WRAP_SAMPLE, ""), (TEST, T4_WRAP_TRAILING, ""), (UI, APPEND, "\nexport const __ps = (p: React.InputHTMLAttributes<HTMLInputElement>) => <SpInput {...p} />;\n")], None, None, 等价),
    # D08–D10：S16–S18 的改坏 + 把对应的那一行样本删掉（D09 连期望里的那一项一起删）——还全过，说明那一行样本正是拦住这个改坏的。
    # 三行样本各管一处、互不搭伙（第 8 行取括号里的字面、不经过拆三元；第 7 行不带括号）
    # D08 删两行样本：引号里的 {...}（第 15 行）和转义引号后面的 {...}（第 17 行）都靠「找展开属性的认得引号」才不误报
    ("D08", [(TEST, *NO_QUOTES["hasSpreadAttr"]), (TEST, '        \'<input placeholder="a {...p} b" />\',\n', ""), (TEST, T4_RAW_ESCAPED_SPREAD, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_15)], None, None, 等价),
    ("D09", [(TEST, *NO_QUOTES["splitTernary"]), (TEST, '      \'<input type={mode === "a?b" ? "number" : "text"} step={0.5} />\',\n', ""),
             (TEST, '["2:0.5", "3:0.01", "5:0.25", "7:0.5"]', '["2:0.5", "3:0.01", "5:0.25"]')], None, None, 等价),
    ("D10", [(TEST, *NO_QUOTES["unwrapParens"]), (TEST, '      \'<input type={("a)")} />\',\n', "")], None, None, 等价),
    # D11、D12：S19、S20 的改坏 + 把拦住它的那一行（或两行）样本弄瞎——还全过
    ("D11", [(TEST, "return type.at < spreadAttrAt(tag.attrs);", "return type.at === -1 && 0 < spreadAttrAt(tag.attrs);"), (TEST, T4_RAW_TRAILING, ""), (TEST, T4_WRAP_TRAILING, "")], None, None, 等价),
    ("D12", [(TEST, "const at = m.index;", "const at = -1;"), (TEST, T4_WRAP_SPREAD_FIRST, T4_WRAP_NO_SPREAD)], None, None, 等价),
    # D13–D15：S22、S21、S23 的改坏 + 把拦住它的样本删掉（D14 连期望里的那一项一起删）——还全过
    ("D13", [(TEST, EARLY_END_CHECK, EARLY_END_OFF), (TEST, T4_EARLY_UNDECIDABLE, ""), (TEST, T4_EARLY_THROWS, "")], None, None, 等价),
    ("D14", [(TEST, ESCAPES_IN_TAGS, ESCAPES_IN_TAGS_OFF), (TEST, T4_RAW_ESCAPED_GT, ""), (TEST, T4_RAW_ESCAPED_SPREAD, ""), (TEST, T4_RAW_EXPECT, T4_RAW_EXPECT_NO16)], None, None, 等价),
    ("D15", [(TEST, ESCAPES_IN_SPREAD, ESCAPES_IN_SPREAD_OFF), (TEST, T4_RAW_ESCAPED_SPREAD, "")], None, None, 等价),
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
            notes.append(f"{rel} 末尾追加 {new.strip()!r}")
            continue
        assert src.count(old) == 1, f"原文在 {rel} 里出现 {src.count(old)} 次，应恰好一次：{old[:60]!r}"
        path.write_text(src.replace(old, new), encoding="utf-8")
        notes.append(f"{rel}：{old.strip()[:70]!r} → {new.strip()[:70]!r}")
    return "；".join(notes)


def main(prefixes):
    n = build_mirror()
    print(f"镜像：从工作区拷了 {n} 个源码文件；每跑一个变异体重拷一份")
    fresh_work()
    rows, code = run()
    bad = [r for r in rows if r[0] != "ok"]
    assert len(rows) == 5 and not bad and code == 0, f"原样对照应是 5 条全过，实际：{[(r[0], r[1]) for r in rows]}"
    print("原样对照：5 条全过")
    killed = survived = eq_pass = eq_fail = wrong = 0
    for mid, spec, old, new, expect in MUTANTS:
        if prefixes and not any(mid.startswith(p) for p in prefixes):
            continue
        fresh_work()
        try:
            change = apply(spec if isinstance(spec, list) else [(spec, old, new)])
        except AssertionError as e:
            wrong += 1
            print(f"{mid}  改不动：{e}")
            continue
        try:
            rows, code = run()
        except subprocess.TimeoutExpired:
            print(f"{mid}  超时（180 秒）  {change}")
            wrong += 1
            continue
        failed = [r for r in rows if r[0] != "ok"]
        ran = len(rows)
        if expect is 等价:
            if failed or code != 0 or ran != 5:
                eq_fail += 1
                print(f"{mid}  等价·误报（挂了 {len(failed)} 条，跑完 {ran} 条）  {change}")
                for r in failed:
                    print(f"      ✖ {r[1]}（{r[2]}）")
            else:
                eq_pass += 1
                print(f"{mid}  等价·通过  {change}")
            continue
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
            survived += 1
            print(f"{mid}  存活（全过）  {change}")
        elif misses:
            wrong += 1
            print(f"{mid}  挂了但原因不对：{'；'.join(misses)}  {change}")
            for r in failed:
                print(f"      ✖ {r[1]}（{r[2]}）")
        else:
            killed += 1
            print(f"{mid}  杀死  {change}")
            for r in failed:
                print(f"      ✖ {r[1]}（{r[2]}）")
    total = killed + survived + eq_pass + eq_fail + wrong
    print(f"\n变异体 {total}；指望挂的里面杀死 {killed}、存活 {survived}、红的原因不对 {wrong}；等价的里面通过 {eq_pass}、误报 {eq_fail}")


if __name__ == "__main__":
    main(sys.argv[1:])
