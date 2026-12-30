import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { isMonitoredOpeningAddress } from '@water-erp/shared';
import { PrismaService } from '../prisma/prisma.service';
import { digestHttpGet } from './digest-http.util';
import { openPii } from '../common/crypto/sm-field-crypto';

/** 阶段闸单源：只有开标中/评标中可看现场画面（spec §5.1——服务端每次实时核验，流标立即断流） */
export const VIEWABLE_STAGES: ReadonlySet<string> = new Set(['OPENING', 'EVALUATING']);

export type ViewStageState =
  | { ok: true; project: { id: string; projectCode: string; name: string; stage: string; projectManagementItemId: string | null; companyId: string | null } } // 与 getViewState select 同宽
  | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' | 'LOCATION' }; // LOCATION=§11 地点闸

const SNAPSHOT_CACHE_MS = 200; // 0.2 秒一拍（2026-12-30 提频裁定）——与前端轮询对齐；多观看者仍共享，摄像机负载恒定 5 次/秒/台

/** 应急总闸的 SystemConfig 键（spec §5.2）：键不存在 = 开；值为 'false' / '0' / 'off'（不区分大小写）= 关 */
export const SITE_MONITOR_ENABLED_KEY = 'site-monitor:enabled';
/** 总闸读取的进程内缓存窗口：关闸后至多 10 秒生效，快照轮询不必每拍查库 */
export const ENABLED_CACHE_MS = 10_000;

/** 总闸取值解析：只有明确的否定值才算关；缺省、空串、其它任何值都按开（配置写坏了不至于把功能关死） */
export function parseSiteMonitorEnabled(raw: string | null | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

const metaOf = (a: { metadata?: unknown } | null | undefined): Record<string, unknown> | null =>
  (a?.metadata as Record<string, unknown> | null | undefined) ?? null;

/** a 严格晚于 b（两边都得是有效 Date；缺一侧即不成立——没有采购公告的时间基准，变更就不能被证明「更晚」） */
function isNewer(a: unknown, b: unknown): boolean {
  if (!(a instanceof Date) || !(b instanceof Date)) return false;
  const ta = a.getTime();
  const tb = b.getTime();
  return !Number.isNaN(ta) && !Number.isNaN(tb) && ta > tb;
}

/** 变更公告元数据里与 PMI 编码打架的「他项目」行判定（与采购公告链 metaPc 非空且 ≠ PMI 编码才算冲突同尺） */
function isOtherProjectRow(row: { metadata: unknown }, pmCode: string | null | undefined): boolean {
  const pc = metaOf(row)?.projectCode;
  return !!pmCode && typeof pc === 'string' && !!pc && pc !== pmCode;
}

/** 变更登记 changeset（[{ field, label, from, to, stageKey }]）里「开标地点」项的新值；没有该项/形状不对 → undefined */
export function openingLocationChangeTo(changeset: unknown): string | undefined {
  if (!Array.isArray(changeset)) return undefined;
  let found: string | undefined;
  for (const c of changeset) {
    if (!c || typeof c !== 'object') continue;
    const e = c as { field?: unknown; to?: unknown };
    if (e.field === 'openingLocation' && typeof e.to === 'string') found = e.to;
  }
  return found;
}

/** 变更公告候选（新→旧）里，第一条登记记录带开标地点变更的新值；没有 → undefined（采购公告值不被覆盖） */
function pickOpeningLocationChange(candidates: ReadonlyArray<{ id: string }>, changeToByAnnouncement: ReadonlyMap<string, string>): string | undefined {
  for (const c of candidates) {
    const to = changeToByAnnouncement.get(c.id);
    if (typeof to === 'string') return to;
  }
  return undefined;
}

@Injectable()
export class SiteMonitorService {
  private readonly cache = new Map<string, { buffer: Buffer; contentType: string; at: number }>();
  private readonly inflight = new Map<string, Promise<{ buffer: Buffer; contentType: string }>>();
  private enabledCache: { value: boolean; at: number } | null = null;
  private readonly logger = new Logger(SiteMonitorService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 应急总闸（spec §5.2，链接外泄时用）：SystemConfig `site-monitor:enabled` 置关后观看/令牌端点一律失效。
   * 只管观看面（SiteMonitorViewController.resolveChannel 最先判）——管理面不受此闸，事故期间须能继续吊销、改配置。
   * 进程内缓存 ENABLED_CACHE_MS：关闸后至多 10 秒生效，避免 0.2 秒一拍的快照轮询每拍都查库。
   * 查库出错时按「开」处理并只打一条告警——总闸是应急手段，不能因为配置表一时读不到把正常观看也断了。
   */
  async isEnabled(): Promise<boolean> {
    const now = Date.now();
    if (this.enabledCache && now - this.enabledCache.at < ENABLED_CACHE_MS) return this.enabledCache.value;
    let value = true;
    try {
      const row = await this.prisma.systemConfig.findUnique({ where: { key: SITE_MONITOR_ENABLED_KEY } });
      value = parseSiteMonitorEnabled(row?.value);
    } catch (err) {
      this.logger.warn(`应急总闸读取失败，按开启处理：${err instanceof Error ? err.message : err}`);
    }
    this.enabledCache = { value, at: Date.now() };
    return value;
  }

  /** 阶段闸在前、地点闸在后（spec §11.3）：阶段不可看按阶段口径回（NOT_STARTED/ENDED），阶段可看才查地点。
   *  地点判定直接用本次已取到的项目行（select 已带 projectManagementItemId/companyId），不按 id 再查一次——
   *  快照端点每台摄像机 0.2 秒一拍，不多打一次库；阶段与地点读的是同一行。 */
  async getViewState(projectId: string): Promise<ViewStageState> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, name: true, stage: true, projectManagementItemId: true, companyId: true },
    });
    if (!project) return { ok: false, reason: 'NOT_FOUND' };
    if (VIEWABLE_STAGES.has(project.stage)) {
      const atMonitoredLocation = isMonitoredOpeningAddress(await this.resolveProjectOpeningAddress(project));
      if (!atMonitoredLocation) return { ok: false, reason: 'LOCATION' };
      return { ok: true, project };
    }
    return { ok: false, reason: project.stage === 'ARCHIVED' || project.stage === 'ABORTED' ? 'ENDED' : 'NOT_STARTED' };
  }

  /** 地点闸判定链（spec §11.3，2026-12-29）：当前轮采购公告 metadata.openingLocation →（变更公告并入，终审裁定 A）比采购公告新的已发布变更公告
      以其登记记录的开标地点新值为准 →（无公告/字段空）公司默认地点条目。
      公告解析复刻 supplier-portal resolveOwnAnnouncement 口径（PUBLISHED 硬过滤 + PMI 编码并候选 + metadata.projectCode 核对重查）。 */
  async resolveProjectOpeningAddress(project: {
    projectCode: string; projectManagementItemId: string | null; companyId: string | null;
  }): Promise<string | null> {
    const codes = new Set([project.projectCode]);
    // PMI 编码只查一次：并入候选与下面的 metadata.projectCode 复核共用同一行（快照端点每台摄像机 0.2 秒一拍，少打一次库）
    let pmCode: string | null = null;
    if (project.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({ where: { id: project.projectManagementItemId }, select: { projectCode: true } });
      pmCode = pm?.projectCode ?? null;
      if (pmCode) codes.add(pmCode);
    }
    const visibility = { type: 'BID_NOTICE' as const, status: 'PUBLISHED' as const };
    let row = await this.prisma.announcement.findFirst({
      where: { ...visibility, relatedProjectCode: { in: [...codes] } },
      orderBy: { createdAt: 'desc' }, select: { metadata: true, createdAt: true },
    });
    if (row && pmCode) {
      const metaPc = metaOf(row)?.projectCode;
      if (metaPc && metaPc !== pmCode) {
        row = await this.prisma.announcement.findFirst({
          where: { ...visibility, metadata: { path: ['projectCode'], equals: pmCode } },
          orderBy: { createdAt: 'desc' }, select: { metadata: true, createdAt: true },
        });
      }
    }
    let effective: unknown = metaOf(row)?.openingLocation;
    if (row && row.createdAt instanceof Date) {
      // 变更公告并入（终审裁定 A）：没有采购公告的时间基准就不查——变更不能被证明「更晚」
      const bidCreatedAt: Date = row.createdAt;
      const changeRows = await this.prisma.announcement.findMany({
        where: {
          type: 'CHANGE_NOTICE', status: 'PUBLISHED', createdAt: { gt: bidCreatedAt },
          OR: [
            { relatedProjectCode: { in: [...codes] } },
            ...(pmCode ? [{ metadata: { path: ['projectCode'], equals: pmCode } }] : []),
          ],
        },
        orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true, metadata: true },
      });
      const own = changeRows.filter(r => isNewer(r.createdAt, bidCreatedAt) && !isOtherProjectRow(r, pmCode));
      const changedTo = pickOpeningLocationChange(own, await this.changeToByAnnouncement(own));
      if (typeof changedTo === 'string') effective = changedTo;
    }
    if (typeof effective === 'string' && effective.trim()) return effective;
    if (!project.companyId) return null;
    const place = await this.prisma.companyPlace.findFirst({ where: { companyId: project.companyId, isDefault: true }, select: { address: true } });
    return place?.address ?? null;
  }

  /** 变更登记记录：按变更公告 id 取齐，映射 公告 id → 开标地点新值（只留带该项的记录）。候选为空不查库。 */
  private async changeToByAnnouncement(changeRows: ReadonlyArray<{ id: string }>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (changeRows.length === 0) return out;
    const records = await this.prisma.projectChangeRecord.findMany({
      where: { announcementId: { in: changeRows.map(r => r.id) } },
      select: { announcementId: true, changeset: true },
    });
    for (const rec of records) {
      const to = openingLocationChangeTo(rec.changeset);
      if (typeof to === 'string' && rec.announcementId) out.set(rec.announcementId, to);
    }
    return out;
  }

  async isProjectAtMonitoredLocation(projectId: string): Promise<boolean> {
    const bp = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { projectCode: true, projectManagementItemId: true, companyId: true },
    });
    if (!bp) return false;
    const address = await this.resolveProjectOpeningAddress(bp);
    return isMonitoredOpeningAddress(address);
  }

  /** 选择器批量判定（避免逐项目 N+1）：采购公告与变更公告一次取齐（按编码留最新的采购公告；变更行按公告 id 一次取齐登记记录）、
   *  公司默认条目一次取齐，内存计算。与单查链 resolveProjectOpeningAddress 同尺：metadata.projectCode 复核——bid 编码命中的公告若写着
   *  别的项目编号（挂错/串号），改用 PMI 编码命中的那一行；PMI 编码下没有公告则回退公司默认条目（零额外查询，行已在内存）；
   *  变更公告并入（终审裁定 A）——比选中的采购公告新的已发布变更公告，取最新一条带开标地点变更的登记记录新值覆盖采购公告值。 */
  async monitorableForProjects(
    projects: Array<{ id: string; projectCode: string; projectManagementItemId: string | null; companyId: string | null }>,
  ): Promise<Map<string, boolean>> {
    if (projects.length === 0) return new Map(); // 空输入短路：不查库
    const codes = new Set<string>();
    const pmIds = new Set<string>();
    for (const p of projects) {
      codes.add(p.projectCode);
      if (p.projectManagementItemId) pmIds.add(p.projectManagementItemId);
    }
    const pmRows = pmIds.size
      ? await this.prisma.projectManagementItem.findMany({ where: { id: { in: [...pmIds] } }, select: { id: true, projectCode: true } })
      : [];
    const pmCodeById = new Map(pmRows.map(r => [r.id, r.projectCode]));
    for (const c of pmCodeById.values()) if (c) codes.add(c); // PMI.projectCode 可空：空值不是候选编号（与单项目链 if (pm?.projectCode) 同尺）

    // 采购公告与变更公告一次取齐（终审裁定 A：比采购公告新的已发布变更公告以其登记记录的开标地点新值为准），按 type 分流
    const announcements = await this.prisma.announcement.findMany({
      where: { type: { in: ['BID_NOTICE', 'CHANGE_NOTICE'] }, status: 'PUBLISHED', relatedProjectCode: { in: [...codes] } },
      orderBy: { createdAt: 'desc' }, select: { id: true, type: true, createdAt: true, relatedProjectCode: true, metadata: true },
    });
    const latestByCode = new Map<string, { createdAt: unknown; metadata: Record<string, unknown> | null }>();
    const changeRows: Array<{ id: string; createdAt: unknown; relatedProjectCode: string; metadata: Record<string, unknown> | null }> = [];
    for (const a of announcements) {
      const code = a.relatedProjectCode;
      if (code === null) continue; // 列可空；已按 relatedProjectCode in 过滤，运行时到不了这里
      if (a.type === 'CHANGE_NOTICE') {
        changeRows.push({ id: a.id, createdAt: a.createdAt, relatedProjectCode: code, metadata: metaOf(a) }); // 查询只取两类，非变更即采购
        continue;
      }
      if (!latestByCode.has(code)) latestByCode.set(code, { createdAt: a.createdAt, metadata: metaOf(a) });
    }
    const changeToByAnnouncement = await this.changeToByAnnouncement(changeRows);
    const companyIds = [...new Set(projects.map(p => p.companyId).filter((c): c is string => !!c))];
    const defaultPlaces = companyIds.length
      ? await this.prisma.companyPlace.findMany({ where: { companyId: { in: companyIds }, isDefault: true }, select: { companyId: true, address: true } })
      : [];
    const defaultByCompany = new Map<string, string>();
    for (const d of defaultPlaces) if (!defaultByCompany.has(d.companyId)) defaultByCompany.set(d.companyId, d.address);

    const result = new Map<string, boolean>();
    for (const p of projects) {
      const pmCode = p.projectManagementItemId ? pmCodeById.get(p.projectManagementItemId) : undefined;
      const byBid = latestByCode.get(p.projectCode) ?? null;
      const byPmi = pmCode ? latestByCode.get(pmCode) ?? null : null;
      // 复核口径同单查链：bid 编码行的 metadata.projectCode 非空且 ≠ PMI 编码才算冲突 → 改用 PMI 编码行
      // （没有则 null → 回退公司默认条目）；不冲突、或 bid 编码下本就没有公告（生产常态：公告挂 PMI 编码）→ bid 行优先、其次 PMI 行
      const metaPc = byBid?.metadata?.projectCode;
      const bidRow = !pmCode
        ? byBid
        : byBid && metaPc && metaPc !== pmCode ? byPmi : byBid ?? byPmi;
      let effective: unknown = bidRow?.metadata?.openingLocation;
      if (bidRow) {
        // 变更公告并入（与单查链同尺）：本项目候选编号下的变更行、严格晚于选中的采购公告、metadata.projectCode 不指向他项目，新→旧取第一条带开标地点变更的
        const ownCodes = new Set([p.projectCode, ...(pmCode ? [pmCode] : [])]);
        const own = changeRows.filter(r => ownCodes.has(r.relatedProjectCode) && isNewer(r.createdAt, bidRow.createdAt) && !isOtherProjectRow(r, pmCode));
        const changedTo = pickOpeningLocationChange(own, changeToByAnnouncement);
        if (typeof changedTo === 'string') effective = changedTo;
      }
      const address = typeof effective === 'string' && effective.trim()
        ? effective
        : (p.companyId ? defaultByCompany.get(p.companyId) ?? null : null);
      result.set(p.id, isMonitoredOpeningAddress(address));
    }
    return result;
  }

  async listCamerasForView() {
    return this.prisma.monitorCamera.findMany({
      where: { enabled: true },
      select: { id: true, name: true, sortOrder: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async getSnapshot(cameraId: string, quality: 'sub' | 'main'): Promise<{ buffer: Buffer; contentType: string }> {
    const key = `${cameraId}:${quality}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < SNAPSHOT_CACHE_MS) return { buffer: hit.buffer, contentType: hit.contentType };
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetchSnapshot(cameraId, quality).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    const result = await pending;
    this.cache.set(key, { ...result, at: Date.now() });
    return result;
  }

  private async fetchSnapshot(cameraId: string, quality: 'sub' | 'main') {
    const camera = await this.prisma.monitorCamera.findUnique({ where: { id: cameraId } });
    if (!camera || !camera.enabled) throw new ServiceUnavailableException('画面暂不可用');
    const channel = quality === 'main' ? camera.channelMain : camera.channelSub;
    try {
      const res = await digestHttpGet(
        `http://${camera.host}/ISAPI/Streaming/channels/${channel}/picture`,
        camera.username,
        openPii(camera.passwordEnc) ?? '',
        { timeoutMs: 5000 },
      );
      if (res.status !== 200 || !res.contentType.startsWith('image/')) throw new Error('bad response');
      return { buffer: res.body, contentType: res.contentType.split(';')[0] };
    } catch {
      throw new ServiceUnavailableException('画面暂不可用');
    }
  }
}
