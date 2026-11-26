import { ExecutionContext, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiOperation } from '@nestjs/swagger';
import { RequestMetaGuard } from './request-meta.guard';
import { getHandlerMeta } from './request-meta.util';

class ProbeController {
  @ApiOperation({ summary: '真实摘要' })
  @Get()
  load() {}

  @Get()
  plain() {}
}

describe('元信息守卫（设计稿 6.5）', () => {
  const guard = new RequestMetaGuard(new Reflector());
  const run = (req: any, handler: () => void) =>
    guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => ProbeController } as unknown as ExecutionContext);

  it('一进来就把 控制器.方法、路由模式、中文动作挂到请求上，并放行', () => {
    const req: any = { method: 'GET', route: { path: '/api/user-settings' } };
    expect(run(req, ProbeController.prototype.load)).toBe(true);
    expect(getHandlerMeta(req)).toEqual({ handler: 'ProbeController.load', route: '/api/user-settings', action: '读取个人设置' });
  });

  it('没有摘要的路由取纠偏表；没有路由信息时只挂处理器', () => {
    const req: any = { method: 'GET', route: { path: '/api/time' } };
    run(req, ProbeController.prototype.plain);
    expect(getHandlerMeta(req)).toEqual({ handler: 'ProbeController.plain', route: '/api/time', action: '服务器时间' });
    const bare: any = { method: 'GET' };
    expect(run(bare, ProbeController.prototype.plain)).toBe(true);
    expect(getHandlerMeta(bare)).toEqual({ handler: 'ProbeController.plain' });
  });
});
