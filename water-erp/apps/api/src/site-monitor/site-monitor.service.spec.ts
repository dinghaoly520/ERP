import { ENABLED_CACHE_MS, parseSiteMonitorEnabled, SITE_MONITOR_ENABLED_KEY, SiteMonitorService, type ViewStageState } from './site-monitor.service';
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
        announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        projectChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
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

    // ── Task 2 评审折叠进来的服务侧小项（2026-12-29）──

    it('（追加）批量 PMI 分支：bid 编码命中的公告 metadata.projectCode 与 PMI 编码不符 → 改用 PMI 编码命中的公告行（与单查复核同尺）；一致/为空则沿用；冲突而 PMI 编码无公告 → 回退公司默认条目', async () => {
      const stray = { relatedProjectCode: 'BID-1', metadata: { projectCode: 'OTHER', openingLocation: CANONICAL } }; // 挂错号的公告：地点在监控场所
      const own = { relatedProjectCode: 'PMI-1', metadata: { projectCode: 'PMI-1', openingLocation: '别处' } };       // 本项目当前轮：地点在别处
      const P = { id: 'x', projectCode: 'BID-1', projectManagementItemId: 'pm1', companyId: 'co1' };
      const pm = { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([{ id: 'pm1', projectCode: 'PMI-1' }]) };
      const place = { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) }; // 默认条目是监控地址：误回退会显 true
      const withRows = (rows: unknown[], places = place) => makeLocationPrisma({
        projectManagementItem: pm,
        announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue(rows) },
        companyPlace: places,
        bidProject: { findUnique: jest.fn() },
      });
      // 冲突 → 改判 PMI 行「别处」→ false（复核前误取 bid 行 → true）
      expect((await new SiteMonitorService(withRows([stray, own]) as any).monitorableForProjects([P])).get('x')).toBe(false);
      // 只有 PMI 编码下有公告（生产常态：公告挂 PMI 编码）→ 取 PMI 行；公告值优先于默认条目（默认条目是监控地址也不放行）
      expect((await new SiteMonitorService(withRows([own]) as any).monitorableForProjects([P])).get('x')).toBe(false);
      expect((await new SiteMonitorService(withRows([{ ...own, metadata: { projectCode: 'PMI-1', openingLocation: CANONICAL } }]) as any).monitorableForProjects([P])).get('x')).toBe(true);
      // 冲突而 PMI 编码下没有公告 → 回退公司默认条目（与单查「重查落空→回退」同尺）；默认条目也在别处 → false
      const elsewhere = { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: '别处-公司默认' }]) };
      expect((await new SiteMonitorService(withRows([stray], elsewhere) as any).monitorableForProjects([P])).get('x')).toBe(false);
      // 不冲突（bid 行 metadata.projectCode 与 PMI 编码一致）→ 沿用 bid 行
      expect((await new SiteMonitorService(withRows([{ ...stray, metadata: { projectCode: 'PMI-1', openingLocation: CANONICAL } }]) as any).monitorableForProjects([P])).get('x')).toBe(true);
      // metadata.projectCode 为空 → 视作不冲突，沿用 bid 行（与单查「metaPc 非空才复核」同尺）
      expect((await new SiteMonitorService(withRows([{ ...stray, metadata: { openingLocation: CANONICAL } }]) as any).monitorableForProjects([P])).get('x')).toBe(true);
      // 无 PMI 挂载的项目不走复核：bid 行照用
      expect((await new SiteMonitorService(withRows([stray]) as any).monitorableForProjects([{ ...P, projectManagementItemId: null }])).get('x')).toBe(true);
    });

    it('（追加）热路径：PMI 编码只查一次——候选并入与 metadata.projectCode 复核共用同一行（复核重查落空 → 回退默认条目 → 无则 null）', async () => {
      const pmFindUnique = jest.fn().mockResolvedValue({ projectCode: 'PMI-1' });
      const OTHER = { metadata: { projectCode: 'OTHER', openingLocation: CANONICAL } };
      const findFirst = jest.fn()
        .mockResolvedValueOnce(OTHER).mockResolvedValueOnce(null)   // resolveProjectOpeningAddress：首查命中他项目 → 按 PMI 编码重查落空
        .mockResolvedValueOnce(OTHER).mockResolvedValueOnce(null);  // isProjectAtMonitoredLocation：同上
      const prisma = makeLocationPrisma({
        projectManagementItem: { findUnique: pmFindUnique, findMany: jest.fn().mockResolvedValue([]) },
        announcement: { findFirst, findMany: jest.fn().mockResolvedValue([]) },
        companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ, projectManagementItemId: 'pm1' }) },
      });
      const svc = new SiteMonitorService(prisma as any);
      expect(await svc.resolveProjectOpeningAddress({ ...PROJ, projectManagementItemId: 'pm1' })).toBeNull();
      expect(await svc.isProjectAtMonitoredLocation('p1')).toBe(false);
      expect(findFirst).toHaveBeenCalledTimes(4); // 每个入口：首查 + 按 PMI 编码复核重查
      expect(pmFindUnique).toHaveBeenCalledTimes(2); // 两个入口各一次（此前每个入口两次）
    });

    it('（追加）字段空回退：公告 openingLocation 为空串/全空白、或 metadata 为 null → 回退公司默认条目', async () => {
      for (const row of [{ metadata: { openingLocation: '' } }, { metadata: { openingLocation: '   ' } }, { metadata: null }]) {
        const prisma = makeLocationPrisma({
          announcement: { findFirst: jest.fn().mockResolvedValue(row), findMany: jest.fn().mockResolvedValue([]) },
          companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([]) },
          bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
        });
        expect(await new SiteMonitorService(prisma as any).isProjectAtMonitoredLocation('p1')).toBe(true);
        expect(prisma.companyPlace.findFirst).toHaveBeenCalledWith({ where: { companyId: 'co1', isDefault: true }, select: { address: true } });
      }
    });

    it('（追加）空输入短路：monitorableForProjects([]) 回空表且不查库', async () => {
      const pmFindMany = jest.fn().mockResolvedValue([]);
      const annFindMany = jest.fn().mockResolvedValue([]);
      const placeFindMany = jest.fn().mockResolvedValue([]);
      const prisma = {
        bidProject: { findUnique: jest.fn() },
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findMany: pmFindMany },
        announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: annFindMany },
        companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: placeFindMany },
      };
      expect((await new SiteMonitorService(prisma as any).monitorableForProjects([])).size).toBe(0);
      expect(pmFindMany).not.toHaveBeenCalled();
      expect(annFindMany).not.toHaveBeenCalled();
      expect(placeFindMany).not.toHaveBeenCalled();
    });

    it('（追加）类型钉：ViewStageState.ok.project 声明与 getViewState 运行时行同宽（含 projectManagementItemId/companyId）', () => {
      // 用注解而非 as：对象字面量多出的键在声明过窄时是 TS2353 编译错（ts-jest 会红），拓宽后才成立
      const s: ViewStageState = { ok: true, project: { ...OPENING } }; // OPENING 带 projectManagementItemId/companyId
      if (!s.ok) throw new Error('unreachable');
      expect(s.project.projectManagementItemId).toBeNull();
      expect(s.project.companyId).toBe('co1');
      const blocked: ViewStageState = { ok: false, reason: 'LOCATION' }; // reason 联合含 LOCATION（Task 2 已扩）
      expect(blocked).toEqual({ ok: false, reason: 'LOCATION' });
    });

    // ── 变更公告并入（2026-12-29 终审裁定 A）：开标地点经「变更」系统改动后，闸须读当前生效值 ──
    // 形状事实（读 change.service / 发布向导定）：变更公告 metadata 不载 openingLocation（模板只有轮次/理由/变更内容正文），
    // 新值的唯一结构化来源 = 变更登记 ProjectChangeRecord.changeset 的开标地点项，经 announcementId 关联到已发布的变更公告。

    describe('变更公告并入（终审裁定 A）', () => {
      const ELSEWHERE = '成都市高新区天府大道北段1号';
      const T0 = new Date('2026-12-29T01:00:00Z');   // 采购公告
      const T1 = new Date('2026-12-29T02:00:00Z');   // 变更公告（晚于采购公告）
      const changeRecord = (announcementId: string, to: string) => ({ announcementId, changeset: [{ field: 'openingLocation', label: '开标地点', from: '旧', to, stageKey: 'PUBLIC_ANNOUNCEMENT' }] });
      /** 单查链夹具：采购公告（T0，地点 bidLoc）+ 一条已发布变更公告（T1，可选）+ 其登记记录 */
      function singlePrisma(bidLoc: string, change?: { id: string; createdAt: Date; to?: string }) {
        return makeLocationPrisma({
          announcement: {
            findFirst: jest.fn().mockResolvedValue({ createdAt: T0, metadata: { projectCode: 'SWHI-TP-1', openingLocation: bidLoc } }),
            findMany: jest.fn().mockResolvedValue(change ? [{ id: change.id, createdAt: change.createdAt, metadata: { projectCode: 'SWHI-TP-1', changeRound: '1', changeContent: '将“开标地点”由“旧”变更为“新”。' } }] : []),
          },
          projectChangeRecord: { findMany: jest.fn().mockResolvedValue(change && change.to !== undefined ? [changeRecord(change.id, change.to)] : []) },
          companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([]) },
          bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
        });
      }

      it('变更把地点移走 → 不放行（采购公告写着监控地址）；移到监控地址 → 放行（采购公告写着别处）——新值以变更登记记录为准', async () => {
        const movedAway = singlePrisma(CANONICAL, { id: 'ch1', createdAt: T1, to: ELSEWHERE });
        expect(await new SiteMonitorService(movedAway as any).isProjectAtMonitoredLocation('p1')).toBe(false);
        expect(movedAway.companyPlace.findFirst).not.toHaveBeenCalled(); // 变更新值非空：不回退默认条目（默认条目恰是监控地址，回退会误放行）
        const movedIn = singlePrisma(ELSEWHERE, { id: 'ch1', createdAt: T1, to: CANONICAL });
        expect(await new SiteMonitorService(movedIn as any).isProjectAtMonitoredLocation('p1')).toBe(true);
      });

      it('变更公告查询口径：只取 PUBLISHED 的 CHANGE_NOTICE、晚于采购公告（createdAt > 采购公告 createdAt）、同候选编号集 ∪ metadata.projectCode=PMI 编码', async () => {
        const prisma = singlePrisma(CANONICAL, { id: 'ch1', createdAt: T1, to: ELSEWHERE });
        await new SiteMonitorService(prisma as any).isProjectAtMonitoredLocation('p1');
        expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({
            type: 'CHANGE_NOTICE', status: 'PUBLISHED', createdAt: { gt: T0 },
            OR: [{ relatedProjectCode: { in: ['SWHI-TP-1'] } }],
          }),
          orderBy: { createdAt: 'desc' },
        }));
        expect(prisma.projectChangeRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { announcementId: { in: ['ch1'] } } }));
      });

      it('CHANGE_NOTICE 早于采购公告（重采后的新采购公告）→ 采购公告为准；变更登记无开标地点项 → 采购公告值不变', async () => {
        const older = singlePrisma(CANONICAL, { id: 'ch-old', createdAt: new Date(T0.getTime() - 60_000), to: ELSEWHERE });
        expect(await new SiteMonitorService(older as any).isProjectAtMonitoredLocation('p1')).toBe(true);
        const untouched = singlePrisma(CANONICAL, { id: 'ch1', createdAt: T1 }); // 记录里没有 openingLocation 项（只改了联系人）
        expect(await new SiteMonitorService(untouched as any).isProjectAtMonitoredLocation('p1')).toBe(true);
        const noRecord = singlePrisma(ELSEWHERE, { id: 'ch1', createdAt: T1, to: CANONICAL });
        (noRecord as any).projectChangeRecord.findMany.mockResolvedValue([]); // 公告已发布但登记记录缺失（登记失败）→ 无结构化新值可用
        expect(await new SiteMonitorService(noRecord as any).isProjectAtMonitoredLocation('p1')).toBe(false);
      });

      it('多条变更：取最新一条带开标地点变更的（中间一条只改联系人不算）；新值为空串 → 视作字段空 → 回退公司默认条目', async () => {
        const prisma = makeLocationPrisma({
          announcement: {
            findFirst: jest.fn().mockResolvedValue({ createdAt: T0, metadata: { projectCode: 'SWHI-TP-1', openingLocation: ELSEWHERE } }),
            findMany: jest.fn().mockResolvedValue([
              { id: 'ch3', createdAt: new Date(T1.getTime() + 120_000), metadata: { projectCode: 'SWHI-TP-1' } }, // 最新：只改联系人
              { id: 'ch2', createdAt: new Date(T1.getTime() + 60_000), metadata: { projectCode: 'SWHI-TP-1' } }, // 开标地点移到监控地址
              { id: 'ch1', createdAt: T1, metadata: { projectCode: 'SWHI-TP-1' } },                            // 开标地点移到别处
            ]),
          },
          projectChangeRecord: { findMany: jest.fn().mockResolvedValue([
            { announcementId: 'ch3', changeset: [{ field: 'contactName', label: '联系人', from: '甲', to: '乙', stageKey: 'PUBLIC_ANNOUNCEMENT' }] },
            changeRecord('ch2', CANONICAL),
            changeRecord('ch1', ELSEWHERE),
          ]) },
          companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([]) },
          bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
        });
        expect(await new SiteMonitorService(prisma as any).isProjectAtMonitoredLocation('p1')).toBe(true);
        // 新值清空 → 回退默认条目（默认条目是监控地址 → true；若不回退会 false）
        const cleared = singlePrisma(ELSEWHERE, { id: 'ch1', createdAt: T1, to: '  ' });
        expect(await new SiteMonitorService(cleared as any).isProjectAtMonitoredLocation('p1')).toBe(true);
        expect(cleared.companyPlace.findFirst).toHaveBeenCalledTimes(1);
      });

      it('批量 monitorableForProjects 同尺：两类公告一次取齐、登记记录按公告 id 取齐——移走 → false、移回 → true、早于采购公告 → 采购公告为准', async () => {
        const bid = (code: string, loc: string) => ({ type: 'BID_NOTICE', id: `bid-${code}`, createdAt: T0, relatedProjectCode: code, metadata: { projectCode: code, openingLocation: loc } });
        const change = (id: string, code: string, createdAt: Date) => ({ type: 'CHANGE_NOTICE', id, createdAt, relatedProjectCode: code, metadata: { projectCode: code, changeRound: '1' } });
        const prisma = makeLocationPrisma({
          announcement: {
            findFirst: jest.fn().mockResolvedValue(null),
            findMany: jest.fn().mockResolvedValue([
              bid('A-1', CANONICAL), change('ch-a', 'A-1', T1),              // 移走
              bid('B-1', ELSEWHERE), change('ch-b', 'B-1', T1),             // 移到监控地址
              bid('C-1', CANONICAL), change('ch-c', 'C-1', new Date(T0.getTime() - 60_000)), // 变更早于采购公告
              bid('D-1', CANONICAL), change('ch-d', 'D-1', T1),             // 登记记录无开标地点项
            ]),
          },
          projectChangeRecord: { findMany: jest.fn().mockResolvedValue([
            changeRecord('ch-a', ELSEWHERE), changeRecord('ch-b', CANONICAL), changeRecord('ch-c', ELSEWHERE),
            { announcementId: 'ch-d', changeset: [{ field: 'contactPhone', label: '联系电话', from: '1', to: '2', stageKey: 'PUBLIC_ANNOUNCEMENT' }] },
          ]) },
          companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) }, // 默认条目是监控地址：误回退会显 true
          bidProject: { findUnique: jest.fn() },
        });
        const svc = new SiteMonitorService(prisma as any);
        const map = await svc.monitorableForProjects(['A-1', 'B-1', 'C-1', 'D-1'].map(code => ({ id: code, projectCode: code, projectManagementItemId: null, companyId: 'co1' })));
        expect([...map.entries()]).toEqual([['A-1', false], ['B-1', true], ['C-1', true], ['D-1', true]]);
        expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ type: { in: ['BID_NOTICE', 'CHANGE_NOTICE'] }, status: 'PUBLISHED' }),
        }));
        expect(prisma.projectChangeRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { announcementId: { in: ['ch-a', 'ch-b', 'ch-c', 'ch-d'] } } }));
        // 没有变更公告时不查登记记录（既有批量用例的桩没有 projectChangeRecord，靠的就是这一条）
        const none = makeLocationPrisma({ announcement: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([bid('A-1', CANONICAL)]) }, bidProject: { findUnique: jest.fn() } });
        delete (none as any).projectChangeRecord;
        expect((await new SiteMonitorService(none as any).monitorableForProjects([{ id: 'A-1', projectCode: 'A-1', projectManagementItemId: null, companyId: 'co1' }])).get('A-1')).toBe(true);
      });

      it('getViewState 经同一条链：变更移走 → reason LOCATION', async () => {
        const prisma = singlePrisma(CANONICAL, { id: 'ch1', createdAt: T1, to: ELSEWHERE });
        (prisma as any).bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'SWHI-TP-1', name: 'x', stage: 'OPENING', projectManagementItemId: null, companyId: 'co1' });
        expect(await new SiteMonitorService(prisma as any).getViewState('p1')).toEqual({ ok: false, reason: 'LOCATION' });
      });
    });
  });
});
