// 派生票立票证据：不落库复现——调编译产物里的真函数、配假 prisma。
// 用法：node repro-leftovers.cjs <apps/api/dist 绝对路径>
const path = require('path');
const dist = process.argv[2];
const { SupplierService } = require(path.join(dist, 'supplier/supplier.service.js'));
const { AwardTool } = require(path.join(dist, 'assistant/tools/award.tool.js'));

// 一个项目、三家投递人。默认评标办法（最低价类与直接采购之外）下前三名都是中标候选人
// （recommended=true，见 bid-evaluation-results.service.ts getWinnerCount / :566）；中标人只有第一名。
const results = [
  { projectId: 'P1', supplierId: 'roster-jia', supplierName: '甲公司', rank: 1, recommended: true, disqualified: false, bidPrice: 1000000, averageScore: 90 },
  { projectId: 'P1', supplierId: 'roster-yi', supplierName: '乙公司', rank: 2, recommended: true, disqualified: false, bidPrice: 1100000, averageScore: 80 },
  { projectId: 'P1', supplierId: 'roster-bing', supplierName: '丙公司', rank: 3, recommended: true, disqualified: false, bidPrice: 1200000, averageScore: 70 },
];
const project = { id: 'P1', name: '某项目', projectCode: 'BID-1', stage: 'ARCHIVED' };

(async () => {
  // ① 供应商画像：乙公司（第二名、中标候选人）
  const portraitPrisma = {
    supplier: { findUnique: async () => ({ id: 'supplier-yi', name: '乙公司' }) },
    bidSupplier: { findMany: async () => [{ id: 'roster-yi', projectId: 'P1' }] },
    supplierEvaluation: { findMany: async () => [] },
    bidEvaluationResult: { findFirst: async ({ where }) => results.find((r) => r.projectId === where.projectId && r.supplierId === where.supplierId) || null },
  };
  const portrait = await SupplierService.prototype.getSupplierPortrait.call({ prisma: portraitPrisma }, 'supplier-yi');
  console.log('[1] 画像·乙公司（第二名、候选人）→', { participationCount: portrait.participationCount, winCount: portrait.winCount, winRate: portrait.winRate });

  // ② 水叮当成交工具 recent：一个项目应只有一行成交结果（甲公司）
  const ctx = { user: { sub: 'u', role: 'leader', companyId: 'co-1' } };
  const recentPrisma = {
    bidEvaluationResult: {
      findMany: async ({ where }) => results.filter((r) => where.recommended === undefined || r.recommended === where.recommended).map((r) => ({ ...r, project })),
    },
  };
  const recent = await new AwardTool(recentPrisma).execute({ action: 'recent' }, ctx);
  console.log('[2] 水叮当 recent →', JSON.stringify({ title: recent.cards[0].title, columns: recent.cards[0].columns.map((c) => c.label), rows: recent.cards[0].rows.map((r) => `${r.project}/${r.supplier}/${r.price}`) }));

  // ③ 水叮当成交工具 by_project：备注列
  const byProjectPrisma = {
    bidProject: { findFirst: async () => project },
    bidEvaluationResult: { findMany: async () => results },
  };
  const byProject = await new AwardTool(byProjectPrisma).execute({ action: 'by_project', projectId: 'P1' }, ctx);
  console.log('[3] 水叮当 by_project →', byProject.cards[0].rows.map((r) => `第${r.rank}名 ${r.supplier}：${r.note}`));
})().catch((e) => { console.error('REPRO FAILED', e); process.exit(1); });
