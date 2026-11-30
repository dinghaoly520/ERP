/**
 * 异常文案巡检（2026-11-30 报错直出用户检查清单 漏点 11）：出口闸是「含中文即透传」，
 * 中文里夹着的内部枚举名会原样到用户眼前（「非法招标阶段流转：ARCHIVED -> OPENING」）。
 * 这里从源头拦：异常文案里不得出现投标阶段的枚举名——要提阶段就写中文（已归档、评标中…）。
 *
 * 扫描口径与 scripts 无关，直接读源码：`new XException('…' | { error: '…', … })` 里的字符串。
 * 确属写给开发者的接口约定文案（例如「roomType 须为 PUBLIC 或 PRIVATE」用的是别的枚举，不会命中）
 * 不在此列；真有例外写进 ALLOW，并写明原因。
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC_ROOT = path.resolve(__dirname, '../..');
/** 投标阶段枚举名（packages/shared types.ts 的 BidStage） */
const STAGE_ENUM = /\b(DOWNLOAD|SUBMIT|OPENING|EVALUATING|ARCHIVED|ABORTED)\b/;
/** 允许出现的文件与理由 */
const ALLOW: Record<string, string> = {};

/** 从开引号读到对应的闭引号（模板串允许嵌套 ${…}）；返回串内文本，读不到返回 null */
function readString(src: string, open: number): string | null {
  const quote = src[open];
  let depth = 0;
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (quote === '`') {
      if (c === '$' && src[i + 1] === '{') { depth++; i++; continue; }
      if (depth > 0) {
        if (c === '{') depth++;
        else if (c === '}') depth--;
        continue;
      }
      if (c === '`') return src.slice(open + 1, i);
      continue;
    }
    if (c === quote) return src.slice(open + 1, i);
  }
  return null;
}

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) yield full;
  }
}

/** 取出一段源码里所有异常文案：Exception('…') 的首个字符串参数，以及 Exception({ error|message: '…' }) 的值 */
function exceptionMessages(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\b[A-Z]\w*(?:Exception|Error)\s*\(/g)) {
    let i = m.index! + m[0].length;
    const isOpenBrace = src[i] === '{';
    if (isOpenBrace) {
      const km = /^(?:\s|[\w$]+:|,|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*?\b(?:error|message)\s*:\s*/.exec(src.slice(i + 1, i + 400));
      if (!km) continue;
      i = i + 1 + km[0].length;
    }
    while (src[i] === ' ' || src[i] === '\n' || src[i] === '\t' || src[i] === '\r') i++;
    if (!src[i] || !'\'"`'.includes(src[i])) continue;
    const text = readString(src, i);
    if (text !== null) out.push(text);
  }
  return out;
}

describe('异常文案巡检——不得出现投标阶段枚举名', () => {
  it('apps/api/src 里没有把 DOWNLOAD/SUBMIT/OPENING/EVALUATING/ARCHIVED/ABORTED 写进异常文案', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (ALLOW[rel]) continue;
      const src = fs.readFileSync(file, 'utf8');
      for (const text of exceptionMessages(src)) {
        // 占位符 ${…} 里是什么值由运行期决定，不在这里判断；只看写死在文案里的
        const hit = STAGE_ENUM.exec(text.replace(/\$\{[^}]*\}/g, ''));
        if (hit) offenders.push(`${rel}（${hit[1]}）：${text.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
