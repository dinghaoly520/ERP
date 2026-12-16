import { Prisma } from '@prisma/client';
import { isDeadlockError } from './prisma-errors.util';

/** 在私有库上造真死锁、抛到事务回调里的那种（交互式事务里的模型查询）。路径换成参数，其余照录 */
const unknownShaped = (sqlstate: string, path: string) =>
  new Prisma.PrismaClientUnknownRequestError(
    `Invalid \`tx.company.update()\` invocation in\n${path}:68:43\n\n  67 try {\n→ 68   const model = (tx, row) => tx.company.update(\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlstate}", message: "deadlock detected", severity: "ERROR", detail: Some("Process 437618 waits for ShareLock on transaction 1651526; blocked by process 437617."), column: None, hint: Some("See server log for query details.") }), transient: false })`,
    { clientVersion: '6.19.3' },
  );
/** 原生查询那一种：Prisma 把它归成 P2010，SQLSTATE 在 meta 里 */
const rawFailed = (sqlstate: string) =>
  new Prisma.PrismaClientKnownRequestError('Invalid `prisma.$executeRaw()` invocation in\n\n\nRaw query failed. Code: `' + sqlstate + '`.', {
    code: 'P2010',
    clientVersion: '6.19.3',
    meta: { code: sqlstate, message: 'ERROR: deadlock detected' },
  });

describe('isDeadlockError（2026-12-16 遗留小项 Task 6）', () => {
  it('原生查询撞死锁：P2010，SQLSTATE 40P01 在 meta 里', () => {
    expect(isDeadlockError(rawFailed('40P01'))).toBe(true);
  });

  it('事务里的模型查询撞死锁：PrismaClientUnknownRequestError，没有码，消息里带 code: "40P01"', () => {
    expect(isDeadlockError(unknownShaped('40P01', '/home/asus/桌面/ERP/water-erp/apps/api/src/announcement/announcement.service.ts'))).toBe(true);
  });

  it('Prisma 归成写冲突的 P2034 照旧认（公告先例原来只认这一种）', () => {
    expect(isDeadlockError(Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' }))).toBe(true);
  });

  it('不是死锁的不认：别的 SQLSTATE、别的 Prisma 错误、消息里提到死锁的普通报错、空值', () => {
    expect(isDeadlockError(rawFailed('23505'))).toBe(false);
    expect(isDeadlockError(unknownShaped('40001', '/home/asus/桌面/x.ts'))).toBe(false); // 序列化失败
    expect(isDeadlockError(unknownShaped('55P03', '/home/asus/桌面/x.ts'))).toBe(false); // 锁等待超时
    expect(isDeadlockError(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: '6.19.3', meta: { target: ['username'] } }))).toBe(false);
    expect(isDeadlockError(new Prisma.PrismaClientUnknownRequestError('Transaction already closed', { clientVersion: '6.19.3' }))).toBe(false);
    for (const e of [new Error('deadlock detected'), new Error('Raw query failed. Code: `40P01`.'), Object.assign(new Error('x'), { code: 'P2010' })]) {
      expect(isDeadlockError(e)).toBe(false); // 不是 Prisma 抛的，光消息像不算
    }
    for (const weird of [null, undefined, '40P01', 42, {}]) expect(isDeadlockError(weird)).toBe(false);
  });
});
