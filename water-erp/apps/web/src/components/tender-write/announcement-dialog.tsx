"use client";

import { Fragment, useEffect, useMemo, useRef, useState, useCallback } from "react";
import { toast } from "sonner";
import { validateFileSize } from "@/lib/upload-rules";
import { handleListFormatPaste } from "@/lib/paste-list-format";
import { FileDown, FileSearch, ListChecks, Plus, Trash2, ScrollText, FileCheck, Ban, Sparkles, Loader2, Trophy } from "lucide-react";
import type { ProjectManagementItem } from "@/lib/types/project-management";

const CATEGORY_ICONS: Record<string, typeof ScrollText> = {
  procurement_document: ScrollText,
  winning_bid: FileCheck,
  failed_bid: Ban,
};
import { Modal } from "@/components/workbench";
import { NeuSelect } from "@/components/workbench/neu-select";
import type {
  AnnouncementCategory,
  AnnouncementDraft,
  AnnouncementFieldConfig,
  AnnouncementFieldKey,
} from "@/lib/types/announcement";
import {
  ANNOUNCEMENT_CATEGORIES,
  ANNOUNCEMENT_AVAILABILITY,
} from "@/lib/types/announcement";
import type {
  ReadyTenderDraft,
  ReadyTenderDocumentType,
  TenderDocumentTypeMeta,
  TenderFieldKey,
} from "@/lib/types/tender-write";
import {
  getAnnouncementLabel,
  getAnnouncementFields,
  createEmptyAnnouncementDraft,
  applyAutoFill,
  ANNOUNCEMENT_AUTO_FILL,
  numberToChineseAmount,
} from '@/lib/tender-write/announcement-templates';
import { AnnouncementPreviewDocument } from "./announcement-preview-document";
import { TenderFieldActions } from "./tender-field-actions";
import { TenderFieldSampleDialog } from "./tender-field-sample-drawer";
import { PurchaserPickerDialog } from "./purchaser-picker-dialog";
import { CompanyEntryPickerDialog } from "./company-entry-picker-dialog";
import { OpeningLocationInput } from "@/components/opening-location-input";
import { createFieldSample, generateFieldContent } from "@/lib/api/tender-sample";
import { fetchCurrentUser } from "@/lib/api/auth";
import { getCompanyInfoOnce, type CompanyInfo } from "@/lib/api/company-info";
import { exportAnnouncementDocument, importWinningBidFromPdf } from "@/lib/api/announcement";
import { ImportAutofillButton } from "./import-autofill-button";
import { ImportAutofillDialog } from "./import-autofill-dialog";
import type { ImportAutofillFieldResult } from "@/lib/types/tender-write-import";
import { localDateInputValue, localTimeInputValue } from "@/lib/local-date";
import { checkSupplierChange, pmiBudgetDisplay, fetchPmBidProjectRefs } from "@/lib/api/project-management";
import { getBidProjectDetail } from "@/lib/api/bid";
import { getSupplierList } from "@/lib/api/supplier";
import { confirmDialog } from "@/components/catalog/confirm-dialog";
import { tenderDraftStorageKey } from "@/lib/tender-write/storage";
import { DatetimeInput } from "@/components/workbench/datetime-input";
import { userFacingMessage } from '@water-erp/client';

function downloadBlobFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function saveFileWithPicker(
  blob: Blob,
  suggestedName: string,
): Promise<boolean> {
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: "Word Document",
            accept: {
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
                [".docx"],
            },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return false;
      downloadBlobFile(blob, suggestedName);
      return true;
    }
  }
  downloadBlobFile(blob, suggestedName);
  return true;
}

// Fields that should not show favorite/sample/AI actions (dates, short fields)
const FIELDS_WITHOUT_ACTIONS: Set<string> = new Set([
  "announcementStart",
  "announcementEnd",
  "bidOpeningTime",
  "signatureDate",
  "procurementTime",
  "announcementDays",
  "maxPriceChinese",
  "scheduleRequirementsType",
  "bidder1Remark",
  "bidder1RemarkType",
  // 开标地点（2026-11-12）：无 AI/样本语义——专属「地点」条目选择按钮（公司信息管理维护）
  "openingLocation",
  // 监督信息（2026-10-09）：无 AI/样本语义
  "supervisionDepartment",
  "supervisionAddress",
  "supervisionContact",
  "supervisionPhone",
]);

/**
 * AI 日期文本 → 表单 input 值（2026-11-03 适配）：AI 常返回「2026年11月21日10时00分」等
 * 中文写法（时/分无冒号、日期时间无分隔），naive new Date() 解析为 NaN 会把原文写进草稿——
 * datetime-local 输入框吃不下非标准值显示为空（预览却可见），观感即"写入预览没写入输入框"。
 * 中文/斜杠/点分隔 + 可选时分一律归一为 YYYY-MM-DD[THH:mm]；解析不动则原样返回（预览可显）。
 */
function normalizeDateLikeToInput(raw: string, cfgType: string): string {
  const pad = (n: string) => n.padStart(2, "0");
  const m = raw.match(
    /(\d{4})\s*[年/\-.]\s*(\d{1,2})\s*[月/\-.]\s*(\d{1,2})\s*[日\sT]*(?:(\d{1,2})\s*[时:：]\s*(\d{1,2})\s*分?)?/,
  );
  if (m) {
    const [, y, mo, d, h, mi] = m;
    const date = `${y}-${pad(mo)}-${pad(d)}`;
    return cfgType === "date" ? date : `${date}T${pad(h ?? "0")}:${pad(mi ?? "0")}`;
  }
  const t = new Date(raw);
  if (!Number.isNaN(t.getTime())) {
    const date = localDateInputValue(t);
    return cfgType === "date" ? date : `${date}T${localTimeInputValue(t)}`;
  }
  return raw;
}

/** Read dynamic bidder entries from the draft record */
function getBidders(draftRecord: Record<string, string>): Array<{ name: string; price: string; winner: boolean }> {
  const count = parseInt(draftRecord.bidderCount || "0", 10);
  const bidders: Array<{ name: string; price: string; winner: boolean }> = [];
  // If bidderCount is set, use it; otherwise fall back to detecting non-empty fields
  const limit = count > 0 ? count : 3;
  for (let i = 1; i <= limit; i++) {
    const name = draftRecord[`bidder${i}Name`] ?? "";
    const price = draftRecord[`bidder${i}Price`] ?? "";
    const winner = draftRecord[`bidder${i}Winner`] === "1";
    bidders.push({ name, price, winner });
  }
  return bidders;
}

/** Dynamic bidder editor for winning_bid announcement */
function BidderEditor({
  draftRecord,
  onChange,
  onImport,
  importing,
  onImportWinners,
  importingWinners,
}: {
  draftRecord: Record<string, string>;
  onChange: (key: string, value: string) => void;
  onImport: () => void;
  importing: boolean;
  /** 从评标结果带入（2026-12-08 多家中标）：winner 集合+名次+报价一键预填，winner 行自动勾「中标」 */
  onImportWinners?: () => void;
  importingWinners?: boolean;
}) {
  const bidders = getBidders(draftRecord);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleRemove = (idx: number) => {
    // Shift all bidders down from idx+1
    const updated = bidders.filter((_, i) => i !== idx);
    // Clear all existing bidder keys first
    for (let i = 1; i <= bidders.length; i++) {
      onChange(`bidder${i}Name`, "");
      onChange(`bidder${i}Price`, "");
      onChange(`bidder${i}Winner`, "");
    }
    // Rewrite with the filtered list
    updated.forEach((b, i) => {
      onChange(`bidder${i + 1}Name`, b.name);
      onChange(`bidder${i + 1}Price`, b.price);
      onChange(`bidder${i + 1}Winner`, b.winner ? "1" : "");
    });
    onChange("bidderCount", String(updated.length));
  };

  const handleAdd = () => {
    const newCount = bidders.length + 1;
    onChange(`bidder${newCount}Name`, "");
    onChange(`bidder${newCount}Price`, "");
    onChange("bidderCount", String(newCount));
  };

  const rankLabels = ["第一名", "第二名", "第三名", "第四名", "第五名", "第六名", "第七名", "第八名", "第九名", "第十名"];
  const discountMode = (draftRecord.bidderPriceMode ?? "") === "discount";
  // 综合评分（2026-12-08 用户裁定三选一）：公示列显示各家评分——值仍存 bidderNPrice 键，
  // 「从评标结果带入」按模式取 totalScore/bidPrice；第六点不写金额
  const scoreMode = (draftRecord.bidderPriceMode ?? "") === "score";

  const commonInputClass =
    "w-full rounded-[14px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-3 py-2.5 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] focus:shadow-[0_0_0_4px_rgba(113,152,242,0.08)] hover:border-[oklch(0.6_0.04_258_/_0.35)]";

  return (
    <div className="neu-card-static !rounded-[16px] px-4 py-3.5">
      {/* 两行布局（2026-12-08 用户裁定）：标题一行；公示列选择器与操作按钮一行 */}
      <div className="flex flex-col gap-2">
        <span className="text-sm font-medium text-[color:var(--foreground)]">
          投标人（{bidders.length}家）
        </span>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* 第五点公示列类型（2026-12-08 用户裁定）：投标报价（元）/折扣比例二选一——
              表头/输入占位/预览/导出四处同口径；折扣值形如 13%、1%，第六点不做大写包裹。
              下拉用 NeuSelect（与「备注」处枚举下拉同款，2026-12-08 用户裁定） */}
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-[color:var(--muted-foreground)]">
            公示列
            <NeuSelect
              value={scoreMode ? "score" : discountMode ? "discount" : "price"}
              onChange={(e) => onChange("bidderPriceMode", e.target.value === "price" ? "" : e.target.value)}
              className="w-[150px]"
              panelMinWidth={160}
              aria-label="公示列"
            >
              <option value="price">投标报价（元）</option>
              <option value="discount">折扣比例</option>
              <option value="score">综合评分</option>
            </NeuSelect>
          </label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onImport}
            disabled={importing}
            className="tender-btn tender-btn--purple disabled:cursor-not-allowed text-xs px-3 py-1.5"
          >
            <span className="tb-icon tb-icon--purple tb-anim-bounce">
              <FileSearch size={12} />
            </span>
            {importing ? "导入中…" : "从审批表导入"}
          </button>
          {/* 从评标结果带入（2026-12-18，spec 2026-12-18-winning-notice-import-winners）：
              激活 2026-12-08 落地即死的 handleImportFromEvaluation——定标标记变更后可一键重取 */}
          <button
            type="button"
            onClick={onImportWinners}
            disabled={importingWinners}
            className="tender-btn text-xs px-3 py-1.5 disabled:cursor-not-allowed"
          >
            <ListChecks size={12} />
            {importingWinners ? "带入中…" : "从评标结果带入"}
          </button>
          <button
            type="button"
            onClick={handleAdd}
            className="tender-btn text-xs px-3 py-1.5"
          >
            <Plus size={12} />
            添加
          </button>
        </div>
        </div>
      </div>

      <div className="mt-3 grid gap-2">
        {bidders.map((bidder, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <span className="shrink-0 w-14 text-xs font-medium text-[color:var(--muted-foreground)]">
              {rankLabels[idx] ?? `第${idx + 1}名`}
            </span>
            <input
              type="text"
              value={bidder.name}
              onChange={(e) => onChange(`bidder${idx + 1}Name`, e.target.value)}
              placeholder="投标人名称"
              className={commonInputClass}
            />
            <input
              type="text"
              value={bidder.price}
              onChange={(e) => onChange(`bidder${idx + 1}Price`, e.target.value)}
              placeholder={scoreMode ? "综合评分（如 92.5）" : discountMode ? "折扣比例（如 13%）" : "投标报价（元）"}
              className={`${commonInputClass} w-36`}
            />
            {/* 中标标记（2026-12-08 多家中标）：第六点以勾选行集合生成（无勾选回退第一名）。
                这句话写在页面上（列表下方），不只放在悬浮提示里——触屏与键盘用户看不到悬浮提示 */}
            <label className="flex shrink-0 cursor-pointer items-center gap-1 text-xs text-[color:var(--muted-foreground)]">
              <input
                type="checkbox"
                className="neu-checkbox"
                checked={bidder.winner}
                onChange={(e) => onChange(`bidder${idx + 1}Winner`, e.target.checked ? "1" : "")}
              />
              中标
            </label>
            <button
              type="button"
              onClick={() => handleRemove(idx)}
              className="neu-btn-xs is-danger"
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
        {bidders.length > 0 && (
          <p className="text-xs text-[color:var(--muted-foreground)]">
            勾选「中标」的行即第六点的中标人（多家并列可勾多行；没有勾选时按第一名）。
          </p>
        )}
        {bidders.length === 0 && (
          <div className="py-4 text-center text-xs text-[color:var(--muted-foreground)]">
            暂无投标人，点击「从审批表导入」「从评标结果带入」或「添加」
          </div>
        )}
      </div>
    </div>
  );
}

/** 有值判定（字段编辑器/进度条共用）：文本字段只看非空；
 *  date/datetime-local 字段需校验格式（否则 input 显示空白却标记"已填写"） */
function announcementFieldHasValue(
  field: AnnouncementFieldConfig,
  value: string,
): boolean {
  const v = value.trim();
  if (!v) return false;
  if (field.type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (field.type === 'datetime-local' || field.type === 'datetime-range') return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v);
  return true;
}


/** 供应商资格条件及采购文件获取保底骨架（2026-11-12 用户裁定二轮；2026-12-14 文书裁定去「报名」、
 * 「确认投标意向」改「确认拟参与」）：严格分行——参与方式行 +
 * 资格条件基本项 1-4 固定；第 5 项项目特定条件与第 6 项联合体立场由 AI 生成补全 */
const REGISTRATION_METHOD_FIXED = [
  "参与方式：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目、确认拟参与和文件投递。",
  "资格条件：1.持有有效营业执照或事业单位法人证书；",
  "2.未被“国家企业信用信息公示系统”列入严重违法失信名单；",
  "3.未被“信用中国”网站列入严重失信名单；",
  "4.符合法律、行政法规规定的其他条件；",
].join("\n");

// 「公示期限（采购文件获取时间）」显示名还原为「公示期限」（2026-11-20 用户裁定：
// 采购文件获取时间概念整体退役，公示期限改「发布时+N 天」快捷件填写，不再挂获取窗口语义）。

/** datetime-local 字段的展示值兼容层（2026-09-21 公示期限（止）统一 datetime 后）：
 *  存量草稿/缓存/.docx 解析可能是旧「公告截止时间」的 date-only 值（YYYY-MM-DD），
 *  datetime-local input 收到会判非法显空——渲染时补 23:59 升级（当日截止惯例，
 *  与向导 announcementEndDate 自愈同口径）。用户一经编辑，onChange 即写回完整值 */
function displayValueForField(field: AnnouncementFieldConfig, value: string): string {
  if ((field.type === 'datetime-local' || field.type === 'datetime-range') && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return `${value.trim()}T23:59`;
  }
  return value;
}

/** 公示期快捷件适用类别（2026-11-13 用户裁定；2026-11-20 扩类）：中标/流标/变更三类公告
 *  的公示起止必填、起可一键「发布时」、止可按天数下拉推算——快捷件只是赋值器，落点一律
 *  具体时间点（datetime 落库与展示，不存「N 天」文字）。2026-11-20 用户裁定：采购文件公告
 *  （procurement_document）引入同款设计（「采购文件获取时间」概念退役，公示期限=发布起+N 天，
 *  供应商在公示期间下载采购文件）。 */
const PUBLICITY_QUICK_CATEGORIES = new Set<string>(["winning_bid", "failed_bid", "change_notice", "procurement_document", "addendum"]);
/** 止点快捷天数选项（用户钦定清单） */
const PUBLICITY_QUICK_DAYS = [1, 2, 3, 4, 5, 10, 20];
/** 「发布时」模式标记键（2026-11-13 用户二轮裁定）：值为 '1' 表示起点以**实际发布时刻**
 *  为准——按钮点击时先填当前时刻作演示值，确认发布（或预览）时由向导按真实发布时刻
 *  （定时发布=定时时刻）重算起止并回填；手填起点即自动退出该模式。 */
const PUBLISH_AT_START_KEY = "announcementStartAtPublish";

/** 当前时刻 → datetime-local 值（YYYY-MM-DDTHH:MM） */
function nowLocalIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 起点值 + N 天 → datetime-local 值（同刻顺延 N*24h；起点非法返回 ''） */
function plusDaysIso(startIso: string, days: number): string {
  const t = new Date(startIso).getTime();
  if (Number.isNaN(t)) return "";
  const d = new Date(t + days * 86400000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function AnnouncementFieldEditor({
  field,
  value,
  draftRecord,
  onChange,
  onFieldFocus,
  category,
  favoriteStates,
  generatingStates,
  onFavoriteToggle,
  onSampleOpen,
  onAiGenerate,
  onContactOpen,
  onSupervisorOpen,
  onPlaceOpen,
  onSupplierCheck,
  supplierChecking,
}: {
  field: AnnouncementFieldConfig;
  value: string;
  draftRecord: Record<string, string>;
  onChange: (key: AnnouncementFieldKey, value: string) => void;
  /** 当前公告类别（2026-11-13）：公示期快捷件仅对中标/流标/变更三类启用 */
  category?: AnnouncementCategory | null;
  onFieldFocus?: (fieldKey: AnnouncementFieldKey) => void;
  favoriteStates: Record<string, boolean>;
  generatingStates: Record<string, boolean>;
  onFavoriteToggle: (fieldKey: AnnouncementFieldKey, value: string) => void;
  onSampleOpen: (fieldKey: AnnouncementFieldKey, fieldLabel: string) => void;
  onAiGenerate: (fieldKey: AnnouncementFieldKey, fieldLabel: string, value: string, aiPrompt?: string) => void;
  onContactOpen?: () => void;
  /** 打开公司维护的开标地点条目选择器（开标地点字段专属，2026-11-12） */
  onPlaceOpen?: () => void;
  /** 监督人字段（supervisionContact）专属：打开监督举报条目选择（2026-10-09 联系人多选 → 2026-10-13 改条目整块填四字段） */
  onSupervisorOpen?: () => void;
  /** 拟定供应商名称专属：核对采购文件中供应商是否已更换（替代 AI 内容优化） */
  onSupplierCheck?: () => void;
  supplierChecking?: boolean;
}) {
  const hasValue = announcementFieldHasValue(field, displayValueForField(field, value));
  const shownValue = hasValue ? displayValueForField(field, value) : value;
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const hideActions = FIELDS_WITHOUT_ACTIONS.has(field.key);
  const isContactField = field.key === "contactName";
  const isSupervisionContactField = field.key === "supervisionContact";
  const isPlaceField = field.key === "openingLocation";

  // Composite field state
  const compositeConfig = field.composite;
  const compositeType = compositeConfig
    ? (draftRecord[compositeConfig.typeKey] || "")
    : null;

  const commonInputClass =
    "w-full rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] focus:shadow-[0_0_0_4px_rgba(113,152,242,0.08)] hover:border-[oklch(0.6_0.04_258_/_0.35)]";

  useEffect(() => {
    if (textareaRef.current) {
      const el = textareaRef.current;
      el.style.height = "auto";
      el.style.height = Math.max(120, el.scrollHeight) + "px";
    }
  }, [value]);

  return (
    <div
      className={[
        "border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5",
        hasValue ? "" : "",
      ].join(" ")}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-[color:var(--foreground)]">
          {field.label}
        </span>
        <div className="flex items-center gap-2">
          {/* 监督人按钮豁免（2026-10-16）：supervisionContact 虽在 FIELDS_WITHOUT_ACTIONS
              （无 AI/样本语义），但「监督人」条目选择按钮须与采购文件编写（tender-section-editor）
              同款——那边按钮不受 hideActions 闸门影响恒显示，此处外层闸门曾把整个组件一起藏掉。 */}
          {(!hideActions || isSupervisionContactField || isPlaceField) && (
            <TenderFieldActions
              fieldKey={field.key as TenderFieldKey}
              currentValue={value}
              isFavorite={favoriteStates[field.key] ?? false}
              isGenerating={generatingStates[field.key] ?? false}
              isContactField={isContactField}
              onSampleOpen={() => onSampleOpen(field.key, field.label)}
              onFavoriteToggle={() => onFavoriteToggle(field.key, value)}
              onAiGenerate={() => onAiGenerate(field.key, field.label, value, field.aiPrompt)}
              onContactOpen={onContactOpen}
              isSupervisionContactField={isSupervisionContactField}
              isPlaceField={isPlaceField}
              onPlaceOpen={onPlaceOpen}
              onSupervisorOpen={onSupervisorOpen}
              aiOverride={field.key === 'supplierName' && onSupplierCheck ? {
                title: '核对供应商：重新解析采购文件，检查拟定供应商是否已更换',
                label: '核对供应商',
                onClick: onSupplierCheck,
                busy: supplierChecking,
              } : undefined}
            />
          )}
          <span
            className={[
              "rounded-[5px] px-2 py-0.5 text-[10px] font-semibold",
              hasValue
                ? "bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[color:var(--success)]"
                : "bg-[color-mix(in_oklch,var(--danger)_10%,transparent)] text-[color:var(--danger)]",
            ].join(" ")}
          >
            {hasValue ? "已填写" : "待补充"}
          </span>
        </div>
      </div>

      {field.select ? (
        /* 枚举下拉（2026-12-04 用户裁定：弹层出现在选择器下方、不覆盖选择器）：macOS 原生
           select 弹层与选中项对齐绘制会盖住触发框——换 NeuSelect（API 镜像原生 select，
           onChange 收 {target:{value}} 假事件，受控绑定零改动）；空值占位走 placeholder */
        <div className="mt-2">
          <NeuSelect
            value={value}
            onChange={(e) => onChange(field.key, e.target.value)}
            className="w-full"
            placeholder="请选择"
            aria-label={field.label}
          >
            {field.select.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </NeuSelect>
        </div>
      ) : field.composite ? (
        /* Composite field: type selector + conditional input */
        <div className="mt-2">
          {/* Type toggle buttons */}
          <div className="flex gap-1.5 mb-2">
            {field.composite.typeOptions.map((opt) => {
              const isActive = compositeType === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChange(field.composite!.typeKey as AnnouncementFieldKey, opt.value);
                    // When switching to text mode, auto-fill "另行通知" if empty
                    if (opt.value === "text" && !value.trim()) {
                      onChange(field.key, "另行通知");
                    }
                  }}
                  className={[
                    "rounded-[12px] px-3 py-1.5 text-xs font-medium transition-all duration-200",
                    isActive
                      ? "bg-[rgba(107,149,240,0.16)] text-[rgba(75,110,200,1)]"
                      : "bg-[oklch(1_0_0_/_0.4)] text-[color:var(--muted-foreground)] hover:bg-[oklch(1_0_0_/_0.6)]",
                  ].join(" ")}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Conditional input based on selected type */}
          {compositeType === "datetime" ? (
            <DatetimeInput
              value={shownValue}
              onChange={(v) => onChange(field.key, v)}
              className={commonInputClass}
            />
          ) : (
            <input
              ref={textInputRef}
              type="text"
              value={value}
              onChange={(e) => onChange(field.key, e.target.value)}
              onFocus={() => onFieldFocus?.(field.key)}
              onKeyDown={(e) => {
                // Tab auto-fills "另行通知" when input is empty
                if (e.key === "Tab" && !e.shiftKey && !value.trim()) {
                  e.preventDefault();
                  onChange(field.key, "另行通知");
                  // Move focus to next focusable element
                  const form = textInputRef.current?.form;
                  if (form && textInputRef.current) {
                    const elements = Array.from(form.elements) as HTMLElement[];
                    const currentIdx = elements.indexOf(textInputRef.current);
                    for (let i = currentIdx + 1; i < elements.length; i++) {
                      const el = elements[i];
                      if (el instanceof HTMLElement && el.tabIndex >= 0 && !el.hasAttribute("disabled")) {
                        el.focus();
                        break;
                      }
                    }
                  }
                }
              }}
              placeholder={field.placeholder}
              className={commonInputClass}
            />
          )}
        </div>
      ) : field.multiline ? (
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(field.key, e.target.value)}
          onFocus={() => onFieldFocus?.(field.key)}
          onPaste={(e) => handleListFormatPaste(e, (next) => onChange(field.key, next))}
          placeholder={field.placeholder}
          className={`${commonInputClass} mt-2 min-h-[120px] resize-none`}
        />
      ) : field.type === "datetime-range" ? (
        /* 公示期限（2026-10-21 用户口径）：起/止两个时间选择器同一行形成时间段；起存
            field.key、止存 rangeEndKey，均 ISO（date-only 存量显示时补 23:59 同口径）。
            快捷件（2026-11-13 用户裁定；2026-11-20 扩至采购公告）：起「发布时」一键填当前
            时刻、止「+N天」下拉按起点推算——赋值落进 datetime 输入即具体时间点（非文字
            语义），赋值后仍可手改；起点为空时天数下拉禁用（无基线可推）。 */
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <DatetimeInput
            title={`${field.label}（起）`}
            value={shownValue}
            onChange={(v) => {
              onChange(field.key, v);
              // 手填起点即退出「发布时」模式（自动改值不改模式语义，2026-11-13）
              if (draftRecord[PUBLISH_AT_START_KEY] === "1") {
                onChange(PUBLISH_AT_START_KEY as AnnouncementFieldKey, "");
              }
            }}
            className={`${commonInputClass} !w-auto min-w-0 flex-1`}
          />
          {field.key === "announcementStart" && category != null && PUBLICITY_QUICK_CATEGORIES.has(category) && (() => {
            const atPublish = draftRecord[PUBLISH_AT_START_KEY] === "1";
            return (
              <button
                type="button"
                onClick={() => {
                  if (atPublish) {
                    // 再点一次=退出该模式：清标记（起止保留演示值，可继续手改）
                    onChange(PUBLISH_AT_START_KEY as AnnouncementFieldKey, "");
                  } else {
                    // 进入「发布时」模式：先填当前时刻作演示值——确认发布时以实际发布
                    // 时刻重算覆盖（定时发布=定时时刻），发布后回填真实值（2026-11-13 二轮裁定）
                    onChange(PUBLISH_AT_START_KEY as AnnouncementFieldKey, "1");
                    onChange(field.key, nowLocalIso());
                  }
                }}
                aria-pressed={atPublish}
                className={[
                  'shrink-0 rounded-[10px] border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                  atPublish
                    ? 'border-[rgba(107,149,240,0.55)] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[rgba(76,111,189,1)]'
                    : 'border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.45)] text-[rgba(76,111,189,1)] hover:border-[rgba(107,149,240,0.4)] hover:bg-[oklch(1_0_0_/_0.75)]',
                ].join(' ')}
                title={atPublish ? '已锁定：以实际发布时刻为起点（点击退出）' : '起点以实际发布时刻为准——点击发布后按真实时刻重算回填'}
              >
                {atPublish ? "发布时 ✓" : "发布时"}
              </button>
            );
          })()}
          <span className="shrink-0 text-xs font-semibold text-[color:var(--muted-foreground)]">至</span>
          <DatetimeInput
            title={`${field.label}（止）`}
            value={(() => {
              const endRaw = (field.rangeEndKey ? draftRecord[field.rangeEndKey] : '').trim();
              return /^\d{4}-\d{2}-\d{2}$/.test(endRaw) ? `${endRaw}T23:59` : endRaw;
            })()}
            onChange={(v) => field.rangeEndKey && onChange(field.rangeEndKey, v)}
            className={`${commonInputClass} !w-auto min-w-0 flex-1`}
          />
          {field.key === "announcementStart" && category != null && PUBLICITY_QUICK_CATEGORIES.has(category) && field.rangeEndKey && (() => {
            const startVal = (draftRecord[field.key] ?? '').trim();
            const base = /^\d{4}-\d{2}-\d{2}/.test(startVal) ? `${startVal.length <= 10 ? `${startVal}T00:00` : startVal}` : '';
            // 选中值按当前起止推导（2026-12-21 用户裁定「选择后按钮要显示所选天数」）：
            // 止点日期 − 起点日期 恰为快捷档位之一 → 按钮显示「+N天」；手改任一侧使间隔
            // 不再落在档位上即回到「+N天」占位——赋值器语义不变，选中态不另存 state（起止即唯一事实源）
            const endVal = (field.rangeEndKey ? draftRecord[field.rangeEndKey] : '').trim();
            const selectedDays = (() => {
              if (!base || !/^\d{4}-\d{2}-\d{2}/.test(endVal)) return '';
              const diffDays = Math.round(
                (new Date(endVal.slice(0, 10)).getTime() - new Date(base.slice(0, 10)).getTime()) / 86400000,
              );
              return PUBLICITY_QUICK_DAYS.includes(diffDays) ? String(diffDays) : '';
            })();
            return (
              <select
                aria-label="公示期天数快捷选择"
                value={selectedDays}
                disabled={!base}
                title={base ? `按起点推算止点（起点 + N 天）` : '请先填写公示期（起）'}
                onChange={(e) => {
                  const days = Number(e.target.value);
                  if (!days || !base) return;
                  onChange(field.rangeEndKey!, plusDaysIso(base, days));
                }}
                className="shrink-0 cursor-pointer rounded-[10px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.45)] px-2 py-1.5 text-xs font-semibold text-[color:var(--foreground)] outline-none transition-colors hover:border-[rgba(107,149,240,0.4)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <option value="">+N天</option>
                {PUBLICITY_QUICK_DAYS.map((n) => (
                  <option key={n} value={n}>{`+${n}天`}</option>
                ))}
              </select>
            );
          })()}
        </div>
      ) : field.type === "date" ? (
        <input
          ref={dateInputRef}
          type="date"
          value={value}
          onChange={(e) => onChange(field.key, e.target.value)}
          onFocus={() => onFieldFocus?.(field.key)}
          className={`${commonInputClass} mt-2`}
        />
      ) : isPlaceField ? (
        /* 开标地点（2026-12-29 监控地点联动）：换成识别输入——精确命中内置监控地点出「视频监控」红标、
           相似出「采用」、空值出候选；「选择地点」按钮（上方 TenderFieldActions）与受控 value/onChange 不变。
           纵向间距放在外层（原输入框的 mt-2），徽标才能与输入框垂直居中 */
        <div className="mt-2">
          <OpeningLocationInput
            value={shownValue}
            onChange={(v) => onChange(field.key, v)}
            onFocus={() => onFieldFocus?.(field.key)}
            placeholder={field.placeholder}
            className={commonInputClass}
          />
        </div>
      ) : (
        <input
          type={field.type ?? "text"}
          value={shownValue}
          onChange={(e) => onChange(field.key, e.target.value)}
          onFocus={() => onFieldFocus?.(field.key)}
          placeholder={field.placeholder}
          className={`${commonInputClass} mt-2`}
        />
      )}
    </div>
  );
}

export function AnnouncementDialog({
  isOpen,
  tenderType,
  tenderDraft,
  selectedMeta,
  onClose,
  embedded = false,
  initialCategory = null,
  initialDraft = null,
  onDraftChange,
  hiddenFields = [],
  project = null,
}: {
  isOpen: boolean;
  tenderType: ReadyTenderDocumentType;
  tenderDraft: ReadyTenderDraft;
  selectedMeta: TenderDocumentTypeMeta;
  onClose: () => void;
  embedded?: boolean;
  initialCategory?: AnnouncementCategory | null;
  initialDraft?: AnnouncementDraft | null;
  onDraftChange?: (draft: AnnouncementDraft, category: AnnouncementCategory) => void;
  /** 渲染时隐藏的字段 key（如 wizard 把某些字段移到发布配置单独编辑） */
  hiddenFields?: string[];
  /** 项目数据（供"智能填入"直接取值，非 AI 生成） */
  project?: ProjectManagementItem | null;
}) {
  const [step, setStep] = useState<"select_category" | "edit">("select_category");
  const [category, setCategory] = useState<AnnouncementCategory | null>(null);
  const [draft, setDraft] = useState<AnnouncementDraft | null>(null);
  const [exporting, setExporting] = useState(false);
  // 导入识别（2026-11-03）：上传资料按当前公告类型字段表识别 → 逐字段确认回填
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [focusedFieldKey, setFocusedFieldKey] =
    useState<AnnouncementFieldKey | null>(null);
  const [favoriteStates, setFavoriteStates] = useState<Record<string, boolean>>({});
  const [generatingStates, setGeneratingStates] = useState<Record<string, boolean>>({});
  const [sampleDrawerState, setSampleDrawerState] = useState<{
    isOpen: boolean;
    fieldKey: AnnouncementFieldKey;
    fieldLabel: string;
  } | null>(null);
  const [contactPickerOpen, setContactPickerOpen] = useState(false);
  // 监督人多选（2026-10-09）：公告监督块「联系人」行从本公司联系人多选
  const [supervisorPickerOpen, setSupervisorPickerOpen] = useState(false);
  // 开标地点条目选择（2026-11-12 与采购文件编写同款）：公司信息管理维护的地点条目单选
  const [placePickerOpen, setPlacePickerOpen] = useState(false);
  // 当前用户公司名（预览公司名与监督部门默认值用）——取不到时预览按平台主公司口径展示
  const [companyName, setCompanyName] = useState<string | null>(null);
  // 本公司维护信息（2026-10-10 联动）：监督块与采购人联系方式空缺时预填
  const [companyInfo, setCompanyInfo] = useState<CompanyInfo | null>(null);
  useEffect(() => {
    let alive = true;
    fetchCurrentUser()
      .then((u) => {
        if (alive) setCompanyName(u.company?.trim() || null);
      })
      .catch(() => {
        /* 取不到不影响编写——预览回退平台主公司口径 */
      });
    void getCompanyInfoOnce().then((ci) => {
      if (alive) setCompanyInfo(ci);
    });
    return () => {
      alive = false;
    };
  }, []);
  const [aiError, setAiError] = useState<string | null>(null);
  const [importingBidders, setImportingBidders] = useState(false);
  // 从评标结果带入（2026-12-08 多家中标）：winner 集合预填进行中
  const [importingFromEval, setImportingFromEval] = useState(false);
  const [biddersUpPct, setBiddersUpPct] = useState(0); // 定标审批表导入上传字节进度（2026-11-06）

  // Reset state when dialog opens with a new tender type
  /* eslint-disable react-hooks/set-state-in-effect -- modal/dialog form reset is intentional */
  const initRef = useRef(false);
  useEffect(() => {
    if (!isOpen) { initRef.current = false; return; }
    if (initRef.current) return;
    initRef.current = true;
    if (embedded && initialCategory && initialDraft) {
      setStep("edit");
      setCategory(initialCategory);
      setDraft(initialDraft);
      setErrorMessage(null);
      setSuccessMessage(null);
      setFavoriteStates({});
      setGeneratingStates({});
      setSampleDrawerState(null);
      setAiError(null);
      return;
    }
    setStep("select_category");
    setCategory(null);
    setDraft(null);
    setErrorMessage(null);
    setSuccessMessage(null);
    setFavoriteStates({});
    setGeneratingStates({});
    setSampleDrawerState(null);
    setAiError(null);
  }, [isOpen, embedded, initialCategory, initialDraft]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // 拟定供应商核对可能转后台、晚几分钟才回来（2026-11-25）：核对期间字段还能改，回来时按当前的值比对；
  // 弹窗关掉后（卸载——独立弹窗与向导第 1 步都是卸载）不再弹确认框、不再写字段、不再提示
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const draftRef = useRef(draft);
  useEffect(() => { draftRef.current = draft; }, [draft]);

  const fields = useMemo(() => {
    if (!tenderType || !category) return [];
    return getAnnouncementFields(tenderType, category);
  }, [tenderType, category]);

  // ★ 进入公告填写即直接带入（免手动「智能填入」，与采购文件编写的进入预填对齐）：工期及进度
  // 要求 ← 采购文件商务/提交成果要求 → 项目采购活动时间安排；供应商资格条件及采购文件获取 ← 项目供应商资格
  // 要求 + 采购文件需提供资料/特定资格要求。只填空缺不覆盖；无 patch 不再触发，不会循环。
  /* eslint-disable react-hooks/set-state-in-effect -- 进入表单的一次性预填 */
  useEffect(() => {
    if (!isOpen || !draft || !project) return;
    const rec = draft as Record<string, string>;
    const tenderRecord = (tenderDraft ?? {}) as Record<string, string>;
    const patch: Record<string, string> = {};
    const wanted = (key: string) =>
      fields.some((f) => f.key === key) && !rec[key]?.trim() && !patch[key]?.trim();

    // 工期及进度要求（2026-11-16 用户裁定二轮）：初始进入即 AI 按项目生成（源值优先），
    // 选「有」时内容已在——直接加载，不等选择后才生成
    if (wanted('scheduleRequirements')) {
      const schedule =
        tenderRecord.businessRequirements?.trim()
        || tenderRecord.submissionRequirements?.trim()
        || project.activitySchedule?.trim();
      if (schedule) {
        patch.scheduleRequirements = schedule;
        if (!rec.scheduleRequirementsType) patch.scheduleRequirementsType = 'have';
      } else if (!scheduleAiFiredRef.current) {
        scheduleAiFiredRef.current = true;
        const f = fields.find((x) => x.key === 'scheduleRequirements');
        void handleAiGenerate('scheduleRequirements', '工期及进度要求', '', f?.aiPrompt);
      }
    }
    if (wanted('registrationMethod')) {
      // 2026-11-12 用户裁定：参与方式固定为供应商门户句（同步保底写入）；资格条件不再直取
      // 字段拼装，由 AI 综合项目基本信息+采购文件生成（见下方自动触发 effect）
      patch.registrationMethod = REGISTRATION_METHOD_FIXED;
    }
    if (Object.keys(patch).length > 0) {
      setDraft((prev) => (prev ? ({ ...prev, ...patch } as AnnouncementDraft) : prev));
    }
  }, [isOpen, draft, fields, project, tenderDraft]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ★ 公司信息联动（2026-10-10）：监督块与「联系方式」块的空缺字段预填本公司维护值
  // （公司信息管理页维护），只填空缺不覆盖已填内容——采购文件侧带入的值优先级更高，
  // 用户手动修改后不再触发。填完即静默，不产生额外 patch 循环。
  /* eslint-disable react-hooks/set-state-in-effect -- 空缺字段一次性预填 */
  useEffect(() => {
    if (!isOpen || !draft || !companyInfo) return;
    const rec = draft as Record<string, string>;
    const patch: Record<string, string> = {};
    const wanted = (key: string) =>
      fields.some((f) => f.key === key) && !rec[key]?.trim() && !patch[key]?.trim();

    // 开标地点（2026-11-12 用户裁定改输入）：公司维护值（公司信息管理·开标地点）预填，
    // 未维护留空由用户手填——导出/预览不再锁死模板默认串
    if (wanted('openingLocation') && companyInfo.bidOpeningAddress) {
      patch.openingLocation = companyInfo.bidOpeningAddress;
    }
    if (wanted('supervisionDepartment') && companyInfo.supervisionDept) {
      patch.supervisionDepartment = companyInfo.supervisionDept;
    }
    if (wanted('supervisionAddress') && companyInfo.supervisionAddress) {
      patch.supervisionAddress = companyInfo.supervisionAddress;
    }
    if (wanted('supervisionContact') && companyInfo.supervisionContact) {
      patch.supervisionContact = companyInfo.supervisionContact;
    }
    if (wanted('supervisionPhone') && companyInfo.supervisionPhone) {
      patch.supervisionPhone = companyInfo.supervisionPhone;
    }
    if (wanted('contactName') && companyInfo.purchaserContact) {
      patch.contactName = companyInfo.purchaserContact;
    }
    if (wanted('contactPhone') && companyInfo.purchaserPhone) {
      patch.contactPhone = companyInfo.purchaserPhone;
    }
    if (wanted('contactEmail') && companyInfo.purchaserEmail) {
      patch.contactEmail = companyInfo.purchaserEmail;
    }
    if (Object.keys(patch).length > 0) {
      setDraft((prev) => (prev ? ({ ...prev, ...patch } as AnnouncementDraft) : prev));
    }
  }, [isOpen, draft, fields, companyInfo]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const dialogTitle = useMemo(() => {
    if (!tenderType || !category) return "公告";
    return getAnnouncementLabel(tenderType, category);
  }, [tenderType, category]);

  const availableCategories = useMemo(() => {
    return ANNOUNCEMENT_AVAILABILITY[tenderType] ?? [];
  }, [tenderType]);

  const handleSelectCategory = (cat: AnnouncementCategory) => {
    setCategory(cat);
    const emptyDraft = createEmptyAnnouncementDraft(tenderType, cat);
    const tenderDraftRecord = tenderDraft as Record<string, string>;
    const filledDraft = applyAutoFill(emptyDraft, tenderDraftRecord, getAnnouncementFields(tenderType, cat));
    setDraft(filledDraft);
    setStep("edit");
    if (embedded && onDraftChange) onDraftChange(filledDraft, cat);
  };

  // Notify parent wizard of any subsequent draft changes (deep-compare to avoid infinite loop)
  const lastNotifiedKey = useRef('');
  useEffect(() => {
    if (embedded && onDraftChange && draft && category) {
      const key = JSON.stringify({ d: draft, c: category });
      if (key !== lastNotifiedKey.current) {
        lastNotifiedKey.current = key;
        onDraftChange(draft, category);
      }
    }
  }, [draft, category, embedded, onDraftChange]);

  // 供应商资格条件及采购文件获取 AI 自动生成（2026-11-12 用户裁定）：预填仅落固定句，条件部分由 AI
  // 综合生成——一次性触发（ref 防重入/防循环：AI 写回再渲染不再触发）
  const registrationAiFiredRef = useRef(false);
  // 工期及进度要求 AI 一次性触发（2026-11-16）：源值皆空才触发，防与预填竞态重复生成
  const scheduleAiFiredRef = useRef(false);
  const registrationField = fields.find((f) => f.key === "registrationMethod");
  useEffect(() => {
    if (step !== "edit" || !draft || registrationAiFiredRef.current) return;
    const cur = (draft as Record<string, string>).registrationMethod?.trim() ?? "";
    if (cur && cur !== REGISTRATION_METHOD_FIXED) return; // 已有完整内容（含用户手编）不覆盖
    registrationAiFiredRef.current = true;
    void handleAiGenerate(
      "registrationMethod",
      "供应商资格条件及采购文件获取",
      cur,
      registrationField?.aiPrompt,
    );
  }, [step, draft, registrationField]);

  const handleFieldChange = (key: AnnouncementFieldKey, value: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = { ...prev, [key]: value } as Record<string, string>;

      // Auto-calculate Chinese uppercase amount when numeric field changes
      if ((key === "maxPriceNumeric" || key === "maxPrice") && value.trim()) {
        next.maxPriceChinese = numberToChineseAmount(value);
      } else if (key === "maxPriceNumeric" || key === "maxPrice") {
        next.maxPriceChinese = "";
      }

      // 工期及进度要求（2026-11-16）：切「有」且内容空 → AI 按项目生成（防重入守卫）
      if (key === "scheduleRequirementsType" && value === "have" && !next.scheduleRequirements?.trim() && !scheduleAiFiredRef.current) {
        scheduleAiFiredRef.current = true;
        const f = fields.find((x) => x.key === 'scheduleRequirements');
        setTimeout(() => void handleAiGenerate('scheduleRequirements', '工期及进度要求', '', f?.aiPrompt), 0);
      }

      // Auto-fill remark when remark type changes to a preset option
      if (key === "bidder1RemarkType" && value !== "手动填入") {
        next.bidder1Remark = value;
      }

      return next as AnnouncementDraft;
    });
  };

  /** 导入识别回填：按当前公告字段配置归一（日期/时间控件转 input 值格式）后逐字段写入 */
  const handleImportConfirm = async (selected: ImportAutofillFieldResult[]) => {
    if (!category || selected.length === 0) { setShowImportDialog(false); return; }
    const cfgByKey = new Map(
      getAnnouncementFields(tenderType, category).map((f) => [f.key as string, f]),
    );
    let filled = 0;
    let contactNameValue = "";
    for (const f of selected) {
      const raw = (f.value ?? "").trim();
      if (!raw) continue;
      const cfg = cfgByKey.get(f.key);
      let v = raw;
      if (cfg?.type === "date" || cfg?.type === "datetime-local" || cfg?.type === "datetime-range") {
        v = normalizeDateLikeToInput(raw, cfg.type);
      }
      handleFieldChange(f.key as AnnouncementFieldKey, v);
      if (f.key === "contactName") contactNameValue = v;
      filled++;
    }
    // 联系人联动（移植采购文件导入确认同款，2026-11-03 查漏）：AI 填了联系人姓名时，
    // 到公司信息管理·采购人条目按姓名匹配，空位自动补电话/邮箱（仅当前为空才补，不覆盖 AI 值）
    if (contactNameValue) {
      try {
        const ci = await getCompanyInfoOnce();
        const contact = ci?.purchasers?.find((p) => p.name === contactNameValue.trim());
        const record = (draft ?? {}) as Record<string, string>;
        if (contact) {
          if (contact.phone && cfgByKey.has("contactPhone") && !record.contactPhone?.trim()) handleFieldChange("contactPhone", contact.phone);
          if (contact.email && cfgByKey.has("contactEmail") && !record.contactEmail?.trim()) handleFieldChange("contactEmail", contact.email);
        }
      } catch {
        // 采购人条目查询尽力而为，失败不阻断回填
      }
    }
    toast.success(`导入识别完成，已回填 ${filled} 个公告字段`);
    setShowImportDialog(false);
  };

  const handleFavoriteToggle = async (fieldKey: AnnouncementFieldKey, currentValue: string) => {
    if (!currentValue.trim()) return;
    const isCurrentlyFavorite = favoriteStates[fieldKey] ?? false;
    try {
      if (isCurrentlyFavorite) {
        setFavoriteStates((prev) => ({ ...prev, [fieldKey]: false }));
      } else {
        await createFieldSample({
          fieldKey: fieldKey as TenderFieldKey,
          content: currentValue,
          isFavorite: true,
          sourceType: "manual",
        });
        setFavoriteStates((prev) => ({ ...prev, [fieldKey]: true }));
      }
    } catch (error) {
      console.error("Failed to toggle favorite:", error);
    }
  };

  const handleSampleOpen = (fieldKey: AnnouncementFieldKey, fieldLabel: string) => {
    setSampleDrawerState({ isOpen: true, fieldKey, fieldLabel });
  };

  const handleSampleSelect = (content: string) => {
    if (sampleDrawerState) {
      handleFieldChange(sampleDrawerState.fieldKey, content);
    }
  };

  const handleAiGenerate = async (
    fieldKey: AnnouncementFieldKey,
    fieldLabel: string,
    currentValue: string,
    aiPrompt?: string,
  ) => {
    setGeneratingStates((prev) => ({ ...prev, [fieldKey]: true }));
    setAiError(null);

    try {
      // 「拟定供应商地址」不走 AI 编造（2026-09-11）：地址必须真实——按拟定供应商名称查库同步
      // 注册地址，库内没有则明确提示，绝不生成虚构地址
      if (fieldKey === 'supplierAddress') {
        const sn = (((draft ?? {}) as Record<string, string>).supplierName || '').trim();
        if (!sn) {
          setAiError('请先填写「拟定供应商名称」');
          setTimeout(() => setAiError(null), 5000);
          return;
        }
        const addr = await lookupSupplierAddress(sn);
        if (addr) {
          handleFieldChange(fieldKey, addr);
          toast.success('已从供应商库同步注册地址');
        } else {
          setAiError('供应商库中未找到该供应商的注册地址，请手动填写');
          setTimeout(() => setAiError(null), 5000);
        }
        return;
      }

      const context: Record<string, string> = {};

      // Include announcement draft fields as context
      if (draft) {
        for (const [key, val] of Object.entries(draft)) {
          if (typeof val === "string" && val.trim() && key !== fieldKey) {
            const fc = fields.find((f) => f.key === key);
            context[fc?.label ?? key] = val;
          }
        }
      }

      // 项目基本信息（2026-11-12）：供应商资格条件及采购文件获取等需综合项目概况/供应商要求/方式/预算
      if (project) {
        const pmEntries: Array<[string, unknown]> = [
          ["项目名称", project.title],
          ["采购方式", project.procurementMethod],
          ["项目概况", project.projectOverview],
          ["供应商要求", project.supplierRequirements],
          ["预算金额", pmiBudgetDisplay(project)],
          ["实施部门", project.implementerName ?? ""],
        ];
        for (const [k, v] of pmEntries) {
          if (typeof v === "string" && v.trim()) context[`[项目]${k}`] = v;
        }
      }

      // Include tender document draft as additional context (keyed by field labels)
      const tenderDraftAny = tenderDraft as Record<string, string>;
      for (const [key, val] of Object.entries(tenderDraftAny)) {
        if (typeof val === "string" && val.trim()) {
          context[`[招标文件]${key}`] = val;
        }
      }

      const result = await generateFieldContent({
        fieldKey: fieldKey as TenderFieldKey,
        fieldLabel,
        currentValue,
        aiPrompt,
        context,
      });
      if (!result.content) throw new Error("AI返回的内容为空");
      // 清理 AI 输出中的乱码字符（U+FFFD / 连续问号）—— token 截断导致的中文字符损坏
      const cleaned = result.content
        .replace(/�/g, '')        // 移除 Unicode 替换字符
        .replace(/\?{2,}(?=\s|$|。|，|；)/g, '') // 移除末尾连续问号（中文截断残留）
        .replace(/\s+$/, '');           // 移除尾部空白
      handleFieldChange(fieldKey, cleaned);
      await createFieldSample({
        fieldKey: fieldKey as TenderFieldKey,
        content: result.content,
        sourceType: "ai_generated",
        context: { generatedAt: new Date().toISOString(), prompt: aiPrompt },
      });
    } catch (error) {
      setAiError(userFacingMessage(error, "AI生成失败，请稍后重试"));
      setTimeout(() => setAiError(null), 5000);
    } finally {
      setGeneratingStates((prev) => ({ ...prev, [fieldKey]: false }));
    }
  };

  // ★ 智能填入未填项：项目数据直接填入 → tenderDraft 映射 → AI 生成剩余
  const [batchFilling, setBatchFilling] = useState(false);
  const handleAutoFillAll = useCallback(async () => {
    if (!draft || !fields.length) return;
    const draftRecord = draft as Record<string, string>;
    const tenderRecord = tenderDraft as Record<string, string>;
    const patch: Record<string, string> = {};

    // Pass 1: 从项目数据直接填入（公告专属字段，tenderDraft 中不存在）
    if (project) {
      // ★ 中标公告分支：字段键与采购公告不同（maxPrice 非 maxPriceNumeric、开标时间为
      // composite、中标人走 bidder1 动态行）——不命中采购公告的键会让按钮只填进标题
      if (category === 'winning_bid') {
        if (!draftRecord.maxPrice?.trim() && !patch.maxPrice) {
          // 预算文字形态（2026-12-02）：文字预算原文预填（公告金额字段支持文字直显）
          const budget = pmiBudgetDisplay(project);
          if (budget) patch.maxPrice = budget;
        }
        if (!draftRecord.bidOpeningTime?.trim() && !patch.bidOpeningTime && project.bidOpeningTime?.trim()) {
          const m = project.bidOpeningTime.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/);
          if (m) {
            patch.bidOpeningTime = `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}T${m[4].padStart(2,'0')}:${m[5]}`;
          } else {
            const dm = project.bidOpeningTime.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
            if (dm) patch.bidOpeningTime = `${dm[1]}-${dm[2].padStart(2,'0')}-${dm[3].padStart(2,'0')}T09:00`;
          }
          if (!draftRecord.bidOpeningTimeType?.trim()) patch.bidOpeningTimeType = 'datetime';
        }
        if (!draftRecord.bidder1Name?.trim() && !patch.bidder1Name && project.awardedSupplier?.trim()) {
          patch.bidder1Name = project.awardedSupplier;
          if (!draftRecord.bidderCount?.trim() && !patch.bidderCount) patch.bidderCount = '1';
        }
        if (!draftRecord.bidder1Price?.trim() && !patch.bidder1Price && project.contractAmount != null) {
          patch.bidder1Price = String(project.contractAmount);
        }
      }
      if (!draftRecord.supplierName?.trim()) {
        let sn = project.awardedSupplier?.trim();
        if (!sn) {
          try {
            const raw = localStorage.getItem(tenderDraftStorageKey(project.id, project.currentRound ?? 1));
            if (raw) sn = (JSON.parse(raw)?.SINGLE_SOURCE as Record<string, string>)?.supplierName?.trim();
          } catch {}
        }
        // 只填纯公司名（2026-09-11）：存量值可能是整段论证文字（"本项目拟定供应商为X公司，住所地…"），
        // 从中截取公司名，避免「拟定供应商名称」字段被长文本占满
        const extractCompanyName = (t: string): string => {
          const m = t.match(/(?:为|是|系|：|:)\s*([^，。,;；、]{2,40}?(?:有限公司|有限责任公司|股份有限公司|集团公司|公司|集团|厂|中心|院|所))/);
          if (m) return m[1].trim();
          const m2 = t.match(/^([^，。,;；、]{2,40}?(?:有限公司|有限责任公司|股份有限公司|集团公司|公司|集团|厂|中心|院|所))/);
          if (m2) return m2[1].trim();
          return t;
        };
        if (sn) patch.supplierName = extractCompanyName(sn);
        // 拟定供应商地址联动（2026-09-11）：名称确定后从供应商库同步注册地址（仅填空，不覆盖已有）
        if (!draftRecord.supplierAddress?.trim() && patch.supplierName) {
          const addr = await lookupSupplierAddress(patch.supplierName);
          if (addr) patch.supplierAddress = addr;
        }
      }
      if (!draftRecord.maxPriceNumeric?.trim()) {
        // 预算文字形态（2026-12-02）：文字预算原文预填（公告金额字段支持文字直显）
        const budget = pmiBudgetDisplay(project);
        if (budget) patch.maxPriceNumeric = budget;
      }
      if (!draftRecord.projectOverview?.trim() && project.projectOverview?.trim()) patch.projectOverview = project.projectOverview;
      if (!draftRecord.signatureDate?.trim()) {
        const today = new Date();
        patch.signatureDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      }
      // 公示期限不再从 documentAcquireTime 预填（2026-11-20 用户裁定：「采购文件获取时间」
      // 概念整体退役，公示期限经「发布时」+ 天数快捷件填写）。仅保留存量兼容升级：
      // 公示期限（止）已全模板统一为 datetime-local（2026-09-21），旧「公告截止时间」的
      // date-only 存量值（YYYY-MM-DD）补 23:59，否则 datetime-local 框判非法显空。
      const endRaw = draftRecord.announcementEnd?.trim() ?? '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(endRaw)) {
        patch.announcementEnd = `${endRaw}T23:59`;
      }
    }

    // 最高限价（小写）兜底：询比采购文件的价格字段是 priceLimit（竞价/邀请为 maxPrice），
    // ANNOUNCEMENT_AUTO_FILL 只映射了 maxPrice → 询比场景取 priceLimit；大写金额同步换算
    if (fields.some((f) => f.key === 'maxPriceNumeric') && !draftRecord.maxPriceNumeric?.trim() && !patch.maxPriceNumeric) {
      const price = tenderRecord.maxPrice?.trim() || tenderRecord.priceLimit?.trim();
      if (price) {
        patch.maxPriceNumeric = price;
        if (!draftRecord.maxPriceChinese?.trim() && !patch.maxPriceChinese) {
          patch.maxPriceChinese = numberToChineseAmount(price);
        }
      }
    }

    // ★ 采购时间（=开标时间）取值链（2026-09-11 修复：此前只认 project.bidOpeningTime 且
    // AUTO_FILL 映射键名错，智能填入恒落空）：项目 bidOpeningTime → tenderDraft 各方式开标
    // 时间 → 兜底推算（公示期限止或今日+3 个工作日 14:00，与采购文件侧同口径）
    const cnOrIsoToISODatetime = (raw: string): string | null => {
      const m = raw.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/);
      if (m) return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}T${m[4].padStart(2,'0')}:${m[5]}`;
      const dm = raw.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
      if (dm) return `${dm[1]}-${dm[2].padStart(2,'0')}-${dm[3].padStart(2,'0')}T09:00`;
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) return raw;
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T09:00`;
      return null;
    };
    const addWorkdays = (base: Date, n: number): Date => {
      const d = new Date(base);
      let added = 0;
      while (added < n) {
        d.setDate(d.getDate() + 1);
        const dow = d.getDay();
        if (dow !== 0 && dow !== 6) added++;
      }
      return d;
    };
    const fallbackOpeningIso = (() => {
      const endRaw = (patch.announcementEnd || draftRecord.announcementEnd || '').trim();
      const em = endRaw.match(/^(\d{4})-(\d{2})-(\d{2})/);
      const base = em ? new Date(Number(em[1]), Number(em[2]) - 1, Number(em[3])) : new Date();
      const d = addWorkdays(base, 3);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T14:00`;
    })();
    if (!draftRecord.procurementTime?.trim() && !patch.procurementTime
        && fields.some((f) => f.key === 'procurementTime')) {
      const tenderOpeningRaw =
        tenderRecord.submissionAndNegotiationTime?.trim()
        || tenderRecord.responseDeadline?.trim()
        || tenderRecord.bidOpeningTime?.trim()
        || tenderRecord.responseSubmissionTime?.trim()
        || '';
      patch.procurementTime =
        (project?.bidOpeningTime?.trim() ? cnOrIsoToISODatetime(project.bidOpeningTime) : null)
        || (tenderOpeningRaw ? cnOrIsoToISODatetime(tenderOpeningRaw) : null)
        || fallbackOpeningIso;
    }
    // 修正：已有值但不符合 datetime-local 格式（含 Pass 2 混入的中文值）→ 重新转换
    if (draftRecord.procurementTime?.trim() && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draftRecord.procurementTime)) {
      const fixed = cnOrIsoToISODatetime(draftRecord.procurementTime);
      if (fixed) patch.procurementTime = fixed;
    }

    // Pass 2: 从 tenderDraft 映射填入剩余空字段
    for (const field of fields) {
      if (hiddenFields.includes(field.key)) continue;
      if (field.composite || field.toggle || field.quotationType) continue;
      if (draftRecord[field.key]?.trim() || patch[field.key]) continue;
      const tenderKey = ANNOUNCEMENT_AUTO_FILL[field.key];
      if (tenderKey && tenderRecord[tenderKey]?.trim()) {
        patch[field.key] = tenderRecord[tenderKey];
      }
    }

    const directCount = Object.keys(patch).length;

    // 应用直接填入
    if (directCount > 0) {
      setDraft((prev) => prev ? { ...prev, ...patch } as AnnouncementDraft : prev);
    }

    // Pass 3: 对仍为空且有 aiPrompt 的字段走 AI 生成
    const mergedRecord = { ...draftRecord, ...patch };
    const aiFields = fields.filter((f) => {
      if (hiddenFields.includes(f.key)) return false;
      if (f.composite || f.toggle || f.quotationType) return false;
      const val = mergedRecord[f.key]?.trim();
      return !val && !!f.aiPrompt;
    });

    if (directCount > 0) {
      toast.success(`已直接填入 ${directCount} 项${aiFields.length > 0 ? '，其余正在 AI 生成…' : ''}`);
    }

    if (aiFields.length === 0) {
      if (directCount === 0) toast.info('所有字段均已填写');
      return;
    }

    setBatchFilling(true);
    for (const field of aiFields) {
      setGeneratingStates((prev) => ({ ...prev, [field.key]: true }));
      try {
        await handleAiGenerate(field.key, field.label, '', field.aiPrompt);
      } catch { /* 单字段失败不阻塞 */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    setBatchFilling(false);
    if (aiFields.length > 0) toast.success(`AI 已生成 ${aiFields.length} 项内容`);
  }, [draft, fields, hiddenFields, tenderDraft, project, category]);

  const handleContactSelect = (contact: { name: string; email: string; phone: string }) => {
    handleFieldChange("contactName", contact.name);
    handleFieldChange("contactEmail", contact.email);
    handleFieldChange("contactPhone", contact.phone);
  };

  // 监督人条目选择（2026-10-13）：从公司维护的监督举报条目中选择——监督人即条目标识，
  // 选中整块关联填入监督四字段（部门/地址/监督人/电话）
  const handleSupervisionSelect = (profile: {
    department: string;
    address: string;
    contact: string;
    phone: string;
  }) => {
    handleFieldChange("supervisionDepartment", profile.department);
    handleFieldChange("supervisionAddress", profile.address);
    handleFieldChange("supervisionContact", profile.contact);
    handleFieldChange("supervisionPhone", profile.phone);
  };

  // ★ 拟定供应商核对（2026-09-11）：重新解析采购文件提取当前供应商名（纯公司名），
  // 与字段值比对——相同则确认未更换（顺带把误填的长文本截成纯名字），不同则提示并确认更新。
  const [supplierChecking, setSupplierChecking] = useState(false);
  /** 按名称查供应商库取注册地址（精确名匹配）——「拟定供应商地址」随供应商联动（2026-09-11） */
  const lookupSupplierAddress = useCallback(async (name: string): Promise<string | null> => {
    try {
      const r = await getSupplierList({ search: name, pageSize: 10, status: 'APPROVED' });
      const hit = (r.items || []).find((s: { name: string }) => s.name.replace(/\s+/g, '') === name.replace(/\s+/g, ''));
      const addr = (hit as { registeredAddress?: string | null } | undefined)?.registeredAddress?.trim();
      return addr || null;
    } catch {
      return null;
    }
  }, []);

  const handleSupplierCheck = useCallback(async () => {
    if (!project?.id) {
      toast.error('缺少项目上下文，无法核对');
      return;
    }
    setSupplierChecking(true);
    try {
      const r = await checkSupplierChange(project.id);
      if (!mountedRef.current) return; // 弹窗已关：不再弹确认框、不写字段、不提示
      if (!r.extracted) {
        setAiError(r.reason || '未能从采购文件中提取到供应商名称');
        setTimeout(() => setAiError(null), 5000);
        return;
      }
      // 当前的值（不是点核对那一刻的）：等待期间用户可能改过字段
      const draftRecord = (draftRef.current ?? {}) as Record<string, string>;
      const currentField = draftRecord.supplierName?.trim() ?? '';
      const normalize = (n: string) => n.replace(/\s+/g, '');
      // 供应商变更后地址联动（2026-09-11）：库内有注册地址→同步；库内无→清空旧供应商地址防误导
      const syncAddressFor = async (supplierName: string, force: boolean) => {
        if (!mountedRef.current) return null;
        const addr = await lookupSupplierAddress(supplierName);
        if (!mountedRef.current) return null;
        const current = (draftRef.current ?? {}) as Record<string, string>;
        if (addr) {
          handleFieldChange('supplierAddress', addr);
        } else if (force || current.supplierAddress?.trim()) {
          handleFieldChange('supplierAddress', '');
        }
        return addr;
      };
      if (currentField && normalize(currentField) === normalize(r.extracted)) {
        // 未更换：字段值若为长文本（如论证段落），截成纯公司名；地址为空时顺带从库内补
        if (currentField !== r.extracted) handleFieldChange('supplierName', r.extracted);
        if (!draftRecord.supplierAddress?.trim()) await syncAddressFor(r.extracted, false);
        if (!mountedRef.current) return;
        toast.success(`拟定供应商未更换：${r.extracted}`);
        return;
      }
      const ok = await confirmDialog({
        title: '拟定供应商已更换',
        message: currentField
          ? `采购文件中的拟定供应商与当前填写不一致，是否更新？\n当前：${currentField.slice(0, 40)}${currentField.length > 40 ? '…' : ''}\n采购文件：${r.extracted}`
          : `采购文件中的拟定供应商：${r.extracted}\n是否填入？`,
        confirmText: '更新为新供应商',
        cancelText: '保持不变',
      });
      // 选了「保持不变」不写；确认框还开着时公告弹窗被关掉，也不写
      if (!ok || !mountedRef.current) return;
      handleFieldChange('supplierName', r.extracted);
      // 2026-10-16 收口：不再写 PMI.awardedSupplier（中标单位开标评标前恒空）——
      // 只更新公告草稿的「拟定供应商名称」字段，发布后由 BidSupplier 参与名单承载
      handleFieldChange('supplierName', r.extracted);
      const addr = await syncAddressFor(r.extracted, true);
      if (!mountedRef.current) return;
      toast.success(
        addr
          ? `拟定供应商已更新：${r.extracted}（地址已同步）`
          : `拟定供应商已更新：${r.extracted}（供应商库中未找到注册地址，请补充「拟定供应商地址」）`,
      );
    } catch (e) {
      if (!mountedRef.current) return; // 弹窗已关：不提示
      toast.error(userFacingMessage(e, '核对失败'));
    } finally {
      setSupplierChecking(false);
    }
  }, [project?.id, handleFieldChange, lookupSupplierAddress]);

  // 联系人手输联动（2026-10-21 用户口径修正）：命中**公司信息管理·采购人条目**
  // （companyInfo.purchasers，与「联系人」选择器同源）→ 邮箱/电话为空时自动带出；
  // 此前误读独立联系人库 /contacts（findContactByName），与公司信息管理脱节
  const handleContactNameChange = (value: string) => {
    handleFieldChange("contactName", value);
    const name = value.trim();
    if (!name) return;
    const hit = companyInfo?.purchasers?.find((p) => p.name === name);
    if (!hit) return;
    const d = draft as Record<string, string> | null;
    if (d && !d.contactEmail?.trim() && hit.email) {
      handleFieldChange("contactEmail", hit.email);
    }
    if (d && !d.contactPhone?.trim() && hit.phone) {
      handleFieldChange("contactPhone", hit.phone);
    }
  };

  const handlePreviewValueChange = (
    fieldKey: AnnouncementFieldKey,
    value: string,
  ) => {
    handleFieldChange(fieldKey, value);
  };

  const handleFieldFocus = (fieldKey: AnnouncementFieldKey) => {
    setFocusedFieldKey(fieldKey);

    // Scroll preview to the focused field
    const previewRoot = previewScrollRef.current;
    if (!previewRoot) return;

    requestAnimationFrame(() => {
      const target = previewRoot.querySelector<HTMLElement>(
        `#announcement-preview-field-${fieldKey}`,
      );
      if (target) {
        const rootRect = previewRoot.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const relativeTop =
          targetRect.top - rootRect.top + previewRoot.scrollTop;
        const scrollTo = Math.max(
          0,
          relativeTop - rootRect.height / 2 + targetRect.height / 2,
        );
        previewRoot.scrollTo({ top: scrollTo, behavior: "smooth" });
      }
    });
  };

  const handleImportBidders = () => {
    fileInputRef.current?.click();
  };

  /** 从评标结果带入（2026-12-08 多家中标）：当前轮评标结果按名次预填候选行（报价为元，
   *  与「投标报价（元）」列口径一致；废标行不导），中标行（定标事实 winner 集合）自动勾「中标」——
   *  第六点多家句式随勾选集合生成。无关联投标项目/无评标结果时提示。 */
  const handleImportFromEvaluation = async () => {
    if (!project?.id) { toast.error("本项目尚未关联投标项目，无法带入评标结果"); return; }
    setImportingFromEval(true);
    try {
      const refs = await fetchPmBidProjectRefs(project.id);
      const ref = refs.find((r) => r.round === (project.currentRound ?? 1)) ?? refs[refs.length - 1];
      if (!ref) { toast.error("本项目尚未关联投标项目，无法带入评标结果"); return; }
      const detail = await getBidProjectDetail(ref.id);
      // 公示列=综合评分时带入 totalScore（其余模式带报价，元）——值统一落 bidderNPrice 键
      const wantScore = ((draft as Record<string, string>).bidderPriceMode ?? "") === "score";
      const results = (detail.evaluationResults ?? [])
        .filter((r: { disqualified?: boolean }) => !r.disqualified)
        .sort((a: { rank: number }, b: { rank: number }) => a.rank - b.rank);
      if (results.length === 0) { toast.error("尚未生成评标结果，无法带入——请先在开评标管理端生成"); return; }
      setDraft((prev) => {
        const rec = { ...prev } as Record<string, string>;
        const count = parseInt(rec.bidderCount || "0", 10);
        const limit = count > 0 ? count : 3;
        for (let i = 1; i <= Math.max(limit, results.length); i++) {
          rec[`bidder${i}Name`] = "";
          rec[`bidder${i}Price`] = "";
          rec[`bidder${i}Winner`] = "";
        }
        results.forEach((r: { supplierName: string; bidPrice?: string | null; totalScore?: string | null; winner?: boolean }, i: number) => {
          rec[`bidder${i + 1}Name`] = r.supplierName;
          rec[`bidder${i + 1}Price`] = wantScore
            ? (r.totalScore != null ? String(r.totalScore) : "")
            : (r.bidPrice != null ? String(r.bidPrice) : "");
          rec[`bidder${i + 1}Winner`] = r.winner ? "1" : "";
        });
        rec.bidderCount = String(results.length);
        return rec as typeof prev;
      });
      const winners = results.filter((r: { winner?: boolean }) => r.winner).length;
      toast.success(`已带入 ${results.length} 家候选（中标 ${winners} 家）——第六点将按中标行生成`);
    } catch (e) {
      toast.error(userFacingMessage(e, "带入评标结果失败"));
    } finally {
      setImportingFromEval(false);
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset the input so the same file can be re-selected
    e.target.value = "";

    setImportingBidders(true);
    setAiError(null);
    setBiddersUpPct(0);

    try {
      const bidders = await importWinningBidFromPdf(file, {
        onProgress: (l, t) => setBiddersUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
      });
      if (bidders.length === 0) {
        setAiError("未从定标审批表中提取到投标人信息。");
        setTimeout(() => setAiError(null), 5000);
        return;
      }

      setDraft((prev) => {
        if (!prev) return prev;
        const next = { ...prev } as Record<string, string>;

        // Clear any existing bidder data first
        // （2026-12-18 评审加固）Winner 键一并清——自动勾选/带入现在会常规写入该标记，
        // 若不清，审批表导入的新行会按行位踩上旧「中标」勾选（错配）
        for (let i = 1; i <= 20; i++) {
          next[`bidder${i}Name`] = "";
          next[`bidder${i}Price`] = "";
          next[`bidder${i}Winner`] = "";
        }

        // Fill with imported data (dynamic count)
        bidders.forEach((bidder, idx) => {
          const i = idx + 1;
          next[`bidder${i}Name`] = bidder.name;
          next[`bidder${i}Price`] = bidder.price;
        });
        next.bidderCount = String(bidders.length);

        return next as AnnouncementDraft;
      });

      setSuccessMessage(`已导入 ${bidders.length} 家投标人。`);
      setTimeout(() => setSuccessMessage(null), 2000);
    } catch (error) {
      setAiError(userFacingMessage(error, "导入失败，请稍后重试。"));
      setTimeout(() => setAiError(null), 5000);
    } finally {
      setImportingBidders(false);
    }
  };

  const handleBack = () => {
    setStep("select_category");
    setCategory(null);
    setDraft(null);
  };

  const handleExport = async () => {
    if (!draft || !category) return;

    setExporting(true);
    setErrorMessage(null);

    try {
      const result = await exportAnnouncementDocument({
        tenderType,
        category,
        draft,
        projectCode: project?.projectCode || undefined,
      });
      const saved = await saveFileWithPicker(result.blob, result.fileName);
      if (saved) {
        setSuccessMessage("导出成功");
        setTimeout(() => setSuccessMessage(null), 2000);
      }
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "导出失败，请稍后重试。"),
      );
    } finally {
      setExporting(false);
    }
  };

  const draftRecord = (draft ?? {}) as Record<string, string>;
  // 可见字段（与下方字段渲染过滤逻辑一致）+ 填写进度（供编辑区头部进度条）
  const visibleFields = fields.filter((field) => {
    if (hiddenFields.includes(field.key)) return false;
    if (field.key === 'scheduleRequirements') return draftRecord.scheduleRequirementsType === 'have';
    if (field.key === 'bidOpeningTimeType') return false;
    if (field.key === 'bidder1Remark') return draftRecord.bidder1RemarkType === '手动填入';
    return true;
  });
  const filledCount = visibleFields.filter((f) => announcementFieldHasValue(f, draftRecord[f.key] ?? '')).length;
  const totalCount = visibleFields.length;
  const progressPercent = Math.round((filledCount / Math.max(totalCount, 1)) * 100);
  const remainingFields = Math.max(totalCount - filledCount, 0);

  const modalBody = (
    <>
      {step === "select_category" ? (
          /* Category Selection */
          <div className="grid gap-4">
            {availableCategories.map((cat) => {
              const catMeta = ANNOUNCEMENT_CATEGORIES.find(
                (c) => c.type === cat,
              );
              const IconComponent = CATEGORY_ICONS[cat] ?? FileSearch;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => handleSelectCategory(cat)}
                  className="group flex items-start gap-4 rounded-[16px] border border-transparent px-5 py-4 text-left bg-[oklch(1_0_0_/_0.55)] backdrop-blur-[16px] transition-[transform,box-shadow] duration-300 [box-shadow:var(--cs)] hover:[box-shadow:var(--csh)] hover:-translate-y-0.5"
                  style={{
                    "--cs": "inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.12), -2px -2px 6px oklch(1 0 0 / 0.85)",
                    "--csh": "inset 0 1px 0 oklch(1 0 0 / 0.85), 4px 4px 10px oklch(0.45 0.08 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.9)",
                  } as React.CSSProperties}
                >
                  <div className="neu-icon-well flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] text-[color:var(--accent)] transition-transform duration-300 group-hover:scale-105">
                    <IconComponent size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[0.95rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                      {getAnnouncementLabel(tenderType, cat)}
                    </div>
                    <div className="mt-1 text-xs leading-5 text-[color:var(--muted-foreground)]">
                      {catMeta?.description}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          /* Editor + Preview */
          <div className="flex flex-row gap-4">
            {/* Editor (left) */}
            <section className="flex min-h-0 flex-1 flex-col rounded-[20px] wb-panel">
              <div className="shrink-0 border-b border-[oklch(0.6_0.04_258_/_0.16)] px-5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[color-mix(in_oklch,var(--accent)_50%,transparent)]">
                      编辑区
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[color:var(--muted-foreground)]">
                      <span className="tabular-nums">{filledCount}/{totalCount} 项已填写</span>
                      {remainingFields > 0 && (
                        <span className="text-[10px]">还差 {remainingFields} 项即可完成公告填写</span>
                      )}
                    </div>
                    {/* 填写进度条（与采购文件编写编辑器头部样式一致） */}
                    <div className="mt-2 flex items-center gap-3">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[oklch(0.55_0.03_258_/_0.1)]">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{
                            width: `${progressPercent}%`,
                            background: progressPercent === 100
                              ? 'oklch(0.6 0.13 164)'
                              : 'linear-gradient(90deg, oklch(0.5 0.16 258 / 0.9), oklch(0.6 0.1 258 / 0.7))',
                          }}
                        />
                      </div>
                      <span className="text-[11px] font-semibold tabular-nums text-[color:var(--muted-foreground)]">
                        {progressPercent}%
                      </span>
                    </div>
                  </div>
                  {embedded && <ImportAutofillButton onClick={() => setShowImportDialog(true)} />}
                  <button
                    type="button"
                    onClick={() => void handleAutoFillAll()}
                    disabled={batchFilling}
                    className="group relative flex items-center gap-2 rounded-[10px] px-4 py-2 text-[12px] font-bold tracking-[-0.01em] transition-all duration-300 disabled:opacity-60"
                    style={{
                      background: batchFilling
                        ? 'linear-gradient(135deg, oklch(0.7 0.08 258), oklch(0.65 0.06 258))'
                        : 'linear-gradient(135deg, oklch(0.55 0.18 258), oklch(0.48 0.16 258))',
                      color: 'white',
                      boxShadow: batchFilling
                        ? 'inset 0 1px 0 oklch(1 0 0 / 0.3), 0 2px 8px oklch(0.4 0.1 258 / 0.25)'
                        : 'inset 0 1px 0 oklch(1 0 0 / 0.35), 2px 3px 8px oklch(0.42 0.14 258 / 0.3), -1px -1px 4px oklch(1 0 0 / 0.15)',
                    }}
                    title="AI 自动填充所有未填写的字段"
                  >
                    {batchFilling ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <Sparkles size={15} className="transition-transform duration-300 group-hover:scale-110 group-hover:rotate-12" />
                    )}
                    {batchFilling ? '填入中…' : '智能填入未填项'}
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-5 tender-scroll">
                <div className="grid gap-3">
                  {visibleFields
                    .map((field, fieldIdx, filteredFields) => {
                      // Inject BidderEditor after bidOpeningTime for winning_bid
                      const isWinningBid = category === "winning_bid";
                      const isAfterBidOpening = isWinningBid && field.key === "bidder1RemarkType";

                      return (
                        <Fragment key={field.key}>
                          {isAfterBidOpening && (
                            <BidderEditor
                              draftRecord={draftRecord}
                              onChange={(k, v) => handleFieldChange(k as AnnouncementFieldKey, v)}
                              onImport={handleImportBidders}
                              importing={importingBidders}
                              onImportWinners={() => void handleImportFromEvaluation()}
                              importingWinners={importingFromEval}
                            />
                          )}
                          <AnnouncementFieldEditor
                      key={field.key}
                      field={field}
                      value={draftRecord[field.key] ?? ""}
                      draftRecord={draftRecord}
                      onChange={field.key === "contactName"
                              // 适配 (key, value) 双参契约（2026-11-23 修复：单参直挂曾把
                              // 字段键当值写入——输入即变 "contactName"）
                              ? (_key, value) => handleContactNameChange(value)
                              : handleFieldChange}
                      onFieldFocus={handleFieldFocus}
                      category={category}
                      favoriteStates={favoriteStates}
                      generatingStates={generatingStates}
                      onFavoriteToggle={handleFavoriteToggle}
                      onSampleOpen={handleSampleOpen}
                      onAiGenerate={handleAiGenerate}
                      onContactOpen={() => setContactPickerOpen(true)}
                      onSupervisorOpen={() => setSupervisorPickerOpen(true)}
                      onPlaceOpen={() => setPlacePickerOpen(true)}
                      onSupplierCheck={handleSupplierCheck}
                      supplierChecking={supplierChecking}
                    />
                        </Fragment>
                      );
                    })}
                </div>
              </div>
            </section>

            {/* Preview (right) */}
            <aside className="flex min-h-0 flex-[1.1] flex-col overflow-hidden rounded-[24px] wb-panel">
              <div className="shrink-0 border-b border-[oklch(0.6_0.04_258_/_0.16)] px-5 py-3">
                <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[color-mix(in_oklch,var(--accent)_50%,transparent)]">
                  预览区
                </div>
                <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">
                  {dialogTitle} · 实时预览（支持双击编辑）
                </div>
              </div>
              <div
                ref={previewScrollRef}
                className="min-h-0 flex-1 overflow-y-auto tender-scroll"
              >
                <div className="mx-3 my-2 px-2 py-2">
                  {draft && (
                    <AnnouncementPreviewDocument
                      tenderType={tenderType}
                      category={category!}
                      draft={draft}
                      companyName={companyName ?? undefined}
                      onValueChange={handlePreviewValueChange}
                    />
                  )}
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* Error message */}
        {errorMessage && (
          <div className="text-sm text-[color:var(--danger)]">
            {errorMessage}
          </div>
        )}

        {/* Success toast */}
        {successMessage && (
          <div className="rounded-[10px] border border-[color-mix(in_oklch,var(--success)_28%,transparent)] bg-[var(--success)] px-5 py-3 text-sm font-medium text-white">
            {successMessage}
          </div>
        )}

        {/* AI / Import error toast */}
        {aiError && (
          <div className="rounded-[10px] border border-[color-mix(in_oklch,var(--danger)_28%,transparent)] bg-[var(--danger)] px-5 py-3 text-sm font-medium text-white">
            {aiError}
          </div>
        )}
    </>
  );

  return (
    <>
      {embedded ? (
        <div className="flex-1 min-h-0 flex flex-col">
          {modalBody}
        </div>
      ) : (
        <Modal
          open={isOpen}
          onClose={onClose}
          title={step === "select_category" ? "选择公告类型" : dialogTitle}
          description={`${selectedMeta.label} · 公告`}
          size="lg"
          className={step === "edit" ? "!max-w-[min(1200px,95vw)]" : undefined}
          footer={
            step === "edit" && draft ? (
              <>
                <button type="button" onClick={handleBack} className="neu-btn-soft">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
                  返回选择
                </button>
                <ImportAutofillButton onClick={() => setShowImportDialog(true)} />
                <button
                  type="button"
                  onClick={() => void handleExport()}
                  disabled={exporting}
                  className="tender-btn tender-btn--export disabled:cursor-not-allowed"
                >
                  <span className="tb-icon tb-anim-bob"><FileDown size={13} /></span>
                  {exporting ? "导出中…" : "导出公告"}
                </button>
              </>
            ) : undefined
          }
        >
          {modalBody}
        </Modal>
      )}

      {/* 导入识别（2026-11-03）：按当前公告类型（×采购方式）字段表识别回填 */}
      {showImportDialog && category && (
        <ImportAutofillDialog
          announcement={{ category, tenderType }}
          onConfirm={handleImportConfirm}
          onClose={() => setShowImportDialog(false)}
        />
      )}

      {/* Sample drawer */}
      {sampleDrawerState && (
        <TenderFieldSampleDialog
          isOpen={sampleDrawerState.isOpen}
          fieldKey={sampleDrawerState.fieldKey as TenderFieldKey}
          fieldLabel={sampleDrawerState.fieldLabel}
          onSelect={handleSampleSelect}
          onClose={() => setSampleDrawerState(null)}
        />
      )}

      {/* Contact picker（2026-10-21 改源公司信息管理·采购人条目，与采购文件编写同款） */}
      {contactPickerOpen && (
        <PurchaserPickerDialog
          isOpen={contactPickerOpen}
          onSelect={handleContactSelect}
          onClose={() => setContactPickerOpen(false)}
        />
      )}

      {/* 监督人=监督举报条目选择（2026-10-13）：整块关联填入监督四字段 */}
      {supervisorPickerOpen && (
        <CompanyEntryPickerDialog
          isOpen={supervisorPickerOpen}
          kind="supervision"
          onSelectSupervision={handleSupervisionSelect}
          onClose={() => setSupervisorPickerOpen(false)}
        />
      )}

      {/* 开标地点条目选择（公司信息管理维护；与采购文件编写同款，2026-11-12） */}
      {placePickerOpen && (
        <CompanyEntryPickerDialog
          isOpen={placePickerOpen}
          kind="place"
          onSelectPlace={(address) => handleFieldChange("openingLocation", address)}
          onClose={() => setPlacePickerOpen(false)}
        />
      )}

      {/* Hidden file input for importing winning bid data */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf"
        hidden
        onChange={(e) => void handleFileSelected(e)}
      />
    </>
  );
}
