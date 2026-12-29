import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { digestHttpGet } from './digest-http.util';
import { openPii } from '../common/crypto/sm-field-crypto';

/** 阶段闸单源：只有开标中/评标中可看现场画面（spec §5.1——服务端每次实时核验，流标立即断流） */
export const VIEWABLE_STAGES: ReadonlySet<string> = new Set(['OPENING', 'EVALUATING']);

export type ViewStageState =
  | { ok: true; project: { id: string; projectCode: string; name: string; stage: string } }
  | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' };

const SNAPSHOT_CACHE_MS = 1000;

@Injectable()
export class SiteMonitorService {
  private readonly cache = new Map<string, { buffer: Buffer; contentType: string; at: number }>();
  private readonly inflight = new Map<string, Promise<{ buffer: Buffer; contentType: string }>>();

  constructor(private readonly prisma: PrismaService) {}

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
