# 评分标准一体化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 以 `BidScoreItem`/`BidScorePoint` 为唯一权威，把采购文件编写的评分表改造为其编辑视图（live/local 双模式 headless hook），docx 从权威数据渲染，AI 生成升级为结构化输出。

**Architecture:** shared 纯函数层（快照类型/校验/迁移）→ 后端小扩展（DTO 细则字段、AI 结构化端点、导出读权威）→ 前端把 868 行 `ScoreStandardEditor` 抽成 `useLiveScoreStandard`/`useLocalScoreStandard` 双 hook + 同一视图，三个挂载点（03 面板/项目弹窗/全局台）共用；旧四列通路全链退役。

**Tech Stack:** NestJS 11 + Prisma（零 schema 变更）、Next.js 16 App Router、`@water-erp/shared`（tsx --test）、pnpm workspace。

**Spec:** `docs/superpowers/specs/2026-12-01-scoring-standard-unification-design.md`

## Global Constraints

- **零数据库迁移**：不改 `schema.prisma`（`scoringCriteria`/`evidenceHint` 列已存在）。
- **专家侧零波及**：不碰 `expert/`、评标打分矩阵、开评标执行代码。
- **docx 模板文件不动**：`fillScoringStandardTable` 的定位/克隆逻辑保持，只换输入行来源。
- **错误出口**：前端用户可见报错一律 `userFacingMessage(e, '兜底中文')`（`@water-erp/client`）；后端异常消息不得夹内部枚举名/表名/环境变量名（`exception-copy.spec.ts` 静态扫描）。
- **文案**：中文、无英文黑话、无机制泄露（每 30 秒轮询之类实现细节禁写）；改文案须同步测试断言。
- **提交纪律**：每任务一提交；禁 `git add -A`；commit 信息尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- **构建顺序**：改 `packages/shared/src` 后必须 `pnpm --filter @water-erp/shared build`（dist 消费）。
- **验证命令**：shared → `pnpm --filter @water-erp/shared test`；api → `pnpm --filter api test -- <pattern>` + `pnpm --filter api exec tsc --noEmit`；web → `pnpm --filter web exec tsc --noEmit` + `pnpm --filter web lint`。

---

### Task 1: shared 快照类型 + 校验纯函数 + 旧→v2 迁移

**Files:**
- Create: `packages/shared/src/scoring-standard.ts`
- Modify: `packages/shared/src/index.ts`（追加一行 export）
- Test: `packages/shared/src/__tests__/scoring-standard.test.ts`

**Interfaces:**
- Produces: `ScoreCategory`、`ScoringStandardSnapshot`/`ScoringSnapshotItem`/`ScoringSnapshotPoint`、`LegacyScoringItemRow`、`validateScoringSnapshot(snapshot)`、`isPassFailScoringCategory(c)`、`isLegacyScoringItems(v)`、`migrateLegacyScoringItems(rows)`、`coerceScoringSnapshot(raw)`、`hasMeaningfulScoringSnapshot(snapshot)`、`SCORING_CIRCLED_DIGITS`。后续所有任务（后端与前端）从 `@water-erp/shared` 导入。

- [ ] **Step 1: 写失败测试**

```ts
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
      evidenceHint: '技术偏离表',
      points: [
        { name: '施工组织设计', fullScore: 25, objective: true },
        { name: '设备参数响应', fullScore: 15, objective: false },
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
    assert.ok(rows[2].criteria.includes('①施工组织设计（满分25）'));
    assert.ok(rows[2].criteria.includes('②设备参数响应（满分15）：技术偏离表'));
    assert.equal(rows[0].note, '/');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @water-erp/shared test 2>&1 | grep scoring`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `packages/shared/src/scoring-standard.ts`**

```ts
/** 评分标准快照（2026-12-01 一体化 spec）：草稿 / 模板 / AI 生成 / docx 导出四方共用的
 *  唯一交换形状。权威存储是 BidScoreItem/BidScorePoint（Prisma，零 schema 变更）；
 *  本模块纯类型+纯函数，浏览器与 Node 同源可跑。校验三条规则与
 *  apps/api ScoreStandardValidator 同口径同文案（Σ=100 / 得分点配满双向 / 通过性零分）。 */

export type ScoreCategory =
  | 'QUALIFICATION'
  | 'RESPONSIVE'
  | 'BUSINESS'
  | 'TECHNICAL'
  | 'PRICE';

export interface ScoringSnapshotPoint {
  name: string;
  fullScore: number;
  evidenceHint?: string;
  objective?: boolean; // 缺省 true（客观=专家勾选制）
}

export interface ScoringSnapshotItem {
  category: ScoreCategory;
  name: string;
  maxScore: number; // 通过性类目恒 0
  scoringCriteria?: string;
  evidenceHint?: string;
  points: ScoringSnapshotPoint[];
}

export interface ScoringStandardSnapshot {
  items: ScoringSnapshotItem[];
}

/** 旧四列草稿行（询比 v2 时代 draft.scoringItems 存量形状，懒迁移输入） */
export interface LegacyScoringItemRow {
  id?: string;
  factor: string;
  score: string;
  criteria: string;
  note: string;
}

export type ScoringSnapshotProblemCode =
  | 'PASS_FAIL_MUST_BE_ZERO'
  | 'SCORE_ITEM_ZERO_MAX'
  | 'MAX_SCORE_SUM_NOT_100'
  | 'SCORE_ITEM_HAS_NO_POINTS'
  | 'POINTS_SUM_MISMATCH';

export interface ScoringSnapshotProblem {
  code: ScoringSnapshotProblemCode;
  message: string;
}

const PASS_FAIL = new Set<ScoreCategory>(['QUALIFICATION', 'RESPONSIVE']);
const SCORING = new Set<ScoreCategory>(['BUSINESS', 'TECHNICAL', 'PRICE']);
/** 浮点容差（与后端 ScoreStandardValidator 同值：0.1+0.1+0.1≠0.3） */
const EPS = 0.05;

export const isPassFailScoringCategory = (c: ScoreCategory): boolean => PASS_FAIL.has(c);

export function validateScoringSnapshot(
  snapshot: ScoringStandardSnapshot | null | undefined,
): { ok: boolean; problems: ScoringSnapshotProblem[] } {
  const problems: ScoringSnapshotProblem[] = [];
  const items = snapshot?.items ?? [];
  for (const item of items) {
    if (PASS_FAIL.has(item.category)) {
      if (Number(item.maxScore) !== 0) {
        problems.push({ code: 'PASS_FAIL_MUST_BE_ZERO', message: '通过性审查类别满分必须为 0' });
      }
    } else if (Number(item.maxScore) <= 0) {
      problems.push({
        code: 'SCORE_ITEM_ZERO_MAX',
        message: `评分项「${item.name}」为打分类但满分为 0，请删除或设置满分`,
      });
    }
  }
  const sumMax = items
    .filter((i) => SCORING.has(i.category))
    .reduce((s, i) => s + Number(i.maxScore), 0);
  if (Math.abs(sumMax - 100) > EPS) {
    problems.push({ code: 'MAX_SCORE_SUM_NOT_100', message: `打分类满分合计须为 100,当前为 ${sumMax}` });
  }
  for (const item of items.filter((i) => SCORING.has(i.category))) {
    const pts = item.points ?? [];
    if (pts.length === 0) {
      problems.push({ code: 'SCORE_ITEM_HAS_NO_POINTS', message: `评分项「${item.name}」未设置得分点` });
      continue;
    }
    const sum = pts.reduce((s, p) => s + Number(p.fullScore), 0);
    if (sum - Number(item.maxScore) > EPS) {
      problems.push({
        code: 'POINTS_SUM_MISMATCH',
        message: `评分项「${item.name}」得分点满分合计 ${sum} 超过其满分 ${item.maxScore}`,
      });
    } else if (Number(item.maxScore) - sum > EPS) {
      problems.push({
        code: 'POINTS_SUM_MISMATCH',
        message: `评分项「${item.name}」得分点满分合计 ${sum} 未达其满分 ${item.maxScore}（差额 ${Number(item.maxScore) - sum} 未分配）`,
      });
    }
  }
  return { ok: problems.length === 0, problems };
}

export function isLegacyScoringItems(value: unknown): value is LegacyScoringItemRow[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (it) => it === null || typeof it !== 'object' || 'factor' in (it as Record<string, unknown>),
  ) && value.some((it) => it && typeof it === 'object' && 'factor' in (it as Record<string, unknown>));
}

function inferLegacyCategory(text: string): ScoreCategory {
  if (/价格|报价|费率|费用/.test(text)) return 'PRICE';
  if (/商务|业绩|信誉|财务|履约/.test(text)) return 'BUSINESS';
  if (/资格/.test(text)) return 'QUALIFICATION';
  if (/符合|响应|偏离/.test(text)) return 'RESPONSIVE';
  return 'TECHNICAL';
}

export function migrateLegacyScoringItems(
  rows: LegacyScoringItemRow[] | null | undefined,
): ScoringStandardSnapshot | null {
  if (!rows?.length) return null;
  const items: ScoringSnapshotItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const name = String(row.factor ?? '').trim();
    const criteria = String(row.criteria ?? '').trim();
    if (!name && !criteria) continue;
    const maxScore = Math.max(0, Number.parseFloat(String(row.score ?? '').replace(/[^0-9.]/g, '')) || 0);
    const hint = String(row.note ?? '').trim();
    items.push({
      category: inferLegacyCategory(name || criteria),
      name: name || criteria.slice(0, 20),
      maxScore,
      scoringCriteria: criteria || undefined,
      evidenceHint: hint && hint !== '/' ? hint : undefined,
      points: maxScore > 0 ? [{ name: name || '综合', fullScore: maxScore, objective: true }] : [],
    });
  }
  return items.length ? { items } : null;
}

/** 防御归一（AI 输出/外部 JSON 入口）：畸形行丢弃、数字收敛、通过性 points 清空。不可救返回 null。 */
export function coerceScoringSnapshot(raw: unknown): ScoringStandardSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const asObj = raw as { items?: unknown };
  const rawItems: unknown[] | null = Array.isArray(asObj.items)
    ? asObj.items
    : Array.isArray(raw)
      ? (raw as unknown[])
      : null;
  if (!rawItems) return null;
  const items: ScoringSnapshotItem[] = [];
  for (const it of rawItems) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const r = it as Record<string, unknown>;
    const name = String(r.name ?? '').trim();
    if (!name) continue;
    const category = (PASS_FAIL.has(r.category as ScoreCategory) || SCORING.has(r.category as ScoreCategory)
      ? r.category
      : 'TECHNICAL') as ScoreCategory;
    const maxScore = Number(r.maxScore);
    const points = (Array.isArray(r.points) ? r.points : []).flatMap((p) => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return [];
      const pr = p as Record<string, unknown>;
      const pn = String(pr.name ?? '').trim();
      const pf = Number(pr.fullScore);
      if (!pn || !Number.isFinite(pf) || pf < 0) return [];
      return [{
        name: pn,
        fullScore: pf,
        evidenceHint: String(pr.evidenceHint ?? '').trim() || undefined,
        objective: pr.objective !== false,
      }];
    });
    items.push({
      category,
      name,
      maxScore: Number.isFinite(maxScore) && maxScore >= 0 ? maxScore : 0,
      scoringCriteria: String(r.scoringCriteria ?? '').trim() || undefined,
      evidenceHint: String(r.evidenceHint ?? '').trim() || undefined,
      points: PASS_FAIL.has(category) ? [] : points,
    });
  }
  return items.length ? { items } : null;
}

/** 已填写口径（章节进度/导出预检）：任一评分项名称非空。 */
export function hasMeaningfulScoringSnapshot(
  snapshot: ScoringStandardSnapshot | null | undefined,
): boolean {
  return !!snapshot?.items?.some((it) => it.name.trim().length > 0);
}

/** docx 评分标准列的得分点圈号（超出十项回落带括号数字） */
export const SCORING_CIRCLED_DIGITS = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'] as const;

/** 草稿评分值归一（旧四列懒迁移 / v2 直用 / 畸形拒识）——服务端导出与前端预览共用 */
export function draftScoringToSnapshot(raw: unknown): ScoringStandardSnapshot | null {
  if (isLegacyScoringItems(raw)) return migrateLegacyScoringItems(raw as LegacyScoringItemRow[]);
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) return null;
  return coerceScoringSnapshot(raw);
}

/** 打分类满分合计（屏上合计/docx 合计行；无可解析值返回 null） */
export function scoringScoredTotal(snapshot: ScoringStandardSnapshot | null | undefined): number | null {
  const scored = (snapshot?.items ?? []).filter((it) => SCORING.has(it.category));
  if (scored.length === 0) return null;
  return scored.reduce((s, it) => s + Number(it.maxScore), 0);
}

/** v2 快照 → docx 评分表四列行（服务端导出与前端预览共用同一渲染口径）。
 *  列映射：评分因素=「类目·名称」、分值=通过性「通过制」/打分类满分、
 *  评分标准=细则+得分点圈号逐条、说明=评审要点（空则「/」）。 */
export function scoringSnapshotToDocxRows(
  snapshot: ScoringStandardSnapshot | null | undefined,
): Array<{ factor: string; score: string; criteria: string; note: string }> {
  if (!snapshot?.items?.length) return [];
  return snapshot.items.map((it) => {
    const passFail = PASS_FAIL.has(it.category);
    const pointLines = (it.points ?? []).map((p, i) => {
      const circled = SCORING_CIRCLED_DIGITS[i] ?? `(${i + 1})`;
      return `${circled}${p.name}（满分${p.fullScore}）${p.evidenceHint ? `：${p.evidenceHint}` : ''}`;
    });
    return {
      factor: `${CATEGORY_LABEL[it.category] ?? it.category}·${it.name}`,
      score: passFail ? '通过制' : String(it.maxScore),
      criteria: [it.scoringCriteria?.trim(), ...pointLines].filter(Boolean).join('\n') || '/',
      note: it.evidenceHint?.trim() || '/',
    };
  });
}
```

（顶部 import 追加 `CATEGORY_LABEL`——已在本包 `constants.ts` 导出，同包内 `import { CATEGORY_LABEL } from './constants';`。）

`packages/shared/src/index.ts` 末尾追加：

```ts
export * from './scoring-standard';
```

- [ ] **Step 4: 跑测试确认通过 + 构建**

Run: `pnpm --filter @water-erp/shared test && pnpm --filter @water-erp/shared build`
Expected: 全部 PASS；tsc 无错

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/scoring-standard.ts packages/shared/src/index.ts packages/shared/src/__tests__/scoring-standard.test.ts
git commit -m "feat(shared): 评分标准快照类型+校验纯函数+旧四列懒迁移——一体化 spec Task 1"
```

---

### Task 2: 后端评分项支持 scoringCriteria/evidenceHint

**Files:**
- Modify: `apps/api/src/bid/dto/create-score-item.dto.ts`
- Modify: `apps/api/src/bid/dto/update-score-item.dto.ts`
- Modify: `apps/api/src/bid/bid-score-standard.service.ts`（createScoreItem ~行 96-101、updateScoreItem ~行 137-145）
- Test: `apps/api/src/bid/bid-score-standard-criteria.spec.ts`（新建）

**Interfaces:**
- Consumes: Task 1 无依赖；沿用现有 `CreateScoreItemDto`/`UpdateScoreItemDto`。
- Produces: `POST /bid/projects/:id/score-items` 与 `PATCH .../score-items/:itemId` 的 body 可带 `scoringCriteria?: string; evidenceHint?: string`（写库+审计 diff）。前端 Task 5/6/9 依赖。

- [ ] **Step 1: 写失败测试 `apps/api/src/bid/bid-score-standard-criteria.spec.ts`**

```ts
import { BidScoreStandardService } from './bid-score-standard.service';

/** 评分项细则/评审要点落库（2026-12-01 一体化 spec Task 2）：此前 DTO 不收两列，
 *  编写侧全套同构需要把 scoringCriteria/evidenceHint 一并写入权威模型。 */
describe('BidScoreStandardService 评分项细则字段', () => {
  const tx = {
    bidProject: { update: jest.fn() },
    bidScoreItem: {
      create: jest.fn().mockResolvedValue({ id: 'it1', name: '技术方案', points: [] }),
      update: jest.fn().mockResolvedValue({ id: 'it1', name: '技术方案', points: [] }),
    },
  };
  const prisma = {
    bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'DOWNLOAD', name: '测试项目' }) },
    bidScoreItem: { findFirst: jest.fn().mockResolvedValue({ id: 'it1', projectId: 'bp1', category: 'TECHNICAL', name: '旧名', maxScore: 40 }) },
    $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
  };
  const validator = { assertPassFailMaxScore: jest.fn() };
  const service = new BidScoreStandardService(prisma as any, validator as any);

  beforeEach(() => jest.clearAllMocks());

  it('create 携带 scoringCriteria/evidenceHint → 落库', async () => {
    await service.createScoreItem('bp1', {
      category: 'TECHNICAL', name: '技术方案', maxScore: 40,
      scoringCriteria: '完全响应得满分', evidenceHint: '技术偏离表',
    } as any, { userId: 'u1', role: 'staff' });
    expect(tx.bidScoreItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ scoringCriteria: '完全响应得满分', evidenceHint: '技术偏离表' }),
    }));
  });

  it('update 仅带 scoringCriteria → diff 留痕 + 落库', async () => {
    await service.updateScoreItem('bp1', 'it1', {
      scoringCriteria: '新细则',
    } as any, { userId: 'u1', role: 'staff' });
    expect(tx.bidScoreItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ scoringCriteria: '新细则' }),
    }));
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- bid-score-standard-criteria`
Expected: FAIL（`data` 不含两字段）

- [ ] **Step 3: 扩展 DTO**

`create-score-item.dto.ts` 末尾（`maxScore` 后）追加（import 行对齐 `update-score-item.dto.ts` 的 `EmptyAsUndefined` 来源）：

```ts
  @EmptyAsUndefined()
  @IsString()
  @IsOptional()
  scoringCriteria?: string;

  @EmptyAsUndefined()
  @IsString()
  @IsOptional()
  evidenceHint?: string;
```

（create dto 需补 `@IsOptional()`、`@IsString()`、`@EmptyAsUndefined` 的 import；update dto 已有这两个装饰器与 import，只追加同款两字段。）

- [ ] **Step 4: 服务落库**

`bid-score-standard.service.ts` `createScoreItem` 的 `tx.bidScoreItem.create` data（行 ~97）改为：

```ts
        data: {
          projectId,
          category: dto.category,
          name: dto.name,
          maxScore: dto.maxScore,
          ...(dto.scoringCriteria !== undefined && dto.scoringCriteria !== '' && { scoringCriteria: dto.scoringCriteria }),
          ...(dto.evidenceHint !== undefined && dto.evidenceHint !== '' && { evidenceHint: dto.evidenceHint }),
        },
```

`updateScoreItem` 的 `tx.bidScoreItem.update` data（行 ~139）追加两行同款条件展开；diff 记录（行 ~128-131 后）追加：

```ts
    if (dto.scoringCriteria !== undefined && dto.scoringCriteria !== (existing.scoringCriteria ?? '')) diffs.push('scoringCriteria 已更新');
    if (dto.evidenceHint !== undefined && dto.evidenceHint !== (existing.evidenceHint ?? '')) diffs.push('evidenceHint 已更新');
```

（`findFirst` 查 existing 处若未 select 两列则补进 select/整行取。）

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm --filter api test -- bid-score-standard-criteria && pnpm --filter api exec tsc --noEmit`
Expected: PASS；tsc 绿

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/bid/dto/create-score-item.dto.ts apps/api/src/bid/dto/update-score-item.dto.ts apps/api/src/bid/bid-score-standard.service.ts apps/api/src/bid/bid-score-standard-criteria.spec.ts
git commit -m "feat(bid): 评分项 DTO/服务支持 scoringCriteria/evidenceHint——一体化 spec Task 2"
```

---

### Task 3: AI 结构化生成端点

**Files:**
- Create: `apps/api/src/ai/dto/scoring-standard-generate.dto.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`（`tenderFieldGenerate` 路由后，~行 261）
- Modify: `apps/api/src/ai/ai.service.ts`（`generateTenderFieldContent` 附近新增方法）
- Test: `apps/api/src/ai/ai.scoring-standard-generate.spec.ts`（新建）

**Interfaces:**
- Consumes: Task 1 的 `coerceScoringSnapshot`/`validateScoringSnapshot`；`LlmService.chatJson`。
- Produces: `POST /api/ai/scoring-standard-generate`，body `{ documentType, projectName?, procurementMethod?, procurementDemand? }`（documentType ∈ 四评分必填类型），成功返回 `ScoringStandardSnapshot`，失败 400 `SCORING_AI_INVALID`。前端 Task 5 封装、Task 7 视图消费。

- [ ] **Step 1: 写失败测试 `apps/api/src/ai/ai.scoring-standard-generate.spec.ts`**

```ts
import { BadRequestException } from '@nestjs/common';
import { AiService } from './ai.service';

describe('AiService.generateScoringStandard', () => {
  const llm = { chatJson: jest.fn() };
  const service = new AiService(
    {} as any, {} as any, llm as any, {} as any, {} as any, {} as any,
  );

  beforeEach(() => jest.clearAllMocks());

  const good = {
    items: [
      { category: 'TECHNICAL', name: '技术方案', maxScore: 50, scoringCriteria: '完全响应满分', points: [{ name: '施工组织', fullScore: 50 }] },
      { category: 'PRICE', name: '价格部分', maxScore: 50, scoringCriteria: '价格分=（评审基准价/评审报价）×50', points: [{ name: '价格分', fullScore: 50 }] },
    ],
  };

  it('首次即合规 → 直接返回快照', async () => {
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', projectName: '测试' });
    expect(snap.items).toHaveLength(2);
    expect(llm.chatJson).toHaveBeenCalledTimes(1);
  });

  it('Σ≠100 → 携问题重试修正后返回', async () => {
    llm.chatJson.mockResolvedValueOnce({ items: [{ category: 'TECHNICAL', name: '技术', maxScore: 90, points: [{ name: 'a', fullScore: 90 }] }] });
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE' });
    expect(snap.items).toHaveLength(2);
    expect(llm.chatJson).toHaveBeenCalledTimes(2);
    // 重试 prompt 必须带上首轮问题清单（修正引导）
    expect(String(llm.chatJson.mock.calls[1][1])).toContain('90');
  });

  it('三次均不合规 → 400 SCORING_AI_INVALID（不静默吞）', async () => {
    llm.chatJson.mockResolvedValue({ junk: true });
    await expect(
      service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE' }),
    ).rejects.toMatchObject({ response: { code: 'SCORING_AI_INVALID' } });
    expect(llm.chatJson).toHaveBeenCalledTimes(3);
  });

  it('不可解析输出同样计入重试', async () => {
    llm.chatJson.mockResolvedValueOnce('纯文本不是 JSON');
    llm.chatJson.mockResolvedValueOnce(good);
    await expect(service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE' })).resolves.toBeDefined();
  });

  it('documentType 非评分必填类型 → 400', async () => {
    await expect(
      service.generateScoringStandard({ documentType: 'SINGLE_SOURCE' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(llm.chatJson).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- ai.scoring-standard-generate`
Expected: FAIL（方法不存在）

- [ ] **Step 3: 实现 DTO `apps/api/src/ai/dto/scoring-standard-generate.dto.ts`**

```ts
import { IsIn, IsOptional, IsString } from 'class-validator';

export class ScoringStandardGenerateDto {
  @IsIn(['INQUIRY_PURCHASE', 'INVITED_BIDDING', 'PUBLIC_BIDDING', 'COMPETITIVE_NEGOTIATION'])
  documentType: string;

  @IsString()
  @IsOptional()
  projectName?: string;

  @IsString()
  @IsOptional()
  procurementMethod?: string;

  /** 采购需求文本（商务/技术要求）——弹窗场景从 PMI 章节取、全局台从草稿取 */
  @IsString()
  @IsOptional()
  procurementDemand?: string;
}
```

- [ ] **Step 4: 实现 ai.service 方法**

`ai.service.ts` 顶部 import 追加（对齐现有 import 风格）：

```ts
import { coerceScoringSnapshot, validateScoringSnapshot } from '@water-erp/shared';
```

`generateTenderFieldContent` 方法后新增：

```ts
  /** 评分标准结构化生成（2026-12-01 一体化 spec Task 3）：替代旧四列文本通路——
   *  LLM 输出 {items:[...]} 快照，coerce 防御归一后按共享校验器验三条闸，
   *  不合规携问题清单重试（上限 3 次），仍不合规明确报错不静默。 */
  async generateScoringStandard(payload: {
    documentType: string;
    projectName?: string;
    procurementMethod?: string;
    procurementDemand?: string;
  }) {
    const REQUIRED = ['INQUIRY_PURCHASE', 'INVITED_BIDDING', 'PUBLIC_BIDDING', 'COMPETITIVE_NEGOTIATION'];
    if (!REQUIRED.includes(payload.documentType)) {
      throw new BadRequestException({ error: '该采购方式不使用综合评分法，无需生成评分标准', code: 'SCORING_TYPE_NOT_REQUIRED' });
    }
    const methodLabel = payload.documentType === 'COMPETITIVE_NEGOTIATION' ? '竞争性谈判' : payload.documentType === 'INQUIRY_PURCHASE' ? '询比采购' : '招标';
    const systemPrompt = [
      `你是政府采购文件编制专家。请为一场${methodLabel}采购生成「综合评分法评审标准」。`,
      '只输出一个 JSON 对象，不要任何解释文字或 Markdown 代码块，形状为：',
      '{"items":[{"category":"QUALIFICATION|RESPONSIVE|BUSINESS|TECHNICAL|PRICE","name":"评分项名称","maxScore":数字,"scoringCriteria":"评分细则（具体打分规则与计算公式）","evidenceHint":"评审依据或证明材料要求","points":[{"name":"得分点名称","fullScore":数字,"evidenceHint":"要点","objective":true}]}]}',
      '硬性要求：',
      '1. QUALIFICATION（资格审查）与 RESPONSIVE（响应性评审）是通过性审查，maxScore 恒为 0，points 为空数组；',
      '2. BUSINESS/TECHNICAL/PRICE 为打分类，全部 maxScore 合计必须正好等于 100；',
      '3. 每个打分类项必须至少 1 个得分点，且得分点 fullScore 合计等于该项 maxScore；',
      '4. 打分类产出 4-8 个评分项，覆盖价格、技术、商务维度；价格项细则给公式（如 价格分=（评审基准价/评审报价）×分值，四舍五入保留两位小数）；',
      '5. scoringCriteria 写具体可执行的打分规则，禁止出现「待定」「另行约定」或下划线占位；evidenceHint 写评审依据，无则写「/」。',
    ].join('\n');
    const userBase = [
      payload.projectName ? `项目名称：${payload.projectName}` : '',
      payload.procurementMethod ? `采购方式：${payload.procurementMethod}` : '',
      payload.procurementDemand ? `采购需求（商务/技术要求摘要）：\n${payload.procurementDemand.slice(0, 4000)}` : '',
    ].filter(Boolean).join('\n');
    let problems: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const userPrompt = problems.length
        ? `${userBase}\n\n上一轮输出未通过校验，问题如下，请修正后重新输出完整 JSON：\n${problems.map((p, i) => `${i + 1}. ${p}`).join('\n')}`
        : userBase;
      const raw = await this.llm.chatJson<unknown>(systemPrompt, userPrompt, 0);
      const snapshot = coerceScoringSnapshot(raw);
      if (!snapshot) {
        problems = ['AI 返回内容无法解析为评分标准结构'];
        continue;
      }
      const verdict = validateScoringSnapshot(snapshot);
      if (verdict.ok) return snapshot;
      problems = verdict.problems.map((p) => p.message);
    }
    throw new BadRequestException({
      error: `AI 生成的评分标准未通过完整性校验：${problems.slice(0, 3).join('；')}。请重试或手工编制`,
      code: 'SCORING_AI_INVALID',
    });
  }
```

- [ ] **Step 5: 控制器路由 `ai.controller.ts`**

`scoring-standard-generate` 路由（放在 `tenderFieldGenerate` 之后）+ DTO import：

```ts
  @Post('scoring-standard-generate')
  @ApiOperation({ summary: 'AI生成综合评分法评审标准（结构化）' })
  @Roles('admin', 'bid_host', 'leader', 'staff')
  async generateScoringStandard(@Body() payload: ScoringStandardGenerateDto) {
    return this.aiService.generateScoringStandard(payload);
  }
```

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm --filter api test -- ai.scoring-standard-generate && pnpm --filter api exec tsc --noEmit`
Expected: PASS；tsc 绿

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/ai/dto/scoring-standard-generate.dto.ts apps/api/src/ai/ai.controller.ts apps/api/src/ai/ai.service.ts apps/api/src/ai/ai.scoring-standard-generate.spec.ts
git commit -m "feat(ai): 评分标准结构化生成端点（快照形状+三闸校验+重试修正）——一体化 spec Task 3"
```

---

### Task 4: 后端导出读权威 + 快照渲染

**Files:**
- Modify: `apps/api/src/tender-write/tender-write.dto.ts`（`ExportTenderWriteDto`）
- Modify: `apps/api/src/tender-write/tender-write.service.ts`（导出闸 ~行 196-219 + 新增两个方法）
- Modify: `apps/api/src/tender-write/tender-write.template.ts`（评分行提取点 ~行 597-599、1036-1041、1207-1210、1504-1508 换统一提取函数）
- Test: `apps/api/src/tender-write/tender-write-scoring-export.spec.ts`（新建）

**Interfaces:**
- Consumes: Task 1 shared 函数（`draftScoringToSnapshot`/`scoringSnapshotToDocxRows`/`scoringScoredTotal`/`validateScoringSnapshot`/`hasMeaningfulScoringSnapshot`）。
- Produces: 导出 DTO 可带 `pmiProjectId?: string; round?: number`；导出评分表行 = PMI 权威 BidScoreItem（可解析时）> answers.scoringItems（v2 直用/旧形状迁移）；导出闸按快照三闸校验。前端 Task 10 依赖。

- [ ] **Step 1: 写失败测试 `apps/api/src/tender-write/tender-write-scoring-export.spec.ts`**

先看 `tender-write.service.ts` 头部确认 `TenderWriteService` 构造为 `(aiService, ocrService, prisma)` 三参。

```ts
import { BadRequestException } from '@nestjs/common';
import { TenderWriteService } from './tender-write.service';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** 导出评分链（2026-12-01 一体化 spec Task 4）：PMI 权威优先、草稿迁移兜底、三闸导出闸。 */
describe('TenderWriteService 评分导出链', () => {
  const build = (prisma: Record<string, any>) =>
    new TenderWriteService({} as any, {} as any, prisma as any);

  const snapshot: ScoringStandardSnapshot = {
    items: [
      { category: 'QUALIFICATION', name: '资格审查', maxScore: 0, points: [] },
      { category: 'TECHNICAL', name: '技术方案', maxScore: 60, scoringCriteria: '完全响应满分', points: [{ name: '施工组织', fullScore: 40 }, { name: '参数响应', fullScore: 20 }] },
      { category: 'PRICE', name: '价格部分', maxScore: 40, scoringCriteria: '价格分=（评审基准价/评审报价）×40', points: [{ name: '价格分', fullScore: 40 }] },
    ],
  };

  it('resolveDraftScoringSnapshot：v2 直用、旧形状迁移、畸形拒识', () => {
    const svc = build({});
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: snapshot.items })).toEqual(snapshot);
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: [{ factor: '价格部分', score: '40', criteria: '公式', note: '/' }] })?.items[0].name).toBe('价格部分');
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: '垃圾' })).toBeNull();
    expect(svc.resolveDraftScoringSnapshot({})).toBeNull();
  });

  it('tryLoadScoringSnapshotFromPmi：BP 存在 → BidScoreItem 归一快照', async () => {
    const prisma = {
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp1' }) },
      bidScoreItem: {
        findMany: jest.fn().mockResolvedValue([
          { category: 'TECHNICAL', name: '技术方案', maxScore: '60', scoringCriteria: '细则', evidenceHint: null,
            points: [{ name: '施工组织', fullScore: '40', evidenceHint: '要点', objective: true, seq: 0 }] },
        ]),
      },
    };
    const svc = build(prisma);
    const snap = await svc.tryLoadScoringSnapshotFromPmi('pmi-1', 2);
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith({ where: { projectManagementItemId: 'pmi-1', round: 2 }, select: { id: true } });
    expect(snap?.items[0].maxScore).toBe(60);
    expect(snap?.items[0].points[0].fullScore).toBe(40);
  });

  it('BP 不存在 → null（不凭空建 BP）', async () => {
    const prisma = { bidProject: { findFirst: jest.fn().mockResolvedValue(null) } };
    const svc = build(prisma);
    expect(await svc.tryLoadScoringSnapshotFromPmi('pmi-x', 1)).toBeNull();
  });

  it('assertExportScoringReady：完整标准放行；未填/不完整分别报错', () => {
    const svc = build({});
    expect(() => svc.assertExportScoringReady(snapshot)).not.toThrow();
    expect(() => svc.assertExportScoringReady(null)).toThrow(BadRequestException);
    const incomplete: ScoringStandardSnapshot = { items: [{ category: 'TECHNICAL', name: '技术', maxScore: 100, points: [] }] };
    expect(() => svc.assertExportScoringReady(incomplete)).toThrow(/未设置得分点/);
  });

  it('scoringSnapshotToDocxRows：类目前缀/通过制/得分点圈号拼接/说明列', async () => {
    const { scoringSnapshotToDocxRows } = await import('@water-erp/shared');
    const rows = scoringSnapshotToDocxRows(snapshot);
    expect(rows[0].score).toBe('通过制');
    expect(rows[1].factor).toBe('技术评审·技术方案');
    expect(rows[1].score).toBe('60');
    expect(rows[1].criteria).toContain('完全响应满分');
    expect(rows[1].criteria).toContain('①施工组织（满分40）');
    expect(rows[1].criteria).toContain('②参数响应（满分20）');
    expect(rows[2].criteria).toContain('价格分=（评审基准价/评审报价）×40');
    expect(rows[0].note).toBe('/');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- tender-write-scoring-export`
Expected: FAIL

- [ ] **Step 3: 服务接线**

`tender-write.dto.ts` `ExportTenderWriteDto` 的 `format?` 字段后追加：

```ts
  /** 评分标准权威源（2026-12-01 一体化）：PMI 项目 id——弹窗导出携带；服务端按
   *  (projectManagementItemId, round) 只查不建地解析 BP（幽灵 BP 防呆）读 BidScoreItem
   *  渲染评分表；解析不到回退 answers.scoringItems 草稿快照。 */
  @IsString()
  @IsOptional()
  pmiProjectId?: string;

  @IsNumber()
  @Min(1)
  @IsOptional()
  round?: number;
```

`tender-write.service.ts`：

① import 追加：

```ts
import {
  draftScoringToSnapshot,
  hasMeaningfulScoringSnapshot,
  validateScoringSnapshot,
  type ScoringStandardSnapshot,
} from '@water-erp/shared';
```

② 类内新增三方法：

```ts
  /** 草稿评分快照解析：v2 直用 / 旧四列懒迁移 / 畸形拒识 */
  resolveDraftScoringSnapshot(answers: Record<string, unknown>): ScoringStandardSnapshot | null {
    return draftScoringToSnapshot((answers as { scoringItems?: unknown }).scoringItems);
  }

  /** PMI 权威评分快照：按 (projectManagementItemId, round) 只查不建解析 BP（幽灵 BP 防呆），
   *  读 BidScoreItem+Points 归一快照；无 BP/无评分项返回 null（回退草稿）。 */
  async tryLoadScoringSnapshotFromPmi(pmiProjectId: string, round: number): Promise<ScoringStandardSnapshot | null> {
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: pmiProjectId, round },
      select: { id: true },
    });
    if (!bp) return null;
    const items = await this.prisma.bidScoreItem.findMany({
      where: { projectId: bp.id },
      orderBy: { createdAt: 'asc' },
      include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
    });
    if (!items.length) return null;
    return {
      items: items.map((it) => ({
        category: it.category,
        name: it.name,
        maxScore: Number(it.maxScore),
        scoringCriteria: it.scoringCriteria ?? undefined,
        evidenceHint: it.evidenceHint ?? undefined,
        points: (it.points ?? []).map((p) => ({
          name: p.name,
          fullScore: Number(p.fullScore),
          evidenceHint: p.evidenceHint ?? undefined,
          objective: p.objective,
        })),
      })),
    };
  }

  /** 导出闸（四评分必填类型）：快照口径——未填/不完整均拦，报文取首条校验问题。 */
  assertExportScoringReady(snapshot: ScoringStandardSnapshot | null): void {
    if (!snapshot || !hasMeaningfulScoringSnapshot(snapshot)) {
      throw new BadRequestException({
        error: '综合评分法评审标准未填写：请在「评标（审）程序和评定成交的标准」章节填写评分标准后再导出',
        code: 'SCORING_NOT_FILLED',
      });
    }
    const verdict = validateScoringSnapshot(snapshot);
    if (!verdict.ok) {
      throw new BadRequestException({
        error: `评分标准不完整，暂不能导出：${verdict.problems[0].message}`,
        code: 'SCORING_NOT_FILLED',
      });
    }
  }
```

③ `exportDocument` 改造（原行 ~196-219 的旧闸整块替换）——放在 `evaluationMethod` 归一（行 ~223）**之前**：

```ts
    // 评分标准一体化（2026-12-01）：PMI 权威优先——弹窗导出携带 pmiProjectId 时解析 BP
    // 读 BidScoreItem 覆写 answers.scoringItems（后续模板提取同源）；解析不到回退草稿。
    const pmiRound = dto.round ?? 1;
    if (dto.pmiProjectId) {
      const authoritative = await this.tryLoadScoringSnapshotFromPmi(dto.pmiProjectId, pmiRound);
      if (authoritative) {
        (dto.answers as Record<string, unknown>).scoringItems = authoritative.items;
      }
    }
    if (
      dto.documentType === 'INQUIRY_PURCHASE' ||
      dto.documentType === 'INVITED_BIDDING' ||
      dto.documentType === 'PUBLIC_BIDDING' ||
      dto.documentType === 'COMPETITIVE_NEGOTIATION'
    ) {
      this.assertExportScoringReady(this.resolveDraftScoringSnapshot(dto.answers as Record<string, unknown>));
    }
```

（`ScoringStandardSnapshot` 类型 import 自 `@water-erp/shared`。）

- [ ] **Step 4: 模板提取点换统一函数**

`tender-write.template.ts` 顶部 import 追加：

```ts
import { draftScoringToSnapshot, scoringSnapshotToDocxRows } from '@water-erp/shared';
```

四处「从 answers.scoringItems 拍扁旧四列」的提取点（搜索 `scoringItems as Array<Record<string, unknown>>` 与 `(answers.scoringItems ?? [])` 定位，行号约 597-599、1036-1041、1207-1209、1504-1508）——每处把「取数组→map 出 {factor,score,criteria,note}」的整段替换为：

```ts
const scoringRows = scoringSnapshotToDocxRows(
  draftScoringToSnapshot((answers as Record<string, unknown>).scoringItems),
);
```

（`draftScoringToSnapshot` 一并 import；原变量名 `negScoringRows`/`internalScoringRows` 等保持原赋值目标名，下游注入调用不动。旧 map 逻辑删除——含空行跳过/畸形防御，均已被 coerce/migrate 覆盖。）

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm --filter api test -- tender-write-scoring-export && pnpm --filter api exec tsc --noEmit`
Expected: PASS；tsc 绿

- [ ] **Step 6: 回归相关闸测试**

Run: `pnpm --filter api test -- score-standard && pnpm --filter api test -- tender-write`
Expected: 存量 spec 全绿（若 e2e 断言旧导出闸文案，按新文案同步断言——错误码 `SCORING_NOT_FILLED` 未变）

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/tender-write/tender-write.dto.ts apps/api/src/tender-write/tender-write.service.ts apps/api/src/tender-write/tender-write.template.ts apps/api/src/tender-write/tender-write-scoring-export.spec.ts
git commit -m "feat(tender-write): 导出读评分权威+快照渲染+三闸导出闸——一体化 spec Task 4"
```

---

### Task 5: web API 客户端 + 快照桥接层

**Files:**
- Modify: `apps/web/src/lib/api/bid.ts`（`createScoreItem`/`updateScoreItem` 参数，行 ~149-162）
- Create: `apps/web/src/lib/api/scoring-standard.ts`
- Create: `apps/web/src/lib/tender-write/scoring-snapshot.ts`
- Modify: `apps/web/src/lib/api/tender-write.ts`（`exportTenderDocument` payload，行 ~25-32）

**Interfaces:**
- Consumes: Task 1/2/3 后端契约；web `api` 客户端（`apps/web/src/lib/api.ts` 导出的 `api.get/post/patch`）。
- Produces:
  - `generateScoringStandard(payload): Promise<ScoringStandardSnapshot>`
  - `snapshotToViewItems(snapshot): BidScoreItem[]`（合成 id `local-item-<n>`，points `local-p-<m>`）
  - `viewItemsToSnapshot(items): ScoringStandardSnapshot`
  - `ensureScoringSnapshotV2(value: unknown): { snapshot: ScoringStandardSnapshot | null; migrated: boolean }`
  - `exportTenderDocument` payload 增 `pmiProjectId?: string; round?: number`
- 供 Task 6/7/8/9/10 消费。

- [ ] **Step 1: bid.ts 评分项参数扩展**

`createScoreItem` data 类型改为：

```ts
  data: {
    category: ScoreCategory;
    name: string;
    maxScore: number;
    scoringCriteria?: string;
    evidenceHint?: string;
  },
```

`updateScoreItem` data 类型追加 `scoringCriteria?: string; evidenceHint?: string;`。

- [ ] **Step 2: 新建 `apps/web/src/lib/api/scoring-standard.ts`**

```ts
import { api } from '../api';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** AI 结构化生成综合评分法评审标准（2026-12-01 一体化 spec Task 3 前端封装）。
 *  失败由调用方 userFacingMessage 出中文说明（400 SCORING_AI_INVALID 文案来自后端）。 */
export function generateScoringStandard(payload: {
  documentType: string;
  projectName?: string;
  procurementMethod?: string;
  procurementDemand?: string;
}) {
  return api.post<ScoringStandardSnapshot>('/ai/scoring-standard-generate', payload);
}
```

- [ ] **Step 3: 新建 `apps/web/src/lib/tender-write/scoring-snapshot.ts`**

```ts
import { draftScoringToSnapshot, isLegacyScoringItems, type ScoringStandardSnapshot } from '@water-erp/shared';
import type { BidScoreItem, BidScorePoint } from '@/lib/api/bid';

/** v2 快照 ↔ 视图行（BidScoreItem 形状）双向桥（一体化 spec §4：视图统一说 BidScoreItem 方言，
 *  local 模式由本文件适配）。合成 id 仅存在于 local 会话内，不落库。
 *  草稿归一复用 shared 的 draftScoringToSnapshot（旧四列迁移/畸形拒识与服务端导出同源）。 */

export function snapshotToViewItems(snapshot: ScoringStandardSnapshot | null | undefined): BidScoreItem[] {
  if (!snapshot?.items?.length) return [];
  return snapshot.items.map((it, i) => ({
    id: `local-item-${i}`,
    projectId: 'local',
    category: it.category,
    name: it.name,
    maxScore: String(it.maxScore),
    scoringCriteria: it.scoringCriteria ?? null,
    evidenceHint: it.evidenceHint ?? null,
    criteriaSource: null,
    points: (it.points ?? []).map((p, j) => ({
      id: `local-p-${i}-${j}`,
      scoreItemId: `local-item-${i}`,
      name: p.name,
      fullScore: String(p.fullScore),
      seq: j,
      evidenceHint: p.evidenceHint ?? null,
      objective: p.objective !== false,
      createdAt: '',
    })) satisfies BidScorePoint[],
    createdAt: '',
  }));
}

export function viewItemsToSnapshot(items: BidScoreItem[]): ScoringStandardSnapshot {
  return {
    items: items.map((it) => ({
      category: it.category,
      name: it.name,
      maxScore: Number(it.maxScore) || 0,
      scoringCriteria: it.scoringCriteria?.trim() || undefined,
      evidenceHint: it.evidenceHint?.trim() || undefined,
      points: (it.points ?? []).map((p) => ({
        name: p.name,
        fullScore: Number(p.fullScore) || 0,
        evidenceHint: p.evidenceHint?.trim() || undefined,
        objective: p.objective !== false,
      })),
    })),
  };
}

/** 草稿懒迁移入口（一体化 spec §3.2）：旧四列自动转 v2；v2 直用；畸形拒识。
 *  migrated 标记供调用方决定是否立即回写（读时迁移、写时落定为 v2）。 */
export function ensureScoringSnapshotV2(value: unknown): {
  snapshot: ScoringStandardSnapshot | null;
  migrated: boolean;
} {
  return { snapshot: draftScoringToSnapshot(value), migrated: isLegacyScoringItems(value) };
}
```

- [ ] **Step 4: exportTenderDocument payload 扩展**

`tender-write.ts` payload 类型追加两行（放在 `format?` 前）：

```ts
  /** 评分标准权威源（2026-12-01 一体化）：弹窗导出携带 PMI 项目 id+轮次，服务端读
   *  BidScoreItem 渲染评分表；全局台不携带走草稿快照。 */
  pmiProjectId?: string;
  round?: number;
```

- [ ] **Step 5: 验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web exec eslint src/lib/api/scoring-standard.ts src/lib/tender-write/scoring-snapshot.ts src/lib/api/bid.ts src/lib/api/tender-write.ts`
Expected: 0 error（存量 warning 基线不变）

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/lib/api/bid.ts apps/web/src/lib/api/scoring-standard.ts apps/web/src/lib/tender-write/scoring-snapshot.ts apps/web/src/lib/api/tender-write.ts
git commit -m "feat(web): 评分快照桥接层+AI 生成客户端+导出权威源参数——一体化 spec Task 5"
```

---

### Task 6: live hook 抽取 + 视图改造（行为不变重构）

**Files:**
- Create: `apps/web/src/components/projects/score-standard/use-score-standard.ts`
- Modify: `apps/web/src/components/projects/score-standard/score-standard-editor.tsx`（数据层外移，UI 原样保留）

**Interfaces:**
- Consumes: Task 2 的 criteria 参数；现有 bid API（`listScoreItems`/`createScoreItem`/`updateScoreItem`/`deleteScoreItem`/`publishScoreStandard`/`extractAllScorePoints`/`batchCreateScorePoints`/`getBidProjectDetail`/`ensureBidProject`）。
- Produces: `ScoreStandardController` 接口 + `useLiveScoreStandard(opts)`（下述签名）。Task 7 的 `useLocalScoreStandard` 实现同接口；Task 8/9 挂载点间接消费。

```ts
// use-score-standard.ts 导出（Task 7 共用）
export interface ScoreItemInput {
  category: ScoreCategory;
  name: string;
  maxScore: number;
  scoringCriteria?: string;
  evidenceHint?: string;
}
export interface ScoreStandardController {
  bpId: string | null;
  stage: string;
  validatedAt: string | null;
  loading: boolean;
  items: BidScoreItem[];
  locked: boolean;
  scoredTotal: number;
  passFailCount: number;
  sumOk: boolean;
  sumDiff: number;
  pointsIncomplete: BidScoreItem[];
  pointsIncompleteCount: number;
  pointsTotal: number;
  gateWarnText: string | null;
  tplDims: { procurementMethod: string; projectCategory: string };
  extractCapability: boolean;
  extractingAll: boolean;
  bulkGroups: EditableGroup[] | null;
  sourceLabel: string | null;
  showSourcePicker: boolean;
  reloadItems(): Promise<void>;
  handleValidate(): Promise<void>;
  createItem(input: ScoreItemInput): Promise<boolean>;
  saveItemEdit(id: string, input: ScoreItemInput): Promise<boolean>;
  deleteItem(id: string): Promise<boolean>;
  handleBulkExtract(): Promise<void>;
  handleBulkImport(groups: EditableGroup[]): Promise<void>;
  closeSourcePicker(): void;
  pickSource(source: { attachmentId: string; fileName: string }): void;
  resolveSourceForItem(): Promise<{ attachmentId: string; fileName: string } | null>;
}
export function useLiveScoreStandard(opts: {
  project: ProjectManagementItem;
  round?: number;
  bidProject?: BidProjectRef | null;
  viewOnly?: boolean;
  onChanged?: () => void;
  extractSource?: { attachmentId: string; fileName: string; isOfficial?: boolean } | null;
  tenderCandidates?: ProjectManagementAttachment[];
}): ScoreStandardController
```

- [ ] **Step 1: 新建 `use-score-standard.ts`（live 实现）**

把 `score-standard-editor.tsx` 中下列代码块**原样搬入**（不改逻辑，只改归属）：

- 状态：`bpId/stage/validatedAt/items/loading/tplDims`（useEffect 载入块，行 ~101-129，原样含 cancelled/cleanup）
- 派生：`locked/scoredTotal/passFailCount/sumOk/sumDiff/pointsIncomplete/pointsIncompleteCount/pointsTotal/gateWarnText`（行 ~133-165）
- 动作：`reloadItems`（168-179）、`handleValidate`（183-209）、`resolveSourceCore`（213-223）、`resolveExtractSource`（226-235）、`resolveSourceForItem`（239-249）、`runBulkExtract`（251-284）、`handleBulkExtract`（286-299）、`handleBulkImport`（301-334）
- CRUD 改参数化：`handleCreate`（336-362）→ `createItem(input)`（原 `draft` 读取改入参；成功仍 `setItems(prev=>[...prev, created])`、`setValidatedAt(null)`、`onChanged?.()`，**不再** setDraft/setShowAdd——表单归视图）；`handleSaveEdit`（369-394）→ `saveItemEdit(id, input)`（成功仍以响应替换 items）；`confirmDelete`（396-409）→ `deleteItem(id)`（成功 filter items；**不再** setDeleteConfirm(null)——归视图调用方）
- 提取源 UI 状态：`pickedSource/showSourcePicker/pickerForRef/pendingItemSourceRef/bulkGroups/extractingAll/sourceLabel` + `closeSourcePicker()`/`pickSource(source)`（pickSource 即原 onPick 分支：设 pickedSource、按 pickerForRef 分流 item/bulk）
- 返回对象字面量按上表接口逐字段返回；`extractCapability = !!(extractSource || (tenderCandidates?.length ?? 0) > 0)`。

头部 import 对齐原组件（toast/userFacingMessage/NeuSelect 不入 hook；`Modal` 不入 hook）。

- [ ] **Step 2: 改造 `score-standard-editor.tsx` 为视图**

- Props 保持不变（`project/round/bidProject/onChanged/variant/extractSource/tenderCandidates/viewOnly`）——03 面板调用方零改动。
- 组件体开头：

```tsx
  const c = useLiveScoreStandard({ project, round, bidProject, viewOnly, onChanged, extractSource, tenderCandidates });
  const { items, bpId, stage, validatedAt, loading, locked, tplDims, showSourcePicker, bulkGroups, sourceLabel, extractingAll } = c;
```

- 删除已搬入 hook 的状态/派生/动作定义块；保留视图态：`showAdd/draft/editingId/editDraft/deleteConfirm/expanded/showSaveTpl/showLib` 及其 setter。
- 表单处理器改为薄封装（其余逻辑在 hook）：

```tsx
  const handleCreate = async () => {
    if (!draft.name.trim()) { toast.error('请填写评分项名称'); return; }
    if (!isPassFailCategory(draft.category) && Number(draft.maxScore) <= 0) {
      toast.error(ZERO_MAX_SCORE_MSG(draft.name.trim())); return;
    }
    if (await c.createItem({ category: draft.category, name: draft.name.trim(), maxScore: isPassFailCategory(draft.category) ? 0 : Number(draft.maxScore) })) {
      setDraft({ category: 'TECHNICAL', name: '', maxScore: 0 });
      setShowAdd(false);
    }
  };
  const handleSaveEdit = async (id: string) => {
    if (!editDraft.name.trim()) { toast.error('请填写评分项名称'); return; }
    if (!isPassFailCategory(editDraft.category) && Number(editDraft.maxScore) <= 0) {
      toast.error(ZERO_MAX_SCORE_MSG(editDraft.name.trim())); return;
    }
    if (await c.saveItemEdit(id, { category: editDraft.category, name: editDraft.name.trim(), maxScore: isPassFailCategory(editDraft.category) ? 0 : Number(editDraft.maxScore) })) {
      setEditingId(null);
    }
  };
  const confirmDelete = async () => {
    if (!deleteConfirm) return;
    if (await c.deleteItem(deleteConfirm.id)) setDeleteConfirm(null);
    else setDeleteConfirm(null);
  };
```

- JSX 引用名与 hook 返回名一致（items/bpId/stage/validatedAt/locked/scoredTotal/sumOk/pointsIncompleteCount/pointsTotal/gateWarnText/reloadItems/extractingAll/bulkGroups/sourceLabel/tplDims），`toolbar`/`tableBlock`/弹窗区**无需改动**；仅两处小改：
  - 「AI 全部提取」按钮与其时长文案的渲染条件由 `!locked` 改为 `!locked && c.extractCapability`（全局台等无源场景按钮消失）；
  - 提取源选择弹窗 `onPick={(attachmentId, fileName) => c.pickSource({ attachmentId, fileName })}`、`onClose={() => c.closeSourcePicker()}`（原内联闭包搬入 hook 分支）。
- `handleBulkExtract`/`handleBulkImport`/`resolveSourceForItem` 引用改 `c.` 前缀（`ScorePointsEditor` 的 `resolveSource={c.resolveSourceForItem}` 由 hook 返回——若接口表未列则在 `ScoreStandardController` 补 `resolveSourceForItem(): Promise<{attachmentId: string; fileName: string} | null>`）。

- [ ] **Step 3: 验证（行为不变）**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web exec eslint src/components/projects/score-standard/`
Expected: 0 error；存量 warning 基线不变

手动核对清单（tsc 外的逻辑等价性自查，逐条过）：
- 03 面板打开 → 载入/锁定态/校验/新增/编辑/删除/提取/模板七条链路与改造前一致；
- `locked` 语义未漂移（viewOnly || OPENING/EVALUATING/ARCHIVED）；
- `onChanged` 触发点未增减。

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/components/projects/score-standard/use-score-standard.ts apps/web/src/components/projects/score-standard/score-standard-editor.tsx
git commit -m "refactor(web): 评分标准编辑器抽 live hook+视图（行为不变）——一体化 spec Task 6"
```

---

### Task 7: local hook + 得分点本地操作 + AI 生成入口

**Files:**
- Modify: `apps/web/src/components/projects/score-standard/use-score-standard.ts`（追加 `useLocalScoreStandard` + `applyAiSnapshot` 两 hook 公共能力）
- Modify: `apps/web/src/components/projects/score-standard/score-standard-editor.tsx`（AI 生成按钮 + 预览弹窗挂载 + local 控制器透传）
- Create: `apps/web/src/components/projects/score-standard/scoring-ai-preview-dialog.tsx`
- Modify: `apps/web/src/components/projects/score-standard/score-points-editor.tsx`（`pointOps` 本地操作面）

**Interfaces:**
- Consumes: Task 5 `generateScoringStandard`/`snapshotToViewItems`/`viewItemsToSnapshot`；Task 6 `ScoreStandardController`。
- Produces:
  - `ScoreStandardController` 接口本任务扩展两字段：`applyAiSnapshot(snapshot: ScoringStandardSnapshot): Promise<{ created: number; skipped: string[] }>`（live/local 均实现）与 `localPointOps?: { create(itemId, data): Promise<BidScorePoint>; update(itemId, pointId, data): Promise<BidScorePoint>; remove(itemId, pointId): Promise<void> }`（仅 local 实现，签名对齐 bid API 去掉 bpId 前参）
  - `useLocalScoreStandard(opts: { value: ScoringStandardSnapshot | null | undefined; onChange: (next: ScoringStandardSnapshot | undefined) => void; viewOnly?: boolean; onChanged?: () => void }): ScoreStandardController`（同接口，`bpId=null`/`stage=''`/`validatedAt=null`/`extractCapability=false`）
  - `ScorePointsEditor` 新可选 prop `pointOps?: LocalPointOps`（同 localPointOps 形状）——提供时全部写操作走它、AI 补充建议/关联条款按钮隐藏
  - 视图组件新可选 props：`controller?: ScoreStandardController`（外部注入 local 控制器）、`aiContext?: { documentType: string; projectName?: string; procurementMethod?: string; procurementDemand?: string }`（AI 生成上下文；无则 AI 按钮隐藏）
  - `ScoreStandardLocalEditor`（同文件导出）：`{ value, onChange, viewOnly?, variant?, aiContext? }` → 内部 local hook + 同一视图

- [ ] **Step 1: `use-score-standard.ts` 追加 local 实现**

文件顶部 import 追加：`snapshotToViewItems`/`viewItemsToSnapshot`（`@/lib/tender-write/scoring-snapshot`）、`validateScoringSnapshot`（`@water-erp/shared`）、`ScoringSnapshotItem` 类型（`@water-erp/shared`）。

```ts
/** local 模式（全局台，一体化 spec §3.3）：同接口纯前端态。视图行用合成 id 方言
 *  （snapshotToViewItems），任何变更经 viewItemsToSnapshot 回写草稿。 */
export function useLocalScoreStandard(opts: {
  value: ScoringStandardSnapshot | null | undefined;
  onChange: (next: ScoringStandardSnapshot | undefined) => void;
  viewOnly?: boolean;
  onChanged?: () => void;
}): ScoreStandardController {
  const { value, onChange, viewOnly, onChanged } = opts;
  const items = useMemo(() => snapshotToViewItems(value), [value]);
  const locked = !!viewOnly;
  const commit = useCallback(
    (nextItems: BidScoreItem[]) => {
      onChange(viewItemsToSnapshot(nextItems));
      onChanged?.();
    },
    [onChange, onChanged],
  );
  // 派生指标复用 live 同款 useMemo 表达式（抽到模块级纯函数 computeDerived(items) 共用）
  const derived = useMemo(() => computeDerived(items), [items]);

  const localIdRef = useRef(0);
  const nextLocalId = (prefix: string) => `${prefix}-${++localIdRef.current}`;

  return {
    bpId: null,
    stage: '',
    validatedAt: null,
    loading: false,
    items,
    locked,
    ...derived,
    tplDims: { procurementMethod: '', projectCategory: '' },
    extractCapability: false,
    extractingAll: false,
    bulkGroups: null,
    sourceLabel: null,
    showSourcePicker: false,
    reloadItems: async () => {},
    handleValidate: async () => {
      const verdict = validateScoringSnapshot(value);
      if (verdict.ok) toast.success('评分标准校验通过');
      else toast.error(verdict.problems[0].message);
    },
    createItem: async (input) => {
      const created: BidScoreItem = {
        id: nextLocalId('local-item'),
        projectId: 'local',
        category: input.category,
        name: input.name,
        maxScore: String(input.maxScore),
        scoringCriteria: input.scoringCriteria ?? null,
        evidenceHint: input.evidenceHint ?? null,
        criteriaSource: 'manual',
        points: [],
        createdAt: '',
      };
      commit([...items, created]);
      toast.success('评分项已新增');
      return true;
    },
    saveItemEdit: async (id, input) => {
      commit(items.map((it) => (it.id === id ? { ...it, ...input, maxScore: String(input.maxScore) } : it)));
      toast.success('已保存');
      return true;
    },
    deleteItem: async (id) => {
      commit(items.filter((it) => it.id !== id));
      toast.success('已删除');
      return true;
    },
    handleBulkExtract: async () => {},
    handleBulkImport: async () => {},
    closeSourcePicker: () => {},
    pickSource: () => {},
    resolveSourceForItem: async () => null,
    applyAiSnapshot: async (snapshot) => {
      const existing = new Set(items.map((it) => it.name.trim()));
      const accepted: ScoringSnapshotItem[] = [];
      const skipped: string[] = [];
      for (const it of snapshot.items) {
        if (existing.has(it.name.trim())) { skipped.push(it.name); continue; }
        existing.add(it.name.trim());
        accepted.push(it);
      }
      if (accepted.length) commit([...items, ...snapshotToViewItems({ items: accepted })]);
      return { created: accepted.length, skipped };
    },
    localPointOps: {
      // 签名对齐 bid API（去掉 bpId 前参）：按 itemId 在 items 树上定位后 commit
      create: async (itemId, data) => {
        const next = items.map((it) => (it.id === itemId ? {
          ...it,
          points: [...(it.points ?? []), {
            id: nextLocalId('local-p'),
            scoreItemId: itemId,
            name: data.name,
            fullScore: String(data.fullScore ?? 0),
            seq: (it.points ?? []).length,
            evidenceHint: data.evidenceHint ?? null,
            objective: data.objective !== false,
            createdAt: '',
          } satisfies BidScorePoint],
        } : it));
        commit(next);
        const created = next.find((it) => it.id === itemId)!.points!.slice(-1)[0];
        return created;
      },
      update: async (itemId, pointId, data) => {
        commit(items.map((it) => (it.id === itemId ? {
          ...it,
          points: (it.points ?? []).map((p) => (p.id === pointId ? { ...p, ...data, fullScore: data.fullScore !== undefined ? String(data.fullScore) : p.fullScore } : p)),
        } : it)));
        return items.find((it) => it.id === itemId)!.points!.find((p) => p.id === pointId)!;
      },
      remove: async (itemId, pointId) => {
        commit(items.map((it) => (it.id === itemId ? { ...it, points: (it.points ?? []).filter((p) => p.id !== pointId) } : it)));
      },
    },
  };
}
```

（live hook 的派生块同步抽为模块级 `computeDerived(items: BidScoreItem[])` 供两 hook 共用；`handleValidate` 的 live 版本前置预检也换用共享校验器文案——`toast.error(verdict.problems[0].message)` 与后端文案逐字一致，替代原手拼字符串。）

live hook 追加 `applyAiSnapshot`（接口同步加一字段）：

```ts
  /** AI 生成结果采纳（预览确认后调用，一体化 spec §5）：同名项跳过（@@unique 兜底），
   *  其余逐项 createScoreItem（带细则）+ batchCreateScorePoints，完成后整表刷新。 */
  applyAiSnapshot: async (snapshot: ScoringStandardSnapshot) => {
    if (!bpId) return { created: 0, skipped: [] };
    const existing = new Set(items.map((it) => it.name.trim()));
    const skipped: string[] = [];
    let created = 0;
    for (const it of snapshot.items) {
      if (existing.has(it.name.trim())) { skipped.push(it.name); continue; }
      const item = await createScoreItem(bpId, {
        category: it.category, name: it.name.trim(), maxScore: it.maxScore,
        scoringCriteria: it.scoringCriteria, evidenceHint: it.evidenceHint,
      });
      if (it.points?.length) {
        await batchCreateScorePoints(bpId, item.id, it.points.map((p) => ({
          name: p.name, fullScore: p.fullScore, evidenceHint: p.evidenceHint, objective: p.objective !== false,
        })));
      }
      created++;
    }
    await reloadItems();
    onChanged?.();
    return { created, skipped };
  },
```

local hook 的 `applyAiSnapshot`：同名跳过后 `commit([...items, ...snapshotToViewItems({ items: accepted })])`。

- [ ] **Step 2: AI 预览弹窗 `scoring-ai-preview-dialog.tsx`**

```tsx
'use client';

import { Check, Sparkles, X } from 'lucide-react';
import { CATEGORY_LABEL, isPassFailCategory, type ScoringStandardSnapshot } from '@water-erp/shared';
import { Modal } from '@/components/workbench';

/** AI 生成结果预览确认（一体化 spec §5「预览确认后写入」）：静态只读表，
 *  确认后由调用方采纳；弹窗内不做编辑——细节调整回编辑器改。 */
export function ScoringAiPreviewDialog({
  snapshot, applying, onConfirm, onClose,
}: {
  snapshot: ScoringStandardSnapshot;
  applying: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-1.5">
          <Sparkles size={14} /> AI 生成的评审标准预览 · <span className="font-mono">{snapshot.items.length}</span> 项
        </span>
      }
      description="确认后写入当前评分标准；与现有评分项同名的项将跳过，其余照单新增。写入后可在此继续调整细节。"
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <button onClick={onClose} className="neu-btn-soft !text-xs">取消</button>
          <button onClick={onConfirm} disabled={applying} className="neu-btn-primary !h-[38px] !text-xs">
            {applying ? '写入中…' : '确认写入'}
          </button>
        </div>
      }
    >
      <div className="space-y-2">
        {snapshot.items.map((it, i) => (
          <div key={i} className="rounded-xl bg-[oklch(1_0_0_/_0.62)] px-3 py-2">
            <div className="flex items-center gap-2 text-sm">
              <span className="font-semibold text-[var(--foreground)]">{it.name}</span>
              <span className="rounded-full bg-[oklch(0.55_0.05_258_/_0.08)] px-2 py-0.5 text-[11px] text-[var(--muted-foreground)]">
                {CATEGORY_LABEL[it.category] ?? it.category}
              </span>
              <span className="ml-auto font-mono text-sm font-bold text-[var(--accent-strong)]">
                {isPassFailCategory(it.category) ? '通过性' : `${it.maxScore} 分`}
              </span>
            </div>
            {it.scoringCriteria && (
              <p className="mt-1 text-xs leading-relaxed text-[var(--muted-foreground)]">{it.scoringCriteria}</p>
            )}
            {it.points.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {it.points.map((p, j) => (
                  <span key={j} className="rounded-md bg-[oklch(0.55_0.05_258_/_0.06)] px-1.5 py-0.5 text-[11px] text-[var(--foreground)]">
                    <Check size={10} className="mr-0.5 inline" />{p.name}·{p.fullScore} 分
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
```

- [ ] **Step 3: 视图接 AI 生成入口**

`score-standard-editor.tsx`：

- Props 追加可选 `controller?: ScoreStandardController` 与 `aiContext?: {...}`；组件体开头：

```tsx
  const live = useLiveScoreStandard({ project, round, bidProject, viewOnly, onChanged, extractSource, tenderCandidates });
  const c = controller ?? live;
```

（`useLiveScoreStandard` 在传入 controller 时仍会执行——为避免 local 场景触发 `ensureBidProject`，改为：`const live = useLiveScoreStandard` 仅在 `!controller` 时调用。实现：把 hook 调用拆进内部小组件 `LiveEditorInner`（原 JSX 主体参数化接收 controller），外层 `ScoreStandardEditor` 按 props 分派——`project` 存在走 live、`controller` 存在走注入。具体形状：）

```tsx
export function ScoreStandardEditor(props: LiveEditorProps) {
  return <ScoreStandardEditorView {...props} />;
}
export function ScoreStandardLocalEditor(props: LocalEditorProps) {
  const c = useLocalScoreStandard({ value: props.value, onChange: props.onChange, viewOnly: props.viewOnly, onChanged: props.onChanged });
  return <ScoreStandardEditorView controller={c} variant={props.variant} viewOnly={props.viewOnly} aiContext={props.aiContext} />;
}
```

（`ScoreStandardEditorView` = 现 JSX 主体 + AI 工具条 + 预览弹窗，签名 `{ controller: ScoreStandardController; variant?; viewOnly?; extractSource?; tenderCandidates?; aiContext? }`。）

- 工具条左侧追加 AI 生成按钮（模板库旁，`!locked && aiContext` 时显示）：

```tsx
        {aiContext && !locked && (
          <button onClick={handleAiGenerate} disabled={aiGenerating} className="neu-btn-xs gap-1.5 is-info">
            <Sparkles size={13} />{aiGenerating ? '生成中…' : 'AI 生成标准'}
          </button>
        )}
```

- 视图态追加：

```tsx
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiSnapshot, setAiSnapshot] = useState<ScoringStandardSnapshot | null>(null);
  const handleAiGenerate = async () => {
    if (!aiContext) return;
    setAiGenerating(true);
    try {
      const snap = await generateScoringStandard(aiContext);
      setAiSnapshot(snap);
    } catch (e) {
      toast.error(userFacingMessage(e, 'AI 生成失败，请稍后重试'));
    } finally {
      setAiGenerating(false);
    }
  };
  const handleAiConfirm = async () => {
    if (!aiSnapshot) return;
    setAiGenerating(true);
    try {
      const { created, skipped } = await c.applyAiSnapshot(aiSnapshot);
      setAiSnapshot(null);
      toast.success(skipped.length ? `已写入 ${created} 项；同名跳过：${skipped.join('、')}` : `已写入 ${created} 项评分标准`);
    } catch (e) {
      toast.error(userFacingMessage(e, '写入失败，请重试'));
    } finally {
      setAiGenerating(false);
    }
  };
```

- 空表引导文案（行 ~534-537）补一句 AI 入口提示：「或点击上方「AI 生成标准」按项目信息自动产出。」

- [ ] **Step 4: `ScorePointsEditor` 本地操作面**

- Props：`projectId: string` → `projectId?: string`；追加 `pointOps?: { create(data: { name: string; fullScore: number; evidenceHint?: string; objective?: boolean }): Promise<BidScorePoint>; update(pointId: string, data: { name?: string; fullScore?: number; evidenceHint?: string; objective?: boolean }): Promise<BidScorePoint>; remove(pointId: string): Promise<void> }`。
- 五个写函数改分派：`const doUpdate = pointOps ? (pid: string, data: Parameters<LocalPointOps['update']>[2]) => pointOps.update(item.id, pid, data) : (pid: string, data: ...) => updateScorePoint(projectId!, item.id, pid, data)`（create/remove 同理带 `item.id` 前参）；`pointOps` 存在时：`savePointEdit`/`toggleObjective`/`editFullScore` 用 `doUpdate`、`add` 用 `pointOps.create(item.id, …)`、`remove` 用 `pointOps.remove(item.id, p.id)`，成功分支保留本地 `setLocalPoints` 更新、去掉 `onChanged()` 调用（local 无父刷新）。
- 渲染闸：`AI 补充建议` 按钮条件 `{!locked && projectId && (...)}`；`关联招标条款` 按钮条件 `{projectId && (...)}`（local 模式两按钮消失）。
- 调用方（score-standard-editor 视图展开行）：

```tsx
<ScorePointsEditor
  projectId={bpId ?? undefined}
  item={it}
  points={points}
  onChanged={c.reloadItems}
  locked={locked}
  pointOps={c.localPointOps}
  ...
/>
```

（`ScoreStandardController` 追加可选字段 `localPointOps?: {...同 pointOps 类型}`——live hook 恒 undefined，local hook 实现三操作走 commit。）

- [ ] **Step 5: 验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web exec eslint src/components/projects/score-standard/`
Expected: 0 error
手动核对：03 面板回归正常（AI 生成按钮此时不显示——03 面板调用未传 aiContext，行为不变）；`ScoreStandardLocalEditor` 暂无消费方（Task 9 接线）。

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/components/projects/score-standard/
git commit -m "feat(web): local 模式 hook+得分点本地操作+AI 结构化生成预览入口——一体化 spec Task 7"
```

---

### Task 8: 项目弹窗 evaluation 章节换装（live）

**Files:**
- Modify: `apps/web/src/components/tender-write/tender-write-workspace.tsx`（props 追加 `scoringMount`，行 ~234-245 透传）
- Modify: `apps/web/src/components/tender-write/tender-questionnaire.tsx`（props 追加 `scoringMount`，行 ~46 透传）
- Modify: `apps/web/src/components/tender-write/tender-section-editor.tsx`（props 追加 `scoringMount`；`field.scoring` 渲染分叉，行 ~1131-1160）
- Modify: `apps/web/src/components/projects/tender-write-modal.tsx`（Workspace 挂载传 `scoringMount`，行 ~1095-1110）

**Interfaces:**
- Consumes: Task 7 `ScoreStandardEditor`（live 形态）。
- Produces: `scoringMount?: { kind: 'live'; project: ProjectManagementItem; round: number } | { kind: 'local' }`——弹窗传 live；Task 9 全局台传 local。`scoringMount` 缺省时维持旧 `ScoringItemsEditor` 渲染（过渡期，Task 9 删）。

- [ ] **Step 1: 类型与透传**

`tender-section-editor.tsx` props 追加（`onScoringItemsChange` 声明处附近）：

```ts
  /** 评分标准一体化挂载形态（2026-12-01）：live=项目弹窗（权威 BidScoreItem 直连）；
   *  local=全局台草稿。缺省=旧四列编辑器（过渡期）。 */
  scoringMount?: { kind: 'live'; project: ProjectManagementItem; round: number } | { kind: 'local' };
```

（`ProjectManagementItem` 从 `@/lib/types/project-management` import。）

`tender-questionnaire.tsx` 与 `tender-write-workspace.tsx` 各自 props 加同名字段并在渲染下层时透传（workspace 行 ~241、questionnaire 行 ~46）。

- [ ] **Step 2: section editor 分叉**

`tender-section-editor.tsx` 行 ~1131-1160 的 `field.scoring` 块改为：

```tsx
            if (field.scoring) {
              const items = (draft as { scoringItems?: ScoringItem[] }).scoringItems ?? [];
              const scoringValid = scoringMount
                ? scoringMount.kind === 'local'
                  ? hasMeaningfulScoringSnapshot(ensureScoringSnapshotV2(items).snapshot)
                  : true // live 权威直连，无草稿形态可言（进度置已填，实际闸在编辑器内）
                : hasValidScoringRows(items);
              return (
                <div key={field.key} className={getFieldCardClassName(field.key, scoringValid)}>
                  {/* 头部标签区原样保留（field.label/scoringValid 徽标） */}
                  {scoringMount?.kind === 'live' ? (
                    <ScoreStandardEditor
                      variant="embedded"
                      project={scoringMount.project}
                      round={scoringMount.round}
                    />
                  ) : scoringMount?.kind === 'local' ? (
                    <LocalScoringSlot />
                  ) : (
                    <ScoringItemsEditor /* 原样保留（过渡期） */ ... />
                  )}
                </div>
              );
            }
```

（`LocalScoringSlot` 在 Task 9 实现后接入——本任务先留 `<ScoringItemsEditor>` 同款兜底占位，即 live 分支 + 兜底，local 分支暂走兜底。）

live 分支细节：`ScoreStandardEditor` 头部说明区在 embedded 变体不渲染大标题（现组件 standalone 才渲染 `neu-table-card` 头）——原字段的卡片头部（label/已填写徽标）保留在上层 div。

- [ ] **Step 3: 弹窗接线**

`tender-write-modal.tsx` Workspace 挂载（行 ~1104 `onScoringItemsChange` 旁）追加：

```tsx
              scoringMount={project ? { kind: 'live', project, round } : undefined}
```

（`round` 为弹窗现有 `const round = project?.currentRound ?? 1`；`project` 为 null 时 undefined 走兜底。）

- [ ] **Step 4: 验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web exec eslint src/components/tender-write/ src/components/projects/tender-write-modal.tsx`
Expected: 0 error

手动核对（起 dev 后走查）：
- 项目弹窗（任一评分必填类型）evaluation 章节 = 五类目评分标准编辑器（embedded 无大卡头），新增/编辑/得分点/AI 生成/模板库可用；
- 弹窗内编辑评分项后，03 阶段「评分标准」面板打开同源可见（同一 BidScoreItem）；
- 弹窗导出 docx 暂未带 pmiProjectId（Task 10 接线）——本任务导出仍走草稿，评分表按旧逻辑渲染，属预期；
- 全局台（未传 scoringMount）评分章节仍为旧编辑器，行为不变。

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/tender-write/tender-write-workspace.tsx apps/web/src/components/tender-write/tender-questionnaire.tsx apps/web/src/components/tender-write/tender-section-editor.tsx apps/web/src/components/projects/tender-write-modal.tsx
git commit -m "feat(web): 项目弹窗评分章节换装 live 编辑器（scoringMount 透传）——一体化 spec Task 8"
```

---

### Task 9: 全局台换装（local）+ 带入项目 + 旧编辑器退役

**Files:**
- Modify: `apps/web/src/app/(main)/tender-write/page.tsx`（currentDraft 懒迁移 ~行 276-315、Workspace 挂载传 `scoringMount={scoringRequired ? { kind: 'local' } : undefined}` ~行 665-676）
- Modify: `apps/web/src/components/tender-write/tender-section-editor.tsx`（local 分支接 `ScoreStandardLocalEditor`；删除旧 `ScoringItemsEditor` 渲染块与 `handleScoringAiGenerate`）
- Create: `apps/web/src/components/projects/score-standard/bring-to-project-dialog.tsx`
- Modify: `apps/web/src/components/projects/score-standard/score-standard-editor.tsx`（local 编辑器挂「未关联项目」徽标 + 带入按钮）

**Interfaces:**
- Consumes: Task 5 `ensureScoringSnapshotV2`/adapter、Task 7 `ScoreStandardLocalEditor`/local hook、Task 2 criteria 参数、`fetchProjectManagementList`（`@/lib/api/project-management`）、`ensureBidProject`/`createScoreItem`/`batchCreateScorePoints`/`deleteScoreItem`（`@/lib/api/bid`）。
- Produces: `BringToProjectDialog({ snapshot, onDone, onClose })`——PMI 选择→冲突三选→落库；`ScoreStandardLocalEditor` 可选 prop `aiContext` 由 section editor 从草稿组上下文传入。

- [ ] **Step 1: 全局台草稿懒迁移 + 草稿类型扩宽**

类型先行（`apps/web/src/lib/types/tender-write.ts`）：各草稿接口的 `scoringItems?: ScoringItem[]` 改为过渡期联合 `scoringItems?: ScoringStandardSnapshot | LegacyScoringItemRow[]`（读端均经 `ensureScoringSnapshotV2` 归一；`ScoringItem` interface 在 Task 10 无消费后删除）。同步改两处写入函数参数：

- `page.tsx` `updateDraftScoringItems(items: ScoringStandardSnapshot | LegacyScoringItemRow[] | undefined)`（形状参数直存草稿，写入闸仍按 `isScoringRequiredType` 放行）；
- `tender-write-modal.tsx` 同名回调同款改型（弹窗已 live，此函数实际不再被 local 调用，仅保类型一致）。

`page.tsx` `currentDraft` useMemo 的四个评分必填分支（INQUIRY_PURCHASE/COMPETITIVE_NEGOTIATION/INVITED_BIDDING/PUBLIC_BIDDING）在展开 `drafts[typeKey]` 后追加 scoring 归一——以 INQUIRY_PURCHASE 为例（其余同构）：

```ts
    if (selectedType === "INQUIRY_PURCHASE") {
      const base = {
        ...createEmptyInquiryPurchaseDraft(),
        ...migrateInquiryDraft((drafts.INQUIRY_PURCHASE ?? {}) as Record<string, unknown>),
      };
      const { snapshot, migrated } = ensureScoringSnapshotV2(base.scoringItems);
      return { ...base, ...(snapshot ? { scoringItems: snapshot.items } : {}), ...(migrated && snapshot ? {} : {}) } as InquiryPurchaseDraft;
    }
```

（实质规则：`ensureScoringSnapshotV2(旧值).snapshot` 存在即以其替换 `base.scoringItems`——旧形状内存即转 v2，下一次任何写回即持久化为 v2。四分支同构复制；`ensureScoringSnapshotV2` import 自 `@/lib/tender-write/scoring-snapshot`。）

- [ ] **Step 2: 带入项目弹窗 `bring-to-project-dialog.tsx`**

```tsx
'use client';

import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import { CATEGORY_LABEL, type ScoringStandardSnapshot } from '@water-erp/shared';
import {
  batchCreateScorePoints,
  createScoreItem,
  deleteScoreItem,
  ensureBidProject,
  listScoreItems,
} from '@/lib/api/bid';
import { fetchProjectManagementList } from '@/lib/api/project-management';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { Modal, NeuSelect } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';

type ConflictMode = 'overwrite' | 'merge' | 'skip';

/** 全局台「带入项目」（一体化 spec §3.3）：选 PMI → （已有标准时）覆盖/合并/跳过
 *  三选 → 按 (projectManagementItemId, round) 解析 BP 后落库（覆盖=先删后建；
 *  合并=同名跳过其余新建）。完整性校验由 03 完成闸兜底，不完整项编辑器内标红提示。 */
export function BringToProjectDialog({
  snapshot, onDone, onClose,
}: {
  snapshot: ScoringStandardSnapshot;
  onDone: () => void;
  onClose: () => void;
}) {
  const [projects, setProjects] = useState<ProjectManagementItem[] | null>(null);
  const [projectId, setProjectId] = useState('');
  const [existing, setExisting] = useState<{ count: number } | null>(null);
  const [mode, setMode] = useState<ConflictMode>('merge');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await fetchProjectManagementList('ACTIVE');
        if (!cancelled) setProjects(list);
      } catch {
        if (!cancelled) { toast.error('加载项目列表失败'); setProjects([]); }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const checkExisting = async (pid: string) => {
    setProjectId(pid);
    setExisting(null);
    if (!pid) return;
    try {
      const bp = await ensureBidProject(pid);
      const items = await listScoreItems(bp.id);
      setExisting({ count: items.length });
    } catch (e) {
      toast.error(userFacingMessage(e, '读取项目评分标准失败'));
    }
  };

  const writeItems = async (bpId: string) => {
    for (const it of snapshot.items) {
      const created = await createScoreItem(bpId, {
        category: it.category, name: it.name, maxScore: it.maxScore,
        scoringCriteria: it.scoringCriteria, evidenceHint: it.evidenceHint,
      });
      if (it.points?.length) {
        await batchCreateScorePoints(bpId, created.id, it.points.map((p) => ({
          name: p.name, fullScore: p.fullScore, evidenceHint: p.evidenceHint, objective: p.objective !== false,
        })));
      }
    }
  };

  const confirm = async () => {
    if (!projectId || !projects) return;
    setBusy(true);
    try {
      const bp = await ensureBidProject(projectId);
      if (existing && existing.count > 0) {
        if (mode === 'skip') { onClose(); return; }
        if (mode === 'overwrite') {
          const items = await listScoreItems(bp.id);
          for (const it of items) await deleteScoreItem(bp.id, it.id);
        }
      }
      await writeItems(bp.id);
      toast.success(existing && existing.count > 0 && mode === 'overwrite'
        ? '已覆盖项目评分标准'
        : '已带入项目评分标准（同名项跳过）');
      onDone();
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '带入失败，请重试'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      title={<span className="flex items-center gap-1.5"><FolderOpen size={14} />带入项目</span>}
      description={`将当前编辑的 ${snapshot.items.length} 项评分标准写入所选项目的评分标准（进入项目后仍可继续调整）。`}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <button onClick={onClose} className="neu-btn-soft !text-xs">取消</button>
          <button onClick={confirm} disabled={!projectId || busy} className="neu-btn-primary !h-[38px] !text-xs">
            {busy ? '写入中…' : '写入该项目'}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-[var(--muted-foreground)]">选择采购项目</p>
          <NeuSelect value={projectId} onChange={(e) => checkExisting(e.target.value)} className="w-full">
            <option value="">请选择项目</option>
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>{p.title}</option>
            ))}
          </NeuSelect>
        </div>
        {existing && existing.count > 0 && (
          <div className="rounded-xl bg-[oklch(0.985_0.003_265)] px-3 py-2 text-xs leading-relaxed text-[var(--muted-foreground)]">
            该项目已有 {existing.count} 项评分标准。请选择处理方式：
            <div className="mt-2 space-y-1">
              {([['merge', '合并——同名项跳过，其余照单新增'], ['overwrite', '覆盖——清空后按当前标准重建'], ['skip', '跳过——不做改动']] as const).map(([v, label]) => (
                <label key={v} className="flex items-center gap-2 text-[var(--foreground)]">
                  <input type="radio" className="neu-checkbox" checked={mode === v} onChange={() => setMode(v)} />
                  {label}
                </label>
              ))}
            </div>
          </div>
        )}
        {projects !== null && projects.length === 0 && (
          <p className="text-xs text-[var(--muted-foreground)]">暂无可选项目——请先在项目管理中立项。</p>
        )}
      </div>
    </Modal>
  );
}
```

（`fetchProjectManagementList('ACTIVE')` 返回 `ProjectManagementItem[]`——签名见 `apps/web/src/lib/api/project-management.ts:93`；`CATEGORY_LABEL` import 若未用则删。）

- [ ] **Step 3: local 编辑器挂徽标与入口**

`score-standard-editor.tsx`：`ScoreStandardLocalEditor` 内（视图工具条上方）当 `controller.bpId === null && !viewOnly` 时渲染一行：

```tsx
      <div className="mb-2 flex items-center justify-between rounded-[12px] border border-[oklch(0.6_0.04_258_/_0.2)] bg-[oklch(1_0_0_/_0.4)] px-3 py-2 text-xs text-[var(--muted-foreground)]">
        <span>当前为草稿评分标准，尚未关联采购项目。</span>
        <button onClick={() => setShowBring(true)} className="neu-btn-xs gap-1">
          <FolderOpen size={12} />带入项目
        </button>
      </div>
      {showBring && localValue && (
        <BringToProjectDialog snapshot={localValue} onDone={props.onChanged} onClose={() => setShowBring(false)} />
      )}
```

（`localValue` = `viewItemsToSnapshot(c.items)`；仅 `c.items.length > 0` 时可带。`showBring` 视图态。live 模式（03 面板/弹窗）不渲染该行。）

- [ ] **Step 4: section editor local 分支 + 旧编辑器退役**

`tender-section-editor.tsx`：

- local 分支实现（替换 Task 8 占位）：

```tsx
                  ) : scoringMount?.kind === 'local' ? (
                    <ScoreStandardLocalEditor
                      value={ensureScoringSnapshotV2(items).snapshot}
                      onChange={onScoringItemsChange}
                      aiContext={{
                        documentType: String(documentType),
                        projectName: String(draft.projectName ?? ''),
                        procurementDemand: [String(draft.businessRequirements ?? ''), String(draft.technicalRequirements ?? '')].filter(Boolean).join('\n'),
                      }}
                    />
                  ) : null /* 旧编辑器删除——四评分必填类型恒有 scoringMount */}
```

- 删除 `ScoringItemsEditor` import 与渲染块、`handleScoringAiGenerate`/`scoringGenerating`/`scoringError`（行 ~509-550）、`parseScoringTextToItems` import、`hasValidScoringRows` import（scoringValid 判定已换 `hasMeaningfulScoringSnapshot`）。`documentType` prop 若 section editor 未持有，从 questionnaire/workspace 既有链路补传（三文件同批）。

- [ ] **Step 5: 验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web exec eslint src/app/\(main\)/tender-write/ src/components/tender-write/ src/components/projects/score-standard/`
Expected: 0 error

手动核对：
- 全局台四类型评分章节 = 新编辑器；旧草稿（四列）打开自动转 v2 无感；
- 添加评分项/编辑/得分点增删改/AI 生成标准/校验 全链路可用（全部纯前端+草稿）；
- 带入项目：选项目→合并/覆盖/跳过三态→落库后在 03 面板同源可见；
- 「AI 生成标准」上下文含草稿的项目名称与采购需求文本（预览质量抽查）。

- [ ] **Step 6: Commit**

```bash
git add "apps/web/src/app/(main)/tender-write/page.tsx" apps/web/src/components/tender-write/tender-section-editor.tsx apps/web/src/components/tender-write/tender-write-workspace.tsx apps/web/src/components/tender-write/tender-questionnaire.tsx apps/web/src/components/projects/score-standard/bring-to-project-dialog.tsx apps/web/src/components/projects/score-standard/score-standard-editor.tsx
git commit -m "feat(web): 全局台评分换装 local 编辑器+带入项目+旧四列编辑器退役——一体化 spec Task 9"
```

---

### Task 10: 导出接线 + 闸门/进度 v2 化 + 清理收口

**Files:**
- Modify: `apps/web/src/components/projects/tender-write-modal.tsx`（导出 payload，行 ~788、~861 + 导出记录写入）
- Modify: `apps/web/src/app/(main)/tender-write/page.tsx`（导出闸 ~行 523-524）
- Modify: `apps/web/src/lib/tender-write/progress.ts`（`field.scoring` 分支，行 ~51-56）
- Modify: `apps/web/src/components/tender-write/tender-preview-document.tsx`（三处旧四列渲染换快照）
- Create: `apps/web/src/lib/tender-write/scoring-export-record.ts`
- Modify: `apps/web/src/components/projects/score-standard/score-standard-editor.tsx`（盖章一致性提示条）
- Modify: `apps/web/src/lib/tender-write/templates.ts`（三处 scoring 字段 `aiPrompt` 删除——旧文本通路退役）
- Delete: `apps/web/src/components/tender-write/scoring-items-editor.tsx`

**Interfaces:**
- Consumes: Task 4 导出权威源参数；Task 5 `ensureScoringSnapshotV2`/`hasMeaningfulScoringSnapshot`/`validateScoringSnapshot`。
- Produces: 无新接口——收口任务。

- [ ] **Step 1: 弹窗导出带权威源**

`tender-write-modal.tsx` 两处 `exportTenderDocument({...})`（行 ~788、~861）各追加：

```ts
        pmiProjectId: project?.id || undefined,
        round,
```

- [ ] **Step 2: 全局台导出闸 v2**

`page.tsx` 行 ~523-524 的 `!hasValidScoringRows(...)` 判定替换：

```ts
      isScoringRequiredType(selectedType) &&
      (() => {
        const { snapshot } = ensureScoringSnapshotV2((currentDraft as { scoringItems?: unknown }).scoringItems);
        if (!snapshot || !hasMeaningfulScoringSnapshot(snapshot)) return true;
        return !validateScoringSnapshot(snapshot).ok;
      })()
```

（阻断提示文案同步换为完整标准口径：「评分标准不完整：打分项满分合计须为 100，且每个打分项须设置得分点并配满——请在评分标准章节调整后再导出」。`hasValidScoringRows`/`scoringTotal` import 随之移除。）

- [ ] **Step 3: 进度判定 v2**

`progress.ts` 行 ~51-56 分支替换：

```ts
      // 综合评分法评审/评标标准（2026-12-01 一体化）：v2 快照任一评分项名称非空即已填写
      // （与导出预检 hasMeaningfulScoringSnapshot 同口径；旧四列经懒迁移归一后判定）
      if (field.scoring) {
        const { snapshot } = ensureScoringSnapshotV2((draft as { scoringItems?: unknown }).scoringItems);
        return hasMeaningfulScoringSnapshot(snapshot);
      }
```

- [ ] **Step 4: 预览窗格 v2 化**

`tender-preview-document.tsx` 三处旧四列渲染点（行 ~691、~1199-1540、~2018）统一换快照渲染。各处模式相同：

```tsx
// 组件体顶部（draft 可用处）归一一次：
const scoringSnapshot = ensureScoringSnapshotV2((draft as { scoringItems?: unknown }).scoringItems).snapshot;
const scoringRows = scoringSnapshotToDocxRows(scoringSnapshot);
const scoringTotalValue = scoringScoredTotal(scoringSnapshot);
```

- 行数据：`(draft.scoringItems ?? []).filter(...)` → `scoringRows`（列取 `r.factor/r.score/r.criteria/r.note`，通过性行分值列已是「通过制」、打分类已带类目前缀——表头「评分因素/分值/评分标准/说明」不变）；
- 合计：`scoringTotal(draft.scoringItems) ?? "—"` → `scoringTotalValue ?? "—"`；
- 已填判定：`hasValidScoringRows(scoringItems)` → `hasMeaningfulScoringSnapshot(scoringSnapshot)`；
- `ScoringItem`/`scoringTotal`/`hasValidScoringRows` import 随之移除。

- [ ] **Step 5: 盖章版一致性提示（spec §6，简化口径）**

新建 `apps/web/src/lib/tender-write/scoring-export-record.ts`：

```ts
/** 盖章版一致性记录（2026-12-01 一体化 spec §6 简化口径）：弹窗导出成功时记录
 *  {导出时间, 导出时校验戳}；评分标准任何编辑都会清空 scoreStandardPublishedAt
 *  （现有「修改即作废」机制）——记录的校验戳与当前值不一致即「导出后有变更」。 */
const KEY = (bpId: string) => `scoring-export-record:${bpId}`;

export function recordScoringExport(bpId: string, validatedAt: string | null): void {
  try {
    localStorage.setItem(KEY(bpId), JSON.stringify({ ts: Date.now(), validatedAt }));
  } catch {}
}

export function readScoringExportRecord(bpId: string): { ts: number; validatedAt: string | null } | null {
  try {
    const raw = localStorage.getItem(KEY(bpId));
    return raw ? (JSON.parse(raw) as { ts: number; validatedAt: string | null }) : null;
  } catch {
    return null;
  }
}
```

- 弹窗导出成功处（`tender-write-modal.tsx` 两处 `exportTenderDocument` 调用成功分支）：`ensureBidProject(project.id, round)` 取 BP → `getBidProjectDetail(bp.id)` 取 `scoreStandardPublishedAt` → `recordScoringExport(bp.id, …)`（导出 handler 内联一次 ensure+detail，幂等开销可接受）。
- `ScoreStandardEditor`（live）渲染区顶部（locked 提示条下）：`bpId && readScoringExportRecord(bpId)` 存在且 `record.validatedAt !== validatedAt`（含 null↔值变化）时渲染琥珀提示条：

```tsx
      {!locked && staleExportHint && (
        <div className="wb-alert wb-alert--warning flex items-center gap-2 !text-sm">
          评分标准在导出采购文件后已有变更——请重新导出采购文件并更新盖章版，确保文件内评分表与评标标准一致。
        </div>
      )}
```

（`staleExportHint` 由 hook 维护：载入/reloadItems 后对比；已知边界——按「校验戳是否变化」判定，未校验过即导出的项目恒提示，提示语本身也含引导重新校验的语义，可接受。）

- [ ] **Step 6: 类型与死代码清理**

- `templates.ts`：三处 `scoring: true` 字段的 `aiPrompt` 键整段删除（`tender-field-generate` 文本通路不再消费；新 AI 端点提示词内置于后端）。
- 删除 `apps/web/src/components/tender-write/scoring-items-editor.tsx`（`createEmptyScoringItem`/`hasValidScoringRows`/`scoringTotal`/`parseScoringTextToItems`/`ScoringItemsEditor` 全部无消费方后）。
- 删除 `types/tender-write.ts` 的 `ScoringItem` interface（Task 9 已改联合类型，此处确认无他消费后删）。
- 全库 grep 确认无残留引用：`grep -rn "scoring-items-editor\|parseScoringTextToItems\|hasValidScoringRows\|createEmptyScoringItem" apps/web/src` → 0 行。

- [ ] **Step 7: 全量验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter web lint 2>&1 | tail -2 && pnpm --filter api exec tsc --noEmit && pnpm --filter api test`
Expected: tsc 双绿；lint 0 error；api 全量单测绿（含 `exception-copy.spec.ts` 静态扫描）

Run: `bash scripts/copy-lint.sh`
Expected: 无新增红（新文案全中文、无机制泄露）

- [ ] **Step 8: 手动验收（spec §8 路径）**

- ① 全局台谈判/邀请招标/公开招标：添加评分项 → AI 生成标准 → 模板库 → 带入项目 全链路；
- ② 项目弹窗编辑评分标准 → 03 面板与专家门户打分矩阵同源可见；
- ③ 含旧四列草稿的项目打开评分章节自动迁移，屏上预览与导出 docx 评分表一致（类目前缀/通过制/合计行）；
- ④ 弹窗导出（带 pmiProjectId）→ 改一个评分项满分 → 03 面板出现「评分标准已有变更」提示 → 重新导出后提示消失；
- ⑤ 弹窗导出 docx 反映权威数据（改满分后导出的文件内评分表为新值）。

- [ ] **Step 9: Commit**

```bash
git add apps/web/src/components/projects/tender-write-modal.tsx "apps/web/src/app/(main)/tender-write/page.tsx" apps/web/src/lib/tender-write/progress.ts apps/web/src/lib/tender-write/scoring-export-record.ts apps/web/src/lib/tender-write/templates.ts apps/web/src/lib/types/tender-write.ts apps/web/src/components/tender-write/tender-preview-document.tsx apps/web/src/components/tender-write/scoring-items-editor.tsx apps/web/src/components/projects/score-standard/
git commit -m "refactor(web): 评分导出接线权威源+闸门/进度/预览 v2 化+盖章一致性提示+旧四列通路退役——一体化 spec Task 10"
```

---

## 任务依赖与顺序

```
T1 shared ──▶ T2 后端细则字段 ──┐
        ├──▶ T3 AI 端点 ────────┼──▶ T5 web 客户端 ──▶ T6 live hook ──▶ T7 local+AI 入口
        └──▶ T4 导出权威 ────────┘                                    │
                                                T8 弹窗 live 换装 ◀───┘
                                                T9 全局台 local+带入 ▶ T10 导出接线+清理
```

T6 与 T2/T3 无依赖可并行；T8 依赖 T6/T7；T9 依赖 T7/T8（复用 section editor 分叉骨架）；T10 最后收口。

## 风险与回退

- T6 是行为不变重构，风险最高——严格按「搬入不改逻辑」执行，tsc 外逐条过行为等价清单。
- T4 导出闸口径收紧（Σ=100/得分点）可能拦住存量半成品草稿导出——错误文案给出具体差额/缺项，属预期行为变化（spec §3.4 已裁定）；若 e2e 断言旧文案按新口径同步。
- 全程零 schema 迁移；专家侧、开评标执行侧零改动——回归面集中在 :3005 编写链与导出链。
