// apps/bid-portal/src/lib/__tests__/ocr-attention-card.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const cardPath = resolve(import.meta.dirname, '../../components/workspace/ai-analysis-card.tsx');
const apiPath = resolve(import.meta.dirname, '../api/bid.ts');

describe('AI 辅助评标进度卡 — 识别说明接线（2026-12-04 难页识别第三层）', () => {
  it('AiAnalysisProgress 类型声明了 ocrAttention 可选字段', () => {
    const src = readFileSync(apiPath, 'utf8');
    assert.match(src, /ocrAttention\?\s*:\s*OcrAttentionSummary\s*\|\s*null/);
  });

  it('ai-analysis-card 仅在 ocrAttention.documents 非空时渲染「识别说明」与 guide', () => {
    const src = readFileSync(cardPath, 'utf8');
    assert.ok(src.includes('progress.ocrAttention && progress.ocrAttention.documents.length > 0'));
    assert.ok(src.includes('识别说明'));
    assert.ok(src.includes('progress.ocrAttention.guide'));
    assert.ok(src.includes('第 ${p.page} 页'));
  });
});
