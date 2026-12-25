"use client";

import { AlertTriangle, Archive, Award, Ban, Building2, CalendarClock, Check, ChevronDown, Crown, CheckCircle2, ChevronLeft, ChevronRight, ClipboardList, FileCheck2, FileText, FileWarning, Gavel, ListChecks, Loader2, Megaphone, Paperclip, Pencil, RefreshCw, Save, ScrollText, Search, Shield, UploadCloud, UserPlus, X, Clock3, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { LoginErrorDialog } from '@/components/login/login-error-dialog';
import {
  analyzeDirectProcurement,
  analyzeProjectManagementItem,
  analyzeProjectStep,
  completeProjectManagementItem,
  extractTenderFields,
  fetchPmBidProjectRefs,
  reopenProjectStage,
  fetchProjectAttributions,
  refreshProjectSummary,
  updateProjectStage,
  updateProjectExtractedInfo,
  uploadProjectStageAttachment,
  checkAttachmentDuplicates,
  type AttachmentDuplicateMatch,
  optimizeInitiationFields,
  polishInitiationField,
  fetchProjectManagementList,
  getContractVerify,
  type ExtractedInfo,
  type UploadStageAttachmentResult,
} from '@/lib/api/project-management';
import { contractVerifyPassed, isoToYmd, type ContractVerifyRecord } from '@/lib/contract-verify';
import { allContractsTerminated, countPendingPerformance, listContractsByProject, pickPerformanceContract, type ContractPerformanceContract } from '@/lib/api/contract-performance';
import { sha256File } from '@/lib/sha256-file';
import { pendingStageExtractions, subscribeStageExtraction } from '@/lib/api/pmi-extraction-tracker';
import { ensureBidProject, getBidProjectDetail, listScoreItems, getAwardLetterStatus, type BidProjectDetail, type BidProjectRef, type BidScoreItem, type AwardLetterStatus } from '@/lib/api/bid';
import { isPassFailCategory, bidDocumentLabel } from '@water-erp/shared';
import { getProjectParticipants, type Participant } from '@/lib/api/announcement';
import { isPublicEnrollMethod, isOpeningPassed, filterPublicEnrollRows } from '@/lib/procurement-participation';
import { zhToDatetimeLocal, datetimeLocalToZh } from '@/lib/utils/format-acquire-time';
import {
  PROCUREMENT_METHODS,
  PROCUREMENT_CATEGORY_OPTIONS,
  PROJECT_STAGE_STATUS_LABELS,
  PROJECT_WORKFLOW_STAGES,
  isPendingSupplementStage,
  type ProjectDetailAnalysis,
  type ProjectManagementAttachment,
  type ProjectManagementItem,
  type ProjectManagementStage,
  type ProjectWorkflowStageKey,
} from '@/lib/types/project-management';
import { ProjectTimelineDialog } from './project-timeline-dialog';
import { ExpertInfoField, BiddingUnitsField } from './project-roster-fields';
import { ProjectChangeEntry } from './project-change-entry';
import { bindChangeAnnouncement, registerChange } from '@/lib/api/project-changes';
import { roundBidOpened, latestBidOpened } from '@/lib/bid-lock';
import { listAnnouncements } from '@/lib/api/announcement';
import { ChangeModal, cnToDatetimeLocal, localInputToIso } from './change-modal';
import { ProjectStageTimeline } from './project-stage-timeline';
import { StageFileList } from './stage-file-list';
import { TenderWriteModal } from './tender-write-modal';
import { DirectFilingDialog } from './direct-filing-dialog';
import { SupplierExtractModal } from './supplier-extract-modal';
import { UploadProgressList } from '../upload/upload-progress-list';
import { useFileUploads } from '@/lib/upload/use-file-uploads';
import { ExpertExtractModal } from './expert-extract-modal';
import { AnnouncementPublishWizard } from './announcement-publish-wizard';
import { BidConfirmPanel } from './bid-confirm-panel';
import { AbortRestartDialog } from './abort-restart-dialog';
import { AwardFileMaker } from './award-file-maker';
import { ContractVerifyDialog } from '../contracts/contract-verify-dialog';
import { ContractPerformanceModal } from './contract-performance-modal';
import { TenderFileEditorModal } from './tender-file-editor-modal';
import { ScoreStandardCard } from './score-standard-card';
import { OPENING_FIELD_LOCKED_STAGES } from '@/lib/opening-field-lock';
import { OpeningFieldConfigCard } from './opening-field-config-card';
import { SectionCard } from './section-card';
import { OfficialTenderWizard } from './official-tender-wizard';
import { Modal, StatusBadge, NeuSelect , DatetimeInput } from '@/components/workbench';
import { useConfirm } from '@/components/workbench/use-confirm';
import { ATTACHMENT_ACCEPT, ATTACHMENT_HINT, validateAttachmentFile } from '@/lib/upload-rules';
import { syncConfirmThresholdFromServer } from '@/lib/supplier-confirm-threshold';
import { userFacingMessage } from '@water-erp/client';

// Extracted Info Field Components


// Expert info display component - handles structured expert data
// 多值字段稳健显示（2026-10-27）：括号组展开 → 顿号/逗号拆分 → 去空去重 → 顿号重连——
// 抽取链路写入的专业/职称常含「(A、B)」分组与逐字重复（工程建设、工程建设），直出会撑破行视觉

/** 03 采购文件前移唱标字段配置浮层容器：未关联开评标项目时进入即 ensureBidProject（viewOnly 短路），
 *  复刻 ScoreStandardCard 的幂等建链与历史轮次保护逻辑，挂载后复用 OpeningFieldConfigCard。 */
function OpeningFieldStageWrapper({
  project,
  round,
  bidProject,
  detail,
  viewOnly,
  cardReadOnly,
  readOnlyMessage,
  onChanged,
}: {
  project: ProjectManagementItem;
  round: number;
  bidProject: BidProjectRef | null;
  detail: BidProjectDetail | null;
  viewOnly: boolean;
  cardReadOnly: boolean;
  readOnlyMessage?: string;
  onChanged: () => void;
}) {
  const [linkError, setLinkError] = useState<string | null>(null);
  const [localDetail, setLocalDetail] = useState<BidProjectDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const attemptedRoundRef = useRef<number | null>(null);

  const bidProjectId = bidProject?.id ?? null;
  const effectiveDetail = detail ?? (bidProjectId && localDetail?.id === bidProjectId ? localDetail : null);

  const roundEvaluated = (project.stages ?? []).some(
    (s) => s.stageKey === 'BID_EVALUATION' && (s.round ?? 1) === round && s.status === 'COMPLETED',
  );

  async function linkNow() {
    setLinkError(null);
    try {
      await ensureBidProject(project.id, round);
      toast.success('已创建并关联开评标项目，可开始配置唱标字段');
      onChanged();
    } catch (e) {
      setLinkError(userFacingMessage(e, '关联开评标项目失败'));
    }
  }

  useEffect(() => {
    if (viewOnly || bidProject || roundEvaluated || attemptedRoundRef.current === round) return;
    attemptedRoundRef.current = round;
    void linkNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bidProject, roundEvaluated, round, viewOnly]);

  // 防静默覆盖：bidProject 已存在但父层 detail 尚未就绪或拉取失败时，组件自拉详情，
  // 拿到真实 openingFieldConfig / submittedBidCount 后再挂载 OpeningFieldConfigCard
  useEffect(() => {
    if (!bidProjectId || detail) return;
    let cancelled = false;
    (async () => {
      try {
        const fetched = await getBidProjectDetail(bidProjectId);
        if (cancelled) return;
        setDetailError(null);
        setLocalDetail(fetched);
      } catch (e) {
        if (cancelled) return;
        setDetailError(userFacingMessage(e, '加载唱标字段配置失败'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bidProjectId, detail, detailTick]);

  return (
    <SectionCard
      icon={<ScrollText size={14} />}
      title={`唱标字段配置${round > 1 ? `（第 ${round} 轮）` : ''}`}
      accent="var(--stage-evaluation)"
      accentSoft="var(--stage-evaluation-soft)"
    >
      {!bidProject ? (
        viewOnly ? (
          <p className="text-xs leading-6 text-[var(--muted-foreground)]">
            该轮尚未关联开评标项目，唱标字段采用默认 4 项（报价、工期、质量承诺、保证金）。
          </p>
        ) : roundEvaluated ? (
          <p className="text-xs leading-6 text-[var(--muted-foreground)]">
            该轮开标评标已完成，但未关联开评标项目（历史数据），此处不再自动创建。
          </p>
        ) : linkError ? (
          <div className="space-y-3">
            <p className="text-xs leading-6 text-[var(--muted-foreground)]">关联开评标项目失败：{linkError}</p>
            <div className="flex justify-end">
              <button type="button" className="neu-btn-primary !h-[34px] !text-xs" onClick={() => void linkNow()}>
                重新关联
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 py-4 text-xs text-[var(--muted-foreground)]">
            <Loader2 size={14} className="animate-spin" />
            <span>正在创建并关联开评标项目…</span>
          </div>
        )
      ) : !effectiveDetail ? (
        detailError ? (
          <div className="space-y-3">
            <p className="text-xs leading-6 text-[var(--muted-foreground)]">加载唱标字段配置失败：{detailError}</p>
            <div className="flex justify-end">
              <button
                type="button"
                className="neu-btn-primary !h-[34px] !text-xs"
                onClick={() => {
                  setDetailError(null);
                  setDetailTick((t) => t + 1);
                  onChanged();
                }}
              >
                刷新
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 py-4 text-xs text-[var(--muted-foreground)]">
            <Loader2 size={14} className="animate-spin" />
            <span>正在加载唱标字段配置…</span>
          </div>
        )
      ) : (
        <OpeningFieldConfigCard
          bidProject={{
            id: bidProject.id,
            stage: effectiveDetail.stage,
            openingFieldConfig: effectiveDetail.openingFieldConfig ?? null,
            submittedBidCount: effectiveDetail.submittedBidCount ?? 0,
          }}
          readOnly={cardReadOnly}
          readOnlyMessage={readOnlyMessage}
          onChanged={() => {
            setDetailTick((t) => t + 1);
            onChanged();
          }}
        />
      )}
    </SectionCard>
  );
}

type ArchiveStepState = 'PENDING' | 'READY' | 'DONE';

function getArchiveStepState(item: ProjectManagementItem): ArchiveStepState {
  if (item.status === 'ARCHIVED') {
    return 'DONE';
  }

  // 归档闸门按「最后一个阶段完成」判定（2026-09-28）：直接采购合同后新增 09 备案表，
  // 末阶段随之变为 DIRECT_PURCHASE_FILING；其余方式末阶段仍是 CONTRACT，口径不变
  // （与后端 complete 闸门同款）。
  const lastStage = [...item.stages].sort((a, b) => a.stageOrder - b.stageOrder).at(-1);
  if (lastStage?.status === 'COMPLETED') {
    return 'READY';
  }

  return 'PENDING';
}

// ─── 阶段视觉映射：当前步骤 hero 用 — 按 stageKey 取专属图标 + 阶段色 ───
type StageIcon = typeof FileText;
/** 判定 TENDER_DOCUMENT 阶段附件是否为「采购文件」主文件——与后端 file-utils.isTenderMainFile
 *  保持同款正则（后端判定为准，此处仅做点击 AI 提取前的快速反馈）。
 *  排除词用精确组合而非裸词：裸词「合同|需求|立项」会误伤项目名（实测
 *  「SWHI-JJ-…-合同及编-竞价采购文件-….docx」被「合同」二字排除 → 误报未上传采购文件）。 */
function isTenderMainFile(fileName: string): boolean {
  return /采购文件|招标文件/.test(fileName)
    && !/审批表|公告|通知书|采购合同|合同书|合同文本|合同协议|需求书|需求文件|需求说明|需求清单|立项申请|立项报告|立项书/.test(fileName);
}

const STAGE_HERO_VISUAL: Record<string, { Icon: StageIcon; colorVar: string }> = {
  PROCUREMENT_DEMAND: { Icon: ClipboardList, colorVar: 'var(--stage-demand)' },
  INITIATION: { Icon: ClipboardList, colorVar: 'var(--stage-initiation)' },
  TENDER_DOCUMENT: { Icon: FileText, colorVar: 'var(--stage-tender)' },
  SUPPLIER_INVITATION: { Icon: UserPlus, colorVar: 'var(--stage-supplier)' },
  PUBLIC_ANNOUNCEMENT: { Icon: Megaphone, colorVar: 'var(--stage-announce)' },
  EXPERT_SELECTION: { Icon: Shield, colorVar: 'var(--stage-expert)' },
  BID_EVALUATION: { Icon: Gavel, colorVar: 'var(--stage-evaluation)' },
  AWARD_DECISION: { Icon: Award, colorVar: 'var(--stage-award)' },
  CONTRACT: { Icon: ScrollText, colorVar: 'var(--stage-contract)' },
  DIRECT_PURCHASE_FILING: { Icon: FileCheck2, colorVar: 'var(--stage-filing)' },
};

/** 关不掉的弹窗里等慢请求的上限（2026-11-25）：转后台后最长可等 20 分钟，弹窗等待时长不能跟着任务
 *  走——直接采购完成确认分析 180 秒（与改造前自带兜底同量级）、豁免/直采完成确认的写路径 120 秒
 *  （与改造前代理档同量级）；到点抛「后台仍在执行」提示并放开弹窗——分析可重开（服务端缓存），
 *  写路径在后台继续、稍后刷新可见 */
const DIRECT_ANALYSIS_MAX_WAIT_MS = 180_000;
const STAGE_COMPLETE_MAX_WAIT_MS = 120_000;

// ─── 阶段应提供资料清单：当前步骤 hero 标题下提示（与阶段提示卡/归档闸门口径一致）───
const STAGE_REQUIRED_MATERIALS: Record<string, string[]> = {
  PROCUREMENT_DEMAND: ['采购需求审批表', '业务部门需求说明', '市场调研情况'],
  INITIATION: ['采购立项申请表', '预算及资金来源证明', '采购方式论证意见（如适用）'],
  TENDER_DOCUMENT: ['采购文件（.docx）', '评分标准及评标办法'],
  SUPPLIER_INVITATION: ['供应商邀请名单', '邀请通知发送记录'],
  PUBLIC_ANNOUNCEMENT: ['采购公告发布稿', '公告附件（如有）'],
  EXPERT_SELECTION: ['专家抽取方案（专业配额）', '专家确认及回避声明记录'],
  BID_EVALUATION: ['开标记录', '评标报告及评标签字材料（回流包）'],
  AWARD_DECISION: ['评标报告', '定标审批表', '中标通知书'],
  CONTRACT: ['合同文件', '合同签署及履约资料'],
  DIRECT_PURCHASE_FILING: ['直接采购备案表', '备案佐证资料（商谈报告/确认单/通知书/合同书）'],
};

export function ProjectDetailPanel({
  item,
  onClose,
  onUpdated,
  onTerminate,
  canModify = true,
  currentUsername,
  currentUserRole,
  autoOpenBidConfirm = false,
}: {
  item: ProjectManagementItem;
  onClose: () => void;
  onUpdated: () => Promise<void>;
  onTerminate?: (projectId: string, reason: string, notify: 'none' | 'accepted', keepOpenForNotice?: boolean) => Promise<void>;
  canModify?: boolean;
  currentUsername?: string;
  currentUserRole?: string;
  autoOpenBidConfirm?: boolean;
}) {
  const [selectedStageKey, setSelectedStageKey] = useState(item.currentStage);
  // 归档材料缺失豁免（M5）：后端 ARCHIVE_GATE_MISSING 时弹窗，填理由后带 waiveArchiveGate 重试。
  // 合同履约完成闸（2026-12-25）复用同一对话框与同一组豁免字段：后端 CONTRACT_PERFORMANCE_PENDING（归档材料齐全、
  // 只有履约节点未确认）同样弹它，kind 区分两道的标题与按钮文案
  const [waiveTarget, setWaiveTarget] = useState<{ kind: 'archive' | 'performance'; stageKey: ProjectWorkflowStageKey; round?: number; nextStageKey?: ProjectWorkflowStageKey; message: string } | null>(null);
  const [waiveNote, setWaiveNote] = useState('');
  const [waiving, setWaiving] = useState(false);
  const [selectedRound, setSelectedRound] = useState(item.currentRound ?? 1);
  const [bidConfirmRound, setBidConfirmRound] = useState(1);
  const { confirm, dialog } = useConfirm();

  // 本地 item 镜像 —— 上传后立即注入附件，不等父组件 onUpdated 回流
  const [localItem, setLocalItem] = useState(item);

  // 只读模式（已完成归档 / 已终止）：允许查看全部内容，禁止一切编辑/推进/上传操作
  const readOnly = item.status === 'ARCHIVED' || item.status === 'TERMINATED';
  // 操作禁用（2026-10-10 读写分级）：归档/终止只读 ∪ 非创建人只读——leader 本公司 / admin 全量
  // 可见但不可改（后端 PmiOwnershipGuard 同口径：写端点仅创建人）。展示类逻辑（时间线着色/
  // 归档横幅）仍用 readOnly，避免把 Viewer 误标成「全部已完成」。
  const actionsDisabled = readOnly || !canModify;

  // 时间轴即时刷新（2026-10-13）：面板内任一写操作（阶段推进/上传/AI 提取/公告/合同…）
  // 都以 onUpdated 收尾——包一层推进 timelineVersion，驱动 page-hero 的时间信息轴重拉。
  // 各调用点在调 onUpdated 前 DB 写已完成，故先推进再回流，列表刷新失败也不影响时间轴拿新值。
  const [timelineVersion, setTimelineVersion] = useState(0);
  const handleUpdated = useCallback(async () => {
    setTimelineVersion(v => v + 1);
    await onUpdated();
  }, [onUpdated]);

  // 核定最少供应商数量跨设备同步（账号维度服务端草稿）：他设备保存过的设置写回本机——
  // 下方确认闸按 localStorage 读取即生效
  useEffect(() => { void syncConfirmThresholdFromServer(); }, []);

  // 父组件重新渲染后同步本地镜像
  useEffect(() => {
    if (tenderFileJustDeletedRef.current) {
      tenderFileJustDeletedRef.current = false;
      // 删除采购文件后：同步非提取字段（stages等），但保持提取字段为 null
      setLocalItem((prev) => prev ? {
        ...item,
        projectOverview: null,
        bidOpeningTime: null,
        evaluationMethod: null,
      } : item);
      return;
    }
    setLocalItem(item);
  }, [item]);

  // 提取信息的本地覆盖层，与合入它的函数。两样都声明在上传队列之前：队列回调和下方的订阅都要用
  // 合入函数，前向引用会让 react-compiler 保不住记忆化（同 closeBidConfirm 处的说明）
  const [extractedInfoOverride, setExtractedInfoOverride] = useState<Partial<ExtractedInfo> | null>(null);
  /** 合入提取信息：只取非空字段，显示时覆盖在项目基本信息之上（上传即回与晚到的结果共用） */
  const applyExtractedInfo = useCallback((info: ExtractedInfo) => {
    setExtractedInfoOverride((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(info)) {
        if (v !== null && v !== undefined && v !== '') {
          next[k as keyof ExtractedInfo] = v as never;
        }
      }
      return next;
    });
  }, []);

  // 上传队列（2026-11-06 上传进度条 spec §5）：顺序逐文件+字节进度+取消/重试；
  // uploading 由队列 running 派生（原布尔 state 移除）。ctx 快照在发起时落 ref——
  // 上传中切换阶段由 clear() 中止（spec §5.3），不会错挂新阶段。
  const uploadCtxRef = useRef<{ stageKey: ProjectWorkflowStageKey; round: number } | null>(null);
  // 转后台的文字识别（2026-11-25）：附件已建好、识别在后台继续的上传，行上标「文字识别中…」，
  // 结局由下方订阅处理。跟踪在封装层统一登记（uploadProjectStageAttachment），这里不轮询。
  const [recognizingIds, setRecognizingIds] = useState<Set<string>>(new Set());
  // 单号 → 上传条目 id：事件只带单号，收尾时靠它找回是哪一行
  const extractionItemByJobRef = useRef<Map<string, string>>(new Map());
  const stageUploads = useFileUploads<UploadStageAttachmentResult>({
    uploadOne: (file, _id, onProgress, signal) => {
      const ctx = uploadCtxRef.current;
      if (!ctx) return Promise.reject(new Error('上传会话已失效，请重新发起上传'));
      return uploadProjectStageAttachment(item.id, ctx.stageKey, file, ctx.round, { onProgress, signal });
    },
    onEachDone: ({ id, result }) => {
      const key = uploadCtxRef.current?.stageKey ?? selectedStage.stageKey;
      // 立即注入本地附件列表（不等父组件刷新）
      if (result.objectKey) {
        setLocalItem(prev => {
          const newStages = prev.stages.map(s =>
            s.stageKey !== key ? s
              : { ...s, attachments: [...s.attachments, result] }
          );
          return { ...prev, stages: newStages };
        });
      }
      if (result.extractedInfo) applyExtractedInfo(result.extractedInfo);
      // 等待期内提取意外失败（后端 201 带 extractedFailed）：上传本身成功，但要让用户知道提取没成
      // （与下方订阅里 failed 事件同款文案）——否则行上显示普通「已完成」、改造前同样的失败本会报错
      if (result.extractedFailed) toast.warning('文字识别失败，可重新上传或使用 AI 提取');
      // 提取转了后台：记住这一行对应哪个单号、标成「文字识别中」；标记由下方订阅在任务收尾时移除
      if (result.extractedPending && result.pendingJobId) {
        extractionItemByJobRef.current.set(result.pendingJobId, id);
        setRecognizingIds((prev) => new Set(prev).add(id));
      }
    },
    onAllSettled: ({ done, failed }) => {
      setSelectedFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (failed > 0) toast.warning(`${failed} 个文件上传失败，可在列表中逐个重试`);
      // 后台异步刷新父组件数据（不阻塞后续分析）
      handleUpdated().catch(() => {});
      if (done === 0) return; // 全失败/全取消：不进分析，失败行保留供重试
      // AI 分析链（时机不变：整批上传动作结束时跑一次；守卫与 loadAnalysis 共用）
      setAnalysisLoading(true);
      setAnalysisError(null);
      const uploadSeq = ++analysisSeqRef.current;
      const key = uploadCtxRef.current?.stageKey ?? selectedStage.stageKey;
      void (async () => {
        try {
          const nextAnalysis = await analyzeProjectManagementItem(item.id, key);
          if (uploadSeq === analysisSeqRef.current) {
            setAnalysis(nextAnalysis);
            if (nextAnalysis.fileAnalyses && nextAnalysis.fileAnalyses.length > 0) {
              setCurrentFileIndex(nextAnalysis.fileAnalyses.length - 1);
            }
          }
        } catch (analysisErr) {
          if (uploadSeq === analysisSeqRef.current) {
            setAnalysisError(userFacingMessage(analysisErr, 'AI 分析暂不可用。'));
          }
        } finally {
          if (uploadSeq === analysisSeqRef.current) {
            setAnalysisLoading(false);
          }
        }
      })();
    },
  });
  const uploading = stageUploads.running;

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  // 同文件查重确认（2026-11-26 用户需求）：内容 sha256 命中已上传附件时先弹确认——
  // 提示核对所属步骤；确认才继续上传。ctx 快照防确认期间切换步骤错挂
  const [dupConfirm, setDupConfirm] = useState<{
    files: File[];
    ctx: { stageKey: ProjectWorkflowStageKey; round: number };
    matches: Array<{ file: File; duplicates: AttachmentDuplicateMatch[] }>;
  } | null>(null);
  const [analysis, setAnalysis] = useState<ProjectDetailAnalysis | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(true);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [currentFileIndex, setCurrentFileIndex] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 识别结束后的回流推迟（2026-11-25 裁定 A，配套的派生布尔值与冲刷 effect 在「面板里此刻有没有
  // 弹窗开着」处）：弹窗开着时立即回流父组件会换掉 item 引用，公告发布向导、流标决策向导、定标文件
  // 制作等按 item/project 重跑初始化，把用户弹回第 1 步、清掉已填内容——先推迟，弹窗全关后再回流
  // 一次。modalAnyOpenRef 是派生布尔值的实时镜像（本订阅早于全部弹窗状态声明，回调只能读 ref）。
  const deferredRefreshRef = useRef(false);
  const modalAnyOpenRef = useRef(false);

  // 订阅转后台的文字识别（pmi-extraction-tracker）。started 不处理：它在封装层同步发出，早于
  // onEachDone 记下「单号 → 上传条目 id」，「文字识别中」的标记由 onEachDone 自己加。
  useEffect(() => subscribeStageExtraction((e) => {
    if (e.type === 'started') return;
    // 先撤标记再分流：面板实例被复用到别的项目时，上一个项目任务的收尾也要落到标记上，
    // 否则那几行永远算在「识别中」
    const itemId = extractionItemByJobRef.current.get(e.jobId);
    if (itemId) {
      extractionItemByJobRef.current.delete(e.jobId);
      setRecognizingIds((prev) => { const next = new Set(prev); next.delete(itemId); return next; });
    }
    if (e.projectId !== item.id) return; // 别的项目的任务：只收尾标记，不动本项目的内容
    if (e.type === 'settled') {
      // 提取信息立即合入（本地覆盖层，不碰 item 引用）；回流父组件在弹窗开着时推迟到全关后
      if (e.extractedInfo) applyExtractedInfo(e.extractedInfo);
      if (modalAnyOpenRef.current) deferredRefreshRef.current = true;
      else handleUpdated().catch(() => {});
    } else {
      toast.warning('文字识别失败，可重新上传或使用 AI 提取');
    }
  }), [item.id, applyExtractedInfo, handleUpdated]);

  // 归属自动补全（2026-10-14 重设计：UnitSearchSelect 同款瓷片渐变面板 + 面板内搜索行，
  // portal 挂 body 防窄列裁切；原「输入框即过滤 + absolute 列表」方案废弃）
  const [projectAttributions, setProjectAttributions] = useState<Array<{ name: string; contractNumber: string | null; usageCount: number }>>([]);
  const [attrOpen, setAttrOpen] = useState(false);
  const [attrQuery, setAttrQuery] = useState('');
  const attributionInputRef = useRef<HTMLDivElement | null>(null);
  const attrPanelRef = useRef<HTMLDivElement | null>(null);
  const attrSearchRef = useRef<HTMLInputElement | null>(null);
  const [attrRect, setAttrRect] = useState<{ top: number; left: number; width: number } | null>(null);

  // 提取信息编辑状态
  const [editingField, setEditingField] = useState<string | null>(null);
  const [changeModalOpen, setChangeModalOpen] = useState(false);
  // 发布优先模式发布成功标记：向导 onPublished 先于 onClose 同步触发——
  // 无此标记 onClose 会误报「已取消发布」（2026-11-12 审计修复）
  const publishFirstDoneRef = useRef(false);
  // 变更弹窗现值（与左栏同源）：override 非空键合并（变更范围=项目基本信息，2026-11-11 用户裁定）
  const changeCurrentValues = useMemo(() => ({
    ...(item as unknown as Record<string, string | number | null>),
    ...Object.fromEntries(Object.entries(extractedInfoOverride ?? {}).filter(([, v]) => v != null && (v as string) !== '')),
  }), [item, extractedInfoOverride]);

  // 变更采购文件（2026-11-20 用户裁定）：「采购文件」阶段（最新轮）附件清单——变更弹窗
  // tenderDocument 字段单选源；当前正式盖章版标注 isCurrent（选它=无变化）
  const tenderDocOptions = useMemo(() => {
    const stages = item.stages ?? [];
    const tender = [...stages].filter((s) => s.stageKey === 'TENDER_DOCUMENT').sort((a, b) => (b.round ?? 1) - (a.round ?? 1))[0];
    if (!tender) return [];
    return (tender.attachments ?? []).filter((a): a is ProjectManagementAttachment & { id: string } => !!a.id).map((a) => ({
      id: a.id,
      fileName: a.fileName,
      objectKey: a.objectKey,
      mimeType: a.mimeType,
      uploadedAt: a.createdAt ?? '',
      isCurrent: a.id === tender.officialTenderAttachmentId,
    }));
  }, [item.stages]);

  // 变更/补遗公告发布上下文（2026-11-11）：登记成功 → 拉起向导并发布后回填记录
  const [changeWizardCtx, setChangeWizardCtx] = useState<{ category: 'change_notice' | 'addendum'; patch: Record<string, string>; recordId: string; /** 发布优先（2026-11-12）：公告成功后补登记的载荷；空=已登记只需回填 */ pendingRegister?: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> } } | null>(null);
  const [editValues, setEditValues] = useState({
    title: '',
    initiationDate: '',
    expertInfo: '',
    biddingUnits: '',
    awardedSupplier: '',
    contractAmount: '',
    demandProject: '',
    demandContractNumber: '',
    contractNumber: '',
    projectOverview: '',
    bidOpeningTime: '',
    invitedSuppliers: '',
    paymentPerformance: '',
    requesterName: '',
    requesterDepartment: '',
    procurementMethod: '',
    procurementCategory: '',
    budgetAmount: '',
    projectReason: '',
    supplierRequirements: '',
  });

  // CR-11（2026-11-12）：末臂兜底 stages 空数组——`?? stages[0]` 在空数组仍 undefined，
  // 首个消费 selectedStage.stageKey 即崩整页（数据破坏面白屏实录）。合成占位行让面板
  // 可挂载：NOT_STARTED 使 stageLocked 恒 true（完成/上传/分析闸全关，防占位阶段误操作
  // ——真实守护者是该闸而非 isCurrentStage，后者在 currentStage 保留时反而会命中）、
  // hero 视觉走 ?? 兜底。不能改早退渲染——本组件在 selectedStage 之后仍有大量 hooks，
  // 提前 return 破 hooks 顺序。
  const selectedStage = useMemo<ProjectManagementStage>(
    () =>
      // round 感知（2026-09-24 I-1）：多轮项目每轮各有一行同 stageKey——不带 round 恒命中首轮行
      localItem.stages.find(
        (stage) => stage.stageKey === selectedStageKey && (stage.round ?? 1) === selectedRound,
      ) ??
      localItem.stages.find((stage) => stage.stageKey === selectedStageKey) ??
      localItem.stages[0] ??
      ({
        id: '__no_stage__',
        stageKey: (localItem.currentStage as ProjectWorkflowStageKey | undefined) ?? 'PROCUREMENT_DEMAND',
        stageName: '暂无阶段数据',
        stageOrder: 0,
        round: localItem.currentRound ?? 1,
        status: 'NOT_STARTED',
        attachments: [],
      } satisfies ProjectManagementStage),
    [localItem.stages, selectedStageKey, selectedRound, localItem.currentStage, localItem.currentRound],
  );

  const archiveStepState = getArchiveStepState(item);
  const showArchiveStep = archiveStepState !== 'PENDING';
  const isCurrentStage = selectedStage.stageKey === localItem.currentStage && selectedRound === (localItem.currentRound ?? 1);

  // ── BP（各轮 BidProject）只读解析（fetchPmBidProjectRefs 只查不建）──
  // 驱动 03 徽标/评分标准卡/流标提示条（bpDetails/bpScoreItems 逐 BP 拉取），以及下方
  // 开标锁判定（2026-11-13 时机修正：判据换源=该轮 bp 实际阶段）。
  // 状态用于完成前预检与弹层；权威判定在服务端闸门（SCORE_STANDARD_REQUIRED）。
  const router = useRouter();
  const [bpRefs, setBpRefs] = useState<Awaited<ReturnType<typeof fetchPmBidProjectRefs>>>([]);
  const [bpDetails, setBpDetails] = useState<Record<string, BidProjectDetail>>({});
  const [bpScoreItems, setBpScoreItems] = useState<Record<string, BidScoreItem[]>>({});
  // 中标通知书送达/签收（2026-12-22 用户指令）：开标评标步骤卡的「已签收」标注数据源
  const [bpAwardLetters, setBpAwardLetters] = useState<Record<string, AwardLetterStatus[]>>({});
  const [bpDataTick, setBpDataTick] = useState(0);

  // ★ 开标锁定（2026-11-13 时机修正，spec docs/superpowers/specs/2026-11-13-pmi-bid-lock-timing-design.md）：
  // 只有真正启动开标（开标确认面板点「按时开标」→ BidProject→OPENING）才落锁——到达开标确认页
  // （阶段行 IN_PROGRESS）或延时开标（仅改 openTime）不锁。判据换源 bpRefs（该轮 BidProject 实际
  // 阶段），与后端四道闸同口径（reopenStage/change.service/ADDENDUM_BID_STARTED/mine 过滤）；
  // 流标轮（ABORTED）不锁——后端重开闸穿闸，此前按阶段行状态误锁。仍只锁「开标评标」之前的
  // 前置阶段（定标/合同后置不受锁，线下定标→扫描回填可达）。
  const isBidLocked = latestBidOpened(bpRefs);

  const isLockedByBid = (stageKey: string, round?: number) => {
    // 2026-11-05：按被判条目自身轮次定位（时间轴逐卡判定时旧轮条目此前误读当前选中轮）——
    // 锁定与否看该轮自己的开标状态（bp 实际阶段），与该轮阶段序比较
    const targetRound = round ?? selectedRound;
    if (!roundBidOpened(bpRefs, targetRound)) return false;
    const targetBidEval = localItem.stages.find(
      (s) => s.stageKey === 'BID_EVALUATION' && (s.round ?? 1) === targetRound,
    );
    // 该轮无「开标评标」阶段行（方式链差异）→ 不锁——对齐后端 reopenStage 的 if (bidEval && …) 口径
    if (!targetBidEval) return false;
    const stageOrder = localItem.stages.find(
      (s) => s.stageKey === stageKey && (s.round ?? 1) === targetRound,
    )?.stageOrder ?? Infinity;
    return stageOrder < targetBidEval.stageOrder;
  };

  // 轮次锁（2026-10-23 流标统一流）：旧轮全部只读（含已完成阶段——补传/编辑/AI 提取全关，查看与附件下载保留）
  const isPastRound = (selectedStage.round ?? 1) < (localItem.currentRound ?? 1);
  // 待补充（2026-11-09）：被越过的需求/立项不按待解锁锁死，开放补传与补录完成
  const isSupplementStage = isPendingSupplementStage(
    selectedStage,
    { stages: localItem.stages, currentStage: localItem.currentStage, currentRound: localItem.currentRound },
  );
  const stageLocked =
    (selectedStage.status === 'NOT_STARTED' && !isSupplementStage) || isLockedByBid(selectedStage.stageKey) || isPastRound;
  const stageProcessing = uploading || analysisLoading;
  // 合同步骤完成闸镜像（2026-12-22，spec 2026-12-22-contract-verify-design §3.2.4）：接口只在本轮结论为
  //「已确认写入／人工确认通过」时放行标完成；这里读到结论且未过就禁用按钮并指路「合同校验」。
  // 快照按项目＋轮次存：结论按轮隔离、面板实例会被复用到别的项目——对不上就当没读到（undefined），
  // 不拦（接口未上线/读失败时由接口闸兜底，报错文案同样指路），免得在 effect 里同步重置状态
  const [contractVerifySnapshot, setContractVerifySnapshot] = useState<{
    projectId: string; round: number; verdict: ContractVerifyRecord | null;
  } | null>(null);
  const contractVerifyRound = localItem.currentRound ?? 1;
  const contractVerify: ContractVerifyRecord | null | undefined =
    contractVerifySnapshot && contractVerifySnapshot.projectId === item.id && contractVerifySnapshot.round === contractVerifyRound
      ? contractVerifySnapshot.verdict
      : undefined;
  const contractVerifyRequired =
    selectedStage.stageKey === 'CONTRACT' && contractVerify !== undefined && !contractVerifyPassed(contractVerify);
  // 进入面板与换轮时读一次当前轮结论（弹窗内的变化经 onVerdictChange 回写快照）
  useEffect(() => {
    let alive = true;
    getContractVerify(item.id)
      .then((verdict) => { if (alive) setContractVerifySnapshot({ projectId: item.id, round: contractVerifyRound, verdict }); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [item.id, contractVerifyRound]);
  // 合同校验弹窗的正本候选：当前轮「合同」步骤的附件（校验只认本轮，接口侧同样按当前轮核对归属）
  const contractVerifyAttachments = useMemo(
    () => localItem.stages.find((s) => s.stageKey === 'CONTRACT' && (s.round ?? 1) === contractVerifyRound)?.attachments ?? [],
    [localItem.stages, contractVerifyRound],
  );
  // 合同履约（2026-12-25，spec 2026-12-25-contract-performance-design）：
  // ①「合同履约」入口出现条件 = 当前轮校验结论拆出了履约节点提案、或合同已生成节点，且校验已通过（confirmed/manual-passed）
  //    （终审 I-2/M-g：verified-pass 未确认写入时合同行还没建，点进去是「尚无合同记录」死胡同；无提案且未生成不渲染按钮，也没有闸）；
  // ② 完成闸镜像读项目下的合同台账——存在待履约节点就禁用「标记本阶段完成」并指路「合同履约」（与接口闸同口径：
  //    项目下全部未终止合同）。读失败或接口未上线时当没读到（null，不拦），由接口闸兜底——409 文案同样指路，
  //    且经 completeStageCore 弹豁免对话框。
  const [performanceContracts, setPerformanceContracts] = useState<ContractPerformanceContract[] | null>(null);
  // 请求序号：面板实例会被复用到别的项目，晚到的旧项目回包按序号丢弃
  const performanceReqSeq = useRef(0);
  const reloadPerformance = useCallback((): Promise<void> => {
    const seq = ++performanceReqSeq.current;
    const projectId = item.id;
    return listContractsByProject({ projectManagementItemId: projectId })
      .then((contracts) => { if (performanceReqSeq.current === seq) setPerformanceContracts(contracts); })
      .catch(() => { if (performanceReqSeq.current === seq) setPerformanceContracts(null); });
  }, [item.id]);
  useEffect(() => { void reloadPerformance(); }, [reloadPerformance]);
  const performancePendingCount = countPendingPerformance(performanceContracts);
  const performancePending = performancePendingCount > 0;
  const contractPerformanceRequired = selectedStage.stageKey === 'CONTRACT' && performancePending;
  const performanceProposalCount = contractVerify?.performanceNodes?.length ?? 0;
  // 已生成节点：未终止合同里任一份带履约节点（台账没读到当没有）——入口出现条件的另一半（终审 I-2）
  const hasGeneratedNodes = (performanceContracts ?? []).some((c) => c.status !== 'terminated' && (c.fulfillments ?? []).length > 0);
  const performanceContract = useMemo(() => pickPerformanceContract(performanceContracts), [performanceContracts]);
  const [contractPerformanceOpen, setContractPerformanceOpen] = useState(false);
  const canCompleteStage =
    (isCurrentStage || isSupplementStage) && selectedStage.status !== 'COMPLETED' && !stageLocked
    && !contractPerformanceRequired && !stageProcessing && !contractVerifyRequired;
  // 禁用原因挂在按钮 title 上（校验闸在前：没有校验结论时先指路「合同校验」）；履约待办的条数口径与接口 409 文案一致
  const completeBlockTitle = contractVerifyRequired
    ? '请先完成合同校验'
    : contractPerformanceRequired
      ? `还有 ${performancePendingCount} 个节点未确认，请到「合同履约」逐条确认`
      : undefined;
  const canArchive = archiveStepState === 'READY' && canModify;

	const heroVisual = STAGE_HERO_VISUAL[selectedStage.stageKey] ?? { Icon: UploadCloud, colorVar: 'var(--accent)' };
	const stepPosition = useMemo(() => {
	  const idx = localItem.stages.findIndex(
	    (s) => s.stageKey === selectedStage.stageKey && (s.round ?? 1) === selectedRound,
	  );
	  return { number: idx >= 0 ? idx + 1 : selectedStage.stageOrder, total: localItem.stages.length };
	}, [localItem.stages, selectedStage.stageKey, selectedRound, selectedStage.stageOrder]);
	const { Icon: HeroIcon } = heroVisual;
  const focusAccentClassName = `pm-stage-accent--${selectedStage.stageKey.toLowerCase()}`;

  // ── 流标提示条（2026-10-21）：投标侧已流标而 PMI 仍 ACTIVE——按当前轮对齐，防 reproc 后旧轮误报 ──
  const currentRoundBp = bpRefs.find((r) => r.round === (item.currentRound ?? 1)) ?? null;
  const abortedRiskNote = currentRoundBp ? bpDetails[currentRoundBp.id]?.riskNote ?? '' : '';
  // 流标公告定时待发（2026-12-02 用户需求）：流标先行路径（开标确认面板「流标」→ 直接编写
  // 流标公告）在公告到点发布前投标侧尚未流标——上方「已流标等待收尾」提示条无判据、页面
  // 零反馈；此字段先亮「已定时待发」状态（errorMessage=定时被拦原因，处理前不会发布）
  const failedBidNoticeScheduled = currentRoundBp?.failedBidNoticeScheduled ?? null;
  // 2026-10-28 二轮隔离：历史轮的开标/获取时间改读该轮 BidProject 快照（轮次切换时自 PMI 迁入）；
  // 当前轮读 PMI 字段（轮次切换已清空，逐步重填）
  const pastRoundBpRef = isPastRound ? bpRefs.find((r) => r.round === selectedRound) ?? null : null;
  const roundTimeDisplay = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
  // CR-10（2026-11-12）：三臂对齐后端 reproc 流标闸（project-management.service CR-03）——
  // abortedAt 显式列臂补齐后，联动流标（note 前缀「项目终止联动流标（」不匹配 startsWith）
  // 归档后的行横幅不再隐身、再次采购入口可达；前缀启发式臂保留兜存量（列落地前行该列全 null）。
  const abortedAtMark = currentRoundBp ? bpDetails[currentRoundBp.id]?.abortedAt ?? null : null;
  const bidAborted =
    item.status === 'ACTIVE' &&
    (currentRoundBp?.stage === 'ABORTED' ||
      !!abortedAtMark ||
      (currentRoundBp?.stage === 'ARCHIVED' && abortedRiskNote.startsWith('流标')));
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const refs = await fetchPmBidProjectRefs(item.id);
        if (cancelled) return;
        setBpRefs(refs);
        const details: Record<string, BidProjectDetail> = {};
        const itemsMap: Record<string, BidScoreItem[]> = {};
        const lettersMap: Record<string, AwardLetterStatus[]> = {};
        await Promise.all(
          refs.map(async (r) => {
            const d = await getBidProjectDetail(r.id).catch(() => null);
            if (!d) return;
            details[r.id] = d;
            const letters = await getAwardLetterStatus(r.id).catch(() => null);
            if (letters && letters.length > 0) lettersMap[r.id] = letters;
            // 办法=none（不评分）免评分项，无需拉取评分项
            if (d.evaluationMethod !== 'none') {
              const its = await listScoreItems(r.id).catch(() => null);
              if (its) itemsMap[r.id] = its;
            }
          }),
        );
        if (cancelled) return;
        setBpDetails(details);
        setBpScoreItems(itemsMap);
        setBpAwardLetters(lettersMap);
      } catch {
        // 徽标/卡片数据尽力而为——失败不阻塞抽屉，服务端闸门兜底
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id, bpDataTick]);

  type ScoreGateStatus = 'unlinked' | 'exempt' | 'ok' | 'incomplete' | 'unknown';
  const scoreStatusForRound = useCallback((round: number): ScoreGateStatus => {
    const ref = bpRefs.find((r) => r.round === round);
    if (!ref) return 'unlinked';
    if (bpDetails[ref.id]?.evaluationMethod === 'none') return 'exempt';
    const items = bpScoreItems[ref.id];
    if (!items) return 'unknown';
    const scoring = items.filter((it) => !isPassFailCategory(it.category));
    const sum = scoring.reduce((s, it) => s + Number(it.maxScore), 0);
    // 2026-09-28 与后端配满口径同步：无得分点，或 Σ得分点满分 ≠ 项满分（容差 0.05）均算未配齐
    const pointsIncomplete = scoring.some((it) => {
      const pts = it.points ?? [];
      if (pts.length === 0) return true;
      const s = pts.reduce((acc, p) => acc + Number(p.fullScore), 0);
      return Math.abs(s - Number(it.maxScore)) > 0.05;
    });
    // 容差 0.05 与服务端 ScoreStandardValidator 同口径（Decimal 十分位求和浮点误差）
    if (scoring.length === 0 || Math.abs(sum - 100) > 0.05 || pointsIncomplete) return 'incomplete';
    return 'ok';
  }, [bpRefs, bpDetails, bpScoreItems]);

  // 评分标准面板（2026-12-16 用户裁定：03 进行中卡「评分标准」独立入口删除，编制走完成向导 Step2
  // 对照确认——面板仅剩 U1〔2026-11-23〕已完成卡「查看评分标准」只读入口，恒 viewOnly）
  const [scorePanelRound, setScorePanelRound] = useState<number | null>(null);
  const closeScorePanel = () => setScorePanelRound(null);
  // 2026-12-14：03 采购文件前移唱标字段配置面板（z-[500] overlay，首位供应商提交或开标后自动转只读查看）
  const [openingFieldsPanelRound, setOpeningFieldsPanelRound] = useState<number | null>(null);
  const [openingFieldsPanelViewOnly, setOpeningFieldsPanelViewOnly] = useState(false);
  const closeOpeningFieldsPanel = () => { setOpeningFieldsPanelRound(null); setOpeningFieldsPanelViewOnly(false); };
  const openOpeningFieldsPanel = (round: number, viewOnly: boolean) => {
    setOpeningFieldsPanelRound(round);
    setOpeningFieldsPanelViewOnly(viewOnly);
  };
  const isOpeningFieldsEditable = useCallback((round: number) => {
    if (actionsDisabled) return false;
    if (round !== (localItem.currentRound ?? 1)) return false;
    const ref = bpRefs.find((r) => r.round === round);
    if (!ref) return true;
    const detail = bpDetails[ref.id];
    const stage = detail?.stage ?? ref.stage;
    if (OPENING_FIELD_LOCKED_STAGES.includes(stage)) return false;
    if ((detail?.submittedBidCount ?? 0) > 0) return false;
    return true;
  }, [actionsDisabled, localItem.currentRound, bpRefs, bpDetails]);
  // 03 完成向导（2026-09-26 用户裁定：强制）——「标记本阶段完成」先走「选/传正式盖章版文件
  // → 对照确认评分标准」两步向导，确认后才落完成；关闭/取消=阶段不动（服务端双闸兜底）
  const [tenderWizardRound, setTenderWizardRound] = useState<number | null>(null);
  // Esc 关闭评分标准面板（开标确认面板同款 z-[500] overlay；内部 workbench Modal z-[600] 盖过）
  useEffect(() => {
    if (scorePanelRound == null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeScorePanel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [scorePanelRound]);
  useEffect(() => {
    if (openingFieldsPanelRound == null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeOpeningFieldsPanel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openingFieldsPanelRound]);

  const stageFileAnalysis = useMemo(
    () => analysis?.fileAnalyses ?? [],
    [analysis],
  );

  const currentFileAnalysis = stageFileAnalysis[currentFileIndex];

  // 步骤分析 state（覆盖全部阶段——analyze-step 按阶段取真实数据源；2026-10-13 起
  // 兼并原「阶段合规审查」区块，本面板仅保留这一个分析视图）
  const [stepAnalysisContent, setStepAnalysisContent] = useState('');
  const [stepAnalysisLoading, setStepAnalysisLoading] = useState(false);
  const [stepAnalysisError, setStepAnalysisError] = useState<string | null>(null);
  const [stepAnalysisEmpty, setStepAnalysisEmpty] = useState(false);
  const [stepAnalysisTab, setStepAnalysisTab] = useState<'step' | 'file'>('file');

  // 用于触发文件分析刷新的计数器（仅在文件上传后增加）
  const [summaryRefreshing, setSummaryRefreshing] = useState(false);
  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [tenderWriteStageAction, setTenderWriteStageAction] = useState<string | null>(null);
  const [aiExtracting, setAiExtracting] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<{ type: 'success' | 'warning' | 'error'; message: string } | null>(null);
  const [supplierExtractOpen, setSupplierExtractOpen] = useState(false);
  const [expertExtractOpen, setExpertExtractOpen] = useState(false);
  const [announcementPublishOpen, setAnnouncementPublishOpen] = useState(false);
  const [announcementCategory, setAnnouncementCategory] = useState<'procurement_document' | 'failed_bid' | 'winning_bid' | 'change_notice' | 'addendum'>('procurement_document');
  const [bidConfirmOpen, setBidConfirmOpen] = useState(false);
  /** 开标确认面板只读态（2026-12-07）：旧轮「开标评标」已完成卡「查看开标确认」入口置 true——
   *  流标再采后历史轮次整体锁定，面板全区块展示但修改入口收起；既有打开路径（进行中步骤卡、
   *  流标提示条、深链）恒为当前轮可编辑态。 */
  const [bidConfirmViewOnly, setBidConfirmViewOnly] = useState(false);
  /** 开标确认面板统一关闭（2026-11-13 时机修正）：面板内任何变更（按时/延时开标·流标·归档）
   *  关闭时回流——bpRefs 重拉驱动锁态翻转；handleUpdated 重拉列表与 PMI 字段（延时后开标时间同步值）。
   *  面板是模态覆盖层，打开期间父层不可交互，关闭即刷新足够即时。
   *  须声明在 bidConfirmOpen/bpDataTick 之后——前向引用会让 react-compiler 放弃本组件记忆化。 */
  const closeBidConfirm = useCallback(() => {
    setBidConfirmOpen(false);
    setBpDataTick((t) => t + 1);
    handleUpdated().catch(() => {});
  }, [handleUpdated]);
  const [abortRestartOpen, setAbortRestartOpen] = useState(false);
  // 深链自动弹开标确认面板（一次性：触发后即清标记，关闭后不复发）
  const autoOpenedBidConfirm = useRef(false);
  useEffect(() => {
    if (autoOpenBidConfirm && canModify && !autoOpenedBidConfirm.current) {
      autoOpenedBidConfirm.current = true;
      setBidConfirmViewOnly(false);
      setBidConfirmOpen(true);
    }
  }, [autoOpenBidConfirm, canModify]);
  const [awardFileMakerOpen, setAwardFileMakerOpen] = useState(false);
  // 合同校验弹窗（2026-12-22，spec 2026-12-22-contract-verify-design）：流程卡「合同校验」打开
  const [contractVerifyOpen, setContractVerifyOpen] = useState(false);
  // 09 直接采购备案表编写弹窗（2026-09-28，附件6）
  const [filingWriteOpen, setFilingWriteOpen] = useState(false);
  // 供应商参与（非谈判）：公告自动收集的参与供应商名单，优先于手动维护的 invitedSuppliers
  const [participantNames, setParticipantNames] = useState<string | null>(null);
  /** 参与供应商结构化行（公告型口径 2026-11-26）：null=未加载/无本轮公告（回落字符串路径） */
  const [participantData, setParticipantData] = useState<{ announcementId: string | null; suppliers: Participant[] } | null>(null);
  const [editingFile, setEditingFile] = useState<{ attachmentId: string; fileName: string; stageKey: ProjectWorkflowStageKey } | null>(null);

  // 选中步骤的实时镜像：异步回调（如弹窗上传后的回填）需以"响应到达时"的选中态判定，
  // 闭包里的 selectedStageKey 快照在等待期间会过期
  const selectedStageKeyRef = useRef(selectedStageKey);
  const selectedRoundRef = useRef(selectedRound);
  useEffect(() => { selectedStageKeyRef.current = selectedStageKey; }, [selectedStageKey]);
  useEffect(() => { selectedRoundRef.current = selectedRound; }, [selectedRound]);
  // 当前项目 id 的实时值。慢请求转后台后可能晚几分钟才回来，届时面板实例可能已被复用到别的项目
  //（深链直切详情不换实例）：晚到的结果据此丢弃，不写进别的项目（2026-11-25）
  const itemIdRef = useRef(item.id);
  useEffect(() => { itemIdRef.current = item.id; }, [item.id]);
  /** 请求发出后用户没有换项目、换步骤：晚到的完成结果才替用户跳到下一步 */
  const viewerStayed = (projectId: string, selectionAtRequest: string) =>
    itemIdRef.current === projectId && `${selectedStageKeyRef.current}|${selectedRoundRef.current}` === selectionAtRequest;
  const tenderFileJustDeletedRef = useRef(false); // 删除采购文件时标记，阻止 useEffect[item] 恢复提取字段

  // Load project attributions for autocomplete
  useEffect(() => {
    fetchProjectAttributions()
      .then(setProjectAttributions)
      .catch(() => setProjectAttributions([]));
  }, []);

  // 供应商参与：拉取公告自动收集的参与供应商（下载采购文件 ∪ 登记的项目供应商 ∪ 确认意向）。
  // 发布公告的方式（询比/谈判/竞价）拉「参与的供应商」；邀请类（邀请招标/直接采购）
  // 走「邀请的供应商」手动维护，不覆盖（2026-11-12 流程互换）。
  // 30s 轮询 + 回前台即时刷新（2026-11-13，同公告投标情况口径）：供应商确认意向后此处自动跟进
  useEffect(() => {
    setParticipantNames(null);
    setParticipantData(null);
    if (!item?.projectCode || ['邀请招标', '直接采购'].includes(item.procurementMethod)) return;
    let alive = true;
    const loadParticipants = () => getProjectParticipants(item.projectCode!)
      .then((r) => {
        if (alive) {
          setParticipantNames(r.suppliers.length > 0 ? r.suppliers.map((s) => s.supplierName).join('、') : null);
          setParticipantData({ announcementId: r.announcementId, suppliers: r.suppliers });
        }
      })
      .catch(() => undefined); // 拉取失败静默回落手动值，不阻塞详情
    loadParticipants();
    const timer = setInterval(loadParticipants, 30_000);
    const onVisible = () => { if (document.visibilityState === 'visible') loadParticipants(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [item?.projectCode, item?.procurementMethod]);

  // 公告型供应商参与口径（2026-11-26 用户裁定）：只计入「拟参与」供应商、右侧两态徽章
  // （确认参与→已投递标书）；确认开标或到开标时间后收窄为已投递——与开标确认面板同源
  // （读侧计算：PMI bidOpeningTime 唯一权威，30s 参与轮询重算；无本轮公告回落手动/同步值）
  const participantBidOpeningTime = extractedInfoOverride?.bidOpeningTime ?? item?.bidOpeningTime ?? null;
  // 到点切换双驱动（C12 同款）：participantData 每 30s 轮询换新引用之外，再挂独立心跳——
  // 参与轮询持续失败（API 故障）时，开标时点收窄仍按本地时钟准时切换
  const [participantTick, setParticipantTick] = useState(0);
  useEffect(() => {
    if (!participantBidOpeningTime) return;
    const t = setInterval(() => setParticipantTick((v) => v + 1), 30_000);
    return () => clearInterval(t);
  }, [participantBidOpeningTime]);
  const participantOpened = useMemo(
    () => isOpeningPassed({ openTime: participantBidOpeningTime, now: Date.now() }),
    [participantBidOpeningTime, participantData, participantTick],
  );
  const participantDisplayRows = useMemo(() => {
    if (!isPublicEnrollMethod(item?.procurementMethod)) return null;
    if (!participantData || participantData.announcementId === null) return null;
    return filterPublicEnrollRows(participantData.suppliers, participantOpened).map((s) => ({
      name: s.supplierName,
      status: s.submitted ? `已投递${bidDocumentLabel(item?.procurementMethod)}` : '已确认参与',
      tone: (s.submitted ? 'green' : 'blue') as 'blue' | 'green',
    }));
  }, [item?.procurementMethod, participantData, participantOpened]);

  const filteredAttributions = projectAttributions.filter((attr) =>
    attr.name.toLowerCase().includes(attrQuery.trim().toLowerCase()),
  );

  // Reset file index when stage changes
  useEffect(() => {
    setCurrentFileIndex(0);
    // Clear selected files and reset file input when stage changes
    setSelectedFiles([]);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [selectedStage.stageKey]);

  /** 开面板：视口翻转定位（下方放不下且上方够 → 向上弹），宽度下限 280 保证带合同号 meta 可读 */
  const toggleAttrDropdown = () => {
    if (attrOpen) { setAttrOpen(false); setAttrQuery(''); return; }
    const r = attributionInputRef.current?.getBoundingClientRect();
    if (!r) return;
    const POP_H = 260;
    const flip = r.bottom + POP_H + 8 > window.innerHeight && r.top > POP_H + 16;
    setAttrRect({ top: flip ? r.top - POP_H - 8 : r.bottom + 8, left: r.left, width: Math.max(r.width, 280) });
    setAttrOpen(true);
    setTimeout(() => attrSearchRef.current?.focus(), 0);
  };
  const closeAttrDropdown = () => { setAttrOpen(false); setAttrQuery(''); };
  const pickAttribution = (name: string, contractNumber?: string | null) => {
    setEditValues((prev) => ({ ...prev, demandProject: name, ...(contractNumber ? { demandContractNumber: contractNumber } : {}) }));
    closeAttrDropdown();
  };
  useEffect(() => {
    if (!attrOpen) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!attrPanelRef.current?.contains(t) && !attributionInputRef.current?.contains(t)) closeAttrDropdown();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeAttrDropdown(); };
    const onScrollAway = (e: Event) => { if (attrPanelRef.current?.contains(e.target as Node)) return; closeAttrDropdown(); };
    const onResize = () => closeAttrDropdown();
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScrollAway, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScrollAway, true);
      window.removeEventListener('resize', onResize);
    };
  }, [attrOpen]);

  // 文件分析：组件挂载或切换阶段时加载（使用缓存）
  // 上传后的分析由 uploadStageFiles 直接调用，避免 useEffect 竞态
  const analysisSeqRef = useRef(0);
  const loadAnalysis = useCallback((refresh = false) => {
    const seq = ++analysisSeqRef.current;
    setAnalysisLoading(true);
    setAnalysis(null); // 清旧步骤的分析，避免切换步骤后仍展示上一阶段文件分析
    setAnalysisError(null);
    analyzeProjectManagementItem(item.id, selectedStage.stageKey, refresh)
      .then((nextAnalysis) => {
        if (seq !== analysisSeqRef.current) return; // 已切换步骤：旧响应丢弃
        setAnalysis(nextAnalysis);
      })
      .catch((error) => {
        if (seq !== analysisSeqRef.current) return;
        setAnalysisError(userFacingMessage(error, 'AI 分析暂不可用。'));
      })
      .finally(() => {
        if (seq !== analysisSeqRef.current) return;
        setAnalysisLoading(false);
      });
  }, [item.id, selectedStage.stageKey]);

  useEffect(() => {
    loadAnalysis();
  }, [loadAnalysis]);

  // 弹窗内产生阶段附件（采购邀请书挂档等）→ 拉最新项目数据注入本地镜像 + 重拉文件分析
  //（附件变化使后端阶段分析指纹失效并重算；不刷新 analysis 会停留在旧的空结果，文件分析 Tab 不出现）
  const reloadItemAttachments = useCallback(() => {
    fetchProjectManagementList()
      .then((list) => {
        const fresh = (list as Array<typeof item>).find((p) => p.id === item.id);
        if (fresh) setLocalItem((prev) => ({ ...prev, ...fresh }));
      })
      .catch(() => undefined);
    loadAnalysis();
  }, [item.id, loadAnalysis]);

  // 步骤分析：切换阶段时加载（仅已完成阶段——进行中数据未定型，分析无意义且易误导）
  const stepAnalysisSeqRef = useRef(0);
  const loadStepAnalysis = useCallback((refresh = false) => {
    // 步骤分析仅对「已完成」阶段开放：进行中/待解锁阶段数据未定，分析无意义且易误导
    // 序号先取：切到未完成的步骤同样作废在途的请求，否则上一步骤晚到的分析会写进这一步
    const seq = ++stepAnalysisSeqRef.current;
    if (selectedStage.status !== 'COMPLETED') {
      setStepAnalysisContent('');
      setStepAnalysisEmpty(true);
      setStepAnalysisError(null);
      return;
    }
    setStepAnalysisLoading(true);
    setStepAnalysisError(null);
    // 2026-10-28 二轮隔离：按选中轮取该轮步骤数据（历史轮查看不混入当前轮产物）
    analyzeProjectStep(item.id, selectedStage.stageKey, refresh, selectedStage.round ?? undefined)
      .then((res) => {
        if (seq !== stepAnalysisSeqRef.current) return; // 已切换步骤：旧响应丢弃
        setStepAnalysisContent(res.content);
        setStepAnalysisEmpty(res.empty);
      })
      .catch((error) => {
        if (seq !== stepAnalysisSeqRef.current) return;
        setStepAnalysisError(userFacingMessage(error, '步骤分析暂不可用。'));
        setStepAnalysisContent('');
        setStepAnalysisEmpty(false);
      })
      .finally(() => {
        if (seq !== stepAnalysisSeqRef.current) return;
        setStepAnalysisLoading(false);
      });
  }, [item.id, selectedStage.stageKey, selectedStage.status, selectedStage.round]);

  useEffect(() => {
    setStepAnalysisContent('');
    setStepAnalysisEmpty(false);
    setStepAnalysisError(null);
    // 切换阶段回到默认 Tab：文件分析在前（用户更关注阶段文件内容）
    setStepAnalysisTab('file');
    loadStepAnalysis();
  }, [loadStepAnalysis]);

  // 需求/立项两步分析进页预热（2026-11-24 用户裁定）：项目建立进入详情页即后台发起
  // 采购需求/采购立项两步的文件分析与步骤分析——服务端按指纹缓存（analyze/analyze-step
  // 同款端点），用户点开这两步时命中缓存即时出结果，不必等点击才开始跑 AI。
  // 跳过当前选中步骤（常规加载路径已在跑，重复请求会双跑 LLM）；纯预热不驱动 UI
  // state，失败静默（用户点开时常规路径自会再试）；每项目每次打开只预热一轮。
  const earlyStagesWarmedRef = useRef<string | null>(null);
  useEffect(() => {
    if (earlyStagesWarmedRef.current === item.id) return;
    earlyStagesWarmedRef.current = item.id;
    for (const key of ['PROCUREMENT_DEMAND', 'INITIATION'] as const) {
      if (key === selectedStageKeyRef.current) continue;
      void analyzeProjectManagementItem(item.id, key).catch(() => undefined);
      void analyzeProjectStep(item.id, key).catch(() => undefined);
    }
  }, [item.id]);

  /** 完成链主体（markStageCompleted 与 03 完成向导确认共用）：updateStage + 推进 + 豁免对话框。
   *  返回结果供向导前台反馈（面板错误区在向导 overlay 后面，向导须自行 toast）。
   *  waitMs：关不掉的弹窗（直接采购完成确认）里发起时传上限——等待时长不能跟着转后台的任务走 */
  const completeStageCore = async (stage: ProjectManagementStage, extra?: { directOverview?: string; directOpeningTime?: string }, waitMs?: number): Promise<{ ok: boolean; message?: string; waived?: boolean }> => {
    setSubmitting(true);
    setErrorMessage(null);
    // Determine the next stage BEFORE try/catch so the catch (豁免对话框) block can also read it
    const currentIndex = localItem.stages.findIndex(
      (s) => s.stageKey === stage.stageKey,
    );
    const nextStageKey: ProjectWorkflowStageKey | undefined = localItem.stages[currentIndex + 1]?.stageKey;
    // 这次请求发出时的项目与所选步骤：标记完成可能转后台、晚几分钟才回来
    const selectionAtRequest = `${selectedStageKeyRef.current}|${selectedRoundRef.current}`;
    try {

      // 供应商邀请阶段：带上确认页设置的满足数量（后端按回执实数核验，未达标返回 x/N 明确提示）；
      // 直接采购恒为 1（2026-11-18 用户裁定：单一供应商 1/1 即达标，不读全局设置）
      const inviteMethod = bpRefs.find((r) => r.round === (stage.round ?? 1))?.procurementMethod ?? item.procurementMethod;
      const confirmThreshold = inviteMethod === '直接采购' ? 1 : (Number(localStorage.getItem('supplier-confirm-threshold')) || 3);
      await updateProjectStage(item.id, stage.stageKey, {
        status: 'COMPLETED',
        round: stage.round ?? 1, // 多轮项目按被点行的轮次落行（2026-09-24 I-1）
        ...(stage.stageKey === 'SUPPLIER_INVITATION' ? { confirmedThreshold: confirmThreshold } : {}),
        ...extra, // 直接采购 03 确认值（随完成调用落库，2026-11-18）
      }, waitMs != null ? { maxWaitMs: waitMs } : undefined);
      await handleUpdated();

      // Auto-advance to the next stage; useEffect on selectedStageKey triggers analysis。
      // 期间用户换了项目或步骤的，不替用户跳
      if (nextStageKey && viewerStayed(item.id, selectionAtRequest)) {
        setSelectedStageKey(nextStageKey);
      }
      return { ok: true };
    } catch (error) {
      // 期间面板已换到别的项目：不在别人的面板上弹豁免框、报错（在豁免框里点确认会落到新项目上）
      if (itemIdRef.current !== item.id) return { ok: false };
      // 归档必选材料缺失 → 弹豁免对话框（而非裸抛后端报错文案）；
      // 合同履约未完成（归档材料齐全、只有节点未确认）走同一个对话框——豁免字段与归档闸同一组（2026-12-25）
      const errCode = (error as Error & { code?: string }).code;
      if (errCode === 'ARCHIVE_GATE_MISSING' || errCode === 'CONTRACT_PERFORMANCE_PENDING') {
        setWaiveTarget({
          kind: errCode === 'ARCHIVE_GATE_MISSING' ? 'archive' : 'performance',
          stageKey: stage.stageKey,
          round: stage.round ?? 1,
          nextStageKey,
          message: userFacingMessage(error, ''),
        });
        setWaiveNote('');
        return { ok: false, waived: true };
      }
      const message = userFacingMessage(error, '更新阶段失败。');
      setErrorMessage(message);
      return { ok: false, message };
    } finally {
      setSubmitting(false);
    }
  };

  // 直接采购 03（谈判文件）完成确认弹窗（2026-11-18 用户裁定）：完成前 AI 综合分析
  // 需求/立项/谈判文件三步骤全部文件 → 项目概况/开标时间供确认可改
  // （「采购文件获取时间」项已随字段退役删除，2026-11-20 用户裁定）。
  // 声明于 completeStageCore 之后、markStageCompleted 之前——react-compiler 前向引用防御
  //（memory：web-react-compiler-forward-ref，useCallback/闭包引用声明在后的绑定曾报 Cannot access）。
  const [directConfirmStage, setDirectConfirmStage] = useState<ProjectManagementStage | null>(null);
  const [directAnalysisLoading, setDirectAnalysisLoading] = useState(false);
  const [directOverview, setDirectOverview] = useState('');
  const [directOpeningTime, setDirectOpeningTime] = useState('');
  const [directFilesNote, setDirectFilesNote] = useState('');
  const [directCompleting, setDirectCompleting] = useState(false);
  const [directPolishing, setDirectPolishing] = useState(false);
  /** 开标时间选择器下限（弹窗打开时重算；render 期禁不纯调用） */
  const directOpeningMin = useMemo(
    () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16),
    [directConfirmStage],
  );

  /** 项目概况 AI 优化：基于当前内容润色（polishInitiationField projectOverview 轨） */
  const polishDirectOverview = async () => {
    const cur = directOverview.trim();
    if (!cur) { toast.error('请先填写项目概况的初步内容，再进行优化'); return; }
    setDirectPolishing(true);
    try {
      const { polished } = await polishInitiationField({
        field: 'projectOverview',
        text: cur,
        projectContext: { title: item.title, method: item.procurementMethod },
      });
      setDirectOverview(polished);
    } catch (e) {
      toast.error(userFacingMessage(e, '优化失败，请稍后重试'));
    } finally {
      setDirectPolishing(false);
    }
  };

  /** 打开直接采购完成确认：先校验本步骤已有文件，再调综合分析端点填充弹窗 */
  const openDirectConfirm = async (stage: ProjectManagementStage) => {
    const round = stage.round ?? 1;
    const stageFiles = localItem.stages.find((s) => s.stageKey === 'TENDER_DOCUMENT' && (s.round ?? 1) === round)?.attachments ?? [];
    if (stageFiles.length === 0) {
      toast.error('请先在「谈判文件」步骤上传文件，再标记本阶段完成');
      return;
    }
    setDirectConfirmStage(stage);
    setDirectOverview('');
    setDirectOpeningTime('');
    setDirectFilesNote('');
    setDirectAnalysisLoading(true);
    // 上限 180 秒（2026-11-25）：分析转后台后最长可等 20 分钟，本弹窗分析期间关不掉，等待时长不能跟着
    // 任务走——与改造前自带的 180 秒兜底同量级；到点抛「后台仍在执行」提示并关掉弹窗，重开可走服务端缓存
    try {
      const r = await analyzeDirectProcurement(item.id, round, undefined, { maxWaitMs: DIRECT_ANALYSIS_MAX_WAIT_MS });
      if (itemIdRef.current !== item.id) return; // 期间面板已换项目：不写，弹窗由 finally 关掉
      setDirectOverview(r.projectOverview ?? '');
      setDirectOpeningTime(zhToDatetimeLocal(r.bidOpeningTime) ?? '');
      // 缓存命中（文件未变更）：直接加载上次结果不重析（2026-11-18 用户裁定）
      const base = r.cached
        ? '文件未变更，已加载上次分析结果'
        : r.filesAnalyzed?.length ? `已分析 ${r.filesAnalyzed.length} 个文件` : '';
      const failed = r.filesFailed?.length ? `${r.filesFailed.length} 个文件解析失败（已跳过）` : '';
      // 上传的文字识别还在后台进行：说明一声。这里确认的值不会被它盖掉——
      // 服务端的条件写入不覆盖任务开始后被人工改过的字段
      const recognizing = recognizingIds.size > 0 || pendingStageExtractions(item.id) > 0
        ? '文件文字识别仍在后台进行，不会覆盖本弹窗确认的内容'
        : '';
      setDirectFilesNote([base, failed, recognizing].filter(Boolean).join(' · '));
    } catch (e) {
      if (itemIdRef.current === item.id) toast.error(userFacingMessage(e, '综合分析失败，请重试'));
      setDirectConfirmStage(null);
    } finally {
      // 分析可能转后台、晚几分钟才回来：期间面板已换到别的项目，这个弹窗就不能再用了（确认会落到新项目上）
      if (itemIdRef.current !== item.id) setDirectConfirmStage(null);
      setDirectAnalysisLoading(false);
    }
  };

  /** 确认：确认值随完成调用落库（updateStage 直采轨——PATCH extracted-info 有 CHANGE_ONLY 闸，
   *  人工直改被拦；完成链是服务端受控写路径）；
   *  开标时间选择器值（datetime-local）转中文格式入库，与基本信息编辑同口径 */
  const confirmDirectCompletion = async () => {
    if (!directConfirmStage) return;
    setDirectCompleting(true);
    // 上限 120 秒：提交期间弹窗关不掉，等待时长不能跟着转后台的任务走；到点抛「后台仍在执行」
    // 提示、弹窗关闭——完成在后台继续，稍后刷新可见（与豁免完成同口径）
    try {
      const overview = directOverview.trim();
      const openingZh = datetimeLocalToZh(directOpeningTime) ?? '';
      const r = await completeStageCore(directConfirmStage, {
        ...(overview ? { directOverview: overview } : {}),
        ...(openingZh ? { directOpeningTime: openingZh } : {}),
      }, STAGE_COMPLETE_MAX_WAIT_MS);
      if (!r.ok && r.message) toast.error(r.message);
      setDirectConfirmStage(null);
    } catch (e) {
      toast.error(userFacingMessage(e, '信息保存失败'));
    } finally {
      setDirectCompleting(false);
    }
  };

  const markStageCompleted = async (stage: ProjectManagementStage) => {
    if (actionsDisabled) { toast.info('当前为查看模式，不能修改'); return; }
    if (isPastRound) { toast.warning('该步骤属已完成的历史轮次，仅供查看'); return; }
    if (isLockedByBid(stage.stageKey)) { toast.warning('开标已确认，前置步骤已锁定'); return; }
    // 03 采购文件完成向导（2026-09-26 用户裁定：强制且不可豁免）——先选/传正式盖章版，再左预览
    // 右配置对照确认评分标准才落完成；原「评分标准 incomplete 拦截」并入向导 Step2；服务端
    // OFFICIAL_TENDER_REQUIRED + SCORE_STANDARD_REQUIRED 双闸不变。
    if (stage.stageKey === 'TENDER_DOCUMENT') {
      // 直接采购（2026-11-18 用户裁定）：03（谈判文件）不走正式盖章版/评分标准向导——
      // 走综合分析确认弹窗；其余方式维持 03 完成向导（正式文件+评分标准双闸不变）
      const roundMethod = bpRefs.find((r) => r.round === (stage.round ?? 1))?.procurementMethod ?? item.procurementMethod;
      if (roundMethod === '直接采购') {
        void openDirectConfirm(stage);
        return;
      }
      setTenderWizardRound(stage.round ?? 1);
      return;
    }
    // P1-14（走查④）：开标评标是核心阶段——完成后推进定标不可逆，误点/连点会把整段
    // 开评标流程跳过（走查实测：完成专家抽取后连点第二次直接 COMPLETED 本阶段，与
    // BidProject 状态脱节）。加确认门槛。
    if (stage.stageKey === 'BID_EVALUATION'
        && !(await confirm({ message: '确认「开标评标」阶段已全部完成（开标、评标、签字、回流均已收尾）？完成后将进入定标阶段。', danger: true }))) {
      return;
    }
    await completeStageCore(stage);
  };

  // 豁免归档闸门并重试完成：waiveArchiveGate=true + note 留痕（M5）；合同履约完成闸的豁免同此（kind 区分文案）
  const confirmWaiveAndComplete = async () => {
    if (!waiveTarget) return;
    if (!waiveNote.trim()) { toast.error('请填写豁免理由'); return; }
    setWaiving(true);
    const waiveKind = waiveTarget.kind;
    // 这次请求发出时的项目与所选步骤：豁免完成可能转后台、晚几分钟才回来。
    // 上限 120 秒：本弹窗提交期间关不掉，等待时长不能跟着任务走（与改造前代理档同量级）；
    // 到点抛「后台仍在执行」提示——完成在后台继续，稍后刷新可见
    const selectionAtRequest = `${selectedStageKeyRef.current}|${selectedRoundRef.current}`;
    try {
      await updateProjectStage(item.id, waiveTarget.stageKey, {
        status: 'COMPLETED',
        round: waiveTarget.round, // 多轮项目按被点行的轮次落行（2026-09-24 I-1）
        waiveArchiveGate: true,
        note: waiveNote.trim(),
      }, { maxWaitMs: STAGE_COMPLETE_MAX_WAIT_MS });
      await handleUpdated();
      // 期间用户换了项目或步骤的，不替用户跳
      if (waiveTarget.nextStageKey && viewerStayed(item.id, selectionAtRequest)) setSelectedStageKey(waiveTarget.nextStageKey);
      setWaiveTarget(null);
      setWaiveNote('');
      toast.success(waiveKind === 'performance' ? '已豁免履约检查并完成该阶段' : '已豁免归档检查并完成该阶段');
    } catch (error) {
      toast.error(userFacingMessage(error, '豁免失败'));
    } finally {
      setWaiving(false);
    }
  };

  const startUploadQueue = (files: File[], ctx: { stageKey: ProjectWorkflowStageKey; round: number }) => {
    setErrorMessage(null);
    uploadCtxRef.current = ctx;
    stageUploads.start(files);
  };

  const uploadStageFiles = () => {
    if (actionsDisabled) return; // 只读（归档/终止/非创建人）
    if (isPastRound) { toast.warning('该步骤属已完成的历史轮次，仅供查看'); return; }
    if (isLockedByBid(selectedStage.stageKey)) { toast.warning('开标已确认，文件不可上传'); return; }
    if (selectedFiles.length === 0) {
      setErrorMessage('请先选择要上传的文件。');
      return;
    }

    if (stageLocked) {
      setErrorMessage('请先完成上一阶段后再上传当前阶段材料。');
      return;
    }

    const ctx = { stageKey: selectedStage.stageKey, round: selectedStage.round ?? 1 };

    // 同文件查重（2026-11-26 用户需求）：与本项目已上传的全部文件按内容 sha256 比对
    // （非名称相同）——命中先弹确认框（提示核对所属步骤），确认后才入队；查重链路
    // 失败降级为不查（不阻断上传）
    void (async () => {
      try {
        const hashes = await Promise.all(selectedFiles.map((f) => sha256File(f)));
        const results = await checkAttachmentDuplicates(item.id, hashes);
        const matches = selectedFiles
          .map((file, i) => ({ file, duplicates: results[i]?.duplicates ?? [] }))
          .filter((m) => m.duplicates.length > 0);
        if (matches.length > 0) {
          setDupConfirm({ files: selectedFiles, ctx, matches });
          return;
        }
      } catch {
        // 降级：查重不可用时按原流程直传
      }
      // 队列接管（2026-11-06）：字节进度/取消/逐文件重试在 stageUploads；
      // 失败不中断队列，onEachDone 注入附件与提取信息，onAllSettled 收尾进分析
      startUploadQueue(selectedFiles, ctx);
    })();
  };

  // 阶段/轮次/项目切换清理上传行（spec §5.3：行列表保留至用户切换步骤）；
  // item.id 入键（2026-11-06 稳健审计）：同阶段键切项目时旧行残留+重试错传旧项目的竞态
  useEffect(() => {
    stageUploads.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, selectedStage.stageKey, selectedStage.round]);

  const archiveProject = async () => {
    if (actionsDisabled) return;
    // Show confirmation dialog first
    setShowArchiveConfirm(true);
  };

  const confirmArchive = async () => {
    setShowArchiveConfirm(false);
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await completeProjectManagementItem(item.id);
      await handleUpdated();
      toast.success('项目已归档至「已完成」列表，可在项目管理页面查看');
      onClose();
    } catch (error) {
      setErrorMessage(userFacingMessage(error, '项目归档失败。'));
    } finally {
      setSubmitting(false);
    }
  };

  // 时间轴弹窗（2026-11-13）：refreshKey=timelineVersion 与原横条同刷新契约
  const [timelineOpen, setTimelineOpen] = useState(false);

  // 项目终止：填终止原因，项目进「已终止」只读列表 + 台账 CANCELLED 轮次
  //（2026-11-12 §9：终止是详情面板唯一收尾动作；移除改在已终止卡片上操作）
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [terminateReason, setTerminateReason] = useState('');
  const [terminateNotify, setTerminateNotify] = useState<'none' | 'accepted'>('none');
  // 流标公告选项（2026-11-16 用户裁定）：终止后可直接转流标公告编写向导并发布
  const [terminateFailedBid, setTerminateFailedBid] = useState(false);
  // 终止原因预填流标公告「流标原因」（经 initialDraftPatch 注入，向导内可再改）
  const [terminateFailedBidPatch, setTerminateFailedBidPatch] = useState<Record<string, string> | null>(null);
  // 终止后编写的流标公告发布完成 → 不再进流标决策向导（项目已终止，继续/终止二选一无意义）
  const skipAbortRestartRef = useRef(false);
  const [terminating, setTerminating] = useState(false);

  // ── 面板里此刻有没有弹窗/浮层开着（2026-11-25 裁定 A）──────────────────────────
  // 识别晚到时立即回流父组件（handleUpdated）会换掉面板的 item 引用，公告发布向导、流标决策向导、
  // 定标文件制作等按 item/project 重跑初始化——把用户弹回第 1 步、清掉已填内容。开着时把回流推迟
  //（applyExtractedInfo 立即执行不受影响），全关后再回流一次；换项目时被推迟的那一轮作废。
  const modalAnyOpen = Boolean(
    errorMessage != null || timelineOpen || terminateOpen || supplierExtractOpen || expertExtractOpen
    || changeModalOpen || announcementPublishOpen || abortRestartOpen || scorePanelRound != null || openingFieldsPanelRound != null
    || directConfirmStage != null || tenderWizardRound != null || bidConfirmOpen || awardFileMakerOpen
    || contractVerifyOpen || contractPerformanceOpen || filingWriteOpen || aiResult != null || waiveTarget != null
    || editingFile != null || tenderWriteStageAction != null || attrOpen,
  );
  // 订阅回调（早于此处声明）读的实时镜像
  useEffect(() => { modalAnyOpenRef.current = modalAnyOpen; });
  // 换项目：上一项目被推迟的回流作废（面板实例被复用，别把旧项目的回流打到新项目上）
  useEffect(() => { deferredRefreshRef.current = false; }, [item.id]);
  // 弹窗全关且有一轮回流被推迟：补一次回流
  const prevModalOpenRef = useRef(modalAnyOpen);
  useEffect(() => {
    const wasOpen = prevModalOpenRef.current;
    prevModalOpenRef.current = modalAnyOpen;
    if (wasOpen && !modalAnyOpen && deferredRefreshRef.current) {
      deferredRefreshRef.current = false;
      handleUpdated().catch(() => {});
    }
  });

  const submitTerminate = async () => {
    if (!terminateReason.trim()) { toast.warning('请填写终止原因'); return; }
    if (terminateReason.trim().length < 2) { toast.warning('终止原因至少 2 个字符'); return; }
    if (!onTerminate) { toast.error('当前账号无权终止项目'); return; }
    setTerminating(true);
    setErrorMessage(null);
    try {
      // keepOpenForNotice：选择编写流标公告时父级不清选中——面板保持打开承接公告向导
      await onTerminate(item.id, terminateReason.trim(), terminateNotify, terminateFailedBid);
      toast.success('项目已终止');
      setTerminateOpen(false);
      if (terminateFailedBid) {
        skipAbortRestartRef.current = true;
        setTerminateFailedBidPatch({ resultInfo: `本项目已终止采购，终止原因：${terminateReason.trim()}。` });
        setAnnouncementCategory('failed_bid');
        setAnnouncementPublishOpen(true);
      } else {
        onClose();
      }
      setTerminateFailedBid(false);
    } catch (error) {
      setErrorMessage(userFacingMessage(error, '项目终止失败。'));
    } finally {
      setTerminating(false);
    }
  };

  /** 变更发起入口（2026-11-11 变更体系）：开标前弹三步变更/补遗弹窗 */
  /** 变更/补遗公告关联原采购公告（2026-11-12 用户裁定）：按项目编号查已发布采购公告，
   *  标题+发布日期随公告 meta 展示（门户预览与详情页「原采购公告」行） */
  const fetchSourceAnnouncement = async (): Promise<string> => {
    try {
      const res = await listAnnouncements({ type: 'BID_NOTICE', status: 'PUBLISHED', pageSize: 100 });
      const list = Array.isArray(res) ? res : (res as { items?: unknown[] }).items ?? [];
      const src = (list as Array<{ title?: string; relatedProjectCode?: string; publishDate?: string }>)
        .filter(x => item.projectCode && x.relatedProjectCode === item.projectCode)
        .sort((x, y) => new Date(y.publishDate ?? 0).getTime() - new Date(x.publishDate ?? 0).getTime())[0];
      if (!src) return '';
      const d = src.publishDate ? new Date(src.publishDate).toLocaleDateString('zh-CN') : '';
      return `《${src.title}》${d ? `（${d} 发布）` : ''}`;
    } catch { return ''; }
  };

  const handleInitiateChange = () => {
    setChangeModalOpen(true);
  };

  /** 发布优先开变更公告向导（2026-11-12 裁定路径，2026-12-07 抽出共用）：
   *  变更弹窗与 03 卡下「采购/招标公告」变更区两入口同归——信息尚未登记，
   *  公告发布成功才补登记；向导被取消 = 放弃本次修改，数据不动。 */
  const openChangeWizardPublishFirst = async (
    ctx: { category: 'change_notice' | 'addendum'; round: number; reason: string; changeContent: string; patchExtra?: Record<string, string> },
    pending: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> },
  ) => {
    setChangeWizardCtx({
      category: ctx.category,
      recordId: '',
      patch: {
        projectName: item.title,
        projectCode: item.projectCode ?? '',
        changeRound: String(ctx.round),
        changeReason: ctx.reason,
        changeContent: ctx.changeContent,
        sourceAnnouncement: await fetchSourceAnnouncement(),
        ...(ctx.patchExtra ?? {}),
      },
      pendingRegister: pending,
    });
    setAnnouncementCategory(ctx.category);
    setAnnouncementPublishOpen(true);
  };

  const handleStartEdit = (field: string, currentValue?: string | number | null) => {
    // 只读化（2026-11-11 变更体系）：基本信息唯一人工编辑通道=标题栏「变更 / 补遗」。
    // 例外：供应商/专家名单（AI 识别可能不准，需随时人工维护）走原直改通道，不进变更留痕。
    const isRoster = field === 'expertInfo' || field === 'biddingUnits' || field === 'invitedSuppliers';
    if (!isRoster) {
      toast.info('项目基本信息请通过标题栏「变更 / 补遗」修改');
      return;
    }
    if (actionsDisabled) return; // 只读（归档/终止/非创建人）
    if (isPastRound) { toast.warning('该步骤属已完成的历史轮次，仅供查看'); return; }
    if (isBidLocked) { toast.warning('开标已确认，项目基本信息不可修改'); return; }
    setEditingField(field);
    let value = currentValue != null ? String(currentValue) : '';
    // 投标单位字段：顿号分隔转换行（表格解析口径，同旧逻辑）
    if (field === 'biddingUnits' && value) value = value.split(/[、,]/).join('\n');
    setEditValues((prev) => ({ ...prev, [field]: value }) as typeof prev);
  };


  const handleSaveField = async (field: string) => {
    // 与 handleStartEdit 同闸（2026-10-26 稳健补）：兜底编辑态跨阶段残留——
    // 切换到旧轮/锁定阶段时旧编辑器未关，Save 不应绕过只读语义
    if (actionsDisabled || isPastRound) { setEditingField(null); return; }
    const value = editValues[field as keyof typeof editValues];
    const payload: Record<string, unknown> = {};

    if (field === 'contractAmount') {
      const num = Number.parseFloat(value);
      payload[field] = Number.isNaN(num) ? null : num;
    } else if (field === 'budgetAmount') {
      // 预算金额在 schema 中为必填 Decimal，清空时回退为 0 而非 null
      const num = Number.parseFloat(value);
      payload[field] = Number.isNaN(num) ? 0 : num;
    } else if (
      field === 'requesterName' ||
      field === 'requesterDepartment' ||
      field === 'procurementMethod' ||
      field === 'procurementCategory' ||
      field === 'projectReason' ||
      field === 'supplierRequirements'
    ) {
      // 必填字符串字段，空值保留为空串而非 null
      payload[field] = value.trim();
    } else if (field === 'initiationDate') {
      payload[field] = value || null;
    } else if (field === 'bidOpeningTime') {
      // 选择器值 → 中文存库格式（与 AI 归一化同口径）；未选则清空
      payload[field] = datetimeLocalToZh(editValues.bidOpeningTime);
    } else {
      payload[field] = value || null;
    }

    try {
      await updateProjectExtractedInfo(item.id, payload);
      setEditingField(null);
      // Clear the override for this field so the DB value takes display precedence
      setExtractedInfoOverride((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        delete next[field as keyof ExtractedInfo];
        if (Object.keys(next).length === 0) return null;
        return next;
      });
      await handleUpdated();
    } catch (error) {
      setErrorMessage(userFacingMessage(error, '保存失败。'));
    }
  };


  const formatDate = (value: string | number | null | undefined) => {
    if (!value) return '';
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString('zh-CN');
  };

  const formatAmount = (value: string | number | null | undefined) => {
    if (value == null) return '';
    const num = Number(value);
    if (Number.isNaN(num)) return String(value);
    return `${num.toLocaleString('zh-CN')} 元`;
  };

  // 阶段附件变化后的统一刷新（免手动刷新页面）：客户端上传即时注入 localItem、服务端
  // 创建/替换由弹窗回流；文件分析始终预刷（回该阶段时缓存已就绪）；UI 态仅当选中该阶段才更新。
  const handleStageAttachmentChanged = useCallback(
    (stageKey: ProjectWorkflowStageKey, result?: UploadStageAttachmentResult) => {
      if (result) {
        setLocalItem((prev) => ({
          ...prev,
          stages: prev.stages.map((s) =>
            s.stageKey === stageKey
              ? { ...s, attachments: [...s.attachments, result] }
              : s,
          ),
        }));
      }
      // 实时判定（非闭包快照）：等待期间用户切换步骤或面板换到别的项目，则不再往新步骤、新项目下写旧结果
      const stageStillSelected = () =>
        selectedStageKeyRef.current === stageKey && selectedRoundRef.current === selectedRound
        && itemIdRef.current === item.id;
      if (stageStillSelected()) {
        setAnalysisLoading(true);
        setAnalysisError(null);
      }
      analyzeProjectManagementItem(item.id, stageKey)
        .then((next) => { if (stageStillSelected()) setAnalysis(next); })
        .catch((e) => { if (stageStillSelected()) setAnalysisError(userFacingMessage(e, 'AI 分析暂不可用。')); })
        .finally(() => { if (stageStillSelected()) setAnalysisLoading(false); });
    },
    [item.id, selectedRound],
  );

  // 采购方式 / 采购类别下拉选项 —— 确保当前值始终在选项中（历史数据可能不在标准枚举内）
  const methodOptions = item.procurementMethod && !(PROCUREMENT_METHODS as readonly string[]).includes(item.procurementMethod)
    ? [item.procurementMethod, ...PROCUREMENT_METHODS]
    : [...PROCUREMENT_METHODS];
  const categoryOptions = item.procurementCategory && !PROCUREMENT_CATEGORY_OPTIONS.includes(item.procurementCategory)
    ? [item.procurementCategory, ...PROCUREMENT_CATEGORY_OPTIONS]
    : PROCUREMENT_CATEGORY_OPTIONS;

  return (
    <>
      <div className="pm-detail-overlay absolute inset-0 z-[120] rounded-[24px] bg-[var(--background)]/60 backdrop-blur-[3px]" />

      <section className={`absolute inset-0 z-[121] overflow-y-auto wb-modal-shell${actionsDisabled ? ' pm-archived-readonly' : ''}`}>
        {/* page-hero: 标题 + 简报 + 流程 */}
        <div className="page-hero">
          {/* 时间轴（2026-11-13 用户裁定）：横条退场——改由标题栏「时间轴」按钮弹窗展示（见 page-hero__right） */}
          <div style={{ borderTop: '1px solid oklch(0.6 0.04 258 / 0.16)', paddingTop: '0.75rem', marginBottom: '0.75rem' }} />
          {/* row 1: 标题 + meta + 操作按钮 */}
          <div className="page-hero__row">
            <div className="page-hero__left">
              <div className="page-hero__icon">
                <FileText size={17} />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <div className="page-hero__title">{item.title}</div>
                  {item.projectCode && (
                    <span className="inline-flex items-center rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2.5 py-1 font-mono text-[11px] font-bold tracking-tight text-[color:var(--accent-strong)]">
                      {item.projectCode}
                    </span>
                  )}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center rounded-[6px] bg-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] px-2.5 py-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">{item.requesterDepartment}</span>
                  <span className="inline-flex items-center rounded-[6px] bg-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] px-2.5 py-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">{item.requesterName}</span>
                  <span className="inline-flex items-center rounded-[6px] bg-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] px-2.5 py-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">{item.procurementMethod || '待补充采购方式'}</span>
                  <span className="inline-flex items-center gap-1 rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-2.5 py-1 text-[11px] font-bold text-[color:var(--accent)]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />{selectedStage.stageName}
                  </span>
                </div>
              </div>
            </div>
            <div className="page-hero__right">
              <ProjectChangeEntry
                projectId={item.id}
                canInitiate={!actionsDisabled}
                onInitiate={handleInitiateChange}
                onPublishAnnouncement={async (rec) => {
                  const cs = rec.changeset ?? [];
                  // 变更采购文件（2026-11-20 加固）：changeset 带 tenderDocument → 按文件名
                  // 解析附件注入引用键（发布优先路径由弹窗 patchExtra 直带；此处补齐稍后发布路径）
                  const tenderEntry = cs.find((c) => c.field === 'tenderDocument');
                  const tenderAtt = tenderEntry
                    ? tenderDocOptions.find((o) => o.fileName === tenderEntry.to && !o.isCurrent)
                      ?? tenderDocOptions.find((o) => o.fileName === tenderEntry.to)
                    : undefined;
                  setChangeWizardCtx({
                    category: rec.type === 'CHANGE' ? 'change_notice' : 'addendum',
                    recordId: rec.id,
                    patch: {
                      projectName: item.title,
                      projectCode: item.projectCode ?? '',
                      changeRound: String(rec.round),
                      changeReason: rec.reason,
                      changeContent: cs.length > 0
                        ? cs.map(c => `${c.label}：${c.from || '（空）'} → ${c.to || '（空）'}`).join('\n')
                        : rec.reason,
                      sourceAnnouncement: await fetchSourceAnnouncement(),
                      ...(tenderAtt ? {
                        selectedTenderObjectKey: tenderAtt.objectKey,
                        selectedTenderFileName: tenderAtt.fileName,
                        selectedTenderMimeType: tenderAtt.mimeType ?? '',
                        tenderDocumentAttachmentId: tenderAtt.id,
                      } : {}),
                    },
                  });
                  setAnnouncementCategory(rec.type === 'CHANGE' ? 'change_notice' : 'addendum');
                  setAnnouncementPublishOpen(true);
                }}
              />
              {/* 时间轴按钮（2026-11-13 用户裁定）：置于项目终止左侧，弹窗展示十节点垂直时间轴 */}
              <button type="button" onClick={() => setTimelineOpen(true)} className="neu-btn-soft">
                <Clock3 size={16} />时间轴
              </button>
              {!actionsDisabled && (
                <button type="button" onClick={() => { setTerminateFailedBid(false); setTerminateOpen(true); }} disabled={submitting || uploading} className="neu-btn-soft is-danger">
                  <Ban size={16} />项目终止
                </button>
              )}
              <button type="button" onClick={onClose} className="neu-btn-soft">
                <X size={16} />关闭
              </button>
            </div>
          </div>

          {/* 流标提示条（2026-10-21）：投标流程已流标、台账等待收尾——消除「还在开标评标」误读 */}
          {bidAborted && currentRoundBp && (
          <div className="rounded-[14px] px-4 py-3"
            style={{ background: 'color-mix(in oklch, var(--danger) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
            <div className="flex items-center gap-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--danger)]"
                style={{ background: 'color-mix(in oklch, var(--danger) 12%, transparent)' }}>
                <Ban size={15} strokeWidth={1.9} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-bold text-[var(--danger)]">
                  投标流程已流标{currentRoundBp.stage === 'ARCHIVED' ? ' · 已开标归档' : ''} · 等待收尾
                </div>
                <div className="mt-0.5 line-clamp-2 break-words text-[11px] leading-5 text-[var(--muted-foreground)]">
                  {abortedRiskNote ? (
                    <>流标记录：<span className="font-semibold text-[var(--danger)]">{abortedRiskNote}</span></>
                  ) : (
                    '开评标流程已终止，本页台账不再随投标侧自动推进。'
                  )}
                </div>
              </div>
                            <button
                type="button"
                onClick={() => { setBidConfirmRound(item.currentRound ?? 1); setBidConfirmViewOnly(false); setBidConfirmOpen(true); }}
                className="neu-btn-soft !h-[32px] !text-xs shrink-0"
              >
                打开开标确认面板
              </button>
              {canModify && (
                <button
                  type="button"
                  onClick={() => {
                    // 公告闸：当前轮无流标公告 → 先拉起 failed_bid 向导（发布后由 onPublished 链自动进决策向导）
                    if (currentRoundBp?.failedBidNoticePublished) setAbortRestartOpen(true);
                    else { setAnnouncementCategory('failed_bid'); setAnnouncementPublishOpen(true); }
                  }}
                  disabled={!currentRoundBp}
                  className="neu-btn-soft !h-[32px] !text-xs shrink-0"
                >
                  收尾处理
                </button>
              )}

            </div>
            <div className="mt-2 flex items-center gap-1.5 border-t border-[color-mix(in_oklch,var(--danger)_15%,transparent)] pt-2 text-[11px] text-[var(--muted-foreground)]">
              <span className="font-semibold">收尾路径：</span>
              {failedBidNoticeScheduled && !currentRoundBp.failedBidNoticePublished ? (
                <span>
                  流标公告已定时，将于 <span className="font-semibold tabular-nums text-[color:var(--foreground)]">{roundTimeDisplay(failedBidNoticeScheduled.publishAt)}</span> 自动发布，发布后可继续采购（新轮重启）或终止项目
                  {failedBidNoticeScheduled.errorMessage ? (
                    <>——<span className="font-semibold text-[var(--danger)]">定时待处理：{failedBidNoticeScheduled.errorMessage}</span></>
                  ) : null}
                </span>
              ) : (
                <span>发布流标公告 → 继续采购（新轮重启）或终止项目</span>
              )}
            </div>
          </div>
          )}
          {/* 流标公告定时待发提示条（2026-12-02 用户需求「无论是否到点都要有提示」）：流标先行
              路径（开标确认面板「流标」→ 直接编写流标公告）在公告到点发布前投标侧尚未流标，
              上方「已流标等待收尾」提示条无判据、页面零反馈（用户被动实录）。此处先亮状态与
              到点后果；定时被拦（同项目同类型多条待发等）改亮原因，避免无限期干等。
              色调随有无拦阻在 warning / danger 间切换——inline style 而非拼接类名（Tailwind
              静态扫描看不到模板字符串里的任意值类） */}
          {!bidAborted && item.status === 'ACTIVE' && failedBidNoticeScheduled && (
            <div className="rounded-[14px] px-4 py-3"
              style={{
                background: `color-mix(in oklch, var(--${failedBidNoticeScheduled.errorMessage ? 'danger' : 'warning'}) 6%, transparent)`,
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)',
              }}>
              <div className="flex items-center gap-3">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
                  style={{
                    color: `var(--${failedBidNoticeScheduled.errorMessage ? 'danger' : 'warning'})`,
                    background: `color-mix(in oklch, var(--${failedBidNoticeScheduled.errorMessage ? 'danger' : 'warning'}) 12%, transparent)`,
                  }}
                >
                  <Clock3 size={15} strokeWidth={1.9} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-bold" style={{ color: `var(--${failedBidNoticeScheduled.errorMessage ? 'danger' : 'warning'})` }}>
                    {failedBidNoticeScheduled.errorMessage ? '流标公告定时待处理 · 发布已暂停' : '流标公告已定时待发'}
                  </div>
                  <div className="mt-0.5 line-clamp-2 break-words text-[11px] leading-5 text-[var(--muted-foreground)]">
                    {failedBidNoticeScheduled.errorMessage ? (
                      <>{failedBidNoticeScheduled.errorMessage}——处理前公告不会发布，本轮流标不生效，暂不能继续采购或终止。</>
                    ) : (
                      <>
                        《{failedBidNoticeScheduled.title}》将于 <span className="font-semibold tabular-nums text-[color:var(--foreground)]">{roundTimeDisplay(failedBidNoticeScheduled.publishAt)}</span> 自动发布；发布后本轮流标生效。
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => router.push(`/notice/${failedBidNoticeScheduled.id}`)}
                  className="neu-btn-soft !h-[32px] !text-xs shrink-0"
                >
                  查看 / 调整公告
                </button>
              </div>
              <div
                className="mt-2 flex items-center gap-1.5 pt-2 text-[11px] text-[var(--muted-foreground)]"
                style={{ borderTop: '1px solid color-mix(in oklch, var(--warning) 15%, transparent)' }}
              >
                <span className="font-semibold">收尾路径：</span>
                <span>公告发布 · 本轮流标生效 → 继续采购（新轮重启）或终止项目</span>
              </div>
            </div>
          )}
          {/* 已归档 / 已终止 只读横幅 */}
          {item.status === 'TERMINATED' ? (
            <div className="rounded-[14px] px-4 py-3"
              style={{ background: 'color-mix(in oklch, var(--danger) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <div className="flex items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--danger)]"
                  style={{ background: 'color-mix(in oklch, var(--danger) 12%, transparent)' }}>
                  <Ban size={15} strokeWidth={1.9} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-bold text-[var(--danger)]">项目已终止 · 只读查看</div>
                  <div className="mt-0.5 text-[11px] leading-5 text-[var(--muted-foreground)]">
                    终止原因：<span className="font-semibold text-[var(--danger)]">{item.terminationReason || '未填写'}</span>
                    {item.terminatedAt ? ` · 终止日期：${new Date(item.terminatedAt).toLocaleDateString('zh-CN')}` : ''}
                    {item.terminatedByName ? ` · 终止人：${item.terminatedByName}` : ''}
                  </div>
                </div>
              </div>
              {item.terminatedStage && (
                <div className="mt-2 flex items-center gap-1.5 border-t border-[color-mix(in_oklch,var(--danger)_15%,transparent)] pt-2 text-[11px] text-[var(--muted-foreground)]">
                  <span className="font-semibold">终止时所在阶段：</span>
                  <span>{item.terminatedStage}</span>
                  <span className="ml-auto text-[var(--muted-foreground)]">终止不可恢复，仅供查阅；如需移除记录，可在项目列表·已终止区的卡片上操作；如需继续采购请重新建立项目</span>
                </div>
              )}
            </div>
          ) : readOnly ? (
            <div className="flex items-center gap-3 rounded-[14px] px-4 py-3"
              style={{ background: 'color-mix(in oklch, var(--accent) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--accent)]"
                style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)' }}>
                <Archive size={15} strokeWidth={1.9} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-bold text-[color:var(--foreground)]">项目已归档 · 只读查看</div>
                <div className="text-[11px] leading-5 text-[var(--muted-foreground)]">
                  本项目已完成归档{item.archivedAt ? `（归档于 ${new Date(item.archivedAt).toLocaleDateString('zh-CN')}）` : ''}，全部内容仅供查阅：资料不可编辑、阶段不可推进、附件不可上传。
                </div>
              </div>
            </div>
          ) : !canModify && (
            <div className="flex items-center gap-3 rounded-[14px] px-4 py-3"
              style={{ background: 'color-mix(in oklch, var(--accent) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-[var(--accent)]"
                style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)' }}>
                <Shield size={15} strokeWidth={1.9} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-bold text-[color:var(--foreground)]">只读视野 · 本项目由他人创建</div>
                <div className="text-[11px] leading-5 text-[var(--muted-foreground)]">
                  {item.createdByName ? `创建人：${item.createdByName}。` : ''}全部内容仅供查阅：资料不可编辑、阶段不可推进、附件不可上传，修改与删除由创建人操作。
                </div>
              </div>
            </div>
          )}

          {/* hairline + 项目简报 */}
          <div style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "1rem" }}>
            <div className="flex items-center justify-between mb-3">
              <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">项目简报</span>
              <button
                type="button"
                className="neu-btn-xs"
                disabled={summaryRefreshing || actionsDisabled}
                title={actionsDisabled ? '仅项目经办人可刷新简报' : undefined}
                onClick={() => {
                  setSummaryRefreshing(true);
                  refreshProjectSummary(item.id)
                    .then((result) => {
                      // 刷新可能转后台、晚几分钟才回来：期间面板已换到别的项目，简报不写进别的项目
                      if (itemIdRef.current !== item.id) return;
                      setAnalysis((prev) => ({
                        summary: { stageMatch: '项目简报', contentSummary: result.summary },
                        fileAnalyses: prev?.fileAnalyses ?? [],
                      }));
                    })
                    .catch(() => {})
                    .finally(() => setSummaryRefreshing(false));
                }}
              >
                <RefreshCw size={12} className={summaryRefreshing ? 'animate-spin' : ''} />
                刷新简报
              </button>
            </div>
            <div className="rounded-[16px] bg-[color-mix(in_oklch,var(--muted)_30%,transparent)] px-4 py-4 min-h-[80px]" style={{boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>
              <div className="text-sm leading-6 text-[color:var(--foreground)]">
                {analysisLoading
                  ? '正在生成项目简报…'
                  : analysis?.summary.contentSummary || '当前没有可供分析的项目文件内容。'}
              </div>
              {analysisError ? (
                <div className="mt-2 text-xs text-[color:var(--danger)]">{analysisError}</div>
              ) : null}
            </div>
          </div>

          {/* hairline + 采购流程 */}
          <div style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "1rem" }}>
            <div className="flex items-center justify-between mb-3">
              <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">采购流程</span>
              <span className="text-[10px] font-semibold text-[color:var(--accent)]">
                当前聚焦：{selectedStage.stageKey === 'TENDER_DOCUMENT' && (bpRefs.find((r) => r.round === selectedRound)?.procurementMethod ?? item.procurementMethod) === '直接采购' ? '谈判文件' : selectedStage.stageName}
              </span>
            </div>
            <ProjectStageTimeline
              stages={readOnly
                ? localItem.stages.map((st) => ({ ...st, status: 'COMPLETED' as const }))
                : localItem.stages}
              activeStageKey={selectedStage.stageKey}
              activeRound={selectedRound}
              currentStageKey={localItem.currentStage}
              onSelect={(key, round) => { setSelectedStageKey(key); setSelectedRound(round); setEditingField(null); }}
              onStageAction={actionsDisabled ? undefined : (stageKey, round) => {
                if (actionsDisabled) { toast.info('当前为查看模式，不能修改'); return; }
                // 旧轮全部只读（2026-10-23 流标统一流）：历史轮次步骤卡快捷操作全关（按被点卡片自身轮次判）
                if ((round ?? 1) < (localItem.currentRound ?? 1)) { toast.warning('该步骤属已完成的历史轮次，仅供查看'); return; }
                // P0-3：开标锁定只锁前置阶段——BID_EVALUATION 自身与后置（定标）入口必须可进
                //（isLockedByBid 只按 stageOrder 锁前置——BID_EVALUATION 自身不小于自身序，天然可达）
                if (isLockedByBid(stageKey)) { toast.warning('开标已确认，前置步骤已锁定'); return; }
                if (stageKey === 'TENDER_DOCUMENT') {
                  setTenderWriteStageAction(stageKey);
                } else if (stageKey === 'EXPERT_SELECTION') {
                  setExpertExtractOpen(true);
                } else if (stageKey === 'SUPPLIER_INVITATION') {
                  setSupplierExtractOpen(true);
                } else if (stageKey === 'PUBLIC_ANNOUNCEMENT') {
                  setAnnouncementPublishOpen(true);
                } else if (stageKey === 'BID_EVALUATION') {
                  // UX 增强（2026-09-21）：round 取步骤卡传入值（卡片主体直开时 onSelect 尚未落地）
                  setBidConfirmRound(round ?? selectedRound);
                  setBidConfirmViewOnly(false);
                  setBidConfirmOpen(true);
                } else if (stageKey === 'AWARD_DECISION') {
                  setAwardFileMakerOpen(true);
                } else if (stageKey === 'CONTRACT') {
                  setContractVerifyOpen(true);
                } else if (stageKey === 'DIRECT_PURCHASE_FILING') {
                  setFilingWriteOpen(true);
                }
              }}
              showArchiveStep={showArchiveStep}
              archiveStepState={archiveStepState}
              onArchive={() => void archiveProject()}
              canArchive={canArchive}
              onViewScoreStandard={(round) => setScorePanelRound(round)}
              onOpenOpeningFields={openOpeningFieldsPanel}
              isOpeningFieldsEditable={isOpeningFieldsEditable}
              onViewBidConfirm={(round) => {
                // 旧轮只读回看（2026-12-07）：不受 actionsDisabled 限制（对齐查看评分标准）
                setBidConfirmRound(round);
                setBidConfirmViewOnly(true);
                setBidConfirmOpen(true);
              }}
              // 合同履约（2026-12-25）：有提案或已生成节点、且校验已通过（confirmed/manual-passed）才传回调——流程卡才渲染「合同履约」按钮；
              // 否则传 undefined 即不渲染（非禁用）——verified-pass 未确认写入时合同行还没建，点进去是「尚无合同记录」死胡同（终审 I-2/M-g）。
              // 只读视野也可进（弹窗内按 readOnly 收起写操作）
              onContractPerformance={(performanceProposalCount > 0 || hasGeneratedNodes) && contractVerifyPassed(contractVerify) ? () => setContractPerformanceOpen(true) : undefined}
              roundHasBidProject={(round) => bpRefs.some(r => (r.round ?? 1) === round)}
              onReopenStage={actionsDisabled ? undefined : async (stageKey, round) => {
                // 旧轮全部只读（2026-10-23 流标统一流）：历史轮次不可重开扰动（后端闸不认旧轮，前端先拦）
                if ((round ?? 1) < (localItem.currentRound ?? 1)) { toast.warning('该步骤属已完成的历史轮次，仅供查看'); return; }
                // 开标锁定（2026-09-24）：按时开标后前置步骤不可重开（后端同款 409 硬闸，此处先拦给出友好提示）
                if (isLockedByBid(stageKey)) { toast.warning('开标已确认，前置步骤已锁定，不可重开'); return; }
                try {
                  await reopenProjectStage(item.id, stageKey, round);
                  // 重开后选中该步骤并回到编辑视图；分析缓存按 stageKey 键控、附件未动——分析内容保留
                  setSelectedStageKey(stageKey); setEditingField(null);
                  setSelectedRound(round);
                  await handleUpdated();
                } catch (e) {
                  setErrorMessage(userFacingMessage(e, '重开步骤失败'));
                }
              }}
              isStageLocked={isLockedByBid}
              currentRound={localItem.currentRound ?? 1}
              roundMethods={(() => {
                const m: Record<number, string> = { 1: item.procurementMethod };
                bpRefs.forEach((r) => { m[r.round] = r.procurementMethod; });
                m[item.currentRound ?? 1] = item.procurementMethod; // 新轮无 BidProject 时以 PMI 现方式为准
                return m;
              })()}
            />

            {/* 评分标准与评标办法（2026-09-24 定稿：常驻卡撤、改为 03 卡按钮弹出面板
                —— 面板渲染见文件末尾 scorePanelRound overlay；数据仍抽屉级只读拉取） */}

          </div>
        </div>

        {/* 双栏正文 —— 列 bg 无外层 px 包裹，文本左缘 = page-hero 左缘(均为 px-5) */}
        <div className="pb-5">
          <div className="grid gap-5 xl:grid-cols-[minmax(0,0.86fr)_minmax(0,1.14fr)]">
            {/* 左栏：wb-panel 玻璃容器（渐变 + 内高光 + 方向性三影） */}
            <div className="wb-panel gap-5 px-5 py-5">
              <div className="flex items-center gap-2.5 -mx-5 -mt-5 px-5 py-3.5 rounded-t-[20px]"
                style={{
                  background: "linear-gradient(105deg, oklch(1 0 0 / 0.9) 0%, oklch(0.98 0.003 258 / 0.55) 60%)",
                  borderBottom: "1px solid oklch(0.6 0.04 258 / 0.16)",
                }}>
                <div className="flex h-8 w-8 items-center justify-center rounded-[10px]"
                  style={{background:"color-mix(in oklch,var(--accent-soft) 45%,transparent)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                  <FileText size={15} className="text-[color:var(--accent)]" />
                </div>
                <div>
                  <div className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                    项目基本信息
                  </div>
                </div>
              </div>

              {/* 采购需求及立项 */}
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-demand-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <ClipboardList size={14} style={{color:"var(--stage-demand)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">采购需求及立项</span>
                </div>
                {/* 项目名称 — 核心标识，突出展示（脱离 grid） */}
                <div className="mb-3 rounded-[12px] px-3.5 py-3" style={{ background: "color-mix(in oklch,var(--accent-soft) 14%, transparent)", boxShadow: "inset 0 1px 0 oklch(1 0 0 / 0.5)" }}>
                  <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">项目名称</span>
                  {editingField === 'title' ? (
                    <div className="mt-1 flex items-center gap-1.5">
                      <input type="text" value={editValues.title} onChange={(e) => setEditValues((prev) => ({ ...prev, title: e.target.value }))} className="workbench-input !h-[30px] !text-sm flex-1" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('title'); if (e.key === 'Escape') setEditingField(null); }} />
                      <button type="button" onClick={() => void handleSaveField('title')} className="neu-btn-xs"><Save size={13} /></button>
                    </div>
                  ) : (
                    <div className="mt-1 flex w-full items-center gap-1.5 text-left">
                      <span className="text-[15px] font-bold tracking-[-0.02em] text-[color:var(--foreground)]">{item.title || <span className="text-[color:var(--muted-foreground)]/50">未命名项目</span>}</span>
                      <Pencil size={11} className="shrink-0 text-[color:var(--muted-foreground)] opacity-0 transition group-hover:opacity-100" />
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">申请人</span>
                    {editingField === 'requesterName' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <input type="text" value={editValues.requesterName} onChange={(e) => setEditValues((prev) => ({ ...prev, requesterName: e.target.value }))} className="workbench-input !h-[28px] !text-xs flex-1" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('requesterName'); if (e.key === 'Escape') setEditingField(null); }} />
                        <button type="button" onClick={() => void handleSaveField('requesterName')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1 w-full text-left">
                        <span className="text-[color:var(--foreground)]">{item.requesterName || <span className="text-[color:var(--muted-foreground)]/50">待补充</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 shrink-0 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">申请部门</span>
                    {editingField === 'requesterDepartment' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <input type="text" value={editValues.requesterDepartment} onChange={(e) => setEditValues((prev) => ({ ...prev, requesterDepartment: e.target.value }))} className="workbench-input !h-[28px] !text-xs flex-1" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('requesterDepartment'); if (e.key === 'Escape') setEditingField(null); }} />
                        <button type="button" onClick={() => void handleSaveField('requesterDepartment')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1 w-full text-left">
                        <span className="text-[color:var(--foreground)]">{item.requesterDepartment || <span className="text-[color:var(--muted-foreground)]/50">待补充</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 shrink-0 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">采购方式</span>
                    {editingField === 'procurementMethod' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <NeuSelect value={editValues.procurementMethod} onChange={(e) => setEditValues((prev) => ({ ...prev, procurementMethod: e.target.value }))} className="!text-xs flex-1" autoFocus>
                          <option value="">请选择</option>
                          {methodOptions.map((option) => (
                            <option key={option} value={option}>{option}</option>
                          ))}
                        </NeuSelect>
                        <button type="button" onClick={() => void handleSaveField('procurementMethod')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1 w-full text-left">
                        <span className="text-sm text-[color:var(--foreground)]">{item.procurementMethod || <span className="text-[color:var(--muted-foreground)]/50">待补充</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 shrink-0 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">采购类别</span>
                    {editingField === 'procurementCategory' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <NeuSelect value={editValues.procurementCategory} onChange={(e) => setEditValues((prev) => ({ ...prev, procurementCategory: e.target.value }))} className="!text-xs flex-1" autoFocus>
                          <option value="">请选择</option>
                          {categoryOptions.map((option) => (
                            <option key={option} value={option}>{option}</option>
                          ))}
                        </NeuSelect>
                        <button type="button" onClick={() => void handleSaveField('procurementCategory')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1 w-full text-left">
                        <span className="text-sm text-[color:var(--foreground)]">{item.procurementCategory || <span className="text-[color:var(--muted-foreground)]/50">待补充</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 shrink-0 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">预算金额</span>
                    {editingField === 'budgetAmount' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <input type="number" value={editValues.budgetAmount} onChange={(e) => setEditValues((prev) => ({ ...prev, budgetAmount: e.target.value }))} className="workbench-input !h-[28px] !text-xs flex-1" placeholder="输入金额" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('budgetAmount'); if (e.key === 'Escape') setEditingField(null); }} />
                        <button type="button" onClick={() => void handleSaveField('budgetAmount')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1 w-full text-left">
                        {/* 预算文字形态（2026-12-02）：填文字（如「详见采购文件」）时原文直显、不缀「元」 */}
                        <span className="text-[15px] font-black tracking-[-0.02em] tabular-nums text-[color:var(--accent)]">
                          {item.budgetAmountText?.trim()
                            ? item.budgetAmountText
                            : <>{item.budgetAmount.toLocaleString('zh-CN')} <span className="text-[10px] font-semibold text-[color:var(--muted-foreground)]">元</span></>}
                        </span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 shrink-0 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">立项时间</span>
                    {editingField === 'initiationDate' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <input type="date" value={editValues.initiationDate} onChange={(e) => setEditValues((prev) => ({ ...prev, initiationDate: e.target.value }))} className="workbench-input !h-[28px] !text-xs" autoFocus />
                        <button type="button" onClick={() => void handleSaveField('initiationDate')} className="neu-btn-xs"><Save size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1">
                        <span className="text-sm text-[color:var(--foreground)]">{formatDate(extractedInfoOverride?.initiationDate ?? item.initiationDate) || <span className="text-[color:var(--muted-foreground)]/50">待补充</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">所属项目</span>
                    {editingField === 'demandProject' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        {/* 触发器：UnitSearchSelect 同款内凹瓷片（28px 紧凑档与相邻字段等高，
                            保存/取消按钮与兄弟字段同构——行宽匹配） */}
                        <div ref={attributionInputRef} className="min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={toggleAttrDropdown}
                            aria-haspopup="listbox"
                            aria-expanded={attrOpen}
                            aria-label="选择归属项目"
                            className="flex h-[28px] w-full items-center justify-between gap-1 rounded-[10px] px-2.5 text-left text-xs outline-none transition-all focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-1"
                            style={attrOpen
                              ? { background: 'oklch(0.985 0.01 252)', boxShadow: 'inset 2px 2px 5px oklch(0.55 0.03 258 / 0.1), inset -2px -2px 5px oklch(1 0 0 / 0.9)', border: 'none' }
                              : { background: 'var(--surface)', boxShadow: 'inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)', border: 'none' }}
                          >
                            <span className={`truncate ${editValues.demandProject ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]'}`}>{editValues.demandProject || '选择或搜索归属项目'}</span>
                            <ChevronDown size={13} strokeWidth={2} className={`shrink-0 text-[color:var(--muted-foreground)] transition-transform duration-200 ${attrOpen ? 'rotate-180' : ''}`} />
                          </button>
                        </div>
                        <button type="button" onClick={() => void handleSaveField('demandProject')} className="neu-btn-xs shrink-0"><Save size={13} /></button>
                        <button type="button" onClick={() => { closeAttrDropdown(); setEditingField(null); }} className="neu-btn-xs shrink-0"><X size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1">
                        <span className={item.demandProject ? 'text-sm text-[color:var(--foreground)]' : 'text-sm text-[color:var(--muted-foreground)]/50'}>{item.demandProject || '待补充'}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                  {/* 归属选择面板：UnitSearchSelect 同款——瓷片渐变 + sticky 搜索行 + 白瓷片激活项；
                      portal 挂 body（z-700），不再受窄列 overflow 裁切 */}
                  {editingField === 'demandProject' && attrOpen && attrRect && createPortal(
                    <div
                      ref={attrPanelRef}
                      role="listbox"
                      aria-label="归属项目列表"
                      style={{ position: 'fixed', top: attrRect.top, left: attrRect.left, width: attrRect.width, zIndex: 700, maxHeight: 260, overflowY: 'auto', borderRadius: 16, padding: '0 6px 6px', background: 'linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)', boxShadow: '6px 6px 18px oklch(0.55 0.03 258 / 0.16), -3px -3px 10px oklch(1 0 0 / 0.9), inset 0 1px 0 oklch(1 0 0 / 0.9)' }}
                    >
                      {/* 搜索区：sticky 贴顶（外层无顶 padding 防滚动透字）+ 内凹小输入 + hairline 分隔 */}
                      <div className="sticky top-0 z-10 mb-1 px-1 pb-1.5 pt-1.5" style={{ background: 'linear-gradient(145deg, oklch(1 0 0) 0%, oklch(0.965 0.012 258) 100%)', borderRadius: '16px 16px 0 0', boxShadow: '0 2px 4px -2px oklch(0.55 0.03 258 / 0.18)' }}>
                        <div className="relative">
                          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[color:var(--muted-foreground)]" />
                          <input
                            ref={attrSearchRef}
                            value={attrQuery}
                            onChange={(e) => setAttrQuery(e.target.value)}
                            onKeyDown={(e) => {
                              // Enter 直接新建自定义归属（与创建弹窗 SearchSelect 同款交互）
                              if (e.key === 'Enter' && attrQuery.trim() && !filteredAttributions.some((a) => a.name === attrQuery.trim())) {
                                e.preventDefault();
                                pickAttribution(attrQuery.trim());
                              }
                            }}
                            placeholder="搜索归属项目…"
                            className="h-[34px] w-full rounded-[10px] pl-[30px] pr-2 text-[12.5px] text-[var(--foreground)] outline-none"
                            style={{ background: 'var(--surface)', border: 'none', boxShadow: 'inset 2px 2px 5px oklch(0.55 0.03 258 / 0.12), inset -2px -2px 5px oklch(1 0 0 / 0.85)' }}
                          />
                        </div>
                        {/* 搜索词非名单项 → 可直接采用为自定义归属（原自由输入能力的保留） */}
                        {attrQuery.trim() && !filteredAttributions.some((a) => a.name === attrQuery.trim()) && (
                          <button
                            type="button"
                            onClick={() => pickAttribution(attrQuery.trim())}
                            className="mt-1 flex w-full items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-xs font-bold text-[var(--accent)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]"
                            style={{ background: 'color-mix(in oklch, var(--accent) 4%, transparent)' }}
                          >
                            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] text-[13px] font-black leading-none"
                              style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)' }}>+</span>
                            新建并使用「{attrQuery.trim()}」
                          </button>
                        )}
                      </div>
                      {/* 当前值：白瓷片凸起 + 品牌蓝粗体 + 对勾（neu-tab v2 激活语义） */}
                      {(() => {
                        const cur = filteredAttributions.find((a) => a.name === editValues.demandProject);
                        return cur ? (
                          <button
                            type="button"
                            role="option"
                            aria-selected
                            onClick={() => pickAttribution(cur.name, cur.contractNumber)}
                            className="mb-0.5 flex w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-[7px] text-left text-xs font-bold text-[var(--accent)]"
                            style={{ background: 'oklch(1 0 0)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.95), 2px 2px 6px oklch(0.55 0.03 258 / 0.16), -1px -1px 2px oklch(1 0 0 / 0.9)' }}
                          >
                            <span className="truncate">{cur.name}</span>
                            <Check size={12} strokeWidth={2.6} className="shrink-0" />
                          </button>
                        ) : null;
                      })()}
                      {filteredAttributions.filter((a) => a.name !== editValues.demandProject).map((attr) => (
                        <button
                          key={attr.name}
                          type="button"
                          role="option"
                          aria-selected={false}
                          onClick={() => pickAttribution(attr.name, attr.contractNumber)}
                          className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--foreground)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]"
                        >
                          <span className="truncate">{attr.name}</span>
                          {attr.contractNumber && <span className="shrink-0 text-[10px] text-[color:var(--muted-foreground)]">{attr.contractNumber}</span>}
                        </button>
                      ))}
                      {/* 「其他」兜底项（未被搜索命中时固定列尾） */}
                      {!filteredAttributions.some((a) => a.name === '其他') && (
                        <button type="button" role="option" onClick={() => pickAttribution('其他')} className="w-full truncate rounded-[8px] px-2.5 py-[7px] text-left text-xs text-[color:var(--foreground)] transition-colors hover:bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]">
                          其他
                        </button>
                      )}
                      {filteredAttributions.length === 0 && !attrQuery.trim() && (
                        <div className="px-2 py-2 text-center text-[10px] text-[color:var(--muted-foreground)]">暂无归属记录</div>
                      )}
                    </div>,
                    document.body,
                  )}
                </div>
                <div className="mt-3 pt-3" style={{borderTop:"1px solid oklch(0.6 0.04 258 / 0.12)"}}>
                  <div><span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">申请立项事由</span></div>
                  {editingField === 'projectReason' ? (
                    <div className="mt-1 flex items-start gap-2">
                      <textarea
                        value={editValues.projectReason}
                        onChange={(e) => setEditValues((prev) => ({ ...prev, projectReason: e.target.value }))}
                        className="workbench-input !text-xs flex-1 min-h-[120px] leading-6"
                        placeholder="申请立项事由"
                        autoFocus
                      />
                      <button type="button" onClick={() => void handleSaveField('projectReason')} className="neu-btn-xs mt-1"><Save size={13} /></button>
                      <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs mt-1"><X size={13} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => handleStartEdit('projectReason', localItem.projectReason ?? null)} disabled={stageLocked} className="group mt-1 block w-full text-left">
                      <span className={`text-sm leading-6 ${localItem.projectReason ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{localItem.projectReason || '待补充'}</span>
                      {!stageLocked && <Pencil size={10} className="inline opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)] ml-1" />}
                    </button>
                  )}
                </div>
                <div className="mt-3">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">对供方的主要要求</span>
                  {editingField === 'supplierRequirements' ? (
                    <div className="mt-1 flex items-start gap-2">
                      <textarea
                        value={editValues.supplierRequirements}
                        onChange={(e) => setEditValues((prev) => ({ ...prev, supplierRequirements: e.target.value }))}
                        className="workbench-input !text-xs flex-1 min-h-[120px] leading-6"
                        placeholder="对供方的主要要求"
                        autoFocus
                      />
                      <button type="button" onClick={() => void handleSaveField('supplierRequirements')} className="neu-btn-xs mt-1"><Save size={13} /></button>
                      <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs mt-1"><X size={13} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => handleStartEdit('supplierRequirements', localItem.supplierRequirements ?? null)} disabled={stageLocked} className="group mt-1 block w-full text-left">
                      <span className={`text-sm leading-6 ${localItem.supplierRequirements ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{localItem.supplierRequirements || '无'}</span>
                      {!stageLocked && <Pencil size={10} className="inline opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)] ml-1" />}
                    </button>
                  )}
                </div>
              </div>

              {/* 采购文件 */}
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-tender-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <FileText size={14} style={{color:"var(--stage-tender)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">采购文件</span>
                </div>
                <div className="space-y-3">
                  <div>
                    <div className="flex items-center justify-between"><span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">项目概况</span></div>
                    {editingField === 'projectOverview' ? (
                      <div className="mt-1 flex items-start gap-2">
                        <textarea value={editValues.projectOverview} onChange={(e) => setEditValues((prev) => ({ ...prev, projectOverview: e.target.value }))} className="workbench-input !text-xs flex-1 min-h-[100px]" autoFocus />
                        <button type="button" onClick={() => void handleSaveField('projectOverview')} className="neu-btn-xs mt-1"><Save size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-1 block w-full text-left">
                        <span className={`text-sm leading-6 ${(extractedInfoOverride?.projectOverview ?? localItem.projectOverview) ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{(extractedInfoOverride?.projectOverview ?? localItem.projectOverview) || '待补充'}</span>
                        <Pencil size={10} className="inline opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)] ml-1" />
                      </div>
                    )}
                  </div>
                  {/* 「采购文件获取时间」行已删（2026-11-20 用户裁定）：字段整体退役不再展示 */}
                  <div>
                    <div className="flex items-center justify-between"><span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">开标时间</span></div>
                    {editingField === 'bidOpeningTime' ? (
                      <div className="mt-1 flex items-center gap-1.5">
                        <DatetimeInput value={editValues.bidOpeningTime} onChange={(v) => setEditValues((prev) => ({ ...prev, bidOpeningTime: v }))} className="workbench-input !h-[28px] !text-xs flex-1" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('bidOpeningTime'); if (e.key === 'Escape') setEditingField(null); }} />
                        <button type="button" onClick={() => void handleSaveField('bidOpeningTime')} className="neu-btn-xs"><Save size={13} /></button>
                      </div>
                    ) : isPastRound ? (
                      <span className="mt-0.5 block text-sm text-[color:var(--foreground)]">{roundTimeDisplay(pastRoundBpRef?.roundOpeningTime)}</span>
                    ) : (
                      <div className="mt-0.5 flex items-center gap-1">
                        <span className={`text-sm ${(extractedInfoOverride?.bidOpeningTime ?? localItem.bidOpeningTime) ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{(extractedInfoOverride?.bidOpeningTime ?? localItem.bidOpeningTime) || '待补充'}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 供应商邀请/参与 */}
              {['谈判采购', '询比采购', '直接采购', '邀请招标', '竞价采购', '公开招标'].includes(item.procurementMethod) && (
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-announce-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <UserPlus size={14} style={{color:"var(--stage-announce)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">{['邀请招标', '直接采购'].includes(item.procurementMethod) ? '供应商邀请' : '供应商参与'}</span>
                </div>
                <BiddingUnitsField
                  label={['邀请招标', '直接采购'].includes(item.procurementMethod) ? '邀请的供应商' : '参与的供应商'}
                  value={participantNames ?? (extractedInfoOverride?.invitedSuppliers ?? item.invitedSuppliers ?? null)}
                  rows={isPublicEnrollMethod(item.procurementMethod) ? participantDisplayRows : undefined}
                  emptyText={participantOpened ? `暂无已投递${bidDocumentLabel(item.procurementMethod)}的供应商` : '暂无已确认参与的供应商'}
                />
              </div>
              )}

              {/* 专家评审 */}
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-expert-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <Shield size={14} style={{color:"var(--stage-expert)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">评标专家名单</span>
                </div>
                <ExpertInfoField
                  value={extractedInfoOverride?.expertInfo ?? item.expertInfo}
                  bidProjectId={bpRefs.find(r => r.round === (item.currentRound ?? 1))?.id ?? null}
                />
              </div>

              {/* 开标评标 */}
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-evaluation-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <Gavel size={14} style={{color:"var(--stage-evaluation)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">开标评标</span>
                </div>
                <div className="space-y-3">
                  {/* 中标单位 — 重要结果，突出展示 */}
                  <div className="col-span-2">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">中标人</span>
                    {editingField === 'awardedSupplier' ? (
                      <div className="mt-1 flex items-center gap-1.5">
                        <input type="text" value={editValues.awardedSupplier} onChange={(e) => setEditValues((prev) => ({ ...prev, awardedSupplier: e.target.value }))} className="workbench-input !h-[28px] !text-xs" autoFocus />
                        <button type="button" onClick={() => void handleSaveField('awardedSupplier')} className="neu-btn-xs"><Save size={13} /></button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => handleStartEdit('awardedSupplier', extractedInfoOverride?.awardedSupplier ?? item.awardedSupplier)} className="group mt-1 flex w-full items-center gap-2 rounded-[10px] px-3 py-2 text-left"
                        style={{ background: 'color-mix(in oklch, var(--success) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                        <Award size={14} className="shrink-0" style={{ color: 'var(--success)' }} />
                        <span className="text-sm font-semibold text-[color:var(--foreground)]">{(extractedInfoOverride?.awardedSupplier ?? item.awardedSupplier) || <span className="text-[color:var(--muted-foreground)]/50">待确定</span>}</span>
                        {/* 中标通知书已签收标注（2026-12-22 用户指令，修正位置）：左侧项目基本信息·
                            开标评标·中标人——当前轮发出的通知书被签收即标；多家逐家列名（悬浮看全名） */}
                        {(() => {
                          const letters = currentRoundBp ? bpAwardLetters[currentRoundBp.id] ?? [] : [];
                          const signedNames = letters.filter((d) => d.signedAt).map((d) => d.supplierName);
                          if (signedNames.length === 0) return null;
                          return (
                            <span
                              className="ml-auto inline-flex min-w-0 shrink items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold text-[var(--success)]"
                              style={{ background: 'color-mix(in oklch, var(--success) 12%, transparent)' }}
                              title={`中标通知书已签收：${signedNames.join('、')}`}
                            >
                              <CheckCircle2 size={10} className="shrink-0" />
                              通知书已签收{signedNames.length > 1 ? `（${signedNames.length} 家）` : ''}
                            </span>
                          );
                        })()}
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* 合同 */}
              <div className="rounded-[16px] px-4 py-3.5"
                style={{background:"oklch(1 0 0 / 0.32)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)"}}>
                <div className="flex items-center gap-2.5 mb-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]" style={{background:"var(--stage-contract-soft)",boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)"}}>
                    <ScrollText size={14} style={{color:"var(--stage-contract)"}} />
                  </div>
                  <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">合同</span>
                </div>
                <div className="space-y-3">
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">合同编号</span>
                    {editingField === 'contractNumber' ? (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <input type="text" value={editValues.contractNumber} onChange={(e) => setEditValues((prev) => ({ ...prev, contractNumber: e.target.value }))} className="workbench-input !h-[28px] !text-xs" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveField('contractNumber'); if (e.key === 'Escape') setEditingField(null); }} />
                        <button type="button" onClick={() => void handleSaveField('contractNumber')} className="neu-btn-xs"><Save size={13} /></button>
                        <button type="button" onClick={() => setEditingField(null)} className="neu-btn-xs"><X size={13} /></button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => handleStartEdit('contractNumber', extractedInfoOverride?.contractNumber ?? (item.contractNumber || item.demandContractNumber || ''))} className="group mt-0.5 flex items-center gap-1">
                        <span className={`text-sm ${(extractedInfoOverride?.contractNumber || item.contractNumber || item.demandContractNumber) ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{(extractedInfoOverride?.contractNumber || item.contractNumber || item.demandContractNumber) || '待补充'}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </button>
                    )}
                  </div>
                  {/* 合同签订时间（2026-12-22）：合同校验确认写入 / 变更弹窗维护；展示 YYYY-MM-DD（北京零点时刻取日历日）。
                      同其他基本信息字段——点击指向标题栏「变更 / 补遗」，不在此直改 */}
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">签订时间</span>
                    <button
                      type="button"
                      onClick={() => handleStartEdit('contractSignDate', item.contractSignDate ?? '')}
                      className="group mt-0.5 flex items-center gap-1"
                      title={item.contractSignDate ? '修改请走标题栏「变更 / 补遗」' : '合同校验确认写入，或经标题栏「变更 / 补遗」补填'}
                    >
                      <span className={`text-sm tabular-nums ${item.contractSignDate ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>
                        {isoToYmd(item.contractSignDate) || '待补充'}
                      </span>
                      <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                    </button>
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">支付及履约内容</span>
                    {editingField === 'paymentPerformance' ? (
                      <div className="mt-1 flex items-start gap-2">
                        <textarea value={editValues.paymentPerformance} onChange={(e) => setEditValues((prev) => ({ ...prev, paymentPerformance: e.target.value }))} className="workbench-input !text-xs flex-1 min-h-[100px]" autoFocus />
                        <button type="button" onClick={() => void handleSaveField('paymentPerformance')} className="neu-btn-xs mt-1"><Save size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-1 block w-full text-left">
                        <span className={`text-sm leading-6 ${(extractedInfoOverride?.paymentPerformance ?? item.paymentPerformance) ? 'text-[color:var(--foreground)]' : 'text-[color:var(--muted-foreground)]/50'}`}>{(extractedInfoOverride?.paymentPerformance ?? item.paymentPerformance) || '待补充'}</span>
                        <Pencil size={10} className="inline opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)] ml-1" />
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">合同金额</span>
                    {editingField === 'contractAmount' ? (
                      <div className="mt-1 flex items-center gap-1.5">
                        <input type="number" value={editValues.contractAmount} onChange={(e) => setEditValues((prev) => ({ ...prev, contractAmount: e.target.value }))} className="workbench-input !h-[28px] !text-xs" placeholder="输入金额" autoFocus />
                        <button type="button" onClick={() => void handleSaveField('contractAmount')} className="neu-btn-xs"><Save size={13} /></button>
                      </div>
                    ) : (
                      <div className="mt-1 flex items-center gap-1">
                        <span className="text-base font-black tracking-[-0.03em] tabular-nums text-[color:var(--foreground)]">{formatAmount(extractedInfoOverride?.contractAmount ?? item.contractAmount) || <span className="text-sm font-normal text-[color:var(--muted-foreground)]/50">待确定</span>}</span>
                        <Pencil size={10} className="opacity-0 transition group-hover:opacity-100 text-[color:var(--muted-foreground)]" />
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 阶段提示 */}
              <div className="flex items-start gap-3 rounded-xl bg-[color-mix(in_oklch,var(--accent-soft)_30%,transparent)] px-4 py-3">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="mt-0.5 shrink-0 text-[color:var(--accent)]">
                  <circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" />
                </svg>
                <span className="text-xs leading-5 text-[color:var(--foreground)]">
                  {stageLocked
                    ? isSupplementStage
                      ? '开标已确认，本阶段已锁定；如需补充材料请联系管理员处理。'
                      : '该阶段尚未解锁，需要先完成前一个阶段。'
                    : isSupplementStage
                      ? '本阶段建项时未上传文件：可补传材料、补填信息后点击「补录完成」，项目进度不受影响。'
                    : selectedStage.stageKey === 'PROCUREMENT_DEMAND' && isCurrentStage
                      ? '请上传采购需求申请表（PDF / Word / TXT），系统将自动提取项目基本信息。'
                    : selectedStage.stageKey === 'INITIATION' && isCurrentStage
                      ? '请上传采购立项申请表（PDF / Word / TXT），核实补充信息后进入采购文件阶段。'
                    : selectedStage.stageKey === 'TENDER_DOCUMENT' && isCurrentStage
                      ? '请上传或编写采购文件（.docx）。直接采购/谈判采购可在线编辑。'
                    : selectedStage.stageKey === 'SUPPLIER_INVITATION' && isCurrentStage
                      ? '请点击流程卡「供应商邀请」按钮，构建邀请名单并发送通知。'
                    : selectedStage.stageKey === 'PUBLIC_ANNOUNCEMENT' && isCurrentStage
                      ? '请点击流程卡「公告制作与发布」生成并发布采购公告。'
                    : selectedStage.stageKey === 'EXPERT_SELECTION' && isCurrentStage
                      ? '请点击流程卡「专家抽取」从专家库中选取评标专家。'
                    : selectedStage.stageKey === 'BID_EVALUATION' && isCurrentStage
                      ? '请点击流程卡「开标确认」查看供应商投递情况并推进开标流程。'
                    : selectedStage.stageKey === 'AWARD_DECISION' && isCurrentStage
                      ? '请上传评标报告和定标文件，确认中标人信息。'
                    : selectedStage.stageKey === 'CONTRACT' && isCurrentStage
                      ? '请上传合同文件后点击流程卡「合同校验」：AI 判定签字盖章终版并核对双方单位，确认后写入合同信息。'
                    : selectedStage.stageKey === 'DIRECT_PURCHASE_FILING' && isCurrentStage
                      ? '请点击流程卡「备案表编写」按附件6生成直接采购备案表，自动填入项目与合同信息，完成后即可归档。'
                    : !canModify
                      ? '只读视野：本项目由他人创建，内容仅供查阅。'
                    : readOnly
                      ? '项目已归档，本阶段材料仅供查阅。'
                    : selectedStage.status === 'COMPLETED'
                      ? '该阶段已完成，仍可继续补充材料，保持归档完整。'
                      : '请上传当前阶段所需材料，确认无误后再推进到下一阶段。'}
                </span>
              </div>
            </div>

            {/* 右栏：wb-panel 玻璃容器（渐变 + 内高光 + 方向性三影） */}
            <div className="wb-panel gap-5 px-5 py-5">
              {/* 当前步骤 hero —— 阶段焦点面板 */}
              <div
                className="pm-current-step-hero -mx-5 -mt-5 mb-1 overflow-hidden rounded-t-[20px]"
                style={{
                  '--step-color': heroVisual.colorVar,
                  '--step-color-soft': `color-mix(in oklch, ${heroVisual.colorVar} 10%, transparent)`,
                  background:
                    `linear-gradient(105deg, oklch(1 0 0 / 0.95) 0%, color-mix(in oklch, ${heroVisual.colorVar} 7%, oklch(0.98 0.003 258 / 0.5)) 65%)`,
                  borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)',
                } as React.CSSProperties}
              >
                <span className="pm-current-step-hero__glow" />
                {/* eyebrow：当前步骤 + 步骤进度 */}
                <div className="relative flex items-center justify-between gap-3 px-5 pt-4 pb-2">
                  <div className="flex items-center gap-2">
                    <span className="pm-current-step-hero__dot" />
                    <span className="text-[10px] font-bold uppercase tracking-[0.16em]" style={{ color: 'var(--step-color)' }}>
                      当前步骤
                    </span>
                  </div>
                  <span className="text-[11px] font-semibold tabular-nums text-[color:var(--muted-foreground)]">
                    第 {stepPosition.number} 步 / 共 {stepPosition.total} 步
                  </span>
                </div>
                {/* 主标题：大图标 + 阶段名 + 应提供资料（红色，标题右侧）+ 状态徽章 */}
                <div className="relative flex items-center gap-3.5 px-5 pb-4">
                  <div
                    className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[14px]"
                    style={{
                      background: 'color-mix(in oklch, var(--step-color) 15%, transparent)',
                      boxShadow:
                        'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 5px oklch(0.55 0.03 258 / 0.1), -1px -1px 3px oklch(1 0 0 / 0.8)',
                    }}
                  >
                    <HeroIcon size={22} style={{ color: 'var(--step-color)' }} />
                  </div>
                  <div className="flex min-w-0 flex-1 items-baseline gap-3">
                    <div className="text-[1.05rem] font-bold leading-tight tracking-[-0.02em] text-[color:var(--foreground)]">
                      {selectedStage.stageName}
                    </div>
                    {/* 本步骤应提供资料（阶段材料清单提示，2026-09-24）：红色、标题右侧 */}
                    {STAGE_REQUIRED_MATERIALS[selectedStage.stageKey] && (
                      <p className="min-w-0 truncate text-xs font-semibold leading-5 text-[oklch(0.52_0.19_25)]" title={STAGE_REQUIRED_MATERIALS[selectedStage.stageKey].join('、') + '等'}>
                        应提供：{STAGE_REQUIRED_MATERIALS[selectedStage.stageKey].join('、')}等
                      </p>
                    )}
                  </div>
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[11px] font-bold tracking-[0.04em]"
                    style={{
                      background: 'color-mix(in oklch, var(--step-color) 13%, transparent)',
                      color: 'var(--step-color)',
                      boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)',
                    }}
                  >
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--step-color)' }} />
                    {PROJECT_STAGE_STATUS_LABELS[selectedStage.status]}
                  </span>
                </div>
              </div>

              {/* 阶段描述 */}
              <p className="text-sm leading-6 text-[color:var(--muted-foreground)]">
                {isPastRound ? '该步骤属已完成的历史轮次，仅供查看。' : stageLocked ? '当前阶段尚未解锁。请先完成上一个阶段，再继续上传当前材料。' : selectedStage.status === 'COMPLETED' ? '当前阶段已完成。仍可继续补充材料，保持归档完整。' : '请上传当前阶段所需材料，确认无误后再推进到下一阶段。'}
              </p>

              {/* 分析相位提示条 — sticky 固定（2026-11-26 用户裁定：删除上传相位聚合条——
                  与上传区内的每文件进度行重复；上传进度统一走 UploadProgressList 全局设计，
                  取消按钮移至操作行。上传期间不显示分析提示，防误导） */}
              {analysisLoading && !uploading && (
                <div className="sticky top-0 z-10 -mx-5 px-5 py-2 mb-1"
                  style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.95), oklch(0.98 0.003 258 / 0.8))', borderBottom: '1px solid oklch(0.6 0.04 258 / 0.12)' }}>
                  <div className="flex items-center gap-3">
                    <Loader2 size={15} className="animate-spin text-[color:var(--accent)] shrink-0" />
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-[0.8rem] font-semibold text-[color:var(--foreground)]">正在智能分析文件内容…</span>
                      <span className="text-[10px] text-[color:var(--muted-foreground)]">AI 正在识别文件类型与内容，分析完成后即可确认阶段完成</span>
                    </div>
                  </div>
                </div>
              )}

              {/* 已上传文件列表 */}
              <StageFileList
                files={selectedStage.attachments}
                projectId={item.id}
                frozenAttachmentIds={
                  selectedStage.stageKey === 'TENDER_DOCUMENT' &&
                  selectedStage.status === 'COMPLETED' &&
                  selectedStage.officialTenderAttachmentId
                    ? [selectedStage.officialTenderAttachmentId]
                    : undefined
                }
                readOnly={actionsDisabled || isPastRound} /* 2026-10-26：旧轮附件只读——删除/编辑入口一并收口（后端 PAST_ROUND_READONLY 硬闸同步） */
                onDeleted={async (deletedObjectKey) => {
                  // 判断被删文件是否"采购文件"（信息来源），而非审批表/公告/合同等附件
                  const deletedFile = selectedStage.attachments.find((a) => a.objectKey === deletedObjectKey);
                  const deletedName = deletedFile?.fileName || '';
                  const isTenderDoc = isTenderMainFile(deletedName);

                  if (isTenderDoc && selectedStage.stageKey === 'TENDER_DOCUMENT') {
                    // 删除采购文件：清空提取信息（DB 持久化）+ 文件分析
                    tenderFileJustDeletedRef.current = true; // 阻止 onUpdated 后 useEffect[item] 恢复提取字段
                    try {
                      await updateProjectExtractedInfo(item.id, { projectOverview: '', bidOpeningTime: '', evaluationMethod: '' });
                    } catch (e) {
                      setErrorMessage(userFacingMessage(e, '清空提取信息失败'));
                    }
                    // 前端立即清空 localItem（乐观更新，不等 onUpdated）
                    setLocalItem((prev) => prev ? {
                      ...prev,
                      projectOverview: null,
                      bidOpeningTime: null,
                      evaluationMethod: null,
                    } : prev);
                    setExtractedInfoOverride((prev) => prev ? {
                      ...prev,
                      projectOverview: null,
                      bidOpeningTime: null,
                    } : null);
                    setAnalysis(null);
                  }

                  await handleUpdated();
                  // 非采购文件：仅过滤被删文件的 analysis
                  if (!isTenderDoc && analysis) {
                    setAnalysis({ ...analysis, fileAnalyses: analysis.fileAnalyses.filter((fa) => fa.objectKey !== deletedObjectKey) });
                  }
                }}
                onEdit={actionsDisabled || isPastRound ? undefined : (attachmentId, fileName) => setEditingFile({ attachmentId, fileName, stageKey: selectedStage.stageKey })}
              />

              {/* 上传区 —— cgzxui 内凹底（已归档：整体禁用） */}
              <div className="rounded-xl p-4" style={{background:"color-mix(in oklch,var(--muted) 25%,transparent)",boxShadow:"inset 1px 2px 5px oklch(0.55 0.03 258 / 0.14), inset -1px -1px 2px oklch(1 0 0 / 0.5)"}}>
                <label className={`flex cursor-pointer items-center justify-center gap-3 rounded-lg px-4 py-3 transition ${stageLocked || actionsDisabled ? 'cursor-not-allowed opacity-40' : 'bg-[oklch(1_0_0/0.5)] hover:bg-[oklch(1_0_0/0.75)]'}`} style={stageLocked || actionsDisabled ? {} : {boxShadow:"inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)"}}>
                  <UploadCloud size={20} className="shrink-0 text-[color:var(--muted-foreground)]" />
                  <div className="min-w-0 text-left">
                    <span className="text-sm font-medium text-[color:var(--foreground)]">{selectedFiles.length > 0 ? `已选择 ${selectedFiles.length} 个文件` : '选取文件（支持多选）'}</span>
                    <span className="mt-0.5 block text-xs text-[color:var(--muted-foreground)]">{selectedFiles.length > 0 ? '点击重新选择' : '点击浏览或拖拽文件到此区域'}</span>
                  </div>
                  <input ref={fileInputRef} type="file" multiple accept={ATTACHMENT_ACCEPT} disabled={stageLocked || actionsDisabled} onChange={(event) => {
                    // 附件统一限制（2026-10-19）：100MB + 9 扩展白名单，坏文件当场提示并剔除
                    const picked = Array.from(event.target.files ?? []);
                    const invalid = picked.map((f) => validateAttachmentFile(f)).filter(Boolean) as string[];
                    const okFiles = picked.filter((f) => !validateAttachmentFile(f));
                    if (invalid.length > 0) toast.error(invalid[0] + (invalid.length > 1 ? ` 等 ${invalid.length} 个文件被跳过` : ''));
                    if (okFiles.length > 0) setSelectedFiles(okFiles);
                    event.target.value = '';
                  }} className="sr-only" />
                </label>
                <p className="mt-2 text-[11px] leading-4 text-[color:var(--muted-foreground)]">{ATTACHMENT_HINT}，可选择多个文件</p>

                {selectedFiles.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {selectedFiles.map((file, index) => (
                      <span key={index} className="inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_oklch,var(--accent-soft)_40%,transparent)] px-3 py-1 text-xs text-[color:var(--foreground)]">
                        <Paperclip size={11} className="text-[color:var(--muted-foreground)]" />{file.name}
                      </span>
                    ))}
                  </div>
                )}

                {/* 上传行列表（2026-11-06 spec §4.2）：发起后接管展示——每文件字节进度/
                    状态/失败重试；失败/取消行保留至全部处理完或切换步骤 */}
                {stageUploads.items.length > 0 && (
                  <div className="mt-3">
                    <UploadProgressList items={stageUploads.items} onRetry={stageUploads.retry} retryDisabled={uploading} recognizingIds={recognizingIds} />
                  </div>
                )}

                {!actionsDisabled && (
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" onClick={() => void uploadStageFiles()} disabled={uploading || selectedFiles.length === 0 || stageLocked} className="neu-btn-primary">
                    {uploading ? (<><Loader2 size={15} className="animate-spin" />上传中…</>) : (<><UploadCloud size={15} />{selectedStage.status === 'COMPLETED' ? '补充材料' : '上传所选文件'}</>)}
                  </button>
                  {uploading && (
                    /* 取消上传（2026-11-26 随聚合条移入操作行）：中止队列，已传完成的文件保留 */
                    <button type="button" onClick={stageUploads.cancel} className="neu-btn-soft !px-3 !py-1.5 !text-[11px]"><X size={12} />取消上传</button>
                  )}
                  <button type="button" onClick={() => void markStageCompleted(selectedStage)} disabled={!canCompleteStage || submitting} title={completeBlockTitle} className="neu-btn-primary is-success">
                    {submitting ? (<><Loader2 size={15} className="animate-spin" />提交中…</>) : selectedStage.status === 'COMPLETED' ? (<><CheckCircle2 size={15} />已完成</>) : stageProcessing ? (<><Loader2 size={15} className="animate-spin opacity-50" />等待分析完成…</>) : isSupplementStage ? (<><CheckCircle2 size={15} />补录完成</>) : (<><CheckCircle2 size={15} />标记本阶段完成</>)}
                  </button>
                  {/* 履约待办在页面上也说一声（title 触屏看不到）：与接口 409 文案同口径「还有 N 个节点未确认」 */}
                  {contractPerformanceRequired && (
                    <span className="text-xs font-medium text-[var(--warning)]">还有 {performancePendingCount} 个履约节点未确认</span>
                  )}
                  {selectedFiles.length > 0 && !uploading && (
                    <button type="button" onClick={() => { setSelectedFiles([]); if (fileInputRef.current) fileInputRef.current.value = ''; }} className="neu-btn-soft !px-3 !py-1.5 !text-[11px]"><X size={12} />清空选择</button>
                  )}
                </div>
                )}
              </div>

              {/* 文件分析 / 步骤分析 */}
              <hr className="wb-section-rule" />

              {/* 有阶段文件：文件分析/步骤分析 Tab 切换；无文件：仅步骤分析 */}
              {stageFileAnalysis.length > 0 ? (
                <div className="flex items-center gap-1 mb-3">
                  <button
                    type="button"
                    onClick={() => setStepAnalysisTab('file')}
                    className={stepAnalysisTab === 'file' ? 'neu-btn-xs is-info' : 'neu-btn-xs'}
                  >文件分析</button>
                  <button
                    type="button"
                    onClick={() => setStepAnalysisTab('step')}
                    className={stepAnalysisTab === 'step' ? 'neu-btn-xs is-info' : 'neu-btn-xs'}
                  >步骤分析</button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[0.95rem] font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
                    步骤分析
                  </span>
                </div>
              )}

              {/* 步骤分析内容（无文件时常驻；有文件时 Tab=step 显示；仅已完成阶段） */}
              {(stageFileAnalysis.length === 0 || stepAnalysisTab === 'step') && (
                <div>
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <span className="text-[11px] font-semibold text-[color:var(--muted-foreground)]">
                      {selectedStage.stageName}步骤分析
                    </span>
                    <button type="button" disabled={stepAnalysisLoading || stageLocked || selectedStage.status !== 'COMPLETED'} onClick={() => loadStepAnalysis(true)} className="neu-btn-xs is-info"
                      title={selectedStage.status !== 'COMPLETED' ? '完成本阶段后才能进行步骤分析' : undefined}>
                      <RefreshCw size={12} className={stepAnalysisLoading ? 'animate-spin' : ''} />重新分析
                    </button>
                  </div>
                  {selectedStage.status !== 'COMPLETED' && (
                    <div className="flex flex-col items-center justify-center gap-2 rounded-lg px-4 py-8 text-center"
                      style={{ border: '1px dashed color-mix(in oklch, var(--muted-foreground) 30%, transparent)' }}>
                      <ListChecks size={22} strokeWidth={1.6} className="text-[var(--muted-foreground)] opacity-60" />
                      <div className="text-sm font-semibold text-[color:var(--foreground)]">本阶段尚未完成</div>
                      <div className="max-w-[420px] text-[11px] leading-5 text-[color:var(--muted-foreground)]">
                        「{selectedStage.stageName}」阶段完成后才能进行步骤分析——进行中或待解锁的步骤过程数据尚未定型。
                      </div>
                    </div>
                  )}
                  <div className="max-h-[320px] overflow-y-auto pr-1">
                    {stepAnalysisError ? (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6" style={{background:"color-mix(in oklch,var(--danger) 8%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.1)"}}>{stepAnalysisError}</div>
                    ) : stepAnalysisLoading ? (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6 text-[color:var(--muted-foreground)]" style={{background:"color-mix(in oklch,var(--muted) 30%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>
                        <Loader2 size={14} className="animate-spin inline mr-2 text-[color:var(--accent)]" />正在生成本阶段步骤分析…
                      </div>
                    ) : stepAnalysisEmpty && selectedStage.status === 'COMPLETED' ? (
                      /* 已完成但无数据：步骤分析专用空态（未完成阶段的空态由上方「本阶段尚未完成」引导块独占） */
                      <div className="flex flex-col items-center justify-center gap-2 rounded-lg px-4 py-8 text-center"
                        style={{ border: '1px dashed color-mix(in oklch, var(--muted-foreground) 30%, transparent)' }}>
                        <ListChecks size={22} strokeWidth={1.6} className="text-[var(--muted-foreground)] opacity-60" />
                        <div className="text-sm font-semibold text-[color:var(--foreground)]">「{selectedStage.stageName}」尚无步骤分析</div>
                        <div className="max-w-[420px] text-[11px] leading-5 text-[color:var(--muted-foreground)]">
                          该阶段还没有可采集的过程数据。完成本阶段的实际操作（如提出需求、立项审批、编制采购文件、发送邀请、抽取专家、推进开评标、定标签约）后，点击「重新分析」即可生成本阶段的过程分析。
                        </div>
                      </div>
                    ) : stepAnalysisContent ? (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6 text-[color:var(--foreground)] whitespace-pre-wrap" style={{background:"color-mix(in oklch,var(--muted) 30%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>
                        {stepAnalysisContent}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}

              {/* 文件分析内容：仅 Tab=file 时显示 */}
              {stepAnalysisTab === 'file' && (
                <>
                  <div className="max-h-[320px] overflow-y-auto pr-1">
                    {analysisError ? (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6" style={{background:"color-mix(in oklch,var(--danger) 8%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.1)"}}>{analysisError}</div>
                    ) : analysisLoading ? (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6 text-[color:var(--muted-foreground)]" style={{background:"color-mix(in oklch,var(--muted) 30%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>正在分析已上传文件…</div>
                    ) : currentFileAnalysis ? (
                      <div className="rounded-lg px-4 py-4" style={{background:"color-mix(in oklch,var(--muted) 30%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>
                        <div className="text-sm font-semibold text-[color:var(--foreground)]">{currentFileAnalysis.fileName}</div>
                        <div className="mt-2 text-[11px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)]">与当前步骤是否匹配</div>
                        <div className="mt-1 text-sm leading-6 text-[color:var(--foreground)]">{currentFileAnalysis.stageMatch}</div>
                        <div className="mt-3 text-[11px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)]">核心内容摘要</div>
                        <div className="mt-1 text-sm leading-6 text-[color:var(--foreground)] whitespace-pre-wrap">{currentFileAnalysis.contentSummary}</div>
                      </div>
                    ) : (
                      <div className="rounded-lg px-4 py-4 text-sm leading-6 text-[color:var(--muted-foreground)]" style={{background:"color-mix(in oklch,var(--muted) 30%,transparent)",boxShadow:"inset 1px 2px 4px oklch(0.55 0.03 258 / 0.12), inset -1px -1px 2px oklch(1 0 0 / 0.4)"}}>当前还没有可分析的上传文件。</div>
                    )}
                  </div>

                  {stageFileAnalysis.length > 1 && !analysisLoading && (
                    <div className="flex items-center justify-between gap-3">
                      <button type="button" onClick={() => setCurrentFileIndex(Math.max(0, currentFileIndex - 1))} disabled={currentFileIndex === 0} className="neu-btn-xs"><ChevronLeft size={14} />上一份</button>
                      <span className="text-xs font-semibold text-[color:var(--muted-foreground)]">{currentFileIndex + 1} / {stageFileAnalysis.length}</span>
                      <button type="button" onClick={() => setCurrentFileIndex(Math.min(stageFileAnalysis.length - 1, currentFileIndex + 1))} disabled={currentFileIndex === stageFileAnalysis.length - 1} className="neu-btn-xs"><ChevronRight size={14} />下一份</button>
                    </div>
                  )}
                </>
              )}

          </div>
        </div>
      </div>
    </section>

      <LoginErrorDialog
        isOpen={Boolean(errorMessage)}
        title="操作失败"
        message={errorMessage ?? ''}
        onClose={() => setErrorMessage(null)}
      />

      {/* 时间轴弹窗（2026-11-13）：按钮入口在标题栏项目终止左侧 */}
      <ProjectTimelineDialog open={timelineOpen} onClose={() => setTimelineOpen(false)} pmiId={item.id} refreshKey={timelineVersion} />

      {/* 同文件查重确认（2026-11-26 用户需求）：内容 sha256 命中已上传附件——
          提示核对所属步骤并上传至对应步骤，确认后才继续 */}
      {dupConfirm && (
        <Modal
          open
          onClose={() => setDupConfirm(null)}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]"><FileWarning size={14} strokeWidth={1.9} className="text-[var(--warning)]" /></span>
              存在内容完全相同的文件
            </span>
          }
          description={<span>按文件内容比对（并非仅名称相同），以下文件已在本项目中上传过</span>}
          size="md"
          footer={
            <>
              <button type="button" onClick={() => setDupConfirm(null)} className="neu-btn-soft !h-9 !text-xs">取消上传</button>
              <button
                type="button"
                onClick={() => {
                  const d = dupConfirm;
                  setDupConfirm(null);
                  startUploadQueue(d.files, d.ctx);
                }}
                className="neu-btn-soft is-danger !h-9 !text-xs"
              >
                仍要上传
              </button>
            </>
          }
        >
          <div className="space-y-3">
            <div className="rounded-[12px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-4 py-3 text-xs leading-5 text-[var(--foreground)]">
              建议先确认这些文件所属的步骤，并上传至对应步骤中；确认内容确属需要在本步骤再次上传时，再点击「仍要上传」。
            </div>
            <div className="space-y-2">
              {dupConfirm.matches.map(({ file, duplicates }, i) => (
                <div key={i} className="rounded-[10px] border border-[oklch(0.78_0.03_258/0.45)] px-3 py-2.5">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--foreground)]">
                    <Paperclip size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                    <span className="truncate">{file.name}</span>
                  </div>
                  <div className="mt-1 space-y-0.5">
                    {duplicates.map((d) => (
                      <div key={d.id} className="text-xs text-[var(--muted-foreground)]">
                        与「{d.stageName ?? d.stageKey ?? '项目附件'}{d.round && d.round > 1 ? `（第 ${d.round} 轮）` : ''}」步骤的《{d.fileName}》内容完全相同
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}

      {/* 项目终止对话框：填终止原因，快照当前步骤与已有资料 */}
      {terminateOpen && (
        <Modal
          open
          onClose={() => !terminating && setTerminateOpen(false)}
          closeOnBackdrop={!terminating}
          closeOnEsc={!terminating}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]"><Ban size={14} strokeWidth={1.9} className="text-[var(--danger)]" /></span>
              项目终止
            </span>
          }
          description={<span>终止后项目进入「已终止」列表并写入采购台账，此后只读</span>}
          size="md"
          footer={
            <>
              <button type="button" onClick={() => setTerminateOpen(false)} disabled={terminating} className="neu-btn-soft !h-9 !text-xs">取消</button>
              <button type="button" onClick={() => void submitTerminate()} disabled={terminating || !terminateReason.trim()} className="neu-btn-soft is-danger !h-9 !text-xs">{terminating ? '终止中…' : '确认终止'}</button>
            </>
          }
        >
          <div className="space-y-4">
            <div>
              <div className="mb-1.5 text-xs font-semibold text-[var(--muted-foreground)]">终止原因（必填，至少 2 字）</div>
              <textarea
                value={terminateReason}
                onChange={(e) => setTerminateReason(e.target.value)}
                placeholder="请填写项目终止的具体原因…"
                className="neu-input min-h-[88px] w-full resize-none text-sm"
                minLength={2}
                autoFocus
              />
            </div>

            {/* 终止通知配置（2026-09-21 拍板：由用户选择通知对象） */}
            <div>
              <div className="mb-1.5 text-xs font-semibold text-[var(--muted-foreground)]">终止通知</div>
              <div className="space-y-1.5">
                {([
                  { key: 'none', label: '不发送通知', desc: '' },
                  { key: 'accepted', label: '通知已确认参加的供应商', desc: '仅回执「已确认参加」的供应商' },
                ] as const).map((opt) => (
                  <label
                    key={opt.key}
                    className={`flex cursor-pointer items-start gap-2.5 rounded-[10px] px-3 py-2.5 transition ${
                      terminateNotify === opt.key
                        ? 'bg-[color-mix(in_oklch,var(--danger)_8%,transparent)]'
                        : 'bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] hover:bg-[color-mix(in_oklch,var(--muted-foreground)_9%,transparent)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="terminate-notify"
                      checked={terminateNotify === opt.key}
                      onChange={() => setTerminateNotify(opt.key)}
                      className="mt-0.5 accent-[var(--danger)]"
                    />
                    <span className="min-w-0">
                      <span className={`block text-xs font-semibold ${terminateNotify === opt.key ? 'text-[var(--danger)]' : 'text-[color:var(--foreground)]'}`}>{opt.label}</span>
                      {opt.desc && <span className="mt-0.5 block text-[11px] leading-4 text-[var(--muted-foreground)]">{opt.desc}</span>}
                    </span>
                  </label>
                ))}
              </div>
              {terminateNotify !== 'none' && (
                <p className="mt-1.5 text-[11px] leading-4 text-[var(--muted-foreground)]">
                  通知将包含项目名称、终止日期与终止原因，发送至所选供应商的门户站内信。
                </p>
              )}
            </div>

            {/* 流标公告选项（2026-11-16 用户裁定）：终止后可直接转流标公告编写向导并发布 */}
            <div>
              <div className="mb-1.5 text-xs font-semibold text-[var(--muted-foreground)]">流标公告</div>
              <div className="space-y-1.5">
                {([
                  { key: 'no', label: '暂不编写', desc: '终止后可稍后在项目详情或公告发布中心编写' },
                  { key: 'yes', label: '终止后编写并发布流标公告', desc: '终止完成后自动打开流标公告编写向导，终止原因将预填至流标原因' },
                ] as const).map((opt) => (
                  <label
                    key={opt.key}
                    className={`flex cursor-pointer items-start gap-2.5 rounded-[10px] px-3 py-2.5 transition ${
                      (opt.key === 'yes') === terminateFailedBid
                        ? 'bg-[color-mix(in_oklch,var(--danger)_8%,transparent)]'
                        : 'bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] hover:bg-[color-mix(in_oklch,var(--muted-foreground)_9%,transparent)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="terminate-failed-bid"
                      checked={(opt.key === 'yes') === terminateFailedBid}
                      onChange={() => setTerminateFailedBid(opt.key === 'yes')}
                      className="mt-0.5 accent-[var(--danger)]"
                    />
                    <span className="min-w-0">
                      <span className={`block text-xs font-semibold ${(opt.key === 'yes') === terminateFailedBid ? 'text-[var(--danger)]' : 'text-[color:var(--foreground)]'}`}>{opt.label}</span>
                      {opt.desc && <span className="mt-0.5 block text-[11px] leading-4 text-[var(--muted-foreground)]">{opt.desc}</span>}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {/* 终止警示（2026-11-12 用户裁定：红色分条 +「请注意」标题） */}
            <div className="rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_22%,transparent)] bg-[color-mix(in_oklch,var(--danger)_6%,transparent)] px-4 py-3">
              <div className="text-xs font-bold text-[var(--danger)]">请注意：</div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs leading-5 text-[var(--danger)]">
                <li>终止将记录当前所在阶段（{(() => { const s = item.stages.find((st) => st.stageKey === item.currentStage); return s?.stageName ?? item.currentStage; })()}）及已上传资料，写入采购台账（标记为已取消）。</li>
                <li>已发布的采购公告将同步下架。</li>
                <li>进行中的招标流程联动流标。</li>
                <li>未完成工作安排自动取消。</li>
                <li>操作不可逆，终止后不可恢复；如需继续采购请重新建立项目。</li>
              </ul>
            </div>
          </div>
        </Modal>
      )}

      {/* 归档确认对话框 */}
      {showArchiveConfirm && (
        <Modal
          open
          onClose={() => setShowArchiveConfirm(false)}
          title="确认归档"
          size="sm"
          footer={
            <>
              <button className="neu-btn-soft" onClick={() => setShowArchiveConfirm(false)}>取消</button>
              <button className="neu-btn-primary is-success" onClick={() => void confirmArchive()}>确认归档</button>
            </>
          }
        >
          <p className="text-sm leading-6 text-[color:var(--muted-foreground)]">
            归档后项目将从项目管理列表中移除，并同步生成正式采购台账记录。归档完成后可在归档文件中查看。
          </p>

        </Modal>
      )}

      {/* 采购文件编写弹窗 */}
      {tenderWriteStageAction === 'TENDER_DOCUMENT' && (
        <TenderWriteModal
          isOpen
          onClose={() => setTenderWriteStageAction(null)}
          procurementMethod={item.procurementMethod}
          projectTitle={item.title}
          project={item}
          onAttachmentUploaded={(result) => handleStageAttachmentChanged('TENDER_DOCUMENT', result)}
          onUpdated={handleUpdated}
        />
      )}

      {/* 招标文件编辑修改弹窗 */}
      {editingFile && (
        <TenderFileEditorModal
          isOpen
          projectId={item.id}
          attachmentId={editingFile.attachmentId}
          attachmentName={editingFile.fileName}
          onClose={() => setEditingFile(null)}
          onFileReplaced={async () => {
            if (editingFile) handleStageAttachmentChanged(editingFile.stageKey);
            await handleUpdated();
          }}
        />
      )}

      {/* 供应商邀请弹窗 */}
      <SupplierExtractModal
        isOpen={supplierExtractOpen}
        onClose={() => {
          setSupplierExtractOpen(false);
          setTimeout(() => loadStepAnalysis(true), 200); // 名单可能变化，刷新步骤分析
        }}
        project={item}
        onAttachmentUploaded={reloadItemAttachments}
      />

      {/* 专家抽取弹窗 */}
      <ExpertExtractModal
        isOpen={expertExtractOpen}
        onClose={() => {
          setExpertExtractOpen(false);
          setTimeout(() => loadStepAnalysis(true), 200); // 名单可能变化，刷新步骤分析
        }}
        project={item}
      />

      {/* 变更 / 补遗三步弹窗（2026-11-11 变更体系）：左栏基本信息唯一编辑入口 */}
      <ChangeModal
        isOpen={changeModalOpen}
        onClose={() => setChangeModalOpen(false)}
        item={item}
        currentStage={item.currentStage}
        bidOpened={isBidLocked}
        currentValues={changeCurrentValues}
        tenderDocOptions={tenderDocOptions}
        onRegistered={async (ctx, publish, pending) => {
          if (publish && pending) {
            // 发布优先（2026-11-12 裁定）：信息尚未登记——公告发布成功才补登记；
            // 向导被取消 = 放弃本次修改，数据不动
            await openChangeWizardPublishFirst(
              {
                category: ctx.category,
                round: ctx.round,
                reason: ctx.reason,
                changeContent: ctx.changeContent,
                ...(ctx.publishStart || ctx.publishEnd || ctx.patchExtra ? {
                  patchExtra: {
                    ...(ctx.publishStart ? { announcementStart: ctx.publishStart } : {}),
                    ...(ctx.publishEnd ? { announcementEnd: ctx.publishEnd } : {}),
                    ...(ctx.patchExtra ?? {}),
                  },
                } : {}),
              },
              pending,
            );
            return;
          }
          handleUpdated();
          setChangeWizardCtx({
            category: ctx.category,
            recordId: ctx.recordId,
            patch: {
              projectName: item.title,
              projectCode: item.projectCode ?? '',
              changeRound: String(ctx.round),
              changeReason: ctx.reason,
              changeContent: ctx.changeContent,
              sourceAnnouncement: await fetchSourceAnnouncement(),
              ...(ctx.publishStart ? { announcementStart: ctx.publishStart } : {}),
              ...(ctx.publishEnd ? { announcementEnd: ctx.publishEnd } : {}),
              ...(ctx.patchExtra ?? {}),
            },
          });
          if (publish) {
            setAnnouncementCategory(ctx.category);
            setAnnouncementPublishOpen(true);
          } else {
            toast.info('已留档；稍后可在「变更 / 补遗记录」中对本轮发布公告');
          }
        }}
      />

      {/* 公告制作与发布弹窗（两步向导）*/}
      <AnnouncementPublishWizard
        isOpen={announcementPublishOpen}
        initialDraftPatch={changeWizardCtx?.patch ?? terminateFailedBidPatch ?? undefined}
        onClose={() => {
          if (changeWizardCtx?.pendingRegister && !publishFirstDoneRef.current) {
            toast.info('已取消发布，本次修改未登记');
          }
          if (changeWizardCtx?.pendingRegister) {
            setChangeWizardCtx(null);
          }
          publishFirstDoneRef.current = false;
          setTerminateFailedBidPatch(null);
          setAnnouncementPublishOpen(false);
          setAnnouncementCategory('procurement_document');
        }}
        project={item}
        onPublished={(result) => {
          // 发布优先模式（2026-11-12 裁定）：公告成功 → 现在补登记信息变更并回填关联
          if (changeWizardCtx?.pendingRegister && (announcementCategory === 'change_notice' || announcementCategory === 'addendum') && result?.id) {
            publishFirstDoneRef.current = true; // 先于 onClose 置位，防误报取消
            // 开标时间以公告最终稿为准（2026-12-08）：公告编写里可改开标时间——补登记载荷
            // 随之对齐（登记的才是公告发布的时间，多位一体不脱节）；清空=纯说明、不动时间
            const payload = { ...changeWizardCtx.pendingRegister, fields: { ...changeWizardCtx.pendingRegister.fields } };
            const finalOpen = (result?.finalBidOpeningTime ?? '').trim();
            const currentOpen = cnToDatetimeLocal(item.bidOpeningTime);
            if (finalOpen && finalOpen !== currentOpen) payload.fields.bidOpeningTime = localInputToIso(finalOpen);
            else if (!finalOpen) delete payload.fields.bidOpeningTime;
            void registerChange(item.id, payload)
              .then(async (r) => {
                await bindChangeAnnouncement(item.id, r.record.id, result.id);
                toast.success(`公告已发布，第 ${r.record.round} 轮变更已登记`);
                setChangeWizardCtx(null);
                handleUpdated();
              })
              .catch((err: Error) => {
                toast.error(`公告已发布，但变更登记失败：${err.message}（请在记录中重试登记）`);
              });
          } else if (changeWizardCtx && (announcementCategory === 'change_notice' || announcementCategory === 'addendum') && result?.id) {
            // 已登记路径：回填关联（闭环记录上的「公告待发」红标）
            void bindChangeAnnouncement(item.id, changeWizardCtx.recordId, result.id).then(() => handleUpdated()).catch(() => {});
          }
          handleUpdated();
          setBpDataTick((t) => t + 1); // 公告闸 flag 即时刷新：failedBidNoticePublished 依赖 refs 重拉，不 bump 会拿旧值重开向导
          // 流标统一流（2026-10-23）：failed_bid 发布成功 → 自动进入决策向导（是否继续/信息确认/重启）；
          // 终止后转写的流标公告除外（skipAbortRestartRef）——项目已终止，决策向导无意义。
          // 定时待发（2026-12-02）同样不开——到点发布前流标不生效，决策向导里「确认重启」必被
          // 「尚未流标」闸拦下（用户被动实录）；状态改由详情页「已定时待发」提示条交代
          if (announcementCategory === 'failed_bid') {
            if (skipAbortRestartRef.current) {
              skipAbortRestartRef.current = false;
            } else if (!result?.scheduledAt) {
              setAbortRestartOpen(true);
            }
          }
        }}
        initialCategory={announcementCategory}
        onStageAttachmentUploaded={(result) => handleStageAttachmentChanged('PUBLIC_ANNOUNCEMENT', result)}
      />

      {/* 流标决策向导（2026-10-23 统一流）：公告闸后进入；终止分支唤起既有终止对话框 */}
      <AbortRestartDialog
        isOpen={abortRestartOpen}
        onClose={() => setAbortRestartOpen(false)}
        item={item}
        currentRoundBidProjectId={currentRoundBp?.id ?? null}
        onRequestTerminate={() => { setAbortRestartOpen(false); setTerminateFailedBid(false); setTerminateOpen(true); }}
        onRestarted={() => { handleUpdated(); setBpDataTick((t) => t + 1); }}
      />

      {/* 评分标准与评标办法面板（2026-09-24 定稿：03 卡按钮弹出；2026-12-16 起「评分标准」独立
          入口删除，仅剩已完成卡「查看评分标准」只读打开；开标确认面板同款 z-[500] overlay——
          内部 workbench Modal z-[600] 盖过；任何阶段可开，锁定态由子块自理） */}
      {scorePanelRound != null && (() => {
        const panelRef = bpRefs.find((r) => r.round === scorePanelRound) ?? null;
        // 价格类评分项数（供公式区「暂不参与计分」提示；数据未就绪=undefined 不提示）
        const panelScoreItems = panelRef ? bpScoreItems[panelRef.id] : undefined;
        const priceItemCount = panelScoreItems
          ? panelScoreItems.filter((it) => it.category === 'PRICE').length
          : undefined;
        return (
          <div className="fixed inset-0 z-[500] flex flex-col">
            <div className="absolute inset-0 wb-overlay-backdrop" onClick={closeScorePanel} />
            <div className="relative z-10 mx-5 my-5 wb-overlay-panel">
              <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-4 wb-overlay-panel-header">
                <h2 className="text-base font-semibold tracking-[-0.02em] text-[var(--foreground)]">
                  评分标准与评标办法{scorePanelRound > 1 ? `（第 ${scorePanelRound} 轮）` : ''}（查看）
                </h2>
                <button type="button" onClick={closeScorePanel} className="neu-btn-xs" title="关闭">
                  <X size={16} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-6 py-4">
                <ScoreStandardCard
                  project={item}
                  round={scorePanelRound}
                  bidProject={panelRef ? { ...panelRef, publishTime: null } : null}
                  detail={panelRef ? (bpDetails[panelRef.id] ?? null) : null}
                  priceItemCount={priceItemCount}
                  viewOnly
                  tenderCandidates={localItem.stages.find(
                    (s) => s.stageKey === 'TENDER_DOCUMENT' && (s.round ?? 1) === scorePanelRound,
                  )?.attachments ?? []}
                  onChanged={() => setBpDataTick((t) => t + 1)}
                />
              </div>
            </div>
          </div>
        );
      })()}

      {/* 唱标字段配置面板（2026-12-14：03 采购文件前移配置入口，z-[500] overlay 同评分标准面板） */}
      {openingFieldsPanelRound != null && (() => {
        const panelRef = bpRefs.find((r) => r.round === openingFieldsPanelRound) ?? null;
        const isPastRound = openingFieldsPanelRound < (localItem.currentRound ?? 1);
        const cardReadOnly = actionsDisabled || isPastRound;
        return (
          <div className="fixed inset-0 z-[500] flex flex-col">
            <div className="absolute inset-0 wb-overlay-backdrop" onClick={closeOpeningFieldsPanel} />
            <div className="relative z-10 mx-5 my-5 wb-overlay-panel">
              <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-4 wb-overlay-panel-header">
                <h2 className="text-base font-semibold tracking-[-0.02em] text-[var(--foreground)]">
                  唱标字段配置{openingFieldsPanelRound > 1 ? `（第 ${openingFieldsPanelRound} 轮）` : ''}{openingFieldsPanelViewOnly ? '（查看）' : ''}
                </h2>
                <button type="button" onClick={closeOpeningFieldsPanel} className="neu-btn-xs" title="关闭">
                  <X size={16} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-6 py-4">
                <OpeningFieldStageWrapper
                  project={item}
                  round={openingFieldsPanelRound}
                  bidProject={panelRef ? { ...panelRef, publishTime: null } : null}
                  detail={panelRef ? (bpDetails[panelRef.id] ?? null) : null}
                  viewOnly={openingFieldsPanelViewOnly}
                  cardReadOnly={cardReadOnly}
                  readOnlyMessage={isPastRound ? undefined : '当前为只读视图——唱标字段配置仅供查看。'}
                  onChanged={() => setBpDataTick((t) => t + 1)}
                />
              </div>
            </div>
          </div>
        );
      })()}

      {/* 直接采购 03（谈判文件）完成确认弹窗（2026-11-18 用户裁定）：AI 综合分析三步骤
          全部文件 → 项目概况/开标时间确认可改；确认后落基本信息并完成
          （「采购文件获取时间」栏已随字段退役删除，2026-11-20 用户裁定） */}
      {directConfirmStage && (
        <Modal
          open
          onClose={() => { if (!directCompleting && !directAnalysisLoading) setDirectConfirmStage(null); }}
          closeOnBackdrop={!directCompleting && !directAnalysisLoading}
          closeOnEsc={!directCompleting && !directAnalysisLoading}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]"><FileCheck2 size={14} strokeWidth={1.9} className="text-[var(--accent)]" /></span>
              完成谈判文件阶段{directConfirmStage.round && directConfirmStage.round > 1 ? `（第 ${directConfirmStage.round} 轮）` : ''}
            </span>
          }
          description="已综合分析采购需求、采购立项与谈判文件步骤的全部文件，请确认以下信息"
          size="md"
          footer={
            <div className="neu-btn-group">
              <button type="button" onClick={() => setDirectConfirmStage(null)} disabled={directCompleting || directAnalysisLoading} className="neu-btn-soft">取消</button>
              <button type="button" onClick={() => void confirmDirectCompletion()} disabled={directCompleting || directAnalysisLoading} className="neu-btn-primary is-water">
                {directCompleting ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} 确认完成本阶段
              </button>
            </div>
          }
        >
          {directAnalysisLoading ? (
            <div className="flex flex-col items-center gap-3 py-12">
              <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-2xl">
                <Loader2 size={20} className="animate-spin text-[var(--muted-foreground)]" />
              </div>
              <p className="text-sm text-[var(--muted-foreground)]">正在综合分析采购需求、采购立项、谈判文件步骤的全部文件…</p>
            </div>
          ) : (
            <div className="space-y-4">
              {directFilesNote && <p className="text-[11px] text-[var(--muted-foreground)]">{directFilesNote}</p>}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--muted-foreground)]">项目概况</span>
                  <button
                    type="button"
                    onClick={() => void polishDirectOverview()}
                    disabled={directPolishing || directCompleting}
                    title="AI 优化：基于当前内容润色"
                    className="neu-btn-primary is-water !h-[30px] !px-2.5 !text-xs gap-1 disabled:opacity-50"
                  >
                    {directPolishing ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}
                    AI 优化
                  </button>
                </div>
                <textarea
                  value={directOverview}
                  onChange={(e) => setDirectOverview(e.target.value)}
                  placeholder="未从材料中生成，可手动填写"
                  className="workbench-input min-h-[96px] w-full resize-none text-sm"
                />
              </div>
              <div>
                {/* 开标时间选择器（2026-11-26 用户裁定：与延时开标弹窗同设计）——
                    bc-decision-box 单行：图标+标签+无边框透明选择器+右侧当前值参考 */}
                <div className="bc-decision-box flex flex-nowrap items-center gap-2.5 rounded-[12px] px-3.5 py-2">
                  <CalendarClock size={14} className="shrink-0 text-[var(--accent)]" />
                  <span className="shrink-0 text-xs font-bold text-[var(--foreground)]">开标时间</span>
                  <DatetimeInput
                    className="workbench-input workbench-input-sm !h-8 !w-auto !border-0 !shadow-none !bg-transparent !px-1.5"
                    value={directOpeningTime}
                    min={directOpeningMin}
                    onChange={setDirectOpeningTime}
                  />
                  {item.bidOpeningTime ? (
                    <span className="ml-auto min-w-0 shrink-0 truncate text-[11px] tabular-nums text-[var(--muted-foreground)]">
                      当前 <span className="font-semibold text-[var(--foreground)]">{item.bidOpeningTime}</span>
                    </span>
                  ) : null}
                </div>
              </div>
              {/* 「采购文件获取时间」栏已删（2026-11-20 用户裁定）：字段整体退役 */}
            </div>
          )}
        </Modal>
      )}

      {/* 03 完成向导（2026-09-26 用户裁定：强制）——「标记本阶段完成」先走
          ①选/传正式盖章版采购文件 → ②左预览右配置对照确认评分标准，确认后才落完成；
          关闭/取消=阶段不动。服务端双闸兜底（OFFICIAL_TENDER_REQUIRED 不可豁免 + SCORE_STANDARD_REQUIRED） */}
      {tenderWizardRound != null && (() => {
        const wizardStage = localItem.stages.find(
          (s) => s.stageKey === 'TENDER_DOCUMENT' && (s.round ?? 1) === tenderWizardRound,
        );
        // 完成成功后（onUpdated 回流 status=COMPLETED）向导自动消隐，与推进到下一阶段衔接
        if (!wizardStage || wizardStage.status === 'COMPLETED') return null;
        const wizardRef = bpRefs.find((r) => r.round === tenderWizardRound) ?? null;
        const wizardScoreItems = wizardRef ? bpScoreItems[wizardRef.id] : undefined;
        const wizardPriceCount = wizardScoreItems
          ? wizardScoreItems.filter((it) => it.category === 'PRICE').length
          : undefined;
        return (
          <OfficialTenderWizard
            project={item}
            stage={wizardStage}
            attachments={wizardStage.attachments ?? []}
            initialOfficialId={wizardStage.officialTenderAttachmentId ?? null}
            bidProject={wizardRef ? { ...wizardRef, publishTime: null } : null}
            detail={wizardRef ? (bpDetails[wizardRef.id] ?? null) : null}
            priceItemCount={wizardPriceCount}
            scoreStatus={scoreStatusForRound(tenderWizardRound)}
            submitting={submitting}
            onChanged={() => {
              // 上传附件 → 本地镜像重拉（stages/attachments 回流）；评分标准/绑定 → BP 数据重拉
              reloadItemAttachments();
              setBpDataTick((t) => t + 1);
            }}
            onClose={() => setTenderWizardRound(null)}
            onConfirm={async () => {
              // eslint-disable-next-line react-hooks/refs -- 外层立即执行函数在渲染期被调用，校验器把闭包里的 completeStageCore 当成渲染期读 ref；实际确认后才读（2026-11-25）
              const r = await completeStageCore(wizardStage);
              // waived=true 时豁免对话框已弹出（workbench Modal z-[600] 盖过向导），不再重复提示
              if (!r.ok && r.message) toast.error(r.message);
            }}
          />
        );
      })()}

      {/* 开标确认面板：投标状态 / 专家确认 / 唱标字段 / 开标决策（评分标准已迁 03「采购文件」步骤，2026-09-24） */}
      <BidConfirmPanel
        isOpen={bidConfirmOpen}
        onClose={closeBidConfirm}
        project={item}
        round={bidConfirmRound}
        viewOnly={bidConfirmViewOnly}
        onSyncProjectInfo={(info) => {
          const hasInvited = info.invitedSuppliers.length > 0;
          const hasExpert = info.expertInfo.length > 0;
          if (!hasInvited && !hasExpert) return;
          const payload: Record<string, string | null> = {};
          if (hasInvited) payload.invitedSuppliers = info.invitedSuppliers;
          if (hasExpert) payload.expertInfo = info.expertInfo;
          // 直接落库持久化
          updateProjectExtractedInfo(item.id, payload as any).then((updated) => {
            setExtractedInfoOverride((prev) => ({
              ...prev,
              ...(hasInvited ? { invitedSuppliers: info.invitedSuppliers } : {}),
              ...(hasExpert ? { expertInfo: info.expertInfo } : {}),
            }));
          }).catch(() => {});
        }}
        onAbort={() => {
          closeBidConfirm();
          setAnnouncementCategory('failed_bid');
          setAnnouncementPublishOpen(true);
        }}
        onPublishNotice={() => {
          closeBidConfirm();
          setAnnouncementCategory('failed_bid');
          setAnnouncementPublishOpen(true);
        }}
      />

      {/* 评分标准编制面板（2026-07-24 从开评标管理端 :3007 前置到采购文件阶段）*/}
      {/* 定标 · 文件制作（中标公告 / 中标通知书）—— 流标公告已移至开标确认面板 */}
      <AwardFileMaker
        isOpen={awardFileMakerOpen}
        onClose={() => setAwardFileMakerOpen(false)}
        project={item}
        onPublished={handleUpdated}
      />

      {/* 合同校验（2026-12-22，spec 2026-12-22-contract-verify-design）：选正本→AI 三项判定→确认写入／人工兜底。
          开即挂、关即卸（每次进入重读当前轮结论）；结论变化回写快照镜像完成闸；确认写入后刷新项目基本信息，
          并重读合同台账——确认写入同事务建合同行，不重读则面板开着时看不到、「合同履约」弹窗恒显「尚无合同记录」（终审 I-1） */}
      {contractVerifyOpen && (
        <ContractVerifyDialog
          onClose={() => setContractVerifyOpen(false)}
          project={localItem}
          attachments={contractVerifyAttachments}
          onVerdictChange={(verdict) => setContractVerifySnapshot({ projectId: item.id, round: contractVerifyRound, verdict })}
          onConfirmed={() => { void reloadPerformance(); void handleUpdated(); }}
        />
      )}

      {/* 合同履约（2026-12-25，spec 2026-12-25-contract-performance-design）：核对表 → 确认生成 → 履约台账。
          开即挂、关即卸；弹窗内每次操作后重读合同台账（完成闸镜像随之更新）并刷新项目 */}
      {contractPerformanceOpen && (
        <ContractPerformanceModal
          open
          onClose={() => setContractPerformanceOpen(false)}
          project={localItem}
          contract={performanceContract}
          allTerminated={allContractsTerminated(performanceContracts)}
          verifyRecord={contractVerify ?? null}
          readOnly={actionsDisabled}
          onChanged={async () => { await reloadPerformance(); await handleUpdated(); }}
        />
      )}

      {/* 09 直接采购备案表编写（附件6，2026-09-28）：生成后自动上传到本步骤附件 */}
      {filingWriteOpen && (
        <DirectFilingDialog
          isOpen
          onClose={() => setFilingWriteOpen(false)}
          project={localItem}
          onUploaded={reloadItemAttachments}
        />
      )}

      {/* AI 提取结果弹窗（cgzxui Modal） */}
      {aiResult && (
        <div className="fixed inset-0 z-[550] flex items-center justify-center">
          <div className="absolute inset-0" style={{ background: 'oklch(0.975 0.012 258 / 0.6)', backdropFilter: 'blur(3px)' }} onClick={() => setAiResult(null)} />
          <div className="relative z-10 mx-5 w-full max-w-[420px] rounded-[22px] p-6" style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 3px 4px 18px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)' }}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]" style={{ background: aiResult.type === 'success' ? 'color-mix(in oklch, var(--success) 14%, transparent)' : aiResult.type === 'warning' ? 'color-mix(in oklch, var(--warning) 14%, transparent)' : 'color-mix(in oklch, var(--danger) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)' }}>
                  {aiResult.type === 'success' ? <CheckCircle2 size={16} style={{ color: 'var(--success)' }} /> : aiResult.type === 'warning' ? <AlertTriangle size={16} style={{ color: 'var(--warning)' }} /> : <X size={16} style={{ color: 'var(--danger)' }} />}
                </div>
                <span className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                  {aiResult.type === 'success' ? '提取完成' : aiResult.type === 'warning' ? '提示' : '提取失败'}
                </span>
              </div>
              <button type="button" onClick={() => setAiResult(null)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="mt-3 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <p className="mt-3 text-sm leading-[1.6] text-[color:var(--muted-foreground)]">{aiResult.message}</p>
            <div className="mt-5 flex justify-end">
              <button type="button" onClick={() => setAiResult(null)} className="neu-btn-primary !h-[36px] !text-xs">知道了</button>
            </div>
          </div>
        </div>
      )}

      {/* ★ 归档必选材料缺失 → 豁免对话框（M5）：上传优先 / 豁免须填理由留痕。
          合同履约未完成（2026-12-25）复用同一壳：标题与取消按钮按 kind 换词 */}
      {waiveTarget && (
        <div className="fixed inset-0 z-[520] flex items-center justify-center" onClick={() => !waiving && setWaiveTarget(null)}>
          <div className="absolute inset-0" style={{ background: 'oklch(0.975 0.012 258 / 0.6)', backdropFilter: 'blur(3px)' }} />
          <div className="relative z-10 mx-5 w-full max-w-[460px] rounded-[22px] p-6"
            style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 3px 4px 18px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)' }}
            onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]"
                  style={{ background: 'color-mix(in oklch, var(--warning) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 2px 3px oklch(0.55 0.03 258 / 0.08)' }}>
                  <AlertTriangle size={17} className="text-[var(--warning)]" />
                </div>
                <div>
                  <div className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">{waiveTarget.kind === 'performance' ? '合同履约尚未完成' : '归档必选材料缺失'}</div>
                  <div className="text-[11px] text-[color:var(--muted-foreground)]">{waiveTarget.kind === 'performance' ? '合同步骤完成前须逐条确认履约节点' : 'DA/T 103-2024 归档范围表校验未通过'}</div>
                </div>
              </div>
              <button type="button" onClick={() => !waiving && setWaiveTarget(null)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <p className="rounded-[10px] px-3.5 py-2.5 text-[12px] leading-relaxed text-[color:var(--foreground)] mb-4"
              style={{ background: 'color-mix(in oklch, var(--warning) 7%, transparent)' }}>
              {waiveTarget.message}
            </p>
            <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">豁免理由（必填，记入操作日志）</div>
            <textarea
              value={waiveNote}
              onChange={(e) => setWaiveNote(e.target.value)}
              rows={3}
              autoFocus
              placeholder={waiveTarget.kind === 'performance' ? '如：质保期节点需长期跟踪，先行完成合同步骤' : '如：流标终止，无中标通知书'}
              className="w-full resize-none rounded-xl px-3.5 py-2.5 text-sm outline-none"
              style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 1px 2px 4px oklch(0.55 0.03 258 / 0.1), inset -1px -1px 2px oklch(1 0 0 / 0.4)', border: 'none' }}
            />
            <div className="mt-4 flex items-center justify-end gap-2">
              <button type="button" onClick={() => setWaiveTarget(null)} disabled={waiving} className="neu-btn-soft">{waiveTarget.kind === 'performance' ? '取消，先去处理' : '取消，先去上传'}</button>
              <button type="button" onClick={() => void confirmWaiveAndComplete()} disabled={waiving || !waiveNote.trim()} className="neu-btn-primary">
                {waiving ? <Loader2 size={14} className="animate-spin" /> : <Shield size={14} />}
                {waiving ? '处理中…' : '豁免并完成'}
              </button>
            </div>
          </div>
        </div>
      )}
      {dialog}
    </>
  );
}
