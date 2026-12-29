import { ENABLED_CACHE_MS, parseSiteMonitorEnabled, SITE_MONITOR_ENABLED_KEY, SiteMonitorService } from './site-monitor.service';
import * as digestUtil from './digest-http.util';
import { sealPii } from '../common/crypto/sm-field-crypto';

/** 最小 prisma 桩：本服务只用到 bidProject.findUnique / monitorCamera.findUnique / monitorCamera.findMany / systemConfig.findUnique */
function makePrisma(over: Record<string, unknown> = {}) {
  return {
    bidProject: { findUnique: jest.fn() },
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    systemConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    ...over,
  };
}

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '测试项目', stage: 'OPENING' };

/** 摄像机口令落库形态 = sm1: 密封串（openPii 对不合规前缀直接抛错，占位串会让快照恒 503），故用同模块 sealPii 现封一个 */
const SEALED_PASSWORD = sealPii('camera-secret')!;

describe('SiteMonitorService', () => {
  let digestSpy: jest.SpyInstance;

  beforeEach(() => { digestSpy = jest.spyOn(digestUtil, 'digestHttpGet'); });
  afterEach(() => { jest.restoreAllMocks(); });

  it('阶段闸：OPENING/EVALUATING 放行，其余按 NOT_STARTED/ENDED/NOT_FOUND 归类', async () => {
    const svc = new SiteMonitorService(makePrisma({
      bidProject: { findUnique: jest.fn()
        .mockResolvedValueOnce(OPENING)
        .mockResolvedValueOnce({ ...OPENING, stage: 'EVALUATING' })
        .mockResolvedValueOnce({ ...OPENING, stage: 'SUBMIT' })
        .mockResolvedValueOnce({ ...OPENING, stage: 'ARCHIVED' })
        .mockResolvedValueOnce(null) },
    }) as any);
    expect((await svc.getViewState('p1')).ok).toBe(true);
    expect((await svc.getViewState('p1')).ok).toBe(true);
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'NOT_STARTED' });
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'ENDED' });
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'NOT_FOUND' });
  });

  it('快照：sub 通道走 channelSub，成功返回且 1 秒内第二次命中缓存（只抓一次）', async () => {
    jest.useFakeTimers();
    digestSpy.mockResolvedValue({ status: 200, contentType: 'image/jpeg', body: Buffer.from([1]) });
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: '10.20.194.43', username: 'admin', passwordEnc: SEALED_PASSWORD, channelMain: 101, channelSub: 102, enabled: true }), findMany: jest.fn() },
    }) as any);
    const first = await svc.getSnapshot('c1', 'sub');
    expect(first.buffer.equals(Buffer.from([1]))).toBe(true);
    await svc.getSnapshot('c1', 'sub');
    expect(digestSpy).toHaveBeenCalledTimes(1);
    expect(digestSpy.mock.calls[0][0]).toBe('http://10.20.194.43/ISAPI/Streaming/channels/102/picture');
    jest.useRealTimers();
  });

  it('快照：fetch 抛错/非 200/非图片一律 503 画面暂不可用', async () => {
    digestSpy.mockRejectedValueOnce(new Error('timeout'));
    digestSpy.mockResolvedValueOnce({ status: 404, contentType: 'text/html', body: Buffer.alloc(0) });
    digestSpy.mockResolvedValueOnce({ status: 200, contentType: 'application/json', body: Buffer.alloc(0) });
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: 'h', username: 'u', passwordEnc: SEALED_PASSWORD, channelSub: 102, channelMain: 101, enabled: true }), findMany: jest.fn() },
    }) as any);
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
  });

  it('并发去重：同键两个在飞请求只抓一次摄像机', async () => {
    let resolveFetch: ((v: any) => void) | undefined;
    digestSpy.mockImplementation(() => new Promise(r => { resolveFetch = r; }));
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: 'h', username: 'u', passwordEnc: SEALED_PASSWORD, channelSub: 102, channelMain: 101, enabled: true }), findMany: jest.fn() },
    }) as any);
    const a = svc.getSnapshot('c1', 'sub');
    const b = svc.getSnapshot('c1', 'sub');
    // fetchSnapshot 先 await 摄像机查询才调 digestHttpGet：让微任务落地、抓图真正进入在飞后 resolveFetch 才被赋值
    while (!resolveFetch) await Promise.resolve();
    resolveFetch!({ status: 200, contentType: 'image/jpeg', body: Buffer.from([7]) });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.buffer.equals(rb.buffer)).toBe(true);
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });

  describe('应急总闸 isEnabled（spec §5.2）', () => {
    it('取值解析：键不存在/其它任何值 = 开；只有 false / 0 / off（不区分大小写、容忍首尾空白）= 关', () => {
      expect(parseSiteMonitorEnabled(null)).toBe(true);
      expect(parseSiteMonitorEnabled(undefined)).toBe(true);
      expect(parseSiteMonitorEnabled('')).toBe(true);
      expect(parseSiteMonitorEnabled('true')).toBe(true);
      expect(parseSiteMonitorEnabled('1')).toBe(true);
      expect(parseSiteMonitorEnabled('yes')).toBe(true);
      expect(parseSiteMonitorEnabled('写坏了')).toBe(true);
      expect(parseSiteMonitorEnabled('false')).toBe(false);
      expect(parseSiteMonitorEnabled('FALSE')).toBe(false);
      expect(parseSiteMonitorEnabled(' 0 ')).toBe(false);
      expect(parseSiteMonitorEnabled('Off')).toBe(false);
    });

    it('键不存在 → 开；置 false → 关；改回 true → 开（读的都是同一个键；每次重读都隔一个缓存窗口）', async () => {
      jest.useFakeTimers();
      try {
        const findUnique = jest.fn().mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ key: SITE_MONITOR_ENABLED_KEY, value: 'false' })
          .mockResolvedValueOnce({ key: SITE_MONITOR_ENABLED_KEY, value: 'true' });
        const svc = new SiteMonitorService(makePrisma({ systemConfig: { findUnique } }) as any);
        expect(await svc.isEnabled()).toBe(true);
        jest.advanceTimersByTime(ENABLED_CACHE_MS);
        expect(await svc.isEnabled()).toBe(false);
        jest.advanceTimersByTime(ENABLED_CACHE_MS);
        expect(await svc.isEnabled()).toBe(true);
        expect(findUnique).toHaveBeenCalledTimes(3);
        for (const call of findUnique.mock.calls) expect(call[0]).toEqual({ where: { key: SITE_MONITOR_ENABLED_KEY } });
      } finally {
        jest.useRealTimers();
      }
    });

    it('进程内缓存 10 秒：窗口内第二次不再查库（读到同一个值）；过了窗口才重查——关闸后至多 10 秒生效', async () => {
      jest.useFakeTimers();
      try {
        const findUnique = jest.fn()
          .mockResolvedValueOnce(null)                      // t=0   首读：键不存在 → 开
          .mockResolvedValueOnce({ value: 'false' })        // t=10s 重查：已关
          .mockResolvedValueOnce({ value: 'false' });       // t=20s 重查：仍关
        const svc = new SiteMonitorService(makePrisma({ systemConfig: { findUnique } }) as any);
        expect(await svc.isEnabled()).toBe(true);
        jest.advanceTimersByTime(ENABLED_CACHE_MS - 1);
        expect(await svc.isEnabled()).toBe(true);           // 窗口内：缓存值，不查库（哪怕库里已经关了）
        jest.advanceTimersByTime(1);                        // 恰满 10 秒：重查
        expect(await svc.isEnabled()).toBe(false);
        jest.advanceTimersByTime(ENABLED_CACHE_MS - 1);
        expect(await svc.isEnabled()).toBe(false);          // 窗口内：缓存值
        jest.advanceTimersByTime(1);
        expect(await svc.isEnabled()).toBe(false);
        expect(findUnique).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it('配置表读取出错按「开」处理并只打告警——总闸是应急手段，不能因一时读不到把正常观看也断了', async () => {
      const findUnique = jest.fn().mockRejectedValue(new Error('db down'));
      const svc = new SiteMonitorService(makePrisma({ systemConfig: { findUnique } }) as any);
      const warnSpy = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      expect(await svc.isEnabled()).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('db down');
      warnSpy.mockRestore();
    });
  });
});
