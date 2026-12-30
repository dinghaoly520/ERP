import * as crypto from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { openPii } from '../common/crypto/sm-field-crypto';

/**
 * mediamtx 桥服务（spec §12，2026-12-30）：三闸全过后在 mediamtx 上注册随机名临时路径，
 * 该流名即浏览器播放的能力凭证（WHEP 直连，`<origin>/<key>/whep`）。
 * 摄像机凭据解密后只写进 mediamtx 配置（本机内存），任何日志/响应不得出现。
 *
 * 管理 API 动词按本机 mediamtx v1.23 实测（2026-12-30，:9997）：
 *   GET    /v3/config/paths/list?itemsPerPage=&page=   → { itemCount, pageCount, items:[{name,…}] }（页码 0 起）
 *   POST   /v3/config/paths/add/{name}                 body { source, sourceOnDemand } → 200；同名已存在 400 "path already exists"
 *   DELETE /v3/config/paths/delete/{name}              → 200；已不在 404 "path not found"
 *
 * Redis 登记（凭据不落 Redis）：
 *   site-monitor:stream:<key>          → JSON {tokenId, cameraId}，TTL=至令牌/通道到期时刻
 *   site-monitor:stream-keys:<tokenId> → SET<流名>（吊销时按令牌收口删除）
 *
 * 环境开关：MEDIAMTX_API_URL 与 MEDIAMTX_WHEP_ORIGIN 两者任一未设 = 桥禁用
 * （view 不下发 whepUrl、前端回退快照；e2e/CI 恒为此态）。
 */
const STREAM_KEY_PREFIX = 'site-monitor:stream:';
const TOKEN_SET_PREFIX = 'site-monitor:stream-keys:';
const STREAM_NAME_PREFIX = 'sm-';
const DEFAULT_API_URL = 'http://127.0.0.1:9997';
const RECONCILE_THROTTLE_MS = 60_000;
const MEDIAMTX_TIMEOUT_MS = 5_000;
const LIST_PAGE_SIZE = 100;

type AddPathResult = 'ok' | 'exists' | 'failed';

const envValue = (raw: string | undefined): string | null => {
  const v = (raw ?? '').trim();
  return v ? v : null;
};

/** 随机流名：sm- + 24 字符（base64url 18 字节，不可猜——这就是播放凭证本体） */
function newStreamName(): string {
  return STREAM_NAME_PREFIX + crypto.randomBytes(18).toString('base64url');
}

@Injectable()
export class MediamtxService {
  private readonly logger = new Logger(MediamtxService.name);
  /** 上次回收时刻（进程启动时刻起算，首次注册 60 秒后才顺带回收） */
  private lastReconcileAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    // 与 auth/expert-pairing.registry.ts 同款：@Global RedisModule 提供 'REDIS_CLIENT'，Optional 仅防测试直构
    @Optional() @Inject('REDIS_CLIENT') private readonly redis?: Redis,
  ) {}

  /** 两个环境变量都设才启用（缺省禁用——快照回退态） */
  isEnabled(): boolean {
    return !!envValue(process.env.MEDIAMTX_API_URL) && !!envValue(process.env.MEDIAMTX_WHEP_ORIGIN);
  }

  /** 浏览器 WHEP 地址（origin 尾斜杠容忍） */
  whepUrl(key: string): string {
    const origin = (process.env.MEDIAMTX_WHEP_ORIGIN ?? '').trim().replace(/\/+$/, '');
    return `${origin}/${key}/whep`;
  }

  /**
   * 取（或复用）某观看通道的临时流名。失败回 null——调用方据此不下发 whepUrl，前端自然回退快照。
   * 同 (tokenId, cameraId) 幂等复用同一流名；复用时仍在桥上补注册一遍（mediamtx 重启丢路径自愈，
   * 桥上同名已存在按就绪处理）。桥注册在前、Redis 登记在后：中途崩溃只可能留下无主桥路径，
   * 由 reconcileStale 在 60 秒内收敛。
   */
  async ensureStreamKey(tokenId: string, cameraId: string, expiresAt: Date): Promise<string | null> {
    if (!this.isEnabled()) return null;
    const ttlMs = expiresAt.getTime() - Date.now();
    if (ttlMs <= 0) return null; // 到期时刻已过：无登记意义
    const key = (await this.findExistingKey(tokenId, cameraId)) ?? newStreamName();
    let ensured: AddPathResult;
    try {
      ensured = await this.addPath(key, cameraId);
    } catch (err) {
      this.logger.warn(`监控桥暂不可用，本次回退快照：${err instanceof Error ? err.message : err}`);
      return null;
    }
    if (ensured === 'failed') return null;
    try {
      await this.registerInRedis(key, tokenId, cameraId, ttlMs);
    } catch (err) {
      this.logger.warn(`临时流名登记失败，回滚桥上路径 ${key}：${err instanceof Error ? err.message : err}`);
      await this.deletePath(key).catch(() => undefined);
      return null;
    }
    this.maybeReconcile();
    return key;
  }

  /** 吊销收口：删本令牌全部桥上路径与 Redis 登记。桥侧失败不阻塞吊销（Redis 已清，桥路径由回收兜底删除）。
   *  桥禁用（env 未设）时整体跳过——不给缺省地址发删请求。 */
  async deleteByToken(tokenId: string): Promise<void> {
    if (!this.isEnabled() || !this.redis) return;
    const setKey = TOKEN_SET_PREFIX + tokenId;
    let members: string[] = [];
    try {
      members = await this.redis.smembers(setKey);
    } catch {
      members = [];
    }
    for (const key of members) {
      await this.deletePath(key).catch(() => undefined); // 404=已不在；不可达=回收兜底
      await this.redis.del(STREAM_KEY_PREFIX + key).catch(() => undefined);
      await this.redis.srem(setKey, key).catch(() => undefined);
    }
    await this.redis.del(setKey).catch(() => undefined);
  }

  /**
   * 回收无主路径：列桥上全部 sm-* 路径，Redis 里没有登记键的删除（API 重启后收敛、吊销漏删兜底）。
   * 非 sm- 前缀路径（部署期静态配置）永不触碰；桥清单读不到时跳过本次；Redis 判定出错按「有主」处理（宁可不删）。
   */
  async reconcileStale(): Promise<void> {
    if (!this.isEnabled() || !this.redis) return;
    let names: string[];
    try {
      names = await this.listStreamPathNames();
    } catch (err) {
      this.logger.warn(`监控桥路径清单读取失败，本次回收跳过：${err instanceof Error ? err.message : err}`);
      return;
    }
    for (const name of names) {
      let owned = true;
      try {
        owned = (await this.redis.exists(STREAM_KEY_PREFIX + name)) === 1;
      } catch {
        owned = true;
      }
      if (!owned) await this.deletePath(name).catch(() => undefined);
    }
  }

  /** 同 (tokenId,cameraId) 已有流名则复用（顺带惰性摘除集合里已过期的成员）；无 Redis 视为新发 */
  private async findExistingKey(tokenId: string, cameraId: string): Promise<string | null> {
    if (!this.redis) return null;
    const setKey = TOKEN_SET_PREFIX + tokenId;
    const members = await this.redis.smembers(setKey).catch(() => [] as string[]);
    for (const key of members) {
      const raw = await this.redis.get(STREAM_KEY_PREFIX + key).catch(() => null);
      if (!raw) {
        await this.redis.srem(setKey, key).catch(() => undefined); // 流名键已过期，成员残留
        continue;
      }
      try {
        const v = JSON.parse(raw) as { tokenId?: unknown; cameraId?: unknown };
        if (v.tokenId === tokenId && v.cameraId === cameraId) return key;
      } catch {
        // 值形状异常：按无主处理，等 TTL 自然过期
      }
    }
    return null;
  }

  /** 在桥上注册路径（源=该摄像机子码流 RTSP，凭据从库解密拼入——只进桥配置） */
  private async addPath(key: string, cameraId: string): Promise<AddPathResult> {
    const camera = await this.prisma.monitorCamera.findUnique({ where: { id: cameraId } });
    if (!camera || !camera.enabled) return 'failed';
    const password = openPii(camera.passwordEnc);
    if (!password) return 'failed';
    const source = `rtsp://${encodeURIComponent(camera.username)}:${encodeURIComponent(password)}@${camera.host}:554/Streaming/Channels/${camera.channelSub}`;
    const res = await this.mtxFetch(`/v3/config/paths/add/${encodeURIComponent(key)}`, {
      method: 'POST',
      body: JSON.stringify({ source, sourceOnDemand: true }),
    });
    if (res.ok) return 'ok';
    const errText = await res.text().catch(() => '');
    if (res.status === 400 && errText.includes('already exists')) return 'exists'; // 复用自愈：同名已在=就绪
    this.logger.warn(`注册临时流名失败（${res.status}）：${key}`);
    return 'failed';
  }

  private async deletePath(key: string): Promise<boolean> {
    const res = await this.mtxFetch(`/v3/config/paths/delete/${encodeURIComponent(key)}`, { method: 'DELETE' });
    if (res.ok) return true;
    if (res.status === 404) return false; // 已不在（幂等）
    this.logger.warn(`删除临时流名失败（${res.status}）：${key}`);
    return false;
  }

  /** 列桥上全部 sm- 前缀路径名（分页取齐）。页码 0 起（本机 mediamtx v1.23 实测 2026-12-30：
   *  itemsPerPage=2 时 page=0→[cam1,cam2]、page=1→[cam3]、page=2→[]；越界页回空不报错）。 */
  private async listStreamPathNames(): Promise<string[]> {
    const names: string[] = [];
    let page = 0;
    for (;;) {
      const res = await this.mtxFetch(`/v3/config/paths/list?itemsPerPage=${LIST_PAGE_SIZE}&page=${page}`);
      if (!res.ok) throw new Error(`桥回状态 ${res.status}`);
      const body = (await res.json()) as { pageCount?: number; items?: Array<{ name?: unknown }> };
      const items = body.items ?? [];
      for (const it of items) if (typeof it.name === 'string' && it.name.startsWith(STREAM_NAME_PREFIX)) names.push(it.name);
      const pages = typeof body.pageCount === 'number' && body.pageCount > 0 ? body.pageCount : 1; // itemCount=0 时 pageCount 可能为 0
      if (page + 1 >= pages || items.length === 0) break;
      page += 1;
    }
    return names;
  }

  private async registerInRedis(key: string, tokenId: string, cameraId: string, ttlMs: number): Promise<void> {
    if (!this.redis) throw new Error('Redis 不可用'); // copy-lint-allow: 该异常只在 ensureStreamKey 内被捕获、进服务端日志，不出任何用户面
    const ttl = Math.max(1, Math.ceil(ttlMs / 1000));
    await this.redis.set(STREAM_KEY_PREFIX + key, JSON.stringify({ tokenId, cameraId }), 'EX', ttl);
    await this.redis.sadd(TOKEN_SET_PREFIX + tokenId, key);
    await this.redis.expire(TOKEN_SET_PREFIX + tokenId, ttl);
  }

  /** 注册成功后顺带回收（节流 ≥60 秒一次；不阻塞主流程） */
  private maybeReconcile(): void {
    const now = Date.now();
    if (now - this.lastReconcileAt < RECONCILE_THROTTLE_MS) return;
    this.lastReconcileAt = now;
    void this.reconcileStale().catch(() => undefined);
  }

  private async mtxFetch(path: string, init?: RequestInit): Promise<Response> {
    const base = (envValue(process.env.MEDIAMTX_API_URL) ?? DEFAULT_API_URL).replace(/\/+$/, '');
    return fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(MEDIAMTX_TIMEOUT_MS),
    });
  }
}
