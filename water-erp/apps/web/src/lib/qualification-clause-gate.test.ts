import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  publishBlockedByClauses,
  buildQualificationClausesPayload,
  isClauseDraftStale,
  withClauseRowContent,
  type QualificationClauseDraft,
  type QualificationClauseRow,
} from './qualification-clause-gate';

// 资格条件条款的发布闸与发布载荷（2026-12-11 资格条款流）：纯函数，公告向导与条款面板共用。
// 闸的口径来自用户裁定 1——三种异常情形（未标记正式盖章版／未识别到资格条件节／提取失败）都不拦发布，
// 只有「已提取出条款」的采购公告才要勾选确认。

const draft = (
  rows: QualificationClauseRow[],
  provenance: Record<string, unknown> | null = { model: 'm' },
): QualificationClauseDraft => ({ sourceAttachmentId: 'a1', sourceFileName: 't.docx', rows, provenance });

test('非采购公告类目：永不拦截', () => {
  assert.equal(publishBlockedByClauses('change_notice', draft([{ content: 'x', origin: 'ai', isEdited: false }]), false), false);
  assert.equal(publishBlockedByClauses(null, draft([{ content: 'x', origin: 'ai', isEdited: false }]), false), false);
});

test('无草稿/空条款：不拦截（三种异常情形放行——裁定 1）', () => {
  assert.equal(publishBlockedByClauses('procurement_document', null, false), false);
  assert.equal(publishBlockedByClauses('procurement_document', draft([]), false), false);
});

test('有条款未确认：拦截；确认后放行', () => {
  const d = draft([{ content: 'x', origin: 'ai', isEdited: false }]);
  assert.equal(publishBlockedByClauses('procurement_document', d, false), true);
  assert.equal(publishBlockedByClauses('procurement_document', d, true), false);
});

test('载荷：仅采购公告且有行时生成；空 provenance 省略；可选字段缺省省略', () => {
  assert.equal(buildQualificationClausesPayload('change_notice', draft([{ content: 'x', origin: 'ai', isEdited: false }])), undefined);
  assert.equal(buildQualificationClausesPayload('procurement_document', null), undefined);
  assert.equal(buildQualificationClausesPayload('procurement_document', draft([])), undefined);
  const p = buildQualificationClausesPayload('procurement_document', draft([
    { content: '条件一', origin: 'ai', isEdited: true, aiOriginalContent: '原一', sourceExcerpt: '一、资格…', sourcePage: 2 },
    { content: '条件二', origin: 'manual', isEdited: false },
  ]));
  assert.deepEqual(p, {
    qualificationClauses: [
      { content: '条件一', origin: 'ai', isEdited: true, aiOriginalContent: '原一', sourceExcerpt: '一、资格…', sourcePage: 2 },
      { content: '条件二', origin: 'manual', isEdited: false },
    ],
    qualificationClauseProvenance: { model: 'm' },
  });
  const p2 = buildQualificationClausesPayload('procurement_document', draft([{ content: 'x', origin: 'ai', isEdited: false }], null));
  assert.equal('qualificationClauseProvenance' in (p2 as object), false);
});

test('载荷只带后端认的字段：面板用的原文核对标记与源文件信息不外发', () => {
  const p = buildQualificationClausesPayload('procurement_document', {
    sourceAttachmentId: 'a1',
    sourceFileName: 't.docx',
    provenance: { model: 'm' },
    rows: [{ content: 'x', origin: 'ai', isEdited: false, verified: false, sourcePage: null }],
  });
  assert.deepEqual(p, {
    qualificationClauses: [{ content: 'x', origin: 'ai', isEdited: false }],
    qualificationClauseProvenance: { model: 'm' },
  });
});

test('03 正式盖章版指针已变：确认作废——勾了也拦；指针没变不受影响；不传指针不判过期', () => {
  const d = draft([{ content: 'x', origin: 'ai', isEdited: false }]);
  assert.equal(isClauseDraftStale(d, 'a1'), false);
  assert.equal(isClauseDraftStale(d, 'a2'), true);
  assert.equal(isClauseDraftStale(d, null), true, '正式盖章版标记被取消同样算过期');
  assert.equal(isClauseDraftStale(null, 'a1'), false);
  assert.equal(publishBlockedByClauses('procurement_document', d, true, 'a1'), false);
  assert.equal(publishBlockedByClauses('procurement_document', d, true, 'a2'), true);
  // 标记被取消（指针为空）另有口径：见下一条
  assert.equal(publishBlockedByClauses('procurement_document', d, true, null), false);
  // 不传当前指针（只看勾选）与「非采购公告、无条款不拦」两条口径不因过期改变
  assert.equal(publishBlockedByClauses('procurement_document', d, true), false);
  assert.equal(publishBlockedByClauses('change_notice', d, false, 'a2'), false);
  assert.equal(publishBlockedByClauses('procurement_document', draft([]), true, 'a2'), false);
});

test('正式盖章版的标记被取消：与「未标记」同样不拦发布，这份草稿也不随发布带出；指针没变才带', () => {
  const d = draft([{ content: 'x', origin: 'ai', isEdited: false }]);
  assert.equal(publishBlockedByClauses('procurement_document', d, false, null), false);
  assert.equal(buildQualificationClausesPayload('procurement_document', d, null), undefined);
  assert.deepEqual(buildQualificationClausesPayload('procurement_document', d, 'a1'), {
    qualificationClauses: [{ content: 'x', origin: 'ai', isEdited: false }],
    qualificationClauseProvenance: { model: 'm' },
  });
});

test('改写一条：AI 条首次编辑记下原文并标「已编辑」，改回原样不算编辑；手工新增的条不标、不记原文', () => {
  const ai = { content: '原文', origin: 'ai' as const, isEdited: false };
  const edited = withClauseRowContent(ai, '改后');
  assert.deepEqual(edited, { content: '改后', origin: 'ai', isEdited: true, aiOriginalContent: '原文' });
  // 再改一次：原文还是第一次记下的那一份
  assert.deepEqual(withClauseRowContent(edited, '又改'), { content: '又改', origin: 'ai', isEdited: true, aiOriginalContent: '原文' });
  const back = withClauseRowContent(edited, '原文');
  assert.deepEqual(back, { content: '原文', origin: 'ai', isEdited: false, aiOriginalContent: '原文' });
  const manual = { content: '', origin: 'manual' as const, isEdited: false };
  assert.deepEqual(withClauseRowContent(manual, '新写'), { content: '新写', origin: 'manual', isEdited: false });
  // 核对标记与出处跟着这一条走，不丢
  const flagged = { content: '甲', origin: 'ai' as const, isEdited: false, verified: false, sourcePage: 3 };
  assert.deepEqual(withClauseRowContent(flagged, '乙'), { content: '乙', origin: 'ai', isEdited: true, aiOriginalContent: '甲', verified: false, sourcePage: 3 });
});
