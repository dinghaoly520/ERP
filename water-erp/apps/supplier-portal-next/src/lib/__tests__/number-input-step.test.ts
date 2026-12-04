/**
 * 数字输入框的步长（136h，2026-12-04）。
 *
 * `type="number"` 的输入框不写步长时，浏览器按「步长 1」校验：填 88.66 这类小数，原生的校验状态是「无效」，
 * 无障碍树里带着 invalid 标记，读屏软件靠它播报。页面没有 <form>、不触发原生校验，所以不影响投递——
 * 这里守的是「浏览器判无效」的状态不要再出现。
 *
 * 步长取多少跟接口走：取接口接受的最小单位。
 * - 提交页投标报价：万元。保存草稿的接口（apps/api/src/supplier-portal/dto/bid-submission.dto.ts 里
 *   SaveBidDraftDto.bidPrice 的正则，旧轨递交也用它）限「不超过 4 位小数」→ 0.0001（精确到元）。双信封 v3 递交时
 *   报价封在信封里，递交接口不看小数位。写成 0.01 不够：153.8998、1260.0123 这类接口认可的报价仍会被判无效。
 * - 多轮报价页：元，接口限 2 位小数 → 0.01。
 * 接口规则改了小数位，这里的数要跟着改。
 *
 * 查的范围：门户源码里每个原生 `<input>`，加上登记的包装件（`<SpInput …>`——它内部把属性原样转给 <input>，type 由调用方给）。
 * 判不了的（type 是看不出取值的动态值；属性整个展开传进来的 <input>；步长看不出是多少）不悄悄放过：要么登记，要么报错。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./helpers/strip-comments";

const SRC = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const SUBMIT_PAGE = "app/(main)/bids/[id]/submit/page.tsx";
const QUOTE_PAGE = "app/(main)/bids/[id]/round-quote/page.tsx";

type Source = { file: string; src: string };

/** 源码文件（.ts、.tsx、.js、.jsx、.mjs；不算用例和类型声明）：相对 src 的路径 → 去掉注释以后的内容 */
function sourceFiles(dir = SRC, out: Source[] = []): Source[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.([jt]sx?|mjs)$/.test(entry.name) && !/\.(d\.ts|test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push({ file: full.slice(SRC.length + 1), src: stripComments(readFileSync(full, "utf8")) });
    }
  }
  return out;
}

type InputTag = { file: string; tag: string; line: number; attrs: string };

/** 自己不写 type、由调用方给的原生 `<input>`（属性里带展开属性 `{...rest}`）。
 *  登记：文件；调用处怎么写（是包装件就写它的标签名，用例把 `<标签名 …>` 当输入框查；页面里辅助函数的返回值留空）；为什么。
 *  没登记的报错让人来看；登记的数目和实际对不上（多出来的、或者那一处不这么写了）「判不了的输入框都登记了」那条用例会红。
 *  留空的那些：调用处把属性合在对象字面量里传进来，这里查不到步长——所以同一个文件里不许出现 `type: "number"`。 */
const TYPE_FROM_CALLER: Array<[file: string, wrapperTag: string, why: string]> = [
  ["components/ui.tsx", "SpInput", "SpInput 的内部实现：把 rest 原样转给 <input>"],
  ["app/register/page.tsx", "", "inp 辅助函数的返回值：extra 由本页调用处用对象字面量给，没有传 type 的调用"],
  ["app/register-temporary/page.tsx", "", "inp 辅助函数的返回值：同注册页"],
];
const WRAPPER_TAGS = TYPE_FROM_CALLER.map(([, tag]) => tag).filter(Boolean);

/** 属性段里有没有展开属性（JSX 的 `{...rest}`，写在属性这一层）——事件处理函数里 `({ ...f })` 那种对象展开不算 */
function hasSpreadAttr(attrs: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < attrs.length; i++) {
    const ch = attrs[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") {
      if (depth === 0 && /^\{\s*\.\.\./.test(attrs.slice(i))) return true;
      depth++;
    } else if (ch === "}") depth--;
  }
  return false;
}

/** 源码里每个 <input …>，连同登记的包装件 <SpInput …>：所在文件、标签名、行、属性段。
 *  找标签的结尾要认得属性里的引号和花括号——`onChange={() => …}` 里那个 > 不是标签的结尾。
 *  属性段读不懂时不悄悄跳过（跳过等于这个输入框不查），而是报错：花括号对不上（属性里的正则字面量带了 }）、
 *  到文件结尾都没找到标签的结尾（属性里的正则字面量带了引号，引号会配错对）。 */
function inputTags(source: Source): InputTag[] {
  const open = new RegExp(`<(${["input", ...WRAPPER_TAGS].join("|")})(?=[\\s/>])`, "g");
  const out: InputTag[] = [];
  for (let m = open.exec(source.src); m; m = open.exec(source.src)) {
    const line = source.src.slice(0, open.lastIndex).split("\n").length;
    let depth = 0;
    let quote: string | null = null;
    let i = open.lastIndex;
    for (; i < source.src.length; i++) {
      const ch = source.src[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth < 0) break;
      } else if (ch === ">" && depth === 0) break;
    }
    if (depth < 0) {
      throw new Error(`读不懂 ${source.file}:${line} 的 <${m[1]}> 的属性段：花括号对不上（属性里的正则字面量带了 }？）`);
    }
    if (i >= source.src.length) {
      throw new Error(`读不懂 ${source.file}:${line} 的 <${m[1]}> 的属性段：到文件结尾都没找到标签的结尾（属性里的正则字面量带了引号，引号会配错对）`);
    }
    out.push({ file: source.file, tag: m[1], line, attrs: source.src.slice(open.lastIndex, i) });
  }
  return out;
}

/** 属性段里某个属性：没写（none）；写成字面（literal）；写在花括号里（expr，取花括号里面的内容） */
function attrOf(attrs: string, name: string): { kind: "none" } | { kind: "literal" | "expr"; value: string } {
  const m = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{([^}]*)\\})`).exec(attrs);
  if (!m) return { kind: "none" };
  return m[3] != null ? { kind: "expr", value: m[3].trim() } : { kind: "literal", value: m[1] ?? m[2] ?? "" };
}

const unquote = (s: string) => s.replace(/^['"]|['"]$/g, "");

/** 步长写得算不算数：没写、undefined、null 都算没写；写了要是正数或 any——别的值（0、负数、不是数的字符串）
 *  浏览器一律按步长 1 算，等于没写。写在花括号里、又看不出是多少的（step={STEP}）判不了，报错让人写成字面。 */
function stepOf(tag: InputTag): string {
  const step = attrOf(tag.attrs, "step");
  if (step.kind === "none") return "";
  const value = unquote(step.value).trim();
  if (value === "undefined" || value === "null") return "";
  if (value === "any") return "any";
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    const n = Number(value);
    return n > 0 ? String(n) : "";
  }
  if (step.kind === "literal") return "";
  throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的步长写在花括号里、这里看不出是多少（step={${step.value}}）：写成字面 step={0.01} 或 step="0.01"，用例才认得`);
}

/** 「条件 ? 取值一 : 取值二」按最外层的三元拆开：条件里是什么不管；不是这种形状返回 null */
function splitTernary(expr: string): [string, string, string] | null {
  let depth = 0;
  let quote: string | null = null;
  let level = 0;
  let condEnd = -1;
  let yesStart = -1;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    const next = expr[i + 1];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (depth === 0 && ch === "?" && next !== "?" && next !== "." && next !== ":") {
      level++;
      if (level === 1) {
        condEnd = i;
        yesStart = i + 1;
      }
    } else if (depth === 0 && ch === ":" && level > 0) {
      level--;
      if (level === 0) return [expr.slice(0, condEnd), expr.slice(yesStart, i), expr.slice(i + 1)];
    }
  }
  return null;
}

/** type 写在花括号里时能判定的取值：整个是一个字面，或者「条件 ? 字面 : 字面」（两头的分支都是字面，条件里是什么不管，
 *  分支还可以再套一层三元）。取到的是这些字面。判不了返回 null——`type={kind}`、`type={type ?? "text"}`
 *  （取值里混着别的变量）都算判不了：判不了不等于不是。 */
function typeLiterals(expr: string): string[] | null {
  const trimmed = expr.trim();
  const one = /^"([^"]*)"$|^'([^']*)'$/.exec(trimmed);
  if (one) return [one[1] ?? one[2]];
  const ternary = splitTernary(trimmed);
  if (!ternary) return null;
  const yes = typeLiterals(ternary[1]);
  const no = typeLiterals(ternary[2]);
  return yes && no ? [...yes, ...no] : null;
}

/** type 写在花括号里、又看不出取值的输入框（`<input type={type}>`）：登记它为什么不会是数字输入框。
 *  登记四项：文件；花括号里的写法；依据——那个文件里把 type 限定成哪几种的写法，要一直找得到；说明。
 *  没登记的用例直接报错——判不了不等于不是。依据找不到了、同一种写法多出来一个，「判不了的输入框都登记了」那条用例会红。 */
const DYNAMIC_TYPE_NOT_NUMBER: Array<[file: string, expr: string, proof: RegExp, why: string]> = [
  ["components/ui.tsx", "type", /type\?: "date" \| "datetime-local" \| "time" \| "month"(?!\s*\|)/, "SpDateInput：属性把 type 限定为 date / datetime-local / time / month"],
];

/** 门户里全部数字输入框（原生的和登记的包装件），各带它写得算数的步长（没写、写了不算数都是空串）。 */
function numberInputs(sources: Source[]): Array<InputTag & { step: string }> {
  const out: Array<InputTag & { step: string }> = [];
  for (const source of sources) {
    for (const tag of inputTags(source)) {
      const type = attrOf(tag.attrs, "type");
      if (type.kind === "none" && tag.tag === "input" && hasSpreadAttr(tag.attrs)) {
        if (!TYPE_FROM_CALLER.some(([file]) => file === tag.file)) {
          throw new Error(`${tag.file}:${tag.line}：<input> 的属性是展开传进来的（{...rest}），自己没写 type，这里判不了是不是数字输入框——是包装件或辅助函数的内部实现就在 TYPE_FROM_CALLER 里登记；是数字输入框就直接写 type 和步长`);
        }
        continue; // type 由调用方给，到写 <SpInput …> 的地方去查（那里也在这一份扫描里）
      }
      let isNumber = type.kind === "literal" && type.value === "number";
      if (type.kind === "expr") {
        const values = typeLiterals(type.value);
        if (!values) {
          const known = DYNAMIC_TYPE_NOT_NUMBER.some(([file, expr]) => file === tag.file && expr === type.value);
          if (!known) {
            throw new Error(`${tag.file}:${tag.line}：<${tag.tag}> 的 type 是动态值（${type.value}），这里判不了是不是数字输入框——是数字的就写明步长，不是的在 DYNAMIC_TYPE_NOT_NUMBER 里登记`);
          }
          continue;
        }
        isNumber = values.includes("number");
      }
      if (!isNumber) continue;
      out.push({ ...tag, step: stepOf(tag) });
    }
  }
  return out;
}

test("提交页投标报价框的步长是 0.0001（万元保留 4 位小数，精确到元，与保存草稿的接口规则一致）", () => {
  const price = numberInputs(sourceFiles().filter((s) => s.file === SUBMIT_PAGE)).filter((t) => /\bbidPrice\b/.test(t.attrs));
  assert.equal(price.length, 1, "提交页里取 form.bidPrice 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  assert.equal(
    price[0].step,
    "0.0001",
    `提交页 ${SUBMIT_PAGE}:${price[0].line} 的投标报价框步长是「${price[0].step || "没写"}」：保存草稿的接口允许 4 位小数（万元，精确到元），步长要是 0.0001——不写步长，带小数的报价会被浏览器判成「无效」；写成 0.01，4 位小数的报价仍会被判无效`,
  );
});

test("多轮报价页报价框的步长是 0.01（元，接口限 2 位小数）", () => {
  const price = numberInputs(sourceFiles().filter((s) => s.file === QUOTE_PAGE)).filter((t) => /\bquotePriceText\b/.test(t.attrs));
  assert.equal(price.length, 1, "多轮报价页里取 quotePriceText 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  assert.equal(price[0].step, "0.01", `多轮报价页 ${QUOTE_PAGE}:${price[0].line} 的报价框步长是「${price[0].step || "没写"}」：接口限 2 位小数（元），步长要是 0.01`);
});

test("门户里每个数字输入框都写明步长（提交页、多轮报价页都要扫到）", () => {
  const all = sourceFiles();
  const found = numberInputs(all);
  const missing = found.filter((t) => !t.step).map((t) => `${t.file}:${t.line}`);
  assert.deepEqual(
    missing,
    [],
    "数字输入框没有写步长——浏览器按步长 1 校验，带小数的值在原生校验里是「无效」；数字输入框都写 step，取接口接受的最小单位。步长写成 undefined、null、0、负数或不是数的值，浏览器同样按 1 算，也算没写。写在行尾注释里的 <input> 会被当成真的标签，挪到整行注释",
  );
  for (const file of [SUBMIT_PAGE, QUOTE_PAGE]) {
    assert.ok(found.some((t) => t.file === file), `没有扫到 ${file} 的数字输入框——扫描漏了文件，或者那一处换了写法`);
  }
});

test("判不了的输入框都登记了，登记的还在用", () => {
  const all = sourceFiles();
  const sourceOf = (file: string) => all.find((s) => s.file === file);
  // type 是看不出取值的动态值：登记替它担保「不是数字输入框」，担保的依据是那个文件里的属性限定——依据要还在；
  // 登记只管一个输入框，同一种写法多出来一个，那一个没人担保
  for (const [file, expr, proof, why] of DYNAMIC_TYPE_NOT_NUMBER) {
    const source = sourceOf(file);
    assert.ok(
      proof.test(source?.src ?? ""),
      `登记「${file} 里 type={${expr}}：${why}」的依据找不到了（那个文件里找不到 ${proof}）——那一处不再限定成这几种，登记担保不了：是数字输入框就写明步长，不是的改登记`,
    );
    const same = source
      ? inputTags(source).filter((t) => {
          const type = attrOf(t.attrs, "type");
          return type.kind === "expr" && type.value === expr;
        })
      : [];
    assert.equal(
      same.length,
      1,
      same.length > 1
        ? `登记「${file} 里 type={${expr}}：${why}」只管一个输入框，现在有 ${same.length} 个——多出来的那一个另登记（它的情况未必一样），或者直接写 type 和步长`
        : `登记「${file} 里 type={${expr}}：${why}」的那一处已经不是这个写法——登记用不上了，删掉`,
    );
  }
  // 「type 由调用方给」的原生 <input> 都登记了，登记的那几处还在：登记只放行「这个文件里这样的 <input>」，所以按文件比数目
  const inside: Record<string, number> = {};
  const registered: Record<string, number> = {};
  for (const s of all) {
    for (const t of inputTags(s)) {
      if (t.tag === "input" && attrOf(t.attrs, "type").kind === "none" && hasSpreadAttr(t.attrs)) inside[t.file] = (inside[t.file] || 0) + 1;
    }
  }
  for (const [file] of TYPE_FROM_CALLER) registered[file] = (registered[file] || 0) + 1;
  const notRegistered = Object.keys(inside).filter((f) => inside[f] > (registered[f] || 0));
  const noLonger = Object.keys(registered).filter((f) => registered[f] > (inside[f] || 0));
  assert.ok(
    !notRegistered.length && !noLonger.length,
    [
      notRegistered.length ? `「属性展开传进来、自己不写 type」的原生 <input> 比登记的多（${notRegistered.join("、")}）——多出来的那一个要么在 TYPE_FROM_CALLER 里登记，要么直接写 type 和步长` : "",
      noLonger.length ? `登记的「type 由调用方给」的 <input>（${noLonger.join("、")}）已经不是这种写法——登记用不上了，删掉` : "",
    ].filter(Boolean).join("；"),
  );
  // 没登记标签名的那些（页面里辅助函数的返回值）：调用处把属性合在对象字面量里传，查不到步长
  for (const [file, wrapperTag, why] of TYPE_FROM_CALLER) {
    if (wrapperTag) continue;
    assert.ok(
      !/\btype\s*:\s*["']number["']/.test(sourceOf(file)?.src ?? ""),
      `${file} 里有对象字面量写着 type: "number"——属性是合起来传给输入框的（${why}），这里查不到步长；数字输入框请写成原生 <input type="number" step=…>`,
    );
  }
});

test("取输入框属性的那几个函数：下面几种写法都认得（上面四条靠它们）", () => {
  const steps = (src: string) => numberInputs([{ file: "样本.tsx", src }]).map((t) => `${t.line}:${t.step}`);
  assert.deepEqual(
    steps(
      [
        '<input type="number" min={0} value={form.bidPrice} />',
        "<input type='number' placeholder=\"a > b\" step={0.5} />",
        '<input type={showPwd ? "text" : "password"} />',
        "<input type={'number'} onChange={(e) => { if (e) { go(e); } }} step='0.01' />",
        "<input\n  type=\"number\"\n  step={0.0001}\n/>",
        "<inputtype=\"number\" step={1} />",
        '<input data-inputtype="number" />',
        '<input disabled />',
        '<input type="text" step={1} />',
        "<input onChange={(e) => set((f) => ({ ...f, name: e.target.value }))} />",
        '<input type="number" step="0.25" />',
      ].join("\n"),
    ),
    ["1:", "2:0.5", "4:0.01", "5:0.0001", "14:0.25"],
    "引号里的 > 不是结尾（第 2 行的步长在引号后面也读得到）、花括号里的 > 不是结尾（第 4 行的步长在箭头函数后面也读得到）、步长写成 0.01、'0.01'、\"0.01\"、{0.5} 都算数、密码框那种在文字与密码之间切的动态 type 不算数字、没有 type 的按文本框不算、文本框带着 step 也不算、标签名连着别的字的不算、属性名以 type 结尾的不算、事件处理函数里的对象展开不算展开属性（第 10 行——算的话这个没登记的文件会报错）",
  );
  assert.deepEqual(
    steps(
      [
        '<input type="number" step={undefined} />',
        '<input type="number" step={null} />',
        '<input type="number" step={-1} />',
        '<input type="number" step={0} />',
        '<input type="number" step="abc" />',
        '<input type="number" step="any" />',
        '<input type="number" step={1e-4} />',
        '<input type="number" step=" 0.25 " />',
        '<input type="number" step=".5" />',
      ].join("\n"),
    ),
    ["1:", "2:", "3:", "4:", "5:", "6:any", "7:0.0001", "8:0.25", "9:0.5"],
    "步长写了要算数：undefined、null、负数、0、不是数的字符串都当没写（浏览器按步长 1 算）；any 算写了；写成 1e-4、带空格、.5 都按数值认",
  );
  assert.deepEqual(
    steps([
      '<input type={showPwd ? "text" : "password"} />',
      '<input type={mode === "num" ? "number" : "text"} step={0.5} />',
      '<input type={a ? "text" : b ? "number" : "password"} step="0.01" />',
    ].join("\n")),
    ["2:0.5", "3:0.01"],
    "动态 type 整个是一个字面、或者两头的分支都是字面（分支再套一层三元也算）才判得了——是数字的照查步长（第 2、3 行），不是的放过（第 1 行）",
  );
  const wrapper = {
    file: "components/ui.tsx",
    src: [
      '<input className="x" {...rest} />',
      '<SpInput type="number" min={0} />',
      "<SpInput type={'number'} step={0.5} />",
      '<SpInput type="password" />',
    ].join("\n"),
  };
  assert.deepEqual(
    numberInputs([wrapper]).map((t) => `${t.line}:${t.step}`),
    ["2:", "3:0.5"],
    "登记的包装件按输入框查，在哪个文件里写的都算（第 2、3 行）；包装件内部那一个不在这里判（第 1 行）；包装件上的密码框不算（第 4 行）",
  );
  const undecidable: Array<[file: string, src: string, expected: RegExp]> = [
    ["样本.tsx", '<input type="number" step={STEP} />', /样本\.tsx:1.*步长写在花括号里、这里看不出是多少.*step=\{STEP\}/],
    ["样本.tsx", "<input type={kind} />", /样本\.tsx:1：<input> 的 type 是动态值（kind）.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", '<input type={type ?? "text"} />', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", '<input type={mode ? kind : "text"} />', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", '<input type={"number" as const} />', /样本\.tsx:1：<input> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
    ["样本.tsx", "<input {...props} />", /样本\.tsx:1.*展开传进来.*TYPE_FROM_CALLER/],
    ["components/ui.tsx", `${wrapper.src}\n<SpInput type={kind} />`, /components\/ui\.tsx:5：<SpInput> 的 type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/],
  ];
  for (const [file, src, expected] of undecidable) {
    assert.throws(() => numberInputs([{ file, src }]), expected, `判不了的要报错指出文件、行和登记处：${src}`);
  }
  assert.throws(
    () => inputTags({ file: "坏样本.tsx", src: '<input type="number" onClick={() => { go(); ' }),
    /读不懂 坏样本\.tsx:1.*到文件结尾都没找到标签的结尾/,
    "属性段到文件结尾都没读完要报错指出文件与行，不悄悄跳过",
  );
  assert.throws(
    () => inputTags({ file: "坏样本.tsx", src: '<input type="number" onClick={() => { go(); } }} data-x={<b />} step="0.01" />' }),
    /读不懂 坏样本\.tsx:1.*花括号对不上/,
    "花括号多出一个要报错指出文件与行，不悄悄跳过",
  );
  assert.throws(
    () => inputTags({ file: "坏样本.tsx", src: `<input onChange={(e) => set(v.replace(/'/g, ''))} placeholder="a > b" type="number" />` }),
    /读不懂 坏样本\.tsx:1/,
    "属性里的正则字面量带了引号、引号配错对的时候要报错指出文件与行——不是把这个输入框悄悄跳过",
  );
});
