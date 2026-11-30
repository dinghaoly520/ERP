/**
 * 排除模式：
 * - string：路径前缀匹配（任意方法）
 * - RegExp：路径正则匹配（任意方法）
 * - { method, path }：方法限定 + 路径（字符串前缀或正则）——用于「只排除轮询 GET、保留写操作审计」的场景
 */
export type ExcludePattern =
  | string
  | RegExp
  | { method?: string; path: string | RegExp };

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
          return new RegExp(m[1], m[2]);
        } catch {
          return part;
        }
      }
      return part;
    });
}

/** 是否应排除记录：非 /api 前缀，或命中任一排除模式（对象模式按 method 限定） */
export function shouldExclude(
  method: string,
  path: string,
  exclude: ExcludePattern[],
): boolean {
  if (!path.startsWith('/api')) return true;
  return exclude.some((p) => {
    if (typeof p === 'string') return path.startsWith(p);
    if (p instanceof RegExp) return p.test(path);
    if (p.method && p.method.toUpperCase() !== method.toUpperCase()) return false;
    return typeof p.path === 'string' ? path.startsWith(p.path) : p.path.test(path);
  });
}
