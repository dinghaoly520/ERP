import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Request } from 'express';
import { SasacService } from './sasac.service';

/** 对外提取接口签名守卫（2026-11-30 spec §5.1）：
 *  X-App-Key + X-Timestamp（毫秒，±5 分钟）+ X-Sign = hex(HMAC-SHA256(AppSecret, "METHOD\n路径\n时间戳"))
 *  路径含全局前缀 /api、不含查询串。失败落访问日志后抛 401 SASAC_AUTH_FAILED；可选 IP 白名单 → 403。 */

const TIMESTAMP_WINDOW_MS = 5 * 60_000;
const AUTH_FAILED = { error: '签名校验失败', code: 'SASAC_AUTH_FAILED' };

function header(req: Request, name: string): string {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

@Injectable()
export class SasacOpenAuthGuard implements CanActivate {
  constructor(private readonly sasac: SasacService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const started = Date.now();
    const appKey = header(req, 'x-app-key');
    const reject = async (ex: UnauthorizedException | ForbiddenException): Promise<never> => {
      await this.sasac.recordAccess({ appKey, ip: req.ip, method: req.method, path: req.path, statusCode: ex.getStatus(), durationMs: Date.now() - started });
      throw ex;
    };

    const allow = (process.env.SASAC_OPEN_IP_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allow.length > 0 && !allow.includes(req.ip ?? '')) {
      return reject(new ForbiddenException({ error: 'IP 不在白名单', code: 'SASAC_IP_FORBIDDEN' }));
    }

    const ts = header(req, 'x-timestamp');
    const sign = header(req, 'x-sign').toLowerCase();
    if (!appKey || !/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/.test(sign)) return reject(new UnauthorizedException(AUTH_FAILED));
    if (Math.abs(Date.now() - Number(ts)) > TIMESTAMP_WINDOW_MS) return reject(new UnauthorizedException(AUTH_FAILED));

    const secret = await this.sasac.findSecretByKey(appKey);
    if (!secret) return reject(new UnauthorizedException(AUTH_FAILED));
    const expected = createHmac('sha256', secret).update(`${req.method}\n${req.path}\n${ts}`).digest();
    if (!timingSafeEqual(expected, Buffer.from(sign, 'hex'))) return reject(new UnauthorizedException(AUTH_FAILED));
    return true;
  }
}
