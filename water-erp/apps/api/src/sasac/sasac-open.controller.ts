import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacService } from './sasac.service';
import { isSasacProfile, type SasacProfile } from './sasac-profiles';

/** 版本号路径参数原文校验：1–9 位数字、无前导零。上限 9 位（999999999 < Prisma Int 上限 2147483647）——
 *  越界整数（2147483648 / 1e21）到不了数据库；01 / 1.0 / +1 / 1e3 / 0x10 一律按版本不存在处理。 */
const VERSION_PATH_RE = /^[1-9]\d{0,8}$/;

/** 同名查询参数出现多次时 Express 解析为数组（?companyId=a&companyId=b）——只取首个，避免下游 .trim() 撞数组 500 */
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** 国资监管数据对外提取接口（2026-11-30 spec §5）：无登录、签名守卫、限流；
 *  响应只含表格行 + version / publishedAt；每次请求落访问日志（鉴权失败由守卫落）。 */
@UseGuards(SasacOpenAuthGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('sasac/open/v1')
export class SasacOpenController {
  constructor(private readonly sasac: SasacService) {}

  @Public()
  @Get('extract')
  extract(@Req() req: Request, @Query('companyId') companyId?: string | string[], @Query('profile') profile?: string | string[]) {
    return this.serve(req, first(companyId), undefined, profileOf(profile));
  }

  @Public()
  @Get('versions')
  async versions(@Req() req: Request, @Query('companyId') companyId?: string | string[], @Query('profile') profile?: string | string[]) {
    const started = Date.now();
    const r = await this.sasac.listVersions(first(companyId), profileOf(profile));
    await this.sasac.recordAccess({
      appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: loggedPath(req, profileOf(profile)),
      version: r.versions[0]?.version, rowCount: r.versions.length, statusCode: 200, durationMs: Date.now() - started,
    });
    return r;
  }

  @Public()
  @Get('versions/:version')
  async byVersion(@Req() req: Request, @Param('version') version: string, @Query('companyId') companyId?: string | string[], @Query('profile') profile?: string | string[]) {
    const started = Date.now();
    if (!VERSION_PATH_RE.test(version)) {
      // 格式/越界：不查库，但同样落 404 访问日志（与查无版本同口径）
      await this.sasac.recordAccess({ appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: req.path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({ error: '版本不存在', code: 'SASAC_VERSION_NOT_FOUND' });
    }
    return this.serve(req, first(companyId), Number(version), profileOf(profile));
  }

  private async serve(req: Request, companyId: string | undefined, version?: number, profile: SasacProfile = 'SASAC') {
    const started = Date.now();
    const appKey = req.header('x-app-key') ?? '';
    const path = loggedPath(req, profile);
    const snap = await this.sasac.getSnapshot(companyId, version, profile);
    if (!snap) {
      await this.sasac.recordAccess({ appKey, ip: req.ip, method: req.method, path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({
        error: version !== undefined ? '版本不存在' : '尚未发布数据',
        code: version !== undefined ? 'SASAC_VERSION_NOT_FOUND' : 'SASAC_NOT_PUBLISHED',
      });
    }
    const rowCount = 'shuiliProjects' in snap
      ? snap.shuiliProjects.length + snap.shuiliProcess.length + snap.shuiliSuppliers.length
      : snap.projects.length + snap.suppliers.length + snap.orgTree.length;
    await this.sasac.recordAccess({
      appKey, ip: req.ip, method: req.method, path, version: snap.version, rowCount, statusCode: 200, durationMs: Date.now() - started,
    });
    return snap;
  }
}

/** profile 查询参数归一：缺省 SASAC（国资委）；SHUILI=水利厅三张表 */
function profileOf(v: string | string[] | undefined): SasacProfile {
  const s = Array.isArray(v) ? v[0] : v;
  return isSasacProfile(s) ? s : 'SASAC';
}

/** 访问日志路径：水利厅带 ?profile=SHUILI 标记（两口径共用接口与凭证，靠查询参数区分） */
function loggedPath(req: Request, profile: SasacProfile): string {
  return profile === 'SASAC' ? req.path : `${req.path}?profile=${profile}`;
}
