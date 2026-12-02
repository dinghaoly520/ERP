import { passTag, priceBasisLine, starredParagraphs, RANKING_COLUMNS, RANKING_WIDTHS } from './report-copy';

it('审查项结论标签：没有结论的不加标签', () => {
  expect([true, false, null, undefined].map(passTag)).toEqual(['【通过】', '【不通过】', '【待核对】', '']);
});

it('价格项的计算依据一行；旧结果没有依据时不显示', () => {
  expect(priceBasisLine({ priceBasis: { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 3 家' } }))
    .toBe('计算依据：最低评标价法（项目配置的价格公式）——有效报价 3 家');
  expect(priceBasisLine({})).toBeNull();
});

it('★条款：未满足、需人工核对分列；都没有就是全部满足；旧结果（没有 pending）与原来一样', () => {
  expect(starredParagraphs({ allMet: false, unmet: ['条款一'], pending: ['条款二'] })).toEqual([
    { text: '★ 实质性条款未完全响应（1 项未满足）：', bold: true }, { text: '  ✗ 条款一' },
    { text: '★ 实质性条款需人工核对（1 项）：', bold: true }, { text: '  ？ 条款二' },
  ]);
  expect(starredParagraphs({ allMet: false, unmet: ['★号条款：安全生产许可证'] })).toEqual([
    { text: '★ 实质性条款未完全响应（1 项未满足）：', bold: true }, { text: '  ✗ ★号条款：安全生产许可证' },
  ]);
  expect(starredParagraphs({ allMet: true, unmet: [] })).toEqual([{ text: '★ 实质性条款：全部响应满足' }]);
  expect(starredParagraphs(null)).toEqual([]);
});

it('排名表的列与列宽对得上', () => {
  expect(RANKING_COLUMNS).toEqual(['排名', '投标单位', '总分', '技术分', '商务分', '报价分', '资格']);
  expect(RANKING_WIDTHS).toHaveLength(RANKING_COLUMNS.length);
});
