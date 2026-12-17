/**
 * 绑定、换绑、取消绑定共用的在途门禁（2026-12-16）。
 *
 * 在途业务＝还需要用现在这把 U 盾去签的事，而且只算还没结束的项目：
 *  - 已投递、尚未开标的标书：换绑或解绑之后，开标时按「当前生效的绑定」验签，这份标书就解不开；
 *  - 回执未签、开标确认未完成；
 *  - 流标、归档的项目里留下的未签回执、未完成确认不算——项目结束后再也没法签，算了就永远换绑、解绑不了。
 *
 * 库是内存实现：按语句里的特征字回对应的结果集，并记下每条语句（阶段条件、条数上限靠语句片段守）。
 * 语句在真库上跑不跑得通另在开发库上核对，这里不管。
 */
import { CaEligibilityService } from './ca-eligibility.service';

type Row = { id: string; projectId: string };
type Seed = { receipts?: Row[]; confirms?: Row[]; unopened?: Row[] };

function makePrisma(seed: Seed = {}) {
  const queries: string[] = [];
  const prisma = {
    supplier: {
      findUnique: async () => ({
        id: 'sup-1', status: 'APPROVED', isTemporary: false, temporaryExpiresAt: null,
        user: { isActive: true, isFrozen: false },
      }),
    },
    $queryRaw: async (strings: TemplateStringsArray, ..._values: unknown[]) => {
      const sql = strings.join('?');
      queries.push(sql);
      if (sql.includes('confirmSignature')) return seed.confirms ?? [];
      if (sql.includes("'EVALUATING'")) return seed.unopened ?? [];
      return seed.receipts ?? [];
    },
  };
  return { prisma, queries };
}

const service = (seed?: Seed) => {
  const { prisma, queries } = makePrisma(seed);
  return { svc: new CaEligibilityService(prisma as never), queries };
};

/**
 * 本文件按 CI 的环境跑：功能开关与试点名单当作没配（CI 写的 .env 只有数据库等几项）。
 * 开发机的 .env 里开着 CA 绑定，不钉住的话「闸后面的在途门禁」那两条用例本地绿、CI 红在「CA 绑定功能未开放」
 * （2026-12-16 推送后实录）。要看闸开着时的行为，用例里用 withFeatureGateOpen() 显式打开。
 */
const FEATURE_GATE_KEYS = ['CA_BINDING_ENABLED', 'CA_PILOT_SUBJECT_IDS'] as const;
const savedGateEnv = FEATURE_GATE_KEYS.map((key) => [key, process.env[key]] as const);
beforeAll(() => {
  for (const key of FEATURE_GATE_KEYS) delete process.env[key];
});
afterAll(() => {
  for (const [key, value] of savedGateEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** 把功能闸打开再跑一段——测的是闸后面的在途门禁时用；跑完关回本文件的基线（没配） */
async function withFeatureGateOpen(run: () => Promise<void>): Promise<void> {
  process.env.CA_BINDING_ENABLED = 'true';
  process.env.CA_PILOT_SUBJECT_IDS = '';
  try {
    await run();
  } finally {
    for (const key of FEATURE_GATE_KEYS) delete process.env[key];
  }
}

/** 一份已投递的标书（未开标、回执还没签） */
const SUBMITTED: Row = { id: 'sub-1', projectId: 'p-1' };

describe('本文件按 CI 的环境跑', () => {
  test('功能开关与试点名单当作没配——开发机的 .env 里开着 CA 绑定，不钉住的话闸后面的用例本地绿、CI 红', () => {
    // 会挂的改动：删掉文件顶上那段 beforeAll——在开着 CA 绑定的开发机上这条不变色，下面两条「闸后面」的用例却只在 CI 上红
    // （2026-12-16 推送后实录：红在「CA 绑定功能未开放」，本地全绿）
    expect(process.env.CA_BINDING_ENABLED).toBeUndefined();
    expect(process.env.CA_PILOT_SUBJECT_IDS).toBeUndefined();
  });
});

describe('在途门禁：已投递、尚未开标的标书', () => {
  test('拦，并说清要等开标——附上是哪几份', async () => {
    const { svc } = service({ unopened: [SUBMITTED], receipts: [SUBMITTED] });

    await expect(svc.assertNoPendingCredentialWork('sup-1', '切换证书')).rejects.toMatchObject({
      response: {
        code: 'CERT_DEPENDENCIES_PENDING',
        error: '已投递且尚未开标的标书 1 份，须等开标结束后再切换证书',
        affectedItems: [{ projectId: 'p-1', submissionId: 'sub-1', action: 'unopened-bid', reason: '标书已投递、尚未开标' }],
      },
    });
  });

  test('取消绑定的说法：句尾跟着说「再取消绑定」', async () => {
    const { svc } = service({ unopened: [SUBMITTED] });

    await expect(svc.assertNoPendingCredentialWork('sup-1', '取消绑定')).rejects.toMatchObject({
      response: { code: 'CERT_DEPENDENCIES_PENDING', error: '已投递且尚未开标的标书 1 份，须等开标结束后再取消绑定' },
    });
  });

  test('换绑与首次绑定走的是同一个门禁：绑定资格检查也拦未开标的标书', async () => {
    await withFeatureGateOpen(async () => {
      const { svc } = service({ unopened: [SUBMITTED] });

      await expect(svc.assertBindEligible('sup-1', 'user-1')).rejects.toMatchObject({
        response: { code: 'CERT_DEPENDENCIES_PENDING', error: '已投递且尚未开标的标书 1 份，须等开标结束后再切换证书' },
      });
    });
  });
});

describe('在途门禁：回执与开标确认', () => {
  test('回执未签（项目没结束）：拦', async () => {
    const { svc } = service({ receipts: [SUBMITTED] });

    await expect(svc.assertNoPendingCredentialWork('sup-1', '取消绑定')).rejects.toMatchObject({
      response: {
        code: 'CERT_DEPENDENCIES_PENDING',
        error: '存在在途业务（1 项待办），须先完成后再取消绑定',
        affectedItems: [{ projectId: 'p-1', submissionId: 'sub-1', action: 'receipt', reason: '回执未签署' }],
      },
    });
  });

  test('开标确认未完成：拦；三条查询都最多取 20 条', async () => {
    const { svc, queries } = service({ confirms: [{ id: 'rec-1', projectId: 'p-1' }] });

    await expect(svc.assertNoPendingCredentialWork('sup-1', '切换证书')).rejects.toMatchObject({
      response: {
        code: 'CERT_DEPENDENCIES_PENDING',
        error: '存在在途业务（1 项待办），须先完成后再切换证书',
        affectedItems: [{ projectId: 'p-1', submissionId: 'rec-1', action: 'opening-confirm', reason: '开标确认未完成' }],
      },
    });
    expect(queries).toHaveLength(3);
    for (const sql of queries) expect(sql.trim().endsWith('LIMIT 20')).toBe(true);
  });

  test('三组查询都没有在途业务：放行', async () => {
    const { svc } = service();
    await expect(svc.assertNoPendingCredentialWork('sup-1', '取消绑定')).resolves.toBeUndefined();
    await withFeatureGateOpen(async () => {
      await expect(svc.assertBindEligible('sup-1', 'user-1')).resolves.toBeUndefined();
    });
  });
});

describe('在途门禁：流标、归档的项目不算在途', () => {
  test('三条查询都排除这两个阶段（未开标那条按「还没到评标、也没结束」算）', async () => {
    const { svc, queries } = service();
    await svc.assertNoPendingCredentialWork('sup-1', '取消绑定');

    expect(queries).toHaveLength(3);
    const [unopened, receipts, confirms] = queries as [string, string, string];
    expect(unopened).toContain("NOT IN ('EVALUATING', 'ARCHIVED', 'ABORTED')");
    expect(receipts).toContain("NOT IN ('ABORTED', 'ARCHIVED')");
    expect(confirms).toContain("NOT IN ('EVALUATING', 'ARCHIVED', 'ABORTED')");
    // 项目行读不到（LEFT JOIN 没连上）也算在途——宁可多拦，不漏
    for (const sql of queries) expect(sql).toContain('LEFT JOIN');
  });

  test('回执没有阶段门：评标期签得了，所以只排除流标与归档', async () => {
    // 会挂的改动：回执那条也排除评标阶段——评标中还没签回执的供应商被放行换绑，之后的回执签名对不上开标时的验签口径
    const { svc, queries } = service();
    await svc.assertNoPendingCredentialWork('sup-1', '切换证书');

    expect(queries[1]).toContain("NOT IN ('ABORTED', 'ARCHIVED')");
    expect(queries[1]).not.toContain("'EVALUATING'");
  });

  test('开标确认只在开标阶段办得了：评标阶段不再算在途，不然成了永远办不完的待办', async () => {
    // 会挂的改动：开标确认那条只排除流标与归档——主持人没等全部确认就启动评标后，没确认的供应商
    // 整个评标期都换绑、取消绑定不了，提示却是「须先完成」，去大厅确认又回「项目不在开标阶段」
    const { svc, queries } = service();
    await svc.assertNoPendingCredentialWork('sup-1', '取消绑定');

    const confirms = queries[2] as string;
    expect(confirms).toContain("NOT IN ('EVALUATING', 'ARCHIVED', 'ABORTED')");
  });
});

describe('功能开关', () => {
  test('绑定、换绑仍先过功能闸；取消绑定不看开关——已经绑上的证书，开关关了也要取得消', async () => {
    // 本文件按没配开关的环境跑（见文件顶部），这里不用再改环境
    const { svc } = service();

    await expect(svc.assertBindEligible('sup-1', 'user-1')).rejects.toMatchObject({ response: { code: 'CA_BINDING_DISABLED' } });
    await expect(svc.assertNoPendingCredentialWork('sup-1', '取消绑定')).resolves.toBeUndefined();
  });
});
