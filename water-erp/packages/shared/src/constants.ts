/* ============================================================================
   共享常量 — 所有门户应用的唯一常量来源
   ============================================================================ */

/* ── 投标阶段 ── */

export const STAGE_LABEL: Record<string, string> = {
  DOWNLOAD: '文件下载',
  SUBMIT: '加密投递',
  OPENING: '在线开标',
  EVALUATING: '专家评标',
  ARCHIVED: '资料归档',
  ABORTED: '流标',
};

export const STAGE_COLOR: Record<string, string> = {
  DOWNLOAD: '#0891b2',
  SUBMIT: '#064ea2',
  OPENING: '#f5a623',
  EVALUATING: '#7c3aed',
  ARCHIVED: '#11a874',
  ABORTED: '#e74c3c',
};

/* ── 项目管理（PMI）阶段（R7-4①：此前 6 份逐字拷贝分驻 archive/compliance/progress/
 *   recycle-bin-drawer/project-stage-timeline/项目类型——单一源收敛）── */
export const PMI_STAGE_LABEL: Record<string, string> = {
  PROCUREMENT_DEMAND: '采购需求',
  INITIATION: '采购立项',
  TENDER_DOCUMENT: '采购文件',
  SUPPLIER_INVITATION: '供应商邀请',
  PUBLIC_ANNOUNCEMENT: '采购公告公示', // 2026-12-11：与 progress.service 的 STAGE_LABELS 同口径（2026-11-03 裁定）
  EXPERT_SELECTION: '专家抽取',
  BID_EVALUATION: '开标评标',
  AWARD_DECISION: '定标',
  CONTRACT: '合同',
  DIRECT_PURCHASE_FILING: '直接采购备案表',
  ARCHIVED: '已归档',
};

/* ── 角色名（登录角色；日志里的「匿名」另算）——工作台、接口日志、移动端同一套 ── */
export const ROLE_LABEL: Record<string, string> = {
  admin: '管理员',
  leader: '领导',
  staff: '员工',
  bid_host: '开标主持',
  bid_expert: '评标专家',
  supplier: '供应商',
};

/* ── 项目管理项状态（「回收站」是入口的名字，不是状态名） ── */
export const PROJECT_MANAGEMENT_STATUS_LABEL: Record<string, string> = {
  ACTIVE: '进行中',
  ARCHIVED: '已归档',
  RECYCLED: '已移除',
  TERMINATED: '已终止',
};

/* ── 合同状态 ── */
export const CONTRACT_STATUS_LABEL: Record<string, string> = {
  drafting: '草拟',
  internal_review: '内审中',
  approved_for_signing: '内审通过·待签署',
  signed: '已签署',
  performing: '履行中',
  accepted: '已验收',
  terminated: '已终止',
};

/* ── 供应商状态 ── */

export const SUPPLIER_STATUS_LABEL: Record<string, string> = {
  PENDING: '待审核',
  RETURNED: '已退回补正',
  APPROVED: '已入库',
  REJECTED: '审核不通过',
  DISABLED: '已停用',
  BLACKLIST: '黑名单',
  WITHDRAWN: '已撤回',
};

/** 供应商撤销申请次数上限（2026-11-25 用户裁定：最多 3 次，跨轮累计） */
export const SUPPLIER_WITHDRAW_LIMIT = 3;

/* ── 评分类别 ── */

export const CATEGORY_LABEL: Record<string, string> = {
  QUALIFICATION: '资格审查',
  RESPONSIVE: '响应性评审',
  BUSINESS: '商务评审',
  TECHNICAL: '技术评审',
  PRICE: '价格评审',
};

export const CATEGORY_COLOR: Record<string, string> = {
  QUALIFICATION: '#064ea2',
  RESPONSIVE: '#8b5cf6',
  BUSINESS: '#f5a623',
  TECHNICAL: '#11a874',
  PRICE: '#e74c3c',
};

/* ── 解密状态 ── */

export const DECRYPT_LABEL: Record<string, string> = {
  PENDING: '待解密',
  RUNNING: '解密中',
  SUCCESS: '已解密',
  DANGER: '异常',
};

/* ── 投递状态（名册行 BidSupplier.submitStatus 的出字）── */

/** 键＝库里的原值，值＝界面出字。这一列是 text，存的中文字符串同时被当枚举在比——产品代码只写三个值：
 *  建行默认「待提交」、投递成功「已提交」、撤回「已撤回」；原值里的「提交」对用户按「投递」出字（术语基线 3.4）。
 *  只用于显示：已投递家数、解密资格、颜色这些判断一律仍比原值，别拿标签去比；没登记的值由调用方回落原值。 */
export const BID_SUBMIT_STATUS_LABEL: Record<string, string> = {
  '待提交': '未投递',
  '已提交': '已投递',
  '已撤回': '已撤回',
};

/* ── 评价等级 ── */

export const LEVEL_COLOR: Record<string, string> = {
  A: '#059669',
  B: '#0a5eb8',
  C: '#d97706',
  D: '#ca8a04',
  E: '#dc2626',
};

export const LEVEL_LABEL: Record<string, string> = {
  A: '优秀',
  B: '良好',
  C: '合格',
  D: '待改进',
  E: '不合格',
};

/** 综合等级权重：qualityGrade × 0.5 + disciplineGrade × 0.3 + attendanceGrade × 0.2 */
export const LEVEL_WEIGHT = {
  qualityGrade: 0.5,
  disciplineGrade: 0.3,
  attendanceGrade: 0.2,
} as const;

/** 评标专家角色（Prisma BidExpert.expertRole 中文值；候补仅正选缺席时递补）。 */
export const EXPERT_ROLE = {
  REGULAR: '正选',
  ALTERNATE: '候补',
} as const;

/* ── 通知类型元数据（2026-09-26 起从注册表派生，单一事实源见 notification-registry.ts） ── */
// icon = Lucide 图标名（前端按名渲染）；tone = 语义色；actionable = 是否进「待办」分段
import { NOTIFICATION_REGISTRY } from './notification-registry';

export interface NotificationMeta {
  icon: string;
  tone: 'blue' | 'green' | 'orange' | 'red' | 'purple' | 'gray';
  actionable: boolean;
}

export const NOTIFICATION_META: Record<string, NotificationMeta> = Object.fromEntries(
  NOTIFICATION_REGISTRY.map(s => [s.code, { icon: s.icon, tone: s.tone, actionable: s.actionable }]),
);

export const NOTIFICATION_LABEL: Record<string, string> = Object.fromEntries(
  NOTIFICATION_REGISTRY.map(s => [s.code, s.label]),
);

export function getNotificationLabel(type: string): string {
  // 未知类型兜底中文（2026-10-13 通知中心禁英文）：未登记类型不再原样透出代码
  return NOTIFICATION_LABEL[type] ?? '其他通知';
}

/** 通知投递通道中文（NotificationDeliveryLog.channel，值域=NotificationChannelKind）。
 *  同口径禁英文兜底：未登记通道不再原样透出代码。 */
export const NOTIFICATION_CHANNEL_LABEL: Record<string, string> = {
  in_app: '站内',
  email: '邮件',
  sms: '短信',
  phone: '电话',
};

export function getNotificationChannelLabel(channel: string): string {
  return NOTIFICATION_CHANNEL_LABEL[channel] ?? '其他';
}

export const NOTIFICATION_META_DEFAULT: NotificationMeta = { icon: 'Bell', tone: 'gray', actionable: false };

export function getNotificationMeta(type: string): NotificationMeta {
  return NOTIFICATION_META[type] ?? NOTIFICATION_META_DEFAULT;
}

/** 通过性审查类别（通过/不通过），区别于数值打分类别。 */
export const PASS_FAIL_CATEGORIES = new Set(['QUALIFICATION', 'RESPONSIVE']);
export const isPassFailCategory = (category: string): boolean => PASS_FAIL_CATEGORIES.has(category);

/* ── 截标↔开标间隔规则 ── */

/** 截标↔开标业务规则：投标截止 = 开标前 10 分钟。
 * 变更记录：2026-08-21 定为开标前 24 小时（集团内部惯例）；2026-10-16 用户裁定正式改为 10 分钟。
 * 留痕：与《招标投标法》第34条「开标应当在提交投标文件截止时间的同一时间公开进行」存在偏离
 * （原 24h 即已偏离，10 分钟偏离更甚）——依据为集团采购业务规则（内部惯例，无成文条款）；
 * 对依法必须招标项目存在程序瑕疵风险，待制度成文化后更新本引用与 UI 文案。 */
export const BID_DEADLINE_BEFORE_OPENING_MS = 10 * 60_000; // 2026-10-16 正式：原 24h 规则值 24 * 3_600_000

/** 开标临近预警阈值：距开标不足该时长时，:3005「开标确认」面板顶部显示预警横幅。
 *  默认跟随截标↔开标间隔（2026-10-16 用户裁定）；独立成常量便于单独调整。 */
export const BID_OPENING_IMMINENT_WARNING_MS = BID_DEADLINE_BEFORE_OPENING_MS;

/** #61回归A（2026-11-12）：唱标确认超时缓冲——解密窗口结束后该时长仍未确认唱标的参标家，
 *  自动置 confirmStatus='EXCEPTION'（视同放弃确认，开标完成度闸放行）+ 监督日志高风险留痕。
 *  确认是轻操作（现场分钟级完成），2 小时充裕；调整须过产品裁定。 */
export const BID_CONFIRM_TIMEOUT_AFTER_WINDOW_MS = 2 * 3_600_000;

/** 毫秒时长中文标签：≥1 小时 → 「X 小时 Y 分」（Y 为 0 省略）；<1 小时 → 「N 分钟」；<1 分钟 → 「不足 1 分钟」。
 *  供固定口径标签（如「开标前 10 分钟」）与实时剩余时长（预警横幅倒计时）共用。 */
export function formatDurationCn(ms: number): string {
  if (ms < 60_000) return '不足 1 分钟';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 流标操作窗口（独立规则，与截标↔开标间隔无关）：
 *  开标前 24 小时起可操作流标、无下界（开标过点滞留项目保持可流标）；
 *  OPENING 阶段不受此窗口限制（2026-10-23 收口，原「开标后 48h」下界随
 *  BID_ABORT_WINDOW_AFTER_OPENING_MS 退役移除）。 */
export const BID_ABORT_WINDOW_BEFORE_OPENING_MS = 24 * 3_600_000;

/** B-011（CTS-EBS01 附录B）：投标人对招标文件澄清提问，最迟在投标截止时间前 N 日提出 */
export const CLARIFY_ASK_MIN_DAYS_BEFORE_DEADLINE = 10;
/** B-012（CTS-EBS01 附录B）：招标人发出澄清与修改文件，最迟在投标截止时间前 N 日 */
export const CLARIFY_ISSUE_MIN_DAYS_BEFORE_DEADLINE = 15;

/** B-004（CTS-EBS01 附录B）：招标文件出售开始至开标须不少于 N 日（法定节假日顺延） */
export const SALE_TO_OPENING_MIN_DAYS = 20;
/** B-009（CTS-EBS01 附录B）：招标文件发售期须不少于 N 日 */
export const DOC_SALE_MIN_DAYS = 5;
/** 截标↔开标关系校验的分钟级容差 */
export const BID_OPENING_GAP_TOLERANCE_MS = 60_000;

/** P1/backlog-E：双信封投标文件角色集（与 @water-erp/ukey 的 EnvelopeRole 对齐——勿漂移；
 * JSON 列 innerAssets/decryptedAssets 的 path 键、四列资产引用判定共用）。 */
export const BID_FILE_ROLES = ['technical', 'business', 'coverLetter', 'bond'] as const;
