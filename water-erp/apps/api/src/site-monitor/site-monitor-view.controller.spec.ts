import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';
import { MediamtxService } from './mediamtx.service';

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '谈判采购001', stage: 'OPENING' };

describe('SiteMonitorViewController', () => {
  const svc = { getViewState: jest.fn(), listCamerasForView: jest.fn(), getSnapshot: jest.fn(), isEnabled: jest.fn() };
  const tok = { validate: jest.fn(), logView: jest.fn() };
  const mtx = { isEnabled: jest.fn(), ensureStreamKey: jest.fn(), whepUrl: jest.fn() };
  let ctrl: SiteMonitorViewController;
  const res = { setHeader: jest.fn() } as any;

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ controllers: [SiteMonitorViewController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : token === MediamtxService ? mtx : ({} as any)))
      .compile();
    ctrl = ref.get(SiteMonitorViewController);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    // 应急总闸缺省开着：resetAllMocks 会把实现清掉（返回 undefined=假值=关闸），这里钉回「开」
    svc.isEnabled.mockResolvedValue(true);
    // 真视频桥缺省禁用（e2e/CI 恒为此态）：cameras 恒带 whepUrl:null，既有用例不逐个补桩
    mtx.isEnabled.mockReturnValue(false);
  });

  it('令牌通道：有效令牌 → OK + 摄像机 + 失效时刻；无效令牌 → INVALID 且不吐摄像机（防探测）', async () => {
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date('2030-01-01T00:00:00Z') });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([{ id: 'c1', name: '开标室', sortOrder: 0 }]);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.status).toBe('OK');
    expect(ok.cameras).toHaveLength(1);
    expect(ok.expiresAt).toBe('2030-01-01T00:00:00.000Z');

    tok.validate.mockResolvedValueOnce(null);
    const bad = await ctrl.getView('wrong', undefined, {} as any);
    expect(bad).toEqual({ status: 'INVALID', cameras: [] });
  });

  it('内部通道：登录内部角色 + projectId 可看；未登录且无令牌 → INVALID', async () => {
    svc.getViewState.mockResolvedValue({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValue([]);
    const ok = await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'staff' } } as any);
    expect(ok.status).toBe('OK');
    expect(ok.expiresAt).toBeNull();
    const anon = await ctrl.getView(undefined, undefined, {} as any);
    expect(anon.status).toBe('INVALID');
    const noRole = await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'supplier' } } as any);
    expect(noRole.status).toBe('INVALID');
  });

  it('快照：阶段闸 NOT_STARTED/ENDED → 409 中文；令牌通道写观看留痕；响应 no-store', async () => {
    tok.validate.mockResolvedValue({ id: 't1', projectId: 'p1', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'NOT_STARTED' });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow('尚未开标，画面未开放');
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'ENDED' });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow(ConflictException);

    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.getSnapshot.mockResolvedValueOnce({ buffer: Buffer.from([1]), contentType: 'image/jpeg' });
    const buf = await ctrl.getSnapshot('c1', 'TOKEN', undefined, 'main', { headers: {} } as any, res);
    expect(buf).toBeDefined();
    expect(svc.getSnapshot).toHaveBeenCalledWith('c1', 'main');
    expect(tok.logView).toHaveBeenCalledWith('t1', 'c1', expect.any(String), null);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

    tok.validate.mockResolvedValueOnce(null);
    await expect(ctrl.getSnapshot('c1', 'bad', undefined, undefined, {} as any, res)).rejects.toThrow(UnauthorizedException);
  });

  it('应急总闸（spec §5.2）：关闸后两通道一律无效——view 回 INVALID 且不带摄像机、快照 401；不查令牌、不查阶段、不出图', async () => {
    svc.isEnabled.mockResolvedValue(false);
    tok.validate.mockResolvedValue({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });

    // 令牌通道：令牌本身有效也被总闸拦下
    expect(await ctrl.getView('TOKEN', undefined, {} as any)).toEqual({ status: 'INVALID', cameras: [] });
    // 内部通道：登录内部角色 + projectId 同样被拦
    expect(await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'staff' } } as any)).toEqual({ status: 'INVALID', cameras: [] });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow(UnauthorizedException);
    await expect(ctrl.getSnapshot('c1', undefined, 'p1', undefined, { user: { sub: 'u1', role: 'staff' } } as any, res)).rejects.toThrow(UnauthorizedException);

    expect(tok.validate).not.toHaveBeenCalled();
    expect(svc.getViewState).not.toHaveBeenCalled();
    expect(svc.listCamerasForView).not.toHaveBeenCalled();
    expect(svc.getSnapshot).not.toHaveBeenCalled();
    expect(tok.logView).not.toHaveBeenCalled();
    // 总闸在 resolveChannel 最先判：四个请求各判一次
    expect(svc.isEnabled).toHaveBeenCalledTimes(4);
  });

  it('?t=a&t=b 是数组：按没带令牌处理（不抛 500），无登录态 → INVALID', async () => {
    expect(await ctrl.getView(['a', 'b'] as any, undefined, {} as any)).toEqual({ status: 'INVALID', cameras: [] });
    expect(tok.validate).not.toHaveBeenCalled();
  });

  it('地点闸（§11.3）：reason LOCATION → status LOCATION 且不吐摄像机；快照 409 中文；两通道同尺', async () => {
    // 两通道都放行到阶段/地点判定：令牌有效、内部角色 + projectId（beforeEach resetAllMocks 后须重新钉令牌行）
    tok.validate.mockResolvedValue({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValue({ ok: false, reason: 'LOCATION' });
    // 令牌通道
    expect(await ctrl.getView('TOKEN', undefined, {} as any)).toEqual({ status: 'LOCATION', cameras: [] });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow('该项目开标地点不在视频监控场所');
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow(ConflictException);
    // 内部通道同一把尺
    expect(await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'staff' } } as any)).toEqual({ status: 'LOCATION', cameras: [] });
    await expect(ctrl.getSnapshot('c1', undefined, 'p1', undefined, { user: { sub: 'u1', role: 'staff' } } as any, res)).rejects.toThrow('该项目开标地点不在视频监控场所');
    // 地点不符不出图、不吐摄像机、不写观看留痕
    expect(svc.listCamerasForView).not.toHaveBeenCalled();
    expect(svc.getSnapshot).not.toHaveBeenCalled();
    expect(tok.logView).not.toHaveBeenCalled();
    // 阶段口径的两个原因映射不变（不被 LOCATION 分支吞掉）
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'NOT_STARTED' });
    expect(await ctrl.getView('TOKEN', undefined, {} as any)).toEqual({ status: 'NOT_STARTED', cameras: [] });
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'ENDED' });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow('开评标已结束，画面已关闭');
  });

  // ── 真视频桥（spec §12.2）：三闸全过后才下发 whepUrl；桥禁用/单台失败 → null（前端回退快照） ──

  it('桥启用：view OK 每摄像机带 whepUrl；令牌通道流名有效期=令牌到期时刻', async () => {
    mtx.isEnabled.mockReturnValue(true);
    const expiresAt = new Date('2030-01-01T00:00:00Z');
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([
      { id: 'c1', name: '开标室', sortOrder: 0 },
      { id: 'c2', name: '评标室', sortOrder: 1 },
    ]);
    mtx.ensureStreamKey.mockImplementationOnce(async () => 'sm-key1').mockImplementationOnce(async () => 'sm-key2');
    mtx.whepUrl.mockImplementation((k: string) => `http://localhost:8889/${k}/whep`);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.status).toBe('OK');
    expect(ok.cameras.map((c: { whepUrl: unknown }) => c.whepUrl)).toEqual([
      'http://localhost:8889/sm-key1/whep',
      'http://localhost:8889/sm-key2/whep',
    ]);
    // 原字段保留；expiresAt（响应里的令牌到期时刻）不被桥改动
    expect(ok.cameras[0]).toMatchObject({ id: 'c1', name: '开标室', sortOrder: 0 });
    expect(ok.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(mtx.ensureStreamKey).toHaveBeenCalledWith('t1', 'c1', expiresAt);
    expect(mtx.ensureStreamKey).toHaveBeenCalledWith('t1', 'c2', expiresAt);
  });

  it('桥启用：内部通道按观看者登记流名、有效期=now+10 分钟（60 秒复验自然续期）', async () => {
    mtx.isEnabled.mockReturnValue(true);
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([{ id: 'c1', name: '开标室', sortOrder: 0 }]);
    mtx.ensureStreamKey.mockResolvedValueOnce('sm-key1');
    mtx.whepUrl.mockReturnValueOnce('http://localhost:8889/sm-key1/whep');
    const before = Date.now();
    const ok = await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'staff' } } as any);
    expect(ok.cameras[0].whepUrl).toBe('http://localhost:8889/sm-key1/whep');
    expect(mtx.ensureStreamKey).toHaveBeenCalledTimes(1);
    const [owner, cameraId, expiresAt] = mtx.ensureStreamKey.mock.calls[0];
    expect(owner).toBe('u:u1'); // 内部通道无令牌：按观看者（Redis 流名集合/吊销均按令牌 id 收口，观看者键不参与吊销）
    expect(cameraId).toBe('c1');
    const ttl = (expiresAt as Date).getTime() - before;
    expect(ttl).toBeGreaterThan(9 * 60_000); // ≈10 分钟（允许实现侧毫秒级抖动）
    expect(ttl).toBeLessThanOrEqual(10 * 60_000);
  });

  it('桥启用：单台注册失败只影响该台（whepUrl=null），其余台照常拿到地址', async () => {
    mtx.isEnabled.mockReturnValue(true);
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([
      { id: 'c1', name: '开标室', sortOrder: 0 },
      { id: 'c2', name: '评标室', sortOrder: 1 },
    ]);
    mtx.ensureStreamKey.mockResolvedValueOnce(null).mockResolvedValueOnce('sm-key2');
    mtx.whepUrl.mockImplementation((k: string) => `http://localhost:8889/${k}/whep`);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.cameras.map((c: { whepUrl: unknown }) => c.whepUrl)).toEqual([null, 'http://localhost:8889/sm-key2/whep']);
  });

  it('桥禁用：cameras 恒 whepUrl=null 且一次都不调桥（isEnabled 先判、ensureStreamKey/whepUrl 不触）', async () => {
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([{ id: 'c1', name: '开标室', sortOrder: 0 }]);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.status).toBe('OK');
    expect(ok.cameras).toEqual([{ id: 'c1', name: '开标室', sortOrder: 0, whepUrl: null }]);
    expect(mtx.isEnabled).toHaveBeenCalledTimes(1);
    expect(mtx.ensureStreamKey).not.toHaveBeenCalled();
    expect(mtx.whepUrl).not.toHaveBeenCalled();
  });

  it('whepUrl 绝不在关闭态出现：INVALID/NOT_STARTED/ENDED/LOCATION 一律不调桥（流名即播放凭证）', async () => {
    tok.validate.mockResolvedValueOnce(null);
    expect(await ctrl.getView('bad', undefined, {} as any)).toEqual({ status: 'INVALID', cameras: [] });
    tok.validate.mockResolvedValue({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });
    for (const reason of ['NOT_STARTED', 'ENDED', 'LOCATION'] as const) {
      svc.getViewState.mockResolvedValueOnce({ ok: false, reason });
      const r = await ctrl.getView('TOKEN', undefined, {} as any);
      expect(r.cameras).toEqual([]);
    }
    expect(mtx.isEnabled).not.toHaveBeenCalled();
    expect(mtx.ensureStreamKey).not.toHaveBeenCalled();
  });

  it('快照端点不涉桥：成功取流仍零调桥（快照走原 digest 链路）', async () => {
    mtx.isEnabled.mockReturnValue(true); // 即便桥开着，快照也不该碰它
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.getSnapshot.mockResolvedValueOnce({ buffer: Buffer.from([1]), contentType: 'image/jpeg' });
    await ctrl.getSnapshot('c1', 'TOKEN', undefined, 'main', { headers: {} } as any, res);
    expect(mtx.ensureStreamKey).not.toHaveBeenCalled();
    expect(mtx.whepUrl).not.toHaveBeenCalled();
  });

  it('逐台串行取流名（不 Promise.all）：前一台完成后才发起下一台——60 秒一拍的重复取流恒复用同一流名，封掉并发首拍铸出两个流名的窗口', async () => {
    mtx.isEnabled.mockReturnValue(true);
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([
      { id: 'c1', name: '开标室', sortOrder: 0 },
      { id: 'c2', name: '评标室', sortOrder: 1 },
    ]);
    // 每台注册都过一拍宏任务再返回：串行=起止交替；并发（Promise.all）=两个 start 挤在一起
    const events: string[] = [];
    mtx.ensureStreamKey.mockImplementation(async (_t: string, cam: string) => {
      events.push(`start:${cam}`);
      await new Promise((r) => setImmediate(r));
      events.push(`end:${cam}`);
      return `sm-${cam}`;
    });
    mtx.whepUrl.mockImplementation((k: string) => `http://localhost:8889/${k}/whep`);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.status).toBe('OK');
    expect(events).toEqual(['start:c1', 'end:c1', 'start:c2', 'end:c2']);
  });
});
