import { DEFAULT_EXCLUDE_PATHS, parseExcludePaths, shouldExclude, shouldStoreOnly } from './operation-log.filter';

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
    // 原「放行」样本 /api/auth/me 是会话自检，2026-12-02 起入排除表（见下方「日志降噪」用例）；换成真实业务读
    expect(shouldExclude('GET', '/api/expert/profile', DEFAULT_EXCLUDE_PATHS)).toBe(false);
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
    // 正则 $ 锚：不牵连子路径（评标结果读是真业务读）
    expect(shouldExclude('GET', '/api/bid/projects/p1/evaluation-results', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // GET /api/bid/projects/p1 本身 2026-12-02 起入排除表（开标确认面板 30s 轮询，见下方「日志降噪·定时轮询」）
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

  // ── 日志降噪（2026-12-02）：生产日志被「不带业务含义的成功读」刷屏，读不出谁在做什么。
  //    判据三条——匿名公开读、会话与布局自检、按定时器轮询；失败照旧打一行（异常过滤器），只是不再落库。
  it('日志降噪·匿名公开读：没有「谁」，成功也没有信息量；管理端同前缀接口与同路径写操作不受牵连', () => {
    // 公开门户首页每次访问并发取 12 类公告（生产实录：110ms 内 24 行）
    expect(shouldExclude('GET', '/api/announcements/public', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/announcements/public/abc123', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 服务器标准时钟（截止预检 / 标准时钟组件的校时）
    expect(shouldExclude('GET', '/api/time', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 公开配置：供应商投标详情页每次加载各取一次
    expect(shouldExclude('GET', '/api/system-config/clarification-notice', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/system-config/objection-contact', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 不牵连：管理端公告接口照常记录
    expect(shouldExclude('GET', '/api/announcements', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/announcements/abc123', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/announcements', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 不牵连：同路径的管理员写操作
    expect(shouldExclude('PUT', '/api/system-config/clarification-notice', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('PUT', '/api/system-config/objection-contact', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/system-config/health', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('日志降噪·会话与布局自检：每次进页面都带一遍、不表达业务动作；同路径写操作与相邻业务读照常记录', () => {
    // /auth/me 是各门户的会话闸门（中间件每次页面导航、外壳挂载各调一次；开发库近 14 天占全部行的 11.9%）
    expect(shouldExclude('GET', '/api/auth/me', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/auth/me/', DEFAULT_EXCLUDE_PATHS)).toBe(true); // 带尾斜杠的请求同样命中
    expect(shouldExclude('PATCH', '/api/auth/me', DEFAULT_EXCLUDE_PATHS)).toBe(false); // admin 直改资料
    expect(shouldExclude('GET', '/api/auth/me/login-history', DEFAULT_EXCLUDE_PATHS)).toBe(false); // 本人登录历史是真实查看
    expect(shouldExclude('GET', '/api/user-settings', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('PATCH', '/api/user-settings', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/supplier-portal/profile', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/supplier-portal/status', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 不牵连：U 盾证书读是真实业务读（精确匹配，不用前缀）
    expect(shouldExclude('GET', '/api/supplier-portal/profile/cert', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/supplier-portal/profile/cert/challenge', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('DELETE', '/api/supplier-portal/profile/cert/c1', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/expert/profile/contact-check', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/expert/profile', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('PATCH', '/api/expert/profile', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/expert/profile/confirm-contact', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('日志降噪·定时轮询：页面开着就按固定间隔打的只读接口；同前缀的写接口与子资源读照常记录', () => {
    // 通知列表（供应商工作台 / 通知页 30s）
    expect(shouldExclude('GET', '/api/notifications', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/notifications/mark-all-read', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 投标项目详情（:3005 开标确认面板 30s；监管时间线只取该项目最近 150 行，轮询行会把真动作挤出去）
    expect(shouldExclude('GET', '/api/bid/projects/p1', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/bid/projects/p1/', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('PATCH', '/api/bid/projects/p1', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 专家项目详情（待签到 / 口令待验 / 启动前待命时 10s）
    expect(shouldExclude('GET', '/api/expert/projects/p1', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 平板联动提示（平板打分页 2.5s，评标全程不停——单台一小时 1400 多行）；桌面端发出联动是真动作
    expect(shouldExclude('GET', '/api/expert/projects/p1/focus-hint', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/expert/projects/p1/focus-hint', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 配对：出码后桌面端 3s 查状态；平板留档照豁免 5s
    expect(shouldExclude('GET', '/api/expert/pairing-ticket/t1/status', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/expert/projects/p1/pairing-photo-status', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('POST', '/api/expert/projects/p1/pairing-photo', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('DELETE', '/api/expert/projects/p1/pairing', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 开标大厅在场名单（交流抽屉打开期间 30s 兜底）
    expect(shouldExclude('GET', '/api/opening-hall/p1/presence', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 公告投标情况（公告详情页 / 投标情况弹窗、项目详情面板 30s）
    expect(shouldExclude('GET', '/api/announcements/a1/participants', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/announcements/project/P-2026-001/participants', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // 回执清单（供应商选取页 30s）
    expect(shouldExclude('GET', '/api/supplier/rsvp/list', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/supplier/rsvp/verify', DEFAULT_EXCLUDE_PATHS)).toBe(false); // 打开回执链接是真实事件
    expect(shouldExclude('POST', '/api/supplier/rsvp/respond', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 知识库（审查文件面板、评审助手面板开着时 5s）
    expect(shouldExclude('GET', '/api/knowledge', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/knowledge/assistant-overview', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/knowledge/k1', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/knowledge', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('现场监控快照 2s 轮询（2026-12-29）：令牌页/监督视图区块的 GET 排除，观看审计由 MonitorAccessLog 承担；管理面摄像机/令牌接口照常记录', () => {
    expect(shouldExclude('GET', '/api/site-monitor/view', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('GET', '/api/site-monitor/view/cameras/c1/snapshot', DEFAULT_EXCLUDE_PATHS)).toBe(true); // 前缀连带快照子路径
    // 方法限定：非 GET 不排除
    expect(shouldExclude('POST', '/api/site-monitor/view', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 不牵连：管理面（摄像机增删改查、项目选择器、令牌签发/吊销/访问记录）都是真实操作
    expect(shouldExclude('GET', '/api/site-monitor/cameras', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/site-monitor/cameras', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/site-monitor/projects', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/site-monitor/tokens', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('POST', '/api/site-monitor/tokens/t1/revoke', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldExclude('GET', '/api/site-monitor/tokens/t1/access-log', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 与 ③ 同口径：排除但不 storeOnly（成功静默、不落库；观看留痕在 MonitorAccessLog）
    expect(shouldStoreOnly('GET', '/api/site-monitor/view', DEFAULT_EXCLUDE_PATHS)).toBe(false);
  });

  it('storeOnly（2026-12-11 Q1/P7-3）：①匿名公开读四条只拦控制台、后端照记；②③维持全排除；同路径写操作不受影响', () => {
    // ① 匿名公开读：排除（控制台拦截）且 storeOnly（OperationLog 照落）
    for (const p of [
      '/api/announcements/public',
      '/api/announcements/public/abc123',
      '/api/time',
      '/api/system-config/clarification-notice',
      '/api/system-config/objection-contact',
    ]) {
      expect(shouldExclude('GET', p, DEFAULT_EXCLUDE_PATHS)).toBe(true);
      expect(shouldStoreOnly('GET', p, DEFAULT_EXCLUDE_PATHS)).toBe(true);
    }
    // 同路径写操作照常完整记录（既不排除更不 storeOnly）
    expect(shouldExclude('PUT', '/api/system-config/clarification-notice', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldStoreOnly('PUT', '/api/system-config/clarification-notice', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // ② 会话自检 / ③ 定时轮询：维持「成功静默、不落库」原口径——排除但不 storeOnly
    for (const p of ['/api/auth/me', '/api/notifications', '/api/bid/projects/p1', '/api/knowledge']) {
      expect(shouldExclude('GET', p, DEFAULT_EXCLUDE_PATHS)).toBe(true);
      expect(shouldStoreOnly('GET', p, DEFAULT_EXCLUDE_PATHS)).toBe(false);
    }
    // 未命中排除表的普通请求不是 storeOnly
    expect(shouldStoreOnly('GET', '/api/expert/profile', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    // 环境变量追加的排除项（纯字符串/正则）永远不是 storeOnly
    const envOnly = parseExcludePaths('/api/foo,/^\\/api\\/bar\\//');
    expect(shouldExclude('GET', '/api/foo', envOnly)).toBe(true);
    expect(shouldStoreOnly('GET', '/api/foo', envOnly)).toBe(false);
  });

  it('排除口径的三个边界（2026-12-11 评审采纳）：/api 前缀大小写不敏感、HEAD 按 GET 算、env 正则剥 g/y', () => {
    // Express 路由不区分大小写——/API/… 同样到达处理器，不能因大写前缀整条免记（法定留存旁路）
    expect(shouldExclude('POST', '/API/project-management/p1/complete', DEFAULT_EXCLUDE_PATHS)).toBe(false);
    expect(shouldStoreOnly('GET', '/API/TIME', DEFAULT_EXCLUDE_PATHS)).toBe(false); // 大写路径不吃 storeOnly，照常完整记录
    // HEAD 由 Express 路由到 GET 处理器（req.method 仍是 HEAD）——健康探针不能绕过 GET 排除项
    expect(shouldExclude('HEAD', '/api/time', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldStoreOnly('HEAD', '/api/time', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    expect(shouldExclude('HEAD', '/api/notifications', DEFAULT_EXCLUDE_PATHS)).toBe(true);
    // env 追加的正则条目剥掉 g/y 旗标——带状态的 test() 会让同一条目在拦截器/过滤器两次匹配间漂移
    const withFlags = parseExcludePaths('/^\\/api\\/foo\\//g');
    expect(withFlags[0]).toBeInstanceOf(RegExp);
    expect((withFlags[0] as RegExp).flags).not.toMatch(/[gy]/);
    expect(shouldExclude('GET', '/api/foo/x', withFlags)).toBe(true);
    expect(shouldExclude('GET', '/api/foo/y', withFlags)).toBe(true); // 连续两次命中一致（g 旗标下第二次会漏）
  });

  it('日志降噪不扩大：进页面读一次状态的接口、各端子资源读仍是真实查看行为，照常记录', () => {
    for (const p of [
      // 供应商投标详情页 / 投递页每次进入读一次（不是定时器，频率有限）
      '/api/supplier-portal/bid-projects/p1',
      '/api/supplier-portal/bid-projects/p1/bid-document',
      '/api/supplier-portal/bid-projects/p1/my-outcome',
      '/api/supplier-portal/bid-submissions/p1',
      '/api/supplier-portal/projects/p1/clarifications',
      '/api/supplier-portal/dashboard-stats',
      // 专家端 / 开评标端子资源
      '/api/expert/projects/p1/my-scores',
      '/api/expert/projects/p1/quote-history',
      '/api/expert/projects/p1/memos',
      '/api/bid/projects/p1/evaluation-results',
      '/api/opening-hall/p1/messages',
      '/api/opening-hall/p1/unread',
      // 列表页
      '/api/bid/projects',
      '/api/expert/projects',
      '/api/project-management',
      '/api/companies',
    ]) {
      expect(shouldExclude('GET', p, DEFAULT_EXCLUDE_PATHS)).toBe(false);
    }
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
