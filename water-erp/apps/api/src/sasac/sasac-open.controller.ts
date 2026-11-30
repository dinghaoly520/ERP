import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacService } from './sasac.service';

/** 国资监管数据对外提取接口（2026-11-30 spec §5）：无登录、签名守卫、限流；
 *  响应只含表格行 + version / publishedAt；每次请求落访问日志（鉴权失败由守卫落）。 */
@UseGuards(SasacOpenAuthGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('sasac/open/v1')
export class SasacOpenController {
  constructor(private readonly sasac: SasacService) {}

  @Public()
  @Get('extract')
  extract(@Req() req: Request, @Query('companyId') companyId?: string) {
    return this.serve(req, companyId);
  }

  @Public()
  @Get('versions')
  async versions(@Req() req: Request, @Query('companyId') companyId?: string) {
    const started = Date.now();
    const r = await this.sasac.listVersions(companyId);
    await this.sasac.recordAccess({
      appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: req.path,
      version: r.versions[0]?.version, rowCount: r.versions.length, statusCode: 200, durationMs: Date.now() - started,
    });
    return r;
  }

  @Public()
  @Get('versions/:version')
  byVersion(@Req() req: Request, @Param('version') version: string, @Query('companyId') companyId?: string) {
    const n = Number(version);
    if (!Number.isInteger(n) || n < 1) throw new NotFoundException({ error: '版本不存在', code: 'SASAC_VERSION_NOT_FOUND' });
    return this.serve(req, companyId, n);
  }

  private async serve(req: Request, companyId: string | undefined, version?: number) {
    const started = Date.now();
    const appKey = req.header('x-app-key') ?? '';
    const snap = await this.sasac.getSnapshot(companyId, version);
    if (!snap) {
      await this.sasac.recordAccess({ appKey, ip: req.ip, method: req.method, path: req.path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({
        error: version !== undefined ? '版本不存在' : '尚未发布数据',
        code: version !== undefined ? 'SASAC_VERSION_NOT_FOUND' : 'SASAC_NOT_PUBLISHED',
      });
    }
    const rowCount = snap.projects.length + snap.suppliers.length + snap.orgTree.length;
    await this.sasac.recordAccess({
      appKey, ip: req.ip, method: req.method, path: req.path, version: snap.version, rowCount, statusCode: 200, durationMs: Date.now() - started,
    });
    return snap;
  }
}
