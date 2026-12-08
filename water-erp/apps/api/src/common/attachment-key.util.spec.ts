/**
 * attachment-key.util 单测——PMI 附件键形态校验与「引用采购文件」源键闸
 * （2026-11-24 审计第 1 处，封 P1-2 后半）。
 */
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { resolve } from 'node:path';
import {
  assertPmiAttachmentSourceKey,
  isAllowedStoredAttachmentKey,
  isInvalidAttachmentKeyError,
  isPathInside,
  isPmiOwnedAttachmentKey,
  isSafeAttachmentKey,
  PMI_ATTACHMENT_KEY_PREFIX,
  resolveLocalAttachmentPath,
} from './attachment-key.util';

/** 取抛出错误上的业务码；不抛返回 null */
const codeOf = (fn: () => void): string | null => {
  try { fn(); return null; } catch (e: any) { return e?.response?.code ?? null; }
};

// 拒绝路径会打真实警告：每个用例都接住它，既不让输出变脏，也让日志类断言有处可查
let warnSpy: jest.SpyInstance;
beforeEach(() => {
  warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { warnSpy.mockRestore(); });

describe('assertPmiAttachmentSourceKey / isSafeAttachmentKey（审计 P1-2 后半）', () => {
  const GOOD = 'project-management/1732452000000-tender-document-采购文件.pdf';

  it.each(['../../.env', '/proc/self/environ', 'knowledge/x', 'uploads/2026/x.pdf', 'project-management', ''])
  ('不在 PMI 前缀（%s）→ FORBIDDEN_SOURCE_KEY', (key) => {
    expect(codeOf(() => assertPmiAttachmentSourceKey(key))).toBe('FORBIDDEN_SOURCE_KEY');
  });

  it.each([
    'project-management/../../../etc/passwd',
    'project-management/a/../b',
    'project-management/a\\b',
    'project-management/x;y',
    'project-management/x y',
    PMI_ATTACHMENT_KEY_PREFIX + 'a'.repeat(600),
  ])('前缀合法但形态不安全（%s）→ INVALID_OBJECT_KEY', (key) => {
    expect(codeOf(() => assertPmiAttachmentSourceKey(key))).toBe('INVALID_OBJECT_KEY');
    expect(isSafeAttachmentKey(key)).toBe(false);
  });

  it('合法键放行且不打警告；非字符串一律不安全', () => {
    expect(codeOf(() => assertPmiAttachmentSourceKey(GOOD))).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(isSafeAttachmentKey(GOOD)).toBe(true);
    expect(isSafeAttachmentKey(undefined)).toBe(false);
    expect(isSafeAttachmentKey(123)).toBe(false);
  });

  it('拒绝时打一条带业务码的警告（调用方会吞掉异常，日志是唯一的可见痕迹）', () => {
    codeOf(() => assertPmiAttachmentSourceKey('../../.env'));
    codeOf(() => assertPmiAttachmentSourceKey('project-management/a/../b'));
    const lines = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('FORBIDDEN_SOURCE_KEY'))).toBe(true);
    expect(lines.some((l) => l.includes('INVALID_OBJECT_KEY'))).toBe(true);
  });

  it('警告里的键经过转义：含换行的键不会伪造出第二条日志', () => {
    codeOf(() => assertPmiAttachmentSourceKey('../../x\nFORGED log line'));
    const lines = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
  });
});

describe('落盘附件键的单一解析（审计第 2 处）', () => {
  const cwd = process.cwd();

  it('白名单内三个前缀的合法键解析到 uploads/ 下的绝对路径', () => {
    expect(resolveLocalAttachmentPath('project-management/1733123456789-initiation-采购立项申请表.pdf'))
      .toBe(resolve(cwd, 'uploads/project-management/1733123456789-initiation-采购立项申请表.pdf'));
    expect(resolveLocalAttachmentPath('tender-doc-versions/project-management/1-a-x.pdf-1733123456789.docx'))
      .toBe(resolve(cwd, 'uploads/tender-doc-versions/project-management/1-a-x.pdf-1733123456789.docx'));
    // 非招标成交登记挂进来的通用上传件：本地不在这一轨，路径照算，读不到再回退对象存储
    expect(resolveLocalAttachmentPath('uploads/2026-12-02/0123456789abcdef.pdf'))
      .toBe(resolve(cwd, 'uploads/uploads/2026-12-02/0123456789abcdef.pdf'));
  });

  it.each<[string, string]>([
    ['绝对路径', '/proc/self/environ'],
    ['上跳到 uploads 之外', '../../.env'],
    ['前缀之内上跳', 'project-management/../../.env'],
    ['不在白名单的前缀', 'knowledge/x'],
    ['反斜杠', 'project-management/a\\..\\..\\x'],
    ['空键', ''],
    ['只写前缀名不带斜杠', 'uploads'],
    ['控制字符', 'project-management/a\n.env'],
    ['超过 512 字符', `project-management/${'a'.repeat(513)}`],
  ])('%s → 400 INVALID_OBJECT_KEY', (_label, key) => {
    expect(codeOf(() => resolveLocalAttachmentPath(key))).toBe('INVALID_OBJECT_KEY');
    expect(isAllowedStoredAttachmentKey(key)).toBe(false);
  });

  it('对象存储的写与删只认项目管理自己的两个前缀：通用上传的 uploads/ 键只读不删', () => {
    expect(isPmiOwnedAttachmentKey('project-management/1-a-x.pdf')).toBe(true);
    expect(isPmiOwnedAttachmentKey('tender-doc-versions/project-management/1-a-x.pdf-1.docx')).toBe(true);
    expect(isPmiOwnedAttachmentKey('uploads/2026-12-02/0123456789abcdef.pdf')).toBe(false);
    expect(isPmiOwnedAttachmentKey('operation-log-archive/2026_11.jsonl.gz')).toBe(false);
  });
});

describe('isPathInside（审计第 2 处：解析函数与归档取件各自复核一次的第二道闸——原语单测）', () => {
  const root = resolve('/srv/water-erp/uploads');

  it('只认严格在目录之下的路径：子目录里的文件为真，目录本身为假', () => {
    expect(isPathInside(root, resolve(root, 'project-management/1-a-x.pdf'))).toBe(true);
    expect(isPathInside(root, resolve(root, 'project-management'))).toBe(true);
    expect(isPathInside(root, root)).toBe(false);
  });

  it('只差后缀的兄弟目录不算在内：比较时带目录分隔符', () => {
    expect(isPathInside(root, resolve('/srv/water-erp/uploads-x/f.pdf'))).toBe(false);
    expect(isPathInside(root, resolve('/srv/water-erp/uploads.bak/f.pdf'))).toBe(false);
  });
});

describe('isInvalidAttachmentKeyError（审计第 2 处：调用方要把键不合规的存量行跳过、别的错照抛）', () => {
  it('resolveLocalAttachmentPath 抛的那一种是；同一句话的普通 400、别的原因的 400、同码的 404、普通错误、空值都不是', () => {
    let thrown: unknown = null;
    try { resolveLocalAttachmentPath('../../.env'); } catch (e) { thrown = e; }
    expect(isInvalidAttachmentKeyError(thrown)).toBe(true);

    expect(isInvalidAttachmentKeyError(new BadRequestException({ error: '别的事', code: 'SOMETHING_ELSE' }))).toBe(false);
    expect(isInvalidAttachmentKeyError(new BadRequestException('非法附件键（路径越界或含非法字符）'))).toBe(false);
    expect(isInvalidAttachmentKeyError(new NotFoundException({ error: '找不到附件', code: 'INVALID_OBJECT_KEY' }))).toBe(false);
    expect(isInvalidAttachmentKeyError(new Error('disk down'))).toBe(false);
    expect(isInvalidAttachmentKeyError(null)).toBe(false);
  });
});
