import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { OcrService, OcrOnlineMode } from '../local-ai/ocr.service';
import { QUEUE_NAMES } from '../ai-bid-analysis/queues/queue.module';
import { dayKey, METRICS_KEYS, minuteKey } from '../metrics/metrics-keys.util';
import { readWorkerHeartbeat } from '../metrics/worker-heartbeat.util';
import { logRowLabel, routeSubjectLabel } from '../logging/action-labels';

export type QueueSnapshot = {
  waiting: number; active: number; failed: number;
  lastFinishedAt: string | null;
  failedJobs: Array<{ id: string; name: string; failedReason: string; failedAt: string | null; attempts: number }>;
};

export type HealthReport = {
  checkedAt: string;
  components: {
    db: { ok: boolean; latencyMs: number; error?: string; activeConns: number; maxConns: number; sizeBytes: number; product: string; versionRaw: string };
    redis: { ok: boolean; latencyMs: number; error?: string; usedMemoryBytes: number; clients: number; uptimeSec: number };
    minio: { ok: boolean; latencyMs: number; error?: string };
    ocr: { ok: boolean; upCount: number; total: number; replicas: Awaited<ReturnType<OcrService['probeReplicas']>>; online?: OcrOnlineMode };
  };
  api24h: { total: number; errors: number; errorRate: number; p95ms: number; series: Array<{ hour: string; total: number; errors: number }> };
  /** label：这条路由「是哪个功能在做什么」的中文说法；看不出是哪个功能时为 null（2026-11-30 文案裁定） */
  topErrors: Array<{ method: string; route: string; count: number; lastAt: string | null; label: string | null }>;
  topSlow: Array<{ method: string; path: string; count: number; p95ms: number; maxMs: number; label: string | null }>;
  queues: { tenderProcessing: QueueSnapshot | null; bidderProcessing: QueueSnapshot | null };
  worker: { alive: boolean; count: number; lastBeatAgoSec: number | null };
};

const pad = (n: number) => String(n).padStart(2, '0');

@Injectable()
export class HealthAggregateService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly storage: StorageService,
    private readonly ocr: OcrService,
    @InjectQueue(QUEUE_NAMES.TENDER_PROCESSING) private readonly tenderQueue: Queue,
    @InjectQueue(QUEUE_NAMES.BIDDER_PROCESSING) private readonly bidderQueue: Queue,
  ) {}
  private readonly logger = new Logger(HealthAggregateService.name);

  private async timed<T>(fn: () => Promise<T>): Promise<{ ok: boolean; latencyMs: number; error?: string; value?: T }> {
    const t0 = Date.now();
    try { const value = await fn(); return { ok: true, latencyMs: Date.now() - t0, value }; }
    catch (e) { return { ok: false, latencyMs: Date.now() - t0, error: (e as Error).message }; }
  }

  /** Redis INFO 文本 → 行解析 */
  private static infoLine(info: string, key: string): number {
    const m = info.match(new RegExp(`^${key}:(.*)$`, 'm'));
    return m ? Number(m[1].trim()) || 0 : 0;
  }

  /** version() 串 → 展示标签。金仓 PG 模式 version() 带 KingbaseES 标识（主栈 :54321 已切金仓），
   *  PG 原生取主版本号；探不出（探针失败/非 PG 协议）退「数据库」——标签只陈述已验证的事实。 */
  private static dbProductLabel(version: string | null | undefined): { product: string; versionRaw: string } {
    const v = (version ?? '').trim();
    if (!v) return { product: '数据库', versionRaw: '' };
    if (/kingbase/i.test(v)) return { product: '金仓 KingbaseES', versionRaw: v };
    const pg = v.match(/PostgreSQL\s+(\d+)/i);
    return { product: pg ? `PostgreSQL ${pg[1]}` : v.split(',')[0], versionRaw: v };
  }

  private async apiMetrics() {
    const hash = await this.redis.hgetall(METRICS_KEYS.minutesHash).catch(() => ({} as Record<string, string>));
    const windowStart = minuteKey(new Date(Date.now() - 24 * 3600 * 1000));
    let total = 0, errors = 0;
    const perHour = new Map<string, { total: number; errors: number }>();
    for (const [field, count] of Object.entries(hash)) {
      const kind = field.slice(0, 1);            // 't' | 'e'
      const min = field.slice(2);                // yyyyMMddHHmm
      if (min < windowStart) continue;           // 窗口外忽略（同长数字串字典序=时间序）
      const n = Number(count) || 0;
      if (kind === 't') total += n; else errors += n;
      const hour = min.slice(0, 10);             // yyyyMMddHH
      const bucket = perHour.get(hour) ?? { total: 0, errors: 0 };
      if (kind === 't') bucket.total += n; else bucket.errors += n;
      perHour.set(hour, bucket);
    }
    // 补齐最近 24 个小时点（含零值小时），旧→新
    const series: HealthReport['api24h']['series'] = [];
    const now = new Date();
    for (let i = 23; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 3600 * 1000);
      const hour = minuteKey(d).slice(0, 10);
      const b = perHour.get(hour) ?? { total: 0, errors: 0 };
      series.push({ hour: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`, total: b.total, errors: b.errors });
    }
    // P95：OperationLog 口径（排除高频轮询，如实标注）
    const p95 = await this.prisma.$queryRaw<Array<{ p95ms: number }>>`
      SELECT COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY "durationMs"), 0)::int AS "p95ms"
      FROM "OperationLog" WHERE "createdAt" > now() - interval '24 hours'`.catch(() => [{ p95ms: 0 }]);
    return { total, errors, errorRate: total > 0 ? Math.round((errors / total) * 10000) / 100 : 0, p95ms: p95[0]?.p95ms ?? 0, series };
  }

  private async topErrors() {
    const day = dayKey();
    const [errCounts, lastAt] = await Promise.all([
      this.redis.hgetall(METRICS_KEYS.routesErrDay(day)).catch(() => ({} as Record<string, string>)),
      this.redis.hgetall(METRICS_KEYS.routesLastDay(day)).catch(() => ({} as Record<string, string>)),
    ]);
    return Object.entries(errCounts)
      .map(([field, count]) => {
        const sp = field.indexOf(' ');
        const method = field.slice(0, sp);
        const route = field.slice(sp + 1);
        return { method, route, count: Number(count) || 0, lastAt: lastAt[field] ?? null, label: routeSubjectLabel(method, route) ?? null };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }

  private async topSlow() {
    // 同一实际路径的请求共用一个路由模式，取出来才能对上中文动作名（老行没有 meta，取到 null）
    const rows = await this.prisma.$queryRaw<Array<{ method: string; path: string; count: number; p95ms: number; maxMs: number; routePattern: string | null }>>`
      SELECT "method", "path", COUNT(*)::int AS "count",
             COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY "durationMs"), 0)::int AS "p95ms",
             MAX("durationMs")::int AS "maxMs",
             MAX("meta"->>'route') AS "routePattern"
      FROM "OperationLog" WHERE "createdAt" > now() - interval '24 hours'
      GROUP BY "method", "path" ORDER BY "p95ms" DESC LIMIT 8`.catch(() => [] as Array<{ method: string; path: string; count: number; p95ms: number; maxMs: number; routePattern: string | null }>);
    return rows.map(({ routePattern, ...row }) => ({ ...row, label: logRowLabel(row.method, row.path, { route: routePattern }) }));
  }

  private async queueSnapshot(q: Queue): Promise<QueueSnapshot | null> {
    try {
      const counts = await q.getJobCounts('waiting', 'active', 'failed');
      // 清单里可能有空位（任务编号还在、任务记录已不在）——跳过，不让一条残留把整类任务的情况拖成「读不到」
      const completed = (await q.getJobs('completed', 0, 4)).filter((j): j is Job => j != null);
      const failed = (await q.getJobs('failed', 0, 9)).filter((j): j is Job => j != null);
      const lastFinishedMs = Math.max(0, ...completed.map((j) => j.finishedOn ?? 0));
      return {
        waiting: counts.waiting ?? 0, active: counts.active ?? 0, failed: counts.failed ?? 0,
        lastFinishedAt: lastFinishedMs > 0 ? new Date(lastFinishedMs).toISOString() : null,
        failedJobs: failed.map((j) => ({
          id: String(j.id), name: j.name ?? '',
          failedReason: (j.failedReason ?? '').slice(0, 300),
          failedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
          attempts: j.attemptsMade ?? 0,
        })),
      };
    } catch (e) {
      // 页面上只显示「任务情况暂时读不到」；读不到的原因（连接断了、任务记录损坏）只进日志，给维护人员排查用
      this.logger.warn(`分析任务情况读取失败（${q.name}）：${(e as Error).message}`);
      return null;
    }
  }

  async read(): Promise<HealthReport> {
    const [dbP, redisP, minioP, replicas, api, errs, slow, tender, bidder, worker] = await Promise.all([
      this.timed(() => this.prisma.$queryRaw<Array<{ activeConns: number; maxConns: number; sizeBytes: bigint; version: string }>>`
        SELECT (SELECT numbackends::int FROM pg_stat_database WHERE datname = current_database()) AS "activeConns",
               (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS "maxConns",
               pg_database_size(current_database())::bigint AS "sizeBytes",
               (SELECT version()) AS "version"`),
      this.timed(() => this.redis.ping().then(() => this.redis.info())),
      this.timed(() => this.storage.ensureBucket()),
      this.ocr.probeReplicas().catch(() => [] as Awaited<ReturnType<OcrService['probeReplicas']>>),
      this.apiMetrics(), this.topErrors(), this.topSlow(),
      this.queueSnapshot(this.tenderQueue), this.queueSnapshot(this.bidderQueue),
      readWorkerHeartbeat(this.redis).catch(() => ({ alive: false, count: 0, lastBeatAgoSec: null })),
    ]);
    const dbStats = dbP.value?.[0];
    const { product, versionRaw } = HealthAggregateService.dbProductLabel(dbStats?.version);
    const info = redisP.value ?? '';
    return {
      checkedAt: new Date().toISOString(),
      components: {
        db: {
          ok: dbP.ok, latencyMs: dbP.latencyMs, error: dbP.error,
          activeConns: dbStats?.activeConns ?? 0, maxConns: dbStats?.maxConns ?? 0,
          sizeBytes: Number(dbStats?.sizeBytes ?? 0),
          product, versionRaw,
        },
        redis: {
          ok: redisP.ok, latencyMs: redisP.latencyMs, error: redisP.error,
          usedMemoryBytes: HealthAggregateService.infoLine(info, 'used_memory'),
          clients: HealthAggregateService.infoLine(info, 'connected_clients'),
          uptimeSec: HealthAggregateService.infoLine(info, 'uptime_in_seconds'),
        },
        minio: { ok: minioP.ok, latencyMs: minioP.latencyMs, error: minioP.error },
        ocr: {
          ok: replicas.some((r) => r.ok), upCount: replicas.filter((r) => r.ok).length,
          total: replicas.length, replicas,
          // 在线档位透传（2026-11-30）：取第一个 ok 且带 online 段的副本。卡片延迟徽标取的是第一个
          // ok 的副本（admin/health/page.tsx）——副本都是带 online 段的新版服务时二者是同一个；
          // 新旧混布、排在前面的 ok 副本不带 online 段时，状态行说的是后面那个副本
          online: replicas.find((r) => r.ok && r.online)?.online,
        },
      },
      api24h: api,
      topErrors: errs,
      topSlow: slow,
      queues: { tenderProcessing: tender, bidderProcessing: bidder },
      worker,
    };
  }

  /** 队列名白名单（防任意队列名注入） */
  private queueByName(name: string): Queue {
    if (name === 'tender') return this.tenderQueue;
    if (name === 'bidder') return this.bidderQueue;
    throw new BadRequestException({ error: '没有这种类型的分析任务', code: 'UNKNOWN_QUEUE' });
  }

  /** 重试失败任务：单次至多最新 500 个；重试失败计入 skipped */
  async retryFailed(name: string): Promise<{ retried: number; skipped: number }> {
    const q = this.queueByName(name);
    // 空位（任务记录已不在）不是「无法重试」的任务，不计入 skipped
    const jobs = (await q.getJobs('failed', 0, 499)).filter((j): j is Job => j != null);
    let retried = 0, skipped = 0;
    for (const j of jobs) {
      try { await j.retry(); retried++; } catch { skipped++; }
    }
    return { retried, skipped };
  }

  /** 清除失败记录（不可恢复——前端确认弹窗警示） */
  async clearFailed(name: string): Promise<{ cleaned: number }> {
    const q = this.queueByName(name);
    const cleaned = await q.clean(0, 10_000, 'failed');
    return { cleaned: cleaned.length };
  }

  /** 最近错误样例（OperationLog ≥400，倒序）；limit 非法值（NaN/非整数）兜底 20 */
  async recentErrors(limit = 20) {
    const n = Number.isFinite(limit) ? Math.floor(limit) : 20;
    const take = Math.min(100, Math.max(1, n));
    const rows = await this.prisma.operationLog.findMany({
      where: { statusCode: { gte: 400 }, createdAt: { gt: new Date(Date.now() - 24 * 3600 * 1000) } },
      orderBy: { createdAt: 'desc' },
      take,
      select: { method: true, path: true, statusCode: true, durationMs: true, createdAt: true, ipAddress: true, meta: true },
    });
    // meta 只用来取中文说法，不随行返回（里面有请求号、处理器名等排查信息）
    return rows.map(({ meta, ...row }) => ({ ...row, label: logRowLabel(row.method, row.path, meta) }));
  }
}
