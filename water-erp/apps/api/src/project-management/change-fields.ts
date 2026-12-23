/** 变更体系字段白名单与阶段闸门（2026-11-11 spec §2）。
 *  例外（2026-11-11 用户裁定）：供应商名单（biddingUnits/invitedSuppliers）、专家名单
 *  不纳入变更范畴——AI 识别可能不准需随时人工维护，走既有邀请/抽取流程卡。 */

export type ChangeFieldDef = {
  field: string;
  label: string;
  kind: 'text' | 'number' | 'datetime' | 'date';
  /** 写入目标：PMI=ProjectManagementItem（2026-11-11 用户裁定：变更范围=项目基本信息，采购文件域字段不入白名单）；
   *  DOC=采购文件本体（2026-11-20 变更采购文件）——值为「采购文件」阶段附件 id，
   *  不写 PMI 标量；实际换文件在变更公告发布时联动（建新 BidDocument + 旧文件禁下载）；
   *  ANN=公告字段（2026-12-07 03 卡下「采购/招标公告」变更区）——from=最新已发布采购公告
   *  metadata 同键值，不写任何业务表；命中即强制发布变更公告（铁律：公告区改了必发） */
  target: 'PMI' | 'DOC' | 'ANN';
};

/** 禁入白名单的字段（点名字段+提示去向；新名单字段加入这里） */
export const FORBIDDEN_FIELDS = ['biddingUnits', 'invitedSuppliers', 'experts'] as const;

export const CHANGE_FIELD_GROUPS = [
  {
    key: 'basic',
    zone: 'pre',
    label: '基本信息',
    // 2026-11-12 用户裁定：基本信息自建档（需求阶段）即存在且可改——锚点放宽到
    // PROCUREMENT_DEMAND，任何阶段指针下均解锁（标前分区闸仍兜底开标后锁死）
    stageKey: 'PROCUREMENT_DEMAND',
    fields: [
      { field: 'title', label: '项目名称', kind: 'text', target: 'PMI' },
      { field: 'procurementCategory', label: '采购类别', kind: 'text', target: 'PMI' },
      // 采购方式/预算金额已移出可变更范围（2026-11-12 用户裁定）——方式调整走再次采购流，
      // 预算调整立项侧管控；服务端 findFieldGroup 白名单同步拒绝
      { field: 'requesterName', label: '需求人', kind: 'text', target: 'PMI' },
      { field: 'requesterDepartment', label: '需求部门', kind: 'text', target: 'PMI' },
      { field: 'projectOverview', label: '项目概况', kind: 'text', target: 'PMI' },
      { field: 'initiationDate', label: '立项日期', kind: 'date', target: 'PMI' },
      { field: 'demandProject', label: '归属项目', kind: 'text', target: 'PMI' },
      { field: 'projectReason', label: '申请立项事由', kind: 'text', target: 'PMI' },
      { field: 'supplierRequirements', label: '对供方的主要要求', kind: 'text', target: 'PMI' },
    ],
  },
  {
    key: 'notice',
    zone: 'pre',
    label: '采购文件',
    stageKey: 'TENDER_DOCUMENT',
    fields: [
      { field: 'bidOpeningTime', label: '开标时间', kind: 'datetime', target: 'PMI' },
      // 变更采购文件（2026-11-20 用户裁定）：值=「采购文件」阶段附件 id；发布变更公告时
      // 换源联动（新建变更公告 BidDocument、旧采购公告文件禁下载、项目机会取新文件）
      { field: 'tenderDocument', label: '采购文件', kind: 'text', target: 'DOC' },
    ],
  },
  {
    // 公告字段组（2026-12-07 spec 2026-12-07-announcement-change-panel-design）：编辑面=03 卡下
    // 「采购/招标公告」区（变更弹窗不渲染本组）；字段键=公告草稿键（发布时随 finalDraft 全量
    // 落 metadata，故 from 直取最新已发布采购公告的同键值）。项目名称/项目概况/开标时间仍是
    // PMI 字段（basic/notice 组）——公告区提交时按 PMI 键路由，不在此重复登记。
    key: 'announcement',
    zone: 'pre',
    label: '采购公告',
    stageKey: 'PUBLIC_ANNOUNCEMENT',
    fields: [
      { field: 'maxPriceNumeric', label: '预算金额（元）', kind: 'number', target: 'ANN' },
      { field: 'scheduleRequirements', label: '工期要求', kind: 'text', target: 'ANN' },
      { field: 'registrationMethod', label: '供应商资格条件及采购文件获取', kind: 'text', target: 'ANN' },
      { field: 'announcementStart', label: '公示期（起）', kind: 'datetime', target: 'ANN' },
      { field: 'announcementEnd', label: '公示期（止）', kind: 'datetime', target: 'ANN' },
      { field: 'procurementTime', label: '采购时间', kind: 'datetime', target: 'ANN' },
      { field: 'openingLocation', label: '开标地点', kind: 'text', target: 'ANN' },
      { field: 'contactName', label: '联系人', kind: 'text', target: 'ANN' },
      { field: 'contactPhone', label: '联系电话', kind: 'text', target: 'ANN' },
      { field: 'contactEmail', label: '邮箱', kind: 'text', target: 'ANN' },
      { field: 'supervisionDepartment', label: '监督部门', kind: 'text', target: 'ANN' },
      { field: 'supervisionAddress', label: '监督地址', kind: 'text', target: 'ANN' },
      { field: 'supervisionContact', label: '监督联系人', kind: 'text', target: 'ANN' },
      { field: 'supervisionPhone', label: '监督电话', kind: 'text', target: 'ANN' },
    ],
  },
  {
    key: 'award',
    zone: 'post',
    label: '定标',
    stageKey: 'AWARD_DECISION',
    fields: [
      { field: 'awardedSupplier', label: '中标人', kind: 'text', target: 'PMI' },
    ],
  },
  {
    key: 'contract',
    zone: 'post',
    label: '合同',
    stageKey: 'CONTRACT',
    fields: [
      { field: 'contractNumber', label: '合同编号', kind: 'text', target: 'PMI' },
      { field: 'contractAmount', label: '合同金额', kind: 'number', target: 'PMI' },
      { field: 'paymentPerformance', label: '履约情况', kind: 'text', target: 'PMI' },
      // 合同签订时间（2026-12-22）：DateTime 列，值按北京零点构造——变更服务与 initiationDate 同一分支处理
      { field: 'contractSignDate', label: '签订时间', kind: 'date', target: 'PMI' },
    ],
  },
] as const satisfies ReadonlyArray<{
  key: 'basic' | 'award' | 'contract' | 'notice' | 'announcement';
  /** 标段分区（2026-11-12 用户裁定）：pre=标前（开标确认后锁死）；post=标后（开标确认前锁死） */
  zone: 'pre' | 'post';
  label: string;
  stageKey: string;
  fields: readonly ChangeFieldDef[];
}>;

/** 全阶段序（与 web PROCUREMENT_METHOD_STAGES 共同超集——判定只用相对顺序，方式差异不影响） */
const STAGE_ORDER = [
  'PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'SUPPLIER_INVITATION',
  'EXPERT_SELECTION', 'BID_EVALUATION', 'AWARD_DECISION', 'CONTRACT', 'DIRECT_PURCHASE_FILING',
];

/** 组是否解锁：当前阶段序 ≥ 组锚点序。currentStage 空（项目无阶段指针）视为刚立项——仅 basic 组可改。
 *  恒按 STAGE_ORDER 超集算相对序（与 web 侧同口径），不按项目自身阶段链——链会因
 *  ①include 未排序（DB 返回字母序，2026-11-12 SWHI-JJ-2026102302 实录：EXPERT_SELECTION
 *  被判在 TENDER_DOCUMENT 之前）②存量方式链缺锚点键（旧版直接采购链无 TENDER_DOCUMENT，
 *  indexOf 得 -1 恒锁）而失真。 */
export function stageReached(currentStage: string | null, groupStageKey: string): boolean {
  const cur = currentStage ? STAGE_ORDER.indexOf(currentStage) : STAGE_ORDER.indexOf('INITIATION');
  const need = STAGE_ORDER.indexOf(groupStageKey);
  return cur >= 0 && need >= 0 && cur >= need;
}

/** 字段 → 所属组（含锚点/标签，供闸门与 diff 记录用）；白名单外返回 undefined */
export function findFieldGroup(field: string) {
  return CHANGE_FIELD_GROUPS.find(g => g.fields.some(f => f.field === field));
}
