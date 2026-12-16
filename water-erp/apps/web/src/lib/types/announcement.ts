/** 公告类型 */
export type AnnouncementCategory =
  | "procurement_document" // 采购文件公告
  | "failed_bid" // 流标公告
  | "winning_bid" // 中标公告
  | "change_notice" // 变更公告（2026-11-11 变更体系）
  | "addendum"; // 补遗公告

export type AnnouncementCategoryMeta = {
  type: AnnouncementCategory;
  label: string;
  description: string;
};

export const ANNOUNCEMENT_CATEGORIES: AnnouncementCategoryMeta[] = [
  {
    type: "procurement_document",
    label: "采购文件公告",
    description: "发布项目采购公告，公示项目信息、供应商资格条件及采购文件获取方式、开标安排等。",
  },
  {
    type: "failed_bid",
    label: "流标公告",
    description: "发布项目流标公告，说明项目终止（重新采购）原因及后续安排。",
  },
  {
    type: "winning_bid",
    label: "中标公告",
    description: "发布项目中标公告，公告评标结果、中标人及中标金额。",
  },
  {
    type: "change_notice",
    label: "变更公告",
    description: "项目信息有变化时发布，写明改了什么、为什么改。",
  },
  {
    type: "addendum",
    label: "补遗公告",
    description: "对已发出的公告作补充说明，并通知相关供应商。",
  },
];

/** Which announcement categories are available for each tender document type */
export const ANNOUNCEMENT_AVAILABILITY: Record<
  string,
  AnnouncementCategory[]
> = {
  COMPETITIVE_NEGOTIATION: ["procurement_document", "failed_bid", "winning_bid", "change_notice", "addendum"],
  INQUIRY_PURCHASE: ["procurement_document", "failed_bid", "winning_bid", "change_notice", "addendum"],
  INTERNAL_BIDDING: ["procurement_document", "failed_bid", "winning_bid", "change_notice", "addendum"],
  // 公开招标（2026-11-20）：公告公示组织供应商参与——五类公告全开（含采购公告）
  PUBLIC_BIDDING: ["procurement_document", "failed_bid", "winning_bid", "change_notice", "addendum"],
  INVITED_BIDDING: ["failed_bid", "winning_bid", "change_notice", "addendum"],
  SINGLE_SOURCE: ["failed_bid", "winning_bid", "change_notice", "addendum"],
};

/**
 * 监督信息字段键（2026-10-09）：公告监督块（监督部门/地址/监督人/监督电话）由模板
 * 写死改为公告编写表单可编辑——三类公告通用，导出时经租户令牌替换注入 docx。
 */
export type SupervisionFieldKey =
  | "supervisionDepartment"
  | "supervisionAddress"
  | "supervisionContact"
  | "supervisionPhone";

// ─── 采购文件公告 (邀请招标) ───

export type InvitedBiddingAnnouncementFieldKey =
  | "projectName"
  | "projectOverview"
  | "maxPriceChinese"
  | "maxPriceNumeric"
  | "scheduleRequirements"
  | "scheduleRequirementsType"
  | "registrationMethod"
  | "announcementStart"
  | "announcementEnd"
  | "bidOpeningTime"
  | "bidOpeningTimeType"
  | "openingLocation"
  | "contactName"
  | "contactPhone"
  | "contactEmail"
  | SupervisionFieldKey
  | "signatureDate";

export type InvitedBiddingAnnouncementDraft = Record<
  InvitedBiddingAnnouncementFieldKey,
  string
>;

// ─── 采购文件公告 (公开招标，2026-11-20 模板适配) ───
// 法定口吻模板：无「报名方式及条件」，拆为 资格审查方式（资格后审/资格预审）、
// 资格条件（编号行）、招标文件获取（门户获取句）三字段

export type PublicBiddingAnnouncementFieldKey = Exclude<
  InvitedBiddingAnnouncementFieldKey,
  "registrationMethod"
> |
  "qualificationReviewMethod"
  | "qualificationConditions"
  | "documentAcquisition";

export type PublicBiddingAnnouncementDraft = Record<
  PublicBiddingAnnouncementFieldKey,
  string
>;

// ─── 采购文件公告 (直接采购) ───

export type SingleSourceAnnouncementFieldKey =
  | "projectName"
  | "projectOverview"
  | "maxPriceChinese"
  | "maxPriceNumeric"
  | "argumentOpinion"
  | "supplierName"
  | "supplierAddress"
  | "announcementStart"
  | "announcementEnd"
  | "announcementDays"
  | "procurementTime"
  | "openingLocation"
  | SupervisionFieldKey
  | "signatureDate";

export type SingleSourceAnnouncementDraft = Record<
  SingleSourceAnnouncementFieldKey,
  string
>;

// ─── 流标公告 ───

export type FailedBidAnnouncementFieldKey =
  | "projectName"
  | "projectBriefDescription"
  | "bidOpeningTime"
  | "bidOpeningTimeType"
  | "openingLocation"
  | "resultInfo"
  | "announcementStart"
  | "announcementEnd"
  | SupervisionFieldKey
  | "signatureDate";

export type FailedBidAnnouncementDraft = Record<
  FailedBidAnnouncementFieldKey,
  string
>;

// ─── 中标公告 ───

export type WinningBidAnnouncementFieldKey =
  | "projectName"
  | "projectBriefDescription"
  | "maxPrice"
  | "maxPriceChinese"
  | "bidOpeningTime"
  | "bidOpeningTimeType"
  | "openingLocation"
  | "bidder1Name"
  | "bidder1Price"
  | "bidder1Remark"
  | "bidder1RemarkType"
  /** 第五点表头列类型（2026-12-08 用户裁定，三选一）：''=投标人报价（元，默认）| 'discount'=折扣比例 | 'score'=综合评分（第六点不写金额） */
  | "bidderPriceMode"
  /** 中标行标记（2026-12-08 多家中标）：'1'=该行是中标单位——第六点以勾选行集合生成，
   *  无任何勾选回退第一名（存量草稿零变化）；从评标结果带入时按 winner 集合自动置位 */
  | "bidder1Winner"
  | "bidder2Winner"
  | "bidder3Winner"
  | "bidder2Name"
  | "bidder2Price"
  | "bidder3Name"
  | "bidder3Price"
  | "signatureDate"
  // 2026-11-06 用户裁定：公示期（异议期）自动文案改为公示期限起止选择（与采购公告同款），
  // 所选止点直供公开端显示窗口（metadata.publicityPeriod 芯片由起止区间生成）
  | "announcementStart"
  | "announcementEnd"
  | SupervisionFieldKey;

export type WinningBidAnnouncementDraft = Record<
  WinningBidAnnouncementFieldKey,
  string
>;

// ─── Unified types ───

export type ChangeAddendumAnnouncementFieldKey =
  | "projectName"
  | "projectCode"
  | "changeRound"
  // 开标时间（2026-12-08 用户裁定：补遗/变更公告必须载明开标时间——未调整=当前生效值，调整=新值）
  | "bidOpeningTime"
  | "bidOpeningTimeType"
  | "changeReason"
  | "changeContent"
  | "announcementStart"
  | "announcementEnd"
  | "supervisionDepartment"
  | "supervisionAddress"
  | "supervisionContact"
  | "supervisionPhone"
  | "signatureDate";

export type ChangeAddendumAnnouncementDraft = Record<
  ChangeAddendumAnnouncementFieldKey,
  string
>;

export type AnnouncementFieldKey =
  | InvitedBiddingAnnouncementFieldKey
  | PublicBiddingAnnouncementFieldKey
  | SingleSourceAnnouncementFieldKey
  | FailedBidAnnouncementFieldKey
  | WinningBidAnnouncementFieldKey
  | ChangeAddendumAnnouncementFieldKey;

export type AnnouncementDraft =
  | InvitedBiddingAnnouncementDraft
  | PublicBiddingAnnouncementDraft
  | SingleSourceAnnouncementDraft
  | FailedBidAnnouncementDraft
  | WinningBidAnnouncementDraft
  | ChangeAddendumAnnouncementDraft;

export type CompositeFieldConfig = {
  /** Key in the draft to store the selected type (e.g. "bidOpeningTimeType") */
  typeKey: string;
  /** Label for the type selector */
  typeLabel: string;
  /** Options for the type selector */
  typeOptions: { value: string; label: string }[];
};

export type AnnouncementFieldConfig<
  K extends AnnouncementFieldKey = AnnouncementFieldKey,
> = {
  key: K;
  label: string;
  placeholder: string;
  multiline?: boolean;
  type?: "text" | "date" | "email" | "tel" | "datetime-local" | "datetime-range";
  /** datetime-range 专用：止点写入的字段 key（起=本字段 key；两键仍各自存 ISO 值，
   *  2026-10-21 公示期限起/止两卡合并为一行两个选择器） */
  rangeEndKey?: K;
  /** Key in the tender draft to auto-fill from, if any */
  autoFill?: string;
  select?: {
    options: { value: string; label: string }[];
  };
  /** Composite field: renders a type selector + conditional input */
  composite?: CompositeFieldConfig;
  /** 开关型字段：自动填充/AI 生成跳过（渲染另行处理） */
  toggle?: boolean;
  /** 报价方式选择字段：自动填充/AI 生成跳过 */
  quotationType?: boolean;
  /** AI prompt for content generation */
  aiPrompt?: string;
};
