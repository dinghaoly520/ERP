import {
  PROJECT_STAGE_STATUS_LABELS,
  isPendingSupplementStage,
  type ProjectManagementStage,
  type ProjectWorkflowStageKey,
} from '@/lib/types/project-management';
import { Fragment, useState } from 'react';
import { AlertTriangle, Loader2, Lock, RotateCcw, X } from 'lucide-react';

type ArchiveStepState = 'PENDING' | 'READY' | 'DONE';

// 阶段 → CSS 变量映射，驱动卡片 per-stage 底色 / 节点 / 徽章 / 辉光
const STAGE_ACCENT_VARS: Record<string, string> = {
  procurement_demand: 'var(--stage-demand)',
  initiation: 'var(--stage-initiation)',
  tender_document: 'var(--stage-tender)',
  supplier_invitation: 'var(--stage-supplier)',
  public_announcement: 'var(--stage-announce)',
  expert_selection: 'var(--stage-expert)',
  bid_evaluation: 'var(--stage-evaluation)',
  award_decision: 'var(--stage-award)',
  contract: 'var(--stage-contract)',
  direct_purchase_filing: 'var(--stage-filing)',
};

type TimelineEntryBase = {
  key: string;
  orderLabel: string;
  title: string;
  statusLabel: string;
  summary: string;
  toneClassName: string;
  nodeClassName: string;
  progressLabel: string;
  progressClassName: string;
  accentClassName: string;
};

type SelectableTimelineEntry = TimelineEntryBase & {
  selectable: true;
  stageKey: ProjectWorkflowStageKey;
  round: number;
  /** 阶段唯一编号（<项目编号>-<阶段缩写>-R<轮次>）；存量旧阶段可能为空 */
  stageCode?: string | null;
  isInProgress: boolean;
  isCompleted: boolean;
  /** 待补充（2026-11-09）：被越过的需求/立项 */
  isSupplement?: boolean;
};

type ArchiveTimelineEntry = TimelineEntryBase & {
  selectable: false;
};

type TimelineEntry = SelectableTimelineEntry | ArchiveTimelineEntry;

function getArchiveStepCopy(state: ArchiveStepState) {
  switch (state) {
    case 'DONE':
      return '项目已归档完成';
    case 'READY':
      return '合同已完成，等待执行归档';
    default:
      return '合同完成后解锁';
  }
}

function getArchiveStepStatusLabel(state: ArchiveStepState) {
  switch (state) {
    case 'DONE':
      return '已归档';
    case 'READY':
      return '待归档';
    default:
      return '未解锁';
  }
}

/** 发采购/招标公告的采购方式——重开等回退动作的「公告一致性」警示仅对这些方式有意义；
 *  谈判采购/直接采购不发公告（邀请书替代公告位，2026-11-26 用户实录收紧）。 */
const ANNOUNCEMENT_METHODS = new Set(['公开招标', '邀请招标', '询比采购', '竞价采购']);

// 阶段快捷操作标签
const STAGE_ACTION_LABELS: Record<string, string> = {
  PROCUREMENT_DEMAND: '采购需求编制',
  INITIATION: '项目立项',
  TENDER_DOCUMENT: '采购文件编写',
  SUPPLIER_INVITATION: '供应商邀请',
  PUBLIC_ANNOUNCEMENT: '公告制作与发布',
  EXPERT_SELECTION: '专家抽取',
  BID_EVALUATION: '开标确认',
  AWARD_DECISION: '文件制作',
  CONTRACT: '合同编制',
  DIRECT_PURCHASE_FILING: '备案表编写',
};

export function ProjectStageTimeline({
  stages,
  activeStageKey,
  activeRound,
  onSelect,
  onStageAction,
  showArchiveStep,
  archiveStepState,
  onArchive,
  canArchive,
  onOpenScoreStandard,
  onViewScoreStandard,
  onViewBidConfirm,
  roundHasBidProject,
  onOpenOpeningFields,
  isOpeningFieldsEditable,
  onReopenStage,
  isStageLocked,
  currentRound,
  currentStageKey,
  roundMethods,
}: {
  stages: ProjectManagementStage[];
  activeStageKey: ProjectWorkflowStageKey;
  activeRound: number;
  /** 项目进度指针（currentStage），待补充判定的越过参照；区别于 activeStageKey（用户选中项） */
  currentStageKey?: ProjectWorkflowStageKey | null;
  onSelect: (stageKey: ProjectWorkflowStageKey, round: number) => void;
  onStageAction?: (stageKey: ProjectWorkflowStageKey, round?: number | null) => void;
  showArchiveStep: boolean;
  archiveStepState: ArchiveStepState;
  /** 归档卡内「确认归档」动作（READY 态显示，与阶段卡操作按钮同款设计） */
  onArchive?: () => void;
  canArchive?: boolean;
  /** 03 采购文件步骤的评分标准配置状态（按轮查；undefined=该轮无此步骤或数据未就绪）。
   *  2026-09-24 定稿：03 卡原「采购文件修改」按钮位改为「评分标准」入口，点击弹出评分标准面板。 */
  /** 打开评分标准面板（round=被点 03 行轮次）；仅 03 步骤进行中可开——完成后隐藏，与「采购文件编写」一致（2026-09-28） */
  onOpenScoreStandard?: (round: number) => void;
  /** U1（2026-11-23）：只读查看评分标准——03 步骤已完成卡的「查看评分标准」入口（面板 viewOnly 态：
   *  全部写入口收起、不走 ensure 建链）。完成后 :3005 此前无任何回看途径，重开步骤警告过重。 */
  onViewScoreStandard?: (round: number) => void;
  /** 2026-12-14：03 采购文件前移唱标字段配置入口（首投/开标前可编，锁定/历史轮只读查看） */
  onOpenOpeningFields?: (round: number, viewOnly: boolean) => void;
  /** 判定指定轮次唱标字段当前是否可编辑（决定 03 卡按钮显示「唱标字段」还是「查看唱标字段」） */
  isOpeningFieldsEditable?: (round: number) => boolean;
  /** 旧轮「开标评标」已完成卡的只读回看入口（2026-12-07，spec 2026-12-07-pmi-past-round-bid-confirm-readonly）：
   *  流标再采后历史轮次整体锁定，开标确认面板此前无任何入口可达——对齐 U1「查看评分标准」模式
   *  （面板 viewOnly 态：全区块展示、修改入口收起；不受非创建人只读限制）。仅旧轮已完成卡渲染。 */
  onViewBidConfirm?: (round: number) => void;
  /** U2（2026-11-23）：该轮是否已关联开评标项目（bpRefs 判定）——重开确认弹窗追加
   *  「公告↔采购文件一致性」联动警示。 */
  roundHasBidProject?: (round: number) => boolean;
  /** 重开已完成步骤：目标→进行中，后续→待解锁；由父组件调 API 后刷新。 */
  onReopenStage?: (stageKey: ProjectWorkflowStageKey, round: number) => Promise<void>;
  /** 步骤锁定判定（开标锁定）：true 时「已完成 ↺」退化为静态徽章，禁止重开入口。
   *  round=被判条目自身轮次（2026-11-05：旧轮判定必须按条目轮次而非当前选中轮）。 */
  isStageLocked?: (stageKey: ProjectWorkflowStageKey, round?: number) => boolean;
  /** 当前轮（2026-11-05 用户裁定）：流标重开后除当前轮可回退外，其余轮次全部锁定——
   *  旧轮「已完成 ↺」退化为 🔒 静态徽章、分组头加「已锁定」徽标；查看与附件下载保留。 */
  currentRound?: number;
  /** 轮次 → 采购方式（2026-10-23 流标统一流）：round ≥ 2 与首轮不同时分组头显示方式变更徽标 */
  roundMethods?: Record<number, string>;
}) {
  const entries: TimelineEntry[] = stages.map((stage): SelectableTimelineEntry => {
    const isCompleted = stage.status === 'COMPLETED';
    const isInProgress = stage.status === 'IN_PROGRESS';
    // 待补充（2026-11-09）：被越过的需求/立项未开始，等用户回来补材料
    const isSupplement = !isCompleted && !isInProgress
      && isPendingSupplementStage(stage, { stages, currentStage: currentStageKey ?? null, currentRound });
    // 直接采购 03 更名「谈判文件」（2026-11-18 用户裁定）：显示层覆写——存量项目 DB
    // stageName 仍是「采购文件」，新项目由前后端模板直接建为「谈判文件」
    const isDirectTender = stage.stageKey === 'TENDER_DOCUMENT' && roundMethods?.[stage.round ?? 1] === '直接采购';

    return {
      key: stage.id,
      orderLabel: String(stage.stageOrder).padStart(2, '0'),
      title: isDirectTender ? '谈判文件' : stage.stageName,
      statusLabel: PROJECT_STAGE_STATUS_LABELS[stage.status],
      summary: isCompleted
        ? '当前阶段已完成，可继续补充材料。'
        : isSupplement
          ? '建项时未上传文件，材料待补充。'
          : isInProgress
            ? '当前推进阶段，完成后才会解锁下一步。'
            : '等待上一阶段完成后解锁。',
      toneClassName: isCompleted
        ? 'pm-stage-card--completed'
        : isInProgress
          ? 'pm-stage-card--current'
          : 'pm-stage-card--idle',
      nodeClassName: isCompleted
        ? 'pm-stage-node--completed'
        : isInProgress
          ? 'pm-stage-node--current'
          : 'pm-stage-node--idle',
      selectable: true,
      stageKey: stage.stageKey,
      round: stage.round ?? 1,
      stageCode: stage.stageCode ?? null,
      isInProgress,
      isCompleted,
      isSupplement,
      progressLabel: isCompleted ? '已完成' : isInProgress ? '进行中' : isSupplement ? '待补充' : '待解锁',
      progressClassName: isCompleted
        ? 'pm-stage-progress--completed'
        : isInProgress
          ? 'pm-stage-progress--current'
          : isSupplement
            ? 'pm-stage-progress--supplement'
            : 'pm-stage-progress--idle',
      accentClassName: `pm-stage-accent--${stage.stageKey.toLowerCase()}`,
    };
  });

  if (showArchiveStep) {
    entries.push({
      key: 'archive-step',
      orderLabel: '归',
      title: '归档完成',
      statusLabel: getArchiveStepStatusLabel(archiveStepState),
      summary: getArchiveStepCopy(archiveStepState),
      toneClassName:
        archiveStepState === 'DONE'
          ? 'pm-stage-card--archive-done'
          : 'pm-stage-card--archive-ready',
      nodeClassName:
        archiveStepState === 'DONE'
          ? 'pm-stage-node--completed'
          : 'pm-stage-node--archive',
      selectable: false,
      progressLabel:
        archiveStepState === 'DONE'
          ? '已归档'
          : archiveStepState === 'READY'
            ? '待确认'
            : '未解锁',
      progressClassName:
        archiveStepState === 'DONE'
          ? 'pm-stage-progress--archive-done'
          : 'pm-stage-progress--archive-ready',
      accentClassName: 'pm-stage-accent--archive',
    } satisfies ArchiveTimelineEntry);
  }

  // 分组：采购阶段按 round 分；CONTRACT 跟随其所属轮次，紧跟定标排在右侧
  const groups: { label?: string; items: TimelineEntry[] }[] = [];
  const purchaseEntries = entries.filter((e) => e.selectable);
  const roundMap = new Map<number, TimelineEntry[]>();
  for (const e of purchaseEntries) {
    const r = (e as SelectableTimelineEntry).round;
    if (!roundMap.has(r)) roundMap.set(r, []);
    roundMap.get(r)!.push(e);
  }
  const sortedRounds = [...roundMap.keys()].sort((a, b) => a - b);
  const showRoundLabels = sortedRounds.length > 1;
  for (const r of sortedRounds) {
    groups.push({
      label: showRoundLabels ? (r === 1 ? '首轮采购' : `第 ${r} 轮`) : undefined,
      items: roundMap.get(r)!,
    });
  }
  // 归档卡并入最后一轮组（CONTRACT 右侧、同一行连排），不再单独成行
  const archiveEntry = entries.find((e) => !e.selectable);
  if (archiveEntry) {
    if (groups.length > 0) groups[groups.length - 1].items.push(archiveEntry);
    else groups.push({ items: [archiveEntry] });
  }

  // #11 多轮分组折叠：旧轮默认收起，当前轮展开；round>1 显示"流标重采"
  const maxRound = sortedRounds.length > 0 ? sortedRounds[sortedRounds.length - 1] : 1;
  const [collapsedRounds, setCollapsedRounds] = useState<Set<number>>(
    new Set(sortedRounds.filter((r) => r < maxRound)),
  );

  // 重开已完成步骤：确认对话框状态
  const [reopenTarget, setReopenTarget] = useState<{ key: ProjectWorkflowStageKey; round: number; title: string } | null>(null);
  const [reopening, setReopening] = useState(false);

  const confirmReopen = async () => {
    if (!reopenTarget || !onReopenStage) return;
    setReopening(true);
    try {
      await onReopenStage(reopenTarget.key, reopenTarget.round);
      setReopenTarget(null);
    } finally {
      setReopening(false);
    }
  };

  return (
    <div className="pm-stage-rail px-1 py-1 sm:px-2">
      {groups.map((group, gi) => (
        <Fragment key={gi}>
          {group.label && (() => {
            const round = (group.items[0] as any).round as number;
            const collapsed = collapsedRounds.has(round);
            return (
              <button
                type="button"
                onClick={() => setCollapsedRounds(prev => {
                  const next = new Set(prev);
                  collapsed ? next.delete(round) : next.add(round);
                  return next;
                })}
                className="flex items-center justify-center gap-2 py-2 text-[10px] font-extrabold uppercase tracking-[0.18em] text-[var(--muted-foreground)] w-full cursor-pointer hover:text-[var(--foreground)] transition-colors"
              >
                <span className="inline-flex items-center gap-1.5 rounded-full border px-3 py-0.5" style={{ borderColor: 'oklch(0.6 0.04 258 / 0.18)' }}>
                  {group.label}
                  {round > 1 && (
                    <span className="inline-flex items-center rounded-full px-1.5 py-0 text-[9px] font-bold" style={{ background: 'color-mix(in oklch, var(--warning) 14%, transparent)', color: 'var(--warning)' }}>
                      流标重采
                    </span>
                  )}
                  {currentRound != null && round < currentRound && (
                    <span className="inline-flex items-center rounded-full px-1.5 py-0 text-[9px] font-bold" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 12%, transparent)', color: 'var(--muted-foreground)' }} title="除当前轮可回退外，该轮次已全部锁定，仅供查看">
                      已锁定
                    </span>
                  )}
                  {roundMethods && round > 1 && roundMethods[round] && roundMethods[1] && roundMethods[round] !== roundMethods[1] && (
                    <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[9px] font-bold" style={{ background: 'color-mix(in oklch, var(--accent) 14%, transparent)', color: 'var(--accent)' }}>
                      方式：{roundMethods[round]}（原 {roundMethods[1]}）
                    </span>
                  )}
                </span>
                <span className="text-[9px]">{collapsed ? '▶' : '▼'}</span>
              </button>
            );
          })()}
          <div className="pm-stage-track" hidden={group.label && ((group.items as any)[0] as any)?.round > 0 ? collapsedRounds.has(((group.items as any)[0] as any)?.round) : undefined}>
            {group.items.map((entry, index) => {
              const isLastEntry = index === group.items.length - 1;
              const segmentClassName = [
                'pm-stage-track__segment',
                !isLastEntry ? 'pm-stage-track__segment--linked' : '',
              ]
                .filter(Boolean)
                .join(' ');

              if (entry.selectable) {
                const isSelected = entry.stageKey === activeStageKey && entry.round === activeRound;
                const stageKey = entry.stageKey;
                const actionLabel = STAGE_ACTION_LABELS[stageKey];
                // 直接采购 03（谈判文件，2026-11-18 用户裁定）：无采购文件编写/评分标准入口——
                // 文件直接上传，完成走综合分析确认弹窗
                const isDirectTender = stageKey === 'TENDER_DOCUMENT' && roundMethods?.[entry.round] === '直接采购';

                return (
                  <div key={entry.key} className={segmentClassName}>
                    <button
                      type="button"
                      onClick={() => {
                        // 2026-11-16 用户裁定：卡片主体仅选中切换右侧详情；
                        // 进入对应操作页面只走卡内按钮（此前进行中卡主体直开面板的增强撤销）
                        onSelect(stageKey, entry.round);
                      }}
                      data-selected={isSelected}
                      className={[
                        'pm-stage-card interactive-surface group relative flex min-h-[172px] min-w-0 flex-1 flex-col rounded-[28px] px-4 py-4 text-left',
                        entry.toneClassName,
                      ].join(' ')}
                      style={{ '--card-accent': STAGE_ACCENT_VARS[stageKey] ?? 'var(--accent)' } as React.CSSProperties}
                    >
                      <span aria-hidden="true" className="pm-stage-card__flow" />

                      <div className="flex items-start justify-between gap-3">
                        <span
                          className={[
                            'pm-stage-node flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-sm font-semibold',
                            entry.nodeClassName,
                          ].join(' ')}
                          style={{ '--card-accent': STAGE_ACCENT_VARS[stageKey] ?? 'var(--accent)' } as React.CSSProperties}
                        >
                          {entry.orderLabel}
                        </span>
                        <div className="flex min-w-0 flex-col items-end gap-2 text-right">
                          {entry.isCompleted && !isSelected && currentRound != null && entry.round < currentRound ? (
                            /* 旧轮锁定（2026-11-05 用户裁定）：流标重开后历史轮次仅供查看，回退入口撤除 */
                            <span
                              className="pm-stage-progress pm-stage-progress--completed cursor-not-allowed opacity-70"
                              title="该步骤属已完成的历史轮次，仅供查看"
                            >
                              已完成 <Lock size={11} className="inline" />
                            </span>
                          ) : entry.isCompleted && !isSelected && onReopenStage && !isStageLocked?.(stageKey, entry.round) ? (
                            /* 已完成徽章 → 可点击重开（卡片是 button，内层用 span role=button 避免嵌套 button 的 hydration 错误） */
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(e) => { e.stopPropagation(); setReopenTarget({ key: stageKey, round: entry.round, title: entry.title }); }}
                              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); setReopenTarget({ key: stageKey, round: entry.round, title: entry.title }); } }}
                              title="点击可将该步骤重新设置为进行中"
                              className={['pm-stage-progress pm-stage-progress--completed', 'cursor-pointer hover:brightness-95 active:scale-95 transition-all'].join(' ')}
                            >
                              已完成 ↺
                            </span>
                          ) : entry.isCompleted && !isSelected && isStageLocked?.(stageKey, entry.round) ? (
                            /* 开标锁定（2026-09-24）：按时开标后前置步骤冻结——重开入口撤除，静态徽章留痕 */
                            <span
                              className="pm-stage-progress pm-stage-progress--completed cursor-not-allowed opacity-70"
                              title="开标已确认，前置步骤已锁定不可重开"
                            >
                              已完成 <Lock size={11} className="inline" />
                            </span>
                          ) : (
                            <span
                              className={['pm-stage-progress', isSelected ? 'pm-stage-progress--selected' : entry.progressClassName].join(' ')}
                              style={isSelected ? { background: 'oklch(0.78 0.122 83)', color: 'white' } : undefined}
                            >
                              {isSelected ? '当前选择' : entry.progressLabel}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* 行允许换行、标题列以内容宽度为基准（2026-12-15）：卡片窄（六列网格在 1600px 以下每张不足 170px）
                          时操作按钮整列落到标题下方，标题不再被挤成两行/竖排；放得下（如 1920px）仍与按钮同行 */}
                      <div className="mt-4 flex flex-1 flex-wrap items-start gap-x-3 gap-y-2">
                        <div className="min-w-0 grow basis-max">
                          <div className={['pm-stage-card__title text-[13px] font-medium leading-5', entry.accentClassName].join(' ')}>
                            {entry.title}
                          </div>
                          {entry.stageCode && (
                            <div className="mt-0.5 font-mono text-[9px] tabular-nums text-[color:var(--muted-foreground)] opacity-80" title="阶段唯一编号">
                              {entry.stageCode}
                            </div>
                          )}
                          <div className="mt-1.5 text-[10px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)] opacity-70">
                            {entry.statusLabel}
                          </div>
                        </div>
                        {/* items-stretch（2026-09-26 用户裁定）：列内操作按钮等宽（如 03 卡「采购文件编写/评分标准」），
                            按钮自身 justify-content:center → 文字居中；单按钮卡无副作用（容器宽=内容宽） */}
                        <div className="flex flex-col items-stretch gap-1.5">
                          {/* 步骤操作按钮仅对"进行中"步骤开放（2026-09-09 拍板）——
                              仅选中/聚焦（activeStageKey）不再显示按钮；选中卡只切换右侧详情面板 */}
                          {actionLabel && onStageAction && !isDirectTender && entry.isInProgress && entry.stageKey !== 'PROCUREMENT_DEMAND' && entry.stageKey !== 'INITIATION' && (
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(e) => { e.stopPropagation(); onStageAction(stageKey, entry.round); }}
                              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onStageAction(stageKey, entry.round); } }}
                              className="pm-stage-action-btn shrink-0"
                            >
                              {actionLabel}
                            </span>
                          )}
                          {/* 评分标准入口（2026-09-24 定稿：原「采购文件修改」按钮位）——
                              点击弹出评分标准面板。显隐与「采购文件编写」一致（2026-09-28 裁定）：
                              仅进行中显示，标记完成后自动隐藏（重开步骤可再入） */}
                          {stageKey === 'TENDER_DOCUMENT' && !isDirectTender && entry.isInProgress && onOpenScoreStandard && (
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(e) => { e.stopPropagation(); onOpenScoreStandard(entry.round); }}
                              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onOpenScoreStandard(entry.round); } }}
                              className="pm-stage-action-btn shrink-0"
                            >
                              评分标准
                            </span>
                          )}
                          {/* U1（2026-11-23）：已完成卡的只读回看入口——完成后的「想看不能看」
                              只能靠重开步骤（警告「后续步骤全部重置」过重）或去 :3007 现场端。 */}
                          {stageKey === 'TENDER_DOCUMENT' && !isDirectTender && entry.isCompleted && onViewScoreStandard && (
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(e) => { e.stopPropagation(); onViewScoreStandard(entry.round); }}
                              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onViewScoreStandard(entry.round); } }}
                              className="pm-stage-action-btn shrink-0"
                              title="只读查看本轮评分标准与评标办法"
                            >
                              查看评分标准
                            </span>
                          )}
                          {/* 2026-12-14：唱标字段配置前移入口——03 阶段即配置附加唱标项，
                              供应商投递时加密填报；首位供应商提交投标或开标开始后转为只读查看 */}
                          {stageKey === 'TENDER_DOCUMENT' && !isDirectTender && (entry.isInProgress || entry.isCompleted) && onOpenOpeningFields && (() => {
                            const editable = isOpeningFieldsEditable ? isOpeningFieldsEditable(entry.round) : entry.isInProgress;
                            return (
                              <span
                                role="button"
                                tabIndex={0}
                                onClick={(e) => { e.stopPropagation(); onOpenOpeningFields(entry.round, !editable); }}
                                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onOpenOpeningFields(entry.round, !editable); } }}
                                className="pm-stage-action-btn shrink-0"
                                title={editable ? '配置本项目开标唱标字段' : '查看本轮唱标字段配置'}
                              >
                                {editable ? '唱标字段' : '查看唱标字段'}
                              </span>
                            );
                          })()}
                          {/* 旧轮开标评标只读回看（2026-12-07）：流标再采后旧轮整体锁定，开标确认
                              面板此前零入口——旧轮已完成卡给出只读查看入口（viewOnly 态）。 */}
                          {stageKey === 'BID_EVALUATION' && entry.isCompleted && currentRound != null && entry.round < currentRound && onViewBidConfirm && (
                            <span
                              role="button"
                              tabIndex={0}
                              onClick={(e) => { e.stopPropagation(); onViewBidConfirm(entry.round); }}
                              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onViewBidConfirm(entry.round); } }}
                              className="pm-stage-action-btn shrink-0"
                            >
                              查看开标确认
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="mt-3 text-xs leading-6 text-[color:var(--muted-foreground)] sm:text-xs">
                        {entry.summary}
                      </div>
                    </button>
                  </div>
                );
              }

              return (
                <div key={entry.key} className={segmentClassName}>
                  <button
                    type="button"
                    data-archive-state={archiveStepState}
                    onClick={(e) => e.preventDefault()}
                    className={[
                      'pm-stage-card group relative flex min-h-[172px] min-w-0 flex-1 cursor-default flex-col rounded-[28px] px-4 py-4 text-left',
                      entry.toneClassName,
                    ].join(' ')}
                  >
                    <span
                      aria-hidden="true"
                      className={['pm-stage-card__flow', 'pm-stage-card__flow--archive'].join(' ')}
                    />
                    <div className="flex items-start justify-between gap-3">
                      <span
                        className={[
                          'pm-stage-node flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-sm font-semibold',
                          entry.nodeClassName,
                        ].join(' ')}
                      >
                        {entry.orderLabel}
                      </span>
                      <div className="flex min-w-0 flex-col items-end gap-2 text-right">
                        <span className={['pm-stage-progress', entry.progressClassName].join(' ')}>
                          {entry.progressLabel}
                        </span>
                      </div>
                    </div>

                    <div className="mt-4 flex-1">
                      <div className={['pm-stage-card__title text-[13px] font-medium leading-5', entry.accentClassName].join(' ')}>
                        {entry.title}
                      </div>
                      <div className="mt-1.5 text-[10px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)] opacity-70">
                        {entry.statusLabel}
                      </div>
                      <div className="mt-3 text-xs leading-6 text-[color:var(--muted-foreground)] sm:text-xs">
                        {entry.summary}
                      </div>
                      {/* READY 态：确认归档（与阶段卡操作按钮同款设计；DONE 态只读无按钮） */}
                      {archiveStepState === 'READY' && onArchive && (
                        <span
                          role="button"
                          tabIndex={0}
                          onClick={(e) => { e.stopPropagation(); e.preventDefault(); onArchive(); }}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); onArchive(); } }}
                          className={['pm-stage-action-btn shrink-0 mt-3', !canArchive ? 'opacity-40 cursor-not-allowed' : ''].join(' ')}
                          title={canArchive ? '执行归档，项目转入已完成' : '存在未满足的归档条件'}
                        >
                          确认归档
                        </span>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        </Fragment>
      ))}

      {/* 重开已完成步骤确认对话框 */}
      {reopenTarget && (
        <div className="fixed inset-0 z-[500] flex items-center justify-center" onClick={() => !reopening && setReopenTarget(null)}>
          <div className="absolute inset-0" style={{ background: 'oklch(0.975 0.012 258 / 0.6)', backdropFilter: 'blur(3px)' }} />
          <div className="relative z-10 mx-5 w-full max-w-[420px] rounded-[22px] p-6"
            style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 3px 4px 18px oklch(0.46 0.07 258 / 0.18)' }}
            onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]"
                  style={{ background: 'color-mix(in oklch, var(--warning) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)' }}>
                  <RotateCcw size={17} className="text-[var(--warning)]" />
                </div>
                <div>
                  <div className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">重新设置为进行中</div>
                  <div className="text-[11px] text-[color:var(--muted-foreground)]">{reopenTarget.title}</div>
                </div>
              </div>
              <button type="button" onClick={() => !reopening && setReopenTarget(null)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <p className="text-sm leading-6 text-[color:var(--muted-foreground)] mb-3">
              将「{reopenTarget.title}」重新设置为进行中？该步骤之后的<b>所有步骤将重置为待解锁</b>。
            </p>
            <div className="rounded-[10px] px-3.5 py-2.5 text-[12px] leading-relaxed text-[color:var(--muted-foreground)] mb-4"
              style={{ background: 'color-mix(in oklch, var(--success) 7%, transparent)' }}>
              <span className="font-semibold text-[color:var(--success)]">保留内容：</span>已上传的文件、文件分析与步骤检查的结果均会保留，不会删除。
            </div>
            {/* U2（2026-11-23）：重开联动提示——该轮已关联 BP 且采购方式发公告（公告多半已
                公示）时，公告↔采购文件一致性风险随重开产生，用户应在确认前看到而非事后补课。
                2026-11-26 收紧：谈判采购/直接采购不发采购公告（邀请书替代公告位），BP 由
                ensure 懒建即关联——原按「有关联 BP」一刀切提示，对这两种方式是无中生有的
                公告警示；仅对发公告的四方式提示。 */}
            {roundHasBidProject?.(reopenTarget.round ?? 1)
              && ANNOUNCEMENT_METHODS.has(roundMethods?.[reopenTarget.round ?? 1] ?? '') && (
              <div className="rounded-[10px] px-3.5 py-2.5 text-[12px] leading-relaxed text-[color:var(--danger)] mb-4"
                style={{ background: 'color-mix(in oklch, var(--danger) 8%, transparent)' }}>
                <span className="font-semibold">该轮已关联开评标项目（采购公告可能已公示）</span>——重开后请核查公告与采购文件的一致性，并同步相关方。
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <span className="mr-auto flex items-center gap-1 text-[10px] text-[color:var(--danger)]"><AlertTriangle size={11} />后续步骤需重新推进</span>
              <button type="button" onClick={() => setReopenTarget(null)} disabled={reopening} className="neu-btn-soft gap-1.5">取消</button>
              <button type="button" onClick={() => void confirmReopen()} disabled={reopening} className="neu-btn-soft gap-1.5">
                {reopening ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
                {reopening ? '处理中…' : '确认重开'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
