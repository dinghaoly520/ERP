import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { openPii, sealPii } from '../common/crypto/sm-field-crypto';
import { userFacingReason } from '../common/filters/describe-exception.util';
import { NotificationService } from '../notification/notification.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProcurementsService } from '../procurements/procurements.service';
import {
  SASAC_FIELDS, checkCompleteness, countAffectedRows, sanitizeRow, summarizeIncomplete,
  type IncompleteSummaryItem, type SasacRow, type SasacTable,
} from './sasac-completeness.util';
import {
  PROFILES, SHUILI_TABLES, toExportValue, type ProfileTable, type SasacProfile, type ShuiliTable,
} from './sasac-profiles';
import {
  checkProfileTable, countProfileAffectedRows, sanitizeProfileRow, summarizeProfileIncomplete,
  type ProfileIncompleteItem, type ProfileRow,
} from './sasac-profile-completeness.util';
import { SasacShuiliExtractService, type SasacBaseExtract, type ShuiliSettings } from './sasac-shuili.extract';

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

/** 发布触发方式：MANUAL=发布窗手动；ARCHIVE=项目归档后自动；SCHEDULED=每日定时（2026-12-01 用户裁定） */
export type SasacPublishTrigger = 'MANUAL' | 'ARCHIVE' | 'SCHEDULED';

export interface SasacPublishInput {
  companyId?: string;
  projects: object[];
  suppliers: object[];
  orgTree: object[];
  /** SHUILI 专用水利厅三张表（SASAC 忽略） */
  shuiliProjects?: object[];
  shuiliProcess?: object[];
  shuiliSuppliers?: object[];
  confirmIncomplete?: boolean;
  trigger?: SasacPublishTrigger;
  triggerDetail?: string;
  /** 自动发布用：内容指纹与范围内最新版本相同则不发新版（手动发布恒发） */
  skipUnchanged?: boolean;
}

/** 自动发布单口径结果；null=该口径未发（空库 / 三张表皆空 / 失败） */
export interface SasacAutoPublishResult { version: number; incompleteCount: number; skipped: boolean }
/** 一次自动触发两口径各一条（2026-12-02 用户裁定：归档 / 每日定时两口径一致，只差表格内容与接口） */
export type SasacAutoPublishOutcome = Record<SasacProfile, SasacAutoPublishResult | null>;
/** 自动发布顺序：先国资委后水利厅 */
const AUTO_PUBLISH_PROFILES: readonly SasacProfile[] = ['SASAC', 'SHUILI'];

/** 补录字符串长度上限（防把整篇文本塞进一个单元格；各列自身的指标库上限由完备性检查判定） */
const OVERRIDE_STRING_MAX = 1000;

export interface SasacSnapshotView {
  version: number;
  publishedAt: string;
  projects: SasacRow[];
  suppliers: SasacRow[];
  orgTree: SasacRow[];
}

/** 水利厅口径的对外读取形状（三张表，代码化报送值） */
export interface SasacSnapshotViewShuili {
  version: number;
  publishedAt: string;
  shuiliProjects: SasacRow[];
  shuiliProcess: SasacRow[];
  shuiliSuppliers: SasacRow[];
}

/** 版本列表 / 最新版本只读元信息列（含三张表的行数统计列）——不解 JSON 载荷；只有 getSnapshot 读整行 */
const SNAPSHOT_META_SELECT = {
  version: true, publishedAt: true, publishedByName: true, incompleteCount: true,
  projectCount: true, supplierCount: true, orgTreeCount: true,
  trigger: true, triggerDetail: true,
} satisfies Prisma.SasacPublishedSnapshotSelect;

type SnapshotMeta = {
  version: number;
  publishedAt: Date;
  publishedByName: string | null;
  incompleteCount: number;
  projectCount: number;
  supplierCount: number;
  orgTreeCount: number;
  trigger: string;
  triggerDetail: string | null;
};

/** 自动发布的操作人标识（publishedById 落此值，publishedByName=「系统」） */
const SYSTEM_OPERATOR = { sub: 'system', username: '系统' };

/** Date → ISO 8601 带 +08:00（北京墙钟口径） */
export function toBeijingIso(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}T${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}+08:00`;
}

@Injectable()
export class SasacService {
  private readonly logger = new Logger(SasacService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly procurements: ProcurementsService,
    private readonly notification: NotificationService,
    private readonly shuili: SasacShuiliExtractService,
  ) {}

  /** 提取（已合并补录值）：SASAC=国资委三张表；SHUILI=水利厅三张表（在国资委提取结果之上重组） */
  async extract(profile: SasacProfile, companyWhere: { companyId?: string | { in: string[] } } = {}) {
    const base = await this.procurements.sasacExtract(companyWhere);
    if (profile === 'SASAC') return { profile, ...base };
    return { profile, ...(await this.shuili.extract(base)) };
  }

  /** 水利厅口径设置（集团名称/编码、是否类字段导出形态） */
  shuiliSettings(): Promise<ShuiliSettings> {
    return this.shuili.settings();
  }

  saveShuiliSettings(input: { groupName?: string; groupCode?: string; yesNoMode?: 'YN' | 'CN' }): Promise<ShuiliSettings> {
    return this.shuili.saveSettings(input);
  }

  profileTables(profile: SasacProfile): ProfileTable[] {
    return PROFILES[profile].tables;
  }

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
    // 内容指纹：sanitizeRow 输出键序固定，JSON 串行确定——同内容同指纹（自动发布「无变化不重复发版」判据）
    const contentHash = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return {
      rows,
      incomplete,
      incompleteCount: incomplete.length,
      counts: { projects: rows.projects.length, suppliers: rows.suppliers.length, orgTree: rows.orgTree.length },
      contentHash,
    };
  }

  /** 完备性检查结果：按指标汇总（不逐行列明细、不截断——2026-12-01 用户裁定「直接提示哪些信息还需要完善」） */
  async check(input: SasacPublishInput, profile: SasacProfile = 'SASAC'): Promise<{
    incompleteCount: number;
    affectedRows: Record<string, number>;
    summary: IncompleteSummaryItem[];
    counts: Record<string, number>;
  }> {
    if (profile === 'SHUILI') {
      const p = this.prepareShuili(input);
      return {
        incompleteCount: p.incompleteCount,
        affectedRows: countProfileAffectedRows(SHUILI_TABLES, p.incomplete),
        summary: summarizeProfileIncomplete(SHUILI_TABLES, p.incomplete) as IncompleteSummaryItem[],
        counts: p.counts,
      };
    }
    const p = this.prepare(input);
    return {
      incompleteCount: p.incompleteCount,
      affectedRows: countAffectedRows(p.incomplete),
      summary: summarizeIncomplete(p.incomplete),
      counts: p.counts,
    };
  }

  /** 水利厅三张表归一 + 检查（check 与 publish 共用）；行内中文值，代码转换在导出时 */
  private prepareShuili(input: SasacPublishInput) {
    const rowsOf = (table: ProfileTable, raw: object[] | undefined) => (raw ?? []).map((r) => sanitizeProfileRow(table, r, String((r as { id?: unknown }).id ?? '')));
    const rows: Record<ShuiliTable, ProfileRow[]> = {
      shuiliProjects: rowsOf(SHUILI_TABLES[0], input.shuiliProjects),
      shuiliProcess: rowsOf(SHUILI_TABLES[1], input.shuiliProcess),
      shuiliSuppliers: rowsOf(SHUILI_TABLES[2], input.shuiliSuppliers),
    };
    const incomplete: ProfileIncompleteItem[] = SHUILI_TABLES.flatMap((t) => checkProfileTable(t, rows[t.key as ShuiliTable]));
    return {
      rows,
      incomplete,
      incompleteCount: incomplete.length,
      counts: { shuiliProjects: rows.shuiliProjects.length, shuiliProcess: rows.shuiliProcess.length, shuiliSuppliers: rows.shuiliSuppliers.length },
    };
  }

  /** 水利厅发布：行内中文 → 报送值（代码 / Y/N）后整版落 payload；计数列映射 基础信息→projectCount、采购供应商→supplierCount、过程信息→orgTreeCount。
   *  集团整版之外按采购单位拆公司范围版本（2026-12-17 用户裁定，与分单位导出同款设计） */
  private async publishShuili(input: SasacPublishInput, user: { sub: string; username: string }) {
    const p = this.prepareShuili(input);
    if (p.incompleteCount > 0 && !input.confirmIncomplete) {
      throw new BadRequestException({ error: '存在未完备项，确认后才能发布', code: 'SASAC_INCOMPLETE', incompleteCount: p.incompleteCount });
    }
    const settings = await this.shuili.settings();
    const convert = this.shuiliConverter(settings.yesNoMode);
    const payload = {
      shuiliProjects: convert(SHUILI_TABLES[0], p.rows.shuiliProjects),
      shuiliProcess: convert(SHUILI_TABLES[1], p.rows.shuiliProcess),
      shuiliSuppliers: convert(SHUILI_TABLES[2], p.rows.shuiliSuppliers),
    };
    const contentHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const r = await this.createVersion('SHUILI', SasacService.scopeKeyOf(input.companyId), user, {
      counts: { projects: p.counts.shuiliProjects, suppliers: p.counts.shuiliSuppliers, orgTree: p.counts.shuiliProcess },
      incompleteCount: p.incompleteCount,
      contentHash,
      trigger: input.trigger ?? 'MANUAL',
      triggerDetail: input.triggerDetail,
      skipUnchanged: !!input.skipUnchanged,
      data: { projects: [], suppliers: [], orgTree: [], payload: payload as unknown as Prisma.InputJsonValue },
    });
    // 双轨第二轨：仅集团口径发布拆（接口层显式 companyId 的单司发布不拆）
    const companyVersions = input.companyId ? 0 : await this.publishShuiliPerCompany(p, settings.yesNoMode, input, user);
    return { ...r, companyVersions };
  }

  /** 水利厅行转换器（整版与公司范围版本共用）：行内中文 → 报送值（代码 / Y-N） */
  private shuiliConverter(yesNoMode: 'YN' | 'CN') {
    return (table: ProfileTable, rows: ProfileRow[]) => rows.map((r) => {
      const out: Record<string, string | number | null> = {};
      for (const f of table.fields) out[f.key] = toExportValue(f, r[f.key], yesNoMode);
      return out;
    });
  }

  /** 采购单位名 → 公司主数据 id（公司范围版本挂真实 companyId；查库失败按无公司处理，不挡发布） */
  private async companyIdsByName(): Promise<Map<string, string>> {
    try {
      const companies = await this.prisma.company.findMany({ select: { id: true, name: true } });
      const map = new Map<string, string>();
      for (const c of companies) map.set(c.name.trim(), c.id);
      return map;
    } catch {
      return new Map();
    }
  }

  /** 水利厅公司范围版本：基础信息按采购单位分组，过程/供应商按对应采购项目编号挂回；对不上
   *  公司主数据或采购单位为空的行只在集团整版（不丢数）。单司失败不拖累整版与它司（warn 留痕）。 */
  private async publishShuiliPerCompany(
    p: ReturnType<SasacService['prepareShuili']>,
    yesNoMode: 'YN' | 'CN',
    input: SasacPublishInput,
    user: { sub: string; username: string },
  ): Promise<number> {
    const companies = await this.companyIdsByName();
    const codeToCompany = new Map<string, string>();
    for (const r of p.rows.shuiliProjects) {
      const code = String(r.projectCode ?? '').trim();
      const companyId = companies.get(String(r.purchaserName ?? '').trim());
      if (code && companyId) codeToCompany.set(code, companyId);
    }
    if (codeToCompany.size === 0) return 0;
    const groups = new Map<string, Record<ShuiliTable, ProfileRow[]>>();
    const bucket = (companyId: string | undefined) => {
      if (!companyId) return undefined;
      let b = groups.get(companyId);
      if (!b) { b = { shuiliProjects: [], shuiliProcess: [], shuiliSuppliers: [] }; groups.set(companyId, b); }
      return b;
    };
    for (const r of p.rows.shuiliProjects) bucket(codeToCompany.get(String(r.projectCode ?? '').trim()))?.shuiliProjects.push(r);
    for (const r of p.rows.shuiliProcess) bucket(codeToCompany.get(String(r.projectCode ?? '').trim()))?.shuiliProcess.push(r);
    for (const r of p.rows.shuiliSuppliers) bucket(codeToCompany.get(String(r.projectCode ?? '').trim()))?.shuiliSuppliers.push(r);
    const convert = this.shuiliConverter(yesNoMode);
    let created = 0;
    for (const [companyId, g] of groups) {
      try {
        const payload = {
          shuiliProjects: convert(SHUILI_TABLES[0], g.shuiliProjects),
          shuiliProcess: convert(SHUILI_TABLES[1], g.shuiliProcess),
          shuiliSuppliers: convert(SHUILI_TABLES[2], g.shuiliSuppliers),
        };
        await this.createVersion('SHUILI', companyId, user, {
          counts: { projects: g.shuiliProjects.length, suppliers: g.shuiliSuppliers.length, orgTree: g.shuiliProcess.length },
          incompleteCount: 0, // 完备性以集团整版为准（用户已确认），公司版本不重复设卡
          contentHash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
          trigger: input.trigger ?? 'MANUAL',
          triggerDetail: input.triggerDetail,
          skipUnchanged: !!input.skipUnchanged,
          data: { projects: [], suppliers: [], orgTree: [], payload: payload as unknown as Prisma.InputJsonValue },
        });
        created++;
      } catch (e) {
        this.logger.warn(`水利厅公司范围版本发布失败（companyId=${companyId}）：${(e as Error).message}`);
      }
    }
    return created;
  }

  /** 建版本的核心：范围 + profile 内 max+1，唯一冲突重试一次；skipUnchanged 命中指纹 → 不建 */
  private async createVersion(
    profile: SasacProfile,
    scopeKey: string,
    user: { sub: string; username: string },
    o: { counts: Record<SasacTable, number>; incompleteCount: number; contentHash: string; trigger: SasacPublishTrigger; triggerDetail?: string; skipUnchanged: boolean; data: Record<string, unknown> },
  ) {
    if (o.skipUnchanged) {
      const latestRow = await this.prisma.sasacPublishedSnapshot.findFirst({
        where: { profile, scopeKey }, orderBy: { version: 'desc' }, select: { version: true, contentHash: true },
      });
      if (latestRow?.contentHash && latestRow.contentHash === o.contentHash) {
        return { version: latestRow.version, publishedAt: '', incompleteCount: o.incompleteCount, trigger: o.trigger, triggerDetail: o.triggerDetail ?? null, skipped: true as const };
      }
    }
    // 操作人显示名快照：JWT 载荷只签 { sub, username, role, sid }（AuthenticatedUser.name 从未填入），
    // 按 sub 查库取 displayName；查不到 / 查询失败回退用户名（留痕口径：操作人一律 displayName）
    const u = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { displayName: true } }).catch(() => null);
    const publishedByName = u?.displayName || user.username;
    for (let attempt = 0; ; attempt++) {
      const agg = await this.prisma.sasacPublishedSnapshot.aggregate({ where: { profile, scopeKey }, _max: { version: true } });
      const version = (agg._max.version ?? 0) + 1;
      try {
        const row = await this.prisma.sasacPublishedSnapshot.create({
          data: {
            profile,
            scopeKey,
            version,
            ...o.data,
            projectCount: o.counts.projects,
            supplierCount: o.counts.suppliers,
            orgTreeCount: o.counts.orgTree,
            incompleteCount: o.incompleteCount,
            publishedById: user.sub,
            publishedByName,
            trigger: o.trigger,
            triggerDetail: o.triggerDetail?.slice(0, 200) || null,
            contentHash: o.contentHash,
          } as Prisma.SasacPublishedSnapshotUncheckedCreateInput,
        });
        return {
          version: row.version,
          publishedAt: toBeijingIso(row.publishedAt),
          incompleteCount: row.incompleteCount,
          trigger: row.trigger as SasacPublishTrigger,
          triggerDetail: row.triggerDetail,
          skipped: false as const,
        };
      } catch (e) {
        if (attempt === 0 && (e as { code?: string }).code === 'P2002') continue;
        throw e;
      }
    }
  }

  /** 发布：未完备须显式确认（confirmIncomplete）；版本=同 profile 同范围 max+1，唯一冲突重试一次。
   *  集团整版之外按采购单位拆公司范围版本（2026-12-17 用户裁定，与分单位导出同款设计） */
  async publish(input: SasacPublishInput, user: { sub: string; username: string }, profile: SasacProfile = 'SASAC') {
    if (profile === 'SHUILI') return this.publishShuili(input, user);
    const p = this.prepare(input);
    if (p.incompleteCount > 0 && !input.confirmIncomplete) {
      throw new BadRequestException({ error: '存在未完备项，确认后才能发布', code: 'SASAC_INCOMPLETE', incompleteCount: p.incompleteCount });
    }
    const r = await this.createVersion('SASAC', SasacService.scopeKeyOf(input.companyId), user, {
      counts: p.counts,
      incompleteCount: p.incompleteCount,
      contentHash: p.contentHash,
      trigger: input.trigger ?? 'MANUAL',
      triggerDetail: input.triggerDetail,
      skipUnchanged: !!input.skipUnchanged,
      data: {
        projects: p.rows.projects as unknown as Prisma.InputJsonValue,
        suppliers: p.rows.suppliers as unknown as Prisma.InputJsonValue,
        orgTree: p.rows.orgTree as unknown as Prisma.InputJsonValue,
      },
    });
    // 双轨第二轨：仅集团口径发布拆（接口层显式 companyId 的单司发布不拆）
    const companyVersions = input.companyId ? 0 : await this.publishPerCompany(p, input, user);
    return { ...r, companyVersions };
  }

  /** 国资委公司范围版本：采购项目按采购单位名称分组（对不上公司主数据或采购单位为空的行只在
   *  集团整版，不丢数）；供应商留空——各公司录入各自的；组织结构树为内置参考数据随行携带
   *  （与分单位导出同款）。单司失败不拖累整版与它司（warn 留痕）。 */
  private async publishPerCompany(
    p: ReturnType<SasacService['prepare']>,
    input: SasacPublishInput,
    user: { sub: string; username: string },
  ): Promise<number> {
    const companies = await this.companyIdsByName();
    const groups = new Map<string, SasacRow[]>();
    for (const row of p.rows.projects) {
      const companyId = companies.get(String((row as { purchaserName?: string | number | null }).purchaserName ?? '').trim());
      if (!companyId) continue;
      const bucket = groups.get(companyId);
      if (bucket) bucket.push(row);
      else groups.set(companyId, [row]);
    }
    if (groups.size === 0) return 0;
    let created = 0;
    for (const [companyId, rows] of groups) {
      try {
        const sub = this.prepare({ projects: rows, suppliers: [], orgTree: p.rows.orgTree });
        await this.createVersion('SASAC', companyId, user, {
          counts: sub.counts,
          incompleteCount: sub.incompleteCount,
          contentHash: sub.contentHash,
          trigger: input.trigger ?? 'MANUAL',
          triggerDetail: input.triggerDetail,
          skipUnchanged: !!input.skipUnchanged,
          data: {
            projects: sub.rows.projects as unknown as Prisma.InputJsonValue,
            suppliers: [] as unknown as Prisma.InputJsonValue,
            orgTree: sub.rows.orgTree as unknown as Prisma.InputJsonValue,
          },
        });
        created++;
      } catch (e) {
        this.logger.warn(`国资监管公司范围版本发布失败（companyId=${companyId}）：${(e as Error).message}`);
      }
    }
    return created;
  }

  /** 最新版本元信息（只读统计列，不解三张表的 JSON） */
  async latest(companyId?: string, profile: SasacProfile = 'SASAC') {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { profile, scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
      select: SNAPSHOT_META_SELECT,
    });
    return row ? this.toMeta(row, profile) : null;
  }

  /** 版本列表（只读统计列）；对外接口按 profile 取（国资委 / 水利厅各自独立版本序列） */
  async listVersions(companyId?: string, profile: SasacProfile = 'SASAC') {
    const rows = await this.prisma.sasacPublishedSnapshot.findMany({
      where: { profile, scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
      select: SNAPSHOT_META_SELECT,
    });
    return { versions: rows.map((r) => ({ version: r.version, publishedAt: toBeijingIso(r.publishedAt), counts: this.countsOf(r, profile) })) };
  }

  /** 对外读取：缺省最新版本；不存在 → null（404 由控制器判定）。
   *  SASAC → { version, publishedAt, projects, suppliers, orgTree }；SHUILI → { version, publishedAt, shuiliProjects, shuiliProcess, shuiliSuppliers }（代码化报送值） */
  async getSnapshot(companyId: string | undefined, version?: number, profile: SasacProfile = 'SASAC'): Promise<SasacSnapshotView | SasacSnapshotViewShuili | null> {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { profile, scopeKey: SasacService.scopeKeyOf(companyId), ...(version !== undefined ? { version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!row) return null;
    if (profile === 'SHUILI') {
      const p = (row.payload ?? {}) as Partial<Record<ShuiliTable, SasacRow[]>>;
      return {
        version: row.version,
        publishedAt: toBeijingIso(row.publishedAt),
        shuiliProjects: Array.isArray(p.shuiliProjects) ? p.shuiliProjects : [],
        shuiliProcess: Array.isArray(p.shuiliProcess) ? p.shuiliProcess : [],
        shuiliSuppliers: Array.isArray(p.shuiliSuppliers) ? p.shuiliSuppliers : [],
      };
    }
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      projects: Array.isArray(row.projects) ? (row.projects as SasacRow[]) : [],
      suppliers: Array.isArray(row.suppliers) ? (row.suppliers as SasacRow[]) : [],
      orgTree: Array.isArray(row.orgTree) ? (row.orgTree as SasacRow[]) : [],
    };
  }

  private toMeta(row: SnapshotMeta, profile: SasacProfile) {
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      publishedByName: row.publishedByName,
      incompleteCount: row.incompleteCount,
      trigger: row.trigger as SasacPublishTrigger,
      triggerDetail: row.triggerDetail,
      counts: this.countsOf(row, profile),
    };
  }

  /** 全部公司范围的最近若干版本（对接信息页签「发布记录」）：手动 / 归档自动 / 定时 一目了然 */
  async versionHistory(limit = 10, profile: SasacProfile = 'SASAC') {
    const rows = await this.prisma.sasacPublishedSnapshot.findMany({
      where: { profile, scopeKey: SASAC_ALL_SCOPE },
      select: SNAPSHOT_META_SELECT,
      orderBy: { version: 'desc' },
      take: Math.min(Math.max(Math.trunc(limit) || 10, 1), 50),
    });
    return rows.map((r) => this.toMeta(r, profile));
  }

  /** 行数统计取发布时落列的计数列（projectCount 等），不再解 JSON 数组。
   *  计数列是国资委三表的列名；水利厅发布时的落列映射为 基础信息→projectCount、过程信息→orgTreeCount、
   *  采购供应商→supplierCount（publishShuili），对外按口径换回各自的表名——水利厅接口不出现 orgTree 这类国资委键名 */
  private countsOf(row: Pick<SnapshotMeta, 'projectCount' | 'supplierCount' | 'orgTreeCount'>, profile: SasacProfile): Record<string, number> {
    return profile === 'SHUILI'
      ? { shuiliProjects: row.projectCount, shuiliProcess: row.orgTreeCount, shuiliSuppliers: row.supplierCount }
      : { projects: row.projectCount, suppliers: row.supplierCount, orgTree: row.orgTreeCount };
  }

  // ── 补录值 ──

  /** 保存单元格补录（按行合并）：只接受表内列的字符串/数值；空串/ null = 撤销该格补录（回到系统值）；
   *  整行无剩余补录时删行。返回该行当前生效的补录值。 */
  async saveOverride(
    table: string,
    rowKey: string,
    values: Record<string, unknown>,
    user: { sub: string; username: string },
  ) {
    // 表定义：国资委 projects/suppliers（SASAC_FIELDS）或水利厅三张表（profile 列定义）
    const shuiliTable = SHUILI_TABLES.find((t) => t.key === table);
    const sasacDef = table === 'projects' || table === 'suppliers' ? SASAC_FIELDS[table] : undefined;
    if (!sasacDef && !shuiliTable) throw new BadRequestException({ error: '补录表无效', code: 'SASAC_INVALID_TABLE' });
    const defs: Array<{ key: string; label: string; kind: string; limit?: number; codeMap?: Readonly<Record<string, string>> }> = shuiliTable ? shuiliTable.fields : sasacDef!;
    const byKey = new Map(defs.map((f) => [f.key, f]));
    const patch: Record<string, string | number> = {};
    const cleared = new Set<string>();
    for (const [k, raw] of Object.entries(values ?? {})) {
      const def = byKey.get(k);
      if (!def) continue;
      if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) { cleared.add(k); continue; }
      // 按列类型校验（稳健性：补录值会随自动发布发出去，脏值不能入库）：
      // 数值列=有限非负数（数字串转数值）；日期列=YYYY-MM-DD；字符串列=≤1000 字符
      if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new BadRequestException({ error: `补录值类型无效：${def.label}`, code: 'SASAC_INVALID_VALUE' });
      }
      const value = String(raw).trim();
      if (def.kind === 'number') {
        const n = typeof raw === 'number' ? raw : Number(value);
        if (!Number.isFinite(n) || n < 0) throw new BadRequestException({ error: `${def.label}须为数值`, code: 'SASAC_INVALID_VALUE' });
        patch[k] = n;
      } else if (def.kind === 'date') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException({ error: `${def.label}须为 YYYY-MM-DD 日期`, code: 'SASAC_INVALID_VALUE' });
        patch[k] = value;
      } else if (def.kind === 'code') {
        if (def.codeMap?.[value] === undefined) throw new BadRequestException({ error: `${def.label}须为：${Object.keys(def.codeMap ?? {}).join(' / ')}`, code: 'SASAC_INVALID_VALUE' });
        patch[k] = value;
      } else if (def.kind === 'yesno') {
        if (value !== '是' && value !== '否') throw new BadRequestException({ error: `${def.label}须为 是 / 否`, code: 'SASAC_INVALID_VALUE' });
        patch[k] = value;
      } else {
        if (value.length > OVERRIDE_STRING_MAX) throw new BadRequestException({ error: `${def.label}超过 ${OVERRIDE_STRING_MAX} 字符`, code: 'SASAC_INVALID_VALUE' });
        patch[k] = value;
      }
    }
    const existing = await this.prisma.sasacRowOverride.findUnique({ where: { table_rowKey: { table, rowKey } } });
    const merged: Record<string, string | number> = { ...((existing?.values as Record<string, string | number>) ?? {}) };
    for (const k of cleared) delete merged[k];
    Object.assign(merged, patch);
    if (Object.keys(merged).length === 0) {
      if (existing) await this.prisma.sasacRowOverride.delete({ where: { id: existing.id } });
      return { table, rowKey, values: {} };
    }
    const u = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { displayName: true } }).catch(() => null);
    const data = { values: merged as unknown as Prisma.InputJsonValue, updatedById: user.sub, updatedByName: u?.displayName || user.username };
    await (existing
      ? this.prisma.sasacRowOverride.update({ where: { id: existing.id }, data })
      : this.prisma.sasacRowOverride.create({ data: { table, rowKey, ...data } }));
    return { table, rowKey, values: merged };
  }

  // ── 自动发布（2026-12-01 用户裁定：归档一个项目自动发布一次 + 每日定时兜底；未完备照常发布） ──

  /** 自动发布串行化：归档与定时撞车、短时间连续归档多个项目时排队执行，不并发跑多次全量提取 */
  private autoPublishChain: Promise<unknown> = Promise.resolve();

  /** 全量提取（已合并补录值）→ 两口径各发布全部公司范围新版本。永不抛出：失败落 error 日志并通知管理员。
   *  2026-12-02 用户裁定「归档、每日定时也需要针对水利厅，除内容和接口不同其他保持一致」——此前只发国资委；
   *  一次触发里国资委、水利厅顺序各发一版，一口径失败不拖累另一口径。
   *  不发新版的两种情况：库内无任何项目/供应商（两口径皆 null）；内容指纹与该口径最新版本相同（skipped=true）。 */
  autoPublish(trigger: 'ARCHIVE' | 'SCHEDULED', detail?: string): Promise<SasacAutoPublishOutcome> {
    const run = () => this.autoPublishNow(trigger, detail);
    const next = this.autoPublishChain.then(run, run);
    this.autoPublishChain = next.catch(() => undefined);
    return next;
  }

  private async autoPublishNow(trigger: 'ARCHIVE' | 'SCHEDULED', detail?: string): Promise<SasacAutoPublishOutcome> {
    const out: SasacAutoPublishOutcome = { SASAC: null, SHUILI: null };
    // 全量提取只跑一次，两口径共用同一份基础数据（水利厅在国资委提取结果之上重组）
    let base: SasacBaseExtract;
    try {
      base = await this.procurements.sasacExtract({});
    } catch (e) {
      await this.reportAutoPublishFailure(AUTO_PUBLISH_PROFILES, trigger, detail, e);
      return out;
    }
    if (base.projects.length === 0 && base.suppliers.length === 0) {
      this.logger.warn(`国资监管自动发布跳过：库内无项目与供应商，两口径都不发 (trigger=${trigger})`);
      return out;
    }
    for (const profile of AUTO_PUBLISH_PROFILES) {
      out[profile] = await this.autoPublishProfile(profile, base, trigger, detail);
    }
    return out;
  }

  /** 单口径发布：国资委=三张表原样；水利厅=重组三张表（三张表皆空则不发）。失败只影响本口径 */
  private async autoPublishProfile(profile: SasacProfile, base: SasacBaseExtract, trigger: 'ARCHIVE' | 'SCHEDULED', detail?: string): Promise<SasacAutoPublishResult | null> {
    const label = PROFILES[profile].label;
    const where = `(trigger=${trigger}${detail ? `, ${detail}` : ''})`;
    try {
      const input: SasacPublishInput = {
        projects: base.projects as object[], suppliers: base.suppliers as object[],
        orgTree: (base.orgTree?.items ?? []) as object[], // 内置组织结构树随版发布（2026-12-17）
        confirmIncomplete: true, trigger, triggerDetail: detail?.slice(0, 200), skipUnchanged: true,
      };
      if (profile === 'SHUILI') {
        const s = await this.shuili.extract(base);
        if (s.shuiliProjects.length === 0 && s.shuiliProcess.length === 0 && s.shuiliSuppliers.length === 0) {
          this.logger.warn(`国资监管自动发布跳过（${label}）：三张表皆空 ${where}`);
          return null;
        }
        input.shuiliProjects = s.shuiliProjects as object[];
        input.shuiliProcess = s.shuiliProcess as object[];
        input.shuiliSuppliers = s.shuiliSuppliers as object[];
      }
      const r = await this.publish(input, SYSTEM_OPERATOR, profile);
      if (r.skipped) {
        this.logger.log(`国资监管自动发布跳过（${label}）：内容与最新版本相同 ${where}`);
        return { version: r.version, incompleteCount: r.incompleteCount, skipped: true };
      }
      this.logger.log(`国资监管自动发布完成（${label}）${where}: v${r.version}, 未完备 ${r.incompleteCount}`);
      return { version: r.version, incompleteCount: r.incompleteCount, skipped: false };
    } catch (e) {
      await this.reportAutoPublishFailure([profile], trigger, detail, e);
      return null;
    }
  }

  /** 失败留痕：原始报错只进日志；通知里的原因走 userFacingReason（英文技术串回兜底文案）。提取失败两口径同因，合并一条通知 */
  private async reportAutoPublishFailure(profiles: readonly SasacProfile[], trigger: 'ARCHIVE' | 'SCHEDULED', detail: string | undefined, e: unknown): Promise<void> {
    const labels = profiles.map((p) => PROFILES[p].label).join('、');
    const msg = (e as Error)?.message ?? String(e);
    this.logger.error(`国资监管自动发布失败（${labels}）(trigger=${trigger}${detail ? `, ${detail}` : ''}): ${msg}`);
    await this.notification.sendToRole('admin', {
      type: 'SASAC_AUTO_PUBLISH_FAILED',
      title: `国资监管自动发布失败（${labels}）`,
      content: `${trigger === 'ARCHIVE' ? '项目归档后' : '每日定时'}自动发布未成功（${labels}）：${userFacingReason(e, '原因未知')}${detail ? `（${detail}）` : ''}`,
      link: '/procurements',
    }).catch((ne: Error) => this.logger.error(`国资监管自动发布失败通知发送失败: ${ne.message}`));
  }

  /** 每日 02:00（北京时间）定时兜底：归档之外的数据变动（如供应商资料更新）也会同步出去 */
  @Cron('0 2 * * *', { timeZone: 'Asia/Shanghai' })
  async scheduledPublish(): Promise<void> {
    await this.autoPublish('SCHEDULED');
  }

  // ── 访问日志 ──

  /** 对外接口访问留痕（失败不抛——日志尽力而为）；appKey / path 为请求方可控值，截断后入库；
   *  ip 去掉 IPv4 映射前缀（::ffff:1.2.3.4 → 1.2.3.4），对接面板直接可读 */
  async recordAccess(log: { profile: SasacProfile; appKey: string; ip?: string; method: string; path: string; version?: number; rowCount?: number; statusCode: number; durationMs: number }): Promise<void> {
    try {
      await this.prisma.sasacOpenAccessLog.create({
        data: {
          ...log,
          profile: log.profile,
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
  async accessLogs(profile: SasacProfile, limit = 20, status?: SasacAccessStatus) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const rows = await this.prisma.sasacOpenAccessLog.findMany({
      where: { profile, ...(status ? ACCESS_STATUS_WHERE[status] : {}) },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return rows.map((r) => ({
      at: toBeijingIso(r.createdAt), ip: normalizeIp(r.ip), method: r.method, path: r.path,
      version: r.version, rowCount: r.rowCount, statusCode: r.statusCode, durationMs: r.durationMs,
    }));
  }

  /** 对接面板顶部统计：三类计数 + 最近一次成功提取 */
  async accessStats(profile: SasacProfile) {
    const w = (s: SasacAccessStatus) => ({ profile, ...ACCESS_STATUS_WHERE[s] });
    const [successCount, rejectedCount, missedCount, last] = await Promise.all([
      this.prisma.sasacOpenAccessLog.count({ where: w('success') }),
      this.prisma.sasacOpenAccessLog.count({ where: w('rejected') }),
      this.prisma.sasacOpenAccessLog.count({ where: w('missed') }),
      this.prisma.sasacOpenAccessLog.findFirst({ where: w('success'), orderBy: { createdAt: 'desc' } }),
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

  /** 每个口径一套凭证（国资委 / 水利厅是两个不同的对接方，不共用钥匙） */
  async getCredential(profile: SasacProfile) {
    const c = await this.prisma.sasacOpenCredential.findFirst({ where: { profile }, orderBy: { createdAt: 'desc' } });
    return c ? { appKey: c.appKey, createdAt: toBeijingIso(c.createdAt), lastUsedAt: c.lastUsedAt ? toBeijingIso(c.lastUsedAt) : null } : null;
  }

  /** 生成或重置该口径的凭证（每口径只维护一套）：旧钥先删即失效；AppSecret 明文只在本响应出现一次 */
  async createCredential(profile: SasacProfile, user: { sub: string }) {
    const appKey = randomBytes(12).toString('hex'); // 24 位
    const appSecret = randomBytes(24).toString('hex'); // 48 位
    await this.prisma.sasacOpenCredential.deleteMany({ where: { profile } });
    await this.prisma.sasacOpenCredential.create({ data: { profile, appKey, appSecretEnc: sealPii(appSecret) ?? '', createdBy: user.sub } });
    return { appKey, appSecret };
  }

  /** 守卫用：按（口径, appKey）取明文 Secret（找不到 → null）；命中即更新 lastUsedAt。
   *  密文不可解（密钥轮换缺 FIELD_ENC_SECRET_OLD / 密文损坏）同样回 null——守卫据此答 401 并落访问日志，
   *  不让 openPii 的内部错误以 500 外泄到对外接口。 */
  async findSecretByKey(appKey: string, profile: SasacProfile): Promise<string | null> {
    const c = await this.prisma.sasacOpenCredential.findUnique({ where: { profile_appKey: { profile, appKey } } });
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
    // 末尾斜杠一律剥掉：否则对方拼 /extract 会成双斜杠，水利厅推导也会成 …/v1//shuili/v1
    const base = (process.env.SASAC_OPEN_BASE_URL ?? '').trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
    // 水利厅不另设变量：同一基址末段 /v1 换成 /shuili/v1 自动推出（2026-12-01 用户裁定「不能混用」——两口径是两条独立接口）
    return { baseUrl: base, shuiliBaseUrl: `${base.replace(/\/v1$/, '')}/shuili/v1` };
  }

  /** 对外接口文档原文（「对接信息」步骤的阅读 / 下载按钮共用；admin 才能到这） */
  interfaceDoc(): { filename: string; markdown: string } {
    const filename = '国资监管数据提取接口说明-V1.0.md';
    // env 覆盖为权威路径：设了但读不到直接 404（显式配错要暴露，不静默回落）。
    // 未设时按候选找：dev（cwd=apps/api）→ 仓库根 docs/；生产容器（compose
    // working_dir=/app/apps/api）→ /app/docs/（backend/Dockerfile.api 打入）；
    // 镜像被直接 docker run（cwd=/app）时相对解析会落到 /docs 落空，末位 /app/docs 兜底。
    const file =
      process.env.SASAC_INTERFACE_DOC_PATH?.trim() ||
      [resolve(process.cwd(), '..', '..', 'docs', filename), resolve('/app', 'docs', filename)].find((p) => existsSync(p));
    if (!file) {
      this.logger.warn('接口文档读取失败：候选路径均未命中（cwd 上溯 docs/ 与 /app/docs/）');
      throw new NotFoundException('接口文档文件不存在');
    }
    try {
      return { filename, markdown: readFileSync(file, 'utf8') };
    } catch (e) {
      this.logger.warn(`接口文档读取失败（${file}）：${(e as Error).message}`);
      throw new NotFoundException('接口文档文件不存在');
    }
  }
}
