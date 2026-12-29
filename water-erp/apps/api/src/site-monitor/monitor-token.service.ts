import * as crypto from 'crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const DEFAULT_TTL_HOURS = 4;
const MAX_TTL_HOURS = 72;

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface IssueTokenInput {
  projectId: string;
  note: string;
  ttlHours?: number;
  actorId: string;
  actorName: string;
  ip: string | null;
  ua: string | null;
}

@Injectable()
export class MonitorTokenService {
  constructor(private readonly prisma: PrismaService) {}

  async issue(input: IssueTokenInput) {
    const ttl = input.ttlHours ?? DEFAULT_TTL_HOURS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_HOURS) {
      throw new BadRequestException('有效期须为 1~72 小时内的整数');
    }
    const project = await this.prisma.bidProject.findUnique({ where: { id: input.projectId }, select: { id: true } });
    if (!project) throw new NotFoundException('关联的投标项目不存在');
    if (!input.note?.trim()) throw new BadRequestException('发放对象说明不能为空');

    const token = crypto.randomBytes(24).toString('base64url');
    const row = await this.prisma.monitorAccessToken.create({
      data: {
        tokenHash: hashToken(token),
        projectId: input.projectId,
        note: input.note.trim(),
        createdById: input.actorId,
        createdByName: input.actorName,
        expiresAt: new Date(Date.now() + ttl * 3600_000),
      },
    });
    await this.prisma.monitorAccessLog.create({ data: { tokenId: row.id, action: 'issue', ip: input.ip ?? '', ua: input.ua ?? null } });
    await this.prisma.auditLog.create({
      data: {
        userId: input.actorId,
        action: 'SITE_MONITOR_TOKEN_ISSUE',
        resourceType: 'monitor_access_token',
        resourceId: row.id,
        details: { projectId: input.projectId, note: input.note.trim(), ttlHours: ttl },
        ipAddress: input.ip ?? null,
        userAgent: input.ua ?? null,
      },
    });
    // 完整令牌只在签发响应出现这一次（库中无明文）
    return { id: row.id, token, path: `/bid/supervision?t=${token}`, expiresAt: row.expiresAt.toISOString() };
  }

  async validate(token: string | null | undefined) {
    if (!token) return null;
    const row = await this.prisma.monitorAccessToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) return null;
    return row;
  }

  async revoke(id: string, actorId: string, ip: string | null, ua: string | null) {
    const row = await this.prisma.monitorAccessToken.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('链接不存在');
    const updated = await this.prisma.monitorAccessToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (updated.count > 0) {
      await this.prisma.monitorAccessLog.create({ data: { tokenId: id, action: 'revoke', ip: ip ?? '', ua: ua ?? null } });
      await this.prisma.auditLog.create({
        data: {
          userId: actorId, action: 'SITE_MONITOR_TOKEN_REVOKE', resourceType: 'monitor_access_token', resourceId: id,
          details: { projectId: row.projectId }, ipAddress: ip ?? null, userAgent: ua ?? null,
        },
      });
    } // 已吊销则幂等返回
  }

  /** 观看留痕：同令牌同摄像机每分钟至多 1 条（防轮询刷表）；lastViewAt/viewCount 与留痕同节奏维护 */
  async logView(tokenRowId: string, cameraId: string, ip: string, ua: string | null) {
    const recent = await this.prisma.monitorAccessLog.findFirst({
      where: { tokenId: tokenRowId, cameraId, action: 'view', createdAt: { gte: new Date(Date.now() - 60_000) } },
      select: { id: true },
    });
    if (recent) return;
    await this.prisma.monitorAccessLog.create({ data: { tokenId: tokenRowId, cameraId, action: 'view', ip, ua: ua ? ua.slice(0, 200) : null } });
    await this.prisma.monitorAccessToken.update({ where: { id: tokenRowId }, data: { lastViewAt: new Date(), viewCount: { increment: 1 } } });
  }
}
