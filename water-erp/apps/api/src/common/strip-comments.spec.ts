/**
 * 接口（apps/api）读源码的 spec 共用的「去注释」（test/helpers/strip-comments.ts）自己要有用例守着，
 * 别的 spec 文件也不能再自己写一份。
 *
 * 2026-12-04 之前 apps/api 里有三处自己写的去注释：
 * - ca/supplier-page-name.spec.ts 的逐字扫描器（遇到正则字面量里的引号、斜杠会失步，真实源码里曾把
 *   mobile-brief.service.ts / paragraph-xml.ts 的文档注释漏去，把 port-routes.ts / session-device.util.ts
 *   的正则后面同行代码吃掉）；
 * - ca/verification-failure-copy.spec.ts 的两步正则（缺少前瞻条件，真实源码里注释中的 projects/:id/*
 *   会把 bid.controller.ts / bid-sign-packet.controller.ts 后面整段类体吃掉）；
 * - common/filters/exception-copy.spec.ts 嵌在对象键扫描里的注释跳过分支（注释里的 Exception(...) 还会误报，
 *   Exception(/* 说明 *\/ '...') 反而漏抓）。
 *
 * 与六个门户那份正版正则去注释不同：门户要同时去 .tsx 与 .css（CSS 不是 TypeScript），且不去行尾 // 注释；
 * 接口这边只扫 .ts，且需要剥掉行尾 // 注释同时保住字符串里的网址（https://...）和正则字面量，
 * 因此直接用 TypeScript 自己的解析器 + 词法扫描器按 token 间 trivia 精确剥注释。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';
import { stripComments } from '../../test/helpers/strip-comments';

const API_ROOT = join(__dirname, '../..');
const HELPER_REL = 'test/helpers/strip-comments.ts';

/** 确定存在的 spec 文件（相对 apps/api）。扫不到说明目录遍历漏了 */
const KNOWN_SPECS = [
  'src/ca/supplier-page-name.spec.ts',
  'src/ca/verification-failure-copy.spec.ts',
  'src/common/filters/exception-copy.spec.ts',
  'src/common/strip-comments.spec.ts',
];

describe('stripComments（接口测试共用的 TypeScript 去注释）', () => {
  test('去掉整行与行尾 // 注释、块注释、JSDoc，字符串里的网址与通配原样保留，默认行数不变', () => {
    const src = [
      '// 整行注释：projects/:id/*',
      "const url = 'https://example.com/a'; // 行尾注释：旧名字",
      '/** 文档注释',
      ' * 第二行 */',
      "const glob = 'image/*';",
      '/* 同行块注释 */ const a = 1; /* 尾部块注释 */ // 再跟行尾',
      'const b = 2;',
    ].join('\n');

    const out = stripComments(src);
    expect(out.split('\n')).toEqual([
      '',
      "const url = 'https://example.com/a'; ",
      '',
      '',
      "const glob = 'image/*';",
      ' const a = 1;  ',
      'const b = 2;',
    ]);
  });

  test('正则字面量里的引号、斜杠、块注释字样不会让去注释失步（覆盖原手写扫描器在真实语料踩中的四类场景）', () => {
    const src = [
      // mobile-brief.service.ts / paragraph-xml.ts：正则里带单双引号
      "const t = raw.replace(/^[\\s\"'「」]+|[\\s\"'「」]+$/g, '');",
      '/** 紧跟在正则后面的文档注释必须被剥掉 */',
      "const ns = 'mobile-brief:v2';",
      // session-device.util.ts / port-routes.ts：正则以 \\/ 结尾（字面量呈 //）
      "if (/Edg\\//.test(ua)) return 'Edge'; // 行尾说明",
      "const re = /\\/\\*[\\s\\S]*?\\*\\//g; // 正则里的 /* */ 不动",
      'const div = a / b / c; // 除法也不动',
    ].join('\n');

    const out = stripComments(src);
    expect(out.split('\n')).toEqual([
      "const t = raw.replace(/^[\\s\"'「」]+|[\\s\"'「」]+$/g, '');",
      '',
      "const ns = 'mobile-brief:v2';",
      "if (/Edg\\//.test(ua)) return 'Edge'; ",
      'const re = /\\/\\*[\\s\\S]*?\\*\\//g; ',
      'const div = a / b / c; ',
    ]);
  });

  test('行尾 // 注释里的 /* 不张开成块注释（覆盖原正则在 bid.controller.ts 踩中的场景）', () => {
    const src = [
      "@UseGuards(Guard) // 公司隔离：projects/:id/* 端点跨公司 403",
      'export class DemoController {',
      '  /* 真块注释 */',
      '  handle() { return 1; }',
      '}',
    ].join('\n');

    const out = stripComments(src);
    expect(out.split('\n')).toEqual([
      '@UseGuards(Guard) ',
      'export class DemoController {',
      '  ',
      '  handle() { return 1; }',
      '}',
    ]);
  });

  test('模板字符串：正文里的 // 与 /* 保留，${...} 表达式里的注释剥掉（含嵌套模板）', () => {
    const src = "const s = `a ${ /* c1 */ 1 } // kept ${ `b ${ // c2\n 2 } /* kept */` }`;";
    expect(stripComments(src)).toBe("const s = `a ${  1 } // kept ${ `b ${ \n 2 } /* kept */` }`;");
  });

  test('keepLines: false 把多行块注释占的换行一并去掉；默认保行数', () => {
    const src = [
      'const a = 1; /* 第一行',
      '  第二行 */ const b = 2;',
      '// 整行注释',
      'const c = 3;',
    ].join('\n');

    expect(stripComments(src, { keepLines: false })).toBe(
      ['const a = 1;  const b = 2;', '', 'const c = 3;'].join('\n'),
    );
    expect(stripComments(src)).toBe(
      ['const a = 1; ', ' const b = 2;', '', 'const c = 3;'].join('\n'),
    );
  });

  test('边界情形：空串、纯注释、文件末尾无换行的 //、CRLF、shebang、空函数体里的注释、未闭合块注释', () => {
    expect(stripComments('')).toBe('');
    expect(stripComments('// only')).toBe('');
    expect(stripComments('/* a\nb */')).toBe('\n');
    expect(stripComments('/* a\nb */', { keepLines: false })).toBe('');
    expect(stripComments('const a = 1; // eof')).toBe('const a = 1; ');
    expect(stripComments('#!/usr/bin/env tsx\n// note\nconst a = 1;')).toBe('#!/usr/bin/env tsx\n\nconst a = 1;');
    expect(stripComments('function f() { /* inner */ }')).toBe('function f() {  }');

    const crlf = '// a\r\nconst x = 1; /* b\r\nc */\r\nconst y = 2;';
    const crlfOut = stripComments(crlf);
    expect(crlfOut.split('\n')).toHaveLength(crlf.split('\n').length);
    expect(crlfOut).not.toContain('// a');
    expect(crlfOut).not.toContain('/* b');
    expect(crlfOut).toContain('const x = 1;');
    expect(crlfOut).toContain('const y = 2;');
    // 保行数保的是行终止符本身（回车换行、单独的回车、行分隔符、段分隔符都算换行），不只是换行符——
    // 只留换行符的话，单独回车换行的文件去掉注释后行数会变少，报出来的行号往前偏
    expect(crlfOut).toBe('\r\nconst x = 1; \r\n\r\nconst y = 2;');
    expect(stripComments('const a = 1; /* x\ry */\rconst b = 2;')).toBe('const a = 1; \r\rconst b = 2;');
    expect(stripComments('const a = 1; /* x\u2028y */ const b = 2;')).toBe('const a = 1; \u2028 const b = 2;');
    expect(stripComments('const a = 1; /* x\u2029y */ const b = 2;')).toBe('const a = 1; \u2029 const b = 2;');

    const unclosed = 'const a = 1;\n/* unclosed\nstill comment';
    expect(stripComments(unclosed)).toBe('const a = 1;\n\n');
    expect(stripComments(unclosed, { keepLines: false })).toBe('const a = 1;\n');

    // JSDoc @type 里带 // 注释：若未跳过 JSDoc 子树，内部叶子节点会抢在整段文档注释前记下重叠加乱序区间
    const jsdocNested = '/** @type {\n // inner\n number} */\nconst x = 1;';
    expect(stripComments(jsdocNested)).toBe('\n\n\nconst x = 1;');
    expect(stripComments(jsdocNested, { keepLines: false })).toBe('\nconst x = 1;');
  });
});

/** 正则写法里同时认得块注释开头与结尾（与六个门户 strip-comments.test.ts 同口径） */
const OPENER = /\\?\/\\{0,2}\*/;
const CLOSER = /\\{1,2}\*\\?\//;

/**
 * 识别一份测试源码里是否「自己写了一份去注释」：
 * 1. 正则字面量或传给 RegExp 的字面量同时认得块注释开头与结尾；
 * 2. 自己声明了名为 stripComments 的函数或变量（防绕过正则改成手写逐字扫描器）。
 * 写在注释里的、普通字符串样本、import/调用 stripComments 不算。
 * 认不出的（它是绊线，不是证明）：正则先存进变量、拼接或转一道再传给 RegExp 的，模板串传给 RegExp 的，
 * [/][*] 这种拆开写的，换了名字的手写扫描器。
 */
function selfWrittenStripperHits(sourceText: string, fileName: string): string[] {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const isCommentRegex = (pattern: string) => OPENER.test(pattern) && CLOSER.test(pattern);
  const hits: string[] = [];
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  const visit = (node: ts.Node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const raw = node.getText(source);
      if (isCommentRegex(raw.slice(1, raw.lastIndexOf('/')))) {
        hits.push(`:${lineOf(node)} 正则去注释`);
      }
    } else if (
      (ts.isCallExpression(node) || ts.isNewExpression(node))
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'RegExp'
    ) {
      for (const arg of node.arguments ?? []) {
        if (ts.isStringLiteralLike(arg) && isCommentRegex(arg.text)) {
          hits.push(`:${lineOf(node)} RegExp 去注释`);
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name?.text === 'stripComments') {
      hits.push(`:${lineOf(node)} 自写 function stripComments`);
    } else if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'stripComments'
    ) {
      hits.push(`:${lineOf(node)} 自写变量 stripComments`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

/** 收集 apps/api 下所有测试相关文件（src、scripts 下的 *.spec.ts，以及 test 下全部 *.ts），相对 apps/api */
function apiTestFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, predicate: (name: string) => boolean) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, predicate);
      else if (predicate(entry.name)) out.push(relative(API_ROOT, full).replace(/\\/g, '/'));
    }
  };
  walk(join(API_ROOT, 'src'), (n) => n.endsWith('.spec.ts'));
  walk(join(API_ROOT, 'scripts'), (n) => n.endsWith('.spec.ts'));
  walk(join(API_ROOT, 'test'), (n) => n.endsWith('.ts'));
  return out.sort();
}

describe('接口测试里只用共用那一份去注释（绊线）', () => {
  test('识别器：抓正则去注释、抓 RegExp 字面量、抓自写 function/const stripComments；不误报 import/调用/注释/样本', () => {
    const hit = (code: string) => selfWrittenStripperHits(code, 'sample.spec.ts');
    expect(hit(String.raw`src.replace(/\/\*[\s\S]*?\*\//g, '')`)).toHaveLength(1);
    expect(hit(String.raw`/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*?error:/`)).toHaveLength(1);
    expect(hit(String.raw`new RegExp('/\\*[\\s\\S]*?\\*/', 'g')`)).toHaveLength(1);
    expect(hit(String.raw`RegExp('/\\*[\\s\\S]*?\\*/')`)).toHaveLength(1);
    expect(hit('function stripComments(s: string) { return s; }')).toHaveLength(1);
    expect(hit('const stripComments = (s: string) => s;')).toHaveLength(1);

    expect(hit("import { stripComments } from '../../test/helpers/strip-comments';\nconst out = stripComments(src);")).toEqual([]);
    expect(hit(String.raw`/* 注释里写的：src.replace(/\/\*[\s\S]*?\*\//g, '') */`)).toEqual([]);
    expect(hit(String.raw`const sample = '/* 真注释 */ const x = 1;';`)).toEqual([]);
    expect(hit(String.raw`const halfOpen = /\/\*[\s\S]*?TODO/; const halfClose = /\*\/\s*\{/;`)).toEqual([]);
  });

  test('除 test/helpers/strip-comments.ts 之外，apps/api 全部测试文件不再自己写去注释', () => {
    const files = apiTestFiles();
    expect(files).toContain(HELPER_REL);
    for (const known of KNOWN_SPECS) expect(files).toContain(known);

    // 共用 helper 自身由 TS 解析器实现，不含块注释正则，且导出 function stripComments
    const helperHits = selfWrittenStripperHits(readFileSync(join(API_ROOT, HELPER_REL), 'utf8'), HELPER_REL);
    expect(helperHits).toEqual([expect.stringContaining('自写 function stripComments')]);

    const offenders = files
      .filter((f) => f !== HELPER_REL)
      .flatMap((f) => {
        const hits = selfWrittenStripperHits(readFileSync(join(API_ROOT, f), 'utf8'), f);
        return hits.map((h) => `${f}${h}`);
      });
    if (offenders.length > 0) {
      throw new Error(
        [
          '接口的测试里又出现了自己写的去注释：',
          ...offenders.map((o) => `  ${o}`),
          '读源码的用例去注释一律用共用那一份：',
          "  import { stripComments } from '<相对路径>/test/helpers/strip-comments';",
          '它认得出字符串、正则字面量与模板串里的斜杠；自己写的正则与逐字扫描在真实源码上都失过步（见本文件开头）。',
          '只是要在源码里找一句注释的位置、并不去掉注释的不算——认开头或认结尾写一半，别两个都写。',
        ].join('\n'),
      );
    }
  });
});
