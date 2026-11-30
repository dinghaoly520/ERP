import { randomBytes } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { openPii, sealPii } from '../common/crypto/sm-field-crypto';
import { PrismaService } from '../prisma/prisma.service';
import { checkCompleteness, sanitizeRow, type IncompleteItem, type SasacRow, type SasacTable } from './sasac-completeness.util';

/** 国资监管数据发布（2026-11-30 spec §3/§4）：发布=弹窗当前三张表整版落库；
 *  版本按范围（'ALL'=全部公司 / companyId）自增；对外接口只读最新版本。 */

export const SASAC_ALL_SCOPE = 'ALL';
const INCOMPLETE_LIST_CAP = 500;
const ACCESS_LOG_RETENTION_DAYS = 180;
const DEFAULT_BASE_URL = '/api/sasac/open/v1';

export interface SasacPublishInput {
  companyId?: string;
  projects: object[];
  suppliers: object[];
  orgTree: object[];
  confirmIncomplete?: boolean;
}

export interface SasacSnapshotView {
  version: number;
  publishedAt: string;
  projects: SasacRow[];
  suppliers: SasacRow[];
  orgTree: SasacRow[];
}

type SnapshotRow = {
  version: number;
  publishedAt: Date;
  publishedByName: string | null;
  incompleteCount: number;
  projects: unknown;
  suppliers: unknown;
  orgTree: unknown;
};

const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/** Date → ISO 8601 带 +08:00（北京墙钟口径） */
export function toBeijingIso(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}T${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}+08:00`;
}

@Injectable()
export class SasacService {
  private readonly logger = new Logger(SasacService.name);

  constructor(private readonly prisma: PrismaService) {}

  static scopeKeyOf(companyId?: string): string {
    return companyId?.trim() || SASAC_ALL_SCOPE;
  }

  /** 归一 + 完备性检查（check 与 publish 共用） */
  private prepare(input: SasacPublishInput) {
    const rows: Record<SasacTable, SasacRow[]> = {
      projects: (input.projects ?? []).map((r) => sanitizeRow('projects', r)),
      suppliers: (input.suppliers ?? []).map((r) => sanitizeRow('suppliers', r)),
      orgTree: (input.orgTree ?? []).map((r) => sanitizeRow('orgTree', r)),
    };
    const incomplete = checkCompleteness(rows);
    return {
      rows,
      incomplete,
      incompleteCount: incomplete.length,
      counts: { projects: rows.projects.length, suppliers: rows.suppliers.length, orgTree: rows.orgTree.length },
    };
  }

  async check(input: SasacPublishInput): Promise<{ incompleteCount: number; incomplete: IncompleteItem[]; counts: Record<SasacTable, number> }> {
    const p = this.prepare(input);
    return { incompleteCount: p.incompleteCount, incomplete: p.incomplete.slice(0, INCOMPLETE_LIST_CAP), counts: p.counts };
  }

  /** 发布：未完备须显式确认（confirmIncomplete）；版本=同范围 max+1，唯一冲突重试一次 */
  async publish(input: SasacPublishInput, user: { sub: string; username: string; name?: string }) {
    const p = this.prepare(input);
    if (p.incompleteCount > 0 && !input.confirmIncomplete) {
      throw new BadRequestException({ error: '存在未完备项，确认后才能发布', code: 'SASAC_INCOMPLETE', incompleteCount: p.incompleteCount });
    }
    const scopeKey = SasacService.scopeKeyOf(input.companyId);
    for (let attempt = 0; ; attempt++) {
      const version = await this.nextVersion(scopeKey);
      try {
        const row = await this.prisma.sasacPublishedSnapshot.create({
          data: {
            scopeKey,
            version,
            projects: p.rows.projects as unknown as Prisma.InputJsonValue,
            suppliers: p.rows.suppliers as unknown as Prisma.InputJsonValue,
            orgTree: p.rows.orgTree as unknown as Prisma.InputJsonValue,
            incompleteCount: p.incompleteCount,
            publishedById: user.sub,
            publishedByName: user.name ?? user.username,
          },
        });
        return { version: row.version, publishedAt: toBeijingIso(row.publishedAt), incompleteCount: row.incompleteCount };
      } catch (e) {
        if (attempt === 0 && (e as { code?: string }).code === 'P2002') continue;
        throw e;
      }
    }
  }

  private async nextVersion(scopeKey: string): Promise<number> {
    const agg = await this.prisma.sasacPublishedSnapshot.aggregate({ where: { scopeKey }, _max: { version: true } });
    return (agg._max.version ?? 0) + 1;
  }

  async latest(companyId?: string) {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
    });
    return row ? this.toMeta(row) : null;
  }

  async listVersions(companyId?: string) {
    const rows = await this.prisma.sasacPublishedSnapshot.findMany({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
    });
    return { versions: rows.map((r) => ({ version: r.version, publishedAt: toBeijingIso(r.publishedAt), counts: this.countsOf(r) })) };
  }

  /** 对外读取：缺省最新版本；不存在 → null（404 由控制器判定） */
  async getSnapshot(companyId: string | undefined, version?: number): Promise<SasacSnapshotView | null> {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { scopeKey: SasacService.scopeKeyOf(companyId), ...(version !== undefined ? { version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!row) return null;
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      projects: Array.isArray(row.projects) ? (row.projects as SasacRow[]) : [],
      suppliers: Array.isArray(row.suppliers) ? (row.suppliers as SasacRow[]) : [],
      orgTree: Array.isArray(row.orgTree) ? (row.orgTree as SasacRow[]) : [],
    };
  }

  private toMeta(row: SnapshotRow) {
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      publishedByName: row.publishedByName,
      incompleteCount: row.incompleteCount,
      counts: this.countsOf(row),
    };
  }

  private countsOf(row: Pick<SnapshotRow, 'projects' | 'suppliers' | 'orgTree'>): Record<SasacTable, number> {
    return { projects: len(row.projects), suppliers: len(row.suppliers), orgTree: len(row.orgTree) };
  }

  // ── 访问日志 ──

  /** 对外接口访问留痕（失败不抛——日志尽力而为） */
  async recordAccess(log: { appKey: string; ip?: string; method: string; path: string; version?: number; rowCount?: number; statusCode: number; durationMs: number }): Promise<void> {
    try {
      await this.prisma.sasacOpenAccessLog.create({ data: log });
    } catch (e) {
      this.logger.warn(`国资监管访问日志写入失败: ${(e as Error).message}`);
    }
  }

  async accessLogs(limit = 20) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const rows = await this.prisma.sasacOpenAccessLog.findMany({ orderBy: { createdAt: 'desc' }, take });
    return rows.map((r) => ({
      at: toBeijingIso(r.createdAt), ip: r.ip, method: r.method, path: r.path,
      version: r.version, rowCount: r.rowCount, statusCode: r.statusCode, durationMs: r.durationMs,
    }));
  }

  /** 每日清理 180 天前访问日志（失败不抛——cron 容错，但 warn 留痕不吞错） */
  @Cron('30 4 * * *')
  async purgeAccessLogs(): Promise<void> {
    const cutoff = new Date(Date.now() - ACCESS_LOG_RETENTION_DAYS * 86_400_000);
    let r: Prisma.BatchPayload | null = null;
    try {
      r = await this.prisma.sasacOpenAccessLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
    } catch (e) {
      this.logger.warn(`国资监管访问日志清理失败: ${(e as Error).message}`);
    }
    if (r && r.count > 0) this.logger.log(`国资监管访问日志清理 ${r.count} 条`);
  }

  // ── 凭证 ──

  async getCredential() {
    const c = await this.prisma.sasacOpenCredential.findFirst({ orderBy: { createdAt: 'desc' } });
    return c ? { appKey: c.appKey, createdAt: toBeijingIso(c.createdAt), lastUsedAt: c.lastUsedAt ? toBeijingIso(c.lastUsedAt) : null } : null;
  }

  /** 生成或重置（界面只维护一套）：旧钥先删即失效；AppSecret 明文只在本响应出现一次 */
  async createCredential(user: { sub: string }) {
    const appKey = randomBytes(12).toString('hex'); // 24 位
    const appSecret = randomBytes(24).toString('hex'); // 48 位
    await this.prisma.sasacOpenCredential.deleteMany({});
    await this.prisma.sasacOpenCredential.create({ data: { appKey, appSecretEnc: sealPii(appSecret) ?? '', createdBy: user.sub } });
    return { appKey, appSecret };
  }

  /** 守卫用：按 appKey 取明文 Secret（找不到 → null）；命中即更新 lastUsedAt */
  async findSecretByKey(appKey: string): Promise<string | null> {
    const c = await this.prisma.sasacOpenCredential.findUnique({ where: { appKey } });
    if (!c) return null;
    await this.prisma.sasacOpenCredential.update({ where: { id: c.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    return openPii(c.appSecretEnc);
  }

  /** 发布窗显示用接口基址 */
  config() {
    return { baseUrl: (process.env.SASAC_OPEN_BASE_URL ?? '').trim() || DEFAULT_BASE_URL };
  }
}
