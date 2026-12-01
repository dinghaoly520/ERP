import { randomBytes } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { openPii, sealPii } from '../common/crypto/sm-field-crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  checkCompleteness, countAffectedRows, sanitizeRow, summarizeIncomplete,
  type IncompleteSummaryItem, type SasacRow, type SasacTable,
} from './sasac-completeness.util';

/** 国资监管数据发布（2026-11-30 spec §3/§4）：发布=弹窗当前三张表整版落库；
 *  版本按范围（'ALL'=全部公司 / companyId）自增；对外接口只读最新版本。 */

export const SASAC_ALL_SCOPE = 'ALL';
const ACCESS_LOG_RETENTION_DAYS = 180;
const ACCESS_LOG_APPKEY_MAX = 64; // 访问日志 appKey / path 截断上限——两者均由请求方控制（头 / 路径），不得无限长入库
const ACCESS_LOG_PATH_MAX = 256;
const DEFAULT_BASE_URL = '/api/sasac/open/v1';

export type SasacAccessStatus = 'success' | 'rejected' | 'missed';
const ACCESS_STATUS_WHERE: Record<SasacAccessStatus, Prisma.SasacOpenAccessLogWhereInput> = {
  success: { statusCode: 200 },
  rejected: { statusCode: { in: [401, 403] } },
  missed: { statusCode: 404 },
};

/** IPv4 映射地址（::ffff:1.2.3.4，Node 监听双栈时的回环/内网来源）→ 纯 IPv4，便于阅读 */
export function normalizeIp(ip: string | null | undefined): string | null {
  return ip ? ip.replace(/^::ffff:/i, '') : null;
}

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

/** 版本列表 / 最新版本只读元信息列（含三张表的行数统计列）——不解 JSON 载荷；只有 getSnapshot 读整行 */
const SNAPSHOT_META_SELECT = {
  version: true, publishedAt: true, publishedByName: true, incompleteCount: true,
  projectCount: true, supplierCount: true, orgTreeCount: true,
} satisfies Prisma.SasacPublishedSnapshotSelect;

type SnapshotMeta = {
  version: number;
  publishedAt: Date;
  publishedByName: string | null;
  incompleteCount: number;
  projectCount: number;
  supplierCount: number;
  orgTreeCount: number;
};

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

  /** 完备性检查结果：按指标汇总（不逐行列明细、不截断——2026-12-01 用户裁定「直接提示哪些信息还需要完善」） */
  async check(input: SasacPublishInput): Promise<{
    incompleteCount: number;
    affectedRows: Record<SasacTable, number>;
    summary: IncompleteSummaryItem[];
    counts: Record<SasacTable, number>;
  }> {
    const p = this.prepare(input);
    return {
      incompleteCount: p.incompleteCount,
      affectedRows: countAffectedRows(p.incomplete),
      summary: summarizeIncomplete(p.incomplete),
      counts: p.counts,
    };
  }

  /** 发布：未完备须显式确认（confirmIncomplete）；版本=同范围 max+1，唯一冲突重试一次 */
  async publish(input: SasacPublishInput, user: { sub: string; username: string }) {
    const p = this.prepare(input);
    if (p.incompleteCount > 0 && !input.confirmIncomplete) {
      throw new BadRequestException({ error: '存在未完备项，确认后才能发布', code: 'SASAC_INCOMPLETE', incompleteCount: p.incompleteCount });
    }
    const scopeKey = SasacService.scopeKeyOf(input.companyId);
    // 操作人显示名快照：JWT 载荷只签 { sub, username, role, sid }（AuthenticatedUser.name 从未填入），
    // 按 sub 查库取 displayName；查不到 / 查询失败回退用户名（留痕口径：操作人一律 displayName）
    const u = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { displayName: true } }).catch(() => null);
    const publishedByName = u?.displayName || user.username;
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
            projectCount: p.counts.projects,
            supplierCount: p.counts.suppliers,
            orgTreeCount: p.counts.orgTree,
            incompleteCount: p.incompleteCount,
            publishedById: user.sub,
            publishedByName,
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

  /** 最新版本元信息（只读统计列，不解三张表的 JSON） */
  async latest(companyId?: string) {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
      select: SNAPSHOT_META_SELECT,
    });
    return row ? this.toMeta(row) : null;
  }

  /** 版本列表（只读统计列） */
  async listVersions(companyId?: string) {
    const rows = await this.prisma.sasacPublishedSnapshot.findMany({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
      select: SNAPSHOT_META_SELECT,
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

  private toMeta(row: SnapshotMeta) {
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      publishedByName: row.publishedByName,
      incompleteCount: row.incompleteCount,
      counts: this.countsOf(row),
    };
  }

  /** 行数统计取发布时落列的计数列（projectCount 等），不再解 JSON 数组 */
  private countsOf(row: Pick<SnapshotMeta, 'projectCount' | 'supplierCount' | 'orgTreeCount'>): Record<SasacTable, number> {
    return { projects: row.projectCount, suppliers: row.supplierCount, orgTree: row.orgTreeCount };
  }

  // ── 访问日志 ──

  /** 对外接口访问留痕（失败不抛——日志尽力而为）；appKey / path 为请求方可控值，截断后入库；
   *  ip 去掉 IPv4 映射前缀（::ffff:1.2.3.4 → 1.2.3.4），对接面板直接可读 */
  async recordAccess(log: { appKey: string; ip?: string; method: string; path: string; version?: number; rowCount?: number; statusCode: number; durationMs: number }): Promise<void> {
    try {
      await this.prisma.sasacOpenAccessLog.create({
        data: {
          ...log,
          ip: normalizeIp(log.ip),
          appKey: log.appKey.slice(0, ACCESS_LOG_APPKEY_MAX),
          path: log.path.slice(0, ACCESS_LOG_PATH_MAX),
        },
      });
    } catch (e) {
      this.logger.warn(`国资监管访问日志写入失败: ${(e as Error).message}`);
    }
  }

  /** 访问结果分类（对接面板口径）：success=取到数据；rejected=鉴权被拒（401/403）；missed=请求合法但无数据可取（404） */
  async accessLogs(limit = 20, status?: SasacAccessStatus) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const rows = await this.prisma.sasacOpenAccessLog.findMany({
      ...(status ? { where: ACCESS_STATUS_WHERE[status] } : {}),
      orderBy: { createdAt: 'desc' },
      take,
    });
    return rows.map((r) => ({
      at: toBeijingIso(r.createdAt), ip: normalizeIp(r.ip), method: r.method, path: r.path,
      version: r.version, rowCount: r.rowCount, statusCode: r.statusCode, durationMs: r.durationMs,
    }));
  }

  /** 对接面板顶部统计：三类计数 + 最近一次成功提取 */
  async accessStats() {
    const [successCount, rejectedCount, missedCount, last] = await Promise.all([
      this.prisma.sasacOpenAccessLog.count({ where: ACCESS_STATUS_WHERE.success }),
      this.prisma.sasacOpenAccessLog.count({ where: ACCESS_STATUS_WHERE.rejected }),
      this.prisma.sasacOpenAccessLog.count({ where: ACCESS_STATUS_WHERE.missed }),
      this.prisma.sasacOpenAccessLog.findFirst({ where: ACCESS_STATUS_WHERE.success, orderBy: { createdAt: 'desc' } }),
    ]);
    return {
      successCount,
      rejectedCount,
      missedCount,
      lastSuccess: last
        ? { at: toBeijingIso(last.createdAt), version: last.version, rowCount: last.rowCount, ip: normalizeIp(last.ip) }
        : null,
    };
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

  /** 守卫用：按 appKey 取明文 Secret（找不到 → null）；命中即更新 lastUsedAt。
   *  密文不可解（密钥轮换缺 FIELD_ENC_SECRET_OLD / 密文损坏）同样回 null——守卫据此答 401 并落访问日志，
   *  不让 openPii 的内部错误以 500 外泄到对外接口。 */
  async findSecretByKey(appKey: string): Promise<string | null> {
    const c = await this.prisma.sasacOpenCredential.findUnique({ where: { appKey } });
    if (!c) return null;
    await this.prisma.sasacOpenCredential.update({ where: { id: c.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    try {
      return openPii(c.appSecretEnc);
    } catch (e) {
      this.logger.error(`国资监管凭证密文无法解密（检查 FIELD_ENC_SECRET / FIELD_ENC_SECRET_OLD）: ${(e as Error).message}`);
      return null;
    }
  }

  /** 发布窗显示用接口基址 */
  config() {
    return { baseUrl: (process.env.SASAC_OPEN_BASE_URL ?? '').trim() || DEFAULT_BASE_URL };
  }
}
