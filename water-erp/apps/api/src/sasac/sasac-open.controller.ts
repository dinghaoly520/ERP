import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { SasacOpenAuthGuard, profileOfPath } from './sasac-open-auth.guard';
import { SasacService } from './sasac.service';

/** 对外提取接口——两套独立接口（2026-12-01 用户裁定「水利厅的和国资委的应该做成不同的接口，不能混用」）：
 *  国资委 `sasac/open/v1`（SASAC）、水利厅 `sasac/open/shuili/v1`（SHUILI）；各自独立凭证、独立版本序列、独立访问日志。
 *  鉴权同一算法：X-App-Key + X-Timestamp + X-Sign=hex(HMAC-SHA256(AppSecret, "METHOD\n路径\n时间戳"))，路径含 /api 前缀。
 *  共用一套处理逻辑（下方基类），子类只差路由前缀。响应只含表格行 + version / publishedAt；每次请求落访问日志。 */

/** 同名查询参数出现多次时 Express 解析为数组——只取首个 */
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
/** 版本路径参数：无前导零、1–9 位（越界/可强转形态一律 404，不进 Prisma） */
const VERSION_PATH_RE = /^[1-9]\d{0,8}$/;

abstract class SasacOpenRoutes {
  protected abstract readonly profile: 'SASAC' | 'SHUILI';
  constructor(protected readonly sasac: SasacService) {}

  @Public()
  @Get('extract')
  extract(@Req() req: Request, @Query('companyId') companyId?: string | string[]) {
    return this.serve(req, first(companyId));
  }

  @Public()
  @Get('versions')
  async versions(@Req() req: Request, @Query('companyId') companyId?: string | string[]) {
    const started = Date.now();
    const r = await this.sasac.listVersions(first(companyId), this.profile);
    // 版本清单不是数据行——不记 rowCount（对接面板「行数」只对数据提取有意义，2026-12-01 用户质询「行数怎么是 1 2」定案）
    await this.sasac.recordAccess({
      profile: this.profile, appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: req.path,
      version: r.versions[0]?.version, statusCode: 200, durationMs: Date.now() - started,
    });
    return r;
  }

  @Public()
  @Get('versions/:version')
  async byVersion(@Req() req: Request, @Param('version') version: string, @Query('companyId') companyId?: string | string[]) {
    const started = Date.now();
    if (!VERSION_PATH_RE.test(version)) {
      // 格式/越界：不查库，但同样落 404 访问日志（与查无版本同口径）
      await this.sasac.recordAccess({ profile: this.profile, appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: req.path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({ error: '版本不存在', code: 'SASAC_VERSION_NOT_FOUND' });
    }
    return this.serve(req, first(companyId), Number(version));
  }

  private async serve(req: Request, companyId: string | undefined, version?: number) {
    const started = Date.now();
    const appKey = req.header('x-app-key') ?? '';
    const snap = await this.sasac.getSnapshot(companyId, version, this.profile);
    if (!snap) {
      await this.sasac.recordAccess({ profile: this.profile, appKey, ip: req.ip, method: req.method, path: req.path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({
        error: version !== undefined ? '版本不存在' : '尚未发布数据',
        code: version !== undefined ? 'SASAC_VERSION_NOT_FOUND' : 'SASAC_NOT_PUBLISHED',
      });
    }
    const rowCount = 'shuiliProjects' in snap
      ? snap.shuiliProjects.length + snap.shuiliProcess.length + snap.shuiliSuppliers.length
      : snap.projects.length + snap.suppliers.length + snap.orgTree.length;
    await this.sasac.recordAccess({
      profile: this.profile, appKey, ip: req.ip, method: req.method, path: req.path, version: snap.version, rowCount, statusCode: 200, durationMs: Date.now() - started,
    });
    return snap;
  }
}

/** 国资委接口（阳光采购平台等）：/api/sasac/open/v1 */
@UseGuards(SasacOpenAuthGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('sasac/open/v1')
export class SasacOpenController extends SasacOpenRoutes {
  // 显式构造器：Nest 按 design:paramtypes 注入，子类不声明构造器则没有元数据、注入不到 SasacService
  constructor(sasac: SasacService) { super(sasac); }
  protected readonly profile = 'SASAC' as const;
}

/** 水利厅接口：/api/sasac/open/shuili/v1（独立凭证 / 版本 / 访问日志） */
@UseGuards(SasacOpenAuthGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('sasac/open/shuili/v1')
export class SasacOpenShuiliController extends SasacOpenRoutes {
  constructor(sasac: SasacService) { super(sasac); }
  protected readonly profile = 'SHUILI' as const;
}

export { profileOfPath };
