/* ─────────────────────────────────────────────────────────────
 * 通知类型注册表（单一事实源，2026-09-26 规范化）
 *
 * 设计：每个通知类型在此登记一条完整定义，各端派生取数——
 *  - 管理端 (:3005) 通知中心/工作台：NOTIFICATION_META / NOTIFICATION_LABEL / DOMAIN_TABS
 *    全部从注册表派生（constants.ts 转发，导出签名不变）；
 *  - 供应商门户 (:3004) 保留独立的双视角覆盖层（分组/操作按钮/面向供应商的措辞），
 *    仅做成员对齐审计，不从注册表派生（视角刻意不同，如"拉黑"vs"信用状态变更"）；
 *  - API (apps/api)：NotificationService 按注册表校验未知类型（warn 不阻断），
 *    bid 域产生点改用 render()/link() 统一措辞与跳转。
 *
 * 范围说明（2026-09-26 用户裁定）：本期只巩固 bid 域（开标现场矩阵——
 * bid_host/bid_expert 为场内角色，仅收场内必要通知与 :3004/:3005 开标过程操作知会）；
 * 其余域 audience 一律 LEGACY 挂起，待进一步思考后再收口。
 * ───────────────────────────────────────────────────────────── */

import { tenderDocumentLabel } from './procurement-method-label';

export type NotificationDomain =
  | 'bid' // 采购执行 / 开评标（场内矩阵）
  | 'expert' // 专家（指派/替补/澄清，场内相关）
  | 'supplier' // 供应商（注册/审批/信用/资质）
  | 'account' // 账号（注册审核/改密/资料变更/安全）
  | 'archive' // 归档
  | 'announcement' // 公告
  | 'contract' // 合同履约
  | 'system'; // 系统兜底（legacy）

export type NotificationChannelKind = 'in_app' | 'email' | 'sms' | 'phone';

/** 收件人策略（本期 bid 域真实策略；其余域 LEGACY 挂起） */
export type NotificationAudience =
  | { kind: 'SUBJECT_USER' } // 发事件主体本人（被邀请供应商/中标供应商/被澄清方…）
  | { kind: 'ROLE'; roles: string[] } // 指定内部角色
  | { kind: 'INVITED_SUPPLIERS' } // 本项目/本轮受邀供应商
  | { kind: 'SUBMITTED_SUPPLIERS' } // 已投递（已提交）供应商
  | { kind: 'CONFIRMED_EXPERTS' } // 已确认正选专家
  | { kind: 'COMPANY_LEADER_STAFF' } // 归属公司 leader+staff（无人回退平台 admin）
  | { kind: 'PROJECT_CREATOR' } // 项目创建人（=宿主 PMI.createdById；解析失败不发送。2026-10-09 串号修复：ROLE 广播串到别公司账号）
  | { kind: 'ASSIGNED_HOST' } // 本项目指派的开标主持人（=BidProject.assignedHostUserId；未指派不发送）
  | { kind: 'MANUAL_TARGETS' } // 主持人/操作者手动圈选的群发对象
  | { kind: 'LEGACY'; note: string }; // 收件策略挂起待议（2026-09-26 冻结域，产生点维持现状）

export interface NotificationRenderCtx {
  procurementMethod?: string | null;
  [key: string]: string | number | null | undefined;
}

export interface NotificationTypeSpec {
  code: string;
  /** 管理端中文标签（:3004 供应商视角标签以其覆盖层为准） */
  label: string;
  domain: NotificationDomain;
  /** Lucide 图标名（前端按名动态解析，缺省 Bell） */
  icon: string;
  tone: 'blue' | 'green' | 'orange' | 'red' | 'purple' | 'gray';
  /** 是否进「待办」分段（未读且未 resolve 时计入待办数） */
  actionable: boolean;
  audiences: NotificationAudience[];
  /** 投递渠道：本期一律站内（框架留位，渠道策略后续按类型打开） */
  channels: NotificationChannelKind[];
  /** 标题/正文模板（bid 域稳定文案收口；无 render 的类型文案在调用点） */
  render?: (ctx: NotificationRenderCtx) => { title: string; content: string };
  /** 跳转链接构建器（链接目标是"该类型受众所在门户"的路径） */
  link?: (ctx: NotificationRenderCtx) => string;
  /** 幽灵/历史类型：代码不再产生，仅为存量数据显示保留 */
  deprecated?: boolean;
  /** 群发复核型待办（2026-11-12）：群发给多人每人一行的复核预警，复核是一次性共享工作——
   *  任一收件人办结即整组消解（同 type+link+content 的群发副本，resolveOwn 整组 fan-out）。
   *  无此标记的可操作类型办结仅消解本人行（个人待办/审批镜像）。
   *  入列铁律：**同签名=同一工作项**——签名不含时间维度，事件性重复通知（同文案跨多次事件，
   *  如 BID_CLARIFICATION_CREATED 同项目多次澄清）禁标，否则一次办结误杀后续事件；
   *  仅限内部角色群发的复核/预警/告警批报类。 */
  sharedResolve?: boolean;
}

const IN_APP: NotificationChannelKind[] = ['in_app'];

/* ── bid 域链接构建器（:3004 供应商端 / :3005+:3007 管理与主持端 / :3006 专家端） ── */
const LINKS = {
  supplierOpeningHall: (projectId: string) => `/my-bids/${projectId}/opening-hall`,
  supplierRoundQuote: (projectId: string) => `/bids/${projectId}/round-quote`,
  expertEvaluate: (projectId: string) => `/evaluate/${projectId}`,
  hostProject: (projectId: string) => `/bid/project/${projectId}`,
  mgmtBidList: (projectId: string) => `/bid?id=${projectId}`,
  mgmtBidConfirm: (pmItemId: string) => `/projects?projectId=${pmItemId}&panel=bid-confirm`,
  mgmtProjects: () => '/projects',
  supplierDashboard: () => '/dashboard',
};

/* ═══════════════════════════════════════════════════════════
 * bid 域（开标现场矩阵，2026-09-26 巩固）
 * 矩阵见会话定稿：签到/解密在场内走 WS 实时层（bid.gateway），
 * 站内信只承载跨门户触达的阶段流转与定向结果。
 * ═══════════════════════════════════════════════════════════ */
const BID_SPECS: NotificationTypeSpec[] = [
  {
    code: 'BID_OPENING_CONFIRMED',
    label: '开标确认',
    domain: 'bid',
    icon: 'Gavel',
    tone: 'blue',
    actionable: false,
    audiences: [{ kind: 'ASSIGNED_HOST' }], // 2026-10-09 串号修复：收窄为本项目指派主持人（R2 闸门保证推进时必已指派）
    channels: IN_APP,
    render: ctx => ({
      title: `项目${ctx.projectName}已确定开标`,
      content: '请前往开标大厅组建会话（填写主持人、监督人与解密窗口）',
    }),
    link: ctx => LINKS.hostProject(String(ctx.projectId)),
  },
  {
    code: 'BID_OPENING_STARTED',
    label: '开标启动',
    domain: 'bid',
    icon: 'Gavel',
    tone: 'blue',
    actionable: false,
    audiences: [{ kind: 'SUBMITTED_SUPPLIERS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `开标已启动：${ctx.projectName}`,
      content: '请前往开标大厅查看解密窗口时间并参与开标。',
    }),
    link: ctx => LINKS.supplierOpeningHall(String(ctx.projectId)),
  },
  {
    code: 'BID_EVALUATION_STARTED',
    label: '评标开始',
    domain: 'bid',
    icon: 'ClipboardList',
    tone: 'purple',
    actionable: false,
    audiences: [{ kind: 'CONFIRMED_EXPERTS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `项目${ctx.projectName}已启动评标`,
      content: `您被指派的评标项目「${ctx.projectName}」已启动，请登录专家门户完成独立评分。`,
    }),
    link: ctx => LINKS.expertEvaluate(String(ctx.projectId)),
  },
  {
    code: 'BID_ROUND_OPEN',
    label: '报价轮开启',
    domain: 'bid',
    icon: 'Clock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `新报价轮次已开放（第${ctx.roundNo}轮）`,
      content: '请在截止时间前提交本轮报价。',
    }),
    link: ctx => LINKS.supplierRoundQuote(String(ctx.projectId)),
  },
  {
    code: 'BID_OPENING_HANDED_OVER',
    label: '开标移交',
    domain: 'bid',
    icon: 'PackageCheck',
    tone: 'green',
    actionable: true,
    // 2026-10-09 串号修复：原 ROLE[leader,staff] 全平台广播，串到建设/投资公司账号；
    // /projects 个人隔离下非创建人也打不开链接。收窄为项目创建人（解析失败不发送）
    audiences: [{ kind: 'PROJECT_CREATOR' }],
    channels: IN_APP,
    render: ctx => ({
      title: ctx.auto
        ? `项目${ctx.projectName}开标完成，开标资料已自动固化移交`
        : `项目${ctx.projectName}开标完成，资料已移交`,
      content: ctx.auto
        ? `全部投标人已到终局态（触发：${ctx.trigger ?? '终局'}），开标文件包已自动生成固化`
        : '开标文件包已生成，可在开标确认面板启动评标或执行后续流程',
    }),
    link: ctx =>
      ctx.projectManagementItemId
        ? LINKS.mgmtBidConfirm(String(ctx.projectManagementItemId))
        : LINKS.mgmtProjects(),
  },
  // 2026-10-23 开标现场异常触达（spec：docs/superpowers/specs/2026-10-23-opening-anomaly-escalation-design.md）
  {
    code: 'BID_OPENING_PAUSED',
    label: '开标暂停告警',
    domain: 'bid',
    icon: 'PauseCircle',
    tone: 'orange',
    // 事件性告警非待办：escalated 类无自然消音时点，actionable 会成永滞待办
    // （markAsRead 对 actionable 拒置已读、stale-sweep 不扫 bid 域）；WS 弹窗+通知列表+深链照常触达
    actionable: false,
    // 2026-10-23 用户裁定：沿用 2026-10-09 口径只发 PMI 创建人（宁可不发不回退）
    audiences: [{ kind: 'PROJECT_CREATOR' }],
    channels: IN_APP,
    render: ctx => ({
      title: `项目${ctx.projectName}开标已暂停`,
      content: `${ctx.reason ? `暂停原因：${ctx.reason}。` : ''}解密窗口计时已冻结，流标等后续处理请在开标确认面板操作`,
    }),
    link: ctx =>
      ctx.projectManagementItemId
        ? LINKS.mgmtBidConfirm(String(ctx.projectManagementItemId))
        : LINKS.mgmtProjects(),
  },
  {
    code: 'BID_ANOMALY_ESCALATED',
    label: '现场异常上报',
    domain: 'bid',
    icon: 'ShieldAlert',
    tone: 'red',
    // 同 BID_OPENING_PAUSED：事件性告警非待办
    actionable: false,
    audiences: [{ kind: 'PROJECT_CREATOR' }],
    channels: IN_APP,
    render: ctx => ({
      title: `项目${ctx.projectName}开标异常上报：${ctx.supplierName ?? ''}`,
      // 长批注截断（80 字）——notes 无长度约束，整段进通知会淹没要点；落库仍为全量
      content: `供应商${ctx.supplierName}在开标现场被上报为异常${ctx.notes ? `，批注：${String(ctx.notes).slice(0, 80)}` : ''}，请在开标确认面板关注处理`,
    }),
    link: ctx =>
      ctx.projectManagementItemId
        ? LINKS.mgmtBidConfirm(String(ctx.projectManagementItemId))
        : LINKS.mgmtProjects(),
  },
  {
    code: 'BID_DECRYPT_FAILED',
    label: '解密异常',
    domain: 'bid',
    icon: 'FileWarning',
    tone: 'red',
    actionable: true,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
  },
  {
    code: 'BID_DECRYPT_ADJUDGED',
    label: '解密裁决',
    domain: 'bid',
    icon: 'Gavel',
    tone: 'orange',
    actionable: false,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
    render: ctx => ({
      title: `${ctx.title}：${ctx.supplierName}`,
      content: String(ctx.content),
    }),
    link: ctx => LINKS.supplierOpeningHall(String(ctx.projectId)),
  },
  {
    code: 'BID_DISPUTE_RESOLVED',
    label: '开标异议处理结果',
    domain: 'bid',
    icon: 'MessageCircle',
    tone: 'purple',
    actionable: false,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
  },
  {
    code: 'BID_DISPUTE_TIMEOUT',
    label: '异议超时',
    domain: 'bid',
    icon: 'Clock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'ASSIGNED_HOST' }], // 2026-10-09 串号修复：只发本项目指派主持人（未指派不发送）
    channels: IN_APP,
    render: ctx => ({
      title: '开标异议处理已超时',
      content: `${ctx.names} 的异议已超过 ${ctx.timeoutMinutes} 分钟。请前往开标大厅强制裁决。`,
    }),
    link: ctx => LINKS.hostProject(String(ctx.projectId)),
  },
  {
    code: 'BID_CLARIFICATION_CREATED',
    label: '评标澄清',
    domain: 'bid',
    icon: 'MessageCircle',
    tone: 'purple',
    actionable: true,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
  },
  {
    code: 'HALL_MESSAGE',
    label: '会场交流',
    domain: 'bid',
    icon: 'MessagesSquare',
    tone: 'blue',
    actionable: true,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
    link: ctx => LINKS.supplierOpeningHall(String(ctx.projectId)),
  },
  {
    code: 'BID_OPENING_SOON',
    label: '开标临近',
    domain: 'bid',
    icon: 'CalendarClock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'SUBMITTED_SUPPLIERS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `即将开标：${ctx.projectName}`,
      content: `项目将于 ${ctx.openTime} 开标，请提前上线进入开标大厅并完成签到。`,
    }),
    link: ctx => LINKS.supplierOpeningHall(String(ctx.projectId)),
  },
  {
    code: 'DECRYPT_WINDOW_CLOSING',
    label: '解密窗口即将关闭',
    domain: 'bid',
    icon: 'AlertTriangle',
    tone: 'red',
    actionable: true,
    // 超时视为撤回/撤销投标，强时效；供应商解密成功后 resolveActionableForUser 消音
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `解密窗口即将关闭：${ctx.projectName}`,
      content: `解密窗口将于 ${ctx.closesAt} 关闭，逾期未解密将按${tenderDocumentLabel(typeof ctx.procurementMethod === 'string' ? ctx.procurementMethod : null)}规定处理，请立即操作。`,
    }),
    link: ctx => LINKS.supplierOpeningHall(String(ctx.projectId)),
  },
  {
    code: 'BOND_REFUND_RESULT',
    label: '保证金退还',
    domain: 'bid',
    icon: 'HandCoins',
    tone: 'green',
    actionable: false,
    // 逐家/项目级退还登记（GB/T 43711 7.5.4.4）：退还知会；不予退还带理由
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
  },
  {
    code: 'BID_DEADLINE_NUDGE',
    label: '投标截止提醒',
    domain: 'bid',
    icon: 'Clock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `投标即将截止：${ctx.projectName}`,
      content: `项目「${ctx.projectName}」投标将于 ${ctx.deadline} 截止，请尽快投递。`,
    }),
    link: () => LINKS.supplierDashboard(),
  },
  {
    code: 'BID_SCHEDULE_CHANGE',
    label: '开标时间变更',
    domain: 'bid',
    icon: 'CalendarClock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'MANUAL_TARGETS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `开标时间变更：${ctx.projectName}`,
      content: `项目 ${ctx.projectCode}（${ctx.projectName}）开标时间已调整为 ${ctx.openTime}，请留意最新安排。`,
    }),
    link: () => LINKS.supplierDashboard(),
  },
  {
    code: 'BID_OPENING_DECISION',
    label: '开标安排',
    domain: 'bid',
    icon: 'CalendarClock',
    tone: 'blue',
    actionable: false,
    // 主持人手动群发（支持 {专家姓名} 变量），文案由主持人自定，不收口模板
    audiences: [{ kind: 'MANUAL_TARGETS' }],
    channels: IN_APP,
  },
  {
    code: 'BID_NUDGE_SUPPLIER',
    label: '供应商催办',
    domain: 'bid',
    icon: 'Clock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
  },
  {
    code: 'BID_NUDGE_EXPERT',
    label: '专家催办',
    domain: 'bid',
    icon: 'Clock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'CONFIRMED_EXPERTS' }],
    channels: IN_APP,
    render: ctx => ({
      title: `${ctx.kind === 'signin' ? '评标签到' : '评标进度'}提醒：${ctx.projectName}`,
      content: String(ctx.content),
    }),
    link: ctx => `/?projectId=${ctx.projectId}`,
  },
  {
    code: 'BID_AWARD_RESULT',
    label: '定标结果',
    domain: 'bid',
    icon: 'Award',
    tone: 'blue',
    actionable: false,
    // P1-6：法45条未中标人定向结果通知
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
  },
  {
    code: 'BOND_REFUND_DUE',
    label: '投标保证金退还',
    domain: 'bid',
    icon: 'HandCoins',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'PROJECT_CREATOR' }], // 2026-10-09 串号修复：退还经办=项目创建人（原 staff 全平台广播）
    channels: IN_APP,
    link: () => '/projects', // 项目管理-合同面板逐家登记退还
    // 2026-12-21 用户裁定「暂不设计投标保证金部分，不再需要这项通知」：双生产通道（定标即时
    // + 每日兜底）已删——本条目保留仅供存量行渲染与办结（stale-sweep/resolveOwn 出口照常）
  },
  // 2026-12-25 合同履约到期提醒（spec：docs/superpowers/specs/2026-12-25-contract-performance-design.md）：
  // scheduler 每日 08:35 扫描待办履约节点，按到期前 1 天 / 当日 / 逾期每满 7 天分档，同节点同档只发一次；
  // 只发项目创建人（解析失败不发送）；节点确认完成时按合同维度消解（contract.service 钩子——深链精确匹配，
  // 发送侧带 projectId 不带页签参数）。条目置于 BOND_REFUND_DUE 之后：同是「到期提醒·项目创建人」一族
  {
    code: 'CONTRACT_PERFORMANCE_DUE',
    label: '合同履约到期提醒',
    domain: 'contract',
    icon: 'CalendarClock',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'PROJECT_CREATOR' }],
    channels: IN_APP,
    link: () => '/projects',
  },
  {
    code: 'BID_ABORTED',
    label: '流标通知',
    domain: 'bid',
    icon: 'CircleX',
    tone: 'red',
    actionable: false,
    audiences: [{ kind: 'ASSIGNED_HOST' }, { kind: 'CONFIRMED_EXPERTS' }], // 2026-10-09 串号修复：bid_host 全平台广播→本项目指派主持人（未指派不发送）
    channels: IN_APP,
  },
  {
    code: 'PROJECT_TERMINATED',
    label: '项目终止',
    domain: 'bid',
    icon: 'CircleX',
    tone: 'red',
    actionable: false,
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
  },
  {
    code: 'EVAL_DEADLINE_EXPIRED',
    label: '评标超时',
    domain: 'bid',
    icon: 'AlertTriangle',
    tone: 'orange',
    actionable: true,
    audiences: [{ kind: 'ROLE', roles: ['leader'] }],
    channels: IN_APP,
  },
  {
    code: 'BID_PUBLISHED',
    label: '采购项目发布',
    domain: 'bid',
    icon: 'Megaphone',
    tone: 'blue',
    actionable: false,
    // 2026-09-26 场内矩阵裁定：发布知会不进 bid_host（主持人在"开标确认"才介入）
    audiences: [],
    channels: IN_APP,
    deprecated: true,
  },
  {
    code: 'AWARD_LETTER',
    label: '中标通知书',
    domain: 'bid',
    icon: 'Award',
    tone: 'green',
    actionable: true,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
  },
  {
    code: 'BID_INVITED',
    label: '投标邀请',
    domain: 'bid',
    icon: 'Send',
    tone: 'blue',
    actionable: true,
    audiences: [{ kind: 'INVITED_SUPPLIERS' }],
    channels: IN_APP,
  },
  // 2026-10-29 补登记（outbox-dispatch bid.submitted.v3——此前未注册，标签退化「其他通知」）：
  // dual-v3 投标递交知会指派主持人；文案在产生点（项目名+供应商名+版次），链接=主持端开标任务板
  {
    code: 'BID_SUBMITTED_V3',
    label: '投递知会',
    domain: 'bid',
    icon: 'FileUp',
    tone: 'blue',
    actionable: false,
    audiences: [{ kind: 'ASSIGNED_HOST' }],
    channels: IN_APP,
    link: () => '/bid',
  },
];

/* ═══════════════════════════════════════════════════════════
 * expert 域（场内相关：指派/替补/异议）
 * ═══════════════════════════════════════════════════════════ */
const EXPERT_SPECS: NotificationTypeSpec[] = [
  { code: 'EXPERT_ASSIGNED', label: '专家指派', domain: 'expert', icon: 'UserCheck', tone: 'blue', actionable: true, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'EXPERT_AUTO_PROMOTED', label: '专家自动递补', domain: 'expert', icon: 'UserCheck', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'EXPERT_SWAP_PROMOTED', label: '专家替补上岗', domain: 'expert', icon: 'UserCheck', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'EXPERT_SWAP_RELEASED', label: '专家替补释放', domain: 'expert', icon: 'UserMinus', tone: 'gray', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'EXPERT_INVITATION_OVERRIDDEN', label: '专家邀请变更', domain: 'expert', icon: 'RefreshCw', tone: 'orange', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP }, // 2026-10-21 代为变更设计适配：工作人员把专家「确认参加」改为「婉拒」时通知本人（含理由与操作人），事件同步计入邀请轨迹
  { code: 'EXPERT_DECLINE_STREAK', label: '专家连续拒绝预警', domain: 'expert', icon: 'AlertTriangle', tone: 'red', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['leader', 'staff'] }], channels: IN_APP, link: (ctx) => `/expert/${ctx.userId}?tab=overview` }, // 2026-11-03 直达该专家「评审项目」页签（连拒记录与历次邀请在此复核）；2026-10-21 邀请信用：连续拒绝评审邀请触发一次预警（同段连拒期不重复；阈值 2026-12-03 由 3 调至 10）
  { code: 'EXPERT_DISPUTE_RESOLVED', label: '专家异议结果', domain: 'expert', icon: 'CheckCircle2', tone: 'green', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  // EXPERT_RETIRE_CANDIDATE（专家退库预警）已删——2026-11-16 两态裁定：退库预警链（扫描/复核页/确认端点）整体下线，退库唯一入口=停用列表行按钮
  // 报告确认重开（受控数据更正）：主持人/管理员书面理由解锁，评分历史保留、须重新确认后重生成结果
  {
    code: 'EVALUATION_REOPEN',
    label: '评标重开',
    domain: 'expert',
    icon: 'RotateCcw',
    tone: 'orange',
    actionable: false,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
    render: ctx => ({
      title: `项目${ctx.projectName}评标报告已重开`,
      content: String(ctx.content),
    }),
    link: ctx => LINKS.expertEvaluate(String(ctx.projectId)),
  },
];

/* ═══════════════════════════════════════════════════════════
 * 以下域 2026-09-26 冻结：产生点不动；audience 记录现状快照
 * （ROLE=当前真实收件角色；LEGACY=收件动态/多处混杂），目标策略待用户进一步思考后收口
 * ═══════════════════════════════════════════════════════════ */
const LEGACY = (note: string): NotificationAudience[] => [{ kind: 'LEGACY', note }];

const SUPPLIER_SPECS: NotificationTypeSpec[] = [
  { code: 'SUPPLIER_PENDING', label: '供应商审批', domain: 'supplier', icon: 'UserCheck', tone: 'blue', actionable: true, audiences: [{ kind: 'COMPANY_LEADER_STAFF' }], channels: IN_APP }, // 三级逐级流转（2026-09-30）：实际投递按 notifyStageApprovers 逐级（staff→leader→admin），audience 为类型快照；入口=窗口式审批中心
  { code: 'SUPPLIER_APPROVED', label: '供应商入库', domain: 'supplier', icon: 'CheckCircle2', tone: 'green', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_REJECTED', label: '供应商驳回', domain: 'supplier', icon: 'XCircle', tone: 'red', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_RETURNED', label: '退回补正', domain: 'supplier', icon: 'RotateCcw', tone: 'orange', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_WITHDRAWN', label: '供应商撤回申请', domain: 'supplier', icon: 'Undo2', tone: 'gray', actionable: false, audiences: [{ kind: 'COMPANY_LEADER_STAFF' }], channels: IN_APP }, // 供应商在注册页自撤（2026-11-25）：投递按撤回时点级 notifyStageApprovers，audience 为类型快照
  { code: 'SUPPLIER_BLACKLISTED', label: '供应商拉黑', domain: 'supplier', icon: 'Ban', tone: 'red', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_UNBLACKLISTED', label: '供应商解除拉黑', domain: 'supplier', icon: 'CircleCheck', tone: 'green', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  // SUPPLIER_ELIMINATE_CANDIDATE（供应商淘汰预警）已删——2026-11-16 两态裁定：处置只余停用/黑名单，淘汰候选扫描/复核页/确认端点同日整体下线
  { code: 'SUPPLIER_VISIT_REGISTERED', label: '供应商来访登记', domain: 'supplier', icon: 'CalendarCheck', tone: 'blue', actionable: false, audiences: [{ kind: 'ROLE', roles: ['staff'] }], channels: IN_APP }, // 门户来访登记表单（:3002 /contact/visitor，@Public 匿名提交）：实际投递=访问单位（Company.name 精确匹配）归属公司 staff，无人回退平台 admin
  { code: 'SUPPLIER_REVIEW_URGE', label: '供应商催审', domain: 'supplier', icon: 'Clock', tone: 'orange', actionable: true, audiences: LEGACY('现按归属公司工作人员+回退全体，挂起待议'), channels: IN_APP },
  { code: 'PREQUAL_RESULT', label: '资格预审结果', domain: 'supplier', icon: 'FileCheck2', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'QUALIFICATION_EXPIRING', label: '资质到期', domain: 'supplier', icon: 'AlertTriangle', tone: 'orange', actionable: true, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'OBJECTION_ANSWERED', label: '异议答复', domain: 'bid', icon: 'MessageCircle', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP }, // 2026-09-27 从 SYSTEM 拆分（供应商收）
  { code: 'SELECTION_SHARED', label: '候选名单分享', domain: 'supplier', icon: 'Share2', tone: 'blue', actionable: false, audiences: [{ kind: 'ROLE', roles: ['leader'] }], channels: IN_APP },
  { code: 'SUPPLIER_CLEANUP_DUE', label: '临时供应商清理', domain: 'supplier', icon: 'UserMinus', tone: 'orange', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['staff'] }], channels: IN_APP, link: () => '/supplier/repository' }, // 2026-09-27 从 SYSTEM 拆分；sharedResolve（2026-11-12）：清理复核共享（每日 cron 群发，同签名副本一次点击整组清）
  // 供应商多公司归属（2026-10-16）：加入申请三级审批链（SupplierLinkService）
  { code: 'SUPPLIER_LINK_PENDING', label: '供应商加入申请', domain: 'supplier', icon: 'UserPlus', tone: 'blue', actionable: true, audiences: [{ kind: 'COMPANY_LEADER_STAFF' }], channels: IN_APP, link: () => '/supplier?tab=company-links' }, // 实际投递按 notifyStageApprovers 逐级（staff→leader→admin 上浮），audience 为类型快照；入口=审批中心 company-links
  { code: 'SUPPLIER_LINK_APPROVED', label: '加入公司通过', domain: 'supplier', icon: 'CheckCircle2', tone: 'green', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_LINK_REJECTED', label: '加入公司驳回', domain: 'supplier', icon: 'XCircle', tone: 'red', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'SUPPLIER_LINK_DISABLED', label: '加入公司停用', domain: 'supplier', icon: 'UserMinus', tone: 'orange', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP }, // 公司侧库内停用（软移出，可恢复；终审 I1 2026-10-19）——恢复不通知（供应商 myLinks 自见状态）
  { code: 'RSVP_OVERRIDDEN', label: '回执状态变更', domain: 'supplier', icon: 'RefreshCw', tone: 'orange', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP }, // 2026-10-21 回执一次性锁定：工作人员把供应商「确认参加」改为「拒绝」时通知本人（含理由与操作人）
  { code: 'SUPPLIER_DECLINE_STREAK', label: '供应商连续拒绝预警', domain: 'supplier', icon: 'AlertTriangle', tone: 'red', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['leader', 'staff'] }], channels: IN_APP, link: () => '/supplier/repository' }, // 2026-10-21 邀请信用：连续 3 次拒绝采购邀请（自答婉拒/超时弃权/代婉拒均计）触发一次预警——同一段连拒期内不重复；sharedResolve（2026-11-12）：群发复核型，任一人办结整组消解
  // 2026-10-27 补登记（全量产生点↔注册表对齐扫描）：三处产生点此前未注册，标签退化「其他通知」
  { code: 'SUPPLIER_CHANGE_PENDING', label: '资料变更待审批', domain: 'supplier', icon: 'FilePenLine', tone: 'orange', actionable: true, audiences: [{ kind: 'COMPANY_LEADER_STAFF' }], channels: IN_APP, link: () => '/supplier?tab=changes' }, // supplier-portal.service：供应商档案字段变更申请 → 审批中心·信息更新审批
  { code: 'CERT_EXPIRY_REMINDER', label: 'CA 证书到期提醒', domain: 'supplier', icon: 'CreditCard', tone: 'orange', actionable: true, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP, link: () => '/profile/ukey' }, // scheduler buildCertExpiryNotification（A-13 到期提醒 30/7 天两档+过期补发）
  { code: 'CA_CERT_EXPIRY', label: '资质证照到期提醒', domain: 'supplier', icon: 'AlertTriangle', tone: 'orange', actionable: true, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP, link: () => '/profile/ukey' }, // scheduler 资质证照扫描（SupplierCert 有效期）
];

const ACCOUNT_SPECS: NotificationTypeSpec[] = [
  { code: 'USER_REGISTRATION_PENDING', label: '注册审核', domain: 'account', icon: 'UserPlus', tone: 'blue', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  { code: 'PROFILE_CHANGE_PENDING', label: '资料变更待审', domain: 'account', icon: 'IdCard', tone: 'blue', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  { code: 'PROFILE_CHANGE_REVIEWED', label: '资料变更审批', domain: 'account', icon: 'IdCard', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'PASSWORD_CHANGE_REVIEWED', label: '密码变更审批', domain: 'account', icon: 'KeyRound', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'PASSWORD_RESET_APPROVED', label: '密码重置审批', domain: 'account', icon: 'KeyRound', tone: 'green', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP },
  { code: 'ACCOUNT_SECURITY_FEEDBACK', label: '账号安全反馈', domain: 'account', icon: 'ShieldAlert', tone: 'red', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP }, // sharedResolve（2026-11-12）：群发全部 admin 的核查任务，一次核查即完成（content 含账号/IP，按事件自然分组）
  // 2026-10-27 补登记（产生点 auth/password-requests.service——此前未注册，标签退化「其他通知」）
  { code: 'PASSWORD_CHANGE_PENDING', label: '密码修改待审批', domain: 'account', icon: 'KeyRound', tone: 'orange', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  { code: 'PASSWORD_RESET_PENDING', label: '密码重置待审批', domain: 'account', icon: 'KeyRound', tone: 'orange', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
];

const ARCHIVE_SPECS: NotificationTypeSpec[] = [
  { code: 'ARCHIVE_READY', label: '归档待办', domain: 'archive', icon: 'FileArchive', tone: 'orange', actionable: true, audiences: [{ kind: 'ROLE', roles: ['leader'] }], channels: IN_APP }, // 2026-09-26 已实施：业务通知不进 admin
  { code: 'ARCHIVE_TRANSFER_DUE', label: '归档移交临期', domain: 'archive', icon: 'CalendarClock', tone: 'orange', actionable: true, audiences: [{ kind: 'ROLE', roles: ['staff', 'leader'] }], channels: IN_APP },
  { code: 'ARCHIVE_OVERDUE', label: '归档严重逾期', domain: 'archive', icon: 'AlertTriangle', tone: 'red', actionable: true, audiences: [{ kind: 'ROLE', roles: ['leader'] }], channels: IN_APP }, // 2026-09-26 已实施
  { code: 'ARCHIVE_INTEGRITY_ALERT', label: '档案完整性告警', domain: 'archive', icon: 'ShieldAlert', tone: 'red', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['staff'] }], channels: IN_APP, link: () => '/archive' }, // 2026-09-27 从 SYSTEM 拆分；sharedResolve（2026-11-12）：月度抽检告警的核查共享——同签名=同故障集（同计数跨月合并可接受：所指大概率同一批未修复项目）
];

/* ── 合同履约域（2026-09-26 补齐：合同签约此前零通知） ── */
const CONTRACT_SPECS: NotificationTypeSpec[] = [
  {
    code: 'CONTRACT_READY_TO_SIGN',
    label: '合同待签署',
    domain: 'contract',
    icon: 'FileSignature',
    tone: 'blue',
    actionable: true,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
    render: ctx => ({
      title: `合同已通过内审，待签署：${ctx.projectName}`,
      content: '合同文本已定稿并通过内审（一致性校验 7.5.4.3），请查看合同条款并配合完成签署。',
    }),
    link: (ctx) => (ctx as { projectId?: string }).projectId ? `/contracts?projectId=${(ctx as { projectId?: string }).projectId}` : '/contracts',
  },
  {
    code: 'CONTRACT_SIGNED',
    label: '合同已签署',
    domain: 'contract',
    icon: 'CheckCircle2',
    tone: 'green',
    actionable: false,
    audiences: [{ kind: 'SUBJECT_USER' }],
    channels: IN_APP,
    render: ctx => ({
      title: `合同已签署：${ctx.projectName}`,
      content: '双方签署已登记归档，合同生效，请留意履约节点安排。',
    }),
    link: () => '/contracts',
  },
];

const ANNOUNCEMENT_SPECS: NotificationTypeSpec[] = [
  { code: 'ANNOUNCEMENT_PUBLISHED', label: '公告发布', domain: 'announcement', icon: 'Megaphone', tone: 'blue', actionable: false, audiences: LEGACY('公告订阅供应商定向，挂起待议'), channels: IN_APP },
  { code: 'PRE_WIN_CONFIRM_DUE', label: '成交公告待确认', domain: 'announcement', icon: 'ClipboardCheck', tone: 'orange', actionable: true, sharedResolve: true, audiences: [{ kind: 'ROLE', roles: ['staff'] }], channels: IN_APP, link: () => '/notice' }, // 2026-09-27 从 SYSTEM 拆分；sharedResolve（2026-11-12）：确认发布成交公告是一次性动作（cron 有 winnerConfirmRemindedAt 防重发），一人确认=全组了结
  { code: 'SCHEDULED_PUBLISH_FAILED', label: '定时发布未生效', domain: 'announcement', icon: 'Clock', tone: 'red', actionable: true, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP, link: () => '/notice' }, // 2026-11-23：scheduler 定时发布被闸拒绝时定向通知创建人（同错误只发一次）；失败原因同落 metadata.scheduledPublishError 供管理端展示
  { code: 'SCHEDULED_PUBLISH_SUPERSEDED', label: '定时公告已被替换', domain: 'announcement', icon: 'Replace', tone: 'orange', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP, link: () => '/notice' }, // 2026-11-24：同项目同类型待发草稿互斥——经办人确认「替换并发布」时，被替换草稿的原作者（≠替换人）收一条告知；纯告知非待办（原作者无此事可办，登记为待办会成僵尸）
];

const SYSTEM_SPECS: NotificationTypeSpec[] = [
  { code: 'SASAC_AUTO_PUBLISH_FAILED', label: '国资监管自动发布失败', domain: 'system', icon: 'Send', tone: 'red', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP, link: () => '/procurements' }, // 2026-12-01 归档/定时自动发布失败告警（仅失败通知，成功不打扰）
  // 每日数据备份（2026-12-18 用户裁定「备份失败告警：只做站内通知」）：生产备份脚本写结果文件，接口的
  // backup-status-monitor.service 每 5 分钟读一次——失败、超 6 小时没跑完报 BACKUP_FAILED，超 26 小时没有新的备份报 BACKUP_OVERDUE；
  // 只建站内信、不走外部渠道（sendInAppToRole）；不带链接（正文已写全时刻与原因）；备份成功后由定时检查按类型办结，报新的之前先办结旧的
  { code: 'BACKUP_FAILED', label: '数据备份失败', domain: 'system', icon: 'DatabaseBackup', tone: 'red', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  { code: 'BACKUP_OVERDUE', label: '数据备份没有按时运行', domain: 'system', icon: 'DatabaseBackup', tone: 'orange', actionable: true, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  // legacy 垃圾桶：5 处产生点语义各异（资格预审结果/定时任务/bid），拆解归入具体类型待其余域解冻
  { code: 'SYSTEM', label: '系统通知', domain: 'system', icon: 'Bell', tone: 'gray', actionable: false, audiences: LEGACY('catch-all，待拆解'), channels: IN_APP },
  // 历史类型：代码已不产生，仅为存量数据显示
  { code: 'SELECTION_NOTIFY', label: '候选名单通知', domain: 'supplier', icon: 'Share2', tone: 'blue', actionable: false, audiences: [{ kind: 'SUBJECT_USER' }], channels: IN_APP }, // 2026-10-14 更正：供应商邀请向导（:3005 /supplier/selection → POST /supplier/notify）活跃产生中，此前误标 deprecated；收件=逐家选定供应商账号。actionable：待回执的邀请进待办段，RSVP 回执后 resolveByLinkToken 消音
  // 2026-10-29 更正：tender-clarification.service 澄清文件发布仍活跃产生（本项目已下载供应商），
  // 此前误标 deprecated（同 SELECTION_NOTIFY 先例）；收件策略词表无「已下载供应商」kind，挂起待议
  // 2026-11-02 降待阅：查看下载型知会，无处理动作
  { code: 'CLARIFICATION', label: '澄清说明', domain: 'bid', icon: 'MessageCircle', tone: 'purple', actionable: false, audiences: LEGACY('tender-clarification 产生：本项目已下载供应商'), channels: IN_APP },
  // 评标现场安全预警（2026-10-13 补登记：产生点直写小写 'security'——口令连错锁定/
  // 跨项目双活跃拦截/冒名登录线索，notifyAdmins 发平台 admin 核实；处置=查看后线下核实，
  // 不设 actionable 维持既有待阅分段）
  { code: 'security', label: '评标安全预警', domain: 'bid', icon: 'ShieldAlert', tone: 'red', actionable: false, audiences: [{ kind: 'ROLE', roles: ['admin'] }], channels: IN_APP },
  // 存量幽灵类型（2026-10-13 通知中心中文化盘点：DB 有行、代码无产生点）——仅为存量显示
  { code: 'BID_EVALUATION_RESULT', label: '评标结果', domain: 'bid', icon: 'ClipboardCheck', tone: 'green', actionable: false, audiences: LEGACY('历史类型'), channels: IN_APP, deprecated: true },
  { code: 'BID_OPENING', label: '开标通知', domain: 'bid', icon: 'Gavel', tone: 'blue', actionable: false, audiences: LEGACY('历史类型'), channels: IN_APP, deprecated: true },
  { code: 'BID_REMINDER', label: '投标提醒', domain: 'bid', icon: 'Clock', tone: 'orange', actionable: false, audiences: LEGACY('历史类型'), channels: IN_APP, deprecated: true },
];

/** 全量注册表（代码顺序 = 域顺序：bid → expert → supplier → account → archive → announcement → contract → system） */
export const NOTIFICATION_REGISTRY: NotificationTypeSpec[] = [
  ...BID_SPECS,
  ...EXPERT_SPECS,
  ...SUPPLIER_SPECS,
  ...ACCOUNT_SPECS,
  ...ARCHIVE_SPECS,
  ...ANNOUNCEMENT_SPECS,
  ...CONTRACT_SPECS,
  ...SYSTEM_SPECS,
];

export const NOTIFICATION_REGISTRY_MAP: Record<string, NotificationTypeSpec> = Object.fromEntries(
  NOTIFICATION_REGISTRY.map(s => [s.code, s]),
);

/** :3007 开评标管理端可见类型（2026-11-23 用户裁定「3007 只能与开标评标相关」）：
 *  bid 域全集——本端登录角色（admin/bid_host/leader/staff）只看开评标现场矩阵，
 *  供应商审批、账号审批、归档、公告等管理域通知归 :3005 通知中心。
 *  注册表 domain 派生，新增 bid 域类型自动生效。 */
export const BID_PORTAL_NOTIFICATION_TYPES: string[] = NOTIFICATION_REGISTRY
  .filter(s => s.domain === 'bid')
  .map(s => s.code);

/** 按注册表渲染通知载荷（bid 域模板收口入口；无 render 的类型返回 null，由调用点自拟文案） */
export function renderNotificationPayload(
  type: string,
  ctx: NotificationRenderCtx,
): { title: string; content: string; link?: string } | null {
  const spec = NOTIFICATION_REGISTRY_MAP[type];
  if (!spec) return null;
  const out: { title: string; content: string; link?: string } | null = spec.render ? spec.render(ctx) : null;
  if (out && spec.link) out.link = spec.link(ctx);
  return out;
}
