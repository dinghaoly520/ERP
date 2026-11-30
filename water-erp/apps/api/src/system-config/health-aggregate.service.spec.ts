import { HealthAggregateService } from './health-aggregate.service';
import { METRICS_KEYS, minuteKey } from '../metrics/metrics-keys.util';

function minuteField(d: Date, kind: 't' | 'e') { return `${kind}:${minuteKey(d)}`; }

/** 构造 24h 内外的分钟字段混合，验证窗口过滤与小时聚合 */
function mkMinutesHash() {
  const now = new Date();
  const h1 = new Date(now.getTime() - 60 * 60 * 1000);
  const h2 = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  const stale = new Date(now.getTime() - 25 * 60 * 60 * 1000); // 窗口外，应忽略
  return {
    [minuteField(now, 't')]: '5', [minuteField(now, 'e')]: '1',
    [minuteField(h1, 't')]: '10', [minuteField(h2, 't')]: '20', [minuteField(h2, 'e')]: '2',
    [minuteField(stale, 't')]: '999',
  };
}

/** 聚合服务工厂：六个依赖位均可覆盖（Task 5 的队列/日志操作测试复用） */
function mkSvc(over: { prisma?: any; redis?: any; storage?: any; ocr?: any; tender?: any; bidder?: any } = {}) {
  const prisma: any = over.prisma ?? {
    $queryRaw: jest.fn().mockResolvedValue([
      { activeConns: 3, maxConns: 200, sizeBytes: 1234567890n, version: 'PostgreSQL 16.4 (Debian 16.4-1) x86_64' },
    ]),
    operationLog: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const redis: any = over.redis ?? {
    ping: async () => 'PONG',
    info: async () => '# Memory\r\nused_memory:1048576\r\n# Clients\r\nconnected_clients:8\r\n# Server\r\nuptime_in_seconds:3600\r\n',
    hgetall: jest.fn().mockImplementation(async (key: string) => {
      if (key === METRICS_KEYS.minutesHash) return mkMinutesHash();
      if (key.startsWith('sys:metrics:routes:err:')) return { 'GET /api/x': '7', 'POST /api/y': '3' };
      if (key.startsWith('sys:metrics:routes:last:')) return { 'GET /api/x': new Date().toISOString() };
      return {};
    }),
    scan: async () => ['0', []],
    mget: async () => [],
  };
  const storage: any = over.storage ?? { ensureBucket: async () => undefined };
  const ocr: any = over.ocr ?? { probeReplicas: async () => [{ url: 'http://localhost:8100', ok: true, latencyMs: 2 }] };
  const mkQueue = () => ({
    getJobCounts: async () => ({ waiting: 1, active: 0, failed: 2 }),
    getJobs: jest.fn().mockImplementation(async (type: string) =>
      type === 'completed' ? [{ finishedOn: Date.now() - 5000 }]
        : [{ id: 'j1', name: 'tender:1', failedReason: 'LLM 超时'.repeat(80), finishedOn: Date.now() - 1000, attemptsMade: 2 }]),
  });
  return new HealthAggregateService(prisma, redis, storage, ocr, over.tender ?? mkQueue(), over.bidder ?? mkQueue());
}

describe('HealthAggregateService.read', () => {
  it('聚合形状：组件实质指标 + 全量口径 api24h（窗口过滤）+ 小时序列 + Top 榜 + 队列快照 + worker', async () => {
    const r = await mkSvc().read();
    expect(r.components.db).toMatchObject({ activeConns: 3, maxConns: 200, product: 'PostgreSQL 16' });
    expect(r.components.redis).toMatchObject({ usedMemoryBytes: 1048576, clients: 8, uptimeSec: 3600 });
    expect(r.components.ocr).toMatchObject({ upCount: 1, total: 1 });
    // 窗口外 999 被忽略：total = 5+10+20 = 35，errors = 1+2 = 3
    expect(r.api24h.total).toBe(35);
    expect(r.api24h.errors).toBe(3);
    expect(r.api24h.series).toHaveLength(24);           // 恒 24 个小时点（含补零）
    expect(r.topErrors[0]).toMatchObject({ method: 'GET', route: '/api/x', count: 7 });
    expect(r.topErrors[0].lastAt).toBeTruthy();
    expect(r.queues.tenderProcessing).toMatchObject({ waiting: 1, failed: 2 });
    expect(r.queues.tenderProcessing!.failedJobs[0].failedReason.length).toBeLessThanOrEqual(300);
    expect(r.queues.tenderProcessing!.lastFinishedAt).toBeTruthy();
    expect(r.worker).toEqual({ alive: false, count: 0, lastBeatAgoSec: null });
  });

  it('retryFailed：逐 job retry、失败计入 skipped；未知队列名抛 400', async () => {
    const retried: string[] = [];
    const queue: any = {
      getJobs: async () =>
        Array.from({ length: 3 }, (_, i) => ({ id: `j${i}`, retry: async () => { retried.push(`j${i}`); } })),
    };
    const svc = mkSvc({ tender: queue });
    const r = await svc.retryFailed('tender');
    expect(r).toEqual({ retried: 3, skipped: 0 });
    await expect(svc.retryFailed('nope')).rejects.toThrow();
  });

  it('retryFailed：失败清单里有空位——不算作「无法重试」', async () => {
    const retried: string[] = [];
    const queue: any = { getJobs: async () => [undefined, { id: 'j1', retry: async () => { retried.push('j1'); } }] };
    expect(await mkSvc({ tender: queue }).retryFailed('tender')).toEqual({ retried: 1, skipped: 0 });
    expect(retried).toEqual(['j1']);
  });

  it('clearFailed：clean 全部 failed 并返回数量', async () => {
    const queue: any = { clean: async () => ['a', 'b', 'c'] };
    const svc = mkSvc({ tender: queue });
    expect(await svc.clearFailed('tender')).toEqual({ cleaned: 3 });
  });

  it('recentErrors：只取 ≥400、按时间倒序、limit 钳制 1..100', async () => {
    const rows = [{ method: 'GET', path: '/api/x', statusCode: 500, durationMs: 10, createdAt: new Date() }];
    const prisma: any = { operationLog: { findMany: jest.fn().mockResolvedValue(rows) }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const svc = mkSvc({ prisma });
    const r = await svc.recentErrors(500);
    expect(r).toEqual(rows.map((row) => ({ ...row, label: null })));
    const arg = (prisma.operationLog.findMany as jest.Mock).mock.calls[0][0];
    expect(arg.take).toBe(100);
    expect(arg.where.statusCode.gte).toBe(400);
  });

  // ── 中文说法（2026-11-30 文案裁定）：健康页三个榜原来直接列接口路径，看的人读不懂 ──
  it('报错榜每行带中文说法 label：有中文动作名说动作，没有的说所属功能，都看不出留 null', async () => {
    const redis = {
      ping: async () => 'PONG', info: async () => '', scan: async () => ['0', []], mget: async () => [],
      hgetall: jest.fn().mockImplementation(async (key: string) => {
        if (key === METRICS_KEYS.minutesHash) return mkMinutesHash();
        if (key.startsWith('sys:metrics:routes:err:')) {
          // 指标里的键是「方法 + 路由模式」，不带 /api 前缀
          return { 'GET /project-management': '7', 'POST /expert-admin/ocr-intake': '3', 'GET /nope-xyz': '1' };
        }
        return {};
      }),
    };
    const r = await mkSvc({ redis }).read();
    expect(r.topErrors.map((e) => [e.method, e.route, e.label])).toEqual([
      ['GET', '/project-management', '项目列表'],
      ['POST', '/expert-admin/ocr-intake', '专家管理'],
      ['GET', '/nope-xyz', null],
    ]);
  });

  it('慢接口榜每行带中文说法 label：路由模式对上中文动作名就说动作，否则说所属功能；接口摘要不拿来当说法', async () => {
    const dbRow = { activeConns: 3, maxConns: 200, sizeBytes: 1n, version: 'PostgreSQL 16' };
    const slowRows = [
      { method: 'POST', path: '/api/knowledge/k1/files', count: 1, p95ms: 300, maxMs: 300, routePattern: '/knowledge/:id/files' },
      { method: 'GET', path: '/api/work-arrangements/daily-plan', count: 2, p95ms: 200, maxMs: 220, routePattern: '/work-arrangements/daily-plan' },
      { method: 'GET', path: '/api/auth/admin/accounts/suppliers', count: 1, p95ms: 150, maxMs: 150, routePattern: '/auth/admin/accounts/suppliers' },
      { method: 'GET', path: '/api/thing/x', count: 1, p95ms: 50, maxMs: 50, routePattern: '/thing/:id' },
      { method: 'GET', path: '/api/nope-xyz', count: 1, p95ms: 10, maxMs: 10, routePattern: null },
    ];
    const $queryRaw = jest.fn().mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('GROUP BY') ? slowRows : [dbRow]);
    const r = await mkSvc({ prisma: { $queryRaw, operationLog: { findMany: jest.fn().mockResolvedValue([]) } } }).read();
    expect(r.topSlow.map((s) => [s.method, s.path, s.label])).toEqual([
      ['POST', '/api/knowledge/k1/files', '知识库'],
      ['GET', '/api/work-arrangements/daily-plan', '今日安排'],
      ['GET', '/api/auth/admin/accounts/suppliers', '登录与账号'],
      ['GET', '/api/thing/x', null], // /thing 不在功能表里
      ['GET', '/api/nope-xyz', null],
    ]);
  });

  it('最近错误明细每行带中文说法 label；请求元信息里的其余内容不随行返回', async () => {
    const rows = [
      { method: 'GET', path: '/api/work-arrangements/daily-plan', statusCode: 500, durationMs: 3, createdAt: new Date(), ipAddress: null, meta: { action: '今日安排', route: '/work-arrangements/daily-plan', requestId: 'req-1', handler: 'WorkArrangementsController.dailyPlan' } },
      { method: 'POST', path: '/api/expert-admin/ocr-intake', statusCode: 503, durationMs: 3, createdAt: new Date(), ipAddress: null, meta: { action: 'Upload image', route: '/expert-admin/ocr-intake' } },
      { method: 'GET', path: '/api/upload/files/nope', statusCode: 401, durationMs: 1, createdAt: new Date(), ipAddress: '127.0.0.1', meta: null },
      { method: 'GET', path: '/api/nope', statusCode: 404, durationMs: 1, createdAt: new Date(), ipAddress: null, meta: 'not-an-object' },
    ];
    const prisma: any = { operationLog: { findMany: jest.fn().mockResolvedValue(rows) }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const r = await mkSvc({ prisma }).recentErrors(20);
    expect(r).toEqual([
      { method: 'GET', path: '/api/work-arrangements/daily-plan', statusCode: 500, durationMs: 3, createdAt: rows[0].createdAt, ipAddress: null, label: '今日安排' },
      { method: 'POST', path: '/api/expert-admin/ocr-intake', statusCode: 503, durationMs: 3, createdAt: rows[1].createdAt, ipAddress: null, label: '专家管理' },
      { method: 'GET', path: '/api/upload/files/nope', statusCode: 401, durationMs: 1, createdAt: rows[2].createdAt, ipAddress: '127.0.0.1', label: '文件上传下载' },
      { method: 'GET', path: '/api/nope', statusCode: 404, durationMs: 1, createdAt: rows[3].createdAt, ipAddress: null, label: null },
    ]);
  });

  it('已完成、失败清单里有空位（任务编号还在、任务记录已不在）——跳过空位，照常给出任务情况', async () => {
    // 实录（2026-11-30）：一条这样的残留让整类任务显示「任务情况暂时读不到」，真实的等待数、失败数全被盖住
    const queue: any = {
      getJobCounts: async () => ({ waiting: 2, active: 1, failed: 1 }),
      getJobs: jest.fn().mockImplementation(async (type: string) =>
        type === 'completed' ? [undefined, { finishedOn: Date.now() - 5000 }]
          : [undefined, { id: 'j9', name: 'process', failedReason: 'x', finishedOn: Date.now() - 1000, attemptsMade: 2 }]),
    };
    const svc = mkSvc({ tender: queue, bidder: queue });
    const r = await svc.read();
    expect(r.queues.tenderProcessing).toMatchObject({ waiting: 2, active: 1, failed: 1 });
    expect(r.queues.tenderProcessing!.failedJobs.map((j) => j.id)).toEqual(['j9']);
    expect(r.queues.tenderProcessing!.lastFinishedAt).toBeTruthy();
  });

  it('重试、清除失败任务时类型名不对：提示说「没有这种类型的分析任务」，不写「队列」', async () => {
    const svc = mkSvc();
    await expect(svc.retryFailed('nope')).rejects.toMatchObject({ status: 400, response: { code: 'UNKNOWN_QUEUE', error: '没有这种类型的分析任务' } });
    await expect(svc.clearFailed('nope')).rejects.toMatchObject({ response: { code: 'UNKNOWN_QUEUE', error: '没有这种类型的分析任务' } });
  });

  it('recentErrors：limit 非法值（NaN/小数）兜底 20 取整——不触发 Prisma 校验错 500', async () => {
    const prisma: any = { operationLog: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const svc = mkSvc({ prisma });
    await svc.recentErrors(NaN);
    await svc.recentErrors(20.7);
    const takes = (prisma.operationLog.findMany as jest.Mock).mock.calls.map((c: any[]) => c[0].take);
    expect(takes).toEqual([20, 20]);
  });

  // ── db product 标签（2026-11-02：健康页「PostgreSQL」硬编码失实——主栈已切金仓）──
  it('db product：金仓 version 串 → 「金仓 KingbaseES」+ 完整串透传', async () => {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([
        { activeConns: 1, maxConns: 100, sizeBytes: 1n, version: 'PostgreSQL 12.6 (KingbaseES V008R006C009B0014 Single Server) x86_64' },
      ]),
      operationLog: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const r = await mkSvc({ prisma }).read();
    expect(r.components.db.product).toBe('金仓 KingbaseES');
    expect(r.components.db.versionRaw).toContain('KingbaseES V008');
  });

  it('db product：探针失败/无 version → 退「数据库」，不虚构厂商', async () => {
    const prisma: any = {
      $queryRaw: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
      operationLog: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const r = await mkSvc({ prisma }).read();
    expect(r.components.db.ok).toBe(false);
    expect(r.components.db.product).toBe('数据库');
    expect(r.components.db.versionRaw).toBe('');
  });
});

describe('ocr.online 透传（2026-11-30 在线 OCR 档位）', () => {
  it('取第一个 ok 且带 online 段的副本', async () => {
    const ocr = {
      probeReplicas: async () => [
        { url: 'http://a:8100', ok: true, latencyMs: 2, online: { enabled: true, level: 'degraded', concurrency: 8 } },
        { url: 'http://b:8100', ok: true, latencyMs: 4, online: { enabled: true, level: 'full', concurrency: 12 } },
      ],
    };
    const r = await mkSvc({ ocr }).read();
    expect(r.components.ocr.online).toEqual({ enabled: true, level: 'degraded', concurrency: 8 });
  });

  it('第一个可用副本没有 online 段（旧版服务）、后面的副本有 → 取到后面副本的 online 段', async () => {
    const ocr = {
      probeReplicas: async () => [
        { url: 'http://a:8100', ok: true, latencyMs: 2 }, // 可用，但旧版服务没有 online 段
        { url: 'http://b:8100', ok: false, latencyMs: 4, online: { enabled: true, level: 'full', concurrency: 12 } }, // 有段但不可用
        { url: 'http://c:8100', ok: true, latencyMs: 6, online: { enabled: true, level: 'degraded', concurrency: 8 } },
      ],
    };
    const r = await mkSvc({ ocr }).read();
    expect(r.components.ocr).toMatchObject({ ok: true, upCount: 2, total: 3 });
    expect(r.components.ocr.online).toEqual({ enabled: true, level: 'degraded', concurrency: 8 });
  });

  it('无副本同时 ok 且带 online 段 → online 省略（不抛错）', async () => {
    const ocr = {
      probeReplicas: async () => [
        { url: 'http://a:8100', ok: true, latencyMs: 2 }, // ok 但无 online（旧版服务）
        { url: 'http://b:8100', ok: false, latencyMs: 4, online: { enabled: true, level: 'full', concurrency: 12 } }, // 有 online 但副本不 ok
      ],
    };
    const r = await mkSvc({ ocr }).read();
    expect(r.components.ocr.online).toBeUndefined();
  });
});
