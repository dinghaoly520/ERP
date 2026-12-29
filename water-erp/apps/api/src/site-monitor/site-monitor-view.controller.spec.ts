import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '谈判采购001', stage: 'OPENING' };

describe('SiteMonitorViewController', () => {
  const svc = { getViewState: jest.fn(), listCamerasForView: jest.fn(), getSnapshot: jest.fn(), isEnabled: jest.fn() };
  const tok = { validate: jest.fn(), logView: jest.fn() };
  let ctrl: SiteMonitorViewController;
  const res = { setHeader: jest.fn() } as any;

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ controllers: [SiteMonitorViewController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : ({} as any)))
      .compile();
    ctrl = ref.get(SiteMonitorViewController);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    // 应急总闸缺省开着：resetAllMocks 会把实现清掉（返回 undefined=假值=关闸），这里钉回「开」
    svc.isEnabled.mockResolvedValue(true);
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
});
