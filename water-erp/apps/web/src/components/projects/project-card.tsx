import {
  isCompletedEarlyStageWithoutFiles,
  type ProjectManagementItem,
} from '@/lib/types/project-management';

// 阶段 → CSS 变量映射（与流程卡片保持一致）
const STAGE_COLOR: Record<string, string> = {
  PROCUREMENT_DEMAND: 'var(--stage-demand)',
  INITIATION: 'var(--stage-initiation)',
  TENDER_DOCUMENT: 'var(--stage-tender)',
  SUPPLIER_INVITATION: 'var(--stage-supplier)',
  PUBLIC_ANNOUNCEMENT: 'var(--stage-announce)',
  EXPERT_SELECTION: 'var(--stage-expert)',
  BID_EVALUATION: 'var(--stage-evaluation)',
  AWARD_DECISION: 'var(--stage-award)',
  CONTRACT: 'var(--stage-contract)',
};

export function ProjectCard({
  item,
  onOpen,
  variant = 'active',
  cornerAction,
}: {
  item: ProjectManagementItem;
  onOpen: () => void;
  variant?: 'active' | 'archived' | 'terminated';
  /** 卡片右上角操作位（状态徽标上方，如已终止卡的「移除」按钮）——调用方须自行
   *  stopPropagation 防触发 onOpen。根节点因此为 div[role=button]（按钮嵌按钮不合法）。 */
  cornerAction?: React.ReactNode;
}) {
  // 轮次口径（2026-10-26 流标再采适配）：进度与阶段行一律限当前轮——两轮平铺会把
  // 第 1 轮的完成数灌进第 2 轮分母，阶段行不带 round 还会命中第 1 轮旧行（方式变更
  // 时阶段名都是旧的）。round>1 在卡面明示轮次，与详情时间线「流标重采」徽标同语言。
  const round = item.currentRound ?? 1;
  const roundStages = item.stages.filter((stage) => (stage.round ?? 1) === round);
  const progressStages = roundStages.length > 0 ? roundStages : item.stages; // 存量无轮数据兜底
  const completedCount = progressStages.filter(
    (stage) => stage.status === 'COMPLETED',
  ).length;
  const currentStage =
    progressStages.find((stage) => stage.stageKey === item.currentStage)
    ?? item.stages.find((stage) => stage.stageKey === item.currentStage)
    ?? item.stages[0];
  const currentStageColor = STAGE_COLOR[currentStage?.stageKey ?? ''] ?? 'var(--accent)';

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      className="neu-card group relative w-full cursor-pointer p-5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-semibold tracking-[-0.03em] text-[color:var(--foreground)] transition-colors duration-200 group-hover:text-[color:var(--accent)]">
              {item.title}
            </span>
            {item.projectCode && (
              <span className="inline-flex items-center rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2 py-0.5 font-mono text-[10px] font-bold tracking-tight text-[color:var(--accent-strong)]">
                {item.projectCode}
              </span>
            )}
            {item.createdByName && (
              <span
                className="inline-flex items-center gap-1.5 rounded-[6px] bg-[color-mix(in_oklch,var(--muted-foreground)_9%,transparent)] px-2 py-0.5 font-mono text-[10px] tracking-tight"
                title={`经办人：${item.createdByName}`}
              >
                <span className="text-[color:var(--muted-foreground)]">经办人</span>
                <span className="font-bold text-[color:var(--foreground)]">{item.createdByName}</span>
              </span>
            )}
            {round > 1 && (
              <span
                className="inline-flex items-center rounded-[6px] px-2 py-0.5 text-[10px] font-bold"
                style={{
                  background: 'color-mix(in oklch, var(--warning) 14%, transparent)',
                  color: 'var(--warning)',
                }}
                title={`前轮已流标，当前为第 ${round} 轮再次采购`}
              >
                第 {round} 轮 · 再次采购
              </span>
            )}

          </div>
          <div className="mt-2 text-sm text-[color:var(--muted-foreground)]">
            {item.requesterDepartment} · {item.requesterName}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          {cornerAction}
          {/* 右上角徽标=当前阶段（2026-12-22 用户裁定）：状态恒为「进行中」零信息量，改为随进度
              变化的阶段名（带阶段色）。已归档/已终止不放（2026-11-12 已终止先例）——底栏已表达。 */}
          {variant === 'active' && (
            <span
              className="shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors duration-200"
              style={{ background: `color-mix(in oklch, ${currentStageColor} 12%, transparent)`, color: currentStageColor }}
              title="当前阶段"
            >
              {currentStage?.stageName ?? currentStage?.stageKey ?? '待启动'}
            </span>
          )}
        </div>
      </div>
      <div className="mt-4 grid gap-2 text-sm text-[color:var(--muted-foreground)] sm:grid-cols-2">
        <div>采购方式：{item.procurementMethod || '待补充'}</div>
        <div>采购类别：{item.procurementCategory || '待补充'}</div>
        <div>预算金额：{item.budgetAmountText?.trim() || `${item.budgetAmount.toLocaleString('zh-CN')} 元`}</div>
        <div>
          立项时间：<span className="font-semibold text-[color:var(--foreground)]">{item.initiationDate ? new Date(item.initiationDate).toLocaleDateString('zh-CN') : '待补充'}</span>
        </div>
      </div>
      {variant === 'archived' ? (
        <div className="mt-4 rounded-xl px-3 py-2.5 flex items-center gap-4 text-xs"
          style={{ background: 'color-mix(in oklch, var(--success) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.4)' }}>
          <span className="text-[color:var(--success)] font-bold">已归档</span>
          {item.contractAmount != null && (
            <span className="text-[color:var(--muted-foreground)]">合同金额 <strong className="tabular-nums text-[color:var(--foreground)]">{item.contractAmount.toLocaleString('zh-CN')} 元</strong></span>
          )}
          {item.updatedAt && (
            <span className="ml-auto text-[color:var(--muted-foreground)]">{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
          )}
        </div>
      ) : variant === 'terminated' ? (
        <div className="mt-4 rounded-xl px-3 py-2.5 flex items-center gap-4 text-xs"
          style={{ background: 'color-mix(in oklch, var(--danger) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.4)' }}>
          <span className="text-[var(--danger)] font-bold">已终止</span>
          {item.terminationReason && (
            <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]">原因：<span className="text-[var(--danger)]">{item.terminationReason}</span></span>
          )}
          <span className="ml-auto shrink-0 whitespace-nowrap text-[color:var(--muted-foreground)]">
            {item.terminatedByName ? `${item.terminatedByName} · ` : ''}{item.terminatedAt ? new Date(item.terminatedAt).toLocaleDateString('zh-CN') : ''}
          </span>
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-[color:var(--muted-foreground)]">
            <span>{round > 1 ? `第 ${round} 轮进度` : '流程进度'}</span>
            <span>
              {completedCount}/{progressStages.length}
            </span>
          </div>
          <div className="flex gap-2">
            {progressStages.map((stage, idx) => {
              const status = stage.status;
              // 需求/立项完成但未上传任何文件（2026-11-24 用户裁定）：不显绿，落白色分支提示材料缺位
              const doneWithoutFiles = isCompletedEarlyStageWithoutFiles(stage);
              return (
                <div
                  key={`${stage.stageKey}-${stage.round ?? 1}-${idx}`}
                  className={[
                    'h-2 rounded-full transition-all duration-300 min-w-0 flex-1',
                    status === 'COMPLETED' && !doneWithoutFiles
                      ? 'bg-[rgba(92,181,150,1)] shadow-[0_0_6px_rgba(92,181,150,0.3)]'
                      : status === 'IN_PROGRESS'
                        ? 'bg-[rgba(96,139,239,0.2)] border border-[rgba(96,139,239,0.8)] group-hover:border-[rgba(96,139,239,1)] group-hover:shadow-[0_0_8px_rgba(96,139,239,0.2)]'
                        : 'bg-white border border-[rgba(150,165,195,0.5)]',
                  ].join(' ')}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
