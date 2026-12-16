import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, INestApplication, ValidationPipe } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { AnnouncementService } from '../src/announcement/announcement.service';
import { isDeadlockError } from '../src/common/prisma-errors.util';
import { describeException, userFacingReason } from '../src/common/filters/describe-exception.util';

/**
 * 真死锁的形态、判法与出口（2026-12-16 遗留小项 Task 6、7）端到端。单测里的死锁是照着抓到的形态造的对象；
 * 这里在真库上真撞——判法认得出真的，公告那把「死锁转 409」的锁在真死锁上成立，出口闸不把原始报错整段对外。
 *
 * 谁被回滚：每个等锁的事务只查一次环——开始等锁满 deadlock_timeout（默认 1 秒）时查，查到环的那一边被中止；
 * 先等的一边过 1 秒时环还没成，之后不再查（PostgreSQL 16.14 实测）。所以这里让外部事务先等，等满 1.5 秒之后
 * 被测的这一边才去等：它那一次查的时候环已经在了，被中止的一定是它，与机器快慢无关。
 *
 * 夹具只有两行自己建的公司记录（`e2e-ddl-` 前缀），beforeAll 开头与 afterAll 都按前缀清。
 */

const PREFIX = 'e2e-ddl-';
const NAME_A = `${PREFIX}死锁甲`;
const NAME_B = `${PREFIX}死锁乙`;

/**
 * 环境护栏，必须在启动 AppModule 之前判：应用一启动，定时任务等就已经对着 .env 指向的库跑起来了。
 * 本用例会建行、删行，只允许落在隔离 e2e 库上（CI 在一次性容器库上跑，库名与开发库同名，靠 CI 标记放行）。
 */
async function assertIsolatedEnvironment(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(
        `本用例会建行、删行，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`,
      );
    }
  } finally {
    await probe.$disconnect();
  }
}

/** 轮询等到条件成立 */
async function eventually<T>(probe: () => Promise<T>, ok: (value: T) => boolean, what: string, tries = 30): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i += 1) {
    last = await probe();
    if (ok(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等不到：${what}（最后一次取到 ${JSON.stringify(last)}）`);
}

describe('真死锁的形态、判法与出口（2026-12-16 遗留小项）(e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let aId = '';
  let bId = '';
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** 等锁的连接数。交回数字——eventually 等不到时要把最后取到的值拼进报错 */
  const lockWaits = () =>
    prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      .then((rows) => Number(rows[0]?.n ?? 0));
  /** 被测事务最后那一句——真库里撞死锁的只会是这一句，两种写法各跑一遍 */
  const LAST = [
    {
      kind: '模型查询',
      run: (tx: Prisma.TransactionClient, b: string) => tx.company.update({ where: { id: b }, data: { name: `${NAME_B}·本事务` } }),
    },
    {
      kind: '原生查询',
      run: (tx: Prisma.TransactionClient, b: string) => tx.$executeRaw`UPDATE companies SET name = ${`${NAME_B}·本事务`} WHERE id = ${b}`,
    },
  ];

  /**
   * 外部事务先等：占着乙，等被测的这一边占住甲（调 holdA）之后来等甲。
   * releaseWhenOutsideIsWaiting()：等到它真的在等锁、并且等满 1.5 秒（它那一次查环已经过去）再放行被测的这一边。
   */
  async function outsideWaitsFirst() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let aHeld = () => {};
    const aHeldP = new Promise<void>((resolve) => { aHeld = resolve; });
    let bHeld = () => {};
    const bHeldP = new Promise<void>((resolve) => { bHeld = resolve; });
    const outside = prisma.$transaction(async (t1) => {
      await t1.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', bId); // 占乙
      bHeld();
      await aHeldP;
      await t1.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', aId); // 先等：等甲
    }, { timeout: 30000 }).then(() => '提交', () => '被中止');
    await bHeldP;
    return {
      holdA: aHeld,
      go: gate,
      outside,
      releaseWhenOutsideIsWaiting: async () => {
        await eventually(lockWaits, (n) => n >= 1, '外部事务在等甲');
        await sleep(1500);
        release();
      },
    };
  }

  beforeAll(async () => {
    await assertIsolatedEnvironment();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.company.deleteMany({ where: { name: { startsWith: PREFIX } } }); // 上一轮异常退出留下的
    aId = (await prisma.company.create({ data: { name: NAME_A }, select: { id: true } })).id;
    bId = (await prisma.company.create({ data: { name: NAME_B }, select: { id: true } })).id;
  }, 60000);

  afterAll(async () => {
    try {
      if (prisma) await prisma.company.deleteMany({ where: { name: { startsWith: PREFIX } } });
    } finally {
      await app.close();
      // 同一个 jest 进程里后面的套件还要连库，CI 的数据库只有 100 个连接——起整套应用的套件收尾断开连接池（2026-12-09）
      await prisma.$disconnect();
    }
  }, 60000);

  it.each(LAST)('真死锁抛到事务里的异常（$kind）：判法认得出', async (last) => {
    const setup = await outsideWaitsFirst();
    let caught: unknown;
    const mine = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('UPDATE companies SET name = name WHERE id = $1', aId); // 占甲
      setup.holdA();
      await setup.go;
      await last.run(tx, bId); // 后等：等乙 → 被中止的一定是这一边
    }, { timeout: 30000 }).then(() => '提交', (e: unknown) => { caught = e; return '被中止'; });
    await setup.releaseWhenOutsideIsWaiting();

    expect([await setup.outside, await mine]).toEqual(['提交', '被中止']);
    expect(isDeadlockError(caught)).toBe(true);
    // 出口闸（Task 7）：真·原始报错——消息里有源码路径、行号、驱动栈，一句都不对外
    const shown = describeException(caught);
    expect(shown.message).toBe('数据操作失败，请稍后重试。');
    expect(userFacingReason(caught, '联动未完成，请联系管理员')).toBe('联动未完成，请联系管理员');
  }, 30000);

  it.each(LAST)('公告「锁项目行后执行」里撞上真死锁（$kind）→ 409 TX_CONFLICT；外部事务照常提交，这一边先写的没落下', async (last) => {
    // 编号用对不上任何项目的：那一把 FOR UPDATE 无行可锁，走的还是同一个事务壳
    const service = app.get(AnnouncementService) as unknown as {
      runInProjectRowLock: (code: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>;
    };
    const setup = await outsideWaitsFirst();
    const wrapped = service
      .runInProjectRowLock(`${PREFIX}没有这个项目`, async (tx) => {
        await tx.company.update({ where: { id: aId }, data: { name: `${NAME_A}·本事务` } }); // 占甲
        setup.holdA();
        await setup.go;
        await last.run(tx, bId); // 等乙 → 死锁，这一边被中止
      })
      .then(() => '没抛', (e: unknown) => e); // 接上 then 才发得出去
    await setup.releaseWhenOutsideIsWaiting();
    expect(await setup.outside).toBe('提交');

    // 断言前先按「是 409」看待：不是的话第一句 toBeInstanceOf 就红，走不到后面两句
    const caught = (await wrapped) as ConflictException;
    expect(caught).toBeInstanceOf(ConflictException);
    expect(caught.getStatus()).toBe(409);
    expect(caught.getResponse()).toEqual({ error: '操作与其他请求冲突，请重试', code: 'TX_CONFLICT' });
    // 被中止的这一边整体回滚：它先写的那一句（甲的名字）没落下
    expect((await prisma.company.findUniqueOrThrow({ where: { id: aId } })).name).toBe(NAME_A);
  }, 30000);
});
