import { ENABLED_CACHE_MS, parseSiteMonitorEnabled, SITE_MONITOR_ENABLED_KEY, SiteMonitorService } from './site-monitor.service';
import { MONITORED_OPENING_ADDRESSES } from '@water-erp/shared';
import * as digestUtil from './digest-http.util';
import { sealPii } from '../common/crypto/sm-field-crypto';

/** 内置监控开标地址（spec §11.1）——既有阶段闸用例缺省落在监控地点，阶段可看的放行语义不变 */
const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;

/** 最小 prisma 桩：本服务用到 bidProject.findUnique / monitorCamera.findUnique / monitorCamera.findMany / systemConfig.findUnique，
 *  以及地点闸（spec §11.3）的 announcement.findFirst|findMany / companyPlace.findFirst|findMany / projectManagementItem.findUnique。
 *  地点闸缺省 = 「在监控地点」（当前轮采购公告写着规范地址、公司默认条目也是规范地址），既有 OPENING/EVALUATING 放行用例不必逐个补桩。 */
function makePrisma(over: Record<string, unknown> = {}) {
  return {
    bidProject: { findUnique: jest.fn() },
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    systemConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
    announcement: { findFirst: jest.fn().mockResolvedValue({ metadata: { openingLocation: CANONICAL } }), findMany: jest.fn().mockResolvedValue([]) },
    companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([]) },
    ...over,
  };
}

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '测试项目', stage: 'OPENING', projectManagementItemId: null, companyId: 'co1' };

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

  describe('地点判定链（§11）', () => {
    const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;
    const PROJ = { projectCode: 'SWHI-TP-1', projectManagementItemId: null as string | null, companyId: 'co1' };

    function makeLocationPrisma(over: Record<string, unknown> = {}) {
      return {
        bidProject: { findUnique: jest.fn() },
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
        announcement: { findFirst: jest.fn().mockResolvedValue(null) },
        companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        ...over,
      };
    }

    it('公告值优先：PUBLISHED 采购公告 metadata.openingLocation 命中即放行', async () => {
      const prisma = makeLocationPrisma({
        announcement: { findFirst: jest.fn().mockResolvedValue({ metadata: { projectCode: 'SWHI-TP-1', openingLocation: CANONICAL } }) },
        companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
      });
      const svc = new SiteMonitorService(prisma as any);
      expect(await svc.isProjectAtMonitoredLocation('p1')).toBe(true);
      expect(prisma.announcement.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ type: 'BID_NOTICE', status: 'PUBLISHED' }),
      }));
    });

    it('公告值为别处 → 不放行（即使公司默认条目是监控地址）', async () => {
      const prisma = makeLocationPrisma({
        announcement: { findFirst: jest.fn().mockResolvedValue({ metadata: { openingLocation: '成都市高新区天府大道北段1号' } }) },
        companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
      });
      const svc = new SiteMonitorService(prisma as any);
      expect(await svc.isProjectAtMonitoredLocation('p1')).toBe(false);
    });

    it('无公告/字段空 → 回退公司默认条目；无默认条目/无公司 → 不放行', async () => {
      const base = { projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, announcement: { findFirst: jest.fn().mockResolvedValue(null) } };
      const withPlace = makeLocationPrisma({ ...base, companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: ' 水发科创中心B座三层采购中心 ' }), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) }, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) } });
      expect(await new SiteMonitorService(withPlace as any).isProjectAtMonitoredLocation('p1')).toBe(true);
      const noPlace = makeLocationPrisma({ ...base, companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) }, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) } });
      expect(await new SiteMonitorService(noPlace as any).isProjectAtMonitoredLocation('p1')).toBe(false);
      const noCompany = makeLocationPrisma({ ...base, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ, companyId: null }) } });
      expect(await new SiteMonitorService(noCompany as any).isProjectAtMonitoredLocation('p1')).toBe(false);
      const noProject = makeLocationPrisma({ ...base, bidProject: { findUnique: jest.fn().mockResolvedValue(null) } });
      expect(await new SiteMonitorService(noProject as any).isProjectAtMonitoredLocation('nope')).toBe(false);
    });

    it('PMI 编码并入候选且 metadata.projectCode 不符时按该编码重查（复刻 resolveOwnAnnouncement 口径）', async () => {
      const pmCode = { findUnique: jest.fn().mockResolvedValue({ projectCode: 'PMI-1' }) };
      const findFirst = jest.fn()
        .mockResolvedValueOnce({ metadata: { projectCode: 'OTHER', openingLocation: CANONICAL } })   // 首查命中他项目
        .mockResolvedValueOnce({ metadata: { projectCode: 'PMI-1', openingLocation: CANONICAL } });   // 按 PMI 编码重查命中
      const prisma = makeLocationPrisma({
        projectManagementItem: pmCode,
        announcement: { findFirst, findMany: jest.fn().mockResolvedValue([]) },
        companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ, projectManagementItemId: 'pm1' }) },
      });
      expect(await new SiteMonitorService(prisma as any).isProjectAtMonitoredLocation('p1')).toBe(true);
      expect(findFirst).toHaveBeenCalledTimes(2);
    });

    it('monitorableForProjects 批量：公告按编码取最新、公司默认条目一次取齐', async () => {
      const prisma = makeLocationPrisma({
        announcement: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([
          { relatedProjectCode: 'A-1', metadata: { projectCode: 'A-1', openingLocation: CANONICAL } },
          { relatedProjectCode: 'B-1', metadata: { projectCode: 'B-1', openingLocation: '别处' } },
        ]) },
        companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([{ companyId: 'co2', address: CANONICAL }]) },
        bidProject: { findUnique: jest.fn() },
      });
      const svc = new SiteMonitorService(prisma as any);
      const map = await svc.monitorableForProjects([
        { id: 'a', projectCode: 'A-1', projectManagementItemId: null, companyId: 'co1' },
        { id: 'b', projectCode: 'B-1', projectManagementItemId: null, companyId: 'co2' }, // 公告别处→false（公告值优先）
        { id: 'c', projectCode: 'C-1', projectManagementItemId: null, companyId: 'co2' }, // 无公告→默认条目→true
      ]);
      expect(map.get('a')).toBe(true);
      expect(map.get('b')).toBe(false);
      expect(map.get('c')).toBe(true);
    });

    it('getViewState：阶段可看但地点不符 → reason LOCATION（阶段口径优先不变）', async () => {
      const prisma = makeLocationPrisma({
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', projectCode: 'SWHI-TP-1', name: 'x', stage: 'OPENING', projectManagementItemId: null, companyId: 'co1' }) },
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
        announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      });
      const svc = new SiteMonitorService(prisma as any);
      expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'LOCATION' });
    });

    it('（追加）先阶段后地点：阶段不可看时地点不参与——SUBMIT/ARCHIVED 且地点不符仍按阶段口径回，且不查任何地点数据', async () => {
      const findFirst = jest.fn().mockResolvedValue(null);
      const prisma = makeLocationPrisma({
        bidProject: { findUnique: jest.fn()
          .mockResolvedValueOnce({ id: 'p1', projectCode: 'SWHI-TP-1', name: 'x', stage: 'SUBMIT', projectManagementItemId: null, companyId: 'co1' })
          .mockResolvedValueOnce({ id: 'p1', projectCode: 'SWHI-TP-1', name: 'x', stage: 'ARCHIVED', projectManagementItemId: null, companyId: 'co1' }) },
        announcement: { findFirst, findMany: jest.fn().mockResolvedValue([]) },
        companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      });
      const svc = new SiteMonitorService(prisma as any);
      expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'NOT_STARTED' });
      expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'ENDED' });
      expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
      expect(findFirst).not.toHaveBeenCalled();
      expect(prisma.companyPlace.findFirst).not.toHaveBeenCalled();
    });
  });
});
