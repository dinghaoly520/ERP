import { PROCUREMENT_CATEGORY_OPTIONS } from '@/lib/types/project-management';
/**
 * 变更字段白名单（前端镜像）——与 apps/api/src/project-management/change-fields.ts 同源，
 * 改动必须两端同步（后端为权威闸，前端仅作表单分组/禁用展示）。
 * 2026-11-11 变更体系 spec §2：基本信息全部纳入；供应商/专家名单例外走流程卡维护。
 */

export type ChangeFieldDef = {
  field: string;
  label: string;
  kind: 'text' | 'number' | 'datetime' | 'date';
  /** ANN=公告字段（2026-12-07 03 卡下「采购/招标公告」变更区）——from=最新已发布采购公告
   *  metadata 同键值，不写业务表；命中即强制发布变更公告 */
  target: 'PMI' | 'BID' | 'DOC' | 'ANN';
  /** 下拉选项（2026-11-11 用户裁定：采购类别用下拉）——仅前端表单渲染用，后端闸不感知 */
  options?: string[];
  /** 实体名单选择器（归属项目=项目清单，2026-11-11）：渲染走 SearchSelect，后端闸不感知。
   *  datetime-range（曾用于文件获取时间）已随字段退役移除（2026-11-20）。
   *  tender-doc（2026-11-20 变更采购文件）：从「采购文件」阶段附件单选新文件。 */
  widget?: 'search-select' | 'tender-doc';
  /** 多行文本（长段落字段如项目概况）——渲染为加高文本域 */
  multiline?: boolean;
  /** 整行占位（2 列栅格跨双列，长段落字段） */
  fullRow?: boolean;
  /** AI 预填来源：tender-overview=采购文件提取（dryRun）；initiation=立项文件优化（两字段一次返回） */
  aiAssist?: 'tender-overview' | 'initiation';
}

export type ChangeFieldGroup = {
  key: 'basic' | 'award' | 'contract' | 'notice' | 'announcement';
  /** 标段分区（2026-11-12 用户裁定）：pre=标前（开标确认后锁死）；post=标后（开标确认前锁死） */
  zone: 'pre' | 'post';
  label: string;
  stageKey: string;
  stageLabel: string;
  fields: ChangeFieldDef[];
};

export const CHANGE_FIELD_GROUPS: ChangeFieldGroup[] = [
  {
    key: 'basic',
    zone: 'pre',
    label: '基本信息',
    // 2026-11-12 用户裁定：基本信息自建档（需求阶段）即存在且可改——锚点放宽到
    // PROCUREMENT_DEMAND，任何阶段指针下均解锁（标前分区闸仍兜底开标后锁死）
    stageKey: 'PROCUREMENT_DEMAND',
    stageLabel: '采购立项',
    fields: [
      { field: 'title', label: '项目名称', kind: 'text', target: 'PMI' },
      { field: 'procurementCategory', label: '采购类别', kind: 'text', target: 'PMI', options: PROCUREMENT_CATEGORY_OPTIONS },
      // 采购方式/预算金额已移出可变更范围（2026-11-12 用户裁定，与后端注册表同步）
      { field: 'requesterName', label: '需求人', kind: 'text', target: 'PMI' },
      { field: 'requesterDepartment', label: '需求部门', kind: 'text', target: 'PMI' },
      { field: 'projectOverview', label: '项目概况', kind: 'text', target: 'PMI', multiline: true, fullRow: true, aiAssist: 'tender-overview' },
      { field: 'initiationDate', label: '立项日期', kind: 'date', target: 'PMI' },
      { field: 'demandProject', label: '归属项目', kind: 'text', target: 'PMI', widget: 'search-select' },
      { field: 'projectReason', label: '申请立项事由', kind: 'text', target: 'PMI', multiline: true, fullRow: true, aiAssist: 'initiation' },
      { field: 'supplierRequirements', label: '对供方的主要要求', kind: 'text', target: 'PMI', multiline: true, fullRow: true, aiAssist: 'initiation' },
    ],
  },
  {
    key: 'notice',
    zone: 'pre',
    label: '采购文件',
    stageKey: 'TENDER_DOCUMENT',
    stageLabel: '采购文件',
    fields: [
      { field: 'bidOpeningTime', label: '开标时间', kind: 'datetime', target: 'PMI', aiAssist: 'tender-overview' },
      // 变更采购文件（2026-11-20 用户裁定，与后端注册表同步）：从「采购文件」阶段附件单选
      // 新文件；登记后强制走变更公告（发布优先），发布时自动换源联动
      { field: 'tenderDocument', label: '采购文件', kind: 'text', target: 'DOC', widget: 'tender-doc', fullRow: true },
    ],
  },
  {
    // 公告字段组（2026-12-07，与后端注册表同步）：编辑面=03 卡下「采购/招标公告」区
    // （变更弹窗过滤本组不渲染）；字段键=公告草稿键（发布时随 finalDraft 全量落 metadata）
    key: 'announcement',
    zone: 'pre',
    label: '采购公告',
    stageKey: 'PUBLIC_ANNOUNCEMENT',
    stageLabel: '采购公告公示',
    fields: [
      { field: 'maxPriceNumeric', label: '预算金额（元）', kind: 'number', target: 'ANN' },
      // 工期要求/供应商资格条件及采购文件获取（2026-12-07 用户裁定）：AI 提取并优化——散文字段，走
      // extractTenderFields 的公告字段 AI 分支（只返回不落库，登记时统一留痕）
      { field: 'scheduleRequirements', label: '工期要求', kind: 'text', target: 'ANN', multiline: true, fullRow: true, aiAssist: 'tender-overview' },
      { field: 'registrationMethod', label: '供应商资格条件及采购文件获取', kind: 'text', target: 'ANN', multiline: true, fullRow: true, aiAssist: 'tender-overview' },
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
    stageLabel: '定标',
    fields: [
      { field: 'awardedSupplier', label: '中标人', kind: 'text', target: 'PMI' },
    ],
  },
  {
    key: 'contract',
    zone: 'post',
    label: '合同',
    stageKey: 'CONTRACT',
    stageLabel: '合同',
    fields: [
      { field: 'contractNumber', label: '合同编号', kind: 'text', target: 'PMI' },
      { field: 'contractAmount', label: '合同金额', kind: 'number', target: 'PMI' },
      { field: 'paymentPerformance', label: '履约情况', kind: 'text', target: 'PMI', multiline: true, fullRow: true },
      // 合同签订时间（2026-12-22，与后端注册表同步）：DateTime 列——弹窗按纯日期控件渲染，提交经 localInputToIso 转北京零点 ISO
      { field: 'contractSignDate', label: '签订时间', kind: 'date', target: 'PMI' },
    ],
  },
];

const STAGE_ORDER = [
  'PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'SUPPLIER_INVITATION',
  'EXPERT_SELECTION', 'BID_EVALUATION', 'AWARD_DECISION', 'CONTRACT', 'DIRECT_PURCHASE_FILING',
];

/** 组解锁判定（与后端同口径：无阶段指针视为刚立项） */
export function stageReached(currentStage: string | null | undefined, groupStageKey: string): boolean {
  const cur = currentStage ? STAGE_ORDER.indexOf(currentStage) : STAGE_ORDER.indexOf('INITIATION');
  const need = STAGE_ORDER.indexOf(groupStageKey);
  return cur >= 0 && need >= 0 && cur >= need;
}
