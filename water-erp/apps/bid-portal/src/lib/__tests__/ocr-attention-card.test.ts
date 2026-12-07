// apps/bid-portal/src/lib/__tests__/ocr-attention-card.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

const cardPath = resolve(import.meta.dirname, '../../components/workspace/ai-analysis-card.tsx');
const apiPath = resolve(import.meta.dirname, '../api/bid.ts');

describe('AI 辅助评标进度卡 — 识别说明接线（2026-12-04 难页识别第三层）', () => {
  it('AiAnalysisProgress 类型声明了 ocrAttention 可选字段', () => {
    const src = stripComments(readFileSync(apiPath, 'utf8'));
    assert.match(src, /ocrAttention\?\s*:\s*OcrAttentionSummary\s*\|\s*null/);
  });

  it('ai-analysis-card 仅在 ocrAttention.documents 非空时渲染「识别说明」与 guide', () => {
    // 去掉注释再断言：整块被注释掉、或标题与引导语被删时，写在块上面的说明注释不能替它过关
    const src = stripComments(readFileSync(cardPath, 'utf8'));
    assert.ok(src.includes('progress.ocrAttention && progress.ocrAttention.documents.length > 0'));
    assert.ok(src.includes('<span>识别说明</span>'));
    assert.ok(src.includes('以下页面可能识别不完整，{progress.ocrAttention.guide}'));
    assert.ok(src.includes('第 ${p.page} 页'));
  });

  it('识别说明块的图标描边 1.5（与本端其余小图标一致）', () => {
    const src = stripComments(readFileSync(cardPath, 'utf8'));
    assert.ok(src.includes('<AlertTriangle size={13} strokeWidth={1.5} className="shrink-0" />'));
  });
});
