/** 评分标准快照（2026-12-01 一体化 spec）：草稿 / 模板 / AI 生成 / docx 导出四方共用的
 *  唯一交换形状。权威存储是 BidScoreItem/BidScorePoint（Prisma，零 schema 变更）；
 *  本模块纯类型+纯函数，浏览器与 Node 同源可跑。校验三条规则与
 *  apps/api ScoreStandardValidator 同口径同文案（Σ=100 / 得分点配满双向 / 通过性零分）。 */
import { CATEGORY_LABEL } from './constants';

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
  /** 得分点备注（2026-12-07 新增，非必填）——编写域自由备注；不入 docx 盖章版与 AI 口径 */
  remark?: string;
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
    const item: ScoringSnapshotItem = {
      category: inferLegacyCategory(name || criteria),
      name: name || criteria.slice(0, 20),
      maxScore,
      points: maxScore > 0 ? [{ name: name || '综合', fullScore: maxScore, objective: true }] : [],
    };
    if (criteria) item.scoringCriteria = criteria;
    if (hint && hint !== '/') item.evidenceHint = hint;
    items.push(item);
  }
  return items.length ? { items } : null;
}

/** 防御归一（AI 输出/外部 JSON 入口）：畸形行丢弃、数字收敛、通过性 points 清空。不可救返回 null。
 *  输出为规范形状：可选键（scoringCriteria/evidenceHint/objective）仅在有值时出现——
 *  objective 缺席即 true（见 ScoringSnapshotPoint），非布尔值视同缺席。 */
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
    const points = (Array.isArray(r.points) ? r.points : []).flatMap((p): ScoringSnapshotPoint[] => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return [];
      const pr = p as Record<string, unknown>;
      const pn = String(pr.name ?? '').trim();
      const pf = Number(pr.fullScore);
      if (!pn || !Number.isFinite(pf) || pf < 0) return [];
      const point: ScoringSnapshotPoint = { name: pn, fullScore: pf };
      const pointHint = String(pr.evidenceHint ?? '').trim();
      if (pointHint) point.evidenceHint = pointHint;
      const pointRemark = String(pr.remark ?? '').trim();
      if (pointRemark) point.remark = pointRemark;
      if (typeof pr.objective === 'boolean') point.objective = pr.objective;
      return [point];
    });
    const item: ScoringSnapshotItem = {
      category,
      name,
      maxScore: Number.isFinite(maxScore) && maxScore >= 0 ? maxScore : 0,
      points: PASS_FAIL.has(category) ? [] : points,
    };
    const criteria = String(r.scoringCriteria ?? '').trim();
    const hint = String(r.evidenceHint ?? '').trim();
    if (criteria) item.scoringCriteria = criteria;
    if (hint) item.evidenceHint = hint;
    items.push(item);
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
 *  评分标准=细则+得分点圈号逐条（点行要点只取得分点自身 evidenceHint，不继承评分项级——spec §3.4；
 *  得分点 remark 是编写域内部备注，不入盖章版文书——2026-12-07 裁定）、
 *  说明=评审要点（评分项级 evidenceHint，空则「/」）。 */
export function scoringSnapshotToDocxRows(
  snapshot: ScoringStandardSnapshot | null | undefined,
): Array<{ factor: string; score: string; criteria: string; note: string }> {
  if (!snapshot?.items?.length) return [];
  return snapshot.items.map((it) => {
    const passFail = PASS_FAIL.has(it.category);
    const pointLines = (it.points ?? []).map((p, i) => {
      const circled = SCORING_CIRCLED_DIGITS[i] ?? `(${i + 1})`;
      const hint = p.evidenceHint?.trim();
      return `${circled}${p.name}（满分${p.fullScore}）${hint ? `：${hint}` : ''}`;
    });
    return {
      factor: `${CATEGORY_LABEL[it.category] ?? it.category}·${it.name}`,
      score: passFail ? '通过制' : String(it.maxScore),
      criteria: [it.scoringCriteria?.trim(), ...pointLines].filter(Boolean).join('\n') || '/',
      note: it.evidenceHint?.trim() || '/',
    };
  });
}
