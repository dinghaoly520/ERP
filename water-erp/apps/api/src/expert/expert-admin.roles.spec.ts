/* 专家库管理端角色收窄（2026-12-11 用户裁定，审计 M4-2）
   `ExpertAdminController` 类默认从 admin/bid_host/leader/staff 收窄为 admin/leader/staff——
   专家库列表/详情/导出（明文电话+身份证）等读端 ：3007 现场端不再放行；:3007 仅有的两个
   消费点（`GET projects/:projectId/memos`、`GET …/memos/:memoId/ink`，评标管理 tab 的
   专家备忘/笔迹原图）在方法级保留 bid_host（RolesGuard 走 getAllAndOverride，方法元数据覆盖类）。
   本文件读装饰器落下的路由元数据钉住这组口径——类默认或两条备忘路由任一漂移都会红；
   仍带方法级覆盖的 reveal（admin/leader/staff）作阳性对照，证明「读得到方法级元数据」。 */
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
    const exportRoute = routes.find((r) => r.route === 'GET export');
    expect(exportRoute).toBeDefined();
    expect(exportRoute!.methodRoles).toBeUndefined();
    const listRoute = routes.find((r) => r.route === 'GET /'); // @Get() 无参 → 路径元数据为 '/'
    expect(listRoute).toBeDefined();
    expect(listRoute!.methodRoles).toBeUndefined();
  });

  it('两条备忘路由（:3007 评标管理 tab 消费点）方法级保留 bid_host', () => {
    for (const path of ['projects/:projectId/memos', 'projects/:projectId/memos/:memoId/ink']) {
      const route = routes.find((r) => r.route === `GET ${path}`);
      expect(route).toBeDefined();
      expect(route!.methodRoles).toEqual(['admin', 'bid_host', 'leader', 'staff']);
    }
  });

  it('阳性对照：reveal 的方法级收窄（admin/leader/staff）仍读得到——元数据列举没失效', () => {
    const reveal = routes.find((r) => r.name === 'revealField');
    expect(reveal?.methodRoles).toEqual(['admin', 'leader', 'staff']);
  });
});
