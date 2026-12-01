// packages/shared/src/__tests__/scoring-standard.test.ts
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  coerceScoringSnapshot,
  draftScoringToSnapshot,
  hasMeaningfulScoringSnapshot,
  isLegacyScoringItems,
  migrateLegacyScoringItems,
  scoringSnapshotToDocxRows,
  scoringScoredTotal,
  validateScoringSnapshot,
  type ScoringStandardSnapshot,
} from '../scoring-standard';

const valid: ScoringStandardSnapshot = {
  items: [
    { category: 'QUALIFICATION', name: '资格审查', maxScore: 0, points: [] },
    { category: 'RESPONSIVE', name: '响应性评审', maxScore: 0, points: [] },
    {
      category: 'TECHNICAL', name: '技术方案', maxScore: 40,
      scoringCriteria: '技术参数完全响应得满分，一般偏离一项扣 2 分',
      points: [
        { name: '施工组织设计', fullScore: 25, objective: true },
        { name: '设备参数响应', fullScore: 15, evidenceHint: '技术偏离表', objective: false },
      ],
    },
    { category: 'BUSINESS', name: '企业业绩', maxScore: 20, points: [{ name: '同类业绩', fullScore: 20 }] },
    { category: 'PRICE', name: '价格部分', maxScore: 40, points: [{ name: '价格分', fullScore: 40 }] },
  ],
};

describe('validateScoringSnapshot', () => {
  it('完整标准 → ok', () => {
    const r = validateScoringSnapshot(valid);
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
  });

  it('打分类 Σ≠100 → MAX_SCORE_SUM_NOT_100', () => {
    const bad: ScoringStandardSnapshot = { items: [{ category: 'TECHNICAL', name: '技术', maxScore: 90, points: [{ name: 'a', fullScore: 90 }] }] };
    const r = validateScoringSnapshot(bad);
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === 'MAX_SCORE_SUM_NOT_100' && p.message.includes('90')));
  });

  it('打分类 0 满分 → SCORE_ITEM_ZERO_MAX（与后端 N10 同文案）', () => {
    const bad: ScoringStandardSnapshot = {
      items: [
        { category: 'TECHNICAL', name: '空项', maxScore: 0, points: [] },
        { category: 'BUSINESS', name: 'b', maxScore: 50, points: [{ name: 'p', fullScore: 50 }] },
        { category: 'PRICE', name: 'c', maxScore: 50, points: [{ name: 'p', fullScore: 50 }] },
      ],
    };
    const r = validateScoringSnapshot(bad);
    assert.ok(r.problems.some((p) => p.code === 'SCORE_ITEM_ZERO_MAX' && p.message.includes('空项')));
  });

  it('无得分点 → SCORE_ITEM_HAS_NO_POINTS', () => {
    const bad: ScoringStandardSnapshot = {
      items: [
        { category: 'TECHNICAL', name: '技术', maxScore: 60, points: [] },
        { category: 'BUSINESS', name: '商务', maxScore: 40, points: [{ name: 'p', fullScore: 40 }] },
      ],
    };
    assert.ok(validateScoringSnapshot(bad).problems.some((p) => p.code === 'SCORE_ITEM_HAS_NO_POINTS'));
  });

  it('得分点未配满（双向）→ POINTS_SUM_MISMATCH 两条文案', () => {
    const over: ScoringStandardSnapshot = {
      items: [
        { category: 'TECHNICAL', name: '技术', maxScore: 60, points: [{ name: 'a', fullScore: 70 }] },
        { category: 'BUSINESS', name: '商务', maxScore: 40, points: [{ name: 'p', fullScore: 40 }] },
      ],
    };
    const under: ScoringStandardSnapshot = {
      items: [
        { category: 'TECHNICAL', name: '技术', maxScore: 60, points: [{ name: 'a', fullScore: 50 }] },
        { category: 'BUSINESS', name: '商务', maxScore: 40, points: [{ name: 'p', fullScore: 40 }] },
      ],
    };
    assert.ok(validateScoringSnapshot(over).problems.some((p) => p.message.includes('超过其满分')));
    assert.ok(validateScoringSnapshot(under).problems.some((p) => p.message.includes('未达其满分') && p.message.includes('差额')));
  });

  it('通过性类目满分非 0 → PASS_FAIL_MUST_BE_ZERO', () => {
    const bad: ScoringStandardSnapshot = {
      items: [
        { category: 'QUALIFICATION', name: '资格', maxScore: 10, points: [] },
        { category: 'TECHNICAL', name: '技术', maxScore: 50, points: [{ name: 'p', fullScore: 50 }] },
        { category: 'BUSINESS', name: '商务', maxScore: 50, points: [{ name: 'p', fullScore: 50 }] },
      ],
    };
    assert.ok(validateScoringSnapshot(bad).problems.some((p) => p.code === 'PASS_FAIL_MUST_BE_ZERO'));
  });

  it('0.1+0.1+0.1 容差内不算未配满（浮点容差 0.05）', () => {
    const items: ScoringStandardSnapshot = {
      items: [
        { category: 'TECHNICAL', name: '技术', maxScore: 30, points: [{ name: 'a', fullScore: 10 }, { name: 'b', fullScore: 10 }, { name: 'c', fullScore: 10.0001 }] },
        { category: 'BUSINESS', name: '商务', maxScore: 70, points: [{ name: 'p', fullScore: 70 }] },
      ],
    };
    const r = validateScoringSnapshot(items);
    assert.ok(!r.problems.some((p) => p.code === 'POINTS_SUM_MISMATCH'));
  });
});

describe('migrateLegacyScoringItems', () => {
  it('旧四列 → v2：类目推断 + 默认得分点 + 「/」说明清空', () => {
    const snap = migrateLegacyScoringItems([
      { id: 'a', factor: '价格部分', score: '30', criteria: '价格分=（评审基准价/评审报价）×30', note: '/' },
      { id: 'b', factor: '技术方案', score: '40', criteria: '完全响应满分', note: '技术偏离表' },
      { id: 'c', factor: '', score: '', criteria: '', note: '' },
    ]);
    assert.ok(snap);
    assert.equal(snap.items.length, 2);
    assert.equal(snap.items[0].category, 'PRICE');
    assert.equal(snap.items[0].maxScore, 30);
    assert.equal(snap.items[0].points.length, 1);
    assert.equal(snap.items[0].points[0].fullScore, 30);
    assert.equal(snap.items[0].evidenceHint, undefined);
    assert.equal(snap.items[1].category, 'TECHNICAL');
    assert.equal(snap.items[1].evidenceHint, '技术偏离表');
  });

  it('全空行 → null', () => {
    assert.equal(migrateLegacyScoringItems([{ factor: '', score: '', criteria: '', note: '' }]), null);
    assert.equal(migrateLegacyScoringItems([]), null);
    assert.equal(migrateLegacyScoringItems(null), null);
  });

  it('isLegacyScoringItems 识别旧形状（v2 快照数组不误判）', () => {
    assert.equal(isLegacyScoringItems([{ factor: '价格', score: '30', criteria: '', note: '' }]), true);
    assert.equal(isLegacyScoringItems([{ category: 'PRICE', name: '价格', maxScore: 30, points: [] }]), false);
    assert.equal(isLegacyScoringItems([]), false);
    assert.equal(isLegacyScoringItems(null), false);
  });
});

describe('coerceScoringSnapshot', () => {
  it('LLM 畸形输出防御归一：坏行丢弃、数字收敛、通过性 points 清空', () => {
    const snap = coerceScoringSnapshot({
      items: [
        { name: '技术方案', category: 'TECHNICAL', maxScore: '40', scoringCriteria: ' 逐项打分 ', points: [{ name: '施工组织', fullScore: '40' }, { name: '', fullScore: 5 }] },
        { name: '资格审查', category: 'QUALIFICATION', maxScore: 0, points: [{ name: '不应存在', fullScore: 3 }] },
        { name: '', maxScore: 10, points: [] },
        'junk-string',
      ],
    });
    assert.ok(snap);
    assert.equal(snap.items.length, 2);
    assert.equal(snap.items[0].maxScore, 40);
    assert.equal(snap.items[0].scoringCriteria, '逐项打分');
    assert.equal(snap.items[0].points.length, 1);
    assert.equal(snap.items[1].points.length, 0);
  });

  it('完全不可救 → null', () => {
    assert.equal(coerceScoringSnapshot({ foo: 1 }), null);
    assert.equal(coerceScoringSnapshot('text'), null);
    assert.equal(coerceScoringSnapshot(null), null);
  });
});

describe('hasMeaningfulScoringSnapshot', () => {
  it('任一名称非空即已填写；空/null 未填写', () => {
    assert.equal(hasMeaningfulScoringSnapshot(valid), true);
    assert.equal(hasMeaningfulScoringSnapshot({ items: [] }), false);
    assert.equal(hasMeaningfulScoringSnapshot(null), false);
  });
});

describe('draftScoringToSnapshot / scoringScoredTotal / scoringSnapshotToDocxRows', () => {
  it('draftScoringToSnapshot：v2 直用、旧形状迁移、空/畸形 null', () => {
    assert.deepEqual(draftScoringToSnapshot(valid.items), valid);
    assert.equal(draftScoringToSnapshot([{ factor: '价格部分', score: '40', criteria: '公式', note: '/' }])?.items[0].name, '价格部分');
    assert.equal(draftScoringToSnapshot([]), null);
    assert.equal(draftScoringToSnapshot(undefined), null);
    assert.equal(draftScoringToSnapshot('垃圾'), null);
  });

  it('scoringScoredTotal：只累计打分类', () => {
    assert.equal(scoringScoredTotal(valid), 100);
    assert.equal(scoringScoredTotal({ items: [{ category: 'QUALIFICATION', name: 'a', maxScore: 0, points: [] }] }), null);
  });

  it('scoringSnapshotToDocxRows：类目前缀/通过制/圈号/说明列', () => {
    const rows = scoringSnapshotToDocxRows(valid);
    assert.equal(rows[0].score, '通过制');
    assert.equal(rows[2].factor, '技术评审·技术方案');
    assert.equal(rows[2].score, '40');
    assert.ok(rows[2].criteria.startsWith('技术参数完全响应得满分'));
    const pointLines = rows[2].criteria.split('\n').slice(1);
    assert.deepEqual(pointLines, [
      '①施工组织设计（满分25）', // 无自身要点 → 行尾无尾注
      '②设备参数响应（满分15）：技术偏离表', // 要点来自得分点自身
    ]);
    assert.equal(rows[0].note, '/');
  });

  it('scoringSnapshotToDocxRows：项级 evidenceHint 只进说明列、不进得分点行（审查 I-1 裁定）', () => {
    const rows = scoringSnapshotToDocxRows({
      items: [{ category: 'TECHNICAL', name: '技术方案', maxScore: 40, evidenceHint: '技术偏离表', points: [{ name: '施工组织设计', fullScore: 40 }] }],
    });
    assert.equal(rows[0].note, '技术偏离表');
    assert.equal(rows[0].criteria, '①施工组织设计（满分40）');
  });
});
