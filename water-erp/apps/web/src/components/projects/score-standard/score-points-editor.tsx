'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Plus, Trash2, GripVertical, Sparkles, X, Link2, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import {
  createScorePoint,
  updateScorePoint,
  deleteScorePoint,
  extractScorePoints,
  batchCreateScorePoints,
  updateLinkedRequirements,
  getTenderRequirements,
  type BidScorePoint,
  type BidScoreItem,
  type ScorePointSuggestion,
} from '@/lib/api/bid';
import { Modal } from '@/components/workbench';
import { SuggestionRow } from './suggestion-row';
import type { LocalPointOps } from './use-score-standard';
import { userFacingMessage } from '@water-erp/client';

// Phase 1：条款类别标签（与 requirement-matcher 的 category 一致）
const REQ_CAT_LABEL: Record<string, string> = { qualification: '资格', technical: '技术', commercial: '商务' };

/** 客观/主观色调胶囊（2026-09-28 P2 cgzxui 迁移：blue-50/amber-50 → token color-mix） */
const objPillCls = (objective: boolean) =>
  `shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
    objective
      ? 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent-strong)]'
      : 'bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] text-[var(--danger)]'
  }`;

interface Props {
  /** BidProject id（live 模式必传）；local 模式不传——AI 补充建议 / 关联招标条款两按钮随之隐藏 */
  projectId?: string;
  /** 隐藏「关联条款」入口（2026-12-04 用户裁定：条款映射归评标前准备——条款数据公告发布后
   *  经 AI 提取才存在，编写域（tender-write 03 面板/完成向导）显示空入口是本末倒置的误导；
   *  项目管理评分面板（评标前准备阵地）不传，保留入口） */
  hideClauseLinks?: boolean;
  item: BidScoreItem;
  points: BidScorePoint[];
  onChanged: () => void; // 增删改后通知父组件刷新（local 模式不调用：父级经 onChange 回写草稿即重渲染）
  locked?: boolean; // 项目已进 OPENING/EVALUATING/ARCHIVED 时禁用修改（校验标记不锁编辑，锁编辑的是阶段闸）
  /** 提取源（2026-09-26）：完成向导=正式盖章版（isOfficial）。2026-12-07 用户裁定：AI 入口
   *  不弹文件选择窗——未传时不传 id，后端自动取该轮最新的 03「采购文件」附件（多版本取最新） */
  extractSource?: { attachmentId: string; fileName: string; isOfficial?: boolean } | null;
  /** 编写中的草稿上下文（2026-12-07 用户裁定融合）：逐项「AI 补充建议」以编写内容为主——
   *  有可读采购文件则读文件综合生成，无文件仅按编写内容与评分项信息生成 */
  aiContext?: { documentType: string; projectName?: string; procurementDemand?: string };
  /** local 模式写操作面（一体化 spec Task 7）：提供时增删改全部走它（带 item.id 前参），
   *  不走 bid API——与 projectId 二选一，由挂载方保证其一存在 */
  pointOps?: LocalPointOps;
  /** 行级「新增得分点」聚焦信号（2026-12-08 用户裁定）：变化即把焦点落进新增表单的
   *  「得分点名称」输入框——0/缺省不动 */
  addFocusSeq?: number;
}

/**
 * 得分点子面板（2026-09-28 P2 cgzxui 迁移）：原纯白行/描边按钮/深色蒙层手搓弹窗
 * 全部收编——行=半透白凸面、按钮=neu-btn-xs、输入=workbench-input 紧凑变体、
 * 两弹窗=workbench Modal（token 蒙层+focus trap+Esc；z-[600] 盖过 z-[500] 评分面板）。
 */
export function ScorePointsEditor({ projectId, hideClauseLinks, item, points, onChanged, locked, extractSource, aiContext, pointOps, addFocusSeq }: Props) {
  const isPassFail = item.category === 'QUALIFICATION' || item.category === 'RESPONSIVE';
  const isPrice = item.category === 'PRICE'; // 价格分按公式计算,不提取得分点
  const [draft, setDraft] = useState({ name: '', fullScore: 0, evidenceHint: '', remark: '', objective: true });
  const [busy, setBusy] = useState(false);
  // 行级「新增得分点」聚焦（2026-12-08）：信号变化即展开新增表单并聚焦名称输入框（面板随
  // 展开挂载，首挂即收到信号同样触发）。表单不常驻（2026-12-08 用户裁定：点开评分项只看
  // 已有得分点，只有点「新增得分点」才出现填写项）
  const [showAddForm, setShowAddForm] = useState(false);
  const addNameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (addFocusSeq) setShowAddForm(true);
  }, [addFocusSeq]);
  useEffect(() => {
    if (showAddForm && addFocusSeq) addNameRef.current?.focus();
  }, [showAddForm, addFocusSeq]);
  const resetDraft = () => setDraft({ name: '', fullScore: 0, evidenceHint: '', remark: '', objective: true });
  const [extracting, setExtracting] = useState(false);
  const [suggestions, setSuggestions] = useState<(ScorePointSuggestion & { selected: boolean })[] | null>(null);
  const [extractError, setExtractError] = useState<string | null>(null);

  // 写路径分派（一体化 spec Task 7）：pointOps 存在走 local（带 item.id 前参），否则走 bid API。
  // live 分支的 projectId 由挂载方保证（视图仅在有写路径时展开本面板），此处非空断言只为类型收窄
  const doCreate = (data: Parameters<LocalPointOps['create']>[1]) =>
    pointOps ? pointOps.create(item.id, data) : createScorePoint(projectId!, item.id, data);
  const doUpdate = (pid: string, data: Parameters<LocalPointOps['update']>[2]) =>
    pointOps ? pointOps.update(item.id, pid, data) : updateScorePoint(projectId!, item.id, pid, data);
  const doRemove = (pid: string) =>
    pointOps ? pointOps.remove(item.id, pid) : deleteScorePoint(projectId!, item.id, pid);
  // local 模式父级经 onChange 回写草稿即重渲染，无需再通知刷新
  const notifyChanged = () => { if (!pointOps) onChanged(); };

  // ── 本地得分点状态：增删改立即更新，避免父组件 reload 导致 DOM 重建 + 滚动跳顶 ──
  const [localPoints, setLocalPoints] = useState<BidScorePoint[]>(() => points);
  const localIdsRef = useRef('');
  useEffect(() => { localIdsRef.current = localPoints.map((p) => p.id).sort().join(','); }, [localPoints]);
  useEffect(() => {
    const propIds = points.map((p) => p.id).sort().join(',');
    if (propIds !== localIdsRef.current) setLocalPoints(points);
  }, [points]);

  const total = localPoints.reduce((s, p) => s + Number(p.fullScore), 0);
  const max = Number(item.maxScore);

  // ── 得分点行内编辑（2026-09-27 用户裁定：已配得分点可改名称/评审要点；2026-12-07 增备注）──
  const [editingPoint, setEditingPoint] = useState<{ id: string; name: string; evidenceHint: string; remark: string } | null>(null);
  async function savePointEdit() {
    if (!editingPoint) return;
    const name = editingPoint.name.trim();
    if (!name) { toast.error('得分点名称不能为空'); return; }
    const evidenceHint = editingPoint.evidenceHint.trim();
    const remark = editingPoint.remark.trim();
    try {
      await doUpdate(editingPoint.id, { name, evidenceHint, remark });
      setLocalPoints((prev) => prev.map((x) => (x.id === editingPoint.id ? { ...x, name, evidenceHint, remark } : x)));
      setEditingPoint(null);
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 读 e?.message 回退提示
    } catch (e: any) {
      toast.error(userFacingMessage(e, '保存得分点失败，请重试'));
    }
  }

  async function handleExtract() {
    if (!projectId) return; // local 模式按钮已隐藏，守卫只为类型收窄
    setExtracting(true);
    setExtractError(null);
    // 取源（2026-12-07 用户裁定：AI 入口不弹文件选择窗）——显式 extractSource（完成向导
    // 盖章版指针）用之；否则不传 id，后端自动取该轮最新 03 附件（多版本取最新）；无文件
    // 仅按编写内容与评分项信息生成
    const controller = new AbortController();
    // 后端可能读文件（自动取源也可能命中扫描件 OCR 分钟级）——统一 300s 空闲上限
    const timer = setTimeout(() => controller.abort(), 300_000);
    try {
      const list = await extractScorePoints(projectId, item.id, {
        sourceAttachmentId: extractSource?.attachmentId,
        context: aiContext ? { projectName: aiContext.projectName, procurementDemand: aiContext.procurementDemand } : undefined,
        signal: controller.signal,
      });
      // E3: 按 confidence 降序,重复项默认不选
      const sorted = [...list].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
      setSuggestions(sorted.map((s) => ({ ...s, selected: !s.duplicate })));
      if (list.length === 0) {
        setExtractError('AI 未生成得分点建议。');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 读 e?.name 判 AbortError + e?.message 回退
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        setExtractError('AI 生成超时（300 秒）：采购文件为扫描件时识别较慢，请稍后重试');
      } else {
        setExtractError(userFacingMessage(e, 'AI 生成暂时不可用，请稍后重试或手动添加。'));
      }
    } finally {
      clearTimeout(timer);
      setExtracting(false);
    }
  }

  async function handleImportSelected() {
    if (!projectId) return; // 同上：仅 live 有提取建议弹窗
    const picked = (suggestions ?? []).filter((s) => s.selected);
    if (picked.length === 0) { setSuggestions(null); return; }
    try {
      await batchCreateScorePoints(projectId, item.id, picked);
      setSuggestions(null);
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 读 e?.message 回退提示
    } catch (e: any) {
      toast.error(userFacingMessage(e, '导入失败，请重试'));
    }
  }

  async function add() {
    if (!draft.name.trim()) return;
    // 前端预检（2026-09-28）：合计将超大类满分直接 toast 拦下——此前裸 try/finally 无 catch，
    // ApiError 冒成未处理拒绝弹 Next.js dev 错误浮层（用户实测 20.5 > 20 即此路径）
    const nextTotal = total + (isPassFail ? 0 : Number(draft.fullScore));
    if (!isPassFail && nextTotal > max) {
      toast.error(`得分点满分合计 ${nextTotal} 将超过大类满分 ${max}，请调整后再添加`);
      return;
    }
    setBusy(true);
    try {
      const created = await doCreate({
        name: draft.name.trim(),
        fullScore: isPassFail ? 0 : Number(draft.fullScore),
        evidenceHint: draft.evidenceHint.trim() || undefined,
        remark: draft.remark.trim() || undefined,
        objective: draft.objective,
      });
      setLocalPoints((prev) => [...prev, created]);
      setDraft({ name: '', fullScore: 0, evidenceHint: '', remark: '', objective: true });
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 读 e?.message 回退提示
    } catch (e: any) {
      toast.error(userFacingMessage(e, '添加得分点失败，请重试'));
    } finally {
      setBusy(false);
    }
  }

  async function toggleObjective(p: BidScorePoint) {
    setLocalPoints((prev) => prev.map((x) => (x.id === p.id ? { ...x, objective: !p.objective } : x)));
    try {
      await doUpdate(p.id, { objective: !p.objective });
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 失败回滚乐观更新
    } catch (e: any) {
      setLocalPoints((prev) => prev.map((x) => (x.id === p.id ? { ...x, objective: p.objective } : x)));
      toast.error(userFacingMessage(e, '切换客观/主观失败，请重试'));
    }
  }

  async function remove(p: BidScorePoint) {
    setLocalPoints((prev) => prev.filter((x) => x.id !== p.id));
    try {
      await doRemove(p.id);
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 失败回滚乐观更新
    } catch (e: any) {
      setLocalPoints((prev) => [...prev, p]);
      toast.error(userFacingMessage(e, '删除得分点失败，请重试'));
    }
  }

  async function editFullScore(p: BidScorePoint, v: number, input: HTMLInputElement) {
    // uncontrolled 输入被拒时命令式还原显值（state 回滚同值不会触发重渲染）
    const revertInput = () => { input.value = String(Number(p.fullScore)); };
    // 前端预检：本项新值 + 其余项合计不得超过大类满分（与后端 assertPointsSumWithinMax 同口径）
    const others = total - Number(p.fullScore);
    if (!isPassFail && others + v > max) {
      toast.error(`得分点满分合计 ${others + v} 将超过大类满分 ${max}`);
      revertInput();
      return;
    }
    setLocalPoints((prev) => prev.map((x) => (x.id === p.id ? { ...x, fullScore: String(v) } : x)));
    try {
      await doUpdate(p.id, { fullScore: v });
      notifyChanged();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 失败回滚乐观更新+输入显值
    } catch (e: any) {
      setLocalPoints((prev) => prev.map((x) => (x.id === p.id ? { ...x, fullScore: p.fullScore } : x)));
      revertInput();
      toast.error(userFacingMessage(e, '修改得分点满分失败，请重试'));
    }
  }

  // ── Phase 1：得分点↔招标条款映射（独立于发布锁；lazy-load 条款列表）──
  const [linkingPoint, setLinkingPoint] = useState<BidScorePoint | null>(null);
  const [requirements, setRequirements] = useState<Array<{ requirementId: string; category: string; tenderContent: string; isStarred: boolean }> | null>(null);
  const [requirementsLoading, setRequirementsLoading] = useState(false);
  const [linkDraft, setLinkDraft] = useState<Record<string, boolean>>({});

  async function openLinks(p: BidScorePoint) {
    if (!projectId) return; // local 模式按钮已隐藏，守卫只为类型收窄
    setLinkingPoint(p);
    const init: Record<string, boolean> = {};
    (p.linkedRequirementIds ?? []).forEach((id) => { init[id] = true; });
    setLinkDraft(init);
    if (requirements === null) {
      setRequirementsLoading(true);
      try {
        setRequirements(await getTenderRequirements(projectId));
      } catch {
        setRequirements([]);
        toast.error('加载招标条款失败');
      } finally {
        setRequirementsLoading(false);
      }
    }
  }

  async function saveLinks() {
    if (!linkingPoint || !projectId) return;
    const ids = Object.keys(linkDraft).filter((k) => linkDraft[k]);
    const prevLinked = linkingPoint.linkedRequirementIds ?? [];
    // 乐观更新本地 + 反映 count 徽标
    setLocalPoints((prev) => prev.map((x) => (x.id === linkingPoint.id ? { ...x, linkedRequirementIds: ids } : x)));
    setLinkingPoint(null);
    if (ids.length === prevLinked.length && ids.every((id) => prevLinked.includes(id))) return; // 无变化
    try {
      await updateLinkedRequirements(projectId, item.id, linkingPoint.id, ids);
      notifyChanged();
      toast.success(`已关联 ${ids.length} 条招标条款`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 读 e?.message 回退提示
    } catch (e: any) {
      setLocalPoints((prev) => prev.map((x) => (x.id === linkingPoint.id ? { ...x, linkedRequirementIds: prevLinked } : x)));
      toast.error(userFacingMessage(e, '保存映射失败'));
    }
  }

  return (
    // 内凹井（P2 迁移：外侧框线撤销——层次感改由井影+半透底表达）
    <div className="mt-2 rounded-xl bg-[oklch(0.972_0.01_258_/_0.55)] p-3 shadow-[inset_1px_1px_3px_oklch(0.55_0.03_258_/_0.09),inset_-1px_-1px_2px_oklch(1_0_0_/_0.5)]">
      {/* 合计提示 + AI 提取按钮（2026-09-28 终版：可 AI 提取才显示按钮；价格项不支持——
          按钮与文案均不出现，分配引导交给井头活合计「X / 满分 Y · 差额」行） */}
      <div className="mb-2 flex items-center justify-between gap-2">
        {!isPassFail ? (
          <div className="text-xs text-[var(--muted-foreground)]">
            得分点满分合计{' '}
            <span className={`font-mono font-semibold ${total > max ? 'text-[var(--danger)]' : 'text-[var(--foreground)]'}`}>{total}</span> / 大类满分 {max}
            {total > max && <span className="ml-1 text-[var(--danger)]">（已超出大类满分）</span>}
            {total < max && (
              <span className="ml-1 text-[var(--danger)]">差额 {max - total} 未分配</span>
            )}
          </div>
        ) : <span />}
        <div className="flex items-center gap-2">
        {/* 逐项「AI 补充建议」（2026-12-07 用户裁定融合）：编写内容为主、有采购文件则读文件综合
            生成——无文件也可用（按编写内容与评分项信息生成），价格项同样开放（2026-09-28 E5：
            得分点名称/评审要点仍需 AI 代拟，计分方式与此无关）；local 模式（无 projectId）不出现 */}
          {!locked && !!projectId && (
          <button
            onClick={handleExtract}
            disabled={extracting}
            className="neu-btn-xs gap-1.5 is-info"
            title="AI 生成得分点建议"
          >
            <Sparkles size={13} /> {extracting ? '生成中…' : 'AI 补充建议'}
          </button>
          )}
          {extractError && <span className="text-xs text-[var(--danger)]">{extractError}</span>}
        </div>
      </div>

      {/* 已有得分点列表——名称与分数同一行、评审要点/备注换行整行完整显示（2026-12-07 用户裁定，
          推翻 2026-09-27 单行双列 1:1.8 布局：要点字数可能较多，truncate 截断看不全） */}
      <div className="space-y-1">
        {localPoints.map((p, idx) => {
          const isEditing = editingPoint?.id === p.id;
          return (
            <div key={p.id} className="flex gap-2 rounded-[10px] bg-[oklch(1_0_0_/_0.62)] px-2.5 py-1.5 text-sm">
              <div className="flex shrink-0 items-start gap-1 pt-0.5">
                <GripVertical size={14} className="text-[var(--muted-foreground)]/60" />
                <span className="w-6 text-right text-[var(--muted-foreground)]">{idx + 1}.</span>
              </div>
              <div className="min-w-0 flex-1">
              {isEditing ? (
                /* 编辑态：名称行 + 评审要点行 + 备注行（与展示态同构）——✓/✕ 与主表行内编辑同款 */
                <>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={editingPoint!.name}
                      onChange={(e) => setEditingPoint((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                      className="workbench-input min-w-0 flex-1 !h-8 !px-2 !text-xs"
                      placeholder="得分点名称"
                      autoFocus
                      onKeyDown={(e) => { if (e.key === 'Enter') void savePointEdit(); if (e.key === 'Escape') setEditingPoint(null); }}
                    />
                    <button onClick={() => void savePointEdit()} disabled={!editingPoint!.name.trim()} className="neu-btn-xs is-success shrink-0" title="保存">
                      <Check size={15} strokeWidth={1.8} />
                    </button>
                    <button onClick={() => setEditingPoint(null)} className="neu-btn-xs shrink-0" title="取消">
                      <X size={15} strokeWidth={1.8} />
                    </button>
                  </div>
                  <input
                    type="text"
                    value={editingPoint!.evidenceHint}
                    onChange={(e) => setEditingPoint((prev) => (prev ? { ...prev, evidenceHint: e.target.value } : prev))}
                    className="workbench-input mt-1 w-full min-w-0 !h-8 !px-2 !text-xs"
                    placeholder="评审要点（可选）"
                    onKeyDown={(e) => { if (e.key === 'Enter') void savePointEdit(); if (e.key === 'Escape') setEditingPoint(null); }}
                  />
                  <input
                    type="text"
                    value={editingPoint!.remark}
                    onChange={(e) => setEditingPoint((prev) => (prev ? { ...prev, remark: e.target.value } : prev))}
                    className="workbench-input mt-1 w-full min-w-0 !h-8 !px-2 !text-xs"
                    placeholder="备注（可选）"
                    onKeyDown={(e) => { if (e.key === 'Enter') void savePointEdit(); if (e.key === 'Escape') setEditingPoint(null); }}
                  />
                </>
              ) : (
                <>
                  {/* 行 1：名称 + 行内操作与满分（得分点名字和分数同一行——2026-12-07 用户裁定） */}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 text-left font-medium text-[var(--foreground)]">{p.name}</span>
                  {/* 关联招标条款（映射编辑不受发布锁限制；专家端条款核对就地打分/批注的依据）；
                      条款挂在 BidProject 上，local 模式（无 projectId）不出现；编写域挂载传
                      hideClauseLinks（2026-12-04 裁定：映射归评标前准备，条款公告发布后才有） */}
                  {!!projectId && !hideClauseLinks && (
                  <button
                    onClick={() => openLinks(p)}
                    className="neu-btn-xs !h-6 shrink-0 gap-1 !px-1.5 !text-[11px]"
                    title="关联招标条款（专家门户条款核对就地打分/批注依据；可随时修改，不受发布锁限制）" /* copy-lint-allow: 按钮有可见文字「关联条款」，这句只是悬浮补充说明；完整说明在弹窗里可见 */
                  >
                    <Link2 size={12} />
                    {(p.linkedRequirementIds?.length ?? 0) > 0 ? `${p.linkedRequirementIds!.length} 条款` : '关联条款'}
                  </button>
                  )}
                  {/* I-1（终审 2026-11-23）：客观/主观、改满分、删除三控件此前未被 locked 门控
                      （阶段锁时代靠后端 OPENING+ 409 兜底；viewOnly 面板在 DOWNLOAD/SUBMIT 时点
                      后端不设防——「查看」入口一键不可逆删点并作废校验标记）。动作件（编辑/删除）
                      与编辑铅笔同口径隐藏；客观/满分是信息件——锁定态降级静态展示而非消失。 */}
                  {locked ? (
                    <span className={objPillCls(p.objective)} title="客观=专家勾选制；主观=专家直接给分">{p.objective ? '客观' : '主观'}</span>
                  ) : (
                    <button
                      onClick={() => toggleObjective(p)}
                      className={objPillCls(p.objective)}
                      title="客观=专家勾选制；主观=专家直接给分"
                    >
                      {p.objective ? '客观' : '主观'}
                    </button>
                  )}
                  {!isPassFail && (
                    locked ? (
                      <span className="w-[4.5rem] shrink-0 text-right font-mono !text-xs tabular-nums">{Number(p.fullScore)}</span>
                    ) : (
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        defaultValue={Number(p.fullScore)}
                        onBlur={(e) => void editFullScore(p, Number(e.target.value), e.currentTarget)}
                        className="workbench-input !h-7 w-[4.5rem] shrink-0 !px-1.5 !text-xs text-right tabular-nums"
                      />
                    )
                  )}
                  {!locked && (
                    <button
                      onClick={() => setEditingPoint({ id: p.id, name: p.name, evidenceHint: p.evidenceHint ?? '', remark: p.remark ?? '' })}
                      className="neu-btn-xs shrink-0"
                      title="编辑"
                    >
                      <Pencil size={13} strokeWidth={1.5} />
                    </button>
                  )}
                  {!locked && (
                    <button onClick={() => remove(p)} className="neu-btn-xs is-danger shrink-0" title="删除">
                      <Trash2 size={13} strokeWidth={1.5} />
                    </button>
                  )}
                  </div>
                  {/* 行 2：评审要点整行完整显示（长文本换行，不再截断） */}
                  {p.evidenceHint && (
                    <div className="mt-1 break-words whitespace-pre-wrap text-left text-xs leading-relaxed text-[var(--muted-foreground)]">
                      <span className="font-medium">评审要点：</span>
                      {p.evidenceHint}
                    </div>
                  )}
                  {/* 行 3：备注（2026-12-07 新增，非必填——有内容才出行） */}
                  {p.remark && (
                    <div className="mt-0.5 break-words whitespace-pre-wrap text-left text-xs leading-relaxed text-[var(--muted-foreground)]">
                      <span className="font-medium">备注：</span>
                      {p.remark}
                    </div>
                  )}
                </>
              )}
              </div>
            </div>
          );
        })}
        {localPoints.length === 0 && (
          <div className="py-1 text-xs text-[var(--muted-foreground)]">暂无得分点——点击类别栏「新增得分点」添加。</div>
        )}
      </div>

      {/* 新增表单（发布后隐藏；且不常驻——2026-12-08 用户裁定：只有点「新增得分点」才出现，
          收起即清空草稿）——名称+满分同一行、评审要点/备注各自整行（2026-12-07 用户裁定，
          与得分点展示行同构；备注非必填，添加按钮随末行） */}
      {!locked && showAddForm && (
      <div className="mt-2 space-y-1.5 border-t border-[oklch(0.6_0.04_258_/_0.12)] pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={addNameRef}
            type="text"
            placeholder="得分点名称（如：施工组织设计）"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            className="workbench-input min-w-[180px] flex-1 !h-8 !px-2 !text-xs"
          />
          {!isPassFail && (
            <input
              type="number"
              min={0}
              step={0.5}
              placeholder="满分"
              value={draft.fullScore}
              onChange={(e) => setDraft({ ...draft, fullScore: Number(e.target.value) })}
              className="workbench-input w-20 shrink-0 !h-8 !px-2 !text-xs"
            />
          )}
          <button
            onClick={() => setDraft({ ...draft, objective: !draft.objective })}
            className={`${objPillCls(draft.objective)} shrink-0`}
          >
            {draft.objective ? '客观' : '主观'}
          </button>
        </div>
        <input
          type="text"
          placeholder="评审要点（可选）"
          value={draft.evidenceHint}
          onChange={(e) => setDraft({ ...draft, evidenceHint: e.target.value })}
          className="workbench-input w-full min-w-0 !h-8 !px-2 !text-xs"
        />
        <div className="flex items-center gap-2">
          <input
            type="text"
            placeholder="备注（可选）"
            value={draft.remark}
            onChange={(e) => setDraft({ ...draft, remark: e.target.value })}
            className="workbench-input min-w-0 flex-1 !h-8 !px-2 !text-xs"
          />
          <button
            onClick={add}
            disabled={busy || !draft.name.trim()}
            className="neu-btn-xs shrink-0 gap-1.5"
          >
            <Plus size={13} /> 添加
          </button>
          <button
            onClick={() => { setShowAddForm(false); resetDraft(); }}
            className="neu-btn-xs shrink-0"
            title="收起新增表单"
          >
            收起
          </button>
        </div>
      </div>
      )}

      {/* AI 提取建议审核弹窗（E3+E4 增强）——P2 迁移：手搓白底扁平弹窗 → workbench Modal */}
      {suggestions && (
        <Modal
          open
          onClose={() => setSuggestions(null)}
          size="lg"
          title={
            <span className="flex items-center gap-1.5">
              AI 提取得分点建议（来自采购文件） · <span className="font-mono">{suggestions.length}</span> 项
            </span>
          }
          footer={
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--muted-foreground)]">
                已选 {suggestions.filter((s) => s.selected).length}/{suggestions.length} 项
                {suggestions.filter((s) => s.duplicate).length > 0 && ` · ${suggestions.filter((s) => s.duplicate).length} 项疑似重复`}
              </span>
              <div className="flex gap-2">
                <button onClick={() => setSuggestions(null)} className="neu-btn-soft !text-xs">取消</button>
                {!locked && (
                  <button onClick={handleImportSelected} className="neu-btn-primary !h-[38px] !text-xs">
                    导入选中的 {suggestions.filter((s) => s.selected).length} 项
                  </button>
                )}
              </div>
            </div>
          }
        >
          <div className="space-y-1.5">
            {suggestions.map((s, idx) => (
              <SuggestionRow
                key={idx}
                suggestion={s}
                onToggleSelected={() =>
                  setSuggestions((prev) => prev!.map((p, i) => (i === idx ? { ...p, selected: !p.selected } : p)))
                }
                onChange={(patch) =>
                  setSuggestions((prev) => prev!.map((p, i) => (i === idx ? { ...p, ...patch } : p)))
                }
              />
            ))}
          </div>
        </Modal>
      )}

      {/* Phase 1：关联招标条款弹窗——P2 迁移：同上 → workbench Modal（说明段归 description） */}
      {linkingPoint && (
        <Modal
          open
          onClose={() => setLinkingPoint(null)}
          size="lg"
          title={
            <span className="flex items-center gap-1.5">
              关联招标条款 · <span className="font-mono">{linkingPoint.name}</span>
            </span>
          }
          description={
            '勾选与该得分点相关的招标条款。专家门户「条款响应核对」标注异议/存疑时，命中映射的争议会精确关联到该得分点（异议徽章可一键按异议扣分、存疑可插入备注）；未映射的争议按评分大类提示。修改映射不受发布锁限制。'
          }
          footer={
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--muted-foreground)]">已选 {Object.values(linkDraft).filter(Boolean).length} 条</span>
              <div className="flex gap-2">
                <button onClick={() => setLinkingPoint(null)} className="neu-btn-soft !text-xs">取消</button>
                <button onClick={saveLinks} className="neu-btn-primary !h-[38px] !text-xs">保存</button>
              </div>
            </div>
          }
        >
          {requirementsLoading ? (
            <div className="py-10 text-center text-xs text-[var(--muted-foreground)]">加载招标条款…</div>
          ) : (requirements ?? []).length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--muted-foreground)]">未检索到招标条款（可能尚未完成 AI 招标分析，或该项目无条款数据）</div>
          ) : (
            ['qualification', 'technical', 'commercial'].map((c) => {
              const list = (requirements ?? []).filter((r) => r.category === c);
              if (list.length === 0) return null;
              return (
                <div key={c} className="mb-2">
                  <div className="sticky top-0 bg-[var(--background)] py-1 text-xs font-bold text-[var(--foreground)]">
                    {REQ_CAT_LABEL[c] ?? c}（{list.length}）
                  </div>
                  {list.map((r) => (
                    <label key={r.requirementId} className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-[oklch(0.975_0.012_258_/_0.7)]">
                      <input
                        type="checkbox"
                        className="neu-checkbox mt-0.5 shrink-0"
                        checked={!!linkDraft[r.requirementId]}
                        onChange={() => setLinkDraft((prev) => ({ ...prev, [r.requirementId]: !prev[r.requirementId] }))}
                      />
                      <span className="text-[var(--foreground)]">
                        {r.isStarred && <span className="mr-1 font-bold text-[var(--danger)]">★</span>}
                        {r.tenderContent || <span className="text-[var(--muted-foreground)]">（无内容）</span>}
                      </span>
                    </label>
                  ))}
                </div>
              );
            })
          )}
        </Modal>
      )}
    </div>
  );
}
