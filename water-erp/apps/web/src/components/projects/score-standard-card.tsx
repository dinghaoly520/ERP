'use client';

import { FileText, Info, ListChecks, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ProjectManagementAttachment, ProjectManagementItem } from '@/lib/types/project-management';
import { ensureBidProject, type BidProjectDetail, type BidProjectRef } from '@/lib/api/bid';
import { ScoreStandardEditor } from './score-standard/score-standard-editor';
import { EvaluationBasisFields } from './price-config-card';
import { SectionCard } from './section-card';
import { userFacingMessage } from '@water-erp/client';

type Props = {
  project: ProjectManagementItem;
  /** 该 03 行（采购文件步骤）所属轮次——多轮再次采购各轮独立 */
  round: number;
  /** 只读解析出的该轮 BidProject 概要；null=未关联（触发挂载副作用进入即绑定）。
   *  prop 本身仍来自只读 bid-project-refs（父级展示/轮询链不懒创建）；ensure 触发点只在本卡
   *  挂载副作用与重试——面板由「评分标准」按钮显式打开=明确配置意图，非展示层静默懒建。 */
  bidProject: BidProjectRef | null;
  /** GET /bid/projects/:id 详情（未拉到时回退 ref 只读兜底，同面板原行为） */
  detail: BidProjectDetail | null;
  /** 价格类评分项数量（undefined=数据未就绪不提示；0=提示公式暂不参与计分） */
  priceItemCount?: number;
  /** AI 提取源（2026-09-26 双入口分流）：显式对象=03 完成向导（固定正式盖章版 OCR，
   *  isOfficial=true）；undefined=「评分标准」按钮面板（自动解析，多文件时弹选择器）。 */
  extractSource?: { attachmentId: string; fileName: string; isOfficial?: boolean } | null;
  /** 该轮「采购文件」步骤附件（extractSource 未定时作提取源候选） */
  tenderCandidates?: ProjectManagementAttachment[];
  /** U1（2026-11-23）：查看模式——步骤完成后的只读回看。短路「进入即绑定」ensure（查看动作
   *  不得建 BP）；无 BP 时显示无可查看提示；子块（办法/公式/编辑器）全部只读。 */
  viewOnly?: boolean;
  /** 隐藏「关联条款」入口（2026-12-04 用户裁定）：条款映射归评标前准备——编写域挂载
   *  （03 完成向导）传 true；项目管理评分面板（评标前准备阵地）不传 */
  hideClauseLinks?: boolean;
  onChanged: () => void;
};

/**
 * 评分标准与评标办法卡（2026-09-24 自开标确认面板迁至 03「采购文件」；2026-09-26 进入即绑定）。
 * 三子块与锁定判定零改动沿用现状；该轮无 BP 时打开面板即 ensure 建关联并直接进入配置态
 * （原空态长文+「创建开评标项目并开始配置」二跳已撤，用户裁定 03 本阶段直接绑定即配；
 * 04 公告发布/邀请 syncBidProject 关联同一 BP 不双建，保留为未开面板者的兜底路径）。
 */
export function ScoreStandardCard({ project, round, bidProject, detail, priceItemCount, extractSource, tenderCandidates, viewOnly, hideClauseLinks, onChanged }: Props) {
  const [linkError, setLinkError] = useState<string | null>(null);
  /** 防同轮重复触发（StrictMode 双挂载）；换轮=面板经 null 态重挂载，新实例 ref 清零 */
  const attemptedRoundRef = useRef<number | null>(null);

  /** 尾段保护：该轮开标评标已完成却仍无 BP（遗留/归档数据，未走过 04 公告 ensure 链）——
   *  不自动建，避免给已完结项目凭空造 SUBMIT 幽灵 BP；正常流程 04 发布公告/邀请时
   *  syncBidProject 已建同一 BP，此分支只兜历史数据。 */
  const roundEvaluated = (project.stages ?? []).some(
    (s) => s.stageKey === 'BID_EVALUATION' && (s.round ?? 1) === round && s.status === 'COMPLETED',
  );

  /** none-eval（spec §4.7/§2）：直接采购族（evaluationMethod=none）免评分标准——② 编制区
   *  撤下改信息态，不显示「尚未编制」缺口空态；判定与 ① 评标办法块同源（detail 优先、ref 兜底）。
   *  两因子（F-1 终审同口径，2026-10-20）：仅「none 且 0 评分项」才撤下编制器——none+已编评分项
   *  （存量/误配，如 ZJ-2026101903 Σ=100）仍须可编制可改；评分项计数取 detail 载荷（与
   *  evaluationMethod 同源），ref 兜底窗口（detail 拉取失败）按 0 项处理、detail 成功后自校准。 */
  const noneEvaluation = (detail ?? bidProject)?.evaluationMethod === 'none'
    && (detail?.scoreItems?.length ?? 0) === 0;

  async function linkNow() {
    setLinkError(null);
    try {
      await ensureBidProject(project.id, round); // 幂等：(itemId, round) 查重
      toast.success('已创建并关联开评标项目，可开始配置评分标准与评标办法');
      onChanged(); // 触发抽屉级重拉 refs → bidProject 落地前由 loading 分支兜住（防空文闪现）
    } catch (e: any) {
      setLinkError(userFacingMessage(e, '关联开评标项目失败'));
    }
  }

  useEffect(() => {
    // viewOnly（U1）短路「进入即绑定」——查看动作不得 ensure 建 BP；无 BP 走只读提示分支
    if (viewOnly || bidProject || roundEvaluated || attemptedRoundRef.current === round) return;
    attemptedRoundRef.current = round;
    void linkNow();
    // 故意不在 cleanup 里取消在途请求：StrictMode 双挂载/面板中途关闭时 toast 与 onChanged
    // 仍应落地（onChanged 只驱动父级重拉，幂等无害；unmount 后 setState 为 no-op）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bidProject, roundEvaluated, round, viewOnly]);

  return (
    <SectionCard
      icon={<FileText size={14} />}
      title={`评分标准与评标办法${round > 1 ? `（第 ${round} 轮）` : ''}`}
      accent="var(--stage-evaluation)"
      accentSoft="var(--stage-evaluation-soft)"
    >
      {!bidProject ? (
        viewOnly ? (
          <p className="text-xs leading-6 text-[var(--muted-foreground)]">
            该轮未关联开评标项目，暂无可查看的评分标准。
          </p>
        ) : roundEvaluated ? (
          <p className="text-xs leading-6 text-[var(--muted-foreground)]">
            该轮开标评标已完成，但未关联开评标项目（历史数据）。为避免产生不一致数据，此处不再自动创建；如需补建请经公告/邀请发布流程关联。
          </p>
        ) : linkError ? (
          <div className="space-y-3">
            <p className="text-xs leading-6 text-[var(--muted-foreground)]">关联开评标项目失败：{linkError}</p>
            <div className="flex justify-end">
              <button type="button" className="neu-btn-primary !h-[34px] !text-xs" onClick={() => void linkNow()}>
                重试
              </button>
            </div>
          </div>
        ) : (
          // 含 ensure 已成功、等父级重拉 refs 落 prop 的窗口——统一显示关联中
          <p className="flex items-center gap-2 text-xs leading-6 text-[var(--muted-foreground)]">
            <Loader2 size={14} className="animate-spin" />
            正在关联开评标项目…
          </p>
        )
      ) : (
        <div className="space-y-4">
          {/* ① 评标口径：评标办法 + 最高限价 + 价格分计算方式（2026-09-26 公式表单化并入本块；EVALUATING 起锁定）。
              块标题「评标办法与最高限价」2026-09-28 二次裁定删除（与卡标题语义重复）；保存按钮
              与「评分去极值」同行右对齐（三次裁定终版，位于块底）。 */}
          <EvaluationBasisFields detail={detail ?? bidProject} onChanged={onChanged} priceItemCount={priceItemCount} fallbackCeilingPrice={project.budgetAmount} viewOnly={viewOnly} />
          {/* ② 评分项与得分点（OPENING 起锁定；校验通过后开标前仍可改，改即作废校验）。
              2026-09-28 用户裁定：① 块标题删除后本节标题升格为主分节——加图标 + 放大字体（text-sm）。 */}
          <hr className="wb-section-rule" />
          <div>
            <h4 className="mb-2.5 flex items-center gap-1.5 text-sm font-bold tracking-[-0.02em] text-[var(--foreground)]">
              <ListChecks size={15} className="shrink-0 text-[var(--stage-evaluation)]" />
              评分项与得分点
            </h4>
            {noneEvaluation ? (
              // none-eval 信息态（spec §2）：编制入口与「尚未编制」缺口红牌一并撤下——直接采购族免评分标准
              <div className="wb-alert wb-alert--info flex items-center gap-2 !p-3">
                <Info size={14} strokeWidth={1.7} className="shrink-0" />
                直接采购·不评分——无需编制评分标准
              </div>
            ) : (
              <ScoreStandardEditor
                project={project}
                round={round}
                bidProject={bidProject}
                onChanged={onChanged}
                variant="embedded"
                extractSource={extractSource}
                tenderCandidates={tenderCandidates}
                viewOnly={viewOnly}
                hideClauseLinks={hideClauseLinks}
              />
            )}
          </div>
          {/* ③ 价格分公式参数——已于 2026-09-26 表单化并入①（原裸 JSON 高级区撤销） */}
        </div>
      )}
    </SectionCard>
  );
}
