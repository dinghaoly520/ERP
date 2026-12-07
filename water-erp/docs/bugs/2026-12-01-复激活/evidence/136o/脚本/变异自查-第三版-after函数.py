# after 阶段：按改完后的用例文件文本写的「改用例文件」变异函数。
# 这段文件由 mutate_4.define_fn() 里 exec 执行，能用到 sub_once、NEW_FN、PHASE。
# 只在 after 阶段定义；每个函数里的 old 串必须是改完后用例文件里的原文（找不到时 sub_once 断言 → SETUP_ERROR）。
T = (WT / FILES['test']).read_text(encoding='utf-8')


def need(*olds):
    for old in olds:
        assert T.count(old) == 1, f'用例文件里应恰好出现一次：{old[:80]!r}——实际 {T.count(old)} 次'


RELAX = [
    ('R1a', 'assert.equal(mine.length, 1, ', 'assert.ok(mine.length >= 1, '),
    ('R1b', "background !== null && background.startsWith('oklch(')", 'background !== null'),
    ('R1c', " && !/rgba?\\(|#/.test(shadow)", ''),
    ('R1d', "shadow.includes('oklch(') && ", ''),
]
for mid, old, new in RELAX:
    need(old)
    NEW_FN[(mid, 'test')] = sub_once(old, new)

QUOTES_TOP = "} else if (ch === '\"' || ch === \"'\") {\n      quote = ch;\n    } else if (ch === '{') {\n      if (depth === 0) {"
QUOTES_TOP_OFF = "} else if (false) {\n      quote = ch;\n    } else if (ch === '{') {\n      if (depth === 0) {"
QUOTES_OWN = "} else if (ch === '\"' || ch === \"'\") {\n      quote = ch;\n      out += ch;\n    } else if (ch === '{') {\n      depth++;"
QUOTES_OWN_OFF = "} else if (false) {\n      quote = ch;\n      out += ch;\n    } else if (ch === '{') {\n      depth++;"
need(QUOTES_TOP, QUOTES_OWN)
NEW_FN[('R2a', 'test')] = sub_once(QUOTES_TOP, QUOTES_TOP_OFF)
NEW_FN[('R2b', 'test')] = sub_once(QUOTES_OWN, QUOTES_OWN_OFF)

BACKTICK = "if (ch === '\"' || ch === \"'\" || ch === '`') quote = ch;"
ESCAPE = r"""      } else if (ch === '\\') i++;
      else if (ch === quote) quote = null;"""
CLASSNAME_RE = r'(?<![A-Za-z0-9_$-])className\s*=\s*'
need(BACKTICK, ESCAPE, CLASSNAME_RE)
NEW_FN[('R3a', 'test')] = sub_once(BACKTICK, "if (ch === '\"' || ch === \"'\") quote = ch;")
NEW_FN[('R3b', 'test')] = sub_once(ESCAPE, r"""      } else if (ch === quote) quote = null;""")
NEW_FN[('R3c', 'test')] = sub_once(CLASSNAME_RE, r'\bclassName\s*=\s*')

STRAY = r"""        preludeStart = i + 1; // 多出来的右花括号：当作没看见，也别把它算进下一条规则的选择器
        continue;"""
TMPL_OPEN = r"""      if (quote === '`' && ch === '$' && source[i + 1] === '{') {
        openers.push('$');
        quote = null;
        i++;
      } else if (ch === '\\') i++;"""
TMPL_OPEN_ESC_ONLY = r"""      if (ch === '\\') i++;"""
POP = r"""      if (openers.pop() === '$') quote = '`';"""
POP_PLAIN = r"""      openers.pop();
      if (openers.length === 0) return i;"""
POP_WRONG = r"""      if (openers.pop() === '{') quote = '`';"""
LINE_COMMENT = r"""    else if (ch === '/' && source[i + 1] === '/') {
      const eol = source.indexOf('\n', i);
      if (eol < 0) return -1;
      i = eol;
    } else if (ch === '{') openers.push('{');"""
LINE_COMMENT_OFF = r"""    else if (ch === '{') openers.push('{');"""
RULES_FOR = r"rules.filter((r) => r.selectors.includes(selector))"
RULES_CONTAINS = r"rules.filter((r) => r.selectors.some((s) => s.includes(selector)))"
RULES_TOP = r"rules.filter((r) => r.selectors.includes('.top'))"
need(STRAY, TMPL_OPEN, POP, LINE_COMMENT, RULES_FOR)
NEW_FN[('Q1', 'test')] = sub_once(STRAY, '        continue;')
NEW_FN[('Q2', 'test')] = sub_once(TMPL_OPEN, TMPL_OPEN_ESC_ONLY)
NEW_FN[('Q3', 'test')] = sub_once(POP, POP_PLAIN)
NEW_FN[('Q4', 'test')] = sub_once(LINE_COMMENT, LINE_COMMENT_OFF)
NEW_FN[('Q5', 'test')] = sub_once(POP, POP_WRONG)
NEW_FN[('Q6', 'test')] = sub_once(RULES_FOR, RULES_CONTAINS)
NEW_FN[('Q7', 'test')] = sub_once(RULES_FOR, RULES_TOP)
NEW_FN[('Q8', 'test')] = sub_once(TMPL_OPEN, TMPL_OPEN.replace("openers.push('$');", "openers.push('{');"))
NEW_FN[('Q9', 'test')] = sub_once(TMPL_OPEN, TMPL_OPEN.replace("if (quote === '`' && ch === '$'", "if (ch === '$'"))
