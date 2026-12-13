/* 专家库管理端角色收窄（2026-12-11 用户裁定，审计 M4-2）
   `ExpertAdminController` 类默认从 admin/bid_host/leader/staff 收窄为 admin/leader/staff——
   专家库列表/详情（PII 默认掩码）/导出（明文电话+身份证）等读端 ：3007 现场端不再放行；
   :3007 仅有的两个消费点（`GET projects/:projectId/memos`、`GET …/memos/:memoId/ink`，评标
   管理 tab 的专家备忘/笔迹原图）在方法级保留 bid_host（RolesGuard 走 getAllAndOverride，
   方法元数据覆盖类）。本文件读装饰器落下的路由元数据钉住这组口径——类默认或两条备忘路由
   任一漂移都会红；方法级元数据的阳性对照取「与类默认不同」的 memos 两条（reveal 的方法级
   覆盖自 12-11 收窄后与类默认一致，不再能证明列举有效）。 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ExpertAdminController } from './expert-admin.controller';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

const VERB_OF = new Map<number, string>(
  (Object.keys(RequestMethod) as string[])
    .filter((k) => Number.isNaN(Number(k)))
    .map((k) => [RequestMethod[k as keyof typeof RequestMethod] as unknown as number, k]),
);

/** 控制器原型上「方法名 → { 谓词, 路径, 角色元数据 }」——读的是装饰器元数据，与 RolesGuard 同源。 */
function routeMetaOf(controller: { prototype: object }) {
  const proto = controller.prototype as Record<string, unknown>;
  const out: Array<{ name: string; route: string; methodRoles?: string[] }> = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const handler = proto[name] as object;
    if (typeof handler !== 'function' || Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue;
    const method = Reflect.getMetadata(METHOD_METADATA, handler) as number;
    out.push({
      name,
      route: `${VERB_OF.get(method) ?? `未知(${method})`} ${Reflect.getMetadata(PATH_METADATA, handler)}`,
      methodRoles: Reflect.getMetadata(ROLES_KEY, handler),
    });
  }
  return out;
}

describe('专家库管理端角色收窄（2026-12-11，M4-2）', () => {
  const routes = routeMetaOf(ExpertAdminController);

  it('类默认角色不含 bid_host（admin/leader/staff）', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ExpertAdminController)).toEqual(['admin', 'leader', 'staff']);
  });

  it('导出与列表/详情读端没有自己的 @Roles——吃类默认（即已无 bid_host）', () => {
    // 详情是动态路由 `GET :id`（2026-12-11 评审补上——漏了它，有人给详情加方法级 bid_host 这里不会红）
    for (const route of ['GET export', 'GET /', 'GET :id']) {
      const found = routes.find((r) => r.route === route);
      expect(found).toBeDefined();
      expect(found!.methodRoles).toBeUndefined();
    }
  });

  it('两条备忘路由（:3007 评标管理 tab 消费点）方法级保留 bid_host', () => {
    // 兼作「读得到方法级元数据」的阳性对照——两条的方法级角色与类默认不同，列举失效会红
    for (const path of ['projects/:projectId/memos', 'projects/:projectId/memos/:memoId/ink']) {
      const route = routes.find((r) => r.route === `GET ${path}`);
      expect(route).toBeDefined();
      expect(route!.methodRoles).toEqual(['admin', 'bid_host', 'leader', 'staff']);
    }
  });

  it('reveal 的方法级声明与类默认一致（收窄史注记：12-11 前这里是方法级收窄，现在类默认已同宽）', () => {
    const reveal = routes.find((r) => r.name === 'revealField');
    expect(reveal?.methodRoles).toEqual(['admin', 'leader', 'staff']);
  });

  it('unconfirm-report 收窄为 admin（2026-12-13 评审：全库零前端调用方的维护动作，对齐 M4-2 去 bid_host）', () => {
    const route = routes.find((r) => r.name === 'unconfirmReport');
    expect(route).toBeDefined();
    expect(route!.methodRoles).toEqual(['admin']);
  });
});
