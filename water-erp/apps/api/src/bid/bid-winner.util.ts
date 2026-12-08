import type { PrismaService } from '../prisma/prisma.service';

/**
 * 中标人集合单一读入口（2026-12-08 多家中标裁定，spec 2026-12-08-multi-winner-design）：
 * 定标事实 = BidEvaluationResult.winner=true 的行集合（可多行，按名次序）——生成评标结果时
 * 默认 rank1 非废标行，并列中标经 :3007 评标结果「标记并列中标」操作增删（中标公告发布/
 * 通知书发出后锁定）。recommended=委员会推荐（原语义，不再是定标依据）。
 * 全库「谁是中标人」的读端一律走这里，勿再裸查 rank=1 && recommended。
 */
export type BidWinner = {
  supplierId: string;
  supplierName: string;
  rank: number;
  bidPrice: number | null;
};

export async function winnersOf(prisma: PrismaService, projectId: string): Promise<BidWinner[]> {
  const rows = await prisma.bidEvaluationResult.findMany({
    where: { projectId, winner: true },
    orderBy: { rank: 'asc' },
    select: { supplierId: true, supplierName: true, rank: true, bidPrice: true },
  });
  return rows.map((r) => ({
    supplierId: r.supplierId,
    supplierName: r.supplierName,
    rank: r.rank,
    bidPrice: r.bidPrice == null ? null : Number(r.bidPrice),
  }));
}

/** 中标人集合的显示串（PMI awardedSupplier / 台账等多家口径）：顿号连接全列 */
export function winnerNamesText(winners: BidWinner[]): string {
  return winners.map((w) => w.supplierName).join('、');
}
