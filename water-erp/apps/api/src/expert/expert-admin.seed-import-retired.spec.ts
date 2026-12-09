/* 「从种子导入专家」已下线（2026-12-08，审计第 4 处，封 M1-1）
   `POST /expert-admin/import-from-seed` 读的是废弃快照 `User.json` / `ExpertProfile.json`（旧 187 名专家的个人信息），
   全程没有审计留痕，工作台也没有调用方（只在 proxy.ts 的慢路径白名单里出现）。整条通道删除，不留回 400 的墓碑——请求回 Nest 的 404：
   - 控制器上的路由处理方法；
   - 服务方法 `importFromSeed` 与只给它用的两个引入（`readFileSync`、`node:path` 的 `join`）；
   - 工作台 `proxy.ts` 的白名单项（由工作台的 expert-roster-audit.test.ts 守）。
   录入与 CSV 导入不受影响。本文件钉住「删干净了、没有被抄回来」，并用仍在用的路由与方法作阳性对照——
   对照不成立，说明列举方式失效，同样会红。 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { ExpertAdminController } from './expert-admin.controller';
import { ExpertAdminService } from './expert-admin.service';

const VERB_OF = new Map<number, string>(
  (Object.keys(RequestMethod) as string[])
    .filter((k) => Number.isNaN(Number(k)))
    .map((k) => [RequestMethod[k as keyof typeof RequestMethod] as unknown as number, k]),
);

/** 把控制器上的全部路由列成「方法 路径」——读的是装饰器落下的元数据，与真实路由表同源。 */
function listRoutes(controller: { prototype: object }): string[] {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => {
      const handler = proto[name];
      return typeof handler === 'function' && Reflect.getMetadata(PATH_METADATA, handler) !== undefined;
    })
    .map((name) => {
      const handler = proto[name] as object;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as number;
      return `${VERB_OF.get(method) ?? `未知方法(${method})`} ${Reflect.getMetadata(PATH_METADATA, handler)}`;
    });
}

describe('「从种子导入专家」已下线（2026-12-08）', () => {
  it('路由表里没有 import-from-seed；录入、CSV 导入、清空名单、批量画像的路由都还在（阳性对照）', () => {
    const prefix = Reflect.getMetadata(PATH_METADATA, ExpertAdminController);
    expect(prefix).toBe('expert-admin');
    const routes = listRoutes(ExpertAdminController);

    // 阳性对照：列举认得出装饰器——这几条在，「不在」才说明是删了
    expect(routes).toEqual(
      expect.arrayContaining([
        'POST import-csv',
        'POST import-batch-approve',
        'POST clear-expert-roster',
        'POST extract/profiles',
      ]),
    );
    expect(routes.filter((r) => /import-from-seed/.test(r))).toEqual([]);
  });

  it('服务层没有 importFromSeed；录入与 CSV 导入还在', () => {
    const proto = ExpertAdminService.prototype as unknown as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(proto, 'importFromSeed')).toBeUndefined();
    expect(typeof proto.createExpert).toBe('function');
    expect(typeof proto.importCsv).toBe('function');
  });

  it('源码绊线：控制器与服务里（注释不算）不再出现已退役的名字，服务里不再读名单文件', () => {
    const RETIRED = [/\bimportFromSeed\b/, /\bimport-from-seed\b/, /\breadFileSync\(/];
    const hits: string[] = [];
    for (const rel of ['expert/expert-admin.controller.ts', 'expert/expert-admin.service.ts']) {
      const code = stripComments(readFileSync(join(__dirname, '..', rel), 'utf8'));
      expect([rel, code.length > 1000]).toEqual([rel, true]); // 读到的不是空文件
      for (const pattern of RETIRED) {
        if (pattern.test(code)) hits.push(`${rel}：${pattern.source}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
