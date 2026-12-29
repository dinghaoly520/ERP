import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { digestHttpGet } from './digest-http.util';
import { openPii } from '../common/crypto/sm-field-crypto';

/** 阶段闸单源：只有开标中/评标中可看现场画面（spec §5.1——服务端每次实时核验，流标立即断流） */
export const VIEWABLE_STAGES: ReadonlySet<string> = new Set(['OPENING', 'EVALUATING']);

export type ViewStageState =
  | { ok: true; project: { id: string; projectCode: string; name: string; stage: string } }
  | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' };

const SNAPSHOT_CACHE_MS = 1000;

/** 应急总闸的 SystemConfig 键（spec §5.2）：键不存在 = 开；值为 'false' / '0' / 'off'（不区分大小写）= 关 */
export const SITE_MONITOR_ENABLED_KEY = 'site-monitor:enabled';
/** 总闸读取的进程内缓存窗口：关闸后至多 10 秒生效，快照轮询不必每拍查库 */
export const ENABLED_CACHE_MS = 10_000;

/** 总闸取值解析：只有明确的否定值才算关；缺省、空串、其它任何值都按开（配置写坏了不至于把功能关死） */
export function parseSiteMonitorEnabled(raw: string | null | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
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
   * 进程内缓存 ENABLED_CACHE_MS：关闸后至多 10 秒生效，避免 2 秒一拍的快照轮询每拍都查库。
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

  async getViewState(projectId: string): Promise<ViewStageState> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, name: true, stage: true },
    });
    if (!project) return { ok: false, reason: 'NOT_FOUND' };
    if (VIEWABLE_STAGES.has(project.stage)) return { ok: true, project };
    return { ok: false, reason: project.stage === 'ARCHIVED' || project.stage === 'ABORTED' ? 'ENDED' : 'NOT_STARTED' };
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
