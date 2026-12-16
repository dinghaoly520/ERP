import { Prisma } from '@prisma/client';

/** PostgreSQL 的死锁 SQLSTATE */
const DEADLOCK_SQLSTATE = '40P01';

/**
 * 这个异常是不是数据库判成的死锁（2026-12-16 遗留小项 Task 6）。同一个死锁抛到应用里有三种形态，只认一种都会漏：
 * - `P2034`：Prisma 归成「写冲突或死锁」的已知错误；
 * - `P2010` 且 `meta.code` 是 `40P01`：原生查询（`$queryRaw`／`$executeRaw`）撞上的；
 * - `PrismaClientUnknownRequestError`、没有码、消息里带 `code: "40P01"`：交互式事务里的模型查询撞上的。
 * 后两种是在私有库上真撞出来抓到的（PostgreSQL 16.14、Prisma 6.19.3，没有驱动适配器；用例 `test/db-deadlock.e2e-spec.ts`
 * 在真库上守着）；`P2034` 那一次没有造出来，留着是因为公告那边本来就在认。
 * 认不出的一律 false——调用方照旧按 500 出，别把别的数据库报错也说成「请重试」。
 */
export function isDeadlockError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { code?: unknown; meta?: { code?: unknown } | null };
  if (err.code === 'P2034') return true;
  if (err.code === 'P2010' && err.meta?.code === DEADLOCK_SQLSTATE) return true;
  return e instanceof Prisma.PrismaClientUnknownRequestError && e.message.includes(`code: "${DEADLOCK_SQLSTATE}"`);
}
