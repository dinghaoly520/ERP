import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { sanitizeHtmlContent } from '../common/html-sanitize.util';

/**
 * 全局键值配置读写。富文本值写入时统一消毒（防存储型 XSS，与公告一致）。
 */
@Injectable()
export class SystemConfigService {
  constructor(private prisma: PrismaService) {}

  async get(key: string) {
    return this.prisma.systemConfig.findUnique({ where: { key } });
  }

  /**
   * 富文本键写入（写时消毒防存储型 XSS）。机器消费的 JSON 键勿走本方法——
   * sanitizeHtmlContent 会把 `&`→`&amp;`、剥除 `<...>` 序列，静默破坏 JSON（读取侧
   * 掩码展示，联网时才发现、不可诊断）。2026-08 监督推送配置曾为此专设不消毒的
   * setRaw，该特性 2026-12-09 下线后已无此类键；现役机器值写方（阳光采购留痕、
   * SASAC 凭证）不经本服务，直接 prisma.systemConfig.upsert。
   */
  async set(key: string, value: string, updatedBy?: string) {
    const sanitized = sanitizeHtmlContent(value);
    return this.prisma.systemConfig.upsert({
      where: { key },
      update: { value: sanitized, updatedBy: updatedBy ?? null },
      create: { key, value: sanitized, updatedBy: updatedBy ?? null },
    });
  }
}
