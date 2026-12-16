import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { OCR_SOURCES } from './ocr-sources';

const SRC_ROOT = path.resolve(__dirname, '..');
const ALWAYS_NAMES = new Set(['ocrPdf', 'ocrImage', 'parseWithOcr', 'processFile', 'fillSparsePages']);
const EXEMPT = new Set([
  'local-ai/ocr.service.ts',
  'knowledge/services/document-parser.service.ts',
  'ai-bid-analysis/utils/file-processor.ts',
]);

interface Site {
  file: string;
  line: number;
  callee: string;
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTs(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function extractCallArgs(code: string, openParenIdx: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openParenIdx; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return code.slice(openParenIdx + 1, i);
    }
  }
  return code.slice(openParenIdx + 1);
}

function lineOf(code: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findMissingSourceCalls(relPath: string, source: string): Site[] {
  if (EXEMPT.has(relPath)) return [];
  const code = stripComments(source, { keepLines: true });
  const parserFields = new Set<string>();
  const fieldRe = /([A-Za-z_$][\w$]*)\s*:\s*DocumentParserService\b/g;
  let fm: RegExpExecArray | null;
  while ((fm = fieldRe.exec(code)) !== null) {
    parserFields.add(fm[1]);
  }

  const missing: Site[] = [];
  const callRe = /([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(code)) !== null) {
    const name = m[1];
    const start = m.index;
    const before = code.slice(Math.max(0, start - 64), start);

    // 跳过 function 声明 / 方法定义
    if (/\bfunction\s+$/.test(before) || /\b(?:async|private|public|protected)\s+$/.test(before)) {
      continue;
    }

    let matched = ALWAYS_NAMES.has(name);
    if (!matched && name === 'parse' && parserFields.size > 0) {
      const recvMatch = before.match(/([A-Za-z_$][\w$]*)\s*\.\s*$/);
      if (recvMatch && parserFields.has(recvMatch[1])) {
        matched = true;
      }
    }
    if (!matched) continue;

    const openParenIdx = start + m[0].length - 1;
    const args = extractCallArgs(code, openParenIdx);
    if (!/\bsource\s*:/.test(args)) {
      missing.push({ file: relPath, line: lineOf(code, start), callee: name });
    }
  }
  return missing;
}

describe('OCR 来源标签守卫（2026-12-11 日志可读性）', () => {
  it('OCR_SOURCES 的标签非空且互不重复', () => {
    const values = Object.values(OCR_SOURCES);
    expect(values.length).toBeGreaterThanOrEqual(11);
    for (const v of values) {
      expect(v.trim().length).toBeGreaterThan(0);
    }
    expect(new Set(values).size).toBe(values.length);
  });

  it('每个调识别的调用点都带 source', () => {
    const files = walkTs(SRC_ROOT);
    const violations: string[] = [];
    for (const full of files) {
      const rel = path.relative(SRC_ROOT, full).replace(/\\/g, '/');
      const src = fs.readFileSync(full, 'utf8');
      for (const site of findMissingSourceCalls(rel, src)) {
        violations.push(`${site.file}:${site.line} ${site.callee}`);
      }
    }
    expect(violations).toEqual([]);
  });

  describe('阳性对照与防误报', () => {
    const cases: Array<[string, string, string[]]> = [
      ['非 ocrService 接收者的 ocrImage', 'this.ocr.ocrImage(buf, "image/png", "a.png");', ['ocrImage']],
      ['直接调 ocrPdf 不带 source', 'ocrService.ocrPdf(buf);', ['ocrPdf']],
      ['processFile 不带 source', 'processFile(this.ocr, buf, "a.pdf");', ['processFile']],
      ['fillSparsePages 不带 source', 'fillSparsePages(this.ocr, buf, pages, 0);', ['fillSparsePages']],
      [
        'DocumentParserService 字段调 .parse 不带 source',
        'class C { constructor(private parser: DocumentParserService) {} f() { return this.parser.parse(b, m, n); } }',
        ['parse'],
      ],
      ['parseWithOcr 不带 source', 'this.documentParser.parseWithOcr(b, m, n);', ['parseWithOcr']],
      ['带了 source 的调用放行', 'this.ocr.ocrImage(buf, "image/png", "a.png", { source: OCR_SOURCES.expertMemo });', []],
      ['JSON.parse / 其它 .parse 不误报', 'const a = JSON.parse(s); const b = this.dateParser.parse(s); const c = url.parse(s);', []],
      ['注释里的调用不误报', '// this.ocr.ocrPdf(buf);\n/* processFile(ocr, buf) */', []],
    ];

    it.each(cases)('%s', (_label, sample, expectedCallees) => {
      const found = findMissingSourceCalls('sample.ts', sample).map((s) => s.callee);
      expect(found).toEqual(expectedCallees);
    });
  });
});
