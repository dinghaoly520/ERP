import type { LegacyScoringItemRow, ScoringStandardSnapshot } from '@water-erp/shared';

export type CompetitiveNegotiationSectionKey =
  | "cover"
  | "invitation"
  | "supplier"
  | "requirements"
  | "quotation";

export type SingleSourceSectionKey =
  | "cover"
  | "invitation"
  | "terms"
  | "procurement"
  | "contract"
  | "response";

export type InquiryPurchaseSectionKey =
  | "cover"
  | "invitation"
  | "supplier"
  | "evaluation"
  | "requirements"
  | "quotation";

export type InternalBiddingSectionKey =
  | "cover"
  | "invitation"
  | "supplier"
  | "evaluation"
  | "requirements"
  | "quotation";

export type InvitedBiddingSectionKey =
  | "cover"
  | "invitation"
  | "supplier"
  | "evaluation"
  | "requirements"
  | "quotation";

// 公开招标（2026-11-20）：章节结构与邀请招标完全一致（同一问卷，仅模板 docx 与口吻不同）
export type PublicBiddingSectionKey = InvitedBiddingSectionKey;

export type TenderSectionKey =
  | CompetitiveNegotiationSectionKey
  | SingleSourceSectionKey
  | InquiryPurchaseSectionKey
  | InternalBiddingSectionKey
  | InvitedBiddingSectionKey
  | PublicBiddingSectionKey;

export type TenderSectionState =
  | "idle"
  | "completed"
  | "active-complete"
  | "active-missing"
  | "missing";

export type TenderSectionProgress = {
  key: TenderSectionKey;
  title: string;
  description: string;
  totalFields: number;
  filledFields: number;
  missingFields: number;
  state: TenderSectionState;
  /** 前置闸未满足（询比评分标准章节）：可进入查看解锁条件，不可填写 */
  locked?: boolean;
};

export type TenderDocumentType =
  | "COMPETITIVE_NEGOTIATION"
  | "INTERNAL_BIDDING"
  | "INQUIRY_PURCHASE"
  | "SINGLE_SOURCE"
  | "INVITED_BIDDING"
  | "PUBLIC_BIDDING";

export type TenderTemplateAvailability = "ready" | "pending";

// Table data types for quotation letter
export type TableCell = {
  content: string;
  rowSpan: number;
  colSpan: number;
  align: "left" | "center" | "right";
  hidden?: boolean;
};

export type TableData = {
  rows: number;
  cols: number;
  cells: TableCell[][];
};

export type CompetitiveNegotiationFieldKey =
  | "projectName"
  | "coverDate"
  | "projectOverview"
  | "procurementContent"
  | "maxPrice"
  | "submissionRequirements"
  | "submissionRequirementsType"
  | "qualificationRequirements"
  | "responseDeadline"
  | "responseDeadlineType"
  | "bidOpeningPlace"
  | "contactAddress"
  | "supervisionDepartment"
  | "supervisionAddress"
  | "supervisionContact"
  | "supervisionPhone"
  | "contactName"
  | "contactPhone"
  | "contactEmail"
  | "contractSubcontracting"
  | "contractSubcontractingType"
  | "siteSurvey"
  | "siteSurveyType"
  | "businessRequirements"
  | "technicalRequirements"
  | "quotationLetter"
  | "quotationLetterType";

export type SingleSourceFieldKey =
  | "projectName"
  | "coverDate"
  | "supplierName"
  | "projectBudget"
  | "projectDuration"
  | "documentPrice"
  | "submissionAndNegotiationTime"
  | "submissionAndNegotiationTimeType"
  | "bidOpeningPlace"
  | "contactAddress"
  | "contactName"
  | "contactEmail"
  | "contactPhone"
  | "serviceContent"
  | "serviceContentType"
  | "procurementContent"
  | "procurementRequirements"
  | "quotationLetter"
  | "quotationLetterType";

/** 综合评分法评审标准行（询比 v2：评审方法固定综合评分法）——id 仅供列表 key */
export type ScoringItem = {
  id: string;
  factor: string; // 评分因素
  score: string; // 分值
  criteria: string; // 评分标准
  note: string; // 说明
};

/**
 * 询比字段键（2026-10-29 模板 v2）：与 InternalBiddingFieldKey 同构，
 * 去 evaluationMethod/evaluationCommitteeCount；scoringItems 走 Draft 附加属性。
 */
export type InquiryPurchaseFieldKey =
  | "projectName"
  | "coverDate"
  | "projectOverview"
  | "maxPrice"
  | "submissionRequirements"
  | "submissionRequirementsType"
  | "qualificationRequirements"
  | "consortiumForm"
  | "consortiumFormType"
  | "documentPrice"
  | "responseSubmissionTime"
  | "bidOpeningPlace"
  | "contactAddress"
  | "contactName"
  | "contactEmail"
  | "contactPhone"
  | "supervisionDepartment"
  | "supervisionAddress"
  | "supervisionContact"
  | "supervisionPhone"
  | "responseDepositType"
  | "responseDepositAmount"
  | "responseDepositForm"
  | "responseDepositBankInfo"
  | "responseDepositOtherForm"
  | "responseDepositOtherRequirement"
  | "responseDepositNonRefundType"
  | "responseDepositNonRefundContent"
  | "performanceDepositType"
  | "performanceDepositAmount"
  | "performanceDepositForm"
  | "performanceDepositOtherForm"
  | "contractSubcontracting"
  | "contractSubcontractingType"
  | "siteSurvey"
  | "siteSurveyType"
  | "copyCount"
  | "businessRequirements"
  | "technicalRequirements"
  | "quotationLetter"
  | "quotationLetterType";

export type InternalBiddingFieldKey =
  | "projectName"
  | "coverDate"
  | "projectOverview"
  | "procurementContent"
  | "maxPrice"
  | "submissionRequirements"
  | "submissionRequirementsType"
  | "qualificationRequirements"
  | "consortiumForm"
  | "consortiumFormType"
  | "documentPrice"
  | "responseSubmissionTime"
  | "bidOpeningPlace"
  | "contactAddress"
  | "supervisionDepartment"
  | "supervisionAddress"
  | "supervisionContact"
  | "supervisionPhone"
  | "contactName"
  | "contactPhone"
  | "contactEmail"
  | "responseDepositType"
  | "responseDepositAmount"
  | "responseDepositForm"
  | "responseDepositBankInfo"
  | "responseDepositOtherForm"
  | "responseDepositOtherRequirement"
  | "responseDepositOtherRequirementType"
  | "responseDepositNonRefundType"
  | "responseDepositNonRefundContent"
  | "performanceDepositType"
  | "performanceDepositAmount"
  | "performanceDepositForm"
  | "performanceDepositOtherForm"
  | "evaluationMethod"
  | "evaluationCommitteeCount"
  | "contractSubcontracting"
  | "contractSubcontractingType"
  | "siteSurvey"
  | "siteSurveyType"
  | "copyCount"
  | "businessRequirements"
  | "technicalRequirements"
  | "quotationLetter"
  | "quotationLetterType";

export type InvitedBiddingFieldKey = InternalBiddingFieldKey;
// 公开招标（2026-11-20）：字段集与邀请招标完全一致
export type PublicBiddingFieldKey = InvitedBiddingFieldKey;

export type TenderFieldKey =
  | CompetitiveNegotiationFieldKey
  | SingleSourceFieldKey
  | InquiryPurchaseFieldKey
  | InternalBiddingFieldKey
  | InvitedBiddingFieldKey
  | PublicBiddingFieldKey
  | "scoringItems"; // 询比综合评分法评审标准（结构化行编辑器，值走 Draft.scoringItems）

export type CompetitiveNegotiationDraft = Record<
  CompetitiveNegotiationFieldKey,
  string
> & {
  quotationLetterTable?: TableData;
  /** 综合评分法评分标准（2026-11-24 用户裁定：谈判评审办法固定综合评分法并必填评分标准）。
   *  过渡期联合（2026-12-01 一体化 spec）：v2 快照为现行形状，旧四列行为存量——读端一律经
   *  ensureScoringSnapshotV2 归一，勿裸读裸判 */
  scoringItems?: ScoringStandardSnapshot | LegacyScoringItemRow[];
};

export type SingleSourceDraft = Record<SingleSourceFieldKey, string> & {
  quotationLetterTable?: TableData;
};

export type InquiryPurchaseDraft = Record<InquiryPurchaseFieldKey, string> & {
  quotationLetterTable?: TableData;
  scoringItems?: ScoringStandardSnapshot | LegacyScoringItemRow[];
};

export type InternalBiddingDraft = Record<InternalBiddingFieldKey, string> & {
  quotationLetterTable?: TableData;
  /** 综合评分法评分标准（2026-11-24 用户裁定：邀请/公开招标评标方法固定综合评分法并必填
   *  评分标准；竞价 INTERNAL_BIDDING 不使用、恒空）。过渡期联合，同上 */
  scoringItems?: ScoringStandardSnapshot | LegacyScoringItemRow[];
};

export type InvitedBiddingDraft = InternalBiddingDraft;
// 公开招标（2026-11-20）：问卷草稿与邀请招标同构
export type PublicBiddingDraft = InvitedBiddingDraft;

export type ReadyTenderDocumentType = "COMPETITIVE_NEGOTIATION" | "SINGLE_SOURCE" | "INQUIRY_PURCHASE" | "INTERNAL_BIDDING" | "INVITED_BIDDING" | "PUBLIC_BIDDING";

export type ReadyTenderDraft = CompetitiveNegotiationDraft | SingleSourceDraft | InquiryPurchaseDraft | InternalBiddingDraft | InvitedBiddingDraft | PublicBiddingDraft;

export type TenderDraftRecord = Partial<CompetitiveNegotiationDraft>;

export type TenderDraftsState = {
  COMPETITIVE_NEGOTIATION: CompetitiveNegotiationDraft;
  INTERNAL_BIDDING: InternalBiddingDraft;
  INQUIRY_PURCHASE: InquiryPurchaseDraft;
  SINGLE_SOURCE: SingleSourceDraft;
  INVITED_BIDDING: InvitedBiddingDraft;
  PUBLIC_BIDDING: PublicBiddingDraft;
};

export type TenderFieldConfig<K extends TenderFieldKey = TenderFieldKey> = {
  key: K;
  label: string;
  placeholder: string;
  multiline?: boolean;
  // "datetime" = datetime-local 选择器存「YYYY年MM月DD日HH:MM」（开标时间等时间字段，
  // 2026-09-09 起不支持文字）。"datetime-range"（起止双选择器，曾用于文件获取时间）已随
  // 该字段删除退役（2026-11-20 用户裁定）
  type?: "text" | "date" | "month" | "datetime" | "email" | "tel";
  aiPrompt?: string;
  composite?: {
    typeKey: TenderFieldKey;
    typeLabel: string;
    typeOptions: { value: string; label: string }[];
  };
  toggle?: {
    yesLabel: string;
    noLabel: string;
    yesValue: string;
    noValue?: string;
  };
  typeKey?: TenderFieldKey;
  select?: {
    options: { value: string; label: string }[];
    /** 多选（2026-11-24 用户裁定：响应/履约保证金形式）——chip 可多选toggle，
     *  值存逗号串（如 "cash,bank_guarantee"，存量单值兼容） */
    multiSelect?: boolean;
  };
  quotationType?: {
    options: { value: string; label: string }[];
  };
  // 综合评分法评审标准（询比 v2）：专用结构化评分行编辑器，值存 Draft.scoringItems
  scoring?: boolean;
};

export type TenderSectionConfig<
  S extends TenderSectionKey = TenderSectionKey,
  K extends TenderFieldKey = TenderFieldKey,
> = {
  key: S;
  title: string;
  description: string;
  fields: TenderFieldConfig<K>[];
};

export type TenderDocumentTypeMeta = {
  type: TenderDocumentType;
  label: string;
  availability: TenderTemplateAvailability;
  description: string;
};

export type TenderHistoryRecord = {
  id: string;
  documentType: TenderDocumentType;
  title: string;
  draftData: TenderDraftRecord;
  createdAt: string;
  updatedAt: string;
};
