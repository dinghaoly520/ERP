import { BadRequestException } from '@nestjs/common';
import { TenderWriteService } from './tender-write.service';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** 导出评分链（2026-12-01 一体化 spec Task 4）：PMI 权威优先、草稿迁移兜底、三闸导出闸。 */
describe('TenderWriteService 评分导出链', () => {
  const build = (prisma: Record<string, any>) =>
    new TenderWriteService({} as any, {} as any, prisma as any);

  const snapshot: ScoringStandardSnapshot = {
    items: [
      { category: 'QUALIFICATION', name: '资格审查', maxScore: 0, points: [] },
      { category: 'TECHNICAL', name: '技术方案', maxScore: 60, scoringCriteria: '完全响应满分', points: [{ name: '施工组织', fullScore: 40 }, { name: '参数响应', fullScore: 20 }] },
      { category: 'PRICE', name: '价格部分', maxScore: 40, scoringCriteria: '价格分=（评审基准价/评审报价）×40', points: [{ name: '价格分', fullScore: 40 }] },
    ],
  };

  it('resolveDraftScoringSnapshot：v2 直用、旧形状迁移、畸形拒识', () => {
    const svc = build({});
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: snapshot.items })).toEqual(snapshot);
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: [{ factor: '价格部分', score: '40', criteria: '公式', note: '/' }] })?.items[0].name).toBe('价格部分');
    expect(svc.resolveDraftScoringSnapshot({ scoringItems: '垃圾' })).toBeNull();
    expect(svc.resolveDraftScoringSnapshot({})).toBeNull();
  });

  it('tryLoadScoringSnapshotFromPmi：BP 存在 → BidScoreItem 归一快照', async () => {
    const prisma = {
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp1' }) },
      bidScoreItem: {
        findMany: jest.fn().mockResolvedValue([
          { category: 'TECHNICAL', name: '技术方案', maxScore: '60', scoringCriteria: '细则', evidenceHint: null,
            points: [{ name: '施工组织', fullScore: '40', evidenceHint: '要点', objective: true, seq: 0 }] },
        ]),
      },
    };
    const svc = build(prisma);
    const r = await svc.tryLoadScoringSnapshotFromPmi('pmi-1', 2);
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith({ where: { projectManagementItemId: 'pmi-1', round: 2 }, select: { id: true } });
    expect(r.bpId).toBe('bp1');
    expect(r.snapshot?.items[0].maxScore).toBe(60);
    expect(r.snapshot?.items[0].points[0].fullScore).toBe(40);
  });

  it('BP 不存在 → null（不凭空建 BP）', async () => {
    const prisma = { bidProject: { findFirst: jest.fn().mockResolvedValue(null) } };
    const svc = build(prisma);
    expect(await svc.tryLoadScoringSnapshotFromPmi('pmi-x', 1)).toEqual({ snapshot: null, bpId: null });
  });

  it('assertExportScoringReady：完整标准放行；未填/不完整分别报错', () => {
    const svc = build({});
    expect(() => svc.assertExportScoringReady(snapshot)).not.toThrow();
    expect(() => svc.assertExportScoringReady(null)).toThrow(BadRequestException);
    const incomplete: ScoringStandardSnapshot = { items: [{ category: 'TECHNICAL', name: '技术', maxScore: 100, points: [] }] };
    expect(() => svc.assertExportScoringReady(incomplete)).toThrow(/未设置得分点/);
  });

  it('scoringSnapshotToDocxRows：类目前缀/通过制/得分点圈号拼接/说明列', async () => {
    const { scoringSnapshotToDocxRows } = await import('@water-erp/shared');
    const rows = scoringSnapshotToDocxRows(snapshot);
    expect(rows[0].score).toBe('通过制');
    expect(rows[1].factor).toBe('技术评审·技术方案');
    expect(rows[1].score).toBe('60');
    expect(rows[1].criteria).toContain('完全响应满分');
    expect(rows[1].criteria).toContain('①施工组织（满分40）');
    expect(rows[1].criteria).toContain('②参数响应（满分20）');
    expect(rows[2].criteria).toContain('价格分=（评审基准价/评审报价）×40');
    expect(rows[0].note).toBe('/');
  });
});

/** 出 docx 的用例要过真模板渲染：本机各 4 秒多（每个占位符一条正则扫整份 document.xml，各 0.3 秒上下）。
 *  CI 机器慢好几倍，默认的 20 秒上限 2026-12-02 被顶破过。这两条单独放宽到 60 秒。 */
const EXPORT_DOCX_TIMEOUT_MS = 60_000;

/** exportDocument 的 PMI 覆写接线（2026-12-01 裁量 B）：覆写收口到四评分必填类型——
 *  非四类型（竞价）即使携带 pmiProjectId 也不查 BP、不覆写 answers.scoringItems。 */
describe('TenderWriteService exportDocument PMI 覆写接线', () => {
  const build = (prisma: Record<string, any>) =>
    new TenderWriteService({} as any, {} as any, prisma as any);

  const authoritativeRows = [
    { category: 'PRICE', name: '价格部分', maxScore: '40', scoringCriteria: '价格公式', evidenceHint: null,
      points: [{ name: '价格分', fullScore: '40', evidenceHint: null, objective: true, seq: 0 }] },
    { category: 'TECHNICAL', name: '技术方案', maxScore: '60', scoringCriteria: '细则', evidenceHint: null,
      points: [{ name: '施工组织', fullScore: '60', evidenceHint: null, objective: true, seq: 0 }] },
  ];
  const prismaWithBp = () => ({
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    company: { findUnique: jest.fn().mockResolvedValue(null) },
    bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp1' }) },
    bidScoreItem: { findMany: jest.fn().mockResolvedValue(authoritativeRows) },
    systemConfig: { upsert: jest.fn().mockResolvedValue({}) },
  });
  // 够过真模板渲染的最小答案集（占位符缺省留空，不抛）
  const base = {
    projectName: '测试项目', coverDate: '2026-06-02', projectOverview: '概况', procurementContent: '内容',
    maxPrice: '1000', qualificationRequirements: '资质', consortiumForm: '', consortiumFormType: 'reject',
    documentPrice: '0', responseSubmissionTime: '2026-06-04', contactName: '张三', contactPhone: '13800000000',
    contactEmail: 'a@b.c', responseDepositType: 'none', responseDepositAmount: '', responseDepositForm: 'cash',
    responseDepositBankInfo: '', responseDepositOtherForm: '', responseDepositOtherRequirement: '/',
    responseDepositOtherRequirementType: 'none', responseDepositNonRefundType: 'none', responseDepositNonRefundContent: '',
    performanceDepositType: 'none', performanceDepositAmount: '', performanceDepositForm: 'cash', performanceDepositOtherForm: '',
    evaluationMethod: '综合评分法', contractSubcontracting: '', contractSubcontractingType: 'none', siteSurvey: '/',
    siteSurveyType: 'none', copyCount: '4', evaluationCommitteeCount: '5', businessRequirements: '商务', technicalRequirements: '技术',
    submissionRequirements: '', submissionRequirementsType: 'none', quotationLetterType: 'table', quotationLetter: '',
  } as Record<string, unknown>;

  it('四类型（询比）携 pmiProjectId：查 BP、覆写草稿、过三闸出 docx', async () => {
    const prisma = prismaWithBp();
    const answers = { ...base, scoringItems: [] }; // 草稿为空：无覆写必被闸拦
    const r = await build(prisma).exportDocument({ documentType: 'INQUIRY_PURCHASE', answers, pmiProjectId: 'pmi-1', round: 3 } as never);
    expect(prisma.bidProject.findFirst).toHaveBeenCalledTimes(1);
    // T4 M-2：读评分项与 listScoreItems 同序（类目法定序→同类目创建序）——导出文书与评分标准页同序
    expect(prisma.bidScoreItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: 'bp1' }, orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] }),
    );
    expect((answers.scoringItems as Array<Record<string, unknown>>).map((it) => it.name)).toEqual(['价格部分', '技术方案']);
    expect(r.format).toBe('docx');
    // 导出指纹落库（2026-12-07 用户裁定）：键按 BP、值为本次写入文件的评分标准指纹
    expect(prisma.systemConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: 'scoring-export-fingerprint:bp1' } }),
    );
  }, EXPORT_DOCX_TIMEOUT_MS);

  it('非四类型（竞价）携 pmiProjectId：不查 BP、answers.scoringItems 原样', async () => {
    const prisma = prismaWithBp();
    const draft = [{ factor: '价格', score: '100', criteria: 'x', note: '/' }];
    const answers = { ...base, scoringItems: draft };
    await build(prisma).exportDocument({ documentType: 'INTERNAL_BIDDING', answers, pmiProjectId: 'pmi-1', round: 1 } as never);
    expect(prisma.bidProject.findFirst).not.toHaveBeenCalled();
    expect(prisma.bidScoreItem.findMany).not.toHaveBeenCalled();
    expect(answers.scoringItems).toBe(draft);
  });

  /** 审查 I-1（修复轮 1）：pmiProjectId 由前端携带，裸读可让 A 公司 staff 把 B 公司评分标准渲染进 docx。
   *  归属闸口径照抄 BidCompanyScopeGuard：admin 全量放行；其余仅限 PMI.companyId === 登录人公司，
   *  任一侧为 null（存量无归属 / 账号未挂公司）即 403。 */
  it('归属闸：staff 跨公司 → 403 COMPANY_SCOPE_FORBIDDEN 且不读评分项；PMI 无归属 → 403；admin 跨公司 → 放行', async () => {
    // staff（A 公司）读 B 公司 PMI：拒，且评分项零读取
    const staffPrisma = {
      ...prismaWithBp(),
      user: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-A', role: 'staff' }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-B' }) },
    };
    await expect(
      build(staffPrisma).exportDocument(
        { documentType: 'INQUIRY_PURCHASE', answers: { ...base, scoringItems: [] }, pmiProjectId: 'pmi-1' } as never,
        { sub: 'u-staff' },
      ),
    ).rejects.toMatchObject({ status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN', error: '该项目不属于本公司' } });
    expect(staffPrisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u-staff' }, select: { companyId: true, role: true } });
    expect(staffPrisma.projectManagementItem.findUnique).toHaveBeenCalledWith({ where: { id: 'pmi-1' }, select: { companyId: true } });
    expect(staffPrisma.bidScoreItem.findMany).not.toHaveBeenCalled();

    // PMI 存量无归属（companyId null）：对非 admin 同样 403（BidCompanyScopeGuard 既有 null 语义）
    const orphanPrisma = {
      ...staffPrisma,
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ companyId: null }) },
      bidScoreItem: { findMany: jest.fn() },
    };
    await expect(
      build(orphanPrisma).exportDocument(
        { documentType: 'INQUIRY_PURCHASE', answers: { ...base, scoringItems: [] }, pmiProjectId: 'pmi-1' } as never,
        { sub: 'u-staff' },
      ),
    ).rejects.toMatchObject({ status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(orphanPrisma.bidScoreItem.findMany).not.toHaveBeenCalled();

    // admin 跨公司：全量放行，不查 PMI 归属，评分项照读
    const adminPrisma = {
      ...prismaWithBp(),
      user: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-A', role: 'admin' }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ companyId: 'co-B' }) },
    };
    const r = await build(adminPrisma).exportDocument(
      { documentType: 'INQUIRY_PURCHASE', answers: { ...base, scoringItems: [] }, pmiProjectId: 'pmi-1' } as never,
      { sub: 'u-admin' },
    );
    expect(r.format).toBe('docx');
    expect(adminPrisma.bidScoreItem.findMany).toHaveBeenCalledTimes(1);
    expect(adminPrisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  }, EXPORT_DOCX_TIMEOUT_MS);
});
