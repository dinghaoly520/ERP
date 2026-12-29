import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '谈判采购001', stage: 'OPENING' };

describe('SiteMonitorViewController', () => {
  const svc = { getViewState: jest.fn(), listCamerasForView: jest.fn(), getSnapshot: jest.fn() };
  const tok = { validate: jest.fn(), logView: jest.fn() };
  let ctrl: SiteMonitorViewController;
  const res = { setHeader: jest.fn() } as any;

  beforeAll(async () => {
    const ref = await Test.createTestingModule({ controllers: [SiteMonitorViewController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : ({} as any)))
      .compile();
    ctrl = ref.get(SiteMonitorViewController);
  });

  beforeEach(() => { jest.resetAllMocks(); });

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
});
