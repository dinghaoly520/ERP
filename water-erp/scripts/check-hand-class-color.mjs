#!/usr/bin/env node
/**
 * 手写类上的颜色工具类闸（2026-12-04）
 *
 * 各门户样式表里手写的类（.neu-btn-xs、.neu-card-static、.neu-icon-well …）没有分层，
 * Tailwind v4 的工具类在 @layer utilities 里；浏览器规定没分层的压过分层的，与类名先后无关。
 * 所以手写类只要在基础状态里给「文字颜色」或「背景」写过值，类名里再写 text-[…] / bg-[…] 这类
 * 颜色工具类就不会生效——写了红色，页面上还是类自带的灰色。2026-12-03 全库扫描：这类写法 39 处，
 * :3007 进度卡三个按钮同色即由此而来。
 *
 * 规则（只管颜色；字号、间距那些差别看不出来，不拦）：
 *   同一个类名里，有「未分层、基础状态（不带 :hover 等伪类、不在 @media 里、不带别的类）就声明了
 *   文字颜色（或背景）的手写类」，同时又有不带 ! 的文字颜色（或背景颜色）工具类 → 报错。
 *
 * 怎么改：颜色走变体类（is-danger / is-info / is-success / is-warning …），或在工具类前加 !
 * （!text-[…] / !bg-[…]——带 ! 的是 important，压得过没分层的普通声明）。
 * 确属误报：在那一行或上一行写 // hand-color-allow: 理由
 *
 * 基线 scripts/hand-class-color-baseline.txt 只收现存的这类写法，只减不增：一行一种写法，后面写「 ×N」表示登记了 N 处
 * （同一种写法在别的行再写，仍算新增）。修掉存量后跑 --prune-baseline；要登记新的存量得逐条看过后加 --force。
 *
 * 看不到的：运行时才拼出来、跨文件才合到一起的类名（各段分开写时不报）；只在 :hover 等状态下才声明的颜色
 * （对应的状态变体工具类同样压不过，但这里只管基础状态）；带属性选择器、后代选择器的规则不算「类自带」。
 * 不是类名的属性（title=、data-testid=）里的字符串不当成类名；别处的字符串（常量、传给函数的整串）都会当成类名看，
 * 文案里恰好写到「某手写类 + 颜色工具类」会被误报——写豁免注释。
 *
 * 用法：
 *   node scripts/check-hand-class-color.mjs [--root 工作区根] [--baseline 文件] [--json] [--ci]
 *   node scripts/check-hand-class-color.mjs --write-baseline [--force]   # 用当前全部条目重建基线（会把基线写大时要 --force）
 *   node scripts/check-hand-class-color.mjs --prune-baseline             # 只删掉已经修掉的、调低次数，不往里加
 * 契约自测：node scripts/check-hand-class-color.selftest.mjs（CI 先跑它，再跑本文件）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const FLAGS = new Set(['--json', '--ci', '--write-baseline', '--prune-baseline', '--force']);
const WITH_VALUE = new Set(['--root', '--baseline']);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const JSON_OUT = argv.includes('--json');
const CI = argv.includes('--ci');
const WRITE_BASELINE = argv.includes('--write-baseline');
const PRUNE_BASELINE = argv.includes('--prune-baseline');
const FORCE = argv.includes('--force');
const ALLOW_MARK = 'hand-color-allow:';
{
  // 参数写错、或想在 CI 里改基线：退出码 2（不是「有新增」的 1）
  let bad = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (WITH_VALUE.has(argv[i])) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) bad = `${argv[i]} 后面要跟一个值`;
      i += 1;
    } else if (!FLAGS.has(argv[i])) bad = `不认识的参数：${argv[i]}`;
    if (bad) break;
  }
  if (!bad && CI && (WRITE_BASELINE || PRUNE_BASELINE)) bad = '--ci 只检查、不改基线（改基线时不带 --ci）';
  if (bad) {
    console.error(bad);
    console.error('用法：node scripts/check-hand-class-color.mjs [--root 工作区根] [--baseline 文件] [--json] [--ci]');
    console.error('      node scripts/check-hand-class-color.mjs --write-baseline [--force] | --prune-baseline');
    process.exit(2);
  }
}
const ROOT = path.resolve(opt('--root') || path.join(HERE, '..'));
const BASELINE = path.resolve(opt('--baseline') || path.join(HERE, 'hand-class-color-baseline.txt'));

// ── TypeScript：各应用自己的那份，找不到就用工作区根的 ──────────────────────────
const tsCache = new Map();
function loadTypeScript(appDir) {
  for (const from of [appDir, ROOT, path.join(HERE, '..')]) {
    if (tsCache.has(from)) return tsCache.get(from);
    try {
      const mod = require(require.resolve('typescript', { paths: [from] }));
      tsCache.set(from, mod);
      return mod;
    } catch {
      // 这一处没有 node_modules，换下一处
    }
  }
  throw new Error('找不到 typescript：请先在工作区根 pnpm install');
}

// ── 样式表 ───────────────────────────────────────────────────────────────────
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

// 按分号切声明：引号里、括号里的分号不算（content: "a; color: red" 是一条声明）
function splitDeclarations(body) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ';' && depth === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  out.push(body.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

// 按逗号切选择器：括号里的逗号不算（:is(.a, .b)）
function splitSelectorList(prelude) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prelude.length; i += 1) {
    const ch = prelude[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  out.push(prelude.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

function newCss() {
  return { names: new Set(), base: new Map(), themeColors: new Set() };
}

function parseCss(src, css) {
  src = stripComments(src);
  const stack = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i <= src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      let text = src.slice(start, i);
      const parent = stack[stack.length - 1];
      // 原生嵌套：样式规则里面再写规则时，嵌套规则之前的那几条声明是外层的（.a { color: red; .b { … } }）
      if (parent && parent.style) {
        const cut = text.lastIndexOf(';');
        if (cut >= 0) {
          parent.decls += text.slice(0, cut + 1);
          text = text.slice(cut + 1);
        }
      }
      const prelude = text.trim();
      const at = prelude.startsWith('@');
      const conditionalRule = /^@(media|container|supports)\b/.test(prelude);
      stack.push({
        prelude,
        style: !at,
        at,
        // 外层的 @layer 与 @media / @container / @supports 一直管到里面
        inLayer: stack.some((p) => p.layerRule) || /^@layer\b/.test(prelude),
        conditional: stack.some((p) => p.conditionalRule) || conditionalRule,
        conditionalRule,
        layerRule: /^@layer\b/.test(prelude),
        // 外层是样式规则＝这是嵌套规则（.a .b 两个都在场才生效，不算 .b 自带的样子）
        nested: stack.some((p) => p.style),
        decls: '',
      });
      start = i + 1;
      continue;
    }
    if (ch === '}') {
      const body = src.slice(start, i);
      start = i + 1;
      const top = stack.pop();
      if (!top) continue;
      if (top.inLayer || top.conditional) continue;
      const decls = top.decls + body;
      if (top.at) {
        // @theme 里登记的主题色：text-<名字> / bg-<名字> 是颜色工具类
        if (/^@theme\b/.test(top.prelude)) {
          for (const d of splitDeclarations(decls)) {
            const m = /^--color-([\w-]+)\s*:/.exec(d);
            if (m) css.themeColors.add(m[1]);
          }
        }
        continue;
      }
      const props = new Set();
      for (const d of splitDeclarations(decls)) {
        const m = /^(-{0,2}[a-zA-Z][\w-]*)\s*:/.exec(d);
        if (m) {
          props.add(m[1].toLowerCase());
          continue;
        }
        // @apply 进来的颜色工具类，与直接写 color 是一回事
        if (/^@apply\b/.test(d)) {
          for (const tok of d.replace(/^@apply\b/, '').split(/\s+/).filter(Boolean)) {
            const p = colorPropOfToken(tok, css);
            if (p) props.add(p);
          }
        }
      }
      for (const sel of splitSelectorList(top.prelude)) {
        // 任何选择器里出现过的类名都算手写类（变体类 is-danger 也在这里，它不是工具类）
        for (const m of sel.matchAll(/\.([A-Za-z_][\w-]*)/g)) css.names.add(m[1]);
        if (top.nested) continue;
        const base = baseSelector(sel);
        if (!base) continue;
        if (!css.base.has(base.name)) css.base.set(base.name, { props: new Set(), except: new Set() });
        const rec = css.base.get(base.name);
        for (const p of props) rec.props.add(p);
        for (const e of base.except) rec.except.add(e);
      }
      continue;
    }
    if (ch === ';' && stack.length === 0) start = i + 1; // 顶层语句（@import、@layer a, b;）
  }
}

// 「这个类自带的样子」：选择器是单个类，或标签 + 单个类；可以包在 :where(…) 里、可以带 :not(.别的类)
// （那些类不在场时就生效）。返回 { name, except: Set }；不是这种选择器返回 null。
function baseSelector(sel) {
  let rest = '';
  const except = new Set();
  const where = [];
  for (let i = 0; i < sel.length;) {
    const m = /^:(where|not)\(/.exec(sel.slice(i));
    if (!m) {
      rest += sel[i];
      i += 1;
      continue;
    }
    let depth = 0;
    let j = i + m[0].length - 1;
    for (; j < sel.length; j += 1) {
      if (sel[j] === '(') depth += 1;
      else if (sel[j] === ')' && depth - 1 === 0) break;
      else if (sel[j] === ')') depth -= 1;
    }
    if (j >= sel.length) return null; // 括号没配对
    const inner = sel.slice(i + m[0].length, j);
    if (m[1] === 'not') {
      // 只认「列了几个类」的写法；属性选择器、复合选择器看不出在不在场，不当作类自带
      const classes = inner.split(',').map((s) => s.trim());
      if (classes.some((c) => !/^\.[A-Za-z_][\w-]*$/.test(c))) return null;
      for (const c of classes) except.add(c.slice(1));
    } else where.push(inner);
    i = j + 1;
  }
  const single = (s) => /^(?:[a-zA-Z][\w-]*)?\.([A-Za-z_][\w-]*)$/.exec(s.trim());
  const inRest = single(rest);
  if (inRest) {
    // :where 里另带了别的类（.x:where(.y)）＝要有 y 才生效，不算类自带
    if (where.some((w) => w.trim() !== `.${inRest[1]}`)) return null;
    return { name: inRest[1], except };
  }
  // 整个选择器包在 :where(…) 里
  const inner = rest === '' && where.length === 1 ? single(where[0]) : null;
  return inner ? { name: inner[1], except } : null;
}

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.next') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, exts, out);
    else if (exts.some((e) => ent.name.endsWith(e))) out.push(p);
  }
  return out;
}

// ── 颜色工具类 ───────────────────────────────────────────────────────────────
const PALETTE = 'inherit|current|transparent|black|white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
const NAMED_COLOR_RE = new RegExp(`^(?:${PALETTE})(?:-\\d{2,3})?$`);
const NUMERIC_RE = /^-?(?:\d|\.)|^-?(?:calc|clamp|min|max)\(/;
const isNamedColor = (name, themeColors) => NAMED_COLOR_RE.test(name) || themeColors.has(name);
// 不透明度修饰：/50、/[2.5%]
const OPACITY_RE = "\\/(?:\\d{1,3}|\\[[^\\]]*\\])$";
const stripOpacity = (v) => v.replace(new RegExp(OPACITY_RE), '');
// 任意值：[…]，后面可以跟不透明度
const ARBITRARY_RE = /^\[([\s\S]*)\](?:\/(?:\d{1,3}|\[[^\]]*\]))?$/;

// 这个工具类改的是不是「文字颜色」；是就返回属性名，不是返回 null
function textColorProp(core, themeColors) {
  if (!core.startsWith('text-')) return null;
  const v = core.slice(5);
  if (v.startsWith('[')) {
    const m = ARBITRARY_RE.exec(v);
    if (!m) return null;
    const inner = m[1].trim();
    if (/^(length|size)\s*:/i.test(inner)) return null;
    if (/^color\s*:/i.test(inner)) return 'color';
    // Tailwind v4：写的是变量、推断不出类型时按颜色处理（要当字号得写 length: 提示）
    if (/^var\(/.test(inner)) return 'color';
    return NUMERIC_RE.test(inner) ? null : 'color';
  }
  if (v.startsWith('(')) return v.endsWith(')') ? 'color' : null;
  return isNamedColor(stripOpacity(v), themeColors) ? 'color' : null;
}

// 这个工具类改的是不是「背景颜色」
function bgColorProp(core, themeColors) {
  if (!core.startsWith('bg-')) return null;
  const v = core.slice(3);
  if (v.startsWith('[')) {
    const m = ARBITRARY_RE.exec(v);
    if (!m) return null;
    const inner = m[1].trim();
    if (/^(url|image|length|size|position|repeat|origin|clip|attachment)\s*:/i.test(inner)) return null;
    if (/^(url|image|image-set|cross-fade|element|(?:repeating-)?(?:linear|radial|conic)-gradient)\(/i.test(inner)) return null;
    // 数值、位置关键字是铺放位置，不是颜色
    if (NUMERIC_RE.test(inner) || /^(center|top|bottom|left|right)(?:_|\b)/.test(inner)) return null;
    return 'background-color';
  }
  if (v.startsWith('(')) return v.endsWith(')') ? 'background-color' : null;
  return isNamedColor(stripOpacity(v), themeColors) ? 'background-color' : null;
}

// 类名记号 → 它改的颜色属性（不是颜色工具类返回 null）
// 切出状态变体（hover: 等）：方括号里的冒号不算（text-[color:var(--x)] 是一个记号）
function splitVariants(tok) {
  const segs = [];
  let depth = 0;
  let seg = '';
  for (const ch of tok) {
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
    if (ch === ':' && depth <= 0) {
      segs.push(seg);
      seg = '';
    } else seg += ch;
  }
  segs.push(seg);
  return segs;
}

function colorPropOfToken(tok, css) {
  const segs = splitVariants(tok);
  const core = segs.pop();
  // 带 ! 的是 important（前缀是 v3 写法、后缀是 v4 写法），压得过，不算
  if (segs.some((s) => s.startsWith('!')) || core.startsWith('!') || core.endsWith('!')) return null;
  if (css.names.has(core)) return null; // 样式表里有的类名是手写类或它的变体类，不是工具类
  const real = core.startsWith('!') ? core.slice(1) : core.replace(/!$/, '');
  return textColorProp(real, css.themeColors) || bgColorProp(real, css.themeColors) || null;
}

const isTokenLike = (t) => /^[a-z![(]/.test(t) && !/[\s{}\u0080-￿`;]/.test(t);

// 一段类名字符串里：手写类自带的颜色 × 压不过它的颜色工具类
function findInClassString(cls, css) {
  const toks = cls.split(/\s+/).filter(Boolean);
  const hands = toks.filter((t) => css.base.has(t));
  if (hands.length < 1) return [];
  const out = [];
  const seen = new Set();
  for (const u of toks) {
    if (hands.includes(u) || !isTokenLike(u)) continue;
    const prop = colorPropOfToken(u, css);
    if (!prop) continue;
    for (const hand of hands) {
      const own = css.base.get(hand);
      // :not(…) 里列的类正好也在场：这条规则不生效，不算它自带
      if ([...own.except].some((e) => toks.includes(e))) continue;
      const declares = prop === 'color' ? own.props.has('color') : own.props.has('background') || own.props.has('background-color');
      if (!declares) continue;
      const key = `${hand}|${u}|${prop}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ hand, token: u, prop });
    }
  }
  return out;
}

// ── 源码：一个 className 属性可能算出来的每一种写法 ─────────────────────────────
function scanSourceFile(ts, file, css) {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = text.split('\n');
  const reached = new Set(); // 已经经某个 className 属性取到的字符串节点
  const found = new Map(); // 去重后的结果
  const MAX_ALTS = 600;

  const add = (cls, line) => {
    if (lines[line - 1]?.includes(ALLOW_MARK) || lines[line - 2]?.includes(ALLOW_MARK)) return;
    for (const x of findInClassString(cls, css)) {
      const key = `${line}|${x.hand}|${x.token}|${x.prop}`;
      if (!found.has(key)) found.set(key, { line, ...x });
    }
  };

  // 按词法作用域找同名常量的初始化式
  const lookupConst = (name, from) => {
    let scope = from.parent;
    while (scope) {
      if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope)) {
        for (const st of scope.statements) {
          if (!ts.isVariableStatement(st)) continue;
          for (const d of st.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
          }
        }
      }
      scope = scope.parent;
    }
    return null;
  };

  const product = (lists, join) => {
    let acc = [''];
    for (const list of lists) {
      const next = [];
      for (const a of acc) {
        for (const b of list) {
          next.push(a ? join(a, b) : b);
          if (next.length > MAX_ALTS) return next;
        }
      }
      acc = next;
    }
    return acc;
  };

  const propName = (p) => {
    if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name)) return p.name.text;
    if (ts.isComputedPropertyName(p.name) && ts.isStringLiteral(p.name.expression)) return p.name.expression.text;
    return null;
  };

  // 二选一的两侧各算各的（不并到一个元素上）；cn(…) 一类做笛卡尔积；常量跟到初始化式
  const alternatives = (node, depth, seen) => {
    if (!node || depth > 7) return [];
    const k = node.kind;
    if (k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
      reached.add(node);
      return [node.text];
    }
    if (k === ts.SyntaxKind.TemplateExpression) {
      reached.add(node);
      let acc = [node.head.text];
      for (const span of node.templateSpans) {
        const alts = alternatives(span.expression, depth + 1, seen);
        const next = [];
        for (const a of acc) {
          for (const b of alts.length ? alts : ['']) {
            next.push(a + b + span.literal.text);
            if (next.length > MAX_ALTS) return next;
          }
        }
        acc = next;
      }
      return acc;
    }
    if (k === ts.SyntaxKind.ConditionalExpression) {
      return [...alternatives(node.whenTrue, depth + 1, seen), ...alternatives(node.whenFalse, depth + 1, seen)];
    }
    if (k === ts.SyntaxKind.BinaryExpression) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) {
        return product([alternatives(node.left, depth + 1, seen), alternatives(node.right, depth + 1, seen)], (a, b) => a + b);
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.QuestionQuestionToken) return ['', ...alternatives(node.right, depth + 1, seen)];
      return [];
    }
    if (ts.isJsxExpression(node)) return alternatives(node.expression, depth, seen);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
      return alternatives(node.expression, depth, seen);
    }
    if (k === ts.SyntaxKind.Identifier) {
      if (seen.has(node.text)) return [];
      const init = lookupConst(node.text, node);
      if (!init) return [];
      const s2 = new Set(seen);
      s2.add(node.text);
      return alternatives(init, depth + 1, s2);
    }
    if (k === ts.SyntaxKind.CallExpression) {
      const lists = [];
      for (const arg of node.arguments) {
        if (ts.isObjectLiteralExpression(arg)) {
          const keys = [''];
          for (const p of arg.properties) {
            const n = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? propName(p) : null;
            if (n) keys.push(n);
          }
          lists.push(keys);
        } else {
          const a = alternatives(arg, depth + 1, seen);
          if (a.length) lists.push(a);
        }
      }
      return lists.length ? product(lists, (a, b) => [a, b].filter(Boolean).join(' ')) : [];
    }
    if (k === ts.SyntaxKind.ArrayLiteralExpression) {
      const lists = node.elements.map((e) => alternatives(e, depth + 1, seen)).filter((a) => a.length);
      return lists.length ? product(lists, (a, b) => [a, b].filter(Boolean).join(' ')) : [];
    }
    return [];
  };

  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const attrs = [];
  const free = [];
  // 类名属性：class / className（名字像类名、其实不是的——classId——不算）
  const CLASS_ATTR = /^class(?:Name|Names|es|List)?$/;
  (function visit(node) {
    if (ts.isJsxAttribute(node)) {
      if (CLASS_ATTR.test(node.name.getText(sf))) attrs.push(node);
      else {
        // 别的属性（title=、data-testid= …）的值是文案或标识，不是类名：里面的字符串都不当成类名
        (function skip(n) {
          if (n.kind === ts.SyntaxKind.StringLiteral || n.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) reached.add(n);
          ts.forEachChild(n, skip);
        })(node);
      }
    } else if (node.kind === ts.SyntaxKind.StringLiteral || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) free.push(node);
    ts.forEachChild(node, visit);
  })(sf);
  for (const attr of attrs) {
    for (const cls of alternatives(attr.initializer, 0, new Set())) add(cls, lineOf(attr));
  }
  // 没经 className 属性取到的字符串：常量表、传给别的函数的整串类名
  for (const lit of free) {
    if (reached.has(lit)) continue;
    add(lit.text, lineOf(lit));
  }
  return [...found.values()];
}

// ── 一个应用 ─────────────────────────────────────────────────────────────────
const isTestFile = (file) => /\.(test|spec)\.tsx?$/.test(file) || /[\\/](__tests__|__mocks__)[\\/]/.test(file);

function scanApp(appDir) {
  const src = path.join(appDir, 'src');
  const cssFiles = walkFiles(src, ['.css']);
  if (!cssFiles.length) return null; // 没有样式表就没有「手写类」可言
  const css = newCss();
  for (const f of cssFiles) parseCss(fs.readFileSync(f, 'utf8'), css);
  const ts = loadTypeScript(appDir);
  const findings = [];
  for (const file of walkFiles(src, ['.tsx', '.ts'])) {
    if (isTestFile(file)) continue;
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    for (const x of scanSourceFile(ts, file, css)) findings.push({ file: rel, ...x });
  }
  findings.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.hand.localeCompare(b.hand, 'en') || a.token.localeCompare(b.token, 'en'));
  return findings;
}

// ── 跑 ───────────────────────────────────────────────────────────────────────
let apps;
try {
  apps = fs.existsSync(path.join(ROOT, 'apps')) ? fs.readdirSync(path.join(ROOT, 'apps'), { withFileTypes: true }) : [];
} catch {
  apps = [];
}
const findings = [];
for (const ent of apps) {
  if (!ent.isDirectory()) continue;
  const r = scanApp(path.join(ROOT, 'apps', ent.name));
  if (r) findings.push(...r);
}

const keyOf = (f) => `${f.file}|${f.hand}|${f.token}`;
const baseText = fs.existsSync(BASELINE) ? fs.readFileSync(BASELINE, 'utf8') : '';
const header = baseText.split('\n').filter((l) => l.startsWith('#'));
// 基线：一种写法 → 登记了几处（不写次数＝1 处）
const baseCounts = new Map();
for (const raw of baseText.split('\n').map((l) => l.trim())) {
  if (!raw || raw.startsWith('#')) continue;
  const m = /^(.*?)\s*×(\d+)$/.exec(raw);
  const key = m ? m[1].trim() : raw;
  baseCounts.set(key, (baseCounts.get(key) || 0) + (m ? Number(m[2]) : 1));
}
// 现存：同一种写法出现在几行
const liveCounts = new Map();
for (const f of findings) liveCounts.set(keyOf(f), (liveCounts.get(keyOf(f)) || 0) + 1);
// 基线只盖住登记的那几处：同一种写法多出来的行算新增（按行号排在后面的那些）
const baselined = [];
const fresh = [];
const left = new Map(baseCounts);
for (const f of findings) {
  const k = keyOf(f);
  if ((left.get(k) || 0) > 0) {
    left.set(k, left.get(k) - 1);
    baselined.push(f);
  } else fresh.push(f);
}
const stale = [...baseCounts.keys()].filter((k) => !liveCounts.has(k)).sort();
const reduced = [...baseCounts.keys()].filter((k) => liveCounts.has(k) && liveCounts.get(k) < baseCounts.get(k)).sort();
const grew = [...liveCounts.keys()].filter((k) => liveCounts.get(k) > (baseCounts.get(k) || 0));
const entry = (k, n) => (n > 1 ? `${k} ×${n}` : k);

if (WRITE_BASELINE || PRUNE_BASELINE) {
  // --write-baseline 用当前全部条目重建；--prune-baseline 只删掉已经不在的、调低次数，不往里加
  if (WRITE_BASELINE && !FORCE && baseCounts.size && grew.length) {
    console.error(`基线只减不增：现在有 ${grew.length} 种写法不在基线里、或比基线登记的处数多，--write-baseline 会把它们一并登记进去。`);
    console.error('存量确需登记：逐条看过后在命令里加 --force；平时修掉存量用 --prune-baseline。');
    process.exit(1);
  }
  const kept = WRITE_BASELINE
    ? [...liveCounts.keys()].sort().map((k) => entry(k, liveCounts.get(k)))
    : [...baseCounts.keys()].filter((k) => liveCounts.has(k)).sort().map((k) => entry(k, Math.min(baseCounts.get(k), liveCounts.get(k))));
  fs.writeFileSync(BASELINE, [...header, ...kept, ''].join('\n'));
  const done = PRUNE_BASELINE ? `（删掉 ${stale.length} 种已修的${reduced.length ? `、调低 ${reduced.length} 种的次数` : ''}）` : '';
  console.log(`基线已更新：${BASELINE}${done}，现有 ${kept.length} 种`);
  process.exit(0);
}

if (JSON_OUT) {
  console.log(JSON.stringify({ root: ROOT, findings, baselined, new: fresh, stale, reduced }));
} else if (fresh.length) {
  console.log(`手写类上的颜色工具类（不生效）：新增 ${fresh.length} 处`);
  for (const f of fresh) {
    console.log(`  ${f.file}:${f.line}  ${f.hand}  +  ${f.token}    ← 手写类自带${f.prop === 'color' ? '文字颜色' : '背景'}，这个工具类不会生效`);
  }
  console.log('改法：颜色走变体类（is-danger / is-info / is-success / is-warning），或在工具类前加 !（!text-[…] / !bg-[…]）。');
  console.log(`确属误报：在那一行或上一行写 // ${ALLOW_MARK}理由`);
  console.log(`基线内存量 ${baselined.length} 处（只减不增）；修掉存量后跑 node scripts/check-hand-class-color.mjs --prune-baseline`);
} else {
  console.log(`手写类上的颜色工具类：没有新增（基线内存量 ${baselined.length} 处）`);
}
process.exit(fresh.length ? 1 : 0);
