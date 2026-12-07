/* 旧方式（dual-v2）存量补传已退役（2026-12-07，136m 续）
   2026-12-04 关掉旧方式的投递入口时，开标期补传 `reupload-dual` 因为「生产可能还有在途的旧方式投递」留着；
   2026-12-07 确认生产库没有这类投递行，整条通道删除：
   - 路由 `POST /supplier-portal/bid-submissions/:projectId/reupload-dual`——整个删掉，不留回 400 的墓碑；
   - 服务层 `reuploadDualEnvelope` 与只给它用的时点闸 `findActiveUnexpiredCert`；
   - dual-v2 投递/补传专用的两个服务端原语 `DualEnvelopeService.verifySignature` / `assertEnvelopeIntact`。
   新版（dual-v3）的补传、开标读端对旧方式存量记录的解密都不受影响。
   本文件钉住「删干净了、没有被抄回来」，并用仍在用的路由与方法作阳性对照——对照不成立，说明列举方式失效，同样会红。 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { SupplierPortalController } from './supplier-portal.controller';
import { SupplierPortalService } from './supplier-portal.service';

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

describe('旧方式（dual-v2）存量补传已退役（2026-12-07）', () => {
  const SUBMIT_DIR = 'bid-submissions/:projectId';

  it('路由表里没有 reupload-dual；递交与新版补传的路由都还在（阳性对照）', () => {
    const prefix = Reflect.getMetadata(PATH_METADATA, SupplierPortalController);
    expect(prefix).toBe('supplier-portal');
    const routes = listRoutes(SupplierPortalController);

    // 阳性对照：列举认得出装饰器——这几条在，「不在」才说明是删了
    expect(routes).toEqual(
      expect.arrayContaining([
        `POST ${SUBMIT_DIR}/submit`,
        `POST ${SUBMIT_DIR}/reupload-v3`,
        `GET ${SUBMIT_DIR}/reupload-context`,
        `POST ${SUBMIT_DIR}/decrypt-upload`,
      ]),
    );
    expect(routes.filter((r) => r.endsWith('/reupload-dual'))).toEqual([]);
  });

  it('服务层没有 reuploadDualEnvelope 与 findActiveUnexpiredCert；新版补传的两个方法还在', () => {
    const proto = SupplierPortalService.prototype as unknown as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(proto, 'reuploadDualEnvelope')).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(proto, 'findActiveUnexpiredCert')).toBeUndefined();
    expect(typeof proto.getReuploadContext).toBe('function');
    expect(typeof proto.reuploadBidV3).toBe('function');
  });

  it('dual-v2 投递/补传专用的两个服务端原语已删；开标读端与新版在用的都还在', () => {
    const proto = DualEnvelopeService.prototype as unknown as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(proto, 'verifySignature')).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(proto, 'assertEnvelopeIntact')).toBeUndefined();
    for (const name of [
      'decryptOuterFile', // 主持端对旧方式存量记录剥外层
      'verifyFieldsCommit', // 旧方式存量记录解密上传的字段承诺闸
      'decryptOuterFileV3',
      'unwrapOuterDekV3',
      'decryptOuterStreamV3',
    ]) {
      expect([name, typeof proto[name]]).toEqual([name, 'function']);
    }
  });

  it('源码绊线：四个相关文件的代码里（注释不算）不再出现已退役的名字', () => {
    const RETIRED = [/\breuploadDualEnvelope\b/, /\breupload-dual\b/, /\bfindActiveUnexpiredCert\b/, /\bassertEnvelopeIntact\b/];
    const hits: string[] = [];
    for (const rel of [
      'supplier-portal/supplier-portal.service.ts',
      'supplier-portal/supplier-portal.controller.ts',
      'common/crypto/dual-envelope.service.ts',
      'bid/bid-decrypt.service.ts',
    ]) {
      const code = stripComments(readFileSync(join(__dirname, '..', rel), 'utf8'));
      expect([rel, code.length > 1000]).toEqual([rel, true]); // 读到的不是空文件
      for (const pattern of RETIRED) {
        if (pattern.test(code)) hits.push(`${rel}：${pattern.source}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
