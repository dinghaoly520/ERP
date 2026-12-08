import type { LogProject, OperationLogEntry } from './operation-log.types';
import { attachLogProject, projectCandidates, projectLineLabel, toLogProject } from './log-resource.util';

/**
 * 日志里带项目名（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md）：
 * 候选参数（5.1）、落库前的净化与截断（5.4）、完成行里的项目段（5.3）。
 */
describe('projectCandidates（设计稿 5.1）', () => {
  it('按出现顺序取形似主键的值并去重；短值、非文本不算', () => {
    expect(projectCandidates({ id: 'cmvt4oyta02lguur8a8ep21b5' })).toEqual(['cmvt4oyta02lguur8a8ep21b5']);
    expect(projectCandidates({ id: 'cmqhero-bid-proj01' })).toEqual(['cmqhero-bid-proj01']); // 早期的固定主键
    expect(projectCandidates({ month: '2026_11', round: '1', id: 'cmvt4oyta02lguur8a8ep21b5', again: 'cmvt4oyta02lguur8a8ep21b5' }))
      .toEqual(['cmvt4oyta02lguur8a8ep21b5']);
    expect(projectCandidates({ id: ['a', 'b'] })).toEqual([]);
  });

  it('至多取前 3 个；没有参数时为空', () => {
    expect(projectCandidates({ a: 'aaaaaaaaaaaa', b: 'bbbbbbbbbbbb', c: 'cccccccccccc', d: 'dddddddddddd' }))
      .toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc']);
    expect(projectCandidates(undefined)).toEqual([]);
    expect(projectCandidates({})).toEqual([]);
  });
});

describe('toLogProject（设计稿 5.4）', () => {
  it('净化后存：控制字符换 ?；编号为空就没有 code 键', () => {
    expect(toLogProject({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003\u001b[31m' }))
      .toEqual({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003?[31m' });
    expect(toLogProject({ kind: 'pmi', id: 'x', code: null, name: '合同及编' })).toEqual({ kind: 'pmi', id: 'x', name: '合同及编' });
    expect(toLogProject({ kind: 'pmi', id: 'x', code: '  ', name: ' 合同及编 ' })).toEqual({ kind: 'pmi', id: 'x', name: '合同及编' });
  });

  it('名称超过 100 字截断、不带标记；编号超过 64 字截断', () => {
    expect(toLogProject({ kind: 'bid', id: 'x', code: 'C'.repeat(70), name: '名'.repeat(120) }))
      .toEqual({ kind: 'bid', id: 'x', code: 'C'.repeat(64), name: '名'.repeat(100) });
  });

  it('上限正好落在四字节字符中间时按字符截：存下来的是完整的字符，不留半个（半个代理项入库，整行被数据库拒收、这条日志就丢了）', () => {
    const emoji = '\u{1F600}';
    const rare = '\u{20000}'; // 扩展区汉字，也是四字节
    const stored = toLogProject({ kind: 'pmi', id: 'x', code: `${'C'.repeat(63)}${rare}D`, name: `${'名'.repeat(99)}${emoji}尾` });
    expect(stored.name).toBe(`${'名'.repeat(99)}${emoji}`); // 100 个字符，101 个码元
    expect(stored.name.length).toBe(101);
    expect(stored.code).toBe(`${'C'.repeat(63)}${rare}`);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(stored.name)).toBe(false);
    expect(loneSurrogate.test(stored.code!)).toBe(false);
  });
});

describe('projectLineLabel（设计稿 5.3）', () => {
  const p = (over: Partial<LogProject>): LogProject =>
    ({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003', ...over });

  it('项目 编号 · 名称；没有编号只有名称', () => {
    expect(projectLineLabel(p({}))).toBe('项目 DMGY-TP-2026103006 · 1030谈判采购003');
    expect(projectLineLabel(p({ code: undefined }))).toBe('项目 1030谈判采购003');
  });

  it('名称与编号里的换行、控制字符、〔〕换成 ?；名称超过 40 字、编号超过 64 字截断并带标记', () => {
    expect(projectLineLabel(p({ name: '第一行\n第二行\u001b[0m〔甲〕' }))).toBe('项目 DMGY-TP-2026103006 · 第一行?第二行?[0m?甲?');
    expect(projectLineLabel(p({ code: '编〔号〕', name: '' }))).toBe('项目 编?号?');
    expect(projectLineLabel(p({ name: '长'.repeat(41) }))).toBe(`项目 DMGY-TP-2026103006 · ${'长'.repeat(40)}…[截断]`);
    expect(projectLineLabel(p({ code: 'C'.repeat(65), name: '' }))).toBe(`项目 ${'C'.repeat(64)}…[截断]`);
  });

  it('不是项目、或编号与名称都是空的：null', () => {
    expect(projectLineLabel(null)).toBeNull();
    expect(projectLineLabel({ kind: 'bid', id: 'x' })).toBeNull();
    expect(projectLineLabel(p({ code: ' ', name: '' }))).toBeNull();
  });
});

describe('attachLogProject', () => {
  const base = {
    userId: null, username: null, role: null, portal: null, method: 'GET', path: '/api/x', query: null, body: null,
    statusCode: 200, durationMs: 1, ipAddress: null, userAgent: null, referer: null, error: null,
  };

  it('把项目并进 meta、原有的键不动；没有项目时 meta 不变', () => {
    const project = toLogProject({ kind: 'bid', id: 'x', code: 'B-1', name: '项目一' });
    const entry: OperationLogEntry = { ...base, meta: { requestId: '4be10a77' } };
    attachLogProject(entry, project);
    expect(entry.meta).toEqual({ requestId: '4be10a77', project });
    const bare: OperationLogEntry = { ...base };
    attachLogProject(bare, null);
    expect(bare.meta).toBeUndefined();
  });
});
