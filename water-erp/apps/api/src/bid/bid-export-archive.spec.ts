import { Test, TestingModule } from '@nestjs/testing';
import { BidService } from './bid.service';
import { BidOpeningRecordService } from './bid-opening-record.service';
import { BidScoreStandardService } from './bid-score-standard.service';
import { GbCodeService } from '../common/gb-code.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { ClarificationAiService } from './clarification-ai.service';
import { BidGateway } from './bid.gateway';
import { ScoreStandardValidator } from './score-standard-validator.service';
import { StorageService } from '../storage/storage.service';
import { PriceFormulaService } from './price-formula.service';
import { AdminKeyService } from '../common/crypto/admin-keystore.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { SignatureService } from '../common/crypto/signature.service';

/* P2-2（2026-09-09）：归档包导出的评标期匿名化——与 listScores/getProject 同口径，
   防止导出通道成为 EXPERT_SCORE_ANONYMIZED_DURING_EVAL 的旁路。 */

function makePrismaMock() {
  return {
    bidProject: { findUnique: jest.fn() },
    openingHallMessage: { findMany: jest.fn().mockResolvedValue([]) },
    supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    workTemplate: { findFirst: jest.fn().mockResolvedValue(null) },
    aiBidAnalysisTask: { findUnique: jest.fn().mockResolvedValue(null) },
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
    bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) }, // 唱标金额单位戳列（2026-09-14 util 查询）
  } as any;
}

async function buildService(prisma: any) {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      BidService,
      BidOpeningRecordService,
      BidScoreStandardService,
      { provide: PrismaService, useValue: prisma },
      { provide: GbCodeService, useValue: { allocateProjectCode: async () => 'GB-TEST', allocateProcureCode: async () => 'GB-PROC-TEST' } },
      { provide: NotificationService, useValue: { sendToRole: jest.fn().mockResolvedValue(undefined) } },
      { provide: ScoreStandardValidator, useValue: { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
      { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
      { provide: ClarificationAiService, useValue: {} },
      { provide: BidGateway, useValue: {} },
      { provide: StorageService, useValue: { upload: jest.fn().mockResolvedValue(undefined) } },
      { provide: 'BullQueue_tender-processing', useValue: {} },
      { provide: AdminKeyService, useValue: { readPrivateKey: jest.fn(), getActiveCert: jest.fn(), ensureBootstrap: jest.fn(), generate: jest.fn() } },
      { provide: DualEnvelopeService, useValue: { decryptOuterFile: jest.fn(), verifyFieldsCommit: jest.fn() } },
      { provide: SignatureService, useValue: { verify: jest.fn().mockReturnValue(false) } },
    ],
  }).compile();
  return moduleRef.get(BidService);
}

const EXPERTS = [
  {
    id: 'e1', expertName: '张评审', expertRole: '正选', reportConfirmed: false, major: '技术',
    scoreRecords: [{ supplierId: 'bs1', score: 8, reason: 'ok', scoreItem: { name: '技术方案' } }],
  },
];

describe('exportArchivePackage — P2-2 评标期匿名化（防导出旁路）', () => {
  afterEach(() => { delete process.env.EXPERT_SCORE_ANONYMIZED_DURING_EVAL; });

  const mkProject = (stage: string) => ({
    id: 'p1', projectCode: 'GK-1', name: 'P', stage, procurementMethod: '公开招标', budget: 1,
    scope: null, qualification: null, contact: null,
    suppliers: [{ supplierName: '甲公司', downloadStatus: 'x', submitStatus: '已提交', encryptStatus: 'x', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' }],
    openingSession: null, openingRecords: [],
    experts: EXPERTS,
    scoreItems: [], clarifications: [], supervisionLogs: [], archiveItems: [], evaluationResults: [],
  });

  it('EVALUATING 且专家未全员确认 → JSON expertScores 以「专家 N」脱敏，实名不出现在包内', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(mkProject('EVALUATING'));
    const pkg = await svc.exportArchivePackage('p1', 'json', 'full') as any;
    expect(pkg.sections.expertScores[0].expertName).toBe('专家 1');
    expect(JSON.stringify(pkg)).not.toContain('张评审');
  });

  it('EVALUATING → CSV 专家列同样脱敏', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(mkProject('EVALUATING'));
    const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
    expect(csv).toContain('专家 1');
    expect(csv).not.toContain('张评审');
  });

  it('ARCHIVED（或全员已确认）→ 实名保留（归档证据文件口径回归）', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(mkProject('ARCHIVED'));
    const pkg = await svc.exportArchivePackage('p1', 'json', 'full') as any;
    expect(pkg.sections.expertScores[0].expertName).toBe('张评审');
  });

  it('生效开标记录模板无 columns 但有 fields → 自动按 供应商+fields+解密结果+确认状态 派生 CSV 列，缺 customFields 输出空串', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.workTemplate.findFirst.mockResolvedValue({
      id: 'wt1', kind: 'opening_record', isActive: true,
      content: {
        fields: [
          { key: 'amount', label: '投标报价', type: 'text', required: true },
          { key: 'period', label: '工期', type: 'text', required: true },
          { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true },
          { key: 'bondStatus', label: '保证金', type: 'select', options: ['已缴纳'], required: true },
          { key: 'projectManager', label: '项目经理', type: 'text' },
        ],
      },
    });
    prisma.bidProject.findUnique.mockResolvedValue({
      ...mkProject('ARCHIVED'),
      openingRecords: [
        { id: 'r1', bidSupplierId: 'bs1', supplierName: '甲公司', amount: '100', amountUnit: '万元', period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '供应商已确认', customFields: { projectManager: '张工' } },
        { id: 'r2', bidSupplierId: 'bs2', supplierName: '乙公司', amount: '120', amountUnit: '万元', period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '待供应商确认', customFields: null },
      ],
    });
    const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
    expect(csv).toContain('"供应商","投标报价","工期","质量承诺","保证金","项目经理","解密结果","确认状态"');
    expect(csv).toContain('"甲公司","100 万元","90天","合格","已缴纳","张工","解密成功","供应商已确认"');
    expect(csv).toContain('"乙公司","120 万元","90天","合格","已缴纳","","解密成功","待供应商确认"');
    expect(csv).not.toContain('undefined');
  });

  it('生效开标记录模板同时存在 columns 与 fields → 仍以 columns 为准', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.workTemplate.findFirst.mockResolvedValue({
      id: 'wt2', kind: 'opening_record', isActive: true,
      content: {
        columns: [{ key: 'supplierName', label: '投标人' }, { key: 'amount', label: '总价' }],
        fields: [{ key: 'projectManager', label: '项目经理', type: 'text' }],
      },
    });
    prisma.bidProject.findUnique.mockResolvedValue({
      ...mkProject('ARCHIVED'),
      openingRecords: [
        { id: 'r1', bidSupplierId: 'bs1', supplierName: '甲公司', amount: '100', amountUnit: null, period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '供应商已确认', customFields: { projectManager: '张工' } },
      ],
    });
    const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
    expect(csv).toContain('"投标人","总价"');
    expect(csv).not.toContain('"项目经理"');
  });

  it('生效模板 fields 中自定义键与记录主列（如 supplierName）重名时：派生列读 customFields、不被主列遮蔽', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.workTemplate.findFirst.mockResolvedValue({
      id: 'wt3', kind: 'opening_record', isActive: true,
      content: {
        fields: [
          { key: 'amount', label: '报价', type: 'text', required: true },
          { key: 'period', label: '工期', type: 'text', required: true },
          { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true },
          { key: 'bondStatus', label: '保证金', type: 'select', options: ['已缴纳'], required: true },
          { key: 'supplierName', label: '经办备注', type: 'text' },
        ],
      },
    });
    prisma.bidProject.findUnique.mockResolvedValue({
      ...mkProject('ARCHIVED'),
      openingRecords: [
        { id: 'r1', bidSupplierId: 'bs1', supplierName: '甲公司', amount: '100', amountUnit: '万元', period: '90天', qualityTarget: '合格', bondStatus: '已缴纳', decryptResult: '解密成功', confirmStatus: '供应商已确认', customFields: { supplierName: '现场特殊说明' } },
      ],
    });
    const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;
    expect(csv).toContain('"供应商","报价","工期","质量承诺","保证金","经办备注","解密结果","确认状态"');
    expect(csv).toContain('"甲公司","100 万元","90天","合格","已缴纳","现场特殊说明","解密成功","供应商已确认"');
  });
});

/* 投递状态出字（术语基线 3.5，2026-12-16）：CSV「投标人名单」段表头改「投递状态」，库里原值
   「待提交／已提交／已撤回」经共享包 BID_SUBMIT_STATUS_LABEL 出「未投递／已投递／已撤回」；
   没登记的值回落原值。只改显示——判断口径（已投递家数、解密资格）仍比原值，不在本用例。 */
describe('exportArchivePackage — CSV 投递状态经共享包出字', () => {
  const mkProjectWithSuppliers = (suppliers: Array<Record<string, string>>) => ({
    id: 'p1', projectCode: 'GK-1', name: 'P', stage: 'ARCHIVED', procurementMethod: '公开招标', budget: 1,
    scope: null, qualification: null, contact: null,
    suppliers,
    openingSession: null, openingRecords: [],
    experts: [], scoreItems: [], clarifications: [], supervisionLogs: [], archiveItems: [], evaluationResults: [],
  });

  it('表头「投递状态」；三家原值分别出「未投递／已投递／已撤回」，未登记的值回落原值', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(mkProjectWithSuppliers([
      { supplierName: '甲', downloadStatus: 'x', submitStatus: '待提交', encryptStatus: 'x', decryptStatus: 'PENDING', confirmStatus: 'PENDING' },
      { supplierName: '乙', downloadStatus: 'x', submitStatus: '已提交', encryptStatus: 'x', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
      { supplierName: '丙', downloadStatus: 'x', submitStatus: '已撤回', encryptStatus: 'x', decryptStatus: 'PENDING', confirmStatus: 'PENDING' },
      { supplierName: '丁', downloadStatus: 'x', submitStatus: '历史值', encryptStatus: 'x', decryptStatus: 'PENDING', confirmStatus: 'PENDING' },
    ]));
    const csv = await svc.exportArchivePackage('p1', 'csv', 'full') as string;

    const roster = csv.slice(csv.indexOf('=== 投标人名单 ==='), csv.indexOf('=== 开标记录表 ==='));
    expect(roster).toContain('"供应商名称","下载状态","投递状态","加密状态","解密状态","确认状态"');
    expect(roster).not.toContain('提交状态');
    expect(roster).toContain('"甲","x","未投递"');
    expect(roster).toContain('"乙","x","已投递"');
    expect(roster).toContain('"丙","x","已撤回"');
    expect(roster).toContain('"丁","x","历史值"');
    expect(roster).not.toContain('"已提交"');
    expect(roster).not.toContain('"待提交"');
  });
});
