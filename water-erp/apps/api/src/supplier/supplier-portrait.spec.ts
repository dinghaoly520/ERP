import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { VerificationService } from '../verification/verification.service';
import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/** 评标结果行（写入口径见 generateEvaluationResults）：recommended＝中标候选人（默认前几名都有），
 *  winner＝定标事实里的中标人（生成时默认第一名未废标行，可在开评标管理端改标、可多家）。 */
interface EvalRow {
  projectId: string;
  supplierId: string;
  rank: number;
  recommended: boolean;
  winner: boolean;
  disqualified: boolean;
}

/** 按 select 裁行的假库：只回查询里选到的列——查询漏选某一列时读到的是 undefined（与真库一致）。
 *  不裁的假库把整行交出来，「查询漏选」就被盖过去了（供应商门户「我的中标结果」出过这一回）。 */
const pick = (row: Record<string, unknown>, select?: Record<string, unknown>): Record<string, unknown> =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k] === true && k in row).map((k) => [k, row[k]])) : { ...row };

describe('SupplierService — portrait (Track E §3.3)', () => {
  let service: SupplierService;
  let prisma: any;
  let notification: any;

  beforeEach(async () => {
    prisma = {
      supplier: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
      bidSupplier: { findMany: jest.fn() },
      supplierEvaluation: { findMany: jest.fn() },
      supplierBidSubmission: { findMany: jest.fn() },
      bidEvaluationResult: { findMany: jest.fn(), findFirst: jest.fn() },
      user: { update: jest.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        SupplierService,
        { provide: VerificationService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), sendToUser: jest.fn() } },
        // SupplierService 构造器 @Inject('REDIS_CLIENT')（口径同 verification.service.spec.ts）
        { provide: 'REDIS_CLIENT', useValue: { get: jest.fn(), set: jest.fn(), del: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() } },
        // 构造器第 4 参（本 spec 不触达 LLM，空 mock 即可）
        { provide: LlmService, useValue: {} },
      ],
    }).compile();
    service = module.get<SupplierService>(SupplierService);
  });

  describe('getSupplierPortrait', () => {
    /** 供应商 s1 在若干项目下各有一条名册行与一条结果行；结果查询按 select 裁列 */
    const seed = (rows: Array<Partial<EvalRow> & { rank: number }>) => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 's1', name: '甲公司' });
      prisma.bidSupplier.findMany.mockResolvedValue(rows.map((_, i) => ({ id: `bs${i + 1}`, projectId: `p${i + 1}` })));
      const table: EvalRow[] = rows.map((r, i) => ({
        projectId: `p${i + 1}`,
        supplierId: `bs${i + 1}`,
        rank: r.rank,
        recommended: r.recommended ?? r.rank <= 3,
        winner: r.winner ?? false,
        disqualified: r.disqualified ?? false,
      }));
      prisma.bidEvaluationResult.findFirst.mockImplementation(async ({ where, select }: any) => {
        const hit = table.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) ?? null;
        return hit ? pick({ ...hit }, select) : null;
      });
      prisma.supplierEvaluation.findMany.mockResolvedValue([]);
      return table;
    };

    it('聚合参与、中标率、绩效等级', async () => {
      seed([
        { rank: 1, winner: true },  // p1：第一名，定标中标人
        { rank: 3, winner: false }, // p2：第三名，只是候选人
      ]);
      prisma.supplierEvaluation.findMany.mockResolvedValue([
        { finalGrade: 'B', createdAt: new Date('2026-06-14') },
      ]);

      const p = await service.getSupplierPortrait('s1');
      expect(p.participationCount).toBe(2);
      expect(p.winCount).toBe(1);
      expect(p.winRate).toBeCloseTo(0.5, 2);
      expect(p.avgGradeScore).toBe(4); // B = 4
      expect(p.evalCount).toBe(1);
    });

    it('是候选人不是中标人：不计入中标次数', async () => {
      seed([
        { rank: 2, recommended: true, winner: false },
        { rank: 3, recommended: true, winner: false },
      ]);
      const p = await service.getSupplierPortrait('s1');
      expect(p.winCount).toBe(0);
      expect(p.winRate).toBe(0);
    });

    it('被标为中标的名次不在候选人名单里：计入', async () => {
      seed([{ rank: 4, recommended: false, winner: true }]);
      const p = await service.getSupplierPortrait('s1');
      expect(p.winCount).toBe(1);
    });

    it('并列中标：名次不是第一、结果行被标为中标 → 计入；同项目另一家是不是候选人与本家无关', async () => {
      seed([
        { rank: 2, recommended: true, winner: true },
        { rank: 1, recommended: true, winner: true },
        { rank: 1, recommended: true, winner: false }, // 第一名的中标标记被取消 → 不计
      ]);
      const p = await service.getSupplierPortrait('s1');
      expect(p.winCount).toBe(2);
      expect(p.winRate).toBeCloseTo(2 / 3, 2);
    });

    it('本人没有结果行（查询正常返回 null，如在评或流标项目）：不计入，参与次数照算', async () => {
      prisma.supplier.findUnique.mockResolvedValue({ id: 's1', name: '甲公司' });
      prisma.bidSupplier.findMany.mockResolvedValue([
        { id: 'bs1', projectId: 'p1' },
        { id: 'bs2', projectId: 'p2' },
      ]);
      const table: EvalRow[] = [
        // p1 没有任何结果行（findFirst 正常返回 null）
        { projectId: 'p2', supplierId: 'bs2', rank: 1, recommended: true, winner: true, disqualified: false },
      ];
      prisma.bidEvaluationResult.findFirst.mockImplementation(async ({ where, select }: any) => {
        const hit = table.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) ?? null;
        return hit ? pick({ ...hit }, select) : null;
      });
      prisma.supplierEvaluation.findMany.mockResolvedValue([]);

      const p = await service.getSupplierPortrait('s1');
      expect(p.participationCount).toBe(2);
      expect(p.winCount).toBe(1);
    });

    it('读取结果出错（reject）：降级不计入，参与次数照算', async () => {
      const table = seed([{ rank: 1, winner: true }, { rank: 1, winner: true }]);
      prisma.bidEvaluationResult.findFirst.mockImplementation(async ({ where, select }: any) => {
        if (where.projectId === 'p1') throw new Error('db down');
        const hit = table.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) ?? null;
        return hit ? pick({ ...hit }, select) : null;
      });
      const p = await service.getSupplierPortrait('s1');
      expect(p.participationCount).toBe(2);
      expect(p.winCount).toBe(1);
    });

    it('供应商不存在时抛 NotFoundException', async () => {
      prisma.supplier.findUnique.mockResolvedValue(null);
      await expect(service.getSupplierPortrait('nope')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

});
