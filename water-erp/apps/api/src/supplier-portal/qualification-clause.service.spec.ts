import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  SupplierQualificationClauseService,
  validateClauseAcks,
  type ClauseAckInput,
  type ResolvedQualificationClauses,
} from './qualification-clause.service';
import { SupplierPortalService } from './supplier-portal.service';
import { stripComments } from '../../test/helpers/strip-comments';

function mkSvc(prisma: any, llm: any, portal: any = {}) {
  return new SupplierQualificationClauseService(prisma, llm, portal);
}

/** 按仓库 BadRequestException 断言先例：取 getResponse() 的正文（另回错误码供逐项断言） */
async function catch400(run: () => unknown | Promise<unknown>) {
  let caught: any;
  try {
    await run();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(BadRequestException);
  return caught.getResponse() as { code: string; error: string };
}

const PROJECT = { id: 'bp1', companyId: null, projectCode: 'P', projectManagementItemId: null, isExtractionOnly: false };
const SUPPLIER_FACE = {
  name: '甲公司', businessScope: '施工', registeredCapital: null, enterpriseType: null, industry: null, region: null,
  qualifications: [], performances: [],
};

/** checkClauses 走到的三张表：条款行（公告 ann1 带一条「条件一」）+ 项目名/方式 + 供应商本人资料 */
function mkCheckPrisma(overrides: Record<string, any> = {}) {
  return {
    supplier: { findUnique: jest.fn().mockResolvedValue({ ...SUPPLIER_FACE }) },
    bidProject: {
      findUnique: jest.fn().mockResolvedValue({ ...PROJECT, name: '项目甲', procurementMethod: '公开招标' }),
    },
    announcementQualificationClause: {
      findUnique: jest.fn().mockResolvedValue({ announcementId: 'ann1', clauses: [{ id: 'q1', content: '条件一' }] }),
    },
    ...overrides,
  };
}
const mkPortal = () =>
  ({
    assertProjectVisibleToSupplier: jest.fn(),
    resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }),
  }) as any;

describe('SupplierQualificationClauseService', () => {
  describe('resolveClausesForSupplier（供应商可见性闸 + 公告条款集）', () => {
    it('项目不存在 / 仅抽取项目 → 404 NOT_FOUND，不进可见性闸', async () => {
      const prisma: any = {
        bidProject: {
          findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({ ...PROJECT, isExtractionOnly: true }),
        },
      };
      const portal = mkPortal();
      await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bpX')).rejects.toMatchObject({
        status: 404,
        response: { code: 'NOT_FOUND' },
      });
      await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bp1')).rejects.toMatchObject({ status: 404 });
      expect(portal.assertProjectVisibleToSupplier).not.toHaveBeenCalled();
    });

    it('可见性闸拦下 → 原样抛出，不读公告与条款', async () => {
      const prisma = mkCheckPrisma();
      const portal = mkPortal();
      portal.assertProjectVisibleToSupplier.mockRejectedValue(
        new ForbiddenException({ error: '该项目不属于贵司归属公司范围', code: 'COMPANY_SCOPE_FORBIDDEN' }),
      );
      await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bp1')).rejects.toMatchObject({ status: 403 });
      expect(portal.assertProjectVisibleToSupplier).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'bp1', companyId: null }),
        's1',
      );
      expect(portal.resolveOwnAnnouncement).not.toHaveBeenCalled();
      expect(prisma.announcementQualificationClause.findUnique).not.toHaveBeenCalled();
    });

    it('项目在但当前公告不存在 / 公告无条款行 → null（无需勾选）', async () => {
      const prisma = mkCheckPrisma();
      prisma.announcementQualificationClause.findUnique.mockResolvedValue(null);
      const portal = mkPortal();
      await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bp1')).resolves.toBeNull();
      expect(prisma.announcementQualificationClause.findUnique).toHaveBeenCalledWith({ where: { announcementId: 'ann1' } });

      portal.resolveOwnAnnouncement.mockResolvedValue(null);
      prisma.announcementQualificationClause.findUnique.mockClear();
      await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bp1')).resolves.toBeNull();
      expect(prisma.announcementQualificationClause.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('resolveClauses（confirm-intent 内部复用——确认端点已过可见性闸，这里不再闸）', () => {
    it('clauses Json 按序摊平（q1..qn → orderIndex）', async () => {
      const prisma = {
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', projectCode: 'P1', projectManagementItemId: 'pmi1' }) },
        announcementQualificationClause: {
          findUnique: jest.fn().mockResolvedValue({ announcementId: 'ann1', clauses: [{ id: 'q1', content: '甲' }, { id: 'q2', content: '乙' }] }),
        },
      };
      const portal: any = { resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }) };
      await expect(mkSvc(prisma, {}, portal).resolveClauses('bp1')).resolves.toEqual({
        announcementId: 'ann1',
        clauses: [{ id: 'q1', content: '甲', orderIndex: 0 }, { id: 'q2', content: '乙', orderIndex: 1 }],
      });
      expect(portal.assertProjectVisibleToSupplier).toBeUndefined();
    });

    it('项目不存在 → null', async () => {
      const prisma = { bidProject: { findUnique: jest.fn().mockResolvedValue(null) } };
      await expect(mkSvc(prisma, {}, {}).resolveClauses('bpX')).resolves.toBeNull();
    });

    it('残缺条目（缺编号 / 正文为空 / 非对象）剔除后重新连号；条目全残或非数组 → null', async () => {
      const portal: any = { resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }) };
      const withClauses = (clauses: unknown) => ({
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', projectCode: 'P1', projectManagementItemId: null }) },
        announcementQualificationClause: { findUnique: jest.fn().mockResolvedValue({ announcementId: 'ann1', clauses }) },
      });
      await expect(mkSvc(withClauses([]), {}, portal).resolveClauses('bp1')).resolves.toBeNull();

      await expect(
        mkSvc(
          withClauses([{ id: 'q1', content: '甲' }, { content: '缺编号' }, { id: 'q2', content: '   ' }, null, { id: 'q3', content: '丙' }]),
          {},
          portal,
        ).resolveClauses('bp1'),
      ).resolves.toEqual({
        announcementId: 'ann1',
        clauses: [
          { id: 'q1', content: '甲', orderIndex: 0 },
          { id: 'q3', content: '丙', orderIndex: 1 },
        ],
      });

      await expect(mkSvc(withClauses([{ id: 'q1', content: '' }]), {}, portal).resolveClauses('bp1')).resolves.toBeNull();
      await expect(mkSvc(withClauses({ id: 'q1', content: '不是数组' }), {}, portal).resolveClauses('bp1')).resolves.toBeNull();
      await expect(mkSvc(withClauses(null), {}, portal).resolveClauses('bp1')).resolves.toBeNull();
    });

    it('撞号时取本项目公告的条款，不取撞号的别家公告——校正靠读公告 metadata，取条款集时必须选上', async () => {
      // 本项目：内部编号 BID-1、业务编号 ZJ-001；别家公告的 relatedProjectCode 恰为 BID-1 且发布得更晚——
      // 按编号查先命中别家，须靠「公告 metadata.projectCode ≠ 本项目业务编号」这一步校正回来。
      // 用真实的 resolveOwnAnnouncement + 只认 select 的假 prisma：不选 metadata 就读不到校正依据。
      const rows: any[] = [
        { id: 'ann-mine', relatedProjectCode: 'ZJ-001', metadata: { projectCode: 'ZJ-001' }, createdAt: 1 },
        { id: 'ann-other', relatedProjectCode: 'BID-1', metadata: { projectCode: 'BID-1' }, createdAt: 2 },
      ];
      const clauseRowOf: Record<string, unknown> = {
        'ann-mine': { id: 'q1', content: '本项目条款' },
        'ann-other': { id: 'q9', content: '别家条款' },
      };
      const prisma: any = {
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ projectCode: 'ZJ-001' }) },
        announcement: {
          findFirst: jest.fn(async ({ where, select }: any) => {
            const hit = rows
              .filter((r) => (where.relatedProjectCode
                ? where.relatedProjectCode.in.includes(r.relatedProjectCode)
                : r.metadata.projectCode === where.metadata.equals))
              .sort((a, b) => b.createdAt - a.createdAt)[0];
            if (!hit) return null;
            const picked: Record<string, unknown> = {};
            for (const key of Object.keys(select)) if (key in hit) picked[key] = hit[key];
            return picked;
          }),
        },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', projectCode: 'BID-1', projectManagementItemId: 'pmi1' }) },
        announcementQualificationClause: {
          findUnique: jest.fn(async ({ where }: any) => ({ announcementId: where.announcementId, clauses: [clauseRowOf[where.announcementId]] })),
        },
      };
      // 真实门户服务只用到 prisma（构造函数体为空）
      const realPortal: any = new (SupplierPortalService as any)(prisma);
      const spy = jest.spyOn(realPortal, 'resolveOwnAnnouncement');

      await expect(mkSvc(prisma, {}, realPortal).resolveClauses('bp1')).resolves.toEqual({
        announcementId: 'ann-mine',
        clauses: [{ id: 'q1', content: '本项目条款', orderIndex: 0 }],
      });
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ projectCode: 'BID-1', projectManagementItemId: 'pmi1' }),
        expect.objectContaining({ id: true, metadata: true }),
      );
    });
  });

  describe('checkClauses（AI 检验：失败降级，不阻断拟参与）', () => {
    it('正常路径逐条回填 status/note；提示词走共享核心（条款 + 供应商本人资料）', async () => {
      const prisma = mkCheckPrisma();
      const portal = mkPortal();
      const llm: any = {
        chatJson: jest.fn().mockResolvedValue({ items: [{ index: 1, status: '不符合', evidenceType: 'none', refs: [], note: '库内无对应资质' }] }),
      };
      await expect(mkSvc(prisma, llm, portal).checkClauses('s1', 'bp1')).resolves.toEqual({
        degraded: false,
        results: [{ clauseId: 'q1', status: '不符合', note: '库内无对应资质' }],
      });
      expect(llm.chatJson).toHaveBeenCalledTimes(1);
      const [system, user, temperature] = llm.chatJson.mock.calls[0];
      expect(temperature).toBe(0);
      expect(system).toContain('逐条对照判定');
      expect(user).toContain('项目甲（公开招标）');
      expect(user).toContain('1. 条件一');
      // 供应商本人资料进了提示词（经营范围）；企业名称不在提示词里——共享核心只送判定要用的资料
      expect(user).toContain('经营范围：施工');
    });

    it('多条条款按条款集顺序逐条对应（不按模型回的次序）', async () => {
      const prisma = mkCheckPrisma();
      prisma.announcementQualificationClause.findUnique.mockResolvedValue({
        announcementId: 'ann1',
        clauses: [{ id: 'qa', content: '条款甲' }, { id: 'qb', content: '条款乙' }],
      });
      const llm: any = {
        chatJson: jest.fn().mockResolvedValue({
          items: [
            { index: 2, status: '符合', evidenceType: 'scope', refs: [], note: '乙条有依据' },
            { index: 1, status: '待核实', evidenceType: 'none', refs: [], note: '甲条缺材料' },
          ],
        }),
      };
      await expect(mkSvc(prisma, llm, mkPortal()).checkClauses('s1', 'bp1')).resolves.toEqual({
        degraded: false,
        results: [
          { clauseId: 'qa', status: '待核实', note: '甲条缺材料' },
          { clauseId: 'qb', status: '符合', note: '乙条有依据' },
        ],
      });
    });

    it('供应商视角取数面只有基本信息 + 资质 + 业绩——不带内部评价与标签', async () => {
      const prisma = mkCheckPrisma();
      await mkSvc(prisma, { chatJson: jest.fn().mockRejectedValue(new Error('down')) }, mkPortal()).checkClauses('s1', 'bp1');
      const select = prisma.supplier.findUnique.mock.calls[0][0].select;
      expect(Object.keys(select).sort()).toEqual([
        'businessScope', 'enterpriseType', 'industry', 'name', 'performances', 'qualifications', 'region', 'registeredCapital',
      ]);
      // 只取调用方本人的资料
      expect(prisma.supplier.findUnique.mock.calls[0][0].where).toEqual({ id: 's1' });
    });

    it('LLM 异常 → degraded，原因引到「自行逐条核对」', async () => {
      const prisma = mkCheckPrisma();
      const portal = mkPortal();
      const llmBad: any = { chatJson: jest.fn().mockRejectedValue(new Error('down')) };
      const bad = await mkSvc(prisma, llmBad, portal).checkClauses('s1', 'bp1');
      expect(bad.degraded).toBe(true);
      expect((bad as any).reason).toContain('核对');
    });

    it('模型回的条数不齐 / 序号越界 → 降级，不把残缺结论当逐条结果回给供应商', async () => {
      const prisma = mkCheckPrisma();
      const short = await mkSvc(prisma, { chatJson: jest.fn().mockResolvedValue({ items: [] }) }, mkPortal()).checkClauses('s1', 'bp1');
      expect(short.degraded).toBe(true);
      const outOfRange = await mkSvc(
        prisma,
        { chatJson: jest.fn().mockResolvedValue({ items: [{ index: 2, status: '符合', note: 'x' }] }) },
        mkPortal(),
      ).checkClauses('s1', 'bp1');
      expect(outOfRange.degraded).toBe(true);
    });

    it('公告未携带资格条款集 → degraded 并说明无需检验，不调模型', async () => {
      const prisma = mkCheckPrisma();
      prisma.announcementQualificationClause.findUnique.mockResolvedValue(null);
      const llm: any = { chatJson: jest.fn() };
      const r = await mkSvc(prisma, llm, mkPortal()).checkClauses('s1', 'bp1');
      expect(r.degraded).toBe(true);
      expect((r as any).reason).toContain('无需检验');
      expect(llm.chatJson).not.toHaveBeenCalled();
    });

    it('供应商资料读取失败 → degraded，不调模型', async () => {
      const prisma = mkCheckPrisma();
      prisma.supplier.findUnique.mockResolvedValue(null);
      const llm: any = { chatJson: jest.fn() };
      const r = await mkSvc(prisma, llm, mkPortal()).checkClauses('s1', 'bp1');
      expect(r).toEqual({ degraded: true, reason: '供应商资料读取失败，请刷新重试' });
      expect(llm.chatJson).not.toHaveBeenCalled();
    });
  });

  it('读源码绊线：供应商视角取数面不含内部评价（evaluations），检验走共享核心', () => {
    const code = stripComments(readFileSync(join(__dirname, 'qualification-clause.service.ts'), 'utf8'), { keepLines: false });
    expect(code).not.toContain('evaluations');
    expect(code).toContain('buildQualificationMatchPrompts');
  });

  describe('同模块互注的接线（门户服务 ⇄ 条款服务）', () => {
    /** 按指定先后把两个服务模块载入模块表，再用 Nest 容器按真实装饰器元数据解析一遍（其余依赖以空对象顶替）。
     *  后载入的一方在对方模块求值到一半时定义，构造参数上的类引用此刻还拿不到——两种先后都要能解析。 */
    async function bootPair(first: 'portal' | 'clause') {
      let out: any;
      await jest.isolateModulesAsync(async () => {
        const loadPortal = () => require('./supplier-portal.service');
        const loadClause = () => require('./qualification-clause.service');
        if (first === 'portal') loadPortal();
        else loadClause();
        const { Test } = require('@nestjs/testing');
        const { SupplierPortalService } = loadPortal();
        const { SupplierQualificationClauseService } = loadClause();
        const svc = (p: string) => {
          const m = require(p);
          return m[Object.keys(m).find((k) => k.endsWith('Service'))!];
        };
        const deps = [
          '../prisma/prisma.service',
          '../announcement/bid-document.service',
          '../common/crypto/signature.service',
          '../bid-backup/bid-backup.service',
          '../common/crypto/dual-envelope.service',
          '../local-ai/llm.service',
          '../notification/notification.service',
          '../bid/bid.service',
        ].map((p) => ({ provide: svc(p), useValue: {} }));
        deps.push({ provide: 'REDIS_CLIENT', useValue: {} });
        const mod = await Test.createTestingModule({
          providers: [SupplierPortalService, SupplierQualificationClauseService, ...deps],
        }).compile();
        out = {
          Portal: SupplierPortalService,
          Clause: SupplierQualificationClauseService,
          portal: mod.get(SupplierPortalService),
          clause: mod.get(SupplierQualificationClauseService),
        };
        await mod.close();
      });
      return out as { Portal: new (...args: any[]) => any; Clause: new (...args: any[]) => any; portal: any; clause: any };
    }

    it.each(['portal', 'clause'] as const)('%s 先载入：两侧互相注入都能解析', async (first) => {
      const { Portal, Clause, portal, clause } = await bootPair(first);
      expect(clause).toBeInstanceOf(Clause);
      expect(clause.portal).toBeInstanceOf(Portal);
      expect(portal.qualificationClauseService).toBeInstanceOf(Clause);
    });
  });
});

describe('validateClauseAcks（confirm-intent 硬闸）', () => {
  const set: ResolvedQualificationClauses = {
    announcementId: 'ann1',
    clauses: [
      { id: 'q1', content: '甲', orderIndex: 0 },
      { id: 'q2', content: '乙', orderIndex: 1 },
    ],
  };

  it('缺 → CLAUSE_ACK_REQUIRED；漏一条 / 含未勾 → CLAUSE_ACK_INCOMPLETE；越界 id → CLAUSE_ACK_MISMATCH', async () => {
    expect((await catch400(() => validateClauseAcks(set, undefined))).code).toBe('CLAUSE_ACK_REQUIRED');
    expect((await catch400(() => validateClauseAcks(set, []))).code).toBe('CLAUSE_ACK_REQUIRED');
    expect((await catch400(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }]))).code).toBe('CLAUSE_ACK_INCOMPLETE');
    expect(
      (await catch400(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: false }]))).code,
    ).toBe('CLAUSE_ACK_INCOMPLETE');
    expect(
      (await catch400(() => validateClauseAcks(set, [
        { clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: true }, { clauseId: 'q9', checked: true },
      ]))).code,
    ).toBe('CLAUSE_ACK_MISMATCH');
  });

  it('重复 clauseId（即使后者为 true）→ CLAUSE_ACK_MISMATCH', async () => {
    expect(
      (await catch400(() => validateClauseAcks(set, [
        { clauseId: 'q1', checked: false }, { clauseId: 'q1', checked: true },
      ]))).code,
    ).toBe('CLAUSE_ACK_MISMATCH');
    expect(
      (await catch400(() => validateClauseAcks(set, [
        { clauseId: 'q1', checked: false }, { clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: true },
      ]))).code,
    ).toBe('CLAUSE_ACK_MISMATCH');
  });

  it('三条提示都说人话：先说该做什么，再说为什么', async () => {
    expect((await catch400(() => validateClauseAcks(set, undefined))).error).toBe('请先逐条确认资格条件条款，再确认参与意向');
    expect((await catch400(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }]))).error).toBe('资格条件条款须全部勾选确认后才能确认参与');
    expect(
      (await catch400(() => validateClauseAcks(set, [
        { clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: true }, { clauseId: 'q9', checked: true },
      ]))).error,
    ).toBe('勾选记录与公告条款不一致，请刷新后重试');
  });

  it('全勾 → 返回留痕快照：条款正文取服务端条款集、同一勾选时刻、带上模型结论', () => {
    const acks: ClauseAckInput[] = [{ clauseId: 'q1', checked: true, aiStatus: '不符合' }, { clauseId: 'q2', checked: true }];
    const snap = validateClauseAcks(set, acks);
    expect(snap).toHaveLength(2);
    expect(snap[0]).toMatchObject({ clauseId: 'q1', content: '甲', aiStatus: '不符合' });
    expect(snap[0].checkedAt).toBeTruthy();
    expect(new Date(snap[0].checkedAt).toISOString()).toBe(snap[0].checkedAt);
    expect(snap[1]).toMatchObject({ clauseId: 'q2', content: '乙' });
    expect(snap[1].aiStatus).toBeUndefined();
    // 不改调用方传入的数组
    expect(acks[0]).toEqual({ clauseId: 'q1', checked: true, aiStatus: '不符合' });
  });
});
