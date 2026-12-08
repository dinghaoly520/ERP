import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ExpertExtractionService } from './expert-extraction.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertExtractionAiService } from './expert-extraction-ai.service';
import { EmbeddingService } from '../local-ai/embedding.service';
import { ExpertCrossConflictService } from './expert-cross-conflict.service';
import { CompanyScopeService, NO_COMPANY } from '../company/company-scope';
import { maskPhone } from '../common/pii-mask';
import { sealPii } from '../common/crypto/sm-field-crypto';
import type { AuthenticatedUser } from '../auth/auth.types';

// 批量专家画像：电话按项目名单与公司视野逐人判（审计第 4 处，2026-12-08）。
// 原先收任意 userId、一律回明文电话且不留痕（M4-1）；现在明文只给「在本项目名单内」
// 或「在操作人公司视野内」的人，逐人留痕；其余人五项指标照常、电话给掩码（M4-3）。

const P = 'project-1';
const CO_A = 'company-a';
const CO_B = 'company-b';
const IP = '10.0.0.8';

/** 甲公司员工（名单外只看得见本公司的人）；没有公司的员工；管理员（全部公司） */
const staffA: AuthenticatedUser = { sub: 'op-staff-a', username: 'staff-a', role: 'staff' };
const staffNoCompany: AuthenticatedUser = { sub: 'op-staff-none', username: 'staff-none', role: 'staff' };
const admin: AuthenticatedUser = { sub: 'op-admin', username: 'admin', role: 'admin' };

/** 一名专家：库里电话多数情况下是密文，这里给什么就存什么 */
function expert(id: string, companyId: string | null, phone: string | null, pastProjects = 2) {
  return {
    id,
    displayName: `专家${id}`,
    role: 'bid_expert',
    companyId,
    expertProfile: { specialty: '水利工程', title: '高级工程师', employer: '某单位', phone, expertLevel: 'A' },
    department: null,
    bidExperts: Array.from({ length: pastProjects }, (_, i) => ({ id: `${id}-be-${i}` })),
  };
}

/** 四个人：乙公司（名单内时用）、甲公司（操作人本公司）、乙公司、没有归属公司 */
const USERS = [
  expert('u-roster', CO_B, '13900000001'),
  expert('u-same', CO_A, '13900000002'),
  expert('u-other', CO_B, '13900000003'),
  expert('u-none', null, '13900000004'),
];

async function setup(opts: {
  /** 公司视野解析的返回值；缺省=甲公司 */
  scope?: { all: true } | { all: false; companyIds: string[] };
  /** 在本项目工作位名单里的人 */
  roster?: string[];
  projectExists?: boolean;
  users?: ReturnType<typeof expert>[];
} = {}) {
  const users = opts.users ?? USERS;
  const roster = opts.roster ?? [];
  const prisma = {
    bidProject: { findUnique: jest.fn(async () => (opts.projectExists === false ? null : { id: P })) },
    bidExpert: {
      // 带 projectId 的是本项目名单查询，不带的是在评负荷查询（progress < 100）
      findMany: jest.fn(async (args: any) => {
        if (args?.where?.projectId != null) {
          return roster
            .filter((id) => (args.where.userId?.in ?? []).includes(id))
            .map((userId) => ({ userId }));
        }
        return [{ userId: 'u-other' }, { userId: 'u-other' }]; // 在评负荷：乙公司那位有两个在评工作位
      }),
    },
    user: { findMany: jest.fn(async (args: any) => users.filter((u) => (args?.where?.id?.in ?? []).includes(u.id))) },
    expertEvaluation: {
      findMany: jest.fn(async () => users.map((u) => ({ expertUserId: u.id, overallGrade: '良好', createdAt: new Date() }))),
    },
    // 同一评分项、同一家投标人：乙公司那位给 80、甲公司那位给 90，两人各偏离均值 5
    bidScoreRecord: {
      findMany: jest.fn(async () => [
        { score: 80, scoreItemId: 'item-1', supplierId: 'sup-1', expert: { userId: 'u-other' } },
        { score: 90, scoreItemId: 'item-1', supplierId: 'sup-1', expert: { userId: 'u-same' } },
      ]),
    },
    sensitiveAccessLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const companyScope = { resolveScope: jest.fn(async () => opts.scope ?? { all: false, companyIds: [CO_A] }) };
  const moduleRef = await Test.createTestingModule({
    providers: [
      ExpertExtractionService,
      { provide: PrismaService, useValue: prisma },
      { provide: ExpertExtractionAiService, useValue: {} },
      { provide: EmbeddingService, useValue: {} },
      { provide: ExpertCrossConflictService, useValue: {} },
      { provide: CompanyScopeService, useValue: companyScope },
    ],
  }).compile();
  return { service: moduleRef.get(ExpertExtractionService), prisma, companyScope };
}

/** 落到留痕表里的各行（库这一层的写入参数） */
const accessLogs = (prisma: any): any[] => prisma.sensitiveAccessLog.create.mock.calls.map((c: any[]) => c[0].data);

describe('ExpertExtractionService.candidateProfiles', () => {
  it('项目不存在 → 404', async () => {
    const { service, prisma } = await setup({ projectExists: false });
    await expect(service.candidateProfiles('no-such-project', ['u-same'], staffA, IP)).rejects.toThrow(NotFoundException);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.sensitiveAccessLog.create).not.toHaveBeenCalled();
  });

  it('名单内专家 → 明文电话，写一条留痕（ExpertProfile / phone / 操作人 / 请求地址）', async () => {
    // 这名专家属乙公司，不在甲公司员工的视野里——明文只因「在本项目名单内」
    const { service, prisma } = await setup({ roster: ['u-roster'] });
    const res = await service.candidateProfiles(P, ['u-roster'], staffA, IP);
    expect(res.items.map((i) => i.phone)).toEqual(['13900000001']);
    expect(accessLogs(prisma)).toEqual([
      expect.objectContaining({
        actorUserId: 'op-staff-a',
        entity: 'ExpertProfile',
        targetId: 'u-roster',
        field: 'phone',
        ip: IP,
      }),
    ]);
    // 名单查询只看本项目、只看请求里的这些人
    const rosterQuery = prisma.bidExpert.findMany.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.where.projectId != null);
    expect(rosterQuery).toEqual({ where: { projectId: P, userId: { in: ['u-roster'] } }, select: { userId: true } });
  });

  it('名单外、本公司 → 明文，写一条留痕', async () => {
    const { service, prisma } = await setup();
    const res = await service.candidateProfiles(P, ['u-same'], staffA, IP);
    expect(res.items.map((i) => i.phone)).toEqual(['13900000002']);
    expect(accessLogs(prisma).map((l) => [l.actorUserId, l.targetId, l.entity, l.field, l.ip])).toEqual([
      ['op-staff-a', 'u-same', 'ExpertProfile', 'phone', IP],
    ]);
  });

  it('名单外、他公司 → 掩码（前 3 后 4 对得上明文）、不留痕，其余指标照常有值', async () => {
    const { service, prisma } = await setup();
    const res = await service.candidateProfiles(P, ['u-other'], staffA, IP);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].phone).toBe(maskPhone('13900000003'));
    expect(res.items[0].phone).toMatch(/^139\*{4}0003$/);
    expect(accessLogs(prisma)).toEqual([]);
    expect(res.items[0]).toMatchObject({
      userId: 'u-other',
      name: '专家u-other',
      specialty: '水利工程',
      title: '高级工程师',
      employer: '某单位',
      expertLevel: 'A',
      evaluationLevel: '良好',
      currentLoadStatus: '正常',
      pastProjects: 2,
      scoreDeviation: 5,
      matchScore: 0,
      reason: '',
    });
  });

  it('三种人混在一个请求里 → 逐人判：两条明文两条留痕，一条掩码', async () => {
    const { service, prisma } = await setup({ roster: ['u-roster'] });
    const res = await service.candidateProfiles(P, ['u-other', 'u-roster', 'u-same'], staffA, IP);
    const phoneOf = Object.fromEntries(res.items.map((i) => [i.userId, i.phone]));
    expect(phoneOf).toEqual({
      'u-roster': '13900000001',
      'u-same': '13900000002',
      'u-other': maskPhone('13900000003'),
    });
    const logs = accessLogs(prisma);
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.targetId).sort()).toEqual(['u-roster', 'u-same']);
    for (const l of logs) {
      expect(l).toMatchObject({ actorUserId: 'op-staff-a', entity: 'ExpertProfile', field: 'phone', ip: IP });
    }
  });

  it('没有公司的操作人看没有公司的专家 → 掩码', async () => {
    const { service, prisma, companyScope } = await setup({ scope: { all: false, companyIds: [NO_COMPANY] } });
    // 有公司的那位同样不给：没有公司的操作人视野里谁都不在
    const res = await service.candidateProfiles(P, ['u-none', 'u-same'], staffNoCompany, IP);
    // 返回顺序跟库里读出来的顺序走，按人取
    expect(Object.fromEntries(res.items.map((i) => [i.userId, i.phone]))).toEqual({
      'u-none': maskPhone('13900000004'),
      'u-same': maskPhone('13900000002'),
    });
    expect(accessLogs(prisma)).toEqual([]);
    // 视野只按操作人本人解析，不另给公司筛选、也不带门户来源
    expect(companyScope.resolveScope.mock.calls).toEqual([[staffNoCompany]]);
  });

  it('管理员（全部公司）→ 名单外、他公司也是明文并留痕', async () => {
    const { service, prisma } = await setup({ scope: { all: true } });
    const res = await service.candidateProfiles(P, ['u-other', 'u-none'], admin, IP);
    expect(Object.fromEntries(res.items.map((i) => [i.userId, i.phone]))).toEqual({
      'u-other': '13900000003',
      'u-none': '13900000004',
    });
    expect(accessLogs(prisma).map((l) => [l.actorUserId, l.targetId]).sort()).toEqual([
      ['op-admin', 'u-none'],
      ['op-admin', 'u-other'],
    ]);
  });

  it('30 人上限与去重不变：31 个去重后 30 个入参，查询只带 30 个', async () => {
    const many = Array.from({ length: 31 }, (_, i) => expert(`u-${i}`, CO_A, null));
    const { service, prisma } = await setup({ users: many });
    await service.candidateProfiles(P, [' u-0 ', 'u-0', ...many.slice(1).map((u) => u.id)], staffA, IP);
    const queried = prisma.user.findMany.mock.calls[0][0].where.id.in;
    expect(queried).toEqual(many.slice(0, 30).map((u) => u.id));
    // 名单查询与在评负荷查询带的是同一批 30 个
    const bidExpertIdLists = prisma.bidExpert.findMany.mock.calls.map((c: any[]) => c[0].where.userId.in);
    expect(bidExpertIdLists).toHaveLength(2);
    for (const list of bidExpertIdLists) expect(list).toEqual(queried);
  });

  it('userIds 为空 → { items: [] }，不查库', async () => {
    const { service, prisma } = await setup();
    expect(await service.candidateProfiles(P, [], staffA, IP)).toEqual({ items: [] });
    expect(await service.candidateProfiles(P, [' ', ''], staffA, IP)).toEqual({ items: [] });
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.sensitiveAccessLog.create).not.toHaveBeenCalled();
  });

  it('没有操作人（系统调用）→ 一律掩码、不留痕', async () => {
    // 没有操作人就没有可留痕的人：名单里有、视野是全部，也不给明文
    const { service, prisma } = await setup({ roster: ['u-roster'], scope: { all: true } });
    const res = await service.candidateProfiles(P, ['u-roster', 'u-other']);
    expect(Object.fromEntries(res.items.map((i) => [i.userId, i.phone]))).toEqual({
      'u-roster': maskPhone('13900000001'),
      'u-other': maskPhone('13900000003'),
    });
    expect(accessLogs(prisma)).toEqual([]);
  });

  it('专家没填电话 → 不写留痕（没有明文可看）', async () => {
    const { service, prisma } = await setup({ users: [expert('u-same', CO_A, null)] });
    const res = await service.candidateProfiles(P, ['u-same'], staffA, IP);
    expect(res.items[0].phone).toBeNull();
    expect(accessLogs(prisma)).toEqual([]);
  });

  it('电话在库里是密文：明文与掩码都按拆封后的值给', async () => {
    const sealed = sealPii('13900000002');
    expect(sealed).not.toBe('13900000002');
    const users = [expert('u-same', CO_A, sealed), expert('u-other', CO_B, sealed)];
    const { service } = await setup({ users });
    const res = await service.candidateProfiles(P, ['u-same', 'u-other'], staffA, IP);
    expect(Object.fromEntries(res.items.map((i) => [i.userId, i.phone]))).toEqual({
      'u-same': '13900000002',
      'u-other': maskPhone('13900000002'),
    });
  });
});
