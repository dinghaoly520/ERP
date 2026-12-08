import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { stripComments } from '../../test/helpers/strip-comments';
import { assertAnnouncementEditable } from './announcement-authorship.util';

/** 公告发布人编辑闸（2026-12-08 用户裁定，spec 2026-12-08-announcement-author-only-edit）：
 *  仅发布人本人账号可编辑——其他人（含 admin）403；authorId 空留 admin 兜底维护口。 */
const mkPrisma = (authorId: string | null | undefined) => ({
  announcement: { findUnique: jest.fn().mockResolvedValue(authorId === undefined ? null : { authorId }) },
});

const user = (sub: string, role: string) => ({ sub, username: sub, role });

describe('assertAnnouncementEditable', () => {
  it('发布人本人 → 放行', async () => {
    const prisma = mkPrisma('u-1');
    await expect(assertAnnouncementEditable(prisma as never, 'a-1', user('u-1', 'staff'))).resolves.toBeUndefined();
  });

  it('他人（同公司同事/leader）→ 403 ANNOUNCEMENT_AUTHOR_ONLY', async () => {
    const prisma = mkPrisma('u-1');
    const err = await assertAnnouncementEditable(prisma as never, 'a-1', user('u-2', 'staff')).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({ code: 'ANNOUNCEMENT_AUTHOR_ONLY', error: '仅公告发布人可以编辑该公告' });
  });

  it('admin 改他人公告 → 同样 403（不豁免，对齐 PmiOwnershipGuard 先例）', async () => {
    const prisma = mkPrisma('u-1');
    await expect(assertAnnouncementEditable(prisma as never, 'a-1', user('admin-1', 'admin'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('authorId 为空 + admin → 放行（系统链路/存量兜底维护口）', async () => {
    const prisma = mkPrisma(null);
    await expect(assertAnnouncementEditable(prisma as never, 'a-1', user('admin-1', 'admin'))).resolves.toBeUndefined();
  });

  it('authorId 为空 + 非 admin → 403（提示走管理员）', async () => {
    const prisma = mkPrisma(null);
    const err = await assertAnnouncementEditable(prisma as never, 'a-1', user('u-2', 'leader')).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({ code: 'ANNOUNCEMENT_AUTHOR_ONLY', error: '该公告无发布人记录，仅系统管理员可以编辑' });
  });

  it('公告不存在 → 404 NOT_FOUND', async () => {
    const prisma = mkPrisma(undefined);
    const err = await assertAnnouncementEditable(prisma as never, 'a-x', user('u-1', 'staff')).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
  });
});

/** 接线绊线：编辑面 8 端点必须挂发布人闸；hide/offline/restore/remove 是治理动作不挂
 *  （定时重复草稿处理流要求经办人能隐藏他人待发草稿，2026-11-24 裁定）。 */
describe('发布人编辑闸接线', () => {
  const src = stripComments(readFileSync(join(__dirname, 'announcement.controller.ts'), 'utf8'));

  const GATED = new Map<string, string>([
    ['update', 'assertAnnouncementEditable'],
    ['addAttachment', 'assertAnnouncementEditable'],
    ['removeAttachment', 'assertAttachmentEditable'], // 附件反查公告径
    ['uploadBidDocument', 'assertAnnouncementEditable'],
    ['updateBidDocument', 'assertAnnouncementEditable'],
    ['confirmPayment', 'assertAnnouncementEditable'],
    ['removeBidDocument', 'assertAnnouncementEditable'],
    ['generateSummary', 'assertAnnouncementEditable'],
  ]);

  test.each([...GATED.entries()])('编辑面端点 %s 调用 %s', (method, guard) => {
    const sig = src.search(new RegExp(`\\n  async ${method}\\(`));
    expect(sig).toBeGreaterThanOrEqual(0);
    const rest = src.slice(sig + 1);
    const next = rest.search(/\n  (?:private |public )?(?:async )?[A-Za-z_]+\(/);
    const body = next > 0 ? rest.slice(0, next) : rest;
    expect(body).toContain(guard);
  });

  test.each(['hide', 'offline', 'restore', 'remove'])('治理端点 %s 不挂发布人闸（维持公司内任何人）', (method) => {
    const sig = src.search(new RegExp(`\\n  async ${method}\\(`));
    expect(sig).toBeGreaterThanOrEqual(0);
    const rest = src.slice(sig + 1);
    const next = rest.search(/\n  (?:private |public )?(?:async )?[A-Za-z_]+\(/);
    const body = next > 0 ? rest.slice(0, next) : rest;
    expect(body).not.toContain('assertAnnouncementEditable');
    expect(body).not.toContain('assertAttachmentEditable');
  });
});
