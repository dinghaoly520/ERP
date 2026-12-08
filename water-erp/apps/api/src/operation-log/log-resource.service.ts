import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { LogProject } from './operation-log.types';
import { projectCandidates, toLogProject } from './log-resource.util';

/**
 * 项目名解析器（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md 5.1、5.2）。
 *
 * 请求完成行打的是原始网址，网址里带的是主键。记完成行时把路径参数里形似主键的值拿去查一张项目表，
 * 查到的编号与名称带进完成行与日志行。它坐在每个带主键的请求的收尾上，所以三条底线：
 *  - 不拖请求：调用方不等它（响应先走），自己也有时限，超时按查不到；
 *  - 不拖数据库：命中与查不到都进缓存，同一个主键同时只发一条查询——数据库一卡时，
 *    每个带主键的请求各起各的查询，调用方不等了，查询还占着连接池；
 *  - 不添乱：任何出错都按查不到，不往上抛，返回的承诺不拒绝；告警每分钟至多一条。
 */

/** 一个请求花在查项目名上的时限（毫秒）：超时按查不到，完成行照打 */
export const LOOKUP_BUDGET_MS = 300;
/** 查到的缓存多久：项目改名后，日志里至多这么久还显示旧名 */
const HIT_TTL_MS = 10 * 60_000;
/** 查不到的缓存多久：不是项目的主键（公告、账号、文件……），不值得每个请求都白查三张表 */
const MISS_TTL_MS = 60_000;
const CACHE_MAX = 5000;
/** 查库出错或超时的告警间隔：数据库卡住时每个请求都超时，不能每个请求打一条 */
const WARN_INTERVAL_MS = 60_000;

interface CacheEntry {
  project: LogProject | null;
  expiresAt: number;
}

/** 一次查询的结局：found 是查到的项目（三张表都没有时为 null）；failed 表示查库出错，不进缓存 */
interface QueryOutcome {
  found: LogProject | null;
  failed: boolean;
}

@Injectable()
export class LogResourceService {
  private readonly logger = new Logger(LogResourceService.name);
  /** 时钟：用例里替换它来拨时间 */
  now: () => number = Date.now;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<LogProject | null>>();
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 这个请求该带哪个项目。没有可查的参数时同步返回 null（调用方走原来的同步路径）；
   * 有时返回一个不会拒绝的承诺，查不到时兑现 null。
   */
  resolve(req: { params?: unknown }): Promise<LogProject | null> | null {
    const ids = projectCandidates(req?.params);
    if (ids.length === 0) return null;
    return this.lookup(ids, this.now() + LOOKUP_BUDGET_MS);
  }

  /** 逐个候选查，查到一个就停；时限是几个候选共用的 */
  private async lookup(ids: string[], deadline: number): Promise<LogProject | null> {
    for (const id of ids) {
      const cached = this.fresh(id);
      if (cached !== undefined) {
        if (cached) return cached;
        continue;
      }
      if (this.now() >= deadline) break;
      const project = await this.untilDeadline(this.lookupOne(id), id, deadline);
      if (project) return project;
    }
    return null;
  }

  /** 缓存里仍有效的结果；没有或过期了返回 undefined（过期的顺手删掉） */
  private fresh(id: string): LogProject | null | undefined {
    const hit = this.cache.get(id);
    if (!hit) return undefined;
    if (this.now() < hit.expiresAt) return hit.project;
    this.cache.delete(id);
    return undefined;
  }

  private remember(id: string, project: LogProject | null, ttl: number): void {
    if (!this.cache.has(id) && this.cache.size >= CACHE_MAX) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(id, { project, expiresAt: this.now() + ttl });
  }

  /** 同一个主键同时只发一条查询：后来的请求共用在途的那条 */
  private lookupOne(id: string): Promise<LogProject | null> {
    const running = this.inflight.get(id);
    if (running) return running;
    const pending = this.query(id)
      .then(({ found, failed }) => {
        // 出错不进缓存（下次照常查）；查不到的短期记着
        if (!failed) this.remember(id, found, found ? HIT_TTL_MS : MISS_TTL_MS);
        return found;
      })
      .finally(() => {
        this.inflight.delete(id);
      });
    this.inflight.set(id, pending);
    return pending;
  }

  /** 按 投标项目 → 项目管理项 → 旧立项表 的顺序查，命中即停；只取编号与名称两列 */
  private async query(id: string): Promise<QueryOutcome> {
    try {
      const bid = await this.prisma.bidProject.findUnique({ where: { id }, select: { projectCode: true, name: true } });
      if (bid) return { found: toLogProject({ kind: 'bid', id, code: bid.projectCode, name: bid.name }), failed: false };
      const pmi = await this.prisma.projectManagementItem.findUnique({ where: { id }, select: { projectCode: true, title: true } });
      if (pmi) return { found: toLogProject({ kind: 'pmi', id, code: pmi.projectCode, name: pmi.title }), failed: false };
      const legacy = await this.prisma.procurementProject.findUnique({ where: { id }, select: { projectCode: true, title: true } });
      if (legacy) return { found: toLogProject({ kind: 'procurement', id, code: legacy.projectCode, name: legacy.title }), failed: false };
      return { found: null, failed: false };
    } catch (e) {
      this.warnThrottled(id, `查项目名出错，这一行不带项目名: ${(e as { message?: unknown } | null)?.message ?? e}`);
      return { found: null, failed: true };
    }
  }

  /** 至多等到时限：到点按查不到返回并告警。查询本身不取消——迟到的结果照样进缓存，下一次就有 */
  private untilDeadline(pending: Promise<LogProject | null>, id: string, deadline: number): Promise<LogProject | null> {
    return new Promise((resolve) => {
      // 定时器不拦着进程退出
      const timer = setTimeout(() => {
        this.warnThrottled(id, `查项目名超过 ${LOOKUP_BUDGET_MS} 毫秒，这一行不带项目名`);
        resolve(null);
      }, Math.max(0, deadline - this.now()));
      timer.unref();
      const settle = (project: LogProject | null) => {
        // 查询先回来：定时器撤掉，不然 300 毫秒后它照样报一次「超时」
        clearTimeout(timer);
        resolve(project);
      };
      pending.then(settle, () => settle(null));
    });
  }

  /** 查库出错或超时的告警，每分钟至多一条。主键是按形状筛过的，进日志前不必再净化 */
  private warnThrottled(id: string, message: string): void {
    const at = this.now();
    if (at - this.lastWarnAt < WARN_INTERVAL_MS) return;
    this.lastWarnAt = at;
    this.logger.warn(`${message}（主键 ${id}）`);
  }
}
