// apps/expert-portal/src/lib/__tests__/ocr-attention-panel.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const panelPath = resolve(import.meta.dirname, '../../components/evaluate/assist/assist-panel.tsx');

describe('专家门户辅助评标面板 — 识别说明接线（2026-12-04 难页识别第三层）', () => {
  it('assist-panel 仅在 ocrAttention.documents 非空时渲染「识别说明」与 guide', () => {
    const src = readFileSync(panelPath, 'utf8');
    assert.ok(src.includes('ocrAttention && ocrAttention.documents.length > 0'));
    assert.ok(src.includes('识别说明'));
    assert.ok(src.includes('ocrAttention.guide'));
    assert.ok(src.includes('第 ${p.page} 页'));
  });
});
