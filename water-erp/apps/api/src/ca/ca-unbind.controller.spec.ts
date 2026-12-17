/**
 * 取消 CA 证书绑定的路由（2026-12-16）。
 *
 * 路径按契约第 27 条：POST /api/supplier-portal/profile/cert/:id/revoke，请求体只有凭据证明。
 * 守的是四件容易悄悄走样的事：路由与角色、请求体字段的校验装饰器（全局校验管道会剥掉没装饰器的字段，
 * 剥掉以后接口只会回「密码验证已失效」）、入参怎么交给服务、模块有没有登记。
 */
import { RequestMethod } from '@nestjs/common';
import { MODULE_METADATA, PATH_METADATA, METHOD_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { CaModule } from './ca.module';
import { CaReauthDto } from './ca-auth.controller';
import { CaRevokeDto, CaUnbindController } from './ca-unbind.controller';

const revoke = CaUnbindController.prototype.revoke;

describe('取消绑定：路由与角色', () => {
  test('POST /api/supplier-portal/profile/cert/:id/revoke，成功回 200', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CaUnbindController)).toBe('supplier-portal/profile/cert');
    expect(Reflect.getMetadata(PATH_METADATA, revoke)).toBe(':id/revoke');
    expect(Reflect.getMetadata(METHOD_METADATA, revoke)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, revoke)).toBe(200);
  });

  test('只有供应商角色能调，不是公开接口', () => {
    expect(Reflect.getMetadata(ROLES_KEY, revoke)).toEqual(['supplier']);
    expect(Reflect.getMetadata(ROLES_KEY, CaUnbindController)).toBeUndefined();
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, revoke)).toBeUndefined();
  });
});

describe('取消绑定：请求体', () => {
  const parse = (body: Record<string, unknown>) => {
    const dto = plainToInstance(CaRevokeDto, body);
    const errors = validateSync(dto, { whitelist: true });
    return { dto, errors };
  };

  test('只认 credentialProofId 一个字段，带校验装饰器——没装饰器会被校验管道悄悄剥掉', () => {
    const { dto, errors } = parse({ credentialProofId: 'ca-proof-123456' });

    expect(errors).toEqual([]);
    expect(dto.credentialProofId).toBe('ca-proof-123456');
  });

  test('太短、太长都报错；多出来的字段被剥掉', () => {
    expect(parse({ credentialProofId: 'short' }).errors).toHaveLength(1);
    expect(parse({ credentialProofId: 'x'.repeat(129) }).errors).toHaveLength(1);
    expect(parse({}).errors).toHaveLength(1);

    const smuggled = parse({ credentialProofId: 'ca-proof-123456', supplierId: 'sup-other' }).dto as unknown as Record<string, unknown>;
    expect(smuggled.supplierId).toBeUndefined();
  });
});

describe('取消绑定：入参怎么交给服务', () => {
  test('路径上的绑定编号、登录账号、凭据证明、来源地址与浏览器', async () => {
    const calls: unknown[] = [];
    const service = { revoke: async (input: unknown) => { calls.push(input); return { done: true }; } };
    const ctl = new CaUnbindController(service as never);
    const req = {
      user: { sub: 'user-1' },
      headers: { 'x-forwarded-for': '10.0.0.8, 10.0.0.1', 'user-agent': 'ua/1' },
    };

    const result = await ctl.revoke('bind-1', { credentialProofId: 'ca-proof-123456' }, req as never);

    expect(calls).toEqual([{
      userId: 'user-1', bindingId: 'bind-1', credentialProofId: 'ca-proof-123456', ipAddress: '10.0.0.8', userAgent: 'ua/1',
    }]);
    expect(result).toEqual({ done: true });
  });
});

describe('取消绑定：前一步的重证接口收得下页面发的那一种请求', () => {
  // 页面验密码时发的是 { password, action: 'revoke', targetBindingId, expectedActiveBindingId }。
  // 会挂的改动：重证接口的动作清单去掉 revoke，或不认目标绑定这两个字段（校验管道会把没装饰器的字段悄悄剥掉）
  const parse = (body: Record<string, unknown>) => validateSync(plainToInstance(CaReauthDto, body), { whitelist: true });

  test('动作 revoke、带目标绑定：通过校验，两个字段都留着', () => {
    const dto = plainToInstance(CaReauthDto, { password: 'pw', action: 'revoke', targetBindingId: 'bind-1', expectedActiveBindingId: 'bind-1' });

    expect(validateSync(dto, { whitelist: true })).toEqual([]);
    expect(dto).toMatchObject({ password: 'pw', action: 'revoke', targetBindingId: 'bind-1', expectedActiveBindingId: 'bind-1' });
  });

  test('动作不在清单里：报错', () => {
    expect(parse({ password: 'pw', action: 'unbind' })).toHaveLength(1);
  });
});

describe('取消绑定：模块登记', () => {
  test('控制器与服务都在 CA 模块里登记（读的是 Nest 启动时读的那份元数据；漏了启动即崩或路由 404）', () => {
    const controllers = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, CaModule) as Array<{ name: string }>).map((c) => c.name);
    const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CaModule) as unknown[]).map((p) =>
      typeof p === 'function' ? p.name : String((p as { provide: unknown }).provide),
    );

    expect(controllers).toContain('CaUnbindController');
    expect(providers).toContain('CaUnbindService');
  });
});
