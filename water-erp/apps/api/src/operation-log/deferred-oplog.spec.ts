import type { Request } from 'express';
import { isOplogDeferred, markOplogDeferred, registerDeferredOplog, settleDeferredOplog } from './deferred-oplog';

const req = () => ({}) as Request;

describe('deferred oplog handshake', () => {
  it('未标记转后台：登记与结束都不触发记录', () => {
    const r = req(); const record = jest.fn();
    expect(isOplogDeferred(r)).toBe(false);
    registerDeferredOplog(r, record);
    expect(settleDeferredOplog(r, { status: 200, error: null })).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  it('先登记记录函数、后结束：结束时补记一次', () => {
    const r = req(); markOplogDeferred(r); const record = jest.fn();
    registerDeferredOplog(r, record);
    expect(settleDeferredOplog(r, { status: 400, error: new Error('x') })).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(400, expect.any(Error));
  });
  it('先结束、后登记：登记时补记一次（任务在外层拦截器响应之前就结束了）', () => {
    const r = req(); markOplogDeferred(r); const record = jest.fn();
    expect(settleDeferredOplog(r, { status: 200, error: null })).toBe(false);
    registerDeferredOplog(r, record);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(200, null);
  });
  it('重复结束或重复登记不重复记录', () => {
    const r = req(); markOplogDeferred(r); const record = jest.fn();
    registerDeferredOplog(r, record);
    settleDeferredOplog(r, { status: 200, error: null });
    settleDeferredOplog(r, { status: 500, error: null });
    registerDeferredOplog(r, record);
    expect(record).toHaveBeenCalledTimes(1);
  });
  it('记录函数里重入结束回调：不会把同一个结局记第二次', () => {
    const r = req(); markOplogDeferred(r);
    const record = jest.fn(() => { settleDeferredOplog(r, { status: 500, error: null }); });
    registerDeferredOplog(r, record);
    settleDeferredOplog(r, { status: 200, error: null });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(200, null);
  });
});
