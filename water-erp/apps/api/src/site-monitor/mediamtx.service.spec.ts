import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { MediamtxService } from './mediamtx.service';
import { sealPii } from '../common/crypto/sm-field-crypto';

/** Map 内存版 ioredis 子集——只实现 MediamtxService 实际调用的面（get/set(EX)/sadd/srem/expire/smembers/del/exists） */
class FakeRedis {
  store = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  /** set(..., 'EX', n) 调用日志：[key, ttlSeconds][] */
  setLog: [string, number][] = [];

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  /** ioredis: set(key, value, 'EX', seconds) */
  async set(key: string, value: string, ...rest: unknown[]): Promise<'OK'> {
    const exIdx = rest.indexOf('EX');
    if (exIdx >= 0) {
      const ttl = Number(rest[exIdx + 1]);
      this.setLog.push([key, ttl]);
    }
    this.store.set(key, value);
    return 'OK';
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    const s = this.sets.get(key) ?? new Set<string>();
    members.forEach(m => s.add(m));
    this.sets.set(key, s);
    return members.length;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const s = this.sets.get(key);
    if (!s) return 0;
    let n = 0;
    for (const m of members) if (s.delete(m)) n += 1;
    return n;
  }

  async expire(key: string, _seconds: number): Promise<number> {
    return this.store.has(key) || this.sets.has(key) ? 1 : 0;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) {
      if (this.store.delete(k)) n += 1;
      if (this.sets.delete(k)) n += 1;
    }
    return n;
  }

  async exists(key: string): Promise<number> {
    return this.store.has(key) || this.sets.has(key) ? 1 : 0;
  }
}

/** 摄像机口令落库形态 = sm1: 密封串（openPii 对不合规前缀直接抛错），用同模块 sealPii 现封一个 */
const SEALED_PASSWORD = sealPii('camera-secret')!;
const CAMERA = {
  id: 'c1', name: '开标室主机位', host: '10.20.194.43', username: 'admin',
  passwordEnc: SEALED_PASSWORD, channelMain: 101, channelSub: 102, enabled: true, sortOrder: 0,
};

function makePrisma(over: Record<string, unknown> = {}) {
  return { monitorCamera: { findUnique: jest.fn().mockResolvedValue(CAMERA) }, ...over };
}

const jsonRes = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

const originalFetch = global.fetch;
const ENV_API = 'MEDIAMTX_API_URL';
const ENV_WHEP = 'MEDIAMTX_WHEP_ORIGIN';
const savedEnv: Record<string, string | undefined> = {};
savedEnv[ENV_API] = process.env[ENV_API];
savedEnv[ENV_WHEP] = process.env[ENV_WHEP];

const EXPIRES_AT = () => new Date(Date.now() + 3600_000);

describe('MediamtxService', () => {
  let fetchMock: jest.Mock;
  let redis: FakeRedis;

  beforeAll(() => { Logger.overrideLogger(false); });
  beforeEach(() => {
    process.env[ENV_API] = 'http://127.0.0.1:9997';
    process.env[ENV_WHEP] = 'http://localhost:8889';
    fetchMock = jest.fn().mockResolvedValue(jsonRes(200, { status: 'ok' }));
    global.fetch = fetchMock as unknown as typeof fetch;
    redis = new FakeRedis();
  });
  afterEach(() => {
    global.fetch = originalFetch;
    for (const k of [ENV_API, ENV_WHEP]) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  const makeService = (prismaOver: Record<string, unknown> = {}) =>
    new MediamtxService(makePrisma(prismaOver) as any, redis as unknown as Redis);

  it('开关：两个环境变量都设才启用，缺一或空串即禁用', () => {
    const svc = makeService();
    expect(svc.isEnabled()).toBe(true);
    delete process.env[ENV_WHEP];
    expect(svc.isEnabled()).toBe(false);
    process.env[ENV_WHEP] = 'http://localhost:8889';
    delete process.env[ENV_API];
    expect(svc.isEnabled()).toBe(false);
    process.env[ENV_API] = '   ';
    process.env[ENV_WHEP] = 'http://localhost:8889';
    expect(svc.isEnabled()).toBe(false);
  });

  it('注册：流名 sm-+24 位随机、经管理 API 落源（按需拉流）、Redis 按到期时刻登记、拼出 whep 地址', async () => {
    const svc = makeService();
    const key = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    expect(key).toMatch(/^sm-[A-Za-z0-9_-]{24}$/);

    // 桥上注册调用形状（本机 mediamtx v1.23 实测动词：POST /v3/config/paths/add/{name}）
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://127.0.0.1:9997/v3/config/paths/add/${key}`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.sourceOnDemand).toBe(true);
    // 源=子码流 RTSP：含摄像机地址与子码流通道；凭据段只验非空（口令明文不进断言）
    expect(body.source).toMatch(/^rtsp:\/\/[^:@/]+:[^:@/]+@10\.20\.194\.43:554\/Streaming\/Channels\/102$/);

    // Redis 登记：流名键值 {tokenId,cameraId}、TTL=至到期；令牌集合收录
    const [k, ttl] = redis.setLog[0];
    expect(k).toBe(`site-monitor:stream:${key}`);
    expect(JSON.parse(redis.store.get(k)!)).toEqual({ tokenId: 't1', cameraId: 'c1' });
    expect(ttl).toBeGreaterThan(3590);
    expect(ttl).toBeLessThanOrEqual(3600);
    expect(redis.sets.get('site-monitor:stream-keys:t1')).toEqual(new Set([key]));

    expect(svc.whepUrl(key!)).toBe(`http://localhost:8889/${key}/whep`);
  });

  it('whep 地址：来源尾斜杠容忍，不出现双斜杠', async () => {
    process.env[ENV_WHEP] = 'http://localhost:8889/';
    const svc = makeService();
    expect(svc.whepUrl('sm-abc')).toBe('http://localhost:8889/sm-abc/whep');
  });

  it('幂等复用：同令牌同摄像机复用同一流名（桥上同名已存在视为就绪，不换名）', async () => {
    const svc = makeService();
    const first = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    // 第二次：桥上同名 → 400 already exists（本机实测），仍回同名
    fetchMock.mockResolvedValueOnce(jsonRes(400, { status: 'error', error: 'path already exists' }));
    const second = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    expect(second).toBe(first);
    const [url2] = fetchMock.mock.calls[1];
    expect(url2).toBe(`http://127.0.0.1:9997/v3/config/paths/add/${first}`);
    // 摄像机不同 → 新流名
    const other = await svc.ensureStreamKey('t1', 'c2', EXPIRES_AT());
    expect(other).not.toBe(first);
  });

  it('桥失败回退：fetch 抛错或桥回非 2xx 时回 null 不上抛、不落 Redis', async () => {
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'));
    const svc = makeService();
    expect(await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT())).toBeNull();
    expect(redis.setLog).toHaveLength(0);

    fetchMock.mockResolvedValueOnce(jsonRes(500, { status: 'error', error: 'internal' }));
    expect(await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT())).toBeNull();
    expect(redis.setLog).toHaveLength(0);
    expect(redis.sets.size).toBe(0);
  });

  it('登记失败回退：Redis 写失败时删桥上已注册路径并回 null', async () => {
    const broken = new FakeRedis();
    broken.set = jest.fn().mockRejectedValue(new Error('redis down'));
    const svc = new MediamtxService(makePrisma() as any, broken as unknown as Redis);
    expect(await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT())).toBeNull();
    // 第一次=add（成功）、第二次=回滚删桥上路径
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/v3\/config\/paths\/delete\/sm-[A-Za-z0-9_-]{24}$/);
  });

  it('禁用/过期：未启用或到期时刻已过 → 回 null 且不碰桥与 Redis', async () => {
    delete process.env[ENV_WHEP];
    const svc = makeService();
    expect(await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    process.env[ENV_WHEP] = 'http://localhost:8889';
    expect(await svc.ensureStreamKey('t1', 'c1', new Date(Date.now() - 1000))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redis.setLog).toHaveLength(0);

    // 摄像机不存在/停用同样回 null（无源可注册）
    const svc2 = makeService({ monitorCamera: { findUnique: jest.fn().mockResolvedValue(null) } });
    expect(await svc2.ensureStreamKey('t1', 'nope', EXPIRES_AT())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deleteByToken：逐个删桥上路径与 Redis 登记，末了清集合；桥 404/不可达也照清 Redis 且不上抛', async () => {
    const svc = makeService();
    const k1 = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    const k2 = await svc.ensureStreamKey('t1', 'c2', EXPIRES_AT());
    expect(k1).toBeTruthy();
    expect(k2).toBeTruthy();

    // 两个路径：一个桥上已不在（404）、一个桥不可达（reject）——都不该抛
    fetchMock
      .mockResolvedValueOnce(jsonRes(404, { status: 'error', error: 'path not found' }))
      .mockRejectedValueOnce(new Error('bridge down'));
    await expect(svc.deleteByToken('t1')).resolves.toBeUndefined();

    const deletedUrls = fetchMock.mock.calls.filter(c => c[1]?.method === 'DELETE').map(c => c[0]);
    expect(deletedUrls).toEqual(
      expect.arrayContaining([
        `http://127.0.0.1:9997/v3/config/paths/delete/${k1}`,
        `http://127.0.0.1:9997/v3/config/paths/delete/${k2}`,
      ]),
    );
    // Redis 全清：流名键与令牌集合
    expect(redis.store.has(`site-monitor:stream:${k1}`)).toBe(false);
    expect(redis.store.has(`site-monitor:stream:${k2}`)).toBe(false);
    expect(redis.sets.has('site-monitor:stream-keys:t1')).toBe(false);
  });

  it('deleteByToken：桥禁用（env 未设）时整体跳过——不发删请求、不动 Redis', async () => {
    const svc = makeService();
    const key = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    expect(key).toBeTruthy();
    delete process.env[ENV_WHEP];
    fetchMock.mockClear();
    await expect(svc.deleteByToken('t1')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    // 登记 untouched（禁用=只读静默；再启用后仍可正常收口）
    expect(redis.store.has(`site-monitor:stream:${key}`)).toBe(true);
    expect(redis.sets.has('site-monitor:stream-keys:t1')).toBe(true);
  });

  it('reconcileStale：删除无主 sm-* 路径，保留有主的与非 sm- 前缀路径', async () => {
    const svc = makeService();
    // 有主流名：Redis 里已登记
    const live = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    fetchMock.mockClear();

    fetchMock.mockResolvedValue(jsonRes(200, { status: 'ok' })); // 孤儿的删除都回成功
    fetchMock.mockResolvedValueOnce(jsonRes(200, {
      itemCount: 4, pageCount: 1,
      items: [
        { name: 'cam1' },
        { name: 'sm-orphan' },
        { name: live! },
        { name: 'sm-nohost' },
      ],
    }));
    await svc.reconcileStale();

    const deleteUrls = fetchMock.mock.calls.filter(c => c[1]?.method === 'DELETE').map(c => c[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:9997/v3/config/paths/list?itemsPerPage=100&page=0');
    expect(deleteUrls).toEqual([
      'http://127.0.0.1:9997/v3/config/paths/delete/sm-orphan',
      'http://127.0.0.1:9997/v3/config/paths/delete/sm-nohost',
    ]);
    // 有主路径（live）与非 sm- 路径（cam1）不动
  });

  it('reconcileStale：分页 0 起多页取齐——跨页的孤儿都删、无重复无遗漏', async () => {
    const svc = makeService();
    const live = await svc.ensureStreamKey('t1', 'c1', EXPIRES_AT());
    fetchMock.mockClear();

    // 本机 mediamtx v1.23 实测：页码 0 起（itemsPerPage=2 时 page=0→前两台、page=1→第三台、越界页回空）。
    // 这里按 pageCount=2 模拟两页：第 0 页 [cam1, sm-a]、第 1 页 [sm-b, live]——sm-a/sm-b 均无主，live 有主。
    fetchMock.mockResolvedValue(jsonRes(200, { status: 'ok' })); // 孤儿的删除都回成功
    fetchMock
      .mockResolvedValueOnce(jsonRes(200, {
        itemCount: 4, pageCount: 2,
        items: [{ name: 'cam1' }, { name: 'sm-a' }],
      }))
      .mockResolvedValueOnce(jsonRes(200, {
        itemCount: 4, pageCount: 2,
        items: [{ name: 'sm-b' }, { name: live! }],
      }));
    await svc.reconcileStale();

    const listUrls = fetchMock.mock.calls.filter(c => c[1]?.method !== 'DELETE').map(c => c[0]);
    expect(listUrls).toEqual([
      'http://127.0.0.1:9997/v3/config/paths/list?itemsPerPage=100&page=0',
      'http://127.0.0.1:9997/v3/config/paths/list?itemsPerPage=100&page=1',
    ]);
    const deleteUrls = fetchMock.mock.calls.filter(c => c[1]?.method === 'DELETE').map(c => c[0]);
    expect(deleteUrls).toEqual([
      'http://127.0.0.1:9997/v3/config/paths/delete/sm-a',
      'http://127.0.0.1:9997/v3/config/paths/delete/sm-b',
    ]);
  });

  it('reconcileStale：桥清单读不到（桥不可达/非 2xx）时跳过本次、不抛', async () => {
    const svc = makeService();
    fetchMock.mockRejectedValueOnce(new Error('bridge down'));
    await expect(svc.reconcileStale()).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(jsonRes(500, { status: 'error', error: 'x' }));
    await expect(svc.reconcileStale()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
