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
  'GET /api/platform-push/pending': '待推送清单',
  'POST /api/tender-sample': '新建范本',
  'GET /api/expert/projects': '我的评审项目列表',
  'GET /api/expert/projects/:projectId': '评审项目详情',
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
