'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  FolderOpen,
  Lock,
  Pencil,
  Plus,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { CATEGORY_COLOR, CATEGORY_LABEL, STAGE_LABEL, coerceScoringSnapshot, isPassFailCategory, type ScoringStandardSnapshot } from '@water-erp/shared';
import { type BidProjectRef, type BidScoreItem, type ScoreCategory, type ScoreTemplateRef } from '@/lib/api/bid';
import { generateScoringStandard } from '@/lib/api/scoring-standard';
import type { ProjectManagementAttachment, ProjectManagementItem } from '@/lib/types/project-management';
import { userFacingMessage } from '@water-erp/client';
import { Modal, TableSkeleton, NeuSelect } from '@/components/workbench';
import { ScorePointsEditor } from './score-points-editor';
import { ScoringOverviewBar } from './scoring-overview-bar';
import { SaveTemplateDialog } from './save-template-dialog';
import { TemplateLibraryDialog } from './template-library-dialog';
import { BulkExtractReviewDialog } from './bulk-extract-review-dialog';
import { ExtractSourcePickerDialog } from './extract-source-picker-dialog';
import { ScoringAiPreviewDialog } from './scoring-ai-preview-dialog';
import { BringToProjectDialog } from './bring-to-project-dialog';
import { viewItemsToSnapshot } from '@/lib/tender-write/scoring-snapshot';
import { ZERO_MAX_SCORE_MSG, useLiveScoreStandard, useLocalScoreStandard, type ScoreStandardController } from './use-score-standard';

const CATEGORY_OPTIONS: ScoreCategory[] = ['QUALIFICATION', 'RESPONSIVE', 'BUSINESS', 'TECHNICAL', 'PRICE'];
const inputCls = 'workbench-input';

/** 新增/编辑行共用表单态（Task 11：补项级评分细则与评审要点两字段） */
type ItemFormDraft = {
  category: ScoreCategory;
  name: string;
  maxScore: number;
  scoringCriteria: string;
  evidenceHint: string;
};
const emptyItemDraft = (): ItemFormDraft => ({ category: 'TECHNICAL', name: '', maxScore: 0, scoringCriteria: '', evidenceHint: '' });

/** AI 结构化生成的入参上下文（一体化 spec §5；形状即 generateScoringStandard 载荷）。
 *  documentType 由挂载方保证落在后端四评分必填类型内（视图不判类型）；不传即不显示「AI 生成标准」入口。 */
export interface ScoringAiContext {
  documentType: string;
  projectName?: string;
  procurementMethod?: string;
  procurementDemand?: string;
}

type Variant = 'standalone' | 'embedded';
type ExtractSource = { attachmentId: string; fileName: string; isOfficial?: boolean } | null;

export type LiveEditorProps = {
  project: ProjectManagementItem;
  round?: number;
  bidProject?: BidProjectRef | null;
  onChanged?: () => void;
  variant?: Variant;
  /** 提取源（2026-09-26 双入口分流）：
   *  - 显式对象 = 03 完成向导 Step2：固定提取正式盖章版采购文件（OCR，isOfficial=true）
   *  - undefined = 「评分标准」按钮面板：自动——唯一文件直用；多文件弹选择器由用户指定，
   *    选过一次后面板内后续提取（含逐项）沿用同一源 */
  extractSource?: ExtractSource;
  /** 该轮「采购文件」步骤附件（extractSource 未定时作提取源候选） */
  tenderCandidates?: ProjectManagementAttachment[];
  /** U1（2026-11-23）：查看模式——步骤已完成后的只读回看入口用。与阶段锁同一门控（locked 合成），
   *  但锁定提示语义不同（查看模式 vs 已开标锁定）；且不走 ensureBidProject 兜底（防查看动作
   *  凭空建 SUBMIT 幽灵 BP——无 BP 场景由外层卡片拦截不渲染本编辑器）。 */
  viewOnly?: boolean;
  /** AI 生成上下文（一体化 spec Task 7）：传入才显示「AI 生成标准」，采纳走 bid API */
  aiContext?: ScoringAiContext;
};

/** local 形态（全局台，一体化 spec §3.3）：受控于草稿快照 value/onChange，其余与 live 同一视图。 */
export type LocalEditorProps = {
  value: ScoringStandardSnapshot | null | undefined;
  onChange: (next: ScoringStandardSnapshot | undefined) => void;
  viewOnly?: boolean;
  variant?: Variant;
  /** AI 生成上下文：传入才显示「AI 生成标准」，采纳经 onChange 回写草稿 */
  aiContext?: ScoringAiContext;
  /** 任一写操作后回调（草稿回写本身走 onChange） */
  onChanged?: () => void;
};

/** live 入口（03 面板 / 项目弹窗）：props 签名与抽取前一致，内部拆为 hook + 视图。 */
export function ScoreStandardEditor({ project, round, bidProject, onChanged, variant = 'standalone', extractSource, tenderCandidates, viewOnly, aiContext }: LiveEditorProps) {
  const c = useLiveScoreStandard({ project, round, bidProject, viewOnly, onChanged, extractSource, tenderCandidates });
  // 表单态（新增行/编辑态）随项目/轮次/BP 身份或阶段变化收起——与数据层载入 effect 同依赖，
  // 保证重置与载入在同一提交的被动 effect 批内落地（晚一帧会先画出旧表单态再收起）
  const formResetKey = `${project.id}|${round ?? ''}|${bidProject?.id ?? ''}|${bidProject?.stage ?? ''}`;
  return (
    <ScoreStandardEditorView
      controller={c}
      formResetKey={formResetKey}
      variant={variant}
      viewOnly={viewOnly}
      extractSource={extractSource}
      tenderCandidates={tenderCandidates}
      aiContext={aiContext}
    />
  );
}

/** local 入口（全局台）：内部 local hook + 同一视图。非查看态在视图工具条上方挂「未关联项目」
 *  徽标行与「带入项目」入口（一体化 spec §3.3）——live 两处（03 面板/项目弹窗）不渲染该行。 */
export function ScoreStandardLocalEditor({ value, onChange, viewOnly, variant, aiContext, onChanged }: LocalEditorProps) {
  const c = useLocalScoreStandard({ value, onChange, viewOnly, onChanged });
  const [showBring, setShowBring] = useState(false);
  // 带入载荷取视图行回转的快照（与草稿 onChange 同一出口口径）：受控值经桥接层一来一回已归一，
  // 合成 id 不入载荷；空表不可带（按钮置灰）
  const localValue = useMemo(() => viewItemsToSnapshot(c.items), [c.items]);
  const canBring = c.items.length > 0;
  return (
    <>
      {!viewOnly && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-[12px] border border-[oklch(0.6_0.04_258_/_0.2)] bg-[oklch(1_0_0_/_0.4)] px-3 py-2 text-xs text-[var(--muted-foreground)]">
          <span>当前为草稿评分标准，尚未关联采购项目。</span>
          <button onClick={() => setShowBring(true)} disabled={!canBring} className="neu-btn-xs gap-1">
            <FolderOpen size={12} />带入项目
          </button>
        </div>
      )}
      {showBring && (
        <BringToProjectDialog snapshot={localValue} onDone={() => onChanged?.()} onClose={() => setShowBring(false)} />
      )}
      <ScoreStandardEditorView controller={c} variant={variant} viewOnly={viewOnly} aiContext={aiContext} />
    </>
  );
}

type ViewProps = {
  controller: ScoreStandardController;
  /** 变化即收起表单态（live 传项目/轮次/BP 身份与阶段的编码；local 受控于草稿不需要） */
  formResetKey?: string;
  variant?: Variant;
  viewOnly?: boolean;
  extractSource?: ExtractSource;
  tenderCandidates?: ProjectManagementAttachment[];
  aiContext?: ScoringAiContext;
};

/** 视图主体（一体化 spec §4.3）：数据与动作全部由 controller 注入，不直连 bid API；
 *  live / local 两入口挂同一视图。 */
export function ScoreStandardEditorView({ controller: c, formResetKey, variant = 'standalone', viewOnly, extractSource, tenderCandidates, aiContext }: ViewProps) {
  const {
    items, bpId, stage, validatedAt, loading, locked, tplDims, showSourcePicker, bulkGroups, sourceLabel, extractingAll,
    pickedSource, scoredTotal, sumOk, pointsIncompleteCount, gateWarnText, staleExportHint,
  } = c;
  const [showAdd, setShowAdd] = useState(false);
  const [draft, setDraft] = useState<ItemFormDraft>(emptyItemDraft());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ItemFormDraft>(emptyItemDraft());
  const [deleteConfirm, setDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showSaveTpl, setShowSaveTpl] = useState(false);
  const [showLib, setShowLib] = useState(false);
  // AI 生成（一体化 spec §5）：生成→预览弹窗→确认后经 controller 采纳；aiGenerating 覆盖生成与写入两段
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiSnapshot, setAiSnapshot] = useState<ScoringStandardSnapshot | null>(null);

  // 两处 setState 属表单态故留在视图（数据层载入 effect 与之同依赖）。
  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开加载 / 关闭重置，符合模态惯例 */
  useEffect(() => {
    setShowAdd(false);
    setEditingId(null);
  }, [formResetKey]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const handleCreate = async () => {
    if (!draft.name.trim()) {
      toast.error('请填写评分项名称');
      return;
    }
    // N10：打分类项满分须 >0（通过性审查满分恒为 0）
    if (!isPassFailCategory(draft.category) && Number(draft.maxScore) <= 0) {
      toast.error(ZERO_MAX_SCORE_MSG(draft.name.trim()));
      return;
    }
    if (await c.createItem({
      category: draft.category,
      name: draft.name.trim(),
      maxScore: isPassFailCategory(draft.category) ? 0 : Number(draft.maxScore),
      scoringCriteria: draft.scoringCriteria.trim() || null,
      evidenceHint: draft.evidenceHint.trim() || null,
    })) {
      setDraft(emptyItemDraft());
      setShowAdd(false);
    }
  };

  const startEdit = (it: BidScoreItem) => {
    setEditingId(it.id);
    setEditDraft({
      category: it.category,
      name: it.name,
      maxScore: Number(it.maxScore),
      scoringCriteria: it.scoringCriteria ?? '',
      evidenceHint: it.evidenceHint ?? '',
    });
  };

  const handleSaveEdit = async (id: string) => {
    if (!editDraft.name.trim()) {
      toast.error('请填写评分项名称');
      return;
    }
    // N10：打分类项满分须 >0（通过性审查满分恒为 0）
    if (!isPassFailCategory(editDraft.category) && Number(editDraft.maxScore) <= 0) {
      toast.error(ZERO_MAX_SCORE_MSG(editDraft.name.trim()));
      return;
    }
    if (await c.saveItemEdit(id, {
      category: editDraft.category,
      name: editDraft.name.trim(),
      maxScore: isPassFailCategory(editDraft.category) ? 0 : Number(editDraft.maxScore),
      // 清空语义=送 null：空串会被 live 端 @EmptyAsUndefined 归一为 undefined（=不修改），
      // 用户清空输入框须落 null 才真正清除（local 透传 null 同样覆盖为空）
      scoringCriteria: editDraft.scoringCriteria.trim() || null,
      evidenceHint: editDraft.evidenceHint.trim() || null,
    })) {
      setEditingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteConfirm) return;
    await c.deleteItem(deleteConfirm.id);
    setDeleteConfirm(null);
  };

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

  /** 模板库 local 应用（Task 11）：模板载荷经 shared 归一后同名跳过合入草稿——
   *  语义镜像后端 applyScoreTemplateById 的合并规则（不覆盖、不删除已有项）。
   *  返回是否成功：false 时模板库弹窗保持打开（与 live 路径一致） */
  const handleApplyTemplateLocal = async (tpl: ScoreTemplateRef): Promise<boolean> => {
    const snapshot = coerceScoringSnapshot(tpl.payload);
    if (!snapshot) {
      toast.error('模板内容为空或无法读取，请更换模板');
      return false;
    }
    const res = await c.applySnapshotAdditive?.(snapshot);
    if (!res) return false;
    toast.success(res.skipped.length
      ? `已应用模板「${tpl.name}」（新增 ${res.created} 项，同名跳过 ${res.skipped.length} 项）`
      : `已应用模板「${tpl.name}」（新增 ${res.created} 项）`);
    return true;
  };

  /** 编辑/新增行的第二行：项级「评分细则 / 评审要点」录入（Task 11 手工路径）。
   *  打分项细则同时是 docx 评分标准列的说明来源（无细则时该列仅剩得分点行）。 */
  const renderCriteriaRow = (d: ItemFormDraft, patch: (p: Partial<ItemFormDraft>) => void) => (
    <tr className="bg-[oklch(0.985_0.003_265)]">
      <td colSpan={4} className="px-4 pb-4 pt-0">
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span className="shrink-0 pt-2 text-xs font-semibold text-[var(--muted-foreground)]">评分细则</span>
            <textarea
              rows={2}
              placeholder="如：技术参数完全响应得满分，一般偏离一项扣2分"
              value={d.scoringCriteria}
              onChange={(e) => patch({ scoringCriteria: e.target.value })}
              className={`${inputCls} min-h-[64px] w-full resize-none !py-2 leading-relaxed`}
            />
          </div>
          <div className="flex w-[320px] shrink-0 items-start gap-2">
            <span className="shrink-0 pt-2 text-xs font-semibold text-[var(--muted-foreground)]">评审要点</span>
            <input
              type="text"
              placeholder="评审依据/证明材料要求，可留空"
              value={d.evidenceHint}
              onChange={(e) => patch({ evidenceHint: e.target.value })}
              className={`${inputCls} w-full`}
            />
          </div>
        </div>
      </td>
    </tr>
  );

  // AI 生成入口三条件：挂载方给了 aiContext、未锁定、且有可写入的载体——live 须 BP 已载入（载入中/失败
  // 时 applyAiSnapshot 对 null bpId 直接空返，按钮与空态提示一并收起，防「生成成功却零写入」的假成功）、
  // local 走 localPointOps。工具行按钮与空态文案同读此值。
  const aiEntryReady = !!aiContext && !locked && (!!bpId || !!c.localPointOps);
  // 模板库「应用」入口（Task 11 local 侧）：live 走 bid API 须 BP，local 走 onApplyLocal 合入草稿——
  // 与 aiEntryReady 同口径；「存为模板」仍绑定 BidProject（快照走 bid API）恒 bpId only。
  const tplEntryReady = !!bpId || !!c.localPointOps;

  const toolbar = (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      {/* 左侧：模板与提取（viewOnly 全隐藏——应用模板是写操作，存为模板对纯查看属噪音） */}
      <div className="flex flex-wrap items-center gap-2">
        {/* 「存为模板」绑定 BidProject（快照走 bid API）——local 无 BP 不出现；
            「应用模板」live 走 bid API、local 走草稿合入（Task 11），两形态都可用 */}
        {!viewOnly && !!bpId && items.length > 0 && (
          <button onClick={() => setShowSaveTpl(true)} className="neu-btn-xs gap-1.5">
            <Save size={13} />存为模板
          </button>
        )}
        {!viewOnly && tplEntryReady && (
          <button onClick={() => setShowLib(true)} className="neu-btn-xs gap-1.5">
            <FileSpreadsheet size={13} />应用模板
          </button>
        )}
        {/* AI 生成标准（一体化 spec §5）：挂载方给了 aiContext 才出现，与模板库、OCR 提取并列为三入口 */}
        {aiEntryReady && (
          <button onClick={handleAiGenerate} disabled={aiGenerating} className="neu-btn-xs gap-1.5 is-info">
            <Sparkles size={13} />
            {aiGenerating ? '生成中…' : 'AI 生成标准'}
          </button>
        )}
        {/* 无提取源（既无显式 extractSource 也无「采购文件」附件）时整个入口收起——原先点了只会 toast「采购文件未就绪」 */}
        {!locked && c.extractCapability && (
          <>
            <button
              onClick={c.handleBulkExtract}
              disabled={extractingAll}
              className="neu-btn-xs gap-1.5 is-info"
              title={extractSource
                ? `从${extractSource.isOfficial === false ? '指定提取源' : '正式盖章版采购文件'}提取得分点${extractSource.isOfficial === false ? '' : '（OCR）'}：${extractSource.fileName}`
                : pickedSource
                  ? `提取源：${pickedSource.fileName}`
                  : '从「采购文件」步骤的采购文件提取得分点（多文件时可选）'}
            >
              <Sparkles size={13} />
              {extractingAll ? '提取中…' : 'AI 全部提取'}
            </button>
            {/* U4（2026-11-23）：时长预期——同步提取（600s 超时/限流 3 次/分钟）此前无任何反馈预期，
                用户点进黑箱等待。 */}
            <span className="text-[10px] leading-tight text-[var(--muted-foreground)]">
              {extractingAll ? '提取中，请勿关闭本面板' : '同步提取约 1～10 分钟'}
            </span>
          </>
        )}
      </div>
      {/* 右侧：校验 + 新增（P1，2026-09-28 语义；活合计 2026-12-02 移入构成总览条——
          配比与 Σ 闸口径同处一屏。校验/新增动作仅未锁定时显示。
          校验语义见方案 A：原「发布评分标准」重释义为版本校验标记，与新增同权重软按钮） */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        {!locked ? (
          <>
            <button onClick={() => { setShowAdd(true); setDraft(emptyItemDraft()); }} className="neu-btn-soft gap-1.5">
              <Plus size={14} />新增评分项
            </button>
            {validatedAt ? (
              /* 2026-09-28 用户裁定：校验后状态由彩色胶囊改软按钮态（neu-btn-soft is-success）——
                  与「新增评分项」同几何同语言，工具行不再混入异形元素 */
              <span
                className="neu-btn-soft is-success !cursor-default"
                title={`当前版本已通过完整性校验（${new Date(validatedAt).toLocaleString('zh-CN')}）；开标前仍可修改，修改后需重新校验`}
              >
                <Check size={14} strokeWidth={2} /> 已校验 · 开标前可修改
              </span>
            ) : (
              <button onClick={c.handleValidate} className="neu-btn-soft gap-1.5">
                <ShieldCheck size={14} />校验评分标准
              </button>
            )}
          </>
        ) : viewOnly && validatedAt ? (
          /* 查看模式保留校验状态信息（U1）：仅展示校验通过徽标，不带操作 */
          <span
            className="neu-btn-soft is-success !cursor-default"
            title={`当前版本已通过完整性校验（${new Date(validatedAt).toLocaleString('zh-CN')}）`}
          >
            <Check size={14} strokeWidth={2} /> 已校验
          </span>
        ) : null}
      </div>
    </div>
  );

  const tableBlock = (
    <>
      {/* ── Summary（P1-1，2026-09-28：摘要条撤销——项数/Σ/通过性计数并入工具行活合计与 title） ── */}

      <div className="overflow-x-auto">
        {/* table-fixed（2026-09-28 宽度适配）：列宽由表头指定、内容不反推表宽——展开行内
            得分点 flex 行的 nowrap 固有宽（Chrome 对 min-width:0 钳制在表格内在尺寸计算中
            不生效）曾把 auto 表撑到 ~2100px 产生横向滚动；名称列吃剩余宽、长文换行 */}
        {loading ? (
          <table className="neu-table w-full table-fixed">
            <tbody>
              <TableSkeleton cols={4} rows={5} />
            </tbody>
          </table>
        ) : items.length === 0 && !showAdd ? (
          <div className="py-14 text-center">
            <p className="text-sm text-[var(--muted-foreground)]/70">该项目尚未编制评分标准。</p>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]/50">
              评分项是评标的前置条件——无评分项则专家无法打分。
              {/* 模板库应用入口 live/local 均可用（Task 11）；两者皆无载体时只剩手动 */}
              {tplEntryReady ? '请点击「应用模板」选用标准模板，或手动新增。' : '请手动新增评分项。'}
              {aiEntryReady ? '也可点击上方「AI 生成标准」按项目信息自动产出。' : ''}
            </p>
          </div>
        ) : (
          <table className="neu-table w-full table-fixed">
            <thead>
              <tr>
                <th className="w-8 px-2 py-3"></th>
                <th className="px-4 py-3 text-left text-xs font-semibold text-[var(--muted-foreground)]">评分项名称</th>
                <th className="w-[92px] px-4 py-3 text-left text-xs font-semibold text-[var(--muted-foreground)]">满分</th>
                <th className="w-[104px] px-4 py-3 text-right text-xs font-semibold text-[var(--muted-foreground)]">操作</th>
              </tr>
            </thead>
            <tbody>
              {/* 类目分组（2026-12-02 UI 重设计）：五类节头恒渲染（空类也显示——五类框架引导编制
                  齐全）；行不再带类别列（节头承载），名称列吃满宽度。与导出 docx/专家打分页的
                  五类分组形态同构 */}
              {CATEGORY_OPTIONS.map((cat, catIdx) => {
                const rows = items.filter((it) => it.category === cat);
                const subtotal = rows.reduce((acc, it) => acc + Number(it.maxScore), 0);
                const passFail = isPassFailCategory(cat);
                const addHere = showAdd && draft.category === cat;
                return (
                  <Fragment key={cat}>
                    {/* 节头：色点 + 类名 + 副标注（通过性/小计）+ 节内新增（类别预填，免选） */}
                    <tr className={`${catIdx > 0 ? 'border-t border-[oklch(0.5_0.16_258_/_0.12)]' : ''} bg-[oklch(0.968_0.008_258_/_0.4)]`}>
                      <td colSpan={4} className="px-4 py-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: CATEGORY_COLOR[cat] }} />
                            <span className="text-xs font-bold text-[var(--foreground)]">{CATEGORY_LABEL[cat]}</span>
                            <span className="truncate text-[11px] text-[var(--muted-foreground)]">
                              {passFail ? '通过性审查 · 不计分' : `小计 ${subtotal} 分`}
                            </span>
                          </div>
                          {!locked && (
                            <button
                              onClick={() => { setShowAdd(true); setDraft({ ...emptyItemDraft(), category: cat }); }}
                              className="neu-btn-xs shrink-0 gap-1"
                              title={`新增${CATEGORY_LABEL[cat]}${passFail ? '审查项' : '评分项'}（类别已预填）`}
                            >
                              <Plus size={12} />新增
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {rows.map((it) => {
                      const isEdit = editingId === it.id;
                      const open = !!expanded[it.id];
                      const points = it.points ?? [];
                      return (
                        <Fragment key={it.id}>
                          <tr
                            className={`${isEdit ? '' : 'cursor-pointer hover:bg-[oklch(0.97_0.01_258_/_0.5)]'}`}
                            onClick={() => {
                              if (!isEdit) setExpanded((prev) => ({ ...prev, [it.id]: !prev[it.id] }));
                            }}
                          >
                            <td className="px-2 py-3 text-[var(--muted-foreground)]/70">
                              {!isEdit &&
                                (open ? <ChevronDown size={14} strokeWidth={1.5} /> : <ChevronRight size={14} strokeWidth={1.5} />)}
                            </td>
                            <td className="px-4 py-3">
                              {/* 编辑行：类别下拉与名称并排（原类别列取消）；改类别保存后挪节 */}
                              {isEdit ? (
                                <div className="flex items-center gap-2">
                                  <NeuSelect
                                    value={editDraft.category}
                                    onChange={(e) => setEditDraft((d) => ({ ...d, category: e.target.value as ScoreCategory }))}
                                    className="w-[132px] shrink-0"
                                  >
                                    {CATEGORY_OPTIONS.map((opt) => (
                                      <option key={opt} value={opt}>
                                        {CATEGORY_LABEL[opt]}
                                      </option>
                                    ))}
                                  </NeuSelect>
                                  <input
                                    type="text"
                                    value={editDraft.name}
                                    onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                                    className={`${inputCls} min-w-0 flex-1`}
                                  />
                                </div>
                              ) : (
                                <div className="flex flex-col">
                                  <span className="text-sm font-medium text-[var(--foreground)]">{it.name}</span>
                                  {/* 行内副行（2026-09-28 两级化）：完整=muted 计数；未配满=警示色并点名
                                      「合计 x/y」——chip 只报件数，哪一行短须不展开即可见 */}
                                  {!isPassFailCategory(it.category) &&
                                    (() => {
                                      if (points.length === 0) {
                                        return (
                                          <span className="text-[11px] font-semibold text-[var(--danger)]">
                                            未设得分点
                                          </span>
                                        );
                                      }
                                      const s = points.reduce((acc, p) => acc + Number(p.fullScore), 0);
                                      const short = Math.abs(s - Number(it.maxScore)) > 0.05;
                                      return (
                                        <span
                                          className={`text-[11px] ${short ? 'font-semibold text-[var(--danger)]' : 'text-[var(--muted-foreground)]/80'}`}
                                        >
                                          {points.length} 个得分点{short ? ` · 合计 ${s}/${it.maxScore}` : ''}
                                        </span>
                                      );
                                    })()}
                                  {/* 项级评分细则（Task 11）：单行截断 muted 小字，悬停看全文；无则不加行 */}
                                  {it.scoringCriteria && (
                                    <span
                                      className="mt-0.5 truncate text-[11px] text-[var(--muted-foreground)]/70"
                                      title={it.scoringCriteria}
                                    >
                                      细则：{it.scoringCriteria}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3">
                              {isEdit ? (
                                isPassFailCategory(editDraft.category) ? (
                                  <span className="text-xs font-bold text-[var(--muted-foreground)]">通过性</span>
                                ) : (
                                  <input
                                    type="number"
                                    min={1}
                                    step="0.1"
                                    value={editDraft.maxScore}
                                    onChange={(e) => setEditDraft((d) => ({ ...d, maxScore: Number(e.target.value) }))}
                                    className={`${inputCls} w-full max-w-[100px] font-mono`}
                                  />
                                )
                              ) : (
                                <span className="font-mono text-sm font-bold text-[var(--accent-strong)]">
                                  {isPassFailCategory(it.category) ? '通过性' : Number(it.maxScore) > 0 ? `${Number(it.maxScore)}` : '—'}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                              <div className="flex items-center justify-end gap-1">
                                {isEdit ? (
                                  <>
                                    <button onClick={() => handleSaveEdit(it.id)} className="neu-btn-xs is-success" title="保存">
                                      <Check size={15} strokeWidth={1.8} />
                                    </button>
                                    <button onClick={() => setEditingId(null)} className="neu-btn-xs" title="取消">
                                      <X size={15} strokeWidth={1.8} />
                                    </button>
                                  </>
                                ) : (
                                  !locked && (
                                    <>
                                      <button onClick={() => startEdit(it)} className="neu-btn-xs" title="编辑">
                                        <Pencil size={13} strokeWidth={1.5} />
                                      </button>
                                      <button onClick={() => setDeleteConfirm({ id: it.id, name: it.name })} className="neu-btn-xs is-danger" title="删除">
                                        <Trash2 size={13} strokeWidth={1.5} />
                                      </button>
                                    </>
                                  )
                                )}
                              </div>
                            </td>
                          </tr>
                          {/* 编辑行第二行：项级评分细则/评审要点（Task 11） */}
                          {isEdit &&
                            renderCriteriaRow(editDraft, (p) => setEditDraft((d) => ({ ...d, ...p })))}
                          {/* 展开行得分点面板：live 需已关联 BP，local 由 localPointOps 提供写路径（二者其一才挂载） */}
                          {open && !isEdit && (!!bpId || !!c.localPointOps) && (
                            <tr className="bg-[oklch(0.985_0.003_265)]">
                              <td colSpan={4} className="px-4 pb-4 pt-1">
                                <ScorePointsEditor
                                  projectId={bpId ?? undefined}
                                  item={it}
                                  points={points}
                                  onChanged={c.reloadItems}
                                  locked={locked}
                                  extractSource={extractSource ?? pickedSource}
                                  resolveSource={c.resolveSourceForItem}
                                  pointOps={c.localPointOps}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    {/* 空类占位：有新增表单落位本节时不显示 */}
                    {rows.length === 0 && !addHere && (
                      <tr>
                        <td colSpan={4} className="px-4 py-2.5 text-xs text-[var(--muted-foreground)]/60">
                          未设{passFail ? '审查项' : '评分项'}
                        </td>
                      </tr>
                    )}
                    {/* ── Add row（两行式：主行 + 细则行；渲染在目标类节末尾，改类别即换节）── */}
                    {addHere && (
                      <>
                        <tr className="border-t-2 border-[oklch(0.5_0.16_258_/_0.15)]">
                          <td className="px-2 py-3"></td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2">
                              <NeuSelect
                                value={draft.category}
                                onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value as ScoreCategory }))}
                                className="w-[132px] shrink-0"
                              >
                                {CATEGORY_OPTIONS.map((opt) => (
                                  <option key={opt} value={opt}>
                                    {CATEGORY_LABEL[opt]}
                                  </option>
                                ))}
                              </NeuSelect>
                              <input
                                type="text"
                                placeholder="如：技术方案完整性"
                                value={draft.name}
                                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                                className={`${inputCls} min-w-0 flex-1`}
                              />
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {isPassFailCategory(draft.category) ? (
                              <span className="text-xs font-bold text-[var(--muted-foreground)]">通过性</span>
                            ) : (
                              <input
                                type="number"
                                min={1}
                                step="0.1"
                                value={draft.maxScore}
                                onChange={(e) => setDraft((d) => ({ ...d, maxScore: Number(e.target.value) }))}
                                className={`${inputCls} w-full max-w-[100px] font-mono`}
                              />
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-end gap-1">
                              <button onClick={handleCreate} className="neu-btn-xs is-success" title="保存">
                                <Check size={15} strokeWidth={1.8} />
                              </button>
                              <button onClick={() => setShowAdd(false)} className="neu-btn-xs" title="取消">
                                <X size={15} strokeWidth={1.8} />
                              </button>
                            </div>
                          </td>
                        </tr>
                        {renderCriteriaRow(draft, (p) => setDraft((d) => ({ ...d, ...p })))}
                      </>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 底部合计条（P1-1，2026-09-28 撤销；2026-12-02 起合计唯一出口=构成总览条） */}
    </>
  );

  return (
    <div className={variant === 'embedded' ? 'space-y-4' : 'space-y-6'}>
      {locked && (
        <div className="wb-alert wb-alert--warning flex items-center gap-2 !text-sm !font-semibold">
          <Lock size={14} />
          <span>
            {viewOnly
              ? '查看模式——「采购文件」步骤已完成，此处仅可查看评分标准与评标办法；如需修改请先重开该步骤，开标后评分标准锁定不可再改。'
              : validatedAt
                ? `评分标准最后校验通过于 ${new Date(validatedAt).toLocaleString('zh-CN')},项目已进入「${STAGE_LABEL[stage] || stage}」阶段,锁定不可修改。`
                : `项目处于「${STAGE_LABEL[stage] || stage}」阶段,评分标准已锁定,不可修改。${stage === 'EVALUATING' ? ' 专家已开始打分。' : ''}`}
          </span>
        </div>
      )}
      {/* 盖章版一致性（一体化 spec §6 简化口径，Task 10）：弹窗导出采购文件后校验戳已变——文件内评分表
          可能已与现行评标标准不一致，引导重新导出；查看模式/已开标锁定不提示（无可操作意义）；
          载入期不提示——03 面板传 bidProject 时 bpId 即时而校验戳初值 null≠记录值，会闪现（终审 3-2） */}
      {!loading && !locked && staleExportHint && (
        <div className="wb-alert wb-alert--warning flex items-center gap-2 !text-sm">
          评分标准在导出采购文件后已有变更——请重新导出采购文件并更新盖章版，确保文件内评分表与评标标准一致。
        </div>
      )}

      {variant === 'standalone' ? (
        <div className="neu-table-card p-6">
          <div className="mb-4">
            <h3 className="text-base font-bold text-[var(--foreground)]">评分项</h3>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              资格审查 / 响应性为通过性审查（满分 0）；商务 / 技术 / 价格为打分项。
            </p>
          </div>
          {/* 构成总览（2026-12-02 分组重设计）：配比条+通过性标记+打分合计（原工具行活合计移入）。
              embedded 变体由外层 space-y-4 控距，此wrapper 只补 standalone 卡内间距 */}
          {items.length > 0 && (
            <div className="mb-4">
              <ScoringOverviewBar
                items={items}
                scoredTotal={scoredTotal}
                sumOk={sumOk}
                gateWarnText={gateWarnText}
                pointsIncompleteCount={pointsIncompleteCount}
              />
            </div>
          )}
          {toolbar}
          {tableBlock}
        </div>
      ) : (
        <>
          {items.length > 0 && (
            <ScoringOverviewBar
              items={items}
              scoredTotal={scoredTotal}
              sumOk={sumOk}
              gateWarnText={gateWarnText}
              pointsIncompleteCount={pointsIncompleteCount}
            />
          )}
          {toolbar}
          {tableBlock}
        </>
      )}

      {/* 删除确认弹窗 */}
      <Modal
        open={!!deleteConfirm}
        onClose={() => setDeleteConfirm(null)}
        title="确认删除"
        size="sm"
        footer={
          <>
            <button onClick={() => setDeleteConfirm(null)} className="neu-btn-soft">
              取消
            </button>
            <button
              onClick={confirmDelete}
              className="neu-btn-primary is-danger !h-[38px] !text-xs"
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-sm text-[var(--muted-foreground)]">
          确定要删除评分项「{deleteConfirm?.name}」吗？此操作不可撤销。
        </p>
      </Modal>

      {/* AI 生成结果预览确认（一体化 spec §5「预览确认后写入」）；写入中不可关 */}
      {aiSnapshot && (
        <ScoringAiPreviewDialog
          snapshot={aiSnapshot}
          applying={aiGenerating}
          onConfirm={handleAiConfirm}
          onClose={() => { if (!aiGenerating) setAiSnapshot(null); }}
        />
      )}

      {bpId && (
        <SaveTemplateDialog
          open={showSaveTpl}
          onClose={() => setShowSaveTpl(false)}
          projectId={bpId}
          procurementMethod={tplDims.procurementMethod}
          projectCategory={tplDims.projectCategory}
        />
      )}
      {/* 模板库：live 绑定 BP 走 bid API；local（全局台草稿）无 BP——标准模板/删除隐藏，
          「应用」经 onApplyLocal 用模板载荷合入草稿（Task 11 local 侧） */}
      {(bpId || c.localPointOps) && (
        <TemplateLibraryDialog
          open={showLib}
          onClose={() => setShowLib(false)}
          projectId={bpId ?? undefined}
          locked={locked}
          procurementMethod={bpId ? tplDims.procurementMethod : undefined}
          projectCategory={bpId ? tplDims.projectCategory : undefined}
          onChanged={c.applyTemplateResult}
          onApplyLocal={c.localPointOps ? handleApplyTemplateLocal : undefined}
        />
      )}
      {bulkGroups && bpId && (
        <BulkExtractReviewDialog
          open
          groups={bulkGroups}
          locked={locked}
          sourceLabel={sourceLabel}
          onClose={() => c.closeBulkReview()}
          onImport={c.handleBulkImport}
        />
      )}

      {/* 提取源选择（用户裁定 2026-09-26）：「采购文件」步骤多文件时询问提取哪一个；
          2026-09-27 起一键与逐项共用——逐项唤起时选定落定挂起 Promise、取消返回 null */}
      {showSourcePicker && (
        <ExtractSourcePickerDialog
          open
          candidates={tenderCandidates ?? []}
          onClose={() => c.closeSourcePicker()}
          onPick={(attachmentId, fileName) => c.pickSource({ attachmentId, fileName })}
        />
      )}
    </div>
  );
}
