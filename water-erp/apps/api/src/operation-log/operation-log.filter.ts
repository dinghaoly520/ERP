/**
 * 排除模式：
 * - string：路径前缀匹配（任意方法）
 * - RegExp：路径正则匹配（任意方法）
 * - { method, path }：方法限定 + 路径（字符串前缀或正则）——用于「只排除轮询 GET、保留写操作审计」的场景
 * - { method, path, storeOnly: true }：命中后控制台照拦（成功静默、失败也不打行），但
 *   OperationLog 照常落库——2026-12-11 用户裁定（审计 Q1/P7-3）：「生产控制台日志拦截，
 *   但是平台后端必须完整记录」。目前只用于 12-02 降噪三类里的①匿名公开读。
 */
export type ExcludePattern =
  | string
  | RegExp
  | { method?: string; path: string | RegExp; storeOnly?: boolean };

/** 确定性噪声：Swagger / socket.io / 健康检查 + 各门户高频轮询端点 */
export const DEFAULT_EXCLUDE_PATHS: ExcludePattern[] = [
  '/api/docs',
  '/api/docs-json',
  '/api-json',
  /^\/socket\.io\//,
  '/api/health',
  '/api/healthz',
  // ── 高频轮询（30s/数秒级心跳式请求，记录只会制造日志膨胀）──
  '/api/notifications/unread-count', // 30s ×3 门户（web/bid-portal/supplier-portal）
  '/api/supplier/stats', // web 驾驶舱 30s
  '/api/alerts/overview', // :3011 移动驾驶舱资源告警卡轮询（2026-11-20 核实：web 已无消费——注释曾张冠李戴）
  '/api/tender-review/rules/extract/tasks/', // 3s 轮询（该前缀下只有 GET，前缀安全）
  // 以下前缀下有写端点（DELETE/stop/resolve、POST confirm/decline），用方法限定只排除轮询 GET、保留写审计
  { method: 'GET', path: '/api/auth/heartbeat' }, // 15s 单设备登录心跳（AuthGuard 实际校验）
  { method: 'GET', path: '/api/tender-review/review/tasks' }, // 2s 轮询审查任务状态
  { method: 'GET', path: '/api/expert-admin/invitations/' }, // 5s 轮询专家邀请状态
  { method: 'GET', path: '/api/ai-bid-analysis/tasks' }, // 3s/1.5s 轮询分析进度（controller 待补，面向未来）
  { method: 'GET', path: /^\/api\/bid\/projects\/[^/]+\/ai-analysis-progress$/ }, // 3s 轮询 AI 评标进度（:3007 卡片）；同前缀写端点（retry/rerun）保留审计
  { method: 'GET', path: '/api/bid/projects/dashboard' }, // 30s 轮询开标任务板（:3007 O5，2026-08-28）；该路径无写端点，方法限定保持风格一致
  { method: 'GET', path: '/api/supplier/approvals/my-pending-count' }, // 供应商角标轮询（2026-11-26，任务 7）；同前缀有写端点，只排除 GET
  { method: 'GET', path: /^\/api\/bid\/projects\/[^/]+\/expert-verification$/ }, // 30s 轮询核验矩阵（:3007，2026-09-18 身份核验设计 §4.5）；纯只读展示端点
  { method: 'GET', path: '/api/operation-log' }, // :3005 操作日志查询页翻页/筛选自查询（只读浏览非业务动作，2026-09-16）；前缀覆盖 /archive 归档清单与 verify（均 GET），日志页浏览自身不入日志防审计噪音
  // ── dual-v3（评审修复）：解密上传 multipart 含 fieldsJson+nonce——nonce 为唱标承诺随机数，
  //    开标窗口内属敏感负载，请求体入 OperationLog 泄露面不必要（行为本身已有监督日志/审计双留痕）──
  { method: 'POST', path: /^\/api\/supplier-portal\/bid-submissions\/[^/]+\/decrypt-upload$/ },
  // ── TAB-SYNC-01（spec §11.4）：评分草稿双端 2s 防抖自动保存噪音；真评分审计在
  //    BidScoreRecordHistory 快照+监督日志，草稿写不承载审计职责 ──
  { method: 'POST', path: /^\/api\/expert\/projects\/[^/]+\/score-draft$/ },
  // ── 国资监管对外提取接口（2026-11-30）：外部平台按需拉取，频次不受本系统控制；每次到达控制器的请求已由
  //    SasacOpenAccessLog 专门留痕（含 401/403/404），再落 OperationLog 只会重复膨胀。该前缀下全部是 GET 只读 ──
  { method: 'GET', path: '/api/sasac/open/' },
  // ── 项目管理慢接口「处理中」（2026-11-25）：前端凭单号长轮询重取任务结果。这次操作已在任务结束时
  //    记了最终结果，重取只是取回它，再记只会制造噪音 ──
  { method: 'GET', path: /^\/api\/project-management\/pending-jobs\/[^/]+$/ },
  // ── 日志降噪（2026-12-02）：生产日志被「不带业务含义的成功读」刷屏，读不出谁在做什么。
  //    判据三条——匿名公开读、会话与布局自检、按定时器轮询的只读接口。命中后成功静默、不落库；
  //    失败仍由异常过滤器打一行。全部限定 GET：同前缀/同路径的写操作与子资源读照常记录。
  //    进页面只读一次状态的接口不在此列（那是真实查看行为）；新增按定时器轮询的接口须照此登记。
  //    2026-12-11 修订（审计 Q1/P7-3 用户裁定）：①匿名公开读改 storeOnly——控制台照拦
  //    （刷屏问题继续压住），但 OperationLog 照常落库（平台后端完整记录，含失败行）；
  //    ②会话自检、③定时轮询维持「成功静默、不落库」原口径。
  // ① 匿名公开读：没有「谁」，成功也没有信息量——storeOnly：控制台拦截、后端照记
  { method: 'GET', path: '/api/announcements/public', storeOnly: true }, // 公开门户首页每次访问并发取 12 类公告（生产实录：110ms 内 24 行）；含公开详情
  { method: 'GET', path: /^\/api\/time\/?$/, storeOnly: true }, // 服务器标准时钟（截止预检 / 标准时钟组件校时）
  { method: 'GET', path: '/api/system-config/clarification-notice', storeOnly: true }, // 公开配置：投标详情页每次加载取一次；同路径 PUT 是管理员写操作
  { method: 'GET', path: '/api/system-config/objection-contact', storeOnly: true },
  { method: 'GET', path: /^\/api\/bigscreen\/overview\/?$/, storeOnly: true }, // 大屏总览聚合（匿名公开读；大屏页 60 秒自刷——公开端点须留审计行，不进③不落库桶）
  // ② 会话与布局自检：每次进页面都带一遍、不表达业务动作
  { method: 'GET', path: /^\/api\/auth\/me\/?$/ }, // 各门户的会话闸门（中间件每次页面导航、外壳挂载各调一次；开发库近 14 天占全部行的 11.9%）。PATCH me、me/login-history 照常记
  { method: 'GET', path: '/api/user-settings' }, // 工作台布局级个人设置；同路径 PATCH 照常记
  { method: 'GET', path: /^\/api\/supplier-portal\/profile\/?$/ }, // 供应商个人资料（精确匹配：profile/cert* 是 U 盾证书业务读）
  { method: 'GET', path: /^\/api\/supplier-portal\/status\/?$/ }, // 供应商账户状态
  { method: 'GET', path: '/api/expert/profile/contact-check' }, // 专家联系方式核验状态
  // ③ 定时轮询：页面开着就按固定间隔打
  { method: 'GET', path: '/api/notifications' }, // 通知列表（供应商工作台 / 通知页 30s）；连带 unread-count
  { method: 'GET', path: /^\/api\/bid\/projects\/[^/]+\/?$/ }, // 投标项目详情（:3005 开标确认面板 30s）。监管时间线只取该项目最近 150 行，轮询行会把真动作挤出去
  { method: 'GET', path: /^\/api\/expert\/projects\/[^/]+\/?$/ }, // 专家项目详情（待签到 / 口令待验 / 启动前待命时 10s）
  { method: 'GET', path: /^\/api\/expert\/projects\/[^/]+\/focus-hint\/?$/ }, // 平板联动提示（平板打分页 2.5s，评标全程不停——单台一小时 1400 多行）。桌面端发出的 POST 是真动作
  { method: 'GET', path: /^\/api\/expert\/pairing-ticket\/[^/]+\/status\/?$/ }, // 出码后桌面端 3s 查配对状态
  { method: 'GET', path: /^\/api\/expert\/projects\/[^/]+\/pairing-photo-status\/?$/ }, // 平板留档照豁免 5s
  { method: 'GET', path: /^\/api\/opening-hall\/[^/]+\/presence\/?$/ }, // 开标大厅在场名单（交流抽屉打开期间 30s 兜底）
  { method: 'GET', path: /^\/api\/announcements\/(?:project\/)?[^/]+\/participants\/?$/ }, // 公告投标情况（公告详情页 / 投标情况弹窗、项目详情面板 30s）
  { method: 'GET', path: '/api/supplier/rsvp/list' }, // 回执清单（供应商选取页 30s）；rsvp/verify 是打开回执链接的真实事件，不牵连
  { method: 'GET', path: /^\/api\/knowledge\/?$/ }, // 知识库列表（审查文件面板开着时 5s）
  { method: 'GET', path: '/api/knowledge/assistant-overview' }, // 评审助手面板开着时 5s
  { method: 'GET', path: '/api/site-monitor/view' }, // 现场监控快照 2s 轮询（令牌页/监督视图区块，前缀含 /view 与 /view/cameras/:id/snapshot）；观看审计由 MonitorAccessLog 承担
];

/**
 * 解析 OPERATION_LOG_EXCLUDE 环境变量（逗号分隔）。
 * `/.../flags` 形式识别为正则，其余按字符串前缀匹配。
 * （对象形式仅供代码内默认值使用，env 保持纯字符串配置。）
 */
export function parseExcludePaths(raw?: string): ExcludePattern[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^\/(.+)\/([gimsuy]*)$/);
      if (m) {
        try {
          // 剥掉 g/y 旗标（2026-12-11 评审）：test() 对带 g/y 的正则有状态（lastIndex 随命中前移），
          // 同一条目的两次匹配（拦截器+过滤器）会按请求顺序得出不同结果
          return new RegExp(m[1], m[2].replace(/[gy]/g, ''));
        } catch {
          return part;
        }
      }
      return part;
    });
}

/** 归一化方法：HEAD 由 Express 路由到 GET 处理器（req.method 仍是 HEAD）——排除口径按 GET 算，
 *  否则健康探针 `HEAD /api/time` 之类绕过全部 GET 排除项（先例 pmi-ownership.guard.ts） */
function normalizedMethod(method: string): string {
  return method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
}

/** 是否应排除记录：非 /api 前缀（大小写不敏感——Express 路由本身不区分大小写，
 *  `/API/…` 同样到达处理器，不能因大写前缀整条免记），或命中任一排除模式（对象模式按 method 限定） */
export function shouldExclude(
  method: string,
  path: string,
  exclude: ExcludePattern[],
): boolean {
  if (!path.toLowerCase().startsWith('/api')) return true;
  const m = normalizedMethod(method);
  return exclude.some((p) => {
    if (typeof p === 'string') return path.startsWith(p);
    if (p instanceof RegExp) return p.test(path);
    if (p.method && p.method.toUpperCase() !== m) return false;
    return typeof p.path === 'string' ? path.startsWith(p.path) : p.path.test(path);
  });
}

/**
 * 是否「只拦控制台、后端照记」（storeOnly，2026-12-11 Q1/P7-3）：命中任一带 storeOnly 的对象模式
 * 即为真——即便同请求也命中了普通排除项，storeOnly 优先（落库不能丢）。调用方须先经 shouldExclude。
 */
export function shouldStoreOnly(
  method: string,
  path: string,
  exclude: ExcludePattern[],
): boolean {
  const m = normalizedMethod(method);
  return exclude.some((p) => {
    if (typeof p === 'string' || p instanceof RegExp || !p.storeOnly) return false;
    if (p.method && p.method.toUpperCase() !== m) return false;
    return typeof p.path === 'string' ? path.startsWith(p.path) : p.path.test(path);
  });
}
