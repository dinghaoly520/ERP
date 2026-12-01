'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, FileDown, FileText, FileUp, FolderInput, History, Loader2, Save, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { TenderExportFormatDialog } from '@/components/tender-write/export-format-dialog';
import { apiFetch } from '@/lib/api/api-fetch';
import { TenderWriteWorkspace } from '@/components/tender-write/tender-write-workspace';
import type { TenderScoringMount } from '@/components/tender-write/tender-section-editor';
import { mapProcurementMethodToTenderType } from '@/lib/tender-write/procurement-method-map';
import {
  COMPETITIVE_NEGOTIATION_SECTIONS,
  createEmptyCompetitiveNegotiationDraft,
  createEmptySingleSourceDraft,
  createEmptyInquiryPurchaseDraft,
  createEmptyInternalBiddingDraft,
  createEmptyInvitedBiddingDraft,
  createEmptyPublicBiddingDraft,
  createEmptyTenderDrafts,
  SINGLE_SOURCE_SECTIONS,
  INQUIRY_PURCHASE_SECTIONS,
  migrateInquiryDraft,
  INTERNAL_BIDDING_SECTIONS,
  INVITED_BIDDING_SECTIONS,
  PUBLIC_BIDDING_SECTIONS,
  TENDER_DOCUMENT_TYPES,
  isScoringRequiredType,
} from '@/lib/tender-write/templates';
import { exportTenderDocument } from '@/lib/api/tender-write';
import { ensureBidProject, getBidProjectDetail } from '@/lib/api/bid';
import { recordScoringExport } from '@/lib/tender-write/scoring-export-record';
import { tenderSectionPrereq } from '@/lib/tender-write/progress';
import { sanitizeTenderDraftsState } from '@/lib/tender-write/storage';
import { mergePrefillFillingGaps } from '@/lib/tender-write/prefill-from-project';
import { generateFieldContent } from '@/lib/api/tender-sample';
import { parseQuotationTextToTable } from '@/components/tender-write/quotation-table-editor';
import {
  buildPrefillFromProject,
  getAiGenerationFields,
  buildAiGenerationContext,
} from '@/lib/tender-write/prefill-from-project';
import {
  planQuotationBatchWriteBack,
  QUOTATION_TEXT_VERSION_PROMPT,
  settledAiContent,
} from '@/lib/tender-write/quotation-ai-writeback';
import { tableHasDataRows } from '@/lib/tender-write/quotation-table-text';
import { TenderReviewProvider } from '@/components/tender-review/tender-review-provider';
import ProjectReviewFlow from '@/components/tender-review/project-review-flow';
import { getDownloadUrl } from '@/lib/api/review';
import type { ReviewTask } from '@/lib/types/tender-review';
import {
  uploadProjectStageAttachment,
  fetchProjectTenderDraft,
  saveProjectTenderDraft,
  clearProjectTenderDraft,
  fetchProjectTenderDraftVersions,
  addProjectTenderDraftVersion,
  clearProjectTenderDraftVersions,
  deleteProjectTenderDraftVersion,
  type UploadStageAttachmentResult,
} from '@/lib/api/project-management';
import { SupplierSelectModal } from '@/components/tender-write/supplier-select-modal';
import { ImportAutofillDialog } from '@/components/tender-write/import-autofill-dialog';
import type { ImportAutofillFieldResult } from '@/lib/types/tender-write-import';
import { buildTenderSectionProgress } from '@/lib/tender-write/progress';
import { tenderDraftStorageKey } from '@/lib/tender-write/storage';
import type {
  ReadyTenderDocumentType,
  ReadyTenderDraft,
  TenderDocumentType,
  TenderDraftsState,
  TenderFieldKey,
  TenderSectionConfig,
  TenderSectionKey,
  TableData,
} from '@/lib/types/tender-write';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import type { LegacyScoringItemRow, ScoringStandardSnapshot } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';

// ── 草稿持久化：服务器为准（跨设备同步，2026-09-09），localStorage 降级为离线缓存 ──
// 此前仅存本机（按设备隔离，换机不可见）；现打开时服务器优先、本地兜底（自动上云迁移），
// 编辑期防抖推送，同账号任意设备一致（last-write-wins）。
const DRAFTS_STORAGE_PREFIX = 'tender-write:project-drafts:v1:';
const DRAFTS_HISTORY_PREFIX = 'tender-write:project-draft-history:';
const MAX_HISTORY = 20;
/** 编辑期服务器推送防抖间隔：AI 批量生成/连续键入时合并为一次请求。 */
const SERVER_SYNC_DEBOUNCE_MS = 800;

// 2026-10-28 二轮隔离：本地缓存键按轮后缀（R1 沿用旧键=存量不迁移不丢），与服务器 (projectId, round) 同构；
// drafts 键复用 lib/tender-write/storage 的共享实现（公告向导/邀请预填同源）
const getDraftsStorageKey = (projectId: string, round: number) => tenderDraftStorageKey(projectId, round);
const getDraftsHistoryKey = (projectId: string, round: number) =>
  round > 1 ? `${DRAFTS_HISTORY_PREFIX}${projectId}:R${round}` : `${DRAFTS_HISTORY_PREFIX}${projectId}`;

/** 各采购方式草稿中承载开标时间的字段键（与公告向导同源口径）——「参考上一轮」带入时须剥离重填 */
const TENDER_OPENING_KEY: Record<string, string> = {
  COMPETITIVE_NEGOTIATION: 'responseDeadline',
  SINGLE_SOURCE: 'submissionAndNegotiationTime',
  // 2026-10-29 模板 v2：询比开标时间字段键与竞价对齐
  INQUIRY_PURCHASE: 'responseSubmissionTime',
  INTERNAL_BIDDING: 'responseSubmissionTime',
  INVITED_BIDDING: 'responseSubmissionTime',
  PUBLIC_BIDDING: 'responseSubmissionTime',
};

const asDraftPayload = (d: TenderDraftsState) => d as unknown as Record<string, unknown>;

type DraftHistoryEntry = { timestamp: string; label: string; drafts: TenderDraftsState; id?: string };

function loadDraftHistory(projectId: string, round: number): DraftHistoryEntry[] {
  try {
    const raw = localStorage.getItem(getDraftsHistoryKey(projectId, round));
    return raw ? JSON.parse(raw) as DraftHistoryEntry[] : [];
  } catch { return []; }
}
function saveDraftHistory(projectId: string, round: number, entries: DraftHistoryEntry[]) {
  try { localStorage.setItem(getDraftsHistoryKey(projectId, round), JSON.stringify(entries.slice(0, MAX_HISTORY))); } catch {}
}
function addDraftToHistory(projectId: string, round: number, drafts: TenderDraftsState) {
  const entries = loadDraftHistory(projectId, round);
  const now = new Date();
  const label = `${now.toLocaleDateString('zh-CN')} ${now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  entries.unshift({ timestamp: now.toISOString(), label, drafts: JSON.parse(JSON.stringify(drafts)) });
  saveDraftHistory(projectId, round, entries);
}

const loadDraftsFromStorage = (projectId: string, round: number): TenderDraftsState | null => {
  try {
    const raw = localStorage.getItem(getDraftsStorageKey(projectId, round));
    if (!raw) return null;
    return sanitizeTenderDraftsState(JSON.parse(raw) as TenderDraftsState);
  } catch { return null; }
};
const saveDraftsToStorage = (projectId: string, round: number, d: TenderDraftsState) => {
  try { localStorage.setItem(getDraftsStorageKey(projectId, round), JSON.stringify(d)); } catch {}
};
const clearDraftsStorage = (projectId: string, round: number) => {
  try { localStorage.removeItem(getDraftsStorageKey(projectId, round)); } catch {}
};

type Props = {
  isOpen: boolean;
  onClose: () => void;
  procurementMethod: string | null | undefined;
  projectTitle?: string;
  project: ProjectManagementItem | null;
  /** 文件上传至项目阶段成功后回调，供父面板即时刷新附件列表（无需手动刷新页面） */
  onAttachmentUploaded?: (result: UploadStageAttachmentResult) => void;
  /** 导出上传完成后回调，供父面板刷新项目基本信息（projectOverview 等） */
  onUpdated?: () => Promise<void> | void;
};

export function TenderWriteModal({ isOpen, onClose, procurementMethod, projectTitle, project, onAttachmentUploaded, onUpdated }: Props) {
  const [exporting, setExporting] = useState(false);
  /** 导出格式选择弹窗（2026-11-12：Word/PDF 二选一） */
  const [exportFormatOpen, setExportFormatOpen] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiProgress, setAiProgress] = useState('');
  const [aiDone, setAiDone] = useState(0);
  const [aiTotal, setAiTotal] = useState(0);
  const [showWorkspace, setShowWorkspace] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showReviewUploadDialog, setShowReviewUploadDialog] = useState(false);
  const [supplierSelectOpen, setSupplierSelectOpen] = useState(false);
  const reviewPendingFileRef = useRef<{ blob: Blob; fileName: string } | null>(null);
  const [reviewUploading, setReviewUploading] = useState(false);

  const tenderType = mapProcurementMethodToTenderType(procurementMethod);
  const selectedType: TenderDocumentType | null = tenderType;
  // 2026-10-28 二轮隔离：草稿按轮读写（服务器/本地缓存同构）——新一轮不回读旧轮
  const round = project?.currentRound ?? 1;

  const [drafts, setDrafts] = useState<TenderDraftsState>(createEmptyTenderDrafts());
  const draftRestoredFromStorageRef = useRef(false);
  const [activeSectionKey, setActiveSectionKey] = useState<TenderSectionKey>('cover');
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  // 草稿变更后自动持久化：本地缓存即时写 + 服务器防抖推送（跨设备同步）
  const serverSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!project?.id || !draftRestoredFromStorageRef.current) return;
    const projectId = project.id;
    saveDraftsToStorage(projectId, round, drafts);
    if (serverSyncTimerRef.current) clearTimeout(serverSyncTimerRef.current);
    serverSyncTimerRef.current = setTimeout(() => {
      void saveProjectTenderDraft(projectId, asDraftPayload(draftsRef.current), round).catch(() => {});
    }, SERVER_SYNC_DEBOUNCE_MS);
  }, [drafts, project?.id, round]);

  // 组件卸载时保存草稿（父组件通过条件渲染直接卸载弹窗，isOpen 始终为 true）；
  // 同时冲刷服务器——防抖中的最后一次变更不能丢，否则另一台设备看到的是旧内容
  useEffect(() => {
    const projectId = project?.id;
    return () => {
      if (projectId) {
        saveDraftsToStorage(projectId, round, draftsRef.current);
        if (draftRestoredFromStorageRef.current) {
          if (serverSyncTimerRef.current) clearTimeout(serverSyncTimerRef.current);
          void saveProjectTenderDraft(projectId, asDraftPayload(draftsRef.current), round).catch(() => {});
        }
      }
    };
  }, [project?.id, round]);

  // ── 2026-10-28 二轮隔离·「参考上一轮」：非首轮探测上一轮素材（只读，不自动带入）──
  // 素材两级（2026-10-30 修正）：① 上一轮编辑器草稿（服务器优先、本地兜底——此前只查
  // 服务器，草稿未上云的只在本地致按钮恒灰）；② 上一轮 03 阶段盖章版附件（从未走过编辑器
  // 的轮次无草稿，走「导入识别」对文件本体 AI 回填）。
  const prevRoundDraftRef = useRef<TenderDraftsState | null>(null);
  const [prevRoundAvailable, setPrevRoundAvailable] = useState(false);
  /** 上一轮 03 阶段的正式采购文件附件（正式盖章版指针优先，回退按文件名主文件判定） */
  const prevTenderFile = useMemo(() => {
    if (!project || round <= 1) return null;
    const stage = (project.stages ?? []).find(
      (s) => (s.round ?? 1) === round - 1 && s.stageKey === 'TENDER_DOCUMENT',
    );
    if (!stage) return null;
    const attachments = stage.attachments ?? [];
    const official = attachments.find((a) => a.id && a.id === stage.officialTenderAttachmentId)
      ?? attachments.find((a) => /采购文件|招标文件/.test(a.fileName));
    return official && official.id ? official : null;
  }, [project, round]);
  useEffect(() => {
    if (!isOpen || !project?.id || round <= 1) { prevRoundDraftRef.current = null; setPrevRoundAvailable(false); return; }
    let cancelled = false;
    const projectId = project.id;
    const prevRound = round - 1;
    /** 任一方式草稿有实质内容（非空字符串或结构化表）才算草稿素材——全空骨架不算 */
    const hasContent = (ds: TenderDraftsState | null | undefined) =>
      !!ds && (Object.keys(ds) as Array<keyof TenderDraftsState>).some((k) =>
        Object.values(ds[k] ?? {}).some((v) => (typeof v === 'string' && v.trim()) || (v != null && typeof v === 'object')));
    void fetchProjectTenderDraft(projectId, prevRound)
      .then((r) => {
        if (cancelled) return;
        // CR-01（评审补漏）：上一轮服务端草稿同样可能是 quotationLetterType 引入前的存量，
        // 入 ref 前过 sanitize——与 catch 兜底轨（loadDraftsFromStorage 内消毒）同口径，
        // 否则「参考上一轮」带入后真文字报价被预览/导出按表格模式渲染成空表。
        const server = r?.drafts ? sanitizeTenderDraftsState(r.drafts as TenderDraftsState) : null;
        prevRoundDraftRef.current = server ?? loadDraftsFromStorage(projectId, prevRound);
        setPrevRoundAvailable(hasContent(prevRoundDraftRef.current) || !!prevTenderFile);
      })
      .catch(() => {
        if (cancelled) return;
        prevRoundDraftRef.current = loadDraftsFromStorage(projectId, prevRound);
        setPrevRoundAvailable(hasContent(prevRoundDraftRef.current) || !!prevTenderFile);
      });
    return () => { cancelled = true; };
  }, [isOpen, project?.id, round, prevTenderFile]);

  /** 「参考上一轮」的文件识别轨：拉上一轮正式采购文件 → 导入识别弹窗预载自动分析 */
  const [prevRoundImportFiles, setPrevRoundImportFiles] = useState<File[] | null>(null);
  const [prevRoundFetching, setPrevRoundFetching] = useState(false);
  const handleImportPrevRound = useCallback(async () => {
    if (!selectedType || round <= 1 || !project) return;
    const typeKey = selectedType as keyof TenderDraftsState;
    const prevAll = prevRoundDraftRef.current;
    /** 轮次敏感字段剥离：开标时间（按方式映射）——必须按本轮重填；
     *  文件获取时间字段已删（2026-11-20 用户裁定），delete 仅清存量旧轮草稿残留键 */
    const stripRoundSensitive = (obj: Record<string, unknown>) => {
      const stripped = { ...obj };
      const openingKey = TENDER_OPENING_KEY[selectedType];
      delete stripped[openingKey];
      delete stripped[`${openingKey}Type`];
      delete stripped.documentAcquireTime;
      delete stripped.documentAcquireTimeType;
      return stripped;
    };
    const prev = prevAll?.[typeKey] as Record<string, unknown> | undefined;
    if (prev && Object.keys(prev).length > 0) {
      setDrafts((cur) => ({ ...cur, [typeKey]: stripRoundSensitive(prev) }));
      toast.success(`已带入第 ${round - 1} 轮草稿；开标时间已清空，请按本轮重新填写`);
      return;
    }
    // ② 文件识别轨（2026-10-30 用户口径「填入上一轮的采购文件填入的内容」）：上一轮
    // 正式采购文件拉流成 File → 导入识别弹窗预载自动 AI 分析，勾选确认回填
    if (prevTenderFile?.id) {
      setPrevRoundFetching(true);
      try {
        const res = await apiFetch(`/api/project-management/${project.id}/attachment-file/${prevTenderFile.id}`, { credentials: 'include' });
        if (!res.ok) throw new Error(`上一轮采购文件下载失败（${res.status}）`);
        const blob = await res.blob();
        if (blob.size === 0) throw new Error('上一轮采购文件为空');
        const file = new File([blob], prevTenderFile.fileName || '上一轮采购文件.pdf', { type: prevTenderFile.mimeType || 'application/pdf' });
        setPrevRoundImportFiles([file]);
        setImportDialogOpen(true);
      } catch (e) {
        toast.error(userFacingMessage(e, '获取上一轮采购文件失败'));
      } finally {
        setPrevRoundFetching(false);
      }
      return;
    }
    // ③ 跨方式草稿通用字段轨：采购方式变更后无同方式草稿也无正式文件——带入上一轮
    // 其他方式草稿的同键通用字段（联系方式/文件售价/报价表等），方式专属内容重新编写
    const sourceType = prevAll
      ? (Object.keys(prevAll) as Array<keyof TenderDraftsState>).find((k) =>
          Object.values(prevAll[k] ?? {}).some((v) => (typeof v === 'string' && v.trim()) || (v != null && typeof v === 'object')))
      : undefined;
    if (!sourceType) { toast.info('上一轮没有可带入的草稿'); return; }
    const source = prevAll![sourceType] as Record<string, unknown>;
    const currentKeys = Object.keys(createEmptyTenderDrafts()[typeKey] as Record<string, unknown>);
    const common: Record<string, unknown> = {};
    for (const k of currentKeys) {
      const v = source[k];
      if (typeof v === 'string' && v.trim()) common[k] = v;
      else if (k === 'quotationLetterTable' && v && typeof v === 'object') common[k] = v;
    }
    const stripped = stripRoundSensitive(common);
    const brought = Object.keys(stripped).filter((k) => String(stripped[k] ?? '').length > 0 || typeof stripped[k] === 'object');
    if (brought.length === 0) { toast.info('上一轮草稿没有可与当前采购方式通用的字段'); return; }
    setDrafts((cur) => ({ ...cur, [typeKey]: { ...(createEmptyTenderDrafts()[typeKey] as Record<string, unknown>), ...(cur[typeKey] as Record<string, unknown>), ...stripped } }));
    const sourceLabel = TENDER_DOCUMENT_TYPES.find((t) => t.type === sourceType)?.label ?? String(sourceType);
    toast.success(`已带入第 ${round - 1} 轮「${sourceLabel}」草稿的 ${brought.length} 个通用字段（开标/获取时间已清空）；采购方式已变更，方式专属内容请重新编写`);
  }, [selectedType, round, project, prevTenderFile]);

  // ======== 打开流程：restore + prefill + AI 决策 = 原子 effect ========
  const openFlowRanRef = useRef(false);
  useEffect(() => {
    if (!isOpen) { openFlowRanRef.current = false; return; }
    if (!selectedType || !project) return;
    if (openFlowRanRef.current) return;
    openFlowRanRef.current = true;

    const type = selectedType as TenderDocumentType;
    const typeKey = selectedType as keyof TenderDraftsState;
    const prefill = buildPrefillFromProject(project, selectedType as TenderDocumentType);
    const aiFields = getAiGenerationFields(type);

    const runOpenFlow = async () => {
    // Step 1: 服务器草稿优先（跨设备同步）；服务器不可用/无记录回落 localStorage 缓存，
    // 并将本地遗留草稿回传服务器（旧数据一次性上云迁移）
    let saved: TenderDraftsState | null = loadDraftsFromStorage(project.id, round);
    let hadServerDraft = false;
    try {
      const remote = await fetchProjectTenderDraft(project.id, round);
      if (remote?.drafts) {
        saved = sanitizeTenderDraftsState(remote.drafts as TenderDraftsState);
        hadServerDraft = true;
      }
    } catch { /* 服务器不可用 → 本地缓存离线兜底 */ }
    if (!hadServerDraft && saved) {
      void saveProjectTenderDraft(project.id, asDraftPayload(saved), round).catch(() => {});
    }

    const hasSavedAiContent = saved
      ? aiFields.some((f) => String((saved[typeKey] as Record<string, unknown>)?.[f.fieldKey] ?? '').trim().length > 0)
      : false;

    if (saved && hasSavedAiContent) {
      // 已有完整草稿 → prefill 只填空缺（2026-10-30 修正：此前非空 prefill 整体
      // 覆盖已存草稿，用户选定的供应商名被 project.awardedSupplier 顶掉）
      const merged = {
        ...saved,
        [typeKey]: mergePrefillFillingGaps(
          (saved[typeKey] ?? {}) as Record<string, unknown>,
          prefill as Record<string, unknown>,
        ),
      };
      setDrafts(merged);
      draftRestoredFromStorageRef.current = true;
      setShowWorkspace(true);
      return;
    }

    // Step 2: 无草稿 → 从项目数据预填后触发 AI 生成
    if (saved && !hasSavedAiContent) {
      // 有保存记录但无 AI 内容（可能是首次打开后意外关闭）→ 合并后继续生成
      setDrafts(saved);
    }
    // 延迟一帧合并 prefill（确保 saved 的状态已落盘）——只填空缺（同 Step 1 口径）
    setDrafts((prev) => ({
      ...prev,
      [typeKey]: mergePrefillFillingGaps(
        (prev[typeKey] ?? {}) as Record<string, unknown>,
        prefill as Record<string, unknown>,
      ),
    }));

    // Step 3: 触发 AI 逐字段生成
    if (aiFields.length === 0) {
      setShowWorkspace(true);
      return;
    }

    const context = buildAiGenerationContext(project);
    setAiGenerating(true);
    setAiDone(0);
    setAiTotal(aiFields.length);

    (async () => {
      for (let i = 0; i < aiFields.length; i++) {
        const f = aiFields[i];
        setAiProgress(`${f.label}（${i + 1}/${aiFields.length}）`);
        setAiDone(i + 1);

        const current = String((draftsRef.current[typeKey] as Record<string, string>)?.[f.fieldKey] ?? '');
        if (current.trim()) continue;
        // 预填值参与判空（2026-10-30 竞态实录）：Step 2 的 setState 异步合并，循环首轮
        // 读到的 draftsRef 可能未含预填——只看 ref 会把「预填已有值」误判为空并对它发起
        // AI 生成，结果回写无条件覆盖（projectName 被整段综述顶掉即此链）
        const prefillVal = String((prefill as Record<string, unknown>)?.[f.fieldKey] ?? '');
        if (prefillVal.trim()) continue;

        // 报价表双版本齐生成（2026-11-12 用户裁定）：表格版（f.aiPrompt=表格制式提示词→转表）
        // 与文字版（叙述性提示词→段落）并行一次到位，默认先使用表格展示——用户切「填入文字」
        // 时段落已现成，无需再点一次 AI
        if (f.fieldKey === 'quotationLetter') {
          try {
            // CR-05（2026-11-12）：allSettled 按各自结果落形——旧 Promise.all 一败全弃
            // 是净回归（文字版超时/429 连带丢弃已成功的表格版）；双失败才跳过写回
            const [tableSettled, textSettled] = await Promise.allSettled([
              generateFieldContent({ fieldKey: f.fieldKey, fieldLabel: f.label, currentValue: '', aiPrompt: f.aiPrompt, context }),
              generateFieldContent({ fieldKey: f.fieldKey, fieldLabel: f.label, currentValue: '', aiPrompt: QUOTATION_TEXT_VERSION_PROMPT, context }),
            ]);
            if (tableSettled.status === 'rejected' && textSettled.status === 'rejected') {
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
            const plan = planQuotationBatchWriteBack(settledAiContent(tableSettled), settledAiContent(textSettled));
            setDrafts((prev) => {
              const emptyFn = {
                COMPETITIVE_NEGOTIATION: createEmptyCompetitiveNegotiationDraft,
                SINGLE_SOURCE: createEmptySingleSourceDraft,
                INQUIRY_PURCHASE: createEmptyInquiryPurchaseDraft,
                INTERNAL_BIDDING: createEmptyInternalBiddingDraft,
                INVITED_BIDDING: createEmptyInvitedBiddingDraft,
                PUBLIC_BIDDING: createEmptyPublicBiddingDraft,
              }[type];
              const base = { ...(emptyFn?.() ?? {}), ...(prev[typeKey] ?? {}) };
              return {
                ...prev,
                [typeKey]: {
                  ...base,
                  quotationLetterType: plan.quotationLetterType,
                  ...(plan.quotationLetter !== undefined ? { quotationLetter: plan.quotationLetter } : {}),
                  ...(plan.quotationTable !== undefined ? { quotationLetterTable: plan.quotationTable } : {}),
                },
              };
            });
          } catch { /* single field failure doesn't stop */ }
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }

        try {
          const result = await generateFieldContent({
            fieldKey: f.fieldKey,
            fieldLabel: f.label,
            currentValue: '',
            aiPrompt: f.aiPrompt,
            context,
          });
          if (result.content) {
            // 清理 AI 输出中的乱码字符（U+FFFD / 连续问号）
            const cleaned = result.content
              .replace(/�/g, '')
              .replace(/\?{2,}(?=\s|$|。|，|；)/g, '')
              .replace(/\s+$/, '');
            setDrafts((prev) => {
              const emptyFn = {
                COMPETITIVE_NEGOTIATION: createEmptyCompetitiveNegotiationDraft,
                SINGLE_SOURCE: createEmptySingleSourceDraft,
                INQUIRY_PURCHASE: createEmptyInquiryPurchaseDraft,
                INTERNAL_BIDDING: createEmptyInternalBiddingDraft,
                INVITED_BIDDING: createEmptyInvitedBiddingDraft,
                PUBLIC_BIDDING: createEmptyPublicBiddingDraft,
              }[type];
              const base = { ...(emptyFn?.() ?? {}), ...(prev[typeKey] ?? {}) };
              return { ...prev, [typeKey]: { ...base, [f.fieldKey]: cleaned } };
            });
          }
        } catch { /* single field failure doesn't stop */ }
        await new Promise((r) => setTimeout(r, 300));
      }
      setAiProgress('');
      setAiGenerating(false);
      setShowWorkspace(true);
      draftRestoredFromStorageRef.current = true;
    })();
    };

    void runOpenFlow();
  }, [isOpen, selectedType, project]);

  const selectedMeta = useMemo(
    () => TENDER_DOCUMENT_TYPES.find((item) => item.type === selectedType) ?? null,
    [selectedType],
  );

  const currentSections: TenderSectionConfig[] = useMemo(() => {
    if (selectedType === 'COMPETITIVE_NEGOTIATION') return COMPETITIVE_NEGOTIATION_SECTIONS;
    if (selectedType === 'SINGLE_SOURCE') return SINGLE_SOURCE_SECTIONS;
    if (selectedType === 'INQUIRY_PURCHASE') return INQUIRY_PURCHASE_SECTIONS;
    if (selectedType === 'INTERNAL_BIDDING') return INTERNAL_BIDDING_SECTIONS;
    if (selectedType === 'INVITED_BIDDING') return INVITED_BIDDING_SECTIONS;
    if (selectedType === 'PUBLIC_BIDDING') return PUBLIC_BIDDING_SECTIONS;
    return [];
  }, [selectedType]);

  const currentDraft: ReadyTenderDraft = useMemo(() => {
    if (selectedType === 'COMPETITIVE_NEGOTIATION') {
      return { ...createEmptyCompetitiveNegotiationDraft(), ...(drafts.COMPETITIVE_NEGOTIATION ?? {}) };
    }
    if (selectedType === 'SINGLE_SOURCE') {
      return { ...createEmptySingleSourceDraft(), ...(drafts.SINGLE_SOURCE ?? {}) };
    }
    if (selectedType === 'INQUIRY_PURCHASE') {
      // 存量草稿迁移：v2 前旧键搬入新键后合并（与 /tender-write 同口径）
      return { ...createEmptyInquiryPurchaseDraft(), ...migrateInquiryDraft((drafts.INQUIRY_PURCHASE ?? {}) as Record<string, unknown>) };
    }
    if (selectedType === 'INTERNAL_BIDDING') {
      return { ...createEmptyInternalBiddingDraft(), ...(drafts.INTERNAL_BIDDING ?? {}) };
    }
    if (selectedType === 'INVITED_BIDDING') {
      return { ...createEmptyInvitedBiddingDraft(), ...(drafts.INVITED_BIDDING ?? {}) };
    }
    if (selectedType === 'PUBLIC_BIDDING') {
      return { ...createEmptyPublicBiddingDraft(), ...(drafts.PUBLIC_BIDDING ?? {}) };
    }
    return createEmptyCompetitiveNegotiationDraft();
  }, [selectedType, drafts]);

  // 评分标准 live 挂载（一体化）：编辑器直连权威 BidScoreItem、不经草稿——进度闸门与下方
  // Workspace 挂载同源。终审 3-1：live 下草稿 scoringItems 永不被写，若按草稿判「已填写」则
  // 「采购文件审查」恒被拦、与字段卡芯片「live 恒绿」互相矛盾，故 live 时评分字段按已填计
  // （实际完整性由评分编辑器闸 + 服务端导出闸兜底）
  const scoringMount = useMemo<TenderScoringMount | undefined>(
    () => (project && selectedType ? { kind: 'live', project, round, documentType: selectedType } : undefined),
    [project, selectedType, round],
  );

  /** 所有章节是否已全部填完（进度计算与侧边栏导航保持一致）。 */
  const isDraftComplete = useMemo(() => {
    if (!selectedType || !currentSections.length) return false;
    const progress = buildTenderSectionProgress(
      currentSections,
      currentDraft,
      activeSectionKey,
      scoringMount?.kind === 'live' ? { scoringFilled: true } : undefined,
    );
    return progress.every((p) => p.state === 'completed' || p.state === 'active-complete');
  }, [currentSections, currentDraft, activeSectionKey, selectedType, scoringMount]);

  const updateDraft = useCallback(
    (key: TenderFieldKey, value: string) => {
      if (!selectedType) return;
      setDrafts((prev) => {
        const typeKey = selectedType as keyof TenderDraftsState;
        const emptyFn = {
          COMPETITIVE_NEGOTIATION: createEmptyCompetitiveNegotiationDraft,
          SINGLE_SOURCE: createEmptySingleSourceDraft,
          INQUIRY_PURCHASE: createEmptyInquiryPurchaseDraft,
          INTERNAL_BIDDING: createEmptyInternalBiddingDraft,
          INVITED_BIDDING: createEmptyInvitedBiddingDraft,
          PUBLIC_BIDDING: createEmptyPublicBiddingDraft,
        }[selectedType];
        return {
          ...prev,
          [typeKey]: {
            ...(emptyFn?.() ?? {}),
            ...(prev[typeKey] ?? {}),
            [key]: value,
          },
        };
      });
    },
    [selectedType],
  );

  // 前置章节闸（询比 v2；2026-11-24 扩邀请/公开招标）：评审/评标标准章节待其前所有
  // 章节填完才开放（与 /tender-write 同口径）
  const sectionGate = useMemo(() => {
    if (!isScoringRequiredType(selectedType)) return undefined;
    const sections =
      selectedType === 'INQUIRY_PURCHASE'
        ? INQUIRY_PURCHASE_SECTIONS
        : selectedType === 'COMPETITIVE_NEGOTIATION'
          ? COMPETITIVE_NEGOTIATION_SECTIONS
          : INVITED_BIDDING_SECTIONS;
    return { key: 'evaluation' as const, ...tenderSectionPrereq(sections, currentDraft, 'evaluation') };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedType, currentDraft]);

  // 综合评分法评审/评标标准：评分标准写入当前类型草稿（形状参数直存——v2 快照为现行形状，
  // 过渡期联合见 types/tender-write.ts）。弹窗已挂 live 编辑器（直连权威、不经草稿），本回调
  // 实际不再被触发，保留以维持 Workspace 契约。写入闸按四类必填类型放行（2026-12-01 修复）。
  const updateDraftScoringItems = useCallback(
    (items: ScoringStandardSnapshot | LegacyScoringItemRow[] | undefined) => {
      if (!isScoringRequiredType(selectedType)) return;
      setDrafts((prev) => {
        const typeKey = selectedType as keyof TenderDraftsState;
        return {
          ...prev,
          [typeKey]: {
            ...(prev[typeKey] ?? {}),
            scoringItems: items,
          },
        };
      });
    },
    [selectedType],
  );

  const updateDraftTable = useCallback(
    (tableData: TableData | undefined) => {
      if (!selectedType) return;
      setDrafts((prev) => {
        const typeKey = selectedType as keyof TenderDraftsState;
        const emptyFn = {
          COMPETITIVE_NEGOTIATION: createEmptyCompetitiveNegotiationDraft,
          SINGLE_SOURCE: createEmptySingleSourceDraft,
          INQUIRY_PURCHASE: createEmptyInquiryPurchaseDraft,
          INTERNAL_BIDDING: createEmptyInternalBiddingDraft,
          INVITED_BIDDING: createEmptyInvitedBiddingDraft,
          PUBLIC_BIDDING: createEmptyPublicBiddingDraft,
        }[selectedType];
        return {
          ...prev,
          [typeKey]: {
            ...(emptyFn?.() ?? {}),
            ...(prev[typeKey] ?? {}),
            quotationLetterTable: tableData,
          },
        };
      });
    },
    [selectedType],
  );

  // ---------- 智能填入未填项 ----------
  const [batchFilling, setBatchFilling] = useState(false);
  const handleAutoFillAll = useCallback(async () => {
    if (!selectedType || !project) return;
    const type = selectedType as TenderDocumentType;
    const typeKey = selectedType as keyof TenderDraftsState;
    const aiFields = getAiGenerationFields(type);
    const context = buildAiGenerationContext(project);
    const currentDraftRef = draftsRef.current[typeKey] as Record<string, string>;
    const quotationTable = (draftsRef.current[typeKey] as { quotationLetterTable?: TableData } | undefined)?.quotationLetterTable;
    const emptyFields = aiFields.filter((f) => {
      if (f.fieldKey === 'quotationLetter') {
        // 双版本任一有内容即视为已填（段落字符串或表格数据行）——
        // 否则会对已生成过报价表的草稿反复重生成
        if (String(currentDraftRef?.quotationLetter ?? '').trim()) return false;
        return !(quotationTable && tableHasDataRows(quotationTable));
      }
      const val = currentDraftRef?.[f.fieldKey];
      return !val?.trim();
    });
    if (emptyFields.length === 0) {
      toast.success('所有可 AI 生成的字段均已填写');
      return;
    }
    setBatchFilling(true);
    for (const f of emptyFields) {
      try {
        // 报价表双版本齐生成（2026-11-12 用户裁定）：表格版+文字版一次到位，默认先使用表格
        if (f.fieldKey === 'quotationLetter') {
          // CR-05（2026-11-12）：allSettled 按各自结果落形——旧 Promise.all 一败全弃
          // 是净回归（文字版超时/429 连带丢弃已成功的表格版）；双失败才跳过写回
          //（字段级吞错不中断批量的语义不变）
          const [tableSettled, textSettled] = await Promise.allSettled([
            generateFieldContent({ fieldKey: f.fieldKey, fieldLabel: f.label, currentValue: '', aiPrompt: f.aiPrompt, context }),
            generateFieldContent({ fieldKey: f.fieldKey, fieldLabel: f.label, currentValue: '', aiPrompt: QUOTATION_TEXT_VERSION_PROMPT, context }),
          ]);
          if (tableSettled.status !== 'rejected' || textSettled.status !== 'rejected') {
            const plan = planQuotationBatchWriteBack(settledAiContent(tableSettled), settledAiContent(textSettled));
            updateDraft('quotationLetterType', plan.quotationLetterType);
            if (plan.quotationLetter !== undefined) updateDraft(f.fieldKey as TenderFieldKey, plan.quotationLetter);
            if (plan.quotationTable !== undefined) updateDraftTable(plan.quotationTable);
          }
        } else {
          const result = await generateFieldContent({
            fieldKey: f.fieldKey as TenderFieldKey,
            fieldLabel: f.label,
            currentValue: '',
            aiPrompt: f.aiPrompt,
            context,
          });
          if (result.content) {
            const cleaned = result.content.replace(/�/g, '').replace(/\?{2,}(?=\s|$|。|，|；)/g, '').replace(/\s+$/, '');
            updateDraft(f.fieldKey as TenderFieldKey, cleaned);
          }
        }
      } catch { /* single field failure doesn't stop */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    setBatchFilling(false);
    toast.success(`已填入 ${emptyFields.length} 个字段`);
  }, [selectedType, project, updateDraft, updateDraftTable]);

  // ── 导入识别：多文件(.docx/.pdf/.md/.txt) AI 识别后勾选回填（纯分析，不上传/不落库）──
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const handleImportConfirm = useCallback((selectedFields: ImportAutofillFieldResult[]) => {
    for (const field of selectedFields) {
      if (!field.value) continue;
      updateDraft(field.key as TenderFieldKey, field.value);
      // 报价表字段同步转表格——预览/导出按 quotationLetterTable 渲染（与 AI 生成路径同构）
      if (field.key === 'quotationLetter') {
        updateDraftTable(parseQuotationTextToTable(field.value) ?? undefined);
      }
    }
    setImportDialogOpen(false);
    toast.success(`已填入 ${selectedFields.length} 个字段`);
  }, [updateDraft, updateDraftTable]);

  // ── 保存当前：本地缓存 + 服务器当前草稿 + 服务器历史版本（三处一致）──
  const handleSaveCurrent = useCallback(() => {
    if (!project?.id) return;
    const projectId = project.id;
    const now = new Date();
    const label = `${now.toLocaleDateString('zh-CN')} ${now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
    saveDraftsToStorage(projectId, round, draftsRef.current);
    void saveProjectTenderDraft(projectId, asDraftPayload(draftsRef.current), round).catch(() => {
      toast.error('已保存到本机，但同步服务器失败');
    });
    void addProjectTenderDraftVersion(projectId, asDraftPayload(draftsRef.current), label, round).catch(() => {});
    addDraftToHistory(projectId, round, draftsRef.current); // 本地历史缓存（离线兜底）
    toast.success('已保存当前草稿（已同步服务器，任意设备可恢复）');
  }, [project?.id, round]);

  // ── 历史记录 ──
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<DraftHistoryEntry[]>([]);
  const openHistory = useCallback(async () => {
    const projectId = project?.id ?? '';
    // 服务器版本列表优先；失败回落本地缓存（离线兜底）
    let entries: DraftHistoryEntry[] | null = null;
    try {
      const versions = await fetchProjectTenderDraftVersions(projectId, round);
      entries = versions.map((v) => ({ id: v.id, timestamp: v.timestamp, label: v.label, drafts: v.drafts as TenderDraftsState }));
    } catch { entries = null; }
    setHistoryEntries(entries ?? loadDraftHistory(projectId, round));
    setHistoryOpen(true);
  }, [project?.id, round]);

  // ── 删除单条历史版本（服务端幂等删除；离线本地兜底条目无 id 不出删除钮）──
  const [deletingVersionId, setDeletingVersionId] = useState<string | null>(null);
  const handleDeleteVersion = useCallback(async (versionId: string) => {
    const projectId = project?.id;
    if (!projectId) return;
    setDeletingVersionId(versionId);
    try {
      await deleteProjectTenderDraftVersion(projectId, versionId, round);
      setHistoryEntries((prev) => prev.filter((e) => e.id !== versionId));
      toast.success('已删除该版本');
    } catch (e) {
      toast.error(userFacingMessage(e, '删除版本失败'));
    } finally {
      setDeletingVersionId(null);
    }
  }, [project?.id, round]);

  // ── 一键清除 ──
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const handleClearAll = useCallback(() => {
    if (!selectedType || !project) return;
    const typeKey = selectedType as keyof TenderDraftsState;
    const emptyFn = {
      COMPETITIVE_NEGOTIATION: createEmptyCompetitiveNegotiationDraft,
      SINGLE_SOURCE: createEmptySingleSourceDraft,
      INQUIRY_PURCHASE: createEmptyInquiryPurchaseDraft,
      INTERNAL_BIDDING: createEmptyInternalBiddingDraft,
      INVITED_BIDDING: createEmptyInvitedBiddingDraft,
      PUBLIC_BIDDING: createEmptyPublicBiddingDraft,
    }[selectedType];
    setDrafts((prev) => ({ ...prev, [typeKey]: emptyFn?.() ?? {} }));
    if (project.id) {
      clearDraftsStorage(project.id, round);
      saveDraftHistory(project.id, round, []);
      void clearProjectTenderDraft(project.id, round).catch(() => {}); // 服务器该轮草稿+历史版本同清（不影响其他轮）
    }
    setClearConfirmOpen(false);
    toast.success('已清除所有内容');
  }, [selectedType, project]);

  // ---------- 导出 / 审查 ----------

  /** 盖章版一致性记录（一体化 spec §6 简化口径，Task 10）：导出采购文件成功后按 BP 记下「导出时
   *  校验戳」，评分标准编辑器（03 面板/弹窗内）据此提示「导出后已变更，请重新导出并更新盖章版」。
   *  仅四评分必填类型——文件内有评分表才有一致性可言，也不为直接采购/竞价导出凭空建 BP；
   *  ensure 幂等（(itemId, round) 查重）；记录链路失败不影响导出结果。 */
  const recordScoringExportForProject = useCallback(async () => {
    if (!project || !selectedType || !isScoringRequiredType(selectedType)) return;
    try {
      const bp = await ensureBidProject(project.id, round);
      const detail = await getBidProjectDetail(bp.id);
      recordScoringExport(bp.id, detail.scoreStandardPublishedAt ?? null);
    } catch {
      /* 提示链路，静默 */
    }
  }, [project, selectedType, round]);

  /** 导出入口：弹格式选择（2026-11-12：Word/PDF 二选一）。
   *  评分标准闸不在此处（2026-12-01 一体化）：弹窗恒 live——评分标准直连 BidProject 权威、草稿恒空，
   *  前端草稿闸会把填好的标准也拦死；导出携带 pmiProjectId+round，由服务端读 BP 快照过三闸
   *  （未填/不完整 400，文案经 userFacingMessage 呈现在导出错误位）。 */
  const handleExportClick = useCallback(() => {
    if (!selectedType || !project) return;
    setExportFormatOpen(true);
  }, [selectedType, project]);

  /** 直接导出：下载文件 + 上传至项目采购文件阶段。 */
  const handleDirectExport = useCallback(async (format: 'docx' | 'pdf') => {
    if (!selectedType || !project) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      // pmiProjectId+round 必带（T4 契约）：服务端按 (项目, 轮次) 读 BP 评分快照渲染评分表并过闸；
      // round 漏传会取到第 1 轮旧标准
      const result = await exportTenderDocument({
        documentType: selectedType,
        answers: currentDraft,
        projectCode: project.projectCode || undefined,
        format,
        pmiProjectId: project.id,
        round,
      });
      void recordScoringExportForProject();
      // 下载
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.fileName;
      a.click();
      URL.revokeObjectURL(url);
      if (format === 'pdf' && result.format === 'docx') {
        toast.warning('系统暂时无法生成 PDF，已改为导出 Word 文档');
      }
      setSuccessMessage('导出成功');
      setTimeout(() => setSuccessMessage(null), 2000);
      // 上传至项目阶段（PDF 版按实际格式上传）
      try {
        const file = new File([result.blob], result.fileName, {
          type:
            result.format === 'pdf'
              ? 'application/pdf'
              : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
        const uploaded = await uploadProjectStageAttachment(project.id, 'TENDER_DOCUMENT', file);
        onAttachmentUploaded?.(uploaded);
        // 字段回填说明（2026-11-12）：概况/获取时段/开标时间由上传链路的文档提取落库
        // （isTenderMainFile 已认「谈判文件」）；原「草稿字段 PATCH extracted-info 同步」自
        // 2026-11-11 变更体系闸门（CHANGE_ONLY）起恒 400 且被吞——死通道已删，改文档提取正路。
        try { await onUpdated?.(); } catch { /* 刷新失败不阻塞导出 */ }
        toast.success('采购文件已上传至项目采购文件阶段');
      } catch {
        // 上传失败不阻塞导出
      }
    } catch (err) {
      setErrorMessage(userFacingMessage(err, '导出失败'));
    } finally {
      setExporting(false);
    }
  }, [selectedType, currentDraft, project, round, recordScoringExportForProject, onAttachmentUploaded, onUpdated]);

  /** 审查完成 → 取「已应用接受修改」的审查任务文件，由用户决定是否上传至项目采购文件阶段。
   *  闭环修复（2026-09-28 审计 #15）：审查中逐条"接受"的修改由后端写入审查任务自己的
   *  文件副本（task.objectKey）。此前这里无条件从当前编辑草稿重新导出再上传——用户
   *  接受的修改进不了正式提交的文件。现优先下载审查任务最新文件（= 本次导出稿 + 已
   *  接受修改；未接受任何修改时即原导出稿），仅在任务文件不可得时回退重新导出草稿。 */
  const handleReviewComplete = useCallback(async (task: ReviewTask) => {
    if (!selectedType || !project) return;
    try {
      let blob: Blob | null = null;
      let fileName = '';
      try {
        const res = await apiFetch(getDownloadUrl(task.id), { credentials: 'include' });
        if (res.ok) {
          blob = await res.blob();
          if (blob.size > 0) {
            const disp = res.headers.get('content-disposition') || '';
            const m = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(disp);
            const docName = (task as any).documentName || '采购文件';
            fileName = m ? decodeURIComponent(m[1]) : (docName.endsWith('.docx') ? docName : `${docName}.docx`);
          } else {
            blob = null;
          }
        }
      } catch { /* 任务文件不可得 → 回退重导出 */ }
      if (!blob) {
        // 回退必须显式告知——静默回退时提交稿不含已接受的修改，而弹窗文案承诺包含（二审 P1）
        toast.warning('审查文件获取失败，本次提交的将是当前编辑草稿（不含审查中接受的修改建议）');
        // 评分标准闸同样交服务端权威判定（与直接导出同口径，见 handleExportClick 注）
        const result = await exportTenderDocument({
          documentType: selectedType,
          answers: currentDraft,
          projectCode: project.projectCode || undefined,
          pmiProjectId: project.id,
          round,
        });
        blob = result.blob;
        fileName = result.fileName;
      }
      // 两条路径产出的都是本项目的采购文件（审查稿/回退草稿稿）——同样记盖章版一致性记录
      void recordScoringExportForProject();
      reviewPendingFileRef.current = { blob, fileName };
      setShowReviewUploadDialog(true);
    } catch (err) {
      toast.error(userFacingMessage(err, '导出失败'));
    }
  }, [selectedType, currentDraft, project, round, recordScoringExportForProject]);

  /** 审查完成后用户确认上传 */
  const handleConfirmReviewUpload = useCallback(async () => {
    const pending = reviewPendingFileRef.current;
    if (!pending || !project) return;
    setReviewUploading(true);
    try {
      const file = new File([pending.blob], pending.fileName, {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      const uploaded = await uploadProjectStageAttachment(project.id, 'TENDER_DOCUMENT', file);
      onAttachmentUploaded?.(uploaded);
      // 字段回填走上传链路文档提取（同导出路径注释，2026-11-12）；草稿 PATCH 同步已被变更体系闸门封死，删。
      toast.success('采购文件已提交至项目采购文件阶段');
      setShowReviewUploadDialog(false);
      setShowReview(false);
      reviewPendingFileRef.current = null;
    } catch (err) {
      toast.error(userFacingMessage(err, '提交失败'));
    } finally {
      setReviewUploading(false);
    }
  }, [project, onAttachmentUploaded]);

  /** 审查完成后用户选择不上传 */
  const handleSkipReviewUpload = useCallback(() => {
    setShowReviewUploadDialog(false);
    setShowReview(false);
    reviewPendingFileRef.current = null;
  }, []);

  // ----------

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  if (!selectedType || !selectedMeta) {
    return (
      <div className="fixed inset-0 z-[500] flex items-center justify-center">
        <div
          className="absolute inset-0"
          style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(4px)' }}
          onClick={onClose}
        />
        <div
          className="relative z-10 mx-4 w-full max-w-lg rounded-[24px] p-8 text-center"
          style={{
            background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.985 0.005 258 / 0.6))',
            boxShadow:
              'inset 0 1px 0 oklch(1 0 0 / 0.9), 3px 4px 14px oklch(0.48 0.06 258 / 0.16), -2px -2px 8px oklch(1 0 0 / 0.92)',
          }}
        >
          <div
            className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-[14px]"
            style={{
              background: 'color-mix(in oklch, var(--muted) 35%, transparent)',
              boxShadow:
                'inset 1px 2px 4px oklch(0.55 0.04 258 / 0.14), inset -1px -1px 2px oklch(1 0 0 / 0.7)',
            }}
          >
            <FileText size={24} className="text-[var(--muted-foreground)]" />
          </div>
          <p className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
            {procurementMethod ? `「${procurementMethod}」暂不支持在线编写采购文件` : '当前项目未设置采购方式'}
          </p>
          <p className="mt-2 text-xs leading-[1.55] text-[var(--muted-foreground)]">
            请在项目详情中补充采购方式，或前往采购文件编写页面选择模板。
          </p>
          <button type="button" onClick={onClose} className="neu-btn-primary mt-6 px-6">
            关闭
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[500] flex flex-col">
      {/* 遮罩 */}
      <div
        className="absolute inset-0"
        style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(5px)' }}
        onClick={onClose}
      />

      {/* 窗口容器 */}
      <div
        className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]"
        style={{
          background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))',
          boxShadow:
            'inset 0 1px 0 oklch(1 0 0 / 0.88), 3px 4px 16px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)',
        }}
      >
        {/* 标题栏 */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{
            background:
              'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
              style={{
                background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)',
                boxShadow:
                  'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.1)',
              }}
            >
              <FileText size={17} className="text-[var(--accent)]" />
            </div>
            <div className="min-w-0">
              <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">
                采购文件编写
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <span
                  className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold"
                  style={{
                    background: 'color-mix(in oklch, var(--accent) 12%, transparent)',
                    color: 'var(--accent)',
                  }}
                >
                  {selectedMeta.label}
                </span>
                <span className="text-[11px] text-[var(--muted-foreground)] truncate">
                  {projectTitle ?? '未命名项目'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* 导入识别 */}
            <button type="button" onClick={() => setImportDialogOpen(true)} disabled={!selectedType} className="neu-btn-xs gap-1" title="上传资料文件，AI 自动识别可填写的字段（支持 .docx / .pdf / .md / .txt）">
              <FileUp size={13} />
              导入识别
            </button>

            {/* 保存当前 */}
            <button type="button" onClick={handleSaveCurrent} className="neu-btn-xs gap-1" title="手动保存当前草稿">
              <Save size={13} />保存当前
            </button>

            {/* 历史记录 */}
            <button type="button" onClick={() => { void openHistory(); }} className="neu-btn-xs gap-1" title="查看并恢复草稿历史版本">
              <History size={13} />历史记录
            </button>
            {round > 1 && (
              <button
                type="button"
                onClick={() => void handleImportPrevRound()}
                disabled={!prevRoundAvailable || prevRoundFetching}
                className="neu-btn-xs gap-1"
                title={prevRoundAvailable ? `填入上一轮（第 ${round - 1} 轮）的内容；没有草稿时改为识别上一轮的正式采购文件；开标时间和文件获取时间需按本轮重新填写` : '上一轮没有草稿或采购文件'}
              >
                <FolderInput size={13} />{prevRoundFetching ? '获取上一轮文件…' : '参考上一轮'}
              </button>
            )}

            {/* 一键清除 */}
            <button type="button" onClick={() => setClearConfirmOpen(true)} className="neu-btn-xs is-danger gap-1" title="清除所有已填写内容">
              <Trash2 size={13} />一键清除
            </button>

            <span className="w-px h-5 mx-1" style={{ background: 'oklch(0.6 0.04 258 / 0.2)' }} />

            {successMessage && (
              <span className="text-xs font-semibold text-[color:var(--success)]">{successMessage}</span>
            )}
            {errorMessage && (
              <span className="text-xs font-semibold text-[color:var(--danger)]">{errorMessage}</span>
            )}
            <button
              type="button"
              onClick={() => {
                if (!isDraftComplete) {
                  toast.error('请先完成所有章节的填写，再进行审查。');
                  return;
                }
                setShowReview(true);
              }}
              className="neu-btn-soft gap-2 h-9 text-xs"
            >
              <Search size={14} />
              采购文件审查
            </button>
            <button
              type="button"
              onClick={handleExportClick}
              disabled={exporting}
              className="neu-btn-soft gap-2 h-9 text-xs"
            >
              <FileDown size={14} />
              {exporting ? '导出中…' : '导出采购文件'}
            </button>
            <button type="button" onClick={onClose} className="neu-btn-soft !p-2">
              <X size={16} />
            </button>
          </div>
        </div>

        {/* 正文 */}
        <div
          className="flex-1 min-h-0 overflow-hidden flex flex-col p-5"
          style={{
            background:
              'oklch(0.975 0.012 258 / 0.32)',
            boxShadow:
              'inset 2px 3px 8px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)',
          }}
        >
          {showWorkspace ? (
            <TenderWriteWorkspace
              documentType={selectedType as ReadyTenderDocumentType}
              draft={currentDraft}
              sections={currentSections}
              selectedMeta={selectedMeta}
              activeSectionKey={activeSectionKey}
              onSectionSelect={setActiveSectionKey}
              onChange={updateDraft}
              onTableChange={updateDraftTable}
              onScoringItemsChange={updateDraftScoringItems}
              scoringMount={scoringMount}
              sectionGate={sectionGate}
              onOpenSupplierSelect={() => setSupplierSelectOpen(true)}
              onAutoFillAll={handleAutoFillAll}
              batchFilling={batchFilling}
              projectCode={project?.projectCode ?? undefined}
            />
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <div className="flex flex-col items-center gap-4 w-full max-w-[380px]">
                <FileText size={36} className="text-[var(--muted-foreground)]" />
                <div className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">
                  正在智能生成采购文件内容
                </div>
                <div className="text-[11px] text-[var(--muted-foreground)] text-center leading-[1.55]">
                  基于项目信息和采购方式，AI 正在自动填充各章节内容，请稍候…
                </div>
                <div className="w-full space-y-2">
                  <div className="flex justify-between text-[10px] font-semibold text-[var(--muted-foreground)]">
                    <span>{aiProgress || '准备中…'}</span>
                    <span className="tabular-nums">{aiTotal > 0 ? `${aiDone}/${aiTotal}` : ''}</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[oklch(0.55_0.03_258_/_0.1)]">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${aiTotal > 0 ? (aiDone / aiTotal) * 100 : 5}%`,
                        background: 'linear-gradient(90deg, oklch(0.5 0.16 258 / 0.9), oklch(0.6 0.1 258 / 0.7))',
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 采购文件审查弹窗 */}
      {showReview && (
        <div className="fixed inset-0 z-[600] flex flex-col">
          <div
            className="absolute inset-0"
            style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(5px)' }}
            onClick={() => setShowReview(false)}
          />
          <div
            className="wb-modal-shell relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden"
          >
            {/* 头部对齐弹窗规范 A 版（2026-11-12 cgzxui）：纯白瓷壳上透明头部 + hairline 隔离线，图标井走类 */}
            <div className="flex shrink-0 items-center justify-between gap-3 px-6 pt-6 pb-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px] bg-[color-mix(in_oklch,var(--accent-soft)_45%,transparent)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.65),2px_2px_4px_oklch(0.55_0.03_258_/_0.1)]">
                  <Search size={17} className="text-[var(--accent)]" />
                </div>
                <div className="min-w-0">
                  <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">
                    采购文件审查
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                    基于知识库规则引擎 + AI 语义分析，对采购文件进行合规性智能审查
                  </div>
                </div>
              </div>
              <button type="button" onClick={() => setShowReview(false)} className="neu-btn-soft !p-2">
                <X size={16} />
              </button>
            </div>
            <div className="mx-6 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[oklch(0.975_0.012_258_/_0.32)] shadow-[inset_2px_3px_8px_oklch(0.5_0.04_258_/_0.1),inset_-1px_-1px_3px_oklch(1_0_0_/_0.55)]">
              <TenderReviewProvider onReviewComplete={handleReviewComplete}>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden h-full">
                  {project && selectedType && (
                    <ProjectReviewFlow
                      projectId={project.id}
                      round={round}
                      documentType={selectedType}
                      answers={currentDraft}
                      projectCode={project.projectCode || undefined}
                    />
                  )}
                </div>
              </TenderReviewProvider>
            </div>
          </div>
        </div>
      )}

      {/* 审查完成后：用户选择是否上传到项目采购文件阶段 */}
      {showReviewUploadDialog && (
        <div className="fixed inset-0 z-[700] flex items-center justify-center">
          <div
            className="absolute inset-0"
            style={{ background: 'oklch(0.1 0.02 258 / 0.42)', backdropFilter: 'blur(4px)' }}
            onClick={handleSkipReviewUpload}
          />
          <div
            className="wb-modal-shell relative z-10 mx-4 flex w-full max-w-[380px] flex-col overflow-hidden"
          >
            {/* A 版紧凑确认（2026-11-16 全系统推广）：正向确认——取消=红 / 确认=灰 */}
            <div className="flex shrink-0 items-start justify-between gap-4 px-6 pb-4 pt-6">
              <div className="flex min-w-0 items-start gap-3">
                <span className="neu-icon-well mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-[var(--accent)]">
                  <CheckCircle2 size={14} />
                </span>
                <h2 className="text-lg font-bold tracking-[-0.02em] text-[color:var(--foreground)]">
                  审查已完成
                </h2>
              </div>
              <button type="button" onClick={handleSkipReviewUpload} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="mx-6 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <div className="px-6 pt-4 pb-2">
              <p className="text-sm leading-[1.6] text-[color:var(--foreground)]">
                是否将审查后的采购文件提交至项目采购文件阶段？提交的文件已包含你在审查中「接受」的全部修改建议。
              </p>
            </div>
            <div className="shrink-0 px-6 pb-4 pt-2">
              <hr className="wb-section-rule mb-3" />
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={handleSkipReviewUpload}
                  disabled={reviewUploading}
                  className="neu-btn-soft is-danger flex-1 gap-2 !h-10 text-sm"
                >
                  暂不上传
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmReviewUpload()}
                  disabled={reviewUploading}
                  className="neu-btn-soft flex-1 gap-2 !h-10 text-sm"
                >
                  {reviewUploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                  提交至项目阶段
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 供应商抽选弹窗（直接采购） */}
      {supplierSelectOpen && project && (
        <SupplierSelectModal
          isOpen
          projectId={project.id}
          onClose={() => setSupplierSelectOpen(false)}
          onSelect={(supplierName) => {
            updateDraft('supplierName' as any, supplierName);
            setSupplierSelectOpen(false);
          }}
        />
      )}

      {/* 导出格式选择弹窗（Word/PDF，2026-11-12） */}
      <TenderExportFormatDialog
        open={exportFormatOpen}
        busy={exporting}
        onClose={() => setExportFormatOpen(false)}
        onConfirm={(format) => {
          setExportFormatOpen(false);
          void handleDirectExport(format);
        }}
      />

      {/* 历史记录弹窗 */}
      {historyOpen && (
        <div className="fixed inset-0 z-[500] flex items-center justify-center" onClick={() => setHistoryOpen(false)}>
          <div className="absolute inset-0" style={{ background: 'oklch(0.975 0.012 258 / 0.6)', backdropFilter: 'blur(3px)' }} />
          <div className="wb-modal-shell relative z-10 mx-5 max-h-[70vh] w-full max-w-[440px] overflow-y-auto p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <History size={16} className="text-[var(--accent)]" />
                <span className="text-sm font-semibold text-[color:var(--foreground)]">草稿历史版本</span>
                {historyEntries.length > 0 && <span className="text-[10px] tabular-nums text-[color:var(--muted-foreground)]">{historyEntries.length}/{MAX_HISTORY}</span>}
              </div>
              <button type="button" onClick={() => setHistoryOpen(false)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            {historyEntries.length === 0 ? (
              <div className="text-sm text-[color:var(--muted-foreground)] text-center py-8">暂无历史版本，请点击「保存当前」创建第一个版本</div>
            ) : (
              <div className="mt-4 space-y-2 mb-4">
                {historyEntries.map((entry) => (
                  <div
                    key={entry.id ?? entry.timestamp}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-[#f4f7fc] px-3.5 py-3 shadow-[inset_0_1px_0_oklch(1_0_0_/_0.8),2px_2px_5px_oklch(0.55_0.03_258_/_0.12),-1px_-1px_3px_oklch(1_0_0_/_0.9)] transition-all duration-200 hover:-translate-y-px hover:shadow-[inset_0_1px_0_oklch(1_0_0_/_0.9),3px_3px_7px_oklch(0.55_0.03_258_/_0.16),-2px_-2px_5px_oklch(1_0_0_/_0.95)] hover:ring-1 hover:ring-[var(--accent)]/40"
                  >
                    <span className="text-[13px] font-semibold tabular-nums text-[color:var(--foreground)]">{entry.label}</span>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          // CR-01：版本快照可能是 quotationLetterType 引入前的存量（文字报价+无 type），
                          // 裸恢复会绕过报价模式归一化——真文字被预览/导出按表格模式渲染成空表。
                          setDrafts(sanitizeTenderDraftsState(entry.drafts));
                          draftRestoredFromStorageRef.current = true;
                          setShowWorkspace(true);
                          setHistoryOpen(false);
                          toast.success(`已恢复 ${entry.label} 版本`);
                        }}
                        className="neu-btn-xs"
                      >
                        应用
                      </button>
                      {entry.id ? (
                        <button
                          type="button"
                          onClick={() => void handleDeleteVersion(entry.id as string)}
                          disabled={deletingVersionId === entry.id}
                          className="neu-btn-xs is-danger"
                          title="删除此版本"
                        >
                          {deletingVersionId === entry.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="text-[11px] text-[color:var(--muted-foreground)] mb-3">点击「应用」即可恢复该条草稿内容。</p>
            <div className="flex justify-end gap-2">
              {historyEntries.length > 0 && (
                <button type="button" onClick={() => { const pid = project?.id; if (pid) { void clearProjectTenderDraftVersions(pid, round).catch(() => {}); saveDraftHistory(pid, round, []); setHistoryEntries([]); toast.success('已清空历史记录'); } }} className="neu-btn-xs is-danger">清空历史</button>
              )}
              <button type="button" onClick={() => setHistoryOpen(false)} className="neu-btn-soft">关闭</button>
            </div>
          </div>
        </div>
      )}

      {/* 一键清除确认弹窗 */}
      {clearConfirmOpen && (
        <div className="fixed inset-0 z-[500] flex items-center justify-center" onClick={() => setClearConfirmOpen(false)}>
          <div className="absolute inset-0" style={{ background: 'oklch(0.975 0.012 258 / 0.6)', backdropFilter: 'blur(3px)' }} />
          <div className="relative z-10 mx-5 w-full max-w-[400px] rounded-[22px] p-6" style={{ background: 'linear-gradient(170deg, oklch(1 0 0 / 0.97), oklch(0.99 0.003 258 / 0.72))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.9), 3px 4px 18px oklch(0.46 0.07 258 / 0.18)' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-[10px]" style={{ background: 'color-mix(in oklch, var(--danger) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                  <Trash2 size={15} className="text-[var(--danger)]" />
                </div>
                <span className="text-sm font-semibold text-[color:var(--foreground)]">确认清除</span>
              </div>
              <button type="button" onClick={() => setClearConfirmOpen(false)} className="neu-btn-xs"><X size={16} /></button>
            </div>
            <div className="h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <p className="text-sm text-[color:var(--muted-foreground)] mb-4">将清除当前采购文件的所有已填写内容，此操作不可撤销。</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setClearConfirmOpen(false)} className="neu-btn-soft">取消</button>
              <button type="button" onClick={handleClearAll} className="neu-btn-soft is-danger">确认清除</button>
            </div>
          </div>
        </div>
      )}

      {/* 导入识别：多文件 AI 识别回填（「参考上一轮」文件轨预载上一轮正式采购文件） */}
      {importDialogOpen && selectedType && (
        <ImportAutofillDialog
          documentType={selectedType as ReadyTenderDocumentType}
          onConfirm={handleImportConfirm}
          onClose={() => { setImportDialogOpen(false); setPrevRoundImportFiles(null); }}
          {...(prevRoundImportFiles ? {
            initialFiles: prevRoundImportFiles,
            initialFilesNote: `正在 AI 识别第 ${round - 1} 轮采购文件《${prevRoundImportFiles[0]?.name ?? ''}》，识别完成后勾选要带入的字段`,
          } : {})}
        />
      )}
    </div>
  );
}
