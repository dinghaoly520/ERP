import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude } from './operation-log.filter';

describe('shouldExclude', () => {
  it('非 /api 前缀（静态资源）排除', () => {
    expect(shouldExclude('GET', '/_next/static/app.js', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('Swagger /api/docs 排除', () => {
    expect(shouldExclude('GET', '/api/docs', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/docs-json', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('socket.io 排除（正则）', () => {
    expect(shouldExclude('GET', '/socket.io/?EIO=4', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('健康检查排除', () => {
    expect(shouldExclude('GET', '/api/health', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('正常业务接口放行', () => {
    expect(shouldExclude('GET', '/api/bid/projects', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/auth/me', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it(':3007 任务板 30s 轮询 GET 排除（O5，2026-08-28）', () => {
    expect(shouldExclude('GET', '/api/bid/projects/dashboard', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('操作日志页自查询 GET 排除（2026-09-16：翻页/筛选浏览不入日志防审计噪音）', () => {
    // 拦截器传 req.path（不含 query 串）
    expect(shouldExclude('GET', '/api/operation-log', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/operation-log/my', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/operation-log/archive', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/operation-log/archive/verify/2026_08', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('高频轮询 GET 排除（通知角标/驾驶舱统计/审查任务轮询）', () => {
    expect(shouldExclude('GET', '/api/notifications/unread-count', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/supplier/stats', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/alerts/overview', DEFAULT_EXCLUDE_PATHS)).toBe(true); // :3011 告警卡轮询（catalog/admin/stats 死条目已随模块删除清理）
    expect(shouldExclude('GET', '/api/alerts/overview', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/tender-review/review/tasks/abc123', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/tender-review/rules/extract/tasks/t1', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/expert-admin/invitations/p1', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 「高频轮询 GET 排除」用例内追加：
    expect(shouldExclude('GET', '/api/bid/projects/p1/ai-analysis-progress', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('供应商角标轮询 my-pending-count 只排除 GET（2026-11-26）', () => {
    expect(shouldExclude('GET', '/api/supplier/approvals/my-pending-count', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/supplier/approvals/my-pending-count', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('方法限定：写操作仍被记录（GET-only 模式不吞写审计）', () => {
    // review/tasks 前缀下的 DELETE/stop/resolve
    expect(shouldExclude('DELETE', '/api/tender-review/review/tasks/x', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/tender-review/review/tasks/x/stop', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('PATCH', '/api/tender-review/review/tasks/x/issues/resolve', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // invitations 前缀下的 confirm/decline
    expect(shouldExclude('POST', '/api/expert-admin/invitations/p1/u1/confirm', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/expert-admin/invitations/p1/u1/decline', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 同路径 GET 仍排除
    expect(shouldExclude('GET', '/api/expert-admin/invitations/p1/u1/confirm', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 「方法限定」用例内追加（该前缀下还有 retry POST，必须保留审计）：
    expect(shouldExclude('POST', '/api/bid/projects/p1/retry-ai-bidders', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/bid/projects/p1', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('字符串前缀模式仍匹配任意方法（向后兼容）', () => {
    expect(shouldExclude('POST', '/api/notifications/unread-count', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/docs', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/docs', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('对象模式：method 大小写不敏感', () => {
    expect(shouldExclude('get', '/api/tender-review/review/tasks/x', DEFAULT_EXCLUDE_PATHS)).toBe(true);
  });

  it('TAB-SYNC-01：评分草稿 2s 防抖自动保存 POST 排除（真评分审计在 BidScoreRecordHistory 快照+监督日志，spec §11.4）', () => {
    expect(shouldExclude('POST', '/api/expert/projects/p1/score-draft', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 方法限定：GET 读草稿（合并读取）不受本条牵连
    expect(shouldExclude('GET', '/api/expert/projects/p1/score-draft', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 正则 $ 锚：相邻路径不受牵连（如 score-draft 下的子路径）
    expect(shouldExclude('POST', '/api/expert/projects/p1/score-draft/extra', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('国资监管对外提取 GET 排除（2026-11-30：外部平台拉取已由 SasacOpenAccessLog 留痕，不重复入操作日志）；管理端 sasac 路径不受牵连', () => {
    expect(shouldExclude('GET', '/api/sasac/open/v1/extract', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/sasac/open/v1/versions', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/sasac/open/v1/versions/3', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 方法限定：非 GET（如探路 POST）仍记录
    expect(shouldExclude('POST', '/api/sasac/open/v1/extract', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 前缀不牵连管理端（/api/sasac/publish、/api/sasac/credential、/api/sasac/access-logs 等 admin 操作照常审计）
    expect(shouldExclude('POST', '/api/sasac/publish', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/sasac/access-logs', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/project-management/pending-jobs/abc', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/project-management/pending-jobs/abc', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });
});

describe('parseExcludePaths', () => {
  it('解析逗号分隔字符串前缀', () => {
    const r = parseExcludePaths('/api/bid/open/poll,/api/score/progress');
    expect(r).toEqual(['/api/bid/open/poll', '/api/score/progress']);
  });

  it('识别 /.../ 形式为正则', () => {
    const r = parseExcludePaths('/^\\/api\\/poll\\//');
    expect(r[0]).toBeInstanceOf(RegExp);
    expect((r[0] as RegExp).test('/api/poll/x')).toBe(true);
  });

  it('空/未定义 → []', () => {
    expect(parseExcludePaths(undefined)).toEqual([]);
    expect(parseExcludePaths('')).toEqual([]);
  });
});
