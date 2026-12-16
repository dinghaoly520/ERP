import {
  ANNOUNCEMENT_AVAILABILITY,
} from "@/lib/types/announcement";
import type {
  AnnouncementCategory,
  AnnouncementFieldConfig,
  AnnouncementFieldKey,
  InvitedBiddingAnnouncementDraft,
  PublicBiddingAnnouncementDraft,
  SingleSourceAnnouncementDraft,
  FailedBidAnnouncementDraft,
  WinningBidAnnouncementDraft,
  ChangeAddendumAnnouncementDraft,
  AnnouncementDraft,
} from "@/lib/types/announcement";
import { TENDER_DOCUMENT_TYPES } from "./templates";
import type { TenderDocumentType } from "@/lib/types/tender-write";

/** 公告类型与采购文件类型的匹配关系 */
export function getAvailableAnnouncementCategories(
  tenderType: TenderDocumentType | null,
): AnnouncementCategory[] {
  if (!tenderType) return [];
  return ANNOUNCEMENT_AVAILABILITY[tenderType] ?? [];
}

/** 根据采购文件类型获取对应的公告标签 */
export function getAnnouncementLabel(
  tenderType: TenderDocumentType,
  category: AnnouncementCategory,
): string {
  const tenderMeta = TENDER_DOCUMENT_TYPES.find((t) => t.type === tenderType);
  const tenderLabel = tenderMeta?.label ?? "";

  if (category === "procurement_document") {
    // 名称统一（2026-11-24 用户裁定）：招标两方式用法定名，其余四方式一律「X采购公告」
    // ——谈判此前落兜底 `${tenderLabel}公告`=「谈判文件公告」（tenderLabel 是采购文件名），
    // 与后端导出 typeLabel（tender-write.service.ts）对齐
    if (tenderType === "INVITED_BIDDING") return "邀请招标公告";
    // 公开招标（2026-11-24 用户裁定）：公告名称改「公开招标公告」（与「邀请招标公告」对仗）；
    // docx 文书内部标题仍「招标公告」法定口吻（2026-11-20 裁定，两面对象不同）
    if (tenderType === "PUBLIC_BIDDING") return "公开招标公告";
    if (tenderType === "INTERNAL_BIDDING") return "竞价采购公告";
    if (tenderType === "SINGLE_SOURCE") return "直接采购公告";
    if (tenderType === "INQUIRY_PURCHASE") return "询比采购公告";
    if (tenderType === "COMPETITIVE_NEGOTIATION") return "谈判采购公告";
  }
  if (category === "failed_bid") return "流标公告";
  if (category === "winning_bid") return "中标公告";
  if (category === "change_notice") return "变更公告";
  if (category === "addendum") return "补遗公告";

  return `${tenderLabel}公告`;
}


/** 异议渠道（2026-10-28 用户裁定撤销表单字段方案）：异议渠道的载体是发布时澄清说明的
 *  「异议」部分——冻结为 metadata.objectionContact，详情页单独展示；公告文段/表单不再要求填写。
 *  checklist（bid-notice-checklist.ts）已同步接受 objectionContact 作为要素齐备的判据。 */

export const SUPERVISION_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  {
    // 监督人置顶（2026-10-21 用户口径，与采购文件编写同序）：先选人再补部门/地址/电话
    key: "supervisionContact",
    label: "监督人",
    placeholder: "请填写监督人",
  },
  {
    key: "supervisionDepartment",
    label: "监督部门",
    placeholder: "请填写监督部门",
  },
  {
    key: "supervisionAddress",
    label: "监督地址",
    placeholder: "请填写监督地址",
  },
  {
    key: "supervisionPhone",
    label: "监督电话",
    placeholder: "请填写监督电话",
    type: "tel",
  },
];

// ─── 邀请招标公告 / 竞价采购公告 字段配置 ───

export const INVITED_OR_INTERNAL_BIDDING_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  {
    key: "projectName",
    label: "项目名称",
    placeholder: "请输入项目名称",
    autoFill: "projectName",
  },
  {
    key: "projectOverview",
    label: "项目概况和采购内容",
    placeholder: "请输入项目概况和采购内容",
    multiline: true,
    autoFill: "projectOverview",
    aiPrompt: "根据项目名称和招标文件中的项目信息，生成公告中的项目概况和采购内容。要求简洁概括项目背景、目标和采购范围。不要使用#、*等符号，不要出现空行。",
  },
  {
    key: "maxPriceNumeric",
    label: "最高限价（小写）",
    // 2026-12-02 用户裁定：支持填文字（如「详见采购文件」）——填文字时公告不再套
    // 「人民币…整（¥…）（含税价）」句式，整句直显「最高限价：原文」
    placeholder: "数字或文字，如 350000、详见采购文件",
    autoFill: "maxPrice",
  },
  {
    key: "scheduleRequirementsType",
    label: "工期及进度要求",
    placeholder: "",
    select: {
      options: [
        { value: "none", label: "无" },
        { value: "have", label: "有" },
      ],
    },
  },
  {
    key: "scheduleRequirements",
    label: "工期及进度要求内容",
    placeholder: "请输入工期及进度要求",
    multiline: true,
    aiPrompt: "依据项目基本信息与采购文件（采购内容、供货/服务范围、安装调试要求、工期相关约定）生成本项目工期及进度要求：分条编号列出，不超过 4 条，每条一句话；工期天数等数字须依据项目实际推定并明确单位（日历天/工作日）；逻辑顺序=供货完成→安装调试→验收→工期调整。不要使用#、*等符号，不要出现空行，不要输出与工期进度无关的内容。",
  },
  {
    key: "registrationMethod",
    label: "供应商资格条件及采购文件获取",
    placeholder: "请输入供应商资格条件及采购文件获取",
    multiline: true,
    // 2026-11-12 用户裁定（二轮细化）：严格分行——参与方式行 + 资格条件编号行；
    // 骨架项固定，AI 仅提炼第 5 项项目特定条件与第 6 项联合体立场，不编造附件内容
    // （2026-12-14 文书裁定：栏目名去「报名」，「确认投标意向」改「确认拟参与」）
    aiPrompt: "生成公告「供应商资格条件及采购文件获取」，严格按以下分行结构输出、不得增减行序外文字：\n参与方式：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目、确认拟参与和文件投递。\n资格条件：1.持有有效营业执照或事业单位法人证书；\n2.未被“国家企业信用信息公示系统”列入严重违法失信名单；\n3.未被“信用中国”网站列入严重失信名单；\n4.符合法律、行政法规规定的其他条件；\n5.[综合项目基本信息与采购文件的特定资格要求、技术要求，提炼为一句话，以分号结尾；遇“见附件”类引用改写为概括表述，不得编造附件内容]；\n6.[联合体立场：按采购文件表述；无明确表述则写“不接受联合体”，动词随采购方式（参加谈判/参加投标/参加报价）]。\n除上述7行外不要输出任何内容；不要使用#、*等符号。",
  },
  {
    // 2026-10-21 合并单行（用户口径）：起/止两个时间选择器形成时间段。键仍为 announcementStart/
    // announcementEnd 各存 ISO（天数自算/预览/docx 下游不变；止点 2026-09-21 起支持选到时分）
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  {
    key: "bidOpeningTime",
    label: "开标时间",
    // 2026-10-21 用户口径：与采购文件模板统一——仅支持时间选择，不再允许填写文字
    placeholder: "选择日期时间",
    type: "datetime-local",
  },
  {
    key: "openingLocation",
    label: "开标地点",
    // 2026-11-12 用户裁定：公告开标地点改为可输入（与采购文件编写一致）；
    // 预填公司维护值（公司信息管理·开标地点），未维护留空手填
    placeholder: "请输入开标地点",
  },
  {
    key: "contactName",
    label: "联系人",
    placeholder: "请填写联系人",
    autoFill: "contactName",
  },
  {
    key: "contactPhone",
    label: "联系电话",
    placeholder: "请填写联系电话",
    type: "tel",
    autoFill: "contactPhone",
  },
  {
    key: "contactEmail",
    label: "联系邮箱",
    placeholder: "请填写联系邮箱",
    type: "email",
    autoFill: "contactEmail",
  },
  ...SUPERVISION_ANNOUNCEMENT_FIELDS,
  {
    key: "signatureDate",
    label: "落款日期",
    placeholder: "选择日期",
    type: "date",
  },
];

// ─── 公开招标公告 字段配置（2026-11-20 模板适配） ───
// 法定口吻模板无「供应商资格条件及采购文件获取」（原「报名方式及条件」）——拆为 资格审查方式/资格条件/招标文件获取 三字段，
// 插在工期及进度要求之后（对应模板 二之 3、三、四 节）；其余字段与邀请招标公告同源

const PUBLIC_QUALIFICATION_REVIEW_FIELD: AnnouncementFieldConfig = {
  key: "qualificationReviewMethod",
  label: "资格审查方式",
  placeholder: "",
  select: {
    options: [
      { value: "资格后审", label: "资格后审" },
      { value: "资格预审", label: "资格预审" },
    ],
  },
};

const PUBLIC_QUALIFICATION_CONDITIONS_FIELD: AnnouncementFieldConfig = {
  key: "qualificationConditions",
  label: "资格条件",
  placeholder: "请输入资格条件",
  multiline: true,
  autoFill: "qualificationRequirements",
  // 骨架同「供应商资格条件及采购文件获取」的资格条件编号行（2026-11-12 裁定口径），AI 仅提炼 5/6 两项
  aiPrompt:
    "生成招标公告「资格条件」，严格按编号行结构输出、不得增减行序外文字：\n1.持有有效营业执照或事业单位法人证书；\n2.未被“国家企业信用信息公示系统”列入严重违法失信名单；\n3.未被“信用中国”网站列入严重失信名单；\n4.符合法律、行政法规规定的其他条件；\n5.[综合项目基本信息与招标文件的特定资格要求、技术要求，提炼为一句话，以分号结尾；遇“见附件”类引用改写为概括表述，不得编造附件内容]；\n6.[联合体立场：按招标文件表述；无明确表述则写“不接受联合体投标”。]。\n除上述6行外不要输出任何内容；不要使用#、*等符号。",
};

const PUBLIC_DOCUMENT_ACQUISITION_FIELD: AnnouncementFieldConfig = {
  key: "documentAcquisition",
  label: "招标文件获取",
  placeholder: "请输入招标文件获取方式",
  multiline: true,
  aiPrompt:
    "生成招标公告「招标文件获取」一段话：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目，在招标公告公示期间下载招标文件。一至两句话概括获取渠道与时间口径，不要使用#、*等符号，不要出现空行。",
};

export const PUBLIC_BIDDING_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] =
  INVITED_OR_INTERNAL_BIDDING_ANNOUNCEMENT_FIELDS.filter(
    (f) => f.key !== "registrationMethod",
  ).flatMap((f) => {
    // 字段序对齐模板：资格审查方式在工期及进度要求之前（模板 二 之 3 先于工期），
    // 资格条件/招标文件获取随后（模板 三/四）
    if (f.key === "scheduleRequirementsType") {
      return [PUBLIC_QUALIFICATION_REVIEW_FIELD, f];
    }
    if (f.key === "scheduleRequirements") {
      return [f, PUBLIC_QUALIFICATION_CONDITIONS_FIELD, PUBLIC_DOCUMENT_ACQUISITION_FIELD];
    }
    return [f];
  });

// ─── 直接采购公告 字段配置 ───

export const SINGLE_SOURCE_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  {
    key: "projectName",
    label: "项目名称",
    placeholder: "请输入项目名称",
    autoFill: "projectName",
  },
  {
    key: "projectOverview",
    label: "项目概况和采购内容",
    placeholder: "请输入项目概况和采购内容",
    multiline: true,
    autoFill: "projectOverview",
    aiPrompt: "根据项目名称和招标文件中的项目信息，生成直接采购公告中的项目概况和采购内容。要求简洁概括项目背景、目标、采购范围和采购内容。不要使用#、*等符号，不要出现空行。",
  },
  {
    key: "maxPriceNumeric",
    label: "预算金额（小写）",
    // 同采购公告（2026-12-02）：支持填文字，文字时整句直显「拟采购货物预算金额：原文」
    placeholder: "数字或文字，如 680000、详见采购文件",
    autoFill: "maxPrice",
  },
  {
    key: "argumentOpinion",
    label: "论证意见",
    placeholder: "请输入论证意见",
    multiline: true,
    aiPrompt: "根据项目名称、采购内容和拟定供应商信息，生成单一来源采购的论证意见。说明为什么只能从该供应商采购，包含技术唯一性、专利专有性、延续性等论证理由。不要使用#、*等符号，不要出现空行。",
  },
  {
    key: "supplierName",
    label: "拟定供应商名称",
    placeholder: "请输入供应商名称",
    autoFill: "supplierName",
  },
  {
    key: "supplierAddress",
    label: "拟定供应商地址",
    placeholder: "请输入供应商地址",
    multiline: true,
    aiPrompt: "根据拟定供应商名称，生成供应商的详细地址信息。格式为：省+市+区+详细地址。只输出地址，不要其他说明。",
  },
  {
    // 2026-10-21 合并单行（用户口径）：起/止两个时间选择器形成时间段（同直接采购模板）
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  {
    key: "announcementDays",
    label: "公示期（天数）",
    placeholder: "自动计算",
    autoFill: "announcementDays",
  },
  {
    key: "procurementTime",
    label: "采购时间",
    autoFill: "procurementTime",
    placeholder: "选择日期时间",
    type: "datetime-local",
  },
    {
      key: "openingLocation",
      label: "采购地点",
      placeholder: "请输入采购地点",
    },
  ...SUPERVISION_ANNOUNCEMENT_FIELDS,
  {
    key: "signatureDate",
    label: "落款日期",
    placeholder: "选择日期",
    type: "date",
  },
];

// ─── 流标公告 字段配置 ───

export const FAILED_BID_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  {
    key: "projectName",
    label: "项目名称",
    placeholder: "请输入项目名称",
    autoFill: "projectName",
  },
  {
    key: "projectBriefDescription",
    label: "项目简要说明",
    placeholder: "请输入项目简要说明",
    multiline: true,
    aiPrompt: "根据招标文件中的项目名称、项目概况和采购内容，生成流标公告中的项目简要说明。要求用1-3句话概括项目基本信息和采购范围。不要使用#、*等符号，不要出现空行。",
  },
  {
    key: "bidOpeningTime",
    label: "开标时间",
    // 2026-10-21 用户口径：与采购文件模板统一——仅支持时间选择，不再允许填写文字
    placeholder: "选择日期时间",
    type: "datetime-local",
  },
  {
    key: "openingLocation",
    label: "开标地点",
    // 2026-11-12 用户裁定：公告开标地点改为可输入（与采购文件编写一致）；
    // 预填公司维护值（公司信息管理·开标地点），未维护留空手填
    placeholder: "请输入开标地点",
  },
  {
    key: "resultInfo",
    label: "流标原因",
    placeholder: "请输入流标原因",
    multiline: true,
    aiPrompt: "根据项目信息生成流标公告中的流标原因。说明流标的具体原因，如：有效投标不足法定家数、所有投标超过最高限价、投标人资格不符等。要求简明扼要。不要使用#、*等符号，不要出现空行。",
  },
  {
    // 2026-11-06 用户裁定：流标/中标公告公示期限改为起止选择（与采购公告同款控件），
    // 所选止点=公开端内容显示窗口（发布直供后端 publicityEnd，期满标题壳）
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  ...SUPERVISION_ANNOUNCEMENT_FIELDS,
  {
    key: "signatureDate",
    label: "落款日期",
    placeholder: "选择日期",
    type: "date",
  },
];

// ─── 中标公告 字段配置 ───

export const WINNING_BID_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  {
    key: "projectName",
    label: "项目名称",
    placeholder: "请输入项目名称",
    autoFill: "projectName",
  },
  {
    key: "projectBriefDescription",
    label: "项目简要说明",
    placeholder: "请输入项目简要说明",
    multiline: true,
    aiPrompt: "根据招标文件中的项目名称、项目概况和采购内容，生成中标公告中的项目简要说明。要求用1-3句话概括项目基本信息和采购范围。不要使用#、*等符号，不要出现空行。",
  },
  {
    key: "maxPrice",
    label: "最高限价（小写）",
    // 同采购公告（2026-12-02）：支持填文字，文字时整句直显「最高限价原文」
    placeholder: "数字或文字，如 350000、详见采购文件",
    autoFill: "maxPrice",
  },
  {
    key: "bidOpeningTime",
    label: "开标时间",
    // 2026-10-21 用户口径：与采购文件模板统一——仅支持时间选择，不再允许填写文字
    placeholder: "选择日期时间",
    type: "datetime-local",
  },
  {
    key: "openingLocation",
    label: "开标地点",
    // 2026-11-12 用户裁定：公告开标地点改为可输入（与采购文件编写一致）；
    // 预填公司维护值（公司信息管理·开标地点），未维护留空手填
    placeholder: "请输入开标地点",
  },
  // Bidder fields are handled dynamically — see BidderEditor in announcement-dialog
  {
    key: "bidder1RemarkType",
    label: "备注",
    placeholder: "",
    select: {
      options: [
        { value: "最低价中标", label: "最低价中标" },
        { value: "综合评分中标", label: "综合评分中标" },
        { value: "手动填入", label: "手动填入" },
      ],
    },
  },
  {
    key: "bidder1Remark",
    label: "备注内容",
    placeholder: "请输入备注内容",
  },
  {
    // 2026-11-06 用户裁定：公示期（异议期）自动文案改为公示期限起止选择（与采购公告/流标公告同款），
    // 所选止点=公开端内容显示窗口；正文「公示期限：」由起止区间生成
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  // 监督举报（2026-12-04 用户裁定：中标公告模板此节无「监督部门」行——首行为采购人、
  // 仅地址/联系人/监督电话三项；表单不收集监督部门。草稿键仍在（监督条目选择整块四键写入）
  ...SUPERVISION_ANNOUNCEMENT_FIELDS.filter((f) => f.key !== "supervisionDepartment"),
  {
    key: "signatureDate",
    label: "落款日期",
    placeholder: "选择日期",
    type: "date",
  },
];

// ─── 获取字段配置 ───

// ─── 变更公告 字段配置（2026-11-11 变更体系；2026-11-12 拆分：两类各自表单与文案）───
//     轮次/理由/内容由变更弹窗经 initialDraftPatch 注入，公示期/监督块/落款与流标公告同款
export const CHANGE_NOTICE_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  { key: "projectName", label: "项目名称", placeholder: "请输入项目名称", autoFill: "projectName" },
  { key: "projectCode", label: "项目编号", placeholder: "请输入项目编号" },
  { key: "changeRound", label: "变更轮次", placeholder: "自动带入，可修改" },
  // 开标时间（2026-12-08 用户裁定）：变更/补遗公告必须载明——未调整=当前生效值（自动带入），调整=新值
  { key: "bidOpeningTime", label: "开标时间", placeholder: "自动带入，可修改", type: "datetime-local" },
  { key: "changeReason", label: "变更理由", placeholder: "自动带入，可修改", multiline: true },
  { key: "changeContent", label: "变更内容", placeholder: "自动带入，可修改", multiline: true },
  {
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  ...SUPERVISION_ANNOUNCEMENT_FIELDS,
  { key: "signatureDate", label: "落款日期", placeholder: "选择日期", type: "date" },
];

// ─── 补遗公告 字段配置：轮次叫补遗轮次、事由/内容为补遗口径 ───
export const ADDENDUM_ANNOUNCEMENT_FIELDS: AnnouncementFieldConfig[] = [
  { key: "projectName", label: "项目名称", placeholder: "请输入项目名称", autoFill: "projectName" },
  { key: "projectCode", label: "项目编号", placeholder: "请输入项目编号" },
  { key: "changeRound", label: "补遗轮次", placeholder: "自动带入，可修改" },
  // 开标时间（2026-12-08 用户裁定）：变更/补遗公告必须载明——未调整=当前生效值（自动带入），调整=新值
  { key: "bidOpeningTime", label: "开标时间", placeholder: "自动带入，可修改", type: "datetime-local" },
  { key: "changeReason", label: "补遗事由", placeholder: "请输入补遗事由", multiline: true },
  { key: "changeContent", label: "补遗内容", placeholder: "请输入补充说明正文", multiline: true },
  {
    key: "announcementStart",
    label: "公示期",
    placeholder: "请选择起止时间",
    type: "datetime-range",
    rangeEndKey: "announcementEnd",
  },
  ...SUPERVISION_ANNOUNCEMENT_FIELDS,
  { key: "signatureDate", label: "落款日期", placeholder: "选择日期", type: "date" },
];

export function getAnnouncementFields(
  tenderType: TenderDocumentType,
  category: AnnouncementCategory,
): AnnouncementFieldConfig[] {
  if (category === "procurement_document") {
    if (tenderType === "SINGLE_SOURCE") {
      return SINGLE_SOURCE_ANNOUNCEMENT_FIELDS;
    }
    // 公开招标（2026-11-20 模板适配）：法定口吻三字段替「供应商资格条件及采购文件获取」
    if (tenderType === "PUBLIC_BIDDING") {
      return PUBLIC_BIDDING_ANNOUNCEMENT_FIELDS;
    }
    // INVITED_BIDDING / INTERNAL_BIDDING / INQUIRY_PURCHASE share the same fields
    return INVITED_OR_INTERNAL_BIDDING_ANNOUNCEMENT_FIELDS;
  }
  if (category === "failed_bid") {
    return FAILED_BID_ANNOUNCEMENT_FIELDS;
  }
  if (category === "winning_bid") {
    return WINNING_BID_ANNOUNCEMENT_FIELDS;
  }
  if (category === "change_notice") {
    return CHANGE_NOTICE_ANNOUNCEMENT_FIELDS;
  }
  if (category === "addendum") {
    return ADDENDUM_ANNOUNCEMENT_FIELDS;
  }
  return [];
}

// ─── 创建空草稿 ───

export function createEmptyInvitedBiddingAnnouncementDraft(): InvitedBiddingAnnouncementDraft {
  return {
    projectName: "",
    projectOverview: "",
    maxPriceChinese: "",
    maxPriceNumeric: "",
    scheduleRequirements: "",
    scheduleRequirementsType: "",
    registrationMethod: "",
    announcementStart: "",
    announcementEnd: "",
    bidOpeningTime: "",
    openingLocation: "",
    bidOpeningTimeType: "",
    contactName: "",
    contactPhone: "",
    contactEmail: "",
    supervisionDepartment: "",
    supervisionAddress: "",
    supervisionContact: "",
    supervisionPhone: "",
    signatureDate: "",
  };
}

export function createEmptySingleSourceAnnouncementDraft(): SingleSourceAnnouncementDraft {
  return {
    projectName: "",
    projectOverview: "",
    maxPriceChinese: "",
    maxPriceNumeric: "",
    argumentOpinion: "",
    supplierName: "",
    supplierAddress: "",
    announcementStart: "",
    announcementEnd: "",
    announcementDays: "",
    procurementTime: "",
    openingLocation: "",
    supervisionDepartment: "",
    supervisionAddress: "",
    supervisionContact: "",
    supervisionPhone: "",
    signatureDate: "",
  };
}

export function createEmptyFailedBidAnnouncementDraft(): FailedBidAnnouncementDraft {
  return {
    projectName: "",
    projectBriefDescription: "",
    bidOpeningTime: "",
    bidOpeningTimeType: "",
    openingLocation: "",
    resultInfo: "",
    announcementStart: "",
    announcementEnd: "",
    supervisionDepartment: "",
    supervisionAddress: "",
    supervisionContact: "",
    supervisionPhone: "",
    signatureDate: "",
  };
}

export function createEmptyWinningBidAnnouncementDraft(): WinningBidAnnouncementDraft {
  return {
    projectName: "",
    projectBriefDescription: "",
    maxPrice: "",
    maxPriceChinese: "",
    bidOpeningTime: "",
    bidOpeningTimeType: "",
    openingLocation: "",
    bidder1Name: "",
    bidder1Price: "",
    bidder1Remark: "",
    bidder1RemarkType: "",
    bidderPriceMode: "",
    bidder1Winner: "",
    bidder2Winner: "",
    bidder3Winner: "",
    bidder2Name: "",
    bidder2Price: "",
    bidder3Name: "",
    bidder3Price: "",
    signatureDate: "",
    announcementStart: "",
    announcementEnd: "",
    supervisionDepartment: "",
    supervisionAddress: "",
    supervisionContact: "",
    supervisionPhone: "",
  };
}

/** 变更/补遗公告空草稿（2026-12-07 补齐——此前误挂流标空壳，change 域字段靠
 *  变更弹窗 initialDraftPatch 动态混入，联合类型外字段无类型保障） */
export function createEmptyChangeAddendumAnnouncementDraft(): ChangeAddendumAnnouncementDraft {
  return {
    projectName: "",
    projectCode: "",
    changeRound: "",
    bidOpeningTime: "",
    bidOpeningTimeType: "",
    changeReason: "",
    changeContent: "",
    announcementStart: "",
    announcementEnd: "",
    supervisionDepartment: "",
    supervisionAddress: "",
    supervisionContact: "",
    supervisionPhone: "",
    signatureDate: "",
  };
}

export function createEmptyAnnouncementDraft(
  tenderType: TenderDocumentType,
  category: AnnouncementCategory,
): AnnouncementDraft {
  if (category === "procurement_document") {
    if (tenderType === "SINGLE_SOURCE") {
      return createEmptySingleSourceAnnouncementDraft();
    }
    // 公开招标（2026-11-20 模板适配）：同邀请招标草稿 + 法定口吻三字段、无供应商资格条件及采购文件获取
    if (tenderType === "PUBLIC_BIDDING") {
      return {
        ...createEmptyInvitedBiddingAnnouncementDraft(),
        registrationMethod: undefined,
        qualificationReviewMethod: "",
        qualificationConditions: "",
        documentAcquisition: "",
      } as PublicBiddingAnnouncementDraft;
    }
    // INVITED_BIDDING / INTERNAL_BIDDING / INQUIRY_PURCHASE share the same draft shape
    return createEmptyInvitedBiddingAnnouncementDraft();
  }
  if (category === "failed_bid") {
    return createEmptyFailedBidAnnouncementDraft();
  }
  if (category === "winning_bid") {
    return createEmptyWinningBidAnnouncementDraft();
  }
  if (category === "change_notice" || category === "addendum") {
    return createEmptyChangeAddendumAnnouncementDraft();
  }
  return createEmptyFailedBidAnnouncementDraft();
}

// ─── 自动填充映射 ───

/**
 * Auto-fill mapping: announcement field keys -> tender draft field keys.
 * When the announcement dialog opens, matching tender draft values are copied.
 */
export const ANNOUNCEMENT_AUTO_FILL: Record<string, string> = {
  projectName: "projectName",
  projectOverview: "projectOverview",
  maxPriceNumeric: "maxPrice",
  maxPrice: "maxPrice",
  contactName: "contactName",
  contactPhone: "contactPhone",
  contactEmail: "contactEmail",
  supplierName: "supplierName",
  supplierAddress: "supplierAddress",
  argumentOpinion: "argumentOpinion",
  announcementDays: "announcementDays",
  procurementTime: "procurementTime",
  signatureDate: "signatureDate",
  // 监督块（2026-11-16 用户裁定：公告自动引入采购文件中的监督人）——
  // 采购文件草稿四字段同名直映，仅填公告侧空缺；公司信息管理值退居兜底
  supervisionDepartment: "supervisionDepartment",
  supervisionAddress: "supervisionAddress",
  supervisionContact: "supervisionContact",
  supervisionPhone: "supervisionPhone",
  // 开标地点（2026-11-16）：公告自动引入采购文件的开标地点（草稿键 bidOpeningPlace）——
  // 与监督块同裁定；公司信息管理维护值退居兜底
  openingLocation: "bidOpeningPlace",
};

/**
 * Apply auto-fill: copy matching fields from tender draft to announcement draft.
 */
export function applyAutoFill(
  draft: AnnouncementDraft,
  tenderDraft: Record<string, string>,
  fields: AnnouncementFieldConfig[],
): AnnouncementDraft {
  const result = { ...draft } as Record<string, string>;

  for (const field of fields) {
    const tenderKey = ANNOUNCEMENT_AUTO_FILL[field.key];
    if (tenderKey && tenderDraft[tenderKey]?.trim()) {
      // Only auto-fill if the announcement field is empty
      if (!result[field.key]?.trim()) {
        result[field.key] = tenderDraft[tenderKey];
      }
    }
  }

  // Auto-calculate Chinese uppercase from numeric price if available
  const numericPrice = result.maxPriceNumeric || result.maxPrice || "";
  if (numericPrice.trim() && !result.maxPriceChinese?.trim()) {
    result.maxPriceChinese = numberToChineseAmount(numericPrice);
  }

  return result as AnnouncementDraft;
}

/**
 * 金额文字模式判定（2026-12-02 用户裁定）：公告金额字段支持填文字（如「详见采购文件」「面议」）。
 * 纯数字（整数/小数）走「人民币大写（¥小写）（含税价）」句式不变；含任何非数字字符即文字模式，
 * 预览/导出整句直显原文（「最高限价：原文」），不再生成大写。预览组件与后端导出计划
 * （tender-write.template.ts isTextAmount）双端同口径，勿单边改判定。
 */
export function isTextAmount(v?: string | null): boolean {
  const t = (v ?? '').trim();
  return t !== '' && !/^\d+(\.\d+)?$/.test(t);
}

/**
 * Convert numeric amount to Chinese uppercase (e.g. 1111.00 → 壹仟壹佰壹拾壹元)
 * - 小数点后全零则忽略，不读角分
 * - 不加"整"
 * - 仅纯数字串换算（2026-12-02）：「132万」类文字此前 parseFloat=132 会生成假大写
 *   （壹佰叁拾贰元）——文字金额走 isTextAmount 整句直显，此处返回空串
 */
export function numberToChineseAmount(numStr: string): string {
  if (!/^\s*\d+(\.\d+)?\s*$/.test(numStr ?? '')) return "";
  const amount = parseFloat(numStr);
  if (isNaN(amount) || amount < 0) return "";
  if (amount === 0) return "零元";

  const digits = ["零", "壹", "贰", "叁", "肆", "伍", "陆", "柒", "捌", "玖"];
  const units = ["", "拾", "佰", "仟"];
  const bigUnits = ["", "万", "亿"];

  const parts = numStr.split(".");
  const intStr = parts[0] || "0";
  let result = "";

  const intNum = parseInt(intStr, 10);
  if (intNum > 0) {
    const groups: string[] = [];
    let remaining = intNum;
    while (remaining > 0) {
      groups.push(String(remaining % 10000).padStart(4, "0"));
      remaining = Math.floor(remaining / 10000);
    }

    for (let gi = groups.length - 1; gi >= 0; gi--) {
      const group = groups[gi];
      let groupResult = "";
      let allZero = true;
      for (let i = 0; i < 4; i++) {
        const d = parseInt(group[i], 10);
        if (d !== 0) {
          allZero = false;
          if (groupResult.endsWith("零")) {
            groupResult = groupResult.slice(0, -1);
          }
          groupResult += digits[d] + units[3 - i];
        } else if (!groupResult.endsWith("零") && groupResult.length > 0) {
          groupResult += "零";
        }
      }
      if (groupResult.endsWith("零")) {
        groupResult = groupResult.slice(0, -1);
      }
      if (!allZero) {
        result += groupResult + bigUnits[gi];
      } else if (result.length > 0 && !result.endsWith("零")) {
        result += "零";
      }
    }
    result += "元";
  }

  // Only read decimal part when it has non-zero digits
  if (parts[1]) {
    const jiao = parseInt(parts[1][0] || "0", 10);
    const fen = parseInt(parts[1][1] || "0", 10);
    if (jiao > 0 || fen > 0) {
      if (jiao > 0) result += digits[jiao] + "角";
      else if (intNum > 0) result += "零";
      if (fen > 0) result += digits[fen] + "分";
    }
  }

  return result;
}
