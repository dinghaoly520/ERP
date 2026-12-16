'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  validateScoringSnapshot,
  type ScoringSnapshotItem,
  type ScoringStandardSnapshot,
} from '@water-erp/shared';
import {
  batchCreateScorePoints,
  createScoreItem,
  deleteScoreItem,
  ensureBidProject,
  getBidProjectDetail,
  getScoringExportStatus,
  listScoreItems,
  publishScoreStandard,
  updateScoreItem,
  type BidProjectRef,
  type BidScoreItem,
  type BidScorePoint,
  type ScoreCategory,
} from '@/lib/api/bid';
import type { ProjectManagementAttachment, ProjectManagementItem } from '@/lib/types/project-management';
import { snapshotToViewItems, viewItemsToSnapshot } from '@/lib/tender-write/scoring-snapshot';
import { userFacingMessage } from '@water-erp/client';

// N10：与后端 ScoreStandardValidator SCORE_ITEM_ZERO_MAX 文案一致
export const ZERO_MAX_SCORE_MSG = (name: string) => `评分项「${name}」为打分类但满分为 0，请删除或设置满分`;

export interface ScoreItemInput {
  category: ScoreCategory;
  name: string;
  maxScore: number;
  /** null = 显式清空：live 端 DTO 的 @EmptyAsUndefined 把空串归一为 undefined（=不修改），
   *  用户清空输入框必须送 null 才真正落库清除；local 直接透传 null 同样覆盖为空 */
  scoringCriteria?: string | null;
  evidenceHint?: string | null;
}

/** local 模式得分点写操作（一体化 spec Task 7）：签名对齐 bid API 的 create/update/deleteScorePoint
 *  去掉 bpId 前参——视图展开行把它与 projectId 二选一传给 ScorePointsEditor。 */
export interface LocalPointOps {
  create(itemId: string, data: { name: string; fullScore: number; evidenceHint?: string; remark?: string; objective?: boolean }): Promise<BidScorePoint>;
  update(itemId: string, pointId: string, data: { name?: string; fullScore?: number; evidenceHint?: string; remark?: string; objective?: boolean }): Promise<BidScorePoint>;
  remove(itemId: string, pointId: string): Promise<void>;
}

/** 活合计与两条硬闸的派生指标（live/local 共用纯函数；工具行 chip 与校验预检同口径）。 */
export function computeDerived(items: BidScoreItem[]) {
  const scoredTotal = items.filter((i) => Number(i.maxScore) > 0).reduce((s, i) => s + Number(i.maxScore), 0);
  // 活合计（P1-1/P1-2，2026-09-28：原摘要条 + 底部合计条合并入工具行；Σ 与得分点完整性
  // 是 SCORE_STANDARD_REQUIRED / 启动评标 G9 硬闸口径，不达标就地显差额/缺项）
  const passFailCount = items.length - items.filter((i) => Number(i.maxScore) > 0).length;
  const sumOk = scoredTotal === 100;
  const sumDiff = 100 - scoredTotal;
  // 得分点未配满（2026-09-28 与后端 POINTS_SUM_BELOW_MAX 同口径）：无得分点，或 ΣfullScore ≠ 项满分
  // （容差 0.05）——差额未分配时有效满分 <100，Σ=100 的表象下校验也必须拦
  const pointsIncomplete = items.filter((i) => {
    if (!(Number(i.maxScore) > 0)) return false;
    const pts = i.points ?? [];
    if (pts.length === 0) return true;
    const s = pts.reduce((acc, p) => acc + Number(p.fullScore), 0);
    return Math.abs(s - Number(i.maxScore)) > 0.05;
  });
  const pointsIncompleteCount = pointsIncomplete.length;
  // 得分点合计（打分类 Σpoints——「有效满分」）：Σ=100 但配不满时，100 只是申报值，
  // 实际可得 = Σpoints（chip 自解释用：100/100 与「未配满」并列不再像矛盾）
  const pointsTotal = items
    .filter((i) => Number(i.maxScore) > 0)
    .reduce((s, i) => s + (i.points ?? []).reduce((a, p) => a + Number(p.fullScore), 0), 0);
  const gateWarnText = !sumOk
    ? (sumDiff > 0 ? `差 ${sumDiff} 分` : `超 ${-sumDiff} 分`)
    : pointsIncompleteCount > 0
      ? `得分点合计 ${pointsTotal}/100（${pointsIncompleteCount} 项未配满）`
      : null;
  return { scoredTotal, passFailCount, sumOk, sumDiff, pointsIncomplete, pointsIncompleteCount, pointsTotal, gateWarnText };
}

/** 评分标准编辑器的数据层契约（一体化 spec Task 6/7）：live（已关联 BidProject）与 local（全局台草稿）
 *  两实现同接口，视图 `score-standard-editor.tsx` 只消费本接口、不直连 bid API。 */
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
  /** 盖章版一致性（一体化 spec §6 简化口径）：弹窗导出采购文件后评分标准校验戳已变（含 null↔值）
   *  ——视图据此渲染「请重新导出并更新盖章版」琥珀提示；local 无导出记录恒 false */
  staleExportHint: boolean;
  tplDims: { procurementMethod: string; projectCategory: string };
  /** 有无可读的采购文件（显式 extractSource 或「采购文件」步骤附件）——「AI生成评分标准」
   *  据此决定是否读文件（无 aiContext 的挂载也据此决定按钮显隐） */
  extractCapability: boolean;
  reloadItems(): Promise<void>;
  handleValidate(): Promise<void>;
  createItem(input: ScoreItemInput): Promise<boolean>;
  saveItemEdit(id: string, input: ScoreItemInput): Promise<boolean>;
  deleteItem(id: string): Promise<boolean>;
  /** 清空当前设置（2026-12-16 用户裁定新增）：删除全部评分项（连带得分点）并作废校验标记；
   *  live 逐项调删除接口、部分失败以服务端真值回刷，local 直接以空表回写草稿 */
  clearAll(): Promise<boolean>;
  /** 应用模板后回写：以弹窗返回的整表替换 items，并回读详情同步校验态（应用可能作废已校验状态） */
  applyTemplateResult(updated: BidScoreItem[]): void;
  /** AI 生成结果采纳（预览确认后调用，一体化 spec §5）：与现有评分项同名的跳过，其余逐项写入 */
  applyAiSnapshot(snapshot: ScoringStandardSnapshot): Promise<{ created: number; skipped: string[] }>;
  /** 模板库 local 应用（Task 11）：快照同名跳过合入草稿；live 恒 undefined（走 bid API 应用） */
  applySnapshotAdditive?(snapshot: ScoringStandardSnapshot): Promise<{ created: number; skipped: string[] }>;
  /** local 模式得分点写操作；live 恒 undefined（展开行走 bid API） */
  localPointOps?: LocalPointOps;
}

/** live 实现：评分标准挂在已关联的 BidProject 上，读写直连 bid API。
 *  表单态（新增草稿/编辑草稿/删除确认/展开/模板弹窗开关）归视图，本 hook 只管数据与提取源流程。 */
export function useLiveScoreStandard(opts: {
  project: ProjectManagementItem;
  round?: number;
  bidProject?: BidProjectRef | null;
  viewOnly?: boolean;
  onChanged?: () => void;
  extractSource?: { attachmentId: string; fileName: string; isOfficial?: boolean } | null;
  tenderCandidates?: ProjectManagementAttachment[];
}): ScoreStandardController {
  const { project, round, bidProject, viewOnly, onChanged, extractSource, tenderCandidates } = opts;
  const [bpId, setBpId] = useState<string | null>(bidProject?.id ?? null);
  const [stage, setStage] = useState('');
  /** 最近一次通过完整性校验的版本时间戳（2026-09-28 用户裁定方案 A：scoreStandardPublishedAt
   *  前端语义重释义为「已校验」——发布动作无任何下游消费/锁定效力，降级为版本校验标记）。 */
  const [validatedAt, setValidatedAt] = useState<string | null>(null);
  const [items, setItems] = useState<BidScoreItem[]>([]);
  const [loading, setLoading] = useState(true);
  // A-147：模板维度（保存快照/列表过滤同源）——采购方式取 BidProject 明细，项目类型取 PMI
  const [tplDims, setTplDims] = useState<{ procurementMethod: string; projectCategory: string }>({
    procurementMethod: '',
    projectCategory: '',
  });
  // 导出一致性（2026-12-07 用户裁定升级：指纹落服务端）——null=未导出过；false=导出后已变更
  const [exportMatches, setExportMatches] = useState<boolean | null>(null);
  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开加载，符合模态惯例 */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        // viewOnly 不 ensure 兜底：无 BP 的「查看」不该产生写入（幽灵 BP 防呆，外层卡片亦拦截）
        const bp = bidProject ?? (viewOnly ? null : await ensureBidProject(project.id, round));
        if (!bp) { setLoading(false); return; }
        const [detail, its] = await Promise.all([getBidProjectDetail(bp.id), listScoreItems(bp.id)]);
        if (cancelled) return;
        setBpId(bp.id);
        setStage(detail.stage);
        setValidatedAt(detail.scoreStandardPublishedAt ?? null);
        setTplDims({ procurementMethod: detail.procurementMethod || '', projectCategory: project.procurementCategory || '' });
        setItems(its);
        // 导出一致性状态（2026-12-07）：与详情同批读，失败静默（硬闸在后端）
        try {
          const status = await getScoringExportStatus(bp.id);
          if (!cancelled) setExportMatches(status.exportedAt ? status.matches : null);
        } catch { /* 静默 */ }
      } catch {
        if (!cancelled) toast.error('评分标准加载失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按项目/轮次重载；bidProject 仅作首屏捷径（stage 变化时重载以同步锁定态）
  }, [project.id, round, bidProject?.id, bidProject?.stage]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // 开标（OPENING）后锁定；校验不锁定——通过后开标前仍可修改（修改即作废校验标记，需重新校验）。
  // viewOnly（U1，2026-11-23）与阶段锁同一门控——查看模式下全部写入口（增删改/校验/模板/AI 提取）收起。
  const locked = viewOnly || stage === 'OPENING' || stage === 'EVALUATING' || stage === 'ARCHIVED';
  const derived = useMemo(() => computeDerived(items), [items]);
  // 有无可提取的源（显式 extractSource 或「采购文件」步骤有附件）——无源时「AI 全部提取」入口收起
  const extractCapability = !!(extractSource || (tenderCandidates?.length ?? 0) > 0);

  // 盖章版一致性提示（2026-12-07 用户裁定升级：指纹落服务端）——导出时后端记录「写入文件的
  // 评分标准指纹」，此处读一致性状态（跨浏览器/跨经办人可见；原 localStorage 记录已退役）。
  // matches=false 即「导出后已变更」→ 琥珀提示 + 开标/启动评标硬闸（SCORING_EXPORT_STALE）。
  const refreshExportStatus = useCallback(async () => {
    if (!bpId) return;
    try {
      const status = await getScoringExportStatus(bpId);
      setExportMatches(status.exportedAt ? status.matches : null);
    } catch {
      /* 状态读取失败不挡面板——硬闸在后端 */
    }
  }, [bpId]);
  const staleExportHint = exportMatches === false;

  // 得分点增删改后刷新 items（含 points 字段）+ 同步阶段/校验态（修改会作废已校验状态）并通知父组件
  const reloadItems = useCallback(async () => {
    if (!bpId) return;
    try {
      const [refreshed, detail] = await Promise.all([listScoreItems(bpId), getBidProjectDetail(bpId)]);
      setItems(refreshed);
      setStage(detail.stage);
      setValidatedAt(detail.scoreStandardPublishedAt ?? null);
    } catch {
      /* 保留旧数据 */
    }
    void refreshExportStatus();
    onChanged?.();
  }, [bpId, onChanged, refreshExportStatus]);

  /** 校验评分标准（2026-09-28 方案 A：原「发布」重释义——复用 publishScoreStandard 端点做
   *  完整性校验并盖时间戳，纯前端语义调整，零后端改动；校验非破坏性，无需确认框）。 */
  const handleValidate = async () => {
    if (!bpId) return;
    // 前置预检（一体化 spec Task 7）：改用 shared validateScoringSnapshot——三条规则与后端
    // ScoreStandardValidator 同口径同文案（N10 打分类 0 满分含在 SCORE_ITEM_ZERO_MAX 内）
    const verdict = validateScoringSnapshot(viewItemsToSnapshot(items));
    if (!verdict.ok) {
      toast.error(verdict.problems[0].message);
      return;
    }
    try {
      const res = await publishScoreStandard(bpId);
      setValidatedAt(res.scoreStandardPublishedAt ?? null);
      toast.success('评分标准校验通过');
      onChanged?.();
    } catch (e) {
      toast.error(userFacingMessage(e, '校验失败'));
    }
  };

  const createItem = async (input: ScoreItemInput): Promise<boolean> => {
    if (!bpId) return false;
    try {
      const created = await createScoreItem(bpId, input);
      setItems((prev) => [...prev, created]);
      setValidatedAt(null); // 修改作废已校验状态，需重新校验
      toast.success('评分项已新增');
      onChanged?.();
      return true;
    } catch (e) {
      toast.error(userFacingMessage(e, '新增失败'));
      return false;
    }
  };

  const saveItemEdit = async (id: string, input: ScoreItemInput): Promise<boolean> => {
    if (!bpId) return false;
    try {
      const updated = await updateScoreItem(bpId, id, input);
      setItems((prev) => prev.map((i) => (i.id === id ? updated : i)));
      setValidatedAt(null); // 修改作废已校验状态，需重新校验
      toast.success('已保存');
      onChanged?.();
      return true;
    } catch (e) {
      toast.error(userFacingMessage(e, '保存失败'));
      return false;
    }
  };

  const deleteItem = async (id: string): Promise<boolean> => {
    if (!bpId) return false;
    try {
      await deleteScoreItem(bpId, id);
      setItems((prev) => prev.filter((i) => i.id !== id));
      setValidatedAt(null); // 修改作废已校验状态，需重新校验
      toast.success('已删除');
      onChanged?.();
      return true;
    } catch (e) {
      toast.error(userFacingMessage(e, '删除失败'));
      return false;
    }
  };

  /** 清空当前设置（2026-12-16 用户裁定）：逐项删除（得分点随评分项级联）；中断/失败以服务端
   *  真值回刷兜底（已删的不复活、漏删的不残留），全部成功后本地置空并作废校验标记 */
  const clearAll = async (): Promise<boolean> => {
    if (!bpId) return false;
    try {
      for (const it of items) await deleteScoreItem(bpId, it.id);
      setItems([]);
      setValidatedAt(null);
      toast.success('已清空当前设置');
      onChanged?.();
      return true;
    } catch (e) {
      toast.error(userFacingMessage(e, '清空失败，已按服务器数据刷新'));
      await reloadItems();
      return false;
    }
  };

  const applyTemplateResult = (updated: BidScoreItem[]) => {
    setItems(updated);
    // 应用模板可能作废已校验状态，回读详情同步（视图仅在有 bpId 时挂载模板库弹窗，守卫只为类型收窄）
    if (bpId) getBidProjectDetail(bpId).then((d) => setValidatedAt(d.scoreStandardPublishedAt ?? null)).catch(() => {});
    onChanged?.();
  };

  /** AI 生成结果采纳（预览确认后）：同名项跳过（@@unique([projectId, name]) 兜底，快照内重名亦跳），
   *  其余逐项 createScoreItem（带细则）+ batchCreateScorePoints；中途失败也整表刷新（已写入项不丢显），
   *  错误照常抛给调用方提示。 */
  const applyAiSnapshot = async (snapshot: ScoringStandardSnapshot): Promise<{ created: number; skipped: string[] }> => {
    if (!bpId) return { created: 0, skipped: [] };
    const existing = new Set(items.map((it) => it.name.trim()));
    const skipped: string[] = [];
    let created = 0;
    try {
      for (const it of snapshot.items) {
        const name = it.name.trim();
        if (existing.has(name)) { skipped.push(it.name); continue; }
        existing.add(name);
        const item = await createScoreItem(bpId, {
          category: it.category,
          name,
          maxScore: it.maxScore,
          scoringCriteria: it.scoringCriteria,
          evidenceHint: it.evidenceHint,
        });
        if (it.points?.length) {
          await batchCreateScorePoints(bpId, item.id, it.points.map((p) => ({
            name: p.name,
            fullScore: p.fullScore,
            evidenceHint: p.evidenceHint,
            remark: p.remark,
            objective: p.objective !== false,
          })));
        }
        created++;
      }
    } finally {
      await reloadItems();
    }
    return { created, skipped };
  };

  return {
    bpId,
    stage,
    validatedAt,
    loading,
    items,
    locked,
    ...derived,
    staleExportHint,
    tplDims,
    extractCapability,
    reloadItems,
    handleValidate,
    createItem,
    saveItemEdit,
    deleteItem,
    clearAll,
    applyTemplateResult,
    applyAiSnapshot,
  };
}

/** local 实现（全局台，一体化 spec §3.3）：同接口纯前端态——受控于挂载方的草稿快照（value/onChange），
 *  视图行用合成 id 方言（snapshotToViewItems，commit 后按序号重编、不落库），任何变更经
 *  viewItemsToSnapshot 回写草稿。bpId=null/stage=''/validatedAt=null：模板库、OCR 提取、提取源
 *  选择器等 BidProject 绑定能力一律惰性（视图据此不挂载对应弹窗）。 */
export function useLocalScoreStandard(opts: {
  value: ScoringStandardSnapshot | null | undefined;
  onChange: (next: ScoringStandardSnapshot | undefined) => void;
  viewOnly?: boolean;
  onChanged?: () => void;
}): ScoreStandardController {
  const { value, onChange, viewOnly, onChanged } = opts;
  const items = useMemo(() => snapshotToViewItems(value), [value]);
  const locked = !!viewOnly;
  /** 会话内校验标记（2026-12-16 用户裁定「校验按钮点击后显示为已校验」）：local 草稿无落库载体，
   *  仅在前端预检通过后标记、任何写操作（commit）作废——刷新页面即回到未校验态。 */
  const [localValidatedAt, setLocalValidatedAt] = useState<string | null>(null);
  const commit = useCallback(
    (nextItems: BidScoreItem[]) => {
      onChange(viewItemsToSnapshot(nextItems));
      setLocalValidatedAt(null); // 修改作废已校验状态，需重新校验
      onChanged?.();
    },
    [onChange, onChanged],
  );
  const derived = useMemo(() => computeDerived(items), [items]);

  // 合成 id 只在一次操作内有效（commit 后即被快照桥按序号重编）；单调计数防同一拍内撞 key
  const localIdRef = useRef(0);
  const nextLocalId = (prefix: string) => `${prefix}-${++localIdRef.current}`;

  const localPointOps: LocalPointOps = {
    // 签名对齐 bid API（去掉 bpId 前参）：按 itemId 在 items 树上定位后 commit
    create: async (itemId, data) => {
      const target = items.find((it) => it.id === itemId);
      if (!target) throw new Error('评分项不存在，请刷新后重试');
      const created: BidScorePoint = {
        id: nextLocalId('local-p'),
        scoreItemId: itemId,
        name: data.name,
        fullScore: String(data.fullScore ?? 0),
        seq: (target.points ?? []).length,
        evidenceHint: data.evidenceHint ?? null,
        remark: data.remark ?? null,
        objective: data.objective !== false,
        createdAt: '',
      };
      commit(items.map((it) => (it.id === itemId ? { ...it, points: [...(it.points ?? []), created] } : it)));
      return created;
    },
    update: async (itemId, pointId, data) => {
      const current = items.find((it) => it.id === itemId)?.points?.find((p) => p.id === pointId);
      if (!current) throw new Error('得分点不存在，请刷新后重试');
      const next: BidScorePoint = {
        ...current,
        ...data,
        fullScore: data.fullScore !== undefined ? String(data.fullScore) : current.fullScore,
      };
      commit(items.map((it) => (it.id === itemId
        ? { ...it, points: (it.points ?? []).map((p) => (p.id === pointId ? next : p)) }
        : it)));
      return next;
    },
    remove: async (itemId, pointId) => {
      commit(items.map((it) => (it.id === itemId ? { ...it, points: (it.points ?? []).filter((p) => p.id !== pointId) } : it)));
    },
  };

  /** 快照同名跳过合入草稿（Task 11）：AI 采纳与模板库 local 应用两入口同一语义，
   *  镜像 live 端 applyScoreTemplateById / applyAiSnapshot 的合并规则。 */
  const applySnapshotAdditive = async (snapshot: ScoringStandardSnapshot): Promise<{ created: number; skipped: string[] }> => {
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
  };

  return {
    bpId: null,
    stage: '',
    validatedAt: localValidatedAt,
    loading: false,
    items,
    locked,
    ...derived,
    staleExportHint: false, // local 无 BidProject 亦无导出记录
    tplDims: { procurementMethod: '', projectCategory: '' },
    extractCapability: false,
    reloadItems: async () => {
      /* 受控态无远端可刷：父级 onChange 回写即重渲染 */
    },
    handleValidate: async () => {
      // local 预检（一体化 spec §4.2）：shared 校验器与后端同口径同文案，只提示不落库；
      // 通过后置会话内校验标记（2026-12-16 用户裁定：按钮显示为「已校验」）
      const verdict = validateScoringSnapshot(value);
      if (verdict.ok) {
        setLocalValidatedAt(new Date().toISOString());
        toast.success('评分标准校验通过');
      } else {
        toast.error(verdict.problems[0].message);
      }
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
    clearAll: async () => {
      commit([]);
      toast.success('已清空当前设置');
      return true;
    },
    applyTemplateResult: (updated) => {
      // 接口补齐：与模板库合并规则同口径——同名跳过、其余追加后回写草稿
      // （当前视图仅在 live 挂载模板库弹窗，local 不会触发）
      const existing = new Set(items.map((it) => it.name.trim()));
      const merged = updated.filter((it) => !existing.has(it.name.trim()));
      if (merged.length) commit([...items, ...merged]);
    },
    applyAiSnapshot: applySnapshotAdditive,
    applySnapshotAdditive,
    localPointOps,
  };
}
