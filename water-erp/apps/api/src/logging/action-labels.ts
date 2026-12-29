/**
 * 请求动作的中文名（设计稿 6.6）——日志完成行里「谁在做什么」的「做什么」。
 *
 * 三级来源：纠偏表 → `@ApiOperation` 摘要 → 无。摘要大多是英文（"List projects"），
 * 看日志要中文，故给常用路由做了纠偏表；表里没有的退回摘要，再没有就不带动作段。
 */

/**
 * `@ApiOperation` 装饰器元信息的键。用字面量而不是从 @nestjs/swagger 深层导入
 * `DECORATORS`：11.4.4 的包导出表不开放 dist 下的深层路径，类型与运行时都走不通。
 * 该键的取值与 @nestjs/swagger 内部常量一致（测试钉在真实装饰器上）。
 */
export const API_OPERATION_METADATA_KEY = 'swagger/apiOperation';

/**
 * 中文动作名纠偏表（设计稿附录 B 的全量路由，另加 PATCH /api/user-settings 保存个人设置）。
 * 键为 `方法 /api/路径`；路径参数名以实际路由为准（如开标大厅的 :projectId）。
 */
export const ACTION_LABEL_OVERRIDES: Record<string, string> = {
  'GET /api/project-management': '项目列表',
  'GET /api/project-management/project-attributions': '项目归属选项',
  'GET /api/user-settings': '读取个人设置',
  'PATCH /api/user-settings': '保存个人设置',
  'GET /api/work-arrangements': '工作安排列表',
  'GET /api/work-arrangements/daily-plan': '今日安排',
  'POST /api/work-arrangements/daily-plan/refresh': '重新生成今日安排',
  'GET /api/work-arrangements/portrait': '工作画像',
  'GET /api/supplier-portal/status': '我的供应商状态',
  'GET /api/supplier-portal/profile': '我的供应商资料',
  'GET /api/supplier-portal/bid-projects': '可投项目列表',
  'GET /api/supplier-portal/bid-projects/:id': '投标项目详情',
  'GET /api/supplier-portal/award-letters': '我的中标通知书',
  'GET /api/supplier-portal/contracts': '我的合同',
  'GET /api/supplier-portal/dashboard-stats': '供应商首页统计',
  'GET /api/time': '服务器时间',
  'POST /api/tender-sample': '新建范本',
  'POST /api/project-management/:id/qualification-clauses/extract': 'AI 提取资格条件条款',
  'POST /api/supplier-portal/bid-projects/:id/qualification-clauses/check': '资格条款 AI 检验',
  'GET /api/expert/projects': '我的评标项目列表',
  'GET /api/expert/projects/:projectId': '评标项目详情',
  'GET /api/expert/projects/:projectId/my-scores': '我的评分',
  'GET /api/expert/profile/contact-check': '联系方式核查',
  'GET /api/opening-hall/:projectId/messages': '开标大厅消息',
  'GET /api/procurements': '采购台账列表',
  'GET /api/knowledge': '知识库列表',
  'GET /api/tender-review/rules': '合规规则列表',
  'GET /api/tender-review/review/stats/today': '今日审查统计',
  'GET /api/expert-admin/demand-rep-directory': '需求方代表名录',
};

/**
 * 路由模式归一：补开头斜杠与 /api 前缀、去结尾斜杠。空值返回 undefined——
 * 拿不到路由信息（路由匹配前就失败的请求）调用方就不带动作段。
 */
export function normalizeRoutePattern(route: string | null | undefined): string | undefined {
  if (!route) return undefined;
  let r = route.trim();
  if (!r) return undefined;
  if (!r.startsWith('/')) r = `/${r}`;
  if (!r.startsWith('/api')) r = `/api${r}`;
  while (r.length > 1 && r.endsWith('/')) r = r.slice(0, -1);
  return r;
}

/**
 * 三级来源取动作名：纠偏表 → 非空摘要 → undefined。
 * 纠偏表在摘要之前：同一路由上摘要（英文）与中文名并存时以中文为准。
 */
export function resolveActionLabel(
  method: string,
  route: string | null | undefined,
  summary: string | undefined,
): string | undefined {
  const normalized = normalizeRoutePattern(route);
  if (normalized) {
    // 按自有属性查：键名是字面量拼的字符串，prototype 链上不存在同名的中文值，
    // 但保持与 labels.ts 同款口径，防意外命中原型链。
    const key = `${method} ${normalized}`;
    if (Object.prototype.hasOwnProperty.call(ACTION_LABEL_OVERRIDES, key)) {
      return ACTION_LABEL_OVERRIDES[key];
    }
  }
  return summary || undefined;
}

/**
 * 路径第一段（控制器前缀）→ 所属功能的中文名。
 * 中文动作名只覆盖一部分路由，其余的接口路径（/api/expert-admin/:id）对看健康页的人来说读不懂，
 * 至少要说出是哪个功能在报错、变慢（2026-11-30 文案裁定）。
 * 键是 @Controller('…') 的第一段；新增控制器时须补一行——action-labels.spec 会扫源码核对。
 */
export const ROUTE_MODULE_LABELS: Readonly<Record<string, string>> = {
  ai: 'AI 投标分析',
  alerts: '提醒',
  announcements: '公告',
  archive: '归档',
  assistant: '智能助手',
  'audit-log': '审计日志',
  auth: '登录与账号',
  badge: '未读角标',
  bid: '开评标',
  bigscreen: '大屏',
  ca: '数字证书',
  chat: '在线交流',
  companies: '公司',
  contracts: '合同',
  dashboard: '首页驾驶舱',
  drafts: '草稿',
  expert: '专家评标',
  'expert-admin': '专家管理',
  knowledge: '知识库',
  notifications: '通知',
  objections: '异议',
  'opening-hall': '开标大厅',
  'operation-log': '操作日志',
  performance: '质效指标',
  procurement: '采购台账',
  procurements: '采购台账',
  progress: '项目进度',
  'project-management': '项目管理',
  sasac: '国资监管',
  search: '全局搜索',
  'site-monitor': '现场监控',
  'stage-compliance': '阶段合规检查',
  supplier: '供应商管理',
  'supplier-portal': '供应商门户',
  'system-config': '系统配置',
  time: '服务器时间',
  'tender-history': '历史采购文件',
  'tender-review': '文档审查',
  'tender-sample': '范文库',
  'tender-write': '采购文件编写',
  upload: '文件上传下载',
  'user-settings': '个人设置',
  verification: '短信验证码',
  visitor: '来访接待',
  'work-arrangements': '工作安排',
  'work-templates': '工作模板',
  workflow: '流程',
};

/** 路由所属功能的中文名：路径第一段对不上任何功能时返回 undefined */
export function routeModuleLabel(route: string | null | undefined): string | undefined {
  const normalized = normalizeRoutePattern(route);
  if (!normalized) return undefined;
  const segment = normalized.slice('/api/'.length).split('/')[0];
  if (!segment || !Object.prototype.hasOwnProperty.call(ROUTE_MODULE_LABELS, segment)) return undefined;
  return ROUTE_MODULE_LABELS[segment];
}

/**
 * 这条路由「是哪个功能在做什么」的中文说法：中文动作名 → 所属功能 → undefined。
 * 供健康页的报错榜、慢接口榜、最近错误明细用；调用方拿到 undefined 时显示原始路径。
 */
export function routeSubjectLabel(method: string, route: string | null | undefined): string | undefined {
  return resolveActionLabel(method, route, undefined) ?? routeModuleLabel(route);
}

/**
 * 一条请求记录的中文说法（慢接口榜、最近错误明细用）：先按路由模式找中文动作名或所属功能，
 * 再按实际路径找；都看不出是哪个功能返回 null。
 * 请求当时记下的动作名（OperationLog.meta.action）这里**不用**——它是接口摘要，多数是写给开发看的
 * （「可配置阶段清单（内置表全部 stageKey）」「…（2026-09-20 spec §4）」），只取 meta.route（路由模式）。
 * meta 形状不对、老行没有 meta，都按没有路由模式处理。
 */
export function logRowLabel(
  method: string,
  path: string | null | undefined,
  meta: unknown,
): string | null {
  const m = meta && typeof meta === 'object' ? (meta as { route?: unknown }) : {};
  return routeSubjectLabel(method, typeof m.route === 'string' ? m.route : undefined) ?? routeSubjectLabel(method, path) ?? null;
}
