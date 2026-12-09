import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { CompanyScopeService } from '../company/company-scope';
import { ProjectCompanyScopeGuard } from '../company/project-company-scope.guard';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertAdminController } from './expert-admin.controller';
import { ExpertAdminService } from './expert-admin.service';
import { ExpertExtractionService } from './expert-extraction.service';
import { ExpertMemoService } from './expert-memo.service';
import { ExtractionReportPdfService } from './extraction-report-pdf.service';

/**
 * 批量画像这一条路由，按真实的接法走一遍：真实的控制器、真实的公司闸、与 main.ts 同款的全局校验管道
 * （2026-12-08 终审：项目编号不是文本时，公司闸判断不了就直接放行，处理器又把它强转成文本——
 * 用单元素数组就能拿到他公司项目的画像。端到端用例只发过文本形式，所以一直是绿的）。
 * 服务层给桩，只看三件事：放没放行、服务层被调用了没有、收到的是什么。
 * 登录守卫不挂——登录人由中间件直接给（登录态不是这里要验的东西）。
 */

const OTHER_COMPANY_PROJECT = 'proj-of-company-a';
const OWN_COMPANY_PROJECT = 'proj-of-company-b';
/** 乙公司的经办人（值都是编的） */
const STAFF_OF_COMPANY_B = { sub: 'staff-of-b', username: 'staff-of-b', role: 'staff', displayName: '乙公司经办人' };

/** 这里没挂全局异常过滤器，按 Nest 的默认形状取：业务异常的 { error, code } 原样是响应体，校验异常在 message 数组里 */
const codeOf = (res: request.Response): string | undefined => {
  const m: unknown = res.body?.message;
  return (typeof m === 'object' && m !== null && !Array.isArray(m) ? (m as { code?: string }).code : undefined) ?? res.body?.code;
};
const textOf = (res: request.Response): string[] => {
  const m: unknown = res.body?.message;
  if (Array.isArray(m)) return m.map(String);
  if (typeof m === 'object' && m !== null) return [String((m as { error?: string }).error ?? '')];
  return [String(m ?? res.body?.error ?? '')];
};

describe('批量画像路由（真实公司闸 + 真实校验管道）', () => {
  let app: INestApplication;
  const candidateProfiles = jest.fn().mockResolvedValue({ items: [] });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ExpertAdminController],
      providers: [
        { provide: ExpertAdminService, useValue: {} },
        { provide: ExpertMemoService, useValue: {} },
        { provide: ExtractionReportPdfService, useValue: {} },
        { provide: ExpertExtractionService, useValue: { candidateProfiles } },
        ProjectCompanyScopeGuard,
        // 项目归属：甲公司的项目、乙公司的项目都在库里
        {
          provide: PrismaService,
          useValue: {
            bidProject: {
              findUnique: jest.fn(async (args: { where: { id: string } }) =>
                ({ id: args.where.id, companyId: args.where.id === OTHER_COMPANY_PROJECT ? 'company-a' : 'company-b' })),
            },
          },
        },
        // 登录人的视野只有乙公司
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn(async () => ({ all: false, companyIds: ['company-b'] })) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => {
      req.user = STAFF_OF_COMPANY_B;
      next();
    });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    candidateProfiles.mockClear();
  });

  it('对照：文本形式的他公司项目 → 403 COMPANY_SCOPE_FORBIDDEN，服务层没被调用', async () => {
    const res = await request(app.getHttpServer())
      .post('/expert-admin/extract/profiles')
      .send({ projectId: OTHER_COMPANY_PROJECT, userIds: ['expert-1'] });
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe('COMPANY_SCOPE_FORBIDDEN');
    expect(candidateProfiles).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['单元素数组', [OTHER_COMPANY_PROJECT]],
    ['多元素数组', [OTHER_COMPANY_PROJECT, OWN_COMPANY_PROJECT]],
    ['对象', { id: OTHER_COMPANY_PROJECT }],
    ['数字', 123],
    ['布尔', true],
  ])('projectId 是%s → 400，服务层没被调用，响应里没有画像', async (_label, projectId) => {
    const res = await request(app.getHttpServer())
      .post('/expert-admin/extract/profiles')
      .send({ projectId, userIds: ['expert-1'] });
    expect(res.status).toBe(400);
    expect(candidateProfiles).not.toHaveBeenCalled();
    expect(res.body?.items).toBeUndefined();
    expect(textOf(res)).toEqual(['项目编号应为文本']);
  });

  it.each<[string, unknown]>([
    ['文本', 'expert-1'],
    ['含对象的列表', ['expert-1', { id: 'expert-2' }]],
    ['含数字的列表', ['expert-1', 7]],
  ])('userIds 是%s → 400，服务层没被调用', async (_label, userIds) => {
    const res = await request(app.getHttpServer())
      .post('/expert-admin/extract/profiles')
      .send({ projectId: OWN_COMPANY_PROJECT, userIds });
    expect(res.status).toBe(400);
    expect(textOf(res)).toEqual(['人员名单应为文本列表']);
    expect(candidateProfiles).not.toHaveBeenCalled();
  });

  it('没带 projectId、或带的是空串与 null → 仍是 400 PROJECT_ID_REQUIRED（业务码不变）', async () => {
    for (const projectId of [undefined, '', '   ', null]) {
      const res = await request(app.getHttpServer())
        .post('/expert-admin/extract/profiles')
        .send(projectId === undefined ? { userIds: ['expert-1'] } : { projectId, userIds: ['expert-1'] });
      expect(res.status).toBe(400);
      expect(codeOf(res)).toBe('PROJECT_ID_REQUIRED');
    }
    expect(candidateProfiles).not.toHaveBeenCalled();
  });

  it('本公司项目 + 合法的请求体 → 201，服务层收到的项目是原样的文本、名单是原样的文本列表', async () => {
    candidateProfiles.mockResolvedValueOnce({ items: [{ userId: 'expert-1', phone: '139****0001' }] });
    const res = await request(app.getHttpServer())
      .post('/expert-admin/extract/profiles')
      .send({ projectId: `  ${OWN_COMPANY_PROJECT}  `, userIds: ['expert-1', 'expert-2'] });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ items: [{ userId: 'expert-1', phone: '139****0001' }] });
    expect(candidateProfiles).toHaveBeenCalledTimes(1);
    expect(candidateProfiles.mock.calls[0][0]).toBe(OWN_COMPANY_PROJECT);
    expect(candidateProfiles.mock.calls[0][1]).toEqual(['expert-1', 'expert-2']);
    expect(candidateProfiles.mock.calls[0][2]).toMatchObject({ role: 'staff' });
  });

  it('没带 userIds → 201 且名单是空列表（不报错）', async () => {
    const res = await request(app.getHttpServer())
      .post('/expert-admin/extract/profiles')
      .send({ projectId: OWN_COMPANY_PROJECT });
    expect(res.status).toBe(201);
    expect(candidateProfiles).toHaveBeenCalledWith(OWN_COMPANY_PROJECT, [], expect.anything(), expect.anything());
  });
});
