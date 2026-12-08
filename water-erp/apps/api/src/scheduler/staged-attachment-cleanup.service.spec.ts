/**
 * 建项目暂存附件每日清理的单测（审计第 2 处）。
 * 看三件事：挑了谁（四个归属列、三个关系、七天）、先后顺序（先带条件删行、删掉了才删文件）、满批续批不空转。
 */
jest.mock('../common/attachment-object-store', () => ({ removeAttachmentFiles: jest.fn() }));

import { Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { removeAttachmentFiles } from '../common/attachment-object-store';
import { SchedulerModule } from './scheduler.module';
import { STAGED_ATTACHMENT_TTL_MS, StagedAttachmentCleanupService } from './staged-attachment-cleanup.service';

const removeFiles = removeAttachmentFiles as jest.Mock;
const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-02T03:40:00');
type Row = {
  id: string; objectKey: string; createdAt: Date;
  projectManagementItemId: string | null; projectManagementStageId: string | null; projectId: string | null; procurementRoundId: string | null;
  versions: unknown[]; archiveMeta: unknown; officialTenderStages: unknown[];
};
const row = (over: Partial<Row> = {}): Row => ({
  id: 'a', objectKey: 'project-management/1-a.pdf', createdAt: new Date(NOW.getTime() - 8 * DAY),
  projectManagementItemId: null, projectManagementStageId: null, projectId: null, procurementRoundId: null,
  versions: [], archiveMeta: null, officialTenderStages: [], ...over,
});

/** 假库里的一行合不合一组查询条件：条件里出现了的才算（关系过滤只认这三种写法）。
 *  删行用它——调用方传了哪些条件，库里就核哪些；传漏的条件在这里核不出来，正是要测的缺陷 */
function matches(r: Row, w: any): boolean {
  if (w.id !== undefined && r.id !== w.id) return false;
  if (w.createdAt?.lt !== undefined && !(r.createdAt < w.createdAt.lt)) return false;
  const owners = ['projectManagementItemId', 'projectManagementStageId', 'projectId', 'procurementRoundId'] as const;
  if (owners.some((k) => k in w && r[k] !== w[k])) return false;
  if (w.versions?.none && r.versions.length !== 0) return false;
  if (w.archiveMeta?.is === null && r.archiveMeta !== null) return false;
  if (w.officialTenderStages?.none && r.officialTenderStages.length !== 0) return false;
  return true;
}

/** 假库：where、orderBy、take 都照做——「先限量后过滤」这类取数缺陷只有 take 说了算的假库才测得出来。
 *  claimAt：模拟「取到候选之后、删行之前，这个行被建项目认领了」；
 *  beforeDelete：同一段窗口里对库里的行做别的改动（挂到轮次、有了版本记录……） */
function mkHarness(initial: Row[], claimAt?: string, beforeDelete?: (rs: Row[]) => void) {
  const rows = [...initial];
  const deleted: string[] = [];
  const prisma = {
    attachment: {
      findMany: jest.fn().mockImplementation(async (args: any) => {
        const w = args.where;
        const hit = rows
          .filter((r) =>
            r.createdAt < w.createdAt.lt &&
            ['projectManagementItemId', 'projectManagementStageId', 'projectId', 'procurementRoundId'].every((k) => r[k] === null) &&
            r.versions.length === 0 && r.archiveMeta === null && r.officialTenderStages.length === 0)
          .sort((a, b) => +a.createdAt - +b.createdAt)
          .slice(0, args.take ?? rows.length);
        return hit.map(({ id, objectKey }) => ({ id, objectKey }));
      }),
      // 条件删行：假库照调用方传来的条件核一遍，核得上才删得到
      deleteMany: jest.fn().mockImplementation(async (args: any) => {
        if (claimAt) {
          const i = rows.findIndex((r) => r.id === claimAt);
          if (i >= 0) rows[i] = { ...rows[i], projectManagementItemId: 'pm-1', projectManagementStageId: 'st-1' };
        }
        beforeDelete?.(rows);
        const i = rows.findIndex((r) => matches(r, args.where));
        if (i < 0) return { count: 0 };
        rows.splice(i, 1);
        deleted.push(args.where.id);
        return { count: 1 };
      }),
    },
  };
  const service = new StagedAttachmentCleanupService(prisma as never);
  return { service, prisma, rows, deleted };
}

beforeEach(() => {
  removeFiles.mockReset();
  removeFiles.mockResolvedValue(undefined);
});

describe('挑谁', () => {
  it('超过 7 天仍未挂项目的暂存行：删除', async () => {
    const { service } = mkHarness([
      row({ id: 'old', objectKey: 'project-management/1-old.pdf' }),
      row({ id: 'older', objectKey: 'project-management/1-older.pdf', createdAt: new Date(NOW.getTime() - 30 * DAY) }),
    ]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 2, kept: 0 });
    expect(removeFiles.mock.calls.map((c) => c[0]).sort()).toEqual(['project-management/1-old.pdf', 'project-management/1-older.pdf']);
  });

  it('没满 7 天的不删（差一毫秒也不删）', async () => {
    const { service, prisma } = mkHarness([row({ id: 'fresh', createdAt: new Date(NOW.getTime() - STAGED_ATTACHMENT_TTL_MS + 1) })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 0 });
    expect(prisma.attachment.deleteMany).not.toHaveBeenCalled();
    expect(removeFiles).not.toHaveBeenCalled();
  });

  it('「七天」是七天：拿一段与常量无关的日期算，毫秒数对得上（防单位写错）', () => {
    const sevenDays = Date.UTC(2026, 0, 8) - Date.UTC(2026, 0, 1);
    expect(STAGED_ATTACHMENT_TTL_MS).toBe(sevenDays);
  });

  it.each<[string, Partial<Row>]>([
    ['挂了项目', { projectManagementItemId: 'pm-1' }],
    ['只挂了阶段', { projectManagementStageId: 'st-1' }],
    ['挂了旧的 projectId', { projectId: 'p-1' }],
    ['挂了采购轮次', { procurementRoundId: 'round-1' }],
    ['有修订版本', { versions: [{ id: 'v1' }] }],
    ['有归档元数据', { archiveMeta: { id: 'm1' } }],
    ['被标成正式盖章版', { officialTenderStages: [{ id: 'st-1' }] }],
  ])('%s 的行不算暂存行', async (_label, over) => {
    const { service, prisma } = mkHarness([row({ id: 'keep', ...over })]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.deleteMany).not.toHaveBeenCalled();
    expect(removeFiles).not.toHaveBeenCalled();
  });

  it('查候选的条件：创建时间早于七天前、按创建时间升序、每批 200', async () => {
    const { service, prisma } = mkHarness([]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.findMany).toHaveBeenCalledWith({
      where: {
        createdAt: { lt: new Date(NOW.getTime() - STAGED_ATTACHMENT_TTL_MS) },
        projectManagementItemId: null, projectManagementStageId: null, projectId: null, procurementRoundId: null,
        versions: { none: {} }, archiveMeta: { is: null }, officialTenderStages: { none: {} },
      },
      select: { id: true, objectKey: true },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  });
});

describe('顺序与容错', () => {
  it('先带条件删行、删掉了才删文件', async () => {
    const { service, prisma, deleted } = mkHarness([row({ id: 'old-1' })]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 'old-1',
        createdAt: { lt: new Date(NOW.getTime() - STAGED_ATTACHMENT_TTL_MS) },
        projectManagementItemId: null, projectManagementStageId: null, projectId: null, procurementRoundId: null,
        versions: { none: {} }, archiveMeta: { is: null }, officialTenderStages: { none: {} },
      },
    });
    expect(deleted).toEqual(['old-1']);
    expect(prisma.attachment.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(removeFiles.mock.invocationCallOrder[0]);
  });

  it('删行与认领撞车：删 0 行时文件不动（项目已经用上了它）', async () => {
    const { service, rows } = mkHarness([row({ id: 'raced' })], 'raced');

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 1 });
    expect(removeFiles).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].projectManagementItemId).toBe('pm-1');
  });

  it('键不在白名单的行：行照删，文件交 removeAttachmentFiles（它对这类键不碰文件）', async () => {
    const { service } = mkHarness([row({ id: 'bad', objectKey: 'knowledge/x' })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 1, kept: 0 });
    expect(removeFiles).toHaveBeenCalledWith('knowledge/x');
  });

  it('删文件出错不影响结果（行已删掉，不重试、不抛）', async () => {
    removeFiles.mockRejectedValue(new Error('boom'));
    const { service } = mkHarness([row({ id: 'old-1' })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 1, kept: 0 });
  });

  it('满一批就接着清下一批，直到没有候选', async () => {
    const many = Array.from({ length: 450 }, (_, i) => row({ id: `old-${i}`, objectKey: `project-management/${i}.pdf` }));
    const { service, prisma } = mkHarness(many);

    await expect(service.cleanupOnce(NOW)).resolves.toMatchObject({ removed: 450 });
    // 200、200、50，再一次取到空候选才结束
    expect(prisma.attachment.findMany).toHaveBeenCalledTimes(4);
  });

  it('无进展守卫：一整批一行都没删掉就停，不死循环', async () => {
    const { service, prisma } = mkHarness(Array.from({ length: 3 }, (_, i) => row({ id: `raced-${i}` })));
    prisma.attachment.deleteMany.mockResolvedValue({ count: 0 }); // 三行都在删行之前被认领了

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 3 });
    expect(prisma.attachment.findMany).toHaveBeenCalledTimes(1);
  });

  it('带条件删行的条件 = 取候选的条件再加这一行的 id：四个归属列、三个关系、创建时间一个不少', async () => {
    const { service, prisma } = mkHarness([row({ id: 'old-1' })]);

    await service.cleanupOnce(NOW);

    const found = prisma.attachment.findMany.mock.calls[0][0].where;
    expect(prisma.attachment.deleteMany).toHaveBeenCalledWith({ where: { id: 'old-1', ...found } });
  });

  it.each<[string, Partial<Row>]>([
    ['挂到了采购轮次', { procurementRoundId: 'round-1' }],
    ['挂到了旧项目', { projectId: 'p-1' }],
    ['有了修订版本', { versions: [{ id: 'v1' }] }],
    ['有了归档元数据', { archiveMeta: { id: 'm1' } }],
    ['被标成正式盖章版', { officialTenderStages: [{ id: 'st-1' }] }],
    ['被建项目认领', { projectManagementItemId: 'pm-1', projectManagementStageId: 'st-1' }],
  ])('删行时再核一遍：取到候选之后这一行%s → 删 0 行、文件不动', async (_label, patch) => {
    const { service, rows } = mkHarness([row({ id: 'raced' })], undefined, (rs) => { Object.assign(rs[0], patch); });

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 1 });
    expect(removeFiles).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });
});

describe('定时壳与装配', () => {
  it('cronCleanup：清理抛错时只记一条错误日志，不向外抛', async () => {
    const { service } = mkHarness([]);
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(service, 'cleanupOnce').mockRejectedValue(new Error('db down'));

    await expect(service.cronCleanup()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('cronCleanup：不传时钟、按真实当前时间清——满七天的清掉，没满的不动（定时任务走的就是这条路）', async () => {
    const stale = row({ id: 'stale', objectKey: 'project-management/1-stale.pdf', createdAt: new Date(Date.now() - 8 * DAY) });
    const fresh = row({ id: 'fresh', objectKey: 'project-management/1-fresh.pdf', createdAt: new Date(Date.now() - 6 * DAY) });
    const { service, rows } = mkHarness([stale, fresh]);

    await expect(service.cronCleanup()).resolves.toBeUndefined();

    expect(removeFiles.mock.calls.map((c) => c[0])).toEqual(['project-management/1-stale.pdf']);
    expect(rows.map((r) => r.id)).toEqual(['fresh']);
  });

  it('StagedAttachmentCleanupService 登记在 SchedulerModule 的 providers 里', () => {
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, SchedulerModule);
    expect(providers).toContain(StagedAttachmentCleanupService);
  });
});
