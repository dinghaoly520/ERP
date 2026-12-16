import { Test } from '@nestjs/testing';
import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { ExpertAdminService } from './expert-admin.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertCrossConflictService } from './expert-cross-conflict.service';
import { ExpertExtractionAiService } from './expert-extraction-ai.service';
import { NotificationService } from '../notification/notification.service';
import { EmbeddingService } from '../local-ai/embedding.service';
import { LlmService } from '../local-ai/llm.service';
import { OcrService } from '../local-ai/ocr.service';
import { ExpertExtractionService } from './expert-extraction.service';
import { CompanyScopeService } from '../company/company-scope';

/** 清空专家库名单·勾选式（2026-11-09 用户裁定：弹窗勾选+搜索+全选；仅勾选账号、评审记录保留）
 *  挡闸口径（2026-12-08 审计第 4 处）：勾选集里有任一未婉拒的工作位，不论项目阶段，整单拒绝。 */
describe('ExpertAdminService.clearExpertRoster', () => {
  let service: ExpertAdminService;
  let prisma: any;
  let tx: any;

  const EXPERTS = [
    { id: 'e1', role: 'bid_expert', isTempExpert: false, displayName: '专家一' },
    { id: 'e2', role: 'bid_expert', isTempExpert: true, displayName: '专家二' }, // 临时需求方代表同属专家域
    { id: 'e3', role: 'bid_expert', isTempExpert: false, displayName: '专家三' },
    { id: 'e4', role: 'bid_expert', isTempExpert: false, displayName: '专家四' },
    { id: 'e5', role: 'bid_expert', isTempExpert: false, displayName: '专家五' },
  ];
  /** 工位表与项目表（每个用例自己摆）：挡闸只读工作位表，不读项目表 */
  let BINDINGS: Array<{ userId: string; projectId: string; invitationStatus: string }> = [];
  let PROJECTS: Array<{ id: string; name: string; stage: string }> = [];

  /** 取被抛出的 HTTP 异常与响应体；没抛回 undefined，抛了别的异常原样上抛 */
  async function catchHttp(p: Promise<unknown>): Promise<{ err: HttpException; body: any } | undefined> {
    try {
      await p;
      return undefined;
    } catch (err) {
      if (err instanceof HttpException) return { err, body: err.getResponse() };
      throw err;
    }
  }

  beforeEach(async () => {
    BINDINGS = [];
    PROJECTS = [];
    // 批量写入的桩按 Prisma 的真实返回回 `{ count }`——数字要由服务自己取
    tx = {
      passwordChangeRequest: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      profileChangeRequest: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { updateMany: jest.fn().mockResolvedValue({ count: 7 }) },
      reviewTask: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      passwordResetRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // 按 where.id.in 动态计数
      user: { deleteMany: jest.fn(async (args: any) => ({ count: (args?.where?.id?.in ?? []).length })) },
    };
    prisma = {
      // 按 where.id.in 动态过滤（目标校验语义与真实查询一致）
      user: { findMany: jest.fn(async (args: any) =>
        EXPERTS.filter(e => (args?.where?.id?.in ?? EXPERTS.map(x => x.id)).includes(e.id))) },
      // where 感知：userId.in 与 invitationStatus.not 都按数据库的语义过滤
      bidExpert: { findMany: jest.fn(async (args: any) => BINDINGS.filter(b =>
        (args?.where?.userId?.in ?? []).includes(b.userId)
        && (args?.where?.invitationStatus?.not === undefined || b.invitationStatus !== args.where.invitationStatus.not))) },
      bidProject: { findMany: jest.fn(async (args: any) => PROJECTS.filter(p =>
        (args?.where?.id?.in ?? []).includes(p.id)
        && (args?.where?.stage?.in === undefined || args.where.stage.in.includes(p.stage)))) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const module = await Test.createTestingModule({
      providers: [
        ExpertAdminService,
        { provide: PrismaService, useValue: prisma },
        { provide: ExpertCrossConflictService, useValue: {} },
        { provide: ExpertExtractionAiService, useValue: {} },
        { provide: NotificationService, useValue: {} },
        { provide: EmbeddingService, useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: OcrService, useValue: {} },
        { provide: ExpertExtractionService, useValue: {} },
        { provide: CompanyScopeService, useValue: {} },
      ],
    }).compile();
    service = module.get(ExpertAdminService);
  });

  afterEach(() => { process.env.NODE_ENV = 'test'; });

  it('确认词不匹配 → 400，不触库', async () => {
    await expect(service.clearExpertRoster('op1', '清空列表', ['e1'])).rejects.toThrow(BadRequestException);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('生产环境同样可用（2026-11-09 二次裁定撤环境闸，其余保险不变）', async () => {
    process.env.NODE_ENV = 'production';
    const r = await service.clearExpertRoster('op1', '清空', ['e1']);
    expect(r.clearedExperts).toBe(1);
    process.env.NODE_ENV = 'test';
  });

  it('未勾选（userIds 空）→ 400 EMPTY_SELECTION', async () => {
    await expect(service.clearExpertRoster('op1', '清空', [])).rejects.toThrow(BadRequestException);
    await expect(service.clearExpertRoster('op1', '清空', undefined)).rejects.toThrow(BadRequestException);
  });

  it('勾选含不存在或非专家域账号（如管理员 id）→ 400 INVALID_TARGET', async () => {
    prisma.user.findMany.mockResolvedValue([
      ...EXPERTS,
      { id: 'admin1', role: 'admin', isTempExpert: false, displayName: '管理员' }, // 传入 id 命中了管理员
    ]);
    await expect(service.clearExpertRoster('op1', '清空', ['e1', 'e2', 'admin1'])).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['ARCHIVED', 'ABORTED', 'DOWNLOAD', 'OPENING', 'EVALUATING'])(
    '有 %s 项目上的 confirmed 工作位 → 409 EXPERT_HAS_REVIEW_HISTORY，不看项目阶段',
    async (stage) => {
      BINDINGS = [{ userId: 'e1', projectId: 'p1', invitationStatus: 'confirmed' }];
      PROJECTS = [{ id: 'p1', name: '在评项目', stage }];
      const caught = await catchHttp(service.clearExpertRoster('op1', '清空', ['e1']));
      expect(caught).toBeDefined();
      expect(caught?.err).toBeInstanceOf(ConflictException);
      expect(caught?.body?.code).toBe('EXPERT_HAS_REVIEW_HISTORY');
      expect(caught?.body?.error).toContain('专家一');
      expect(caught?.body?.error).toContain('退库');
      // 判定只看工作位：不再查项目表，也没进删除事务
      expect(prisma.bidProject.findMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('拒绝的指引提醒在途的专家先等项目结束——停用会立刻把他们挡在门外（终审 2026-12-08）', async () => {
    BINDINGS = [{ userId: 'e1', projectId: 'p1', invitationStatus: 'confirmed' }];
    const caught = await catchHttp(service.clearExpertRoster('op1', '清空', ['e1']));
    expect(caught?.body?.code).toBe('EXPERT_HAS_REVIEW_HISTORY');
    // 指引本身留着（先停用、再退库），但要说清在途的那一类不能现在办
    expect(caught?.body?.error).toContain('先停用、再退库');
    expect(caught?.body?.error).toContain('正在参加开评标的专家请等项目结束（或流标）后再办理');
  });

  it('只有 declined 绑定 → 放行；删账号的语句带上该专家（工作位行随账号级联删）', async () => {
    // 婉拒/超时弃权者无签到无评分，删号不影响在场评审——即便它绑的是在评项目（E3 方案①，2026-11-19）
    BINDINGS = [{ userId: 'e1', projectId: 'p1', invitationStatus: 'declined' }];
    PROJECTS = [{ id: 'p1', name: '在评项目', stage: 'EVALUATING' }];
    const r = await service.clearExpertRoster('op1', '清空', ['e1']);
    expect(r.clearedExperts).toBe(1);
    expect(tx.user.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['e1'] } } });
    // 挡闸查询自带 invitationStatus:{not:'declined'}——婉拒者在查询侧即排除
    expect(prisma.bidExpert.findMany.mock.calls[0][0].where.invitationStatus).toEqual({ not: 'declined' });
  });

  it('混选：一人上过项目 → 整单拒绝，没上过项目的那一个也不删', async () => {
    BINDINGS = [{ userId: 'e2', projectId: 'p1', invitationStatus: 'confirmed' }];
    const caught = await catchHttp(service.clearExpertRoster('op1', '清空', ['e1', 'e2']));
    expect(caught?.err).toBeInstanceOf(ConflictException);
    expect(caught?.body?.code).toBe('EXPERT_HAS_REVIEW_HISTORY');
    expect(caught?.body?.error).toContain('专家二');
    expect(caught?.body?.error).not.toContain('专家一');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.user.deleteMany).not.toHaveBeenCalled();
    expect(tx.passwordChangeRequest.deleteMany).not.toHaveBeenCalled(); // 拦下时一条申请都不删、一条链都不动
    expect(tx.profileChangeRequest.deleteMany).not.toHaveBeenCalled();
    expect(tx.passwordResetRequest.updateMany).not.toHaveBeenCalled();
  });

  it('点名最多 3 人：4 人上过项目 → 列前 3 人并带「等」，人数写 4', async () => {
    // 勾选顺序 e1 e2 e3 e5 e4；上过项目的是 e1 e2 e3 e5。工作位表的行序故意与勾选顺序不同——点名按勾选顺序
    BINDINGS = [
      { userId: 'e5', projectId: 'p1', invitationStatus: 'confirmed' },
      { userId: 'e3', projectId: 'p1', invitationStatus: 'pending' },
      { userId: 'e1', projectId: 'p1', invitationStatus: 'confirmed' },
      { userId: 'e2', projectId: 'p1', invitationStatus: 'confirmed' },
    ];
    const caught = await catchHttp(service.clearExpertRoster('op1', '清空', ['e1', 'e2', 'e3', 'e5', 'e4']));
    expect(caught?.body?.error).toMatch(/有 4 人上过项目（专家一、专家二、专家三 等）/);
    expect(caught?.body?.error).not.toContain('专家五');
    expect(caught?.body?.error).not.toContain('专家四');
  });

  it('正常清空勾选集：先断审计链 → 删审查任务 → 删账号，事后写审计', async () => {
    const r = await service.clearExpertRoster('op-admin', '清空', ['e1', 'e2', 'e1']); // 去重
    expect(r).toEqual({ clearedExperts: 2, auditDetached: 7, reviewTasksRemoved: 0 });
    // 断链在删号之前（Cascade 会毁留痕——顺序即安全）
    const order = [
      tx.auditLog.updateMany.mock.invocationCallOrder[0],
      tx.reviewTask.deleteMany.mock.invocationCallOrder[0],
      tx.user.deleteMany.mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[2]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(tx.auditLog.updateMany).toHaveBeenCalledWith({
      where: { userId: { in: ['e1', 'e2'] } },
      data: { userId: null },
    });
    expect(tx.user.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['e1', 'e2'] } } });
    // 审计在事务外写（操作人=admin 不在删除集，自身留痕不被清）；计数是数字，不是批量写入的原始返回
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'op-admin', action: 'EXPERT_ROSTER_CLEARED',
        details: { expertCount: 2, auditDetached: 7, reviewTasksRemoved: 0 },
      }),
    }));
  });

  // 2026-12-16 评审遗留小项：三个批准事务都是「先占申请行、再改账号」；清名单原先先删账号行、再级联到申请行——
  // 两边各持一半互相等死（数据库判成死锁、回滚清名单这一边，管理员看到 500）
  it('加锁顺序与删账号、三个批准事务一致：申请行 → 留痕链 → 账号行', async () => {
    await service.clearExpertRoster('op-admin', '清空', ['e1', 'e2', 'e1']); // 勾选去重后是两人
    expect(tx.passwordChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['e1', 'e2'] } } });
    expect(tx.profileChangeRequest.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['e1', 'e2'] } } });
    expect(tx.passwordResetRequest.updateMany).toHaveBeenCalledWith({ where: { matchedUserId: { in: ['e1', 'e2'] } }, data: { matchedUserId: null } });
    const at = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];
    // 两类申请行排在最前；审计链与「匹配到本人」那条链的先后与删账号同序（UNLINK_BEFORE_DELETE_REFS：审计在前）
    expect(Math.max(at(tx.passwordChangeRequest.deleteMany), at(tx.profileChangeRequest.deleteMany))).toBeLessThan(at(tx.auditLog.updateMany));
    expect(at(tx.auditLog.updateMany)).toBeLessThan(at(tx.passwordResetRequest.updateMany));
    expect(at(tx.passwordResetRequest.updateMany)).toBeLessThan(at(tx.user.deleteMany));
  });

  it('先删的那两类申请行与删账号是同一份清单（读源码）：清空名单引用 account-delete-guard 的清单，不自己另列', () => {
    const source = stripComments(readFileSync(join(__dirname, 'expert-admin.service.ts'), 'utf8'));
    const start = source.indexOf('async clearExpertRoster(');
    const end = source.indexOf('REVEALABLE_EXPERT_FIELDS = [', start); // 下一个成员（代码里的锚点——注释已剥掉）
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(source).toContain("from '../auth/account-delete-guard.util'");
    expect(body).toContain('for (const ref of DELETE_BEFORE_ACCOUNT_REFS)');
    expect(body).toContain('tx.passwordResetRequest.updateMany');
  });
});
