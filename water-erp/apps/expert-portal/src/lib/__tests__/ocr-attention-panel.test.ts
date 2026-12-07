// apps/expert-portal/src/lib/__tests__/ocr-attention-panel.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stripComments } from './helpers/strip-comments.ts';

const panelPath = resolve(import.meta.dirname, '../../components/evaluate/assist/assist-panel.tsx');

describe('专家门户辅助评标面板 — 识别说明接线（2026-12-04 难页识别第三层）', () => {
  it('assist-panel 仅在 ocrAttention.documents 非空时渲染「识别说明」与 guide', () => {
    // 去掉注释再断言：整块被注释掉、或标题与引导语被删时，写在块上面的说明注释不能替它过关
    const src = stripComments(readFileSync(panelPath, 'utf8'));
    assert.ok(src.includes('ocrAttention && ocrAttention.documents.length > 0'));
    assert.ok(src.includes('<span>识别说明</span>'));
    assert.ok(src.includes('以下页面可能识别不完整，{ocrAttention.guide}'));
    assert.ok(src.includes('第 ${p.page} 页'));
  });

  it('识别说明块的图标描边 1.5（与本门户其余小图标一致）', () => {
    const src = stripComments(readFileSync(panelPath, 'utf8'));
    assert.ok(src.includes('<AlertCircle size={14} strokeWidth={1.5} className="shrink-0" />'));
  });
});
