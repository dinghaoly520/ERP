"use client";

// File System Access API type declaration
declare global {
  interface Window {
    showSaveFilePicker: (options?: {
      suggestedName?: string;
      types?: Array<{
        description?: string;
        accept: Record<string, string[]>;
      }>;
    }) => Promise<FileSystemFileHandle>;
  }
}

import { useEffect, useMemo, useRef, useState } from "react";
import { Eraser, FileDown, FileText, History, Megaphone, Save, ScanText, Mail } from "lucide-react";
import { motion, useReducedMotion } from "framer-motion";
import { LoginErrorDialog } from "@/components/login/login-error-dialog";
import { TenderHistoryDialog } from "@/components/tender-write/tender-history-dialog";
import { TenderExportFormatDialog } from "@/components/tender-write/export-format-dialog";
import { ImportAutofillButton } from "@/components/tender-write/import-autofill-button";
import { ImportAutofillDialog } from "@/components/tender-write/import-autofill-dialog";
import { TenderWriteWorkspace } from "@/components/tender-write/tender-write-workspace";
import { TenderTypeSwitcher } from "@/components/tender-write/tender-type-switcher";
import { AnnouncementDialog } from "@/components/tender-write/announcement-dialog";
import { NotificationHubDialog } from "@/components/tender-write/notification-hub-dialog";
import type { ImportAutofillFieldResult } from "@/lib/types/tender-write-import";
import { createTenderHistory } from "@/lib/api/tender-history";
import { exportTenderDocument } from "@/lib/api/tender-write";

import {
  getCompanyInfoOnce,
  pickDefaultPlace,
  pickDefaultPurchaser,
  pickDefaultSupervision,
} from "@/lib/api/company-info";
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
  INTERNAL_BIDDING_SECTIONS,
  INVITED_BIDDING_SECTIONS,
  PUBLIC_BIDDING_SECTIONS,
  TENDER_DOCUMENT_TYPES,
  migrateInquiryDraft,
} from "@/lib/tender-write/templates";
import { isScoringRequiredType } from "@/lib/tender-write/templates";
import { ensureScoringSnapshotV2 } from "@/lib/tender-write/scoring-snapshot";
import { hasMeaningfulScoringSnapshot, validateScoringSnapshot, type LegacyScoringItemRow, type ScoringStandardSnapshot } from '@water-erp/shared';
import {
  readTenderWriteState,
  tenderWriteLocalSyncRaw,
  applyTenderWriteSyncRaw,
  tenderWriteLocalSavedAt,
  TENDER_WRITE_GLOBAL_DRAFT_SERVER_KEY,
  resetTenderDraftByType,
  sanitizeTenderDraft,
  writeTenderWriteState,
} from "@/lib/tender-write/storage";
import { restoreSyncedDraft } from "@/lib/api/drafts";
import type {
  CompetitiveNegotiationDraft,
  CompetitiveNegotiationFieldKey,
  ReadyTenderDocumentType,
  ReadyTenderDraft,
  SingleSourceDraft,
  SingleSourceFieldKey,
  InquiryPurchaseDraft,
  InquiryPurchaseFieldKey,
  InternalBiddingDraft,
  InternalBiddingFieldKey,
  InvitedBiddingDraft,
  InvitedBiddingFieldKey,
  PublicBiddingDraft,
  TableData,
  TenderDocumentType,
  TenderDraftRecord,
  TenderDraftsState,
  TenderHistoryRecord,
  TenderSectionConfig,
  TenderSectionKey,
} from "@/lib/types/tender-write";
import { tenderSectionPrereq } from "@/lib/tender-write/progress";
import { userFacingMessage } from '@water-erp/client';

const easeOutQuint: [number, number, number, number] = [0.22, 1, 0.36, 1];

function fadeIn(index: number, reducedMotion: boolean) {
  if (reducedMotion) {
    return { initial: {}, animate: {}, transition: { duration: 0 } };
  }

  return {
    initial: { opacity: 0, y: 16 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.4, delay: index * 0.08, ease: easeOutQuint },
  };
}

function downloadBlobFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function saveFileWithPicker(blob: Blob, suggestedName: string): Promise<boolean> {
  if ('showSaveFilePicker' in window) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: 'Word Document',
            accept: { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (err) {
      // User cancelled or browser doesn't support it properly
      if (err instanceof Error && err.name === 'AbortError') {
        return false;
      }
      downloadBlobFile(blob, suggestedName);
      return true;
    }
  }
  downloadBlobFile(blob, suggestedName);
  return true;
}

/** 评分标准读时懒迁移（一体化 spec §3.2）：旧四列草稿在内存即转 v2 快照，下一次任何写回
 *  即持久化为 v2；v2 直用；畸形/空表（snapshot 为 null）保留原值不动。 */
function withScoringV2<T extends ReadyTenderDraft>(base: T): T {
  const { snapshot } = ensureScoringSnapshotV2((base as { scoringItems?: unknown }).scoringItems);
  return snapshot ? { ...base, scoringItems: snapshot } : base;
}

export default function TenderWritePage() {
  const reducedMotion = useReducedMotion() ?? false;
  const [selectedType, setSelectedType] = useState<TenderDocumentType | null>(
    null,
  );
  const [drafts, setDrafts] = useState<TenderDraftsState>(
    createEmptyTenderDrafts(),
  );
  const [activeSectionKey, setActiveSectionKey] = useState<TenderSectionKey>(
    "cover",
  );
  const [showHistoryDialog, setShowHistoryDialog] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [savingHistory, setSavingHistory] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showExportFormat, setShowExportFormat] = useState(false);
  const [showAnnouncementDialog, setShowAnnouncementDialog] = useState(false);
  const [showNotificationDialog, setShowNotificationDialog] = useState(false);

  // 跨设备合并落定标记：未落定前只写本机——防挂载预填/空草稿以新时间戳覆盖服务端旧草稿
  const globalDraftSyncSettledRef = useRef(false);
  useEffect(() => {
    const cached = readTenderWriteState();
    // 跨设备续作（账号维度服务端草稿）：服务端快照更新时采用并回写本机、重读覆盖初始恢复——
    // 换设备登录同账号时工作台草稿完整可见；应用前重读本机时间戳，防 fetch 窗口内的新编辑被旧远端覆盖
    let alive = true;
    void (async () => {
      let remote: Record<string, any> | null = null;
      try {
        remote = await restoreSyncedDraft(TENDER_WRITE_GLOBAL_DRAFT_SERVER_KEY, tenderWriteLocalSyncRaw());
      } catch { /* 意外抛错按无服务端草稿降级（restoreSyncedDraft 自身保证不抛，双保险） */ }
      if (!alive) return;
      // 保底落定：服务端推送门永不悬置（否则本次会话的编辑始终只写本机）
      globalDraftSyncSettledRef.current = true;
      if (!remote) return;
      if (Number(remote.savedAt ?? 0) <= tenderWriteLocalSavedAt()) return;
      applyTenderWriteSyncRaw(JSON.stringify(remote));
      const reread = readTenderWriteState();
      setDrafts(reread.drafts);
      if (reread.selectedType) setSelectedType(reread.selectedType);
    })();
    // 2026-10-29 追加裁定：保证金其他要求默认「/」直接落输入框——存量草稿在「收取」
    // 状态下的空值，恢复时补种（无该字段的采购方式自然跳过）
    const seedDepositSlash = <T extends object>(d: T): T => {
      const next = { ...(d as Record<string, string>) };
      if (next.responseDepositType === "collect" && !next.responseDepositOtherRequirement?.trim()) {
        next.responseDepositOtherRequirement = "/";
      }
      return next as T;
    };
    setDrafts({
      ...cached.drafts,
      INTERNAL_BIDDING: seedDepositSlash(cached.drafts.INTERNAL_BIDDING),
      INVITED_BIDDING: seedDepositSlash(cached.drafts.INVITED_BIDDING),
    });
    // 默认进入谈判采购，有缓存则恢复
    setSelectedType(cached.selectedType || "COMPETITIVE_NEGOTIATION");
    // 公司信息联动（2026-10-10，多人版）：进入时「联系方式/监督举报/开标地点」空缺字段预填
    // 本公司维护值（只填空缺不覆盖缓存）；联系人取默认采购人条目（旧单值兜底），公司未维护
    // 不填、预览空值占位不编造；未定义字段（如询比无开标地点）自然跳过。
    void getCompanyInfoOnce().then((ci) => {
      if (!ci) return;
      const purchaser = pickDefaultPurchaser(ci);
      const place = pickDefaultPlace(ci);
      const supervision = pickDefaultSupervision(ci);
      setDrafts((prev) => {
        const fillCompany = <T extends object>(d: T): T => {
          const next = { ...(d as Record<string, string>) };
          const fill = (key: string, v: string | null | undefined) => {
            if (v && v.trim() && !next[key]?.trim()) next[key] = v;
          };
          fill('contactName', purchaser?.name ?? null);
          fill('contactPhone', purchaser?.phone ?? null);
          fill('contactEmail', purchaser?.email ?? null);
          fill('contactAddress', purchaser?.address ?? ci.purchaserAddress);
          fill('bidOpeningPlace', place);
          fill('supervisionDepartment', supervision?.department ?? null);
          fill('supervisionAddress', supervision?.address ?? null);
          fill('supervisionContact', supervision?.contact ?? null);
          fill('supervisionPhone', supervision?.phone ?? null);
          return next as T;
        };
        return {
          COMPETITIVE_NEGOTIATION: fillCompany(prev.COMPETITIVE_NEGOTIATION),
          SINGLE_SOURCE: fillCompany(prev.SINGLE_SOURCE),
          INQUIRY_PURCHASE: fillCompany(prev.INQUIRY_PURCHASE),
          INTERNAL_BIDDING: fillCompany(prev.INTERNAL_BIDDING),
          INVITED_BIDDING: fillCompany(prev.INVITED_BIDDING),
          PUBLIC_BIDDING: fillCompany(prev.PUBLIC_BIDDING),
        };
      });
    });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    writeTenderWriteState({ selectedType, drafts }, { sync: globalDraftSyncSettledRef.current });
  }, [selectedType, drafts]);

  const selectedMeta = useMemo(
    () => TENDER_DOCUMENT_TYPES.find((item) => item.type === selectedType) ?? null,
    [selectedType],
  );

  const isReadyType = selectedType === "COMPETITIVE_NEGOTIATION" || selectedType === "SINGLE_SOURCE" || selectedType === "INQUIRY_PURCHASE" || selectedType === "INTERNAL_BIDDING" || selectedType === "INVITED_BIDDING";

  const currentSections: TenderSectionConfig[] = useMemo(() => {
    if (selectedType === "COMPETITIVE_NEGOTIATION") {
      return COMPETITIVE_NEGOTIATION_SECTIONS;
    }
    if (selectedType === "SINGLE_SOURCE") {
      return SINGLE_SOURCE_SECTIONS;
    }
    if (selectedType === "INQUIRY_PURCHASE") {
      return INQUIRY_PURCHASE_SECTIONS;
    }
    if (selectedType === "INTERNAL_BIDDING") {
      return INTERNAL_BIDDING_SECTIONS;
    }
    if (selectedType === "INVITED_BIDDING") {
      return INVITED_BIDDING_SECTIONS;
    }
    if (selectedType === "PUBLIC_BIDDING") {
      return PUBLIC_BIDDING_SECTIONS;
    }
    return [];
  }, [selectedType]);

  // 四评分必填类型（谈判/询比/邀请/公开招标）的草稿经 withScoringV2 读时归一：旧四列
  // 评分行打开即转 v2 快照（无感），下游编辑器/进度/预览/导出闸统一按快照口径读取
  const currentDraft: ReadyTenderDraft = useMemo(() => {
    if (selectedType === "COMPETITIVE_NEGOTIATION") {
      return withScoringV2({
        ...createEmptyCompetitiveNegotiationDraft(),
        ...(drafts.COMPETITIVE_NEGOTIATION ?? {}),
      } as CompetitiveNegotiationDraft);
    }
    if (selectedType === "SINGLE_SOURCE") {
      return {
        ...createEmptySingleSourceDraft(),
        ...(drafts.SINGLE_SOURCE ?? {}),
      };
    }
    if (selectedType === "INQUIRY_PURCHASE") {
      // 存量草稿迁移：v2 前旧键（项目介绍/限价/开标时间）搬入新键后合并
      return withScoringV2({
        ...createEmptyInquiryPurchaseDraft(),
        ...migrateInquiryDraft((drafts.INQUIRY_PURCHASE ?? {}) as Record<string, unknown>),
      } as InquiryPurchaseDraft);
    }
    if (selectedType === "INTERNAL_BIDDING") {
      return {
        ...createEmptyInternalBiddingDraft(),
        ...(drafts.INTERNAL_BIDDING ?? {}),
      };
    }
    if (selectedType === "INVITED_BIDDING") {
      return withScoringV2({
        ...createEmptyInvitedBiddingDraft(),
        ...(drafts.INVITED_BIDDING ?? {}),
      } as InvitedBiddingDraft);
    }
    if (selectedType === "PUBLIC_BIDDING") {
      return withScoringV2({
        ...createEmptyPublicBiddingDraft(),
        ...(drafts.PUBLIC_BIDDING ?? {}),
      } as PublicBiddingDraft);
    }
    return createEmptyCompetitiveNegotiationDraft();
  }, [selectedType, drafts]);

  // 前置章节闸（询比 v2，2026-10-29 裁定；2026-11-24 扩邀请/公开招标）：评审/评标标准
  // 章节待其前所有章节（含采购需求）填完才开放填写——AI 生成时前章内容均可作参考
  const sectionGate = useMemo(() => {
    if (!isScoringRequiredType(selectedType)) return undefined;
    const sections =
      selectedType === "INQUIRY_PURCHASE"
        ? INQUIRY_PURCHASE_SECTIONS
        : selectedType === "COMPETITIVE_NEGOTIATION"
          ? COMPETITIVE_NEGOTIATION_SECTIONS
          : INVITED_BIDDING_SECTIONS;
    return { key: "evaluation" as const, ...tenderSectionPrereq(sections, currentDraft, "evaluation") };
  }, [selectedType, currentDraft]);

  const updateDraft = (key: CompetitiveNegotiationFieldKey | SingleSourceFieldKey | InquiryPurchaseFieldKey | InternalBiddingFieldKey | InvitedBiddingFieldKey | "scoringItems", value: string) => {
    // 2026-10-29 追加裁定：保证金选「收取」时，其他要求输入框默认直接落「/」
    // （清空后重选会补回；已有内容不覆盖；仅 INTERNAL/INVITED 分支消费此标记）
    const seedOtherRequirementSlash =
      key === "responseDepositType" &&
      value === "collect" &&
      !(currentDraft as Record<string, string>).responseDepositOtherRequirement?.trim();
    if (selectedType === "COMPETITIVE_NEGOTIATION") {
      setDrafts((previous) => ({
        ...previous,
        COMPETITIVE_NEGOTIATION: {
          ...createEmptyCompetitiveNegotiationDraft(),
          ...previous.COMPETITIVE_NEGOTIATION,
          [key]: value,
        },
      }));
    } else if (selectedType === "SINGLE_SOURCE") {
      setDrafts((previous) => ({
        ...previous,
        SINGLE_SOURCE: {
          ...createEmptySingleSourceDraft(),
          ...previous.SINGLE_SOURCE,
          [key]: value,
        },
      }));
    } else if (selectedType === "INQUIRY_PURCHASE") {
      setDrafts((previous) => ({
        ...previous,
        INQUIRY_PURCHASE: {
          ...createEmptyInquiryPurchaseDraft(),
          ...previous.INQUIRY_PURCHASE,
          [key]: value,
        },
      }));
    } else if (selectedType === "INTERNAL_BIDDING") {
      setDrafts((previous) => ({
        ...previous,
        INTERNAL_BIDDING: {
          ...createEmptyInternalBiddingDraft(),
          ...previous.INTERNAL_BIDDING,
          [key]: value,
          ...(seedOtherRequirementSlash ? { responseDepositOtherRequirement: "/" } : {}),
        },
      }));
    } else if (selectedType === "INVITED_BIDDING") {
      setDrafts((previous) => ({
        ...previous,
        INVITED_BIDDING: {
          ...createEmptyInvitedBiddingDraft(),
          ...previous.INVITED_BIDDING,
          [key]: value,
          ...(seedOtherRequirementSlash ? { responseDepositOtherRequirement: "/" } : {}),
        },
      }));
    }
  };

  const updateDraftTable = (tableData: TableData | undefined) => {
    if (selectedType === "COMPETITIVE_NEGOTIATION") {
      setDrafts((previous) => ({
        ...previous,
        COMPETITIVE_NEGOTIATION: {
          ...createEmptyCompetitiveNegotiationDraft(),
          ...previous.COMPETITIVE_NEGOTIATION,
          quotationLetterTable: tableData,
        },
      }));
    } else if (selectedType === "SINGLE_SOURCE") {
      setDrafts((previous) => ({
        ...previous,
        SINGLE_SOURCE: {
          ...createEmptySingleSourceDraft(),
          ...previous.SINGLE_SOURCE,
          quotationLetterTable: tableData,
        },
      }));
    } else if (selectedType === "INQUIRY_PURCHASE") {
      setDrafts((previous) => ({
        ...previous,
        INQUIRY_PURCHASE: {
          ...createEmptyInquiryPurchaseDraft(),
          ...previous.INQUIRY_PURCHASE,
          quotationLetterTable: tableData,
        },
      }));
    } else if (selectedType === "INTERNAL_BIDDING") {
      setDrafts((previous) => ({
        ...previous,
        INTERNAL_BIDDING: {
          ...createEmptyInternalBiddingDraft(),
          ...previous.INTERNAL_BIDDING,
          quotationLetterTable: tableData,
        },
      }));
    } else if (selectedType === "INVITED_BIDDING") {
      setDrafts((previous) => ({
        ...previous,
        INVITED_BIDDING: {
          ...createEmptyInvitedBiddingDraft(),
          ...previous.INVITED_BIDDING,
          quotationLetterTable: tableData,
        },
      }));
    }
  };

  // 综合评分法评审/评标标准：评分标准写入当前类型草稿（形状参数直存——local 编辑器回写的
  // v2 快照即持久化形状；过渡期联合见 types/tender-write.ts）。评分编辑器在四类必填类型
  // （询比/谈判/邀请/公开招标）下都渲染，写入须同面放行——此前只放行询比，其余三类型
  // 添加行/AI 生成被静默丢弃（2026-12-01 修复）。
  const updateDraftScoringItems = (items: ScoringStandardSnapshot | LegacyScoringItemRow[] | undefined) => {
    if (!isScoringRequiredType(selectedType)) return;
    setDrafts((previous) => {
      const typeKey = selectedType as keyof TenderDraftsState;
      return {
        ...previous,
        [typeKey]: {
          ...(previous[typeKey] ?? {}),
          scoringItems: items,
        },
      };
    });
  };

  const handleSelectType = (type: TenderDocumentType) => {
    setSelectedType(type);
    setActiveSectionKey("cover");
  };

  const handleClearCurrent = async () => {
    if (!selectedType) {
      return;
    }

    setClearing(true);
    setSuccessMessage(null);
    setErrorMessage(null);

    // Add a small delay for visual feedback
    await new Promise((resolve) => setTimeout(resolve, 300));

    setDrafts((previous) => resetTenderDraftByType(previous, selectedType));
    setActiveSectionKey("cover");
    setClearing(false);
    setSuccessMessage("已清除当前草稿内容。");

    setTimeout(() => setSuccessMessage(null), 2000);
  };

  const handleSaveCurrent = async () => {
    if (!selectedType || !selectedMeta) {
      return;
    }

    setSavingHistory(true);
    setSuccessMessage(null);
    setErrorMessage(null);

    try {
      const draftData = drafts[selectedType] ?? {};
      const projectName = (draftData as Record<string, string>).projectName || '未命名项目';
      await createTenderHistory({
        documentType: selectedType,
        title: projectName,
        draftData,
      });
      setSuccessMessage("保存成功，可在历史记录中查看。");
      setTimeout(() => setSuccessMessage(null), 2000);
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "保存当前记录失败，请稍后重试。"),
      );
    } finally {
      setSavingHistory(false);
    }
  };

  const handleApplyHistory = (record: TenderHistoryRecord) => {
    setDrafts((previous) => ({
      ...previous,
      // CR-01：历史记录可能是 quotationLetterType 引入前的存量（文字报价+无 type），
      // 直铺会绕过报价模式归一化——真文字被预览/导出按表格模式渲染成空表。
      // 应用即过消毒（与初始加载/localStorage 读路径同口径）。
      [record.documentType]: sanitizeTenderDraft(record.draftData) as TenderDraftRecord,
    }));
    setActiveSectionKey("cover");
    setShowHistoryDialog(false);
  };

  /** 导出前置校验（询比评分标准闸等）——通过后弹格式选择（2026-11-12：Word/PDF 二选一） */
  const handleExportClick = () => {
    if (!isReadyType || !selectedMeta) {
      setErrorMessage("当前模板尚未配置导出。");
      return;
    }

    // 评分标准导出预检（2026-12-01 一体化 v2 口径，与后端导出闸同源）：未填有效项按「未填写」
    // 引导；已填则按完整性标准（打分类 Σ=100 且每打分项 ≥1 得分点并配满）拦截——旧四列草稿
    // 已经 currentDraft 懒迁移归一
    if (isScoringRequiredType(selectedType)) {
      const { snapshot } = ensureScoringSnapshotV2((currentDraft as { scoringItems?: unknown }).scoringItems);
      if (!snapshot || !hasMeaningfulScoringSnapshot(snapshot)) {
        setErrorMessage("综合评分法的评分标准未填写：请在「评标（审）程序和评定成交的标准」章节填写评分标准后再导出");
        setTimeout(() => setErrorMessage(null), 4000);
        return;
      }
      if (!validateScoringSnapshot(snapshot).ok) {
        setErrorMessage("评分标准不完整：打分项满分合计须为 100，且每个打分项须设置得分点并配满——请在评分标准章节调整后再导出");
        setTimeout(() => setErrorMessage(null), 4000);
        return;
      }
    }

    setShowExportFormat(true);
  };

  const handleExport = async (format: 'docx' | 'pdf') => {
    setExporting(true);
    setSuccessMessage(null);
    setErrorMessage(null);

    try {
      // Auto-save to history before export
      const draftData = drafts[selectedType as ReadyTenderDocumentType] ?? {};
      const projectName = (draftData as Record<string, string>).projectName || '未命名项目';
      await createTenderHistory({
        documentType: selectedType as ReadyTenderDocumentType,
        title: projectName,
        draftData,
      });

      const result = await exportTenderDocument({
        documentType: selectedType as ReadyTenderDocumentType,
        answers: currentDraft,
        format,
      });
      const saved = await saveFileWithPicker(result.blob, result.fileName);
      if (saved) {
        if (format === 'pdf' && result.format === 'docx') {
          setSuccessMessage("系统暂时无法生成 PDF，已改为导出 Word 文档；已自动保存到历史记录。");
        } else {
          setSuccessMessage("导出成功，已自动保存到历史记录。");
        }
        setTimeout(() => setSuccessMessage(null), 4000);
      }
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "导出失败，请稍后重试。"),
      );
    } finally {
      setExporting(false);
    }
  };

  const handleImportConfirm = async (selectedFields: ImportAutofillFieldResult[]) => {
    // Track if contact name was filled, to look up existing contacts
    let contactNameValue = '';
    for (const field of selectedFields) {
      if (field.value) {
        updateDraft(field.key as Parameters<typeof updateDraft>[0], field.value);
        if (field.key === 'contactName') contactNameValue = field.value;
      }
    }
    // If contact name was filled by AI, check 公司信息管理·采购人条目 for phone/email
    //（2026-10-21 改源：独立联系人库已下线，与联系人选择器同源）
    if (contactNameValue) {
      try {
        const ci = await getCompanyInfoOnce();
        const contact = ci?.purchasers?.find(p => p.name === contactNameValue.trim());
        if (contact) {
          // Only auto-fill phone/email from existing contact if the target field is currently empty
          const contactPhoneField = selectedFields.find(f => f.key === 'contactPhone');
          const contactEmailField = selectedFields.find(f => f.key === 'contactEmail');
          if (contact.phone && (!contactPhoneField || !contactPhoneField.value)) {
            updateDraft('contactPhone', contact.phone);
          }
          if (contact.email && (!contactEmailField || !contactEmailField.value)) {
            updateDraft('contactEmail', contact.email);
          }
        }
      } catch {
        // Silently ignore - contact lookup is best-effort
      }
    }
    setShowImportDialog(false);
    setSuccessMessage(`已回填 ${selectedFields.length} 个字段。`);
    setTimeout(() => setSuccessMessage(null), 2000);
  };

  return (
    <>
      <motion.div
        {...fadeIn(0, reducedMotion)}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {selectedType ? (
          <div className="page-hero mb-4 !rounded-[16px]">
            <div className="page-hero__row">
              <div className="page-hero__left">
                <div className="page-hero__icon">
                  <FileText size={18} strokeWidth={1.8} />
                </div>
                <div className="min-w-0">
                  <div className="page-hero__title">
                    {selectedMeta?.label}
                  </div>
                  <p className="page-hero__sub">
                    {selectedMeta?.description}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <ImportAutofillButton
                  disabled={!isReadyType}
                  onClick={() => setShowImportDialog(true)}
                />
                <button type="button" onClick={() => setShowAnnouncementDialog(true)} disabled={!isReadyType} className="neu-btn-soft">
                  <Megaphone size={14} />公告
                </button>
                <button type="button" onClick={() => setShowNotificationDialog(true)} disabled={!isReadyType} className="neu-btn-soft">
                  <Mail size={14} />通知书
                </button>
                <button type="button" onClick={() => void handleClearCurrent()} disabled={clearing} className="neu-btn-soft is-danger">
                  <Eraser size={14} />{clearing ? "清除中..." : "一键清除"}
                </button>
                <button type="button" onClick={() => void handleSaveCurrent()} disabled={savingHistory} className="neu-btn-soft">
                  <Save size={14} />{savingHistory ? "保存中..." : "保存当前"}
                </button>
                <button type="button" onClick={() => setShowHistoryDialog(true)} className="neu-btn-soft">
                  <History size={14} />历史记录
                </button>
                <button type="button" onClick={handleExportClick} disabled={exporting || selectedMeta?.availability !== "ready"} className="neu-btn-soft is-primary">
                  <FileDown size={14} />{exporting ? "导出中..." : "导出采购文件"}
                </button>
              </div>
            </div>

            <div className="mt-3 pt-2" style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.12)" }}>
              <TenderTypeSwitcher
                options={TENDER_DOCUMENT_TYPES}
                selectedType={selectedType}
                onSelect={handleSelectType}
              />
            </div>
          </div>
        ) : null}
        {selectedMeta ? (<TenderWriteWorkspace
            documentType={selectedType as ReadyTenderDocumentType}
            draft={currentDraft}
            sections={currentSections}
            selectedMeta={selectedMeta}
            activeSectionKey={activeSectionKey}
            onSectionSelect={setActiveSectionKey}
            onChange={updateDraft}
            onTableChange={updateDraftTable}
            onScoringItemsChange={updateDraftScoringItems}
            sectionGate={sectionGate}
            scoringMount={isScoringRequiredType(selectedType) ? { kind: 'local' } : undefined}
          />) : (
            <div className="flex flex-1 items-center justify-center wb-panel">
              <div className="flex flex-col items-center gap-3">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgba(96,139,239,0.3)] border-t-[rgba(96,139,239,1)]" />
                <span className="text-sm text-[color:var(--muted-foreground)]">正在加载...</span>
              </div>
            </div>
          )}
      </motion.div>

      {selectedType && selectedMeta ? (
        <TenderHistoryDialog
          isOpen={showHistoryDialog}
          documentType={selectedType}
          onApply={handleApplyHistory}
          onClose={() => setShowHistoryDialog(false)}
        />
      ) : null}

      {selectedType && selectedMeta ? (
        <TenderExportFormatDialog
          open={showExportFormat}
          busy={exporting}
          onClose={() => setShowExportFormat(false)}
          onConfirm={(format) => {
            setShowExportFormat(false);
            void handleExport(format);
          }}
        />
      ) : null}

      <LoginErrorDialog
        title="操作失败"
        isOpen={Boolean(errorMessage)}
        message={errorMessage ?? ""}
        onClose={() => setErrorMessage(null)}
      />

      {showImportDialog && (
        <ImportAutofillDialog
          documentType={selectedType as ReadyTenderDocumentType}
          onConfirm={handleImportConfirm}
          onClose={() => setShowImportDialog(false)}
        />
      )}

      {showAnnouncementDialog && selectedType && isReadyType && selectedMeta && (
        <AnnouncementDialog
          isOpen={showAnnouncementDialog}
          tenderType={selectedType as ReadyTenderDocumentType}
          tenderDraft={currentDraft}
          selectedMeta={selectedMeta}
          onClose={() => setShowAnnouncementDialog(false)}
        />
      )}

      {showNotificationDialog && selectedType && isReadyType && (
        <NotificationHubDialog
          isOpen={showNotificationDialog}
          tenderType={selectedType as ReadyTenderDocumentType}
          tenderDraft={currentDraft}
          onClose={() => setShowNotificationDialog(false)}
        />
      )}

      {successMessage && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 animate-fade-in">
          <div className="rounded-[10px] border border-[color-mix(in_oklch,var(--success)_28%,transparent)] bg-[var(--success)] px-5 py-3 text-sm font-medium text-white shadow-[0_12px_28px_rgba(0,0,0,0.12)]">
            {successMessage}
          </div>
        </div>
      )}
    </>
  );
}
