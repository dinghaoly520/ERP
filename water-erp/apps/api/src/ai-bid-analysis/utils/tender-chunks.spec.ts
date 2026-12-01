// apps/api/src/ai-bid-analysis/utils/tender-chunks.spec.ts
import { TenderPage } from '../types';
import {
  CHUNK_CONCURRENCY,
  CHUNK_MAX_CHARS,
  CHUNK_OVERLAP_PAGES,
  CHUNK_PAGES,
  chunkLabel,
  planTenderChunks,
} from './tender-chunks';

describe('常量取值（方案 §4 定值，不得自行微调）', () => {
  it('80 页、48,000 字、重叠 3 页、并发 4', () => {
    expect([CHUNK_PAGES, CHUNK_MAX_CHARS, CHUNK_OVERLAP_PAGES, CHUNK_CONCURRENCY]).toEqual([80, 48_000, 3, 4]);
  });
});

describe('planTenderChunks', () => {
  const pg = (page: number, text: string): TenderPage => ({ page, text });
  const shape = (cs: ReturnType<typeof planTenderChunks>) => cs.map((c) => [c.pages.length, c.from, c.to, c.overlap]);
  it('161 页 → 80/80/7，后两块各以前一块的末 3 页开头，每页都出现', () => {
    const cs = planTenderChunks(Array.from({ length: 161 }, (_, i) => pg(i + 1, 'x')));
    expect(shape(cs)).toEqual([[80, 1, 80, 0], [80, 78, 157, 3], [7, 155, 161, 3]]);
    expect(new Set(cs.flatMap((c) => c.pages.map((p) => p.page))).size).toBe(161);
  });
  it('相邻块重叠恰为前一块的末 3 页', () => {
    const cs = planTenderChunks(Array.from({ length: 161 }, (_, i) => pg(i + 1, 'x')));
    expect(cs.slice(1).map((c) => c.pages.slice(0, 3).map((p) => p.page).join(',')))
      .toEqual(cs.slice(0, -1).map((c) => c.pages.slice(-3).map((p) => p.page).join(',')));
  });
  it('关掉重叠（overlap=0）→ 80/80/1，页码连续无重叠', () => {
    const cs = planTenderChunks(Array.from({ length: 161 }, (_, i) => pg(i + 1, 'x')), 80, 48_000, 0);
    expect(shape(cs)).toEqual([[80, 1, 80, 0], [80, 81, 160, 0], [1, 161, 161, 0]]);
  });
  it('按字符数上限切块：100 页 × 1000 字 → 48/48/10（重叠页计入字数上限）', () => {
    expect(shape(planTenderChunks(Array.from({ length: 100 }, (_, i) => pg(i + 1, '字'.repeat(1000))))))
      .toEqual([[48, 1, 48, 0], [48, 46, 93, 3], [10, 91, 100, 3]]);
  });
  it('页很大、3 页重叠放不下时少重叠几页：每块仍 ≤ 48000 字、页码覆盖齐全', () => {
    const cs = planTenderChunks(Array.from({ length: 200 }, (_, i) => pg(i + 1, '字'.repeat(15_000))));
    expect(shape(cs).slice(0, 4)).toEqual([[3, 1, 3, 0], [3, 2, 4, 2], [3, 3, 5, 2], [3, 4, 6, 2]]);
    expect(cs.every((c) => c.pages.reduce((s, p) => s + p.text.length, 0) <= 48_000)).toBe(true);
    expect(new Set(cs.flatMap((c) => c.pages.map((p) => p.page))).size).toBe(200);
  });
  it('页数不一、3 页重叠连新页一起放不下时逐页让出：每块仍 ≤ 48000 字、页码覆盖齐全', () => {
    // 等长页的输入进不了让出循环（它的重叠上限来自「前一块页数−1」）；这条用非等长页真正驱动循环：
    // 第 2 块若带满 3 页重叠是 49000 字，必须从最早的重叠页起让出一页才装得下新页
    const lens = [1_000, 1_000, 1_000, 20_000, 20_000, 8_000, 100];
    const cs = planTenderChunks(lens.map((l, i) => pg(i + 1, '字'.repeat(l))));
    expect(shape(cs)).toEqual([[5, 1, 5, 0], [3, 4, 6, 2], [3, 5, 7, 2]]);
    expect(cs.map((c) => c.pages.reduce((s, p) => s + p.text.length, 0))).toEqual([43_000, 48_000, 28_100]);
    expect(cs.every((c) => c.pages.reduce((s, p) => s + p.text.length, 0) <= 48_000)).toBe(true);
    expect(new Set(cs.flatMap((c) => c.pages.map((p) => p.page))).size).toBe(7);
  });
  it('单页超长（docx 伪页）按空行段落切片，内容不丢', () => {
    const text = Array.from({ length: 110 }, () => '段'.repeat(1000)).join('\n\n');
    const cs = planTenderChunks([pg(1, text)]);
    expect(cs).toHaveLength(3);
    expect(cs.map((c) => c.part)).toEqual([{ i: 1, n: 3 }, { i: 2, n: 3 }, { i: 3, n: 3 }]);
    expect(cs.every((c) => c.from === 1 && c.to === 1 && c.overlap === 0)).toBe(true);
    expect(cs.every((c) => c.pages[0].text.length <= 48_000)).toBe(true);
    expect(cs.map((c) => c.pages[0].text).join('\n\n')).toBe(text);
  });
  it('没有空行的超长段落按上限硬切，拼接后等于原文', () => {
    const text = '字'.repeat(100_000);
    const cs = planTenderChunks([pg(7, text)]);
    expect(cs.map((c) => c.pages[0].text.length)).toEqual([48_000, 48_000, 4_000]);
    expect(cs.map((c) => c.pages[0].text).join('')).toBe(text);
    expect(cs.every((c) => c.from === 7 && c.to === 7)).toBe(true);
  });
  it('连续空行按一个空行处理，只折空白不丢字', () => {
    const paras = Array.from({ length: 60 }, () => '段'.repeat(1000));
    const cs = planTenderChunks([pg(1, paras.join('\n\n\n\n'))]); // Word 空段落：段间四个换行
    expect(cs).toHaveLength(2);
    expect(cs.every((c) => c.pages[0].text.length <= 48_000)).toBe(true);
    expect(cs.map((c) => c.pages[0].text).join('\n\n')).toBe(paras.join('\n\n'));
  });
  it('Windows 换行（\\r\\n）同样能按段落切', () => {
    const paras = Array.from({ length: 60 }, () => '段'.repeat(1000));
    const cs = planTenderChunks([pg(1, paras.join('\r\n\r\n'))]);
    expect(cs).toHaveLength(2);
    expect(cs.every((c) => !c.pages[0].text.includes('\r'))).toBe(true);
    expect(cs.map((c) => c.pages[0].text).join('\n\n')).toBe(paras.join('\n\n'));
  });
  it('伪页切片前后都不带重叠，切片之后的块从下一页重新开始', () => {
    const long = Array.from({ length: 110 }, () => '段'.repeat(1000)).join('\n\n');
    const cs = planTenderChunks([pg(1, 'a'), pg(2, long), pg(3, 'b'), pg(4, 'c')]);
    expect(cs.map((c) => [c.pages.map((p) => p.page).join(','), c.overlap, c.part?.i ?? 0]))
      .toEqual([['1', 0, 0], ['2', 0, 1], ['2', 0, 2], ['2', 0, 3], ['3,4', 0, 0]]);
  });
  it('空文本页照常占位，页码不错位', () => {
    expect(planTenderChunks([pg(1, 'a'), pg(2, ''), pg(3, 'b')])[0].pages).toEqual([pg(1, 'a'), pg(2, ''), pg(3, 'b')]);
  });

  // ── 边界 ──
  it('没有页 → 没有块；块的序号从 0 起连续', () => {
    expect(planTenderChunks([])).toEqual([]);
    const cs = planTenderChunks(Array.from({ length: 200 }, (_, i) => pg(i + 1, 'x')));
    expect(cs.map((c) => c.index)).toEqual(cs.map((_, i) => i));
  });
  it('切片之后的块从下一页重新开始，即使切片前面那个块有两页以上', () => {
    const long = Array.from({ length: 110 }, () => '段'.repeat(1000)).join('\n\n');
    const cs = planTenderChunks([pg(1, 'a'), pg(2, 'b'), pg(3, long), pg(4, 'c'), pg(5, 'd')]);
    expect(cs.map((c) => [c.pages.map((p) => p.page).join(','), c.overlap, c.part?.i ?? 0]))
      .toEqual([['1,2', 0, 0], ['3', 0, 1], ['3', 0, 2], ['3', 0, 3], ['4,5', 0, 0]]);
  });
  it('前一块不足 2 页时不重叠（每块只装得下 1 页时，页码连续不重复）', () => {
    const cs = planTenderChunks(Array.from({ length: 4 }, (_, i) => pg(i + 1, 'x')), 1, 48_000, 3);
    expect(shape(cs)).toEqual([[1, 1, 1, 0], [1, 2, 2, 0], [1, 3, 3, 0], [1, 4, 4, 0]]);
  });
  it('页数上限小于重叠页数时重叠随之收窄', () => {
    const cs = planTenderChunks(Array.from({ length: 10 }, (_, i) => pg(i + 1, 'x')), 3, 48_000, 3);
    expect(shape(cs)).toEqual([[3, 1, 3, 0], [3, 2, 4, 2], [3, 3, 5, 2], [3, 4, 6, 2], [3, 5, 7, 2], [3, 6, 8, 2], [3, 7, 9, 2], [3, 8, 10, 2]]);
  });
  it('恰好等于字数上限的页正常装填；多一个字才切片', () => {
    expect(planTenderChunks([pg(1, '字'.repeat(48_000))])).toHaveLength(1);
    const cs = planTenderChunks([pg(1, '字'.repeat(48_001))]);
    expect(cs.map((c) => [c.pages[0].text.length, c.part?.i, c.part?.n])).toEqual([[48_000, 1, 2], [1, 2, 2]]);
  });
  it('第一页就超长时不影响后面按页装填', () => {
    const long = Array.from({ length: 110 }, () => '段'.repeat(1000)).join('\n\n');
    const cs = planTenderChunks([pg(1, long), pg(2, 'a'), pg(3, 'b')]);
    expect(cs.map((c) => [c.pages.map((p) => p.page).join(','), c.overlap])).toEqual([['1', 0], ['1', 0], ['1', 0], ['2,3', 0]]);
  });
  it('字符数只计页文本：标记与拼接换行不占上限（两页合计恰好 48000 字装进一块）', () => {
    expect(planTenderChunks([pg(1, '字'.repeat(24_000)), pg(2, '字'.repeat(24_000))])).toHaveLength(1);
    expect(shape(planTenderChunks([pg(1, '字'.repeat(24_001)), pg(2, '字'.repeat(24_000))]))).toEqual([[1, 1, 1, 0], [1, 2, 2, 0]]);
  });
  it('段内混有空格、制表符的行不会被当成空行切开', () => {
    const text = Array.from({ length: 60 }, () => '段'.repeat(1000)).join('\n \n');
    const cs = planTenderChunks([pg(1, text)]);
    expect(cs).toHaveLength(2);
    expect(cs.map((c) => c.pages[0].text).join('')).toBe(text);
  });
  it('超长页整页只有换行 → 没有切片（不产生空块）', () => {
    expect(planTenderChunks([pg(1, '\n'.repeat(50_000)), pg(2, 'a')])).toEqual([
      { index: 0, from: 2, to: 2, pages: [pg(2, 'a')], overlap: 0 },
    ]);
  });
});

describe('chunkLabel', () => {
  it('多页块', () => {
    expect(chunkLabel({ index: 0, from: 81, to: 160, pages: [], overlap: 0 }, 161)).toBe('第81至160页，全文共161页');
  });
  it('单页块', () => {
    expect(chunkLabel({ index: 0, from: 5, to: 5, pages: [], overlap: 0 }, 300)).toBe('第5页，全文共300页');
  });
  it('子页片段', () => {
    expect(chunkLabel({ index: 1, from: 1, to: 1, pages: [], overlap: 0, part: { i: 2, n: 3 } }, 1)).toBe('第1页，第2/3部分，全文共1页');
  });
});
