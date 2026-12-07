// apps/expert-portal/src/lib/__tests__/ocr-attention-compare.test.ts
// 跨供应商对比层的「识别说明」（2026-12-04 难页识别第三层）：对比接口一直带着全部可见投标单位的标记，
// 这一层此前没有显示。采购文件与当前投标单位的那几份在单供应商区已经列过，这里只列别家的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripComments } from './helpers/strip-comments.ts';
import { otherSuppliersAttention } from '../assist-attention.ts';

const layerSource = stripComments(
  readFileSync(fileURLToPath(new URL('../../components/evaluate/assist/cross-bidder-layer.tsx', import.meta.url)), 'utf8'),
);

const pages = (page: number) => [{ page, note: '只识别出一部分' }];

test('跨供应商对比层只列其他投标单位的文档：采购文件与当前投标单位在单供应商区已经列过', () => {
  const summary = {
    guide: '请对照原件核对',
    documents: [
      { label: '采购文件', pages: pages(12) },
      { label: '技术标', supplierId: 's1', supplierName: '甲', pages: pages(5) },
      { label: '商务标', supplierId: 's2', supplierName: '乙', pages: pages(33) },
      { label: '技术标', supplierId: 's3', supplierName: '丙', pages: [] },
    ],
  };
  assert.deepEqual(
    otherSuppliersAttention(summary, 's1').map((d) => [d.supplierId, d.label, d.pages.length]),
    [['s2', '商务标', 1]],
  );
});

test('没有说明、或别家没有要核对的页：空列表（界面不占位）', () => {
  assert.deepEqual(otherSuppliersAttention(null, 's1'), []);
  assert.deepEqual(otherSuppliersAttention(undefined, 's1'), []);
  assert.deepEqual(otherSuppliersAttention({ guide: '请对照原件核对', documents: [] }, 's1'), []);
  assert.deepEqual(
    otherSuppliersAttention(
      {
        guide: '请对照原件核对',
        documents: [
          { label: '采购文件', pages: pages(12) },
          { label: '技术标', supplierId: 's1', supplierName: '甲', pages: pages(5) },
        ],
      },
      's1',
    ),
    [],
  );
});

test('跨供应商对比层：别家有要核对的页才出「识别说明」，写明是其他投标单位的', () => {
  // 去掉注释再断言：写在块上面的说明注释不能替代码过关
  assert.ok(layerSource.includes('otherSuppliersAttention(data?.ocrAttention, activeSupplier)'));
  assert.ok(layerSource.includes('otherDocs.length > 0 && data?.ocrAttention && ('));
  assert.ok(layerSource.includes('<span>识别说明</span>'));
  assert.ok(layerSource.includes('其他投标单位有以下页面可能识别不完整，{data.ocrAttention.guide}'));
  assert.ok(layerSource.includes('第 ${p.page} 页'));
  // 这一块里供应商名一定有（没有供应商名的是采购文件，不在这里）
  assert.ok(layerSource.includes('{doc.supplierName} · {doc.label}：'));
});

test('「识别说明」块的图标描边 1.5（与本门户其余小图标一致）', () => {
  assert.ok(layerSource.includes('<AlertCircle size={14} strokeWidth={1.5} className="shrink-0" />'));
});
