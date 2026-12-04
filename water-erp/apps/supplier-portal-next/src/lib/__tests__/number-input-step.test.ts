/**
 * 数字输入框的步长（136h，2026-12-04）。
 *
 * `type="number"` 的输入框不写步长时，浏览器按「步长 1」校验：填 88.66 这类小数，原生的校验状态是「无效」，
 * 读屏软件会把这一格播报成「无效」。页面没有 <form>、不触发原生校验，所以不影响投递——这里守的是「浏览器判无效」的状态不要再出现。
 *
 * 步长取多少由接口定：步长＝接口接受的最小单位。
 * - 提交页投标报价：万元，接口规则「投标报价须为不超过 4 位小数的数字」→ 0.0001（精确到元）。
 *   写成 0.01 不够：153.8998、1260.0123 这类接口认可的报价仍会被判无效。
 * - 多轮报价页：元，接口限 2 位小数 → 0.01。
 * 接口规则改了小数位，这里的数要跟着改。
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

/** 源码文件（.ts、.tsx、.js、.jsx、.mjs；不算用例）：相对 src 的路径 → 去掉注释以后的内容 */
function sourceFiles(dir = SRC, out: Source[] = []): Source[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.([jt]sx?|mjs)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push({ file: full.slice(SRC.length + 1), src: stripComments(readFileSync(full, "utf8")) });
    }
  }
  return out;
}

type InputTag = { file: string; line: number; attrs: string };

/** 源码里每个 <input …>：所在文件、行、属性段。
 *  找标签的结尾要认得属性里的引号和花括号——`onChange={() => …}` 里那个 > 不是标签的结尾。
 *  属性段读不懂时不悄悄跳过（跳过等于这个输入框不查），而是报错：花括号对不上（属性里的正则字面量带了 }）、
 *  到文件结尾都没找到标签的结尾。 */
function inputTags(source: Source): InputTag[] {
  const open = /<input(?=[\s/>])/g;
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
    if (i >= source.src.length || depth < 0) {
      throw new Error(`读不懂 ${source.file}:${line} 的 <input 的属性段：花括号对不上（属性里的正则字面量带了 }？），或者到文件结尾都没找到标签的结尾`);
    }
    out.push({ file: source.file, line, attrs: source.src.slice(open.lastIndex, i) });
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

/** type 写在花括号里时，把里面写着的字面都取出来：`showPwd ? "text" : "password"` 取到 text、password；
 *  一个字面都没有（`type={kind}`）就判不了，返回 null */
function literalsIn(expr: string): string[] | null {
  const values = [...expr.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
  return values.length ? values : null;
}

/** type 写在花括号里、又看不出取值的输入框（`<input type={type}>`）：登记它为什么不会是数字输入框。
 *  没登记的用例直接报错——判不了不等于不是。那一处改掉了，登记要跟着删（下面有断言守着）。 */
const DYNAMIC_TYPE_NOT_NUMBER: Array<[file: string, expr: string, why: string]> = [
  ["components/ui.tsx", "type", "SpDateInput：属性把 type 限定为 date / datetime-local / time / month"],
];

/** 门户里全部数字输入框，各带它写的步长（没写就是空串；写成 0.01、'0.01'、"0.01" 都算 0.01）。
 *  只看原生 `<input>`——经包装件（SpInput 这类）写出来的数字输入框这里看不出来，所以数字输入一律写原生 `<input type="number" step=…>`。 */
function numberInputs(sources: Source[]): Array<InputTag & { step: string }> {
  const out: Array<InputTag & { step: string }> = [];
  for (const source of sources) {
    for (const tag of inputTags(source)) {
      const type = attrOf(tag.attrs, "type");
      let isNumber = type.kind === "literal" && type.value === "number";
      if (type.kind === "expr") {
        const values = literalsIn(type.value);
        if (!values) {
          const known = DYNAMIC_TYPE_NOT_NUMBER.find(([file, expr]) => file === tag.file && expr === type.value);
          if (!known) {
            throw new Error(`${tag.file}:${tag.line}：<input> 的 type 是动态值（${type.value}），这里判不了是不是数字输入框——是数字的就写明步长，不是的在 DYNAMIC_TYPE_NOT_NUMBER 里登记`);
          }
          continue;
        }
        isNumber = values.includes("number");
      }
      if (!isNumber) continue;
      const step = attrOf(tag.attrs, "step");
      out.push({ ...tag, step: step.kind === "none" ? "" : unquote(step.value) });
    }
  }
  return out;
}

test("提交页投标报价框的步长是 0.0001（万元保留 4 位小数，精确到元，与接口规则一致）", () => {
  const price = numberInputs(sourceFiles()).filter((t) => t.file === SUBMIT_PAGE && /\bbidPrice\b/.test(t.attrs));
  assert.equal(price.length, 1, "提交页里取 form.bidPrice 的数字输入框应恰好一个——取不到或取到多个，先看是不是换了写法");
  assert.equal(
    price[0].step,
    "0.0001",
    `提交页 ${SUBMIT_PAGE}:${price[0].line} 的投标报价框步长是「${price[0].step || "没写"}」：接口允许 4 位小数（万元，精确到元），步长要是 0.0001；不写或写成 0.01，带小数的报价会被浏览器判成「无效」`,
  );
});

test("多轮报价页报价框的步长是 0.01（元，接口限 2 位小数）", () => {
  const price = numberInputs(sourceFiles()).filter((t) => t.file === QUOTE_PAGE && /\bquotePriceText\b/.test(t.attrs));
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
    "数字输入框没有写步长——浏览器按步长 1 校验，带小数的值在原生校验里是「无效」；数字输入框都写 step，取接口接受的最小单位",
  );
  for (const file of [SUBMIT_PAGE, QUOTE_PAGE]) {
    assert.ok(found.some((t) => t.file === file), `没有扫到 ${file} 的数字输入框——扫描漏了文件，或者那一处换了写法`);
  }
  // 登记的那几条还在用：那一处改掉了就删登记，别让登记变成下一次的漏网
  for (const [file, expr, why] of DYNAMIC_TYPE_NOT_NUMBER) {
    const stillThere = all
      .filter((s) => s.file === file)
      .flatMap((s) => inputTags(s))
      .some((t) => {
        const type = attrOf(t.attrs, "type");
        return type.kind === "expr" && type.value === expr;
      });
    assert.ok(stillThere, `登记「${file} 里 type={${expr}}：${why}」的那一处已经不这样写了——登记用不上了，删掉`);
  }
});

test("取输入框属性的那几个函数：下面几种写法都认得（上面三条靠它们）", () => {
  const sample = {
    file: "样本.tsx",
    src: [
      '<input type="number" min={0} value={form.bidPrice} />',
      "<input type='number' placeholder=\"a > b\" step={0.5} />",
      '<input type={showPwd ? "text" : "password"} />',
      "<input type={'number'} onChange={(e) => { if (e) { go(e); } }} step='0.01' />",
      "<input\n  type=\"number\"\n  step={0.0001}\n/>",
      "<inputtype=\"number\" step={1} />",
      '<input data-inputtype="number" />',
      '<input disabled />',
      '<input type="text" step={1} />',
    ].join("\n"),
  };
  assert.deepEqual(
    numberInputs([sample]).map((t) => `${t.line}:${t.step}`),
    ["1:", "2:0.5", "4:0.01", "5:0.0001"],
    "引号里的 > 不是结尾（第 2 行的步长在引号后面也读得到）、花括号里的 > 不是结尾（第 4 行的步长在箭头函数后面也读得到）、写成 0.01、'0.01'、{0.5} 都算数、密码框那种在文字与密码之间切的动态 type 不算数字、没有 type 的按文本框不算、文本框带着 step 也不算、标签名连着别的字的不算、属性名以 type 结尾的不算",
  );
  assert.throws(
    () => inputTags({ file: "坏样本.tsx", src: "<input type=\"number\" onClick={() => { go(); " }),
    /读不懂 坏样本\.tsx:1/,
    "属性段读不懂要报错指出文件与行，不悄悄跳过",
  );
  assert.throws(
    () => numberInputs([{ file: "动态样本.tsx", src: "<input type={kind} />" }]),
    /动态样本\.tsx:1.*type 是动态值.*DYNAMIC_TYPE_NOT_NUMBER/,
    "type 是动态值、又没登记时判不了，要报错让人来看",
  );
});
