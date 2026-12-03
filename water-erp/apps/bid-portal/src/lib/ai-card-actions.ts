// apps/bid-portal/src/lib/ai-card-actions.ts
// 评标管理「AI 辅助评标」进度卡出哪些按钮（纯函数，卡片只管渲染——2026-12-03 从组件里抽出来，
// 此前写死在组件里、只能靠读源码守）。
// 入口四条：
//   - 重试所选：POST retry-ai-bidders，重试失败或卡住的供应商；
//   - 重新分析（红字，告警形态，二次确认）：POST rerun-ai-analysis，清空全部结果重跑；
//   - 重新分析（蓝字，非告警形态，二次确认）：干净完成态的静默入口，也作「报告没生成」时的全量入口；
//   - 重新生成报告（红字）：POST regenerate-ai-report，只用已入库的分析结果重拼报告，不调模型、不动分析结果。
// 报告没生成（收尾时报告出错）而报告失败是唯一的异常时，「重新生成报告」替掉红字「重新分析」；
// 同时有失败或卡住的家、或别的异常时照旧——那两条路（单家重试、重新分析）收尾时会顺带重写报告。

/** 卡住阈值与后端 AI_STUCK_THRESHOLD_MS（apps/api/src/bid/bid.service.ts）同口径——改动须双向同步 */
export const STUCK_MS = 30 * 60 * 1000;

/** 进行中（非终态）任务状态集合 */
export const IN_PROGRESS_TASK_STATUSES: readonly string[] = ['PENDING', 'TENDER_PROCESSING', 'ANALYZING'];

export interface AiCardBidder {
  id: string;
  status: string;
  updatedAt: string;
}

export interface AiCardAnomaly {
  hasAnomaly?: boolean;
  failedNames?: string[];
  stuckNames?: string[];
  taskFailed?: boolean;
  allPending?: boolean;
  workerIdle?: boolean;
  /** 收尾时报告没生成（旧版接口不返回） */
  reportFailed?: boolean;
}

export interface AiCardActionInput<B extends AiCardBidder = AiCardBidder> {
  stage: string;
  taskStatus?: string | null;
  bidders: ReadonlyArray<B>;
  anomaly: AiCardAnomaly;
  /** 0 家停摆（评标中·逐家分析中·0 家·超阈值）：调用方按同一个时钟判好传入 */
  zeroStalled: boolean;
}

export interface AiCardActions<B extends AiCardBidder = AiCardBidder> {
  /** 可重试的家：失败的，或没完成且卡住超过阈值的（与后端 retryable 谓词镜像）；
   *  保留调用方传入的行的类型——卡片画「重试所选」的选择片要用名字 */
  retryable: B[];
  /** 「重试所选」 */
  showRetry: boolean;
  /** 红字「重新分析」（告警形态） */
  showRerun: boolean;
  /** 蓝字「重新分析」（非告警形态） */
  showQuietRerun: boolean;
  /** 红字「重新生成报告」 */
  showRegenerateReport: boolean;
}

export function aiCardActions<B extends AiCardBidder>(input: AiCardActionInput<B>, nowMs: number): AiCardActions<B> {
  const { stage, taskStatus, bidders, anomaly, zeroStalled } = input;
  const actionsEnabled = stage === 'EVALUATING';
  const retryable = bidders.filter(
    (b) => b.status === 'FAILED' || (b.status !== 'COMPLETED' && nowMs - new Date(b.updatedAt).getTime() > STUCK_MS),
  );
  // 有失败或卡住的家：看两处——后端聚合给出的名单，和卡片按同一个谓词自己算的可重试名单
  // （两边时钟可能差一点，任一说有就算有；只认一处的话，时钟不一致时「重试所选」和「重新分析」会都不出）
  const hasRetryable = retryable.length > 0
    || (anomaly.failedNames?.length ?? 0) > 0 || (anomaly.stuckNames?.length ?? 0) > 0;
  // 异常（报告没生成除外）：有失败或卡住的家，或别的停摆——红字「重新分析」照旧
  const otherTrouble = hasRetryable || !!anomaly.taskFailed || !!anomaly.allPending || !!anomaly.workerIdle || zeroStalled;
  // 只有报告没生成：报告失败是唯一的异常（各家都分析完了、也没有别的停摆）——单独重做报告就够了，
  // 红字「重新分析」不出（上面的异常一项都不成立时才可能）
  const reportOnly = !!anomaly.reportFailed && !otherTrouble;

  return {
    retryable,
    showRetry: actionsEnabled && retryable.length > 0,
    showRerun: actionsEnabled && otherTrouble,
    showQuietRerun: actionsEnabled && (reportOnly || (taskStatus === 'COMPLETED' && !anomaly.hasAnomaly)),
    showRegenerateReport: actionsEnabled && reportOnly,
  };
}
