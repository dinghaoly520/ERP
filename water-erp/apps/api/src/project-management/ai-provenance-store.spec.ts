import { Logger } from '@nestjs/common';
import { EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';
import {
  extractedProvenanceKey,
  fieldProvenanceOf,
  PROVENANCE_NOTE_MAX_CHARS,
  PROVENANCE_QUOTE_MAX_CHARS,
  provenanceModelName,
  recordExtractedProvenance,
} from './ai-provenance-store';

/** Prisma 的唯一键冲突：真库抛的是带 code 的已知错误，这里照形状造 */
function uniqueViolation(): Error & { code: string } {
  return Object.assign(new Error('Unique constraint failed on the fields: (`key`)'), { code: 'P2002' });
}

/** 内存里的键值表，与真实库同语义（本机库上核过 Prisma 生成的 SQL）：
 *  findUnique 回行；create 撞键拒（P2002）；updateMany 只改「值仍等于 where 里那个」的行，改不到回 count 0 */
function makeDb(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  const db = {
    systemConfig: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) => {
        const value = rows.get(where.key);
        return value === undefined ? null : { key: where.key, value };
      }),
      create: jest.fn(async ({ data }: { data: { key: string; value: string } }) => {
        if (rows.has(data.key)) throw uniqueViolation();
        rows.set(data.key, data.value);
        return { key: data.key, value: data.value };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: { key: string; value: string }; data: { value: string } }) => {
        if (rows.get(where.key) !== where.value) return { count: 0 };
        rows.set(where.key, data.value);
        return { count: 1 };
      }),
    },
  };
  const { findUnique, create, updateMany } = db.systemConfig;
  return { db: db as never, rows, findUnique: findUnique as jest.Mock, create: create as jest.Mock, updateMany: updateMany as jest.Mock };
}

const NOW = new Date('2026-12-29T08:00:00.000Z');
const MODEL = 'deepseek-v4-flash';
/** 落库时要调用方给的模型名与时刻 */
const META = { model: MODEL, now: NOW };
const VERBATIM = { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' } as const;
const BIDDERS = { value: '甲公司、乙公司', provenance: 'verbatim', quote: '投标单位：甲公司、乙公司' } as const;
const WINNER = { value: '甲公司', provenance: 'verbatim', quote: '中标单位：甲公司' } as const;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('出处条目与落库键', () => {
  it('quote、note 的上限是 500、300', () => {
    expect(PROVENANCE_QUOTE_MAX_CHARS).toBe(500);
    expect(PROVENANCE_NOTE_MAX_CHARS).toBe(300);
  });

  it('未取到的条目只有 provenance，不带 quote、note 键', () => {
    expect(fieldProvenanceOf({ value: null, provenance: 'none' })).toStrictEqual({ provenance: 'none' });
    // 留空的几种形态都不带键
    expect(fieldProvenanceOf({ value: null, provenance: 'none', quote: null, note: '' })).toStrictEqual({ provenance: 'none' });
    expect(fieldProvenanceOf({ value: null, provenance: 'none', quote: '', note: null })).toStrictEqual({ provenance: 'none' });
  });

  it('给了的 quote、note 原样带上', () => {
    expect(fieldProvenanceOf({ value: '2026年3月18日', provenance: 'normalized', note: '补全成规范日期' })).toStrictEqual({
      provenance: 'normalized',
      note: '补全成规范日期',
    });
    expect(fieldProvenanceOf(VERBATIM)).toEqual({ provenance: 'verbatim', quote: '日期 2026-03-18' });
  });

  it('quote 截到 500、note 截到 300，只截不判；没超长的原样', () => {
    expect(fieldProvenanceOf({ value: '甲', provenance: 'verbatim', quote: '引'.repeat(600), note: '注'.repeat(400) })).toEqual({
      provenance: 'verbatim',
      quote: '引'.repeat(500),
      note: '注'.repeat(300),
    });
    expect(fieldProvenanceOf({ value: '甲', provenance: 'verbatim', quote: '引'.repeat(500), note: '注'.repeat(300) })).toEqual({
      provenance: 'verbatim',
      quote: '引'.repeat(500),
      note: '注'.repeat(300),
    });
  });

  it('落库键：一个项目一行', () => {
    expect(extractedProvenanceKey('pm-01')).toBe('pmi:ai-provenance:pm-01');
  });
});

describe('recordExtractedProvenance：并进项目的出处留痕', () => {
  const read = (rows: Map<string, string>, projectId = 'pm-01') => JSON.parse(rows.get(extractedProvenanceKey(projectId)) ?? 'null');

  it('项目还没有留痕：新建一行，形状为 extractedFields.<场景键>.<字段名>，条目带 provenance、quote、提示词版本、模型名与留痕时刻', async () => {
    const { db, rows, create, updateMany } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    // 行还不存在：建行，不走更新
    expect(create).toHaveBeenCalledWith({ data: { key: 'pmi:ai-provenance:pm-01', value: expect.any(String) } });
    expect(updateMany).not.toHaveBeenCalled();
    expect(read(rows)).toEqual({
      extractedFields: {
        INITIATION: {
          initiationDate: { provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: '2026-12-29T08:00:00.000Z' },
        },
      },
    });
  });

  it('已有留痕：只动本场景这几个字段——别的场景、本场景别的字段、载荷里别的键原样保留（深合并）', async () => {
    const otherStage = { biddingUnits: { provenance: 'verbatim', quote: '投标单位：甲、乙', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' } };
    const sibling = { initiationDate: { provenance: 'inferred', note: '旧的', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' } };
    const { db, rows } = makeDb({
      [extractedProvenanceKey('pm-01')]: JSON.stringify({ extractedFields: { AWARD_DECISION: otherStage, INITIATION: { requesterName: sibling } }, 别的键: 1 }),
    });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(read(rows)).toEqual({
      extractedFields: {
        AWARD_DECISION: otherStage,
        INITIATION: {
          requesterName: sibling,
          initiationDate: { provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: '2026-12-29T08:00:00.000Z' },
        },
      },
      别的键: 1,
    });
  });

  it('同一场景同一字段再次留痕：新条目整体替换，不逐键合并（旧条目的 note 不留）', async () => {
    const old = { provenance: 'inferred', note: '旧的', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' };
    const { db, rows } = makeDb({
      [extractedProvenanceKey('pm-01')]: JSON.stringify({ extractedFields: { INITIATION: { initiationDate: old } } }),
    });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(read(rows).extractedFields).toEqual({
      INITIATION: {
        initiationDate: { provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: '2026-12-29T08:00:00.000Z' },
      },
    });
  });

  it('场景键不限于阶段键：别的场景（如公告核对供应商）与阶段各占一格，互不干扰', async () => {
    const stage = { initiationDate: { provenance: 'verbatim', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' } };
    const { db, rows } = makeDb({
      [extractedProvenanceKey('pm-01')]: JSON.stringify({ extractedFields: { INITIATION: stage } }),
    });

    await recordExtractedProvenance(db, 'pm-01', 'SUPPLIER_CHECK', { awardedSupplier: VERBATIM }, META);

    expect(read(rows).extractedFields).toEqual({
      INITIATION: stage,
      SUPPLIER_CHECK: {
        awardedSupplier: { provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: '2026-12-29T08:00:00.000Z' },
      },
    });
  });

  it('条目带模型名：用的是调用方传进来的那一个，不从环境变量另取', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, { model: '另一个模型', now: NOW });

    expect(read(rows).extractedFields.INITIATION.initiationDate).toMatchObject({ model: '另一个模型' });
  });

  it('取不到模型名：条目不带 model 键（不写死一个模型名——模型名是事实，猜不出来就留空）', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, { model: null, now: NOW });

    expect(read(rows).extractedFields.INITIATION.initiationDate).toStrictEqual({
      provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, at: '2026-12-29T08:00:00.000Z',
    });
  });

  it('没带模型名的旧条目原样留着，不回填；同一字段再次留痕时新条目才带上', async () => {
    const legacy = { provenance: 'verbatim', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' };
    const { db, rows } = makeDb({
      [extractedProvenanceKey('pm-01')]: JSON.stringify({ extractedFields: { AWARD_DECISION: { biddingUnits: legacy }, INITIATION: { initiationDate: legacy } } }),
    });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    const { extractedFields } = read(rows);
    expect(extractedFields.AWARD_DECISION.biddingUnits).toStrictEqual(legacy);
    expect(extractedFields.INITIATION.initiationDate).toStrictEqual({
      provenance: 'verbatim', quote: '日期 2026-03-18', promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: '2026-12-29T08:00:00.000Z',
    });
  });

  it('时刻不给：取当前时刻', async () => {
    const { db, rows } = makeDb();
    const before = Date.now();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, { model: MODEL });

    const { at } = read(rows).extractedFields.INITIATION.initiationDate;
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
  });

  it('一批条目共用同一个留痕时刻', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { requesterName: VERBATIM, initiationDate: VERBATIM }, META);

    const stage = read(rows).extractedFields.INITIATION;
    expect(Object.keys(stage).sort()).toEqual(['initiationDate', 'requesterName']);
    expect(new Set(Object.values(stage).map((e: { at: string }) => e.at))).toEqual(new Set(['2026-12-29T08:00:00.000Z']));
  });

  // —— 只提不写（2026-12-30 Task 5 裁定 3）：文书里的值还不是定局、或这一步不是它的合法写入时点时（如开标评标步骤的
  //    评标报告里排名第一的中标候选人），条目照记提取事实，但值没有写进字段——条目带 applied: false，与写进去了的区分。
  //    不另建结构：同一个场景、同一种条目，只多一个可选键 ——

  const STORED_AT = '2026-12-29T08:00:00.000Z';
  const stored = (entry: { provenance: string; quote: string }) => ({ provenance: entry.provenance, quote: entry.quote, promptVersion: EXTRACTION_PROMPT_VERSION, model: MODEL, at: STORED_AT });

  it('只提不写的字段：条目带 applied: false；同一批里写进去的字段不带这个键', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(
      db,
      'pm-01',
      'BID_EVALUATION',
      { biddingUnits: BIDDERS, awardedSupplier: WINNER },
      { ...META, extractedOnly: ['awardedSupplier'] },
    );

    expect(read(rows).extractedFields.BID_EVALUATION).toStrictEqual({
      biddingUnits: stored(BIDDERS),
      awardedSupplier: { ...stored(WINNER), applied: false },
    });
  });

  it('整批都只提不写：照常建行落库（提取事实要留得住）', async () => {
    const { db, rows, create } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: WINNER }, { ...META, extractedOnly: ['awardedSupplier'] });

    expect(create).toHaveBeenCalledTimes(1);
    expect(read(rows).extractedFields.BID_EVALUATION).toStrictEqual({ awardedSupplier: { ...stored(WINNER), applied: false } });
  });

  it('同一场景同一字段：先只提不写、后写进去了 → 新条目整体替换，applied: false 不留', async () => {
    const { db, rows } = makeDb();
    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: WINNER }, { ...META, extractedOnly: ['awardedSupplier'] });

    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: WINNER }, META);

    expect(read(rows).extractedFields.BID_EVALUATION).toStrictEqual({ awardedSupplier: stored(WINNER) });
  });

  // —— 候选不覆盖（2026-12-30 Task 5 审查 I-1，裁定甲）：已写入的出处是载荷，候选是旁证——
  //    applied: false 的来件不覆盖该场景该字段已有的任何条目；带写入语义的来件（无 applied 键）照常最新覆盖 ——

  it('先写进去了、后来又只提不写（如定标审批表写入后，又传了一份评标报告）→ 已写入的条目保留，候选不覆盖', async () => {
    const { db, rows } = makeDb();
    await recordExtractedProvenance(db, 'pm-01', 'AWARD_DECISION', { awardedSupplier: WINNER }, META);
    const later = { ...META, now: new Date('2026-12-30T10:00:00.000Z') };

    await recordExtractedProvenance(db, 'pm-01', 'AWARD_DECISION', { awardedSupplier: { value: '丙公司', provenance: 'inferred', note: '评标报告推荐的第一名' } }, { ...later, extractedOnly: ['awardedSupplier'] });

    expect(read(rows).extractedFields.AWARD_DECISION).toStrictEqual({ awardedSupplier: stored(WINNER) });
  });

  it('先只提不写、后又只提不写 → 已有的候选条目也保留（来件不覆盖「任何」已有条目）', async () => {
    const { db, rows } = makeDb();
    const first = await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: WINNER }, { ...META, extractedOnly: ['awardedSupplier'] });
    void first;
    const later = { ...META, now: new Date('2026-12-30T10:00:00.000Z') };

    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: { value: '丙公司', provenance: 'inferred', note: '另一份评标报告的第一名' } }, { ...later, extractedOnly: ['awardedSupplier'] });

    expect(read(rows).extractedFields.BID_EVALUATION).toStrictEqual({ awardedSupplier: { ...stored(WINNER), applied: false } });
  });

  it('同批里写进去的与只提不写的并存：写入条目照常落，候选只补没有条目的字段', async () => {
    const { db, rows } = makeDb();
    await recordExtractedProvenance(db, 'pm-01', 'AWARD_DECISION', { awardedSupplier: WINNER }, META);

    await recordExtractedProvenance(db, 'pm-01', 'AWARD_DECISION', { biddingUnits: BIDDERS, awardedSupplier: { value: '丙公司', provenance: 'inferred', note: '旁证' } }, { ...META, extractedOnly: ['awardedSupplier'] });

    expect(read(rows).extractedFields.AWARD_DECISION).toStrictEqual({
      biddingUnits: stored(BIDDERS),
      awardedSupplier: stored(WINNER),
    });
  });

  it('只提不写的条目落进已有载荷：本场景别的字段、别的场景原样保留（深合并不变）', async () => {
    const sibling = { provenance: 'verbatim', promptVersion: '旧版本', at: '2026-12-01T00:00:00.000Z' };
    const { db, rows } = makeDb({ [extractedProvenanceKey('pm-01')]: JSON.stringify({ extractedFields: { BID_EVALUATION: { biddingUnits: sibling }, AWARD_DECISION: { awardedSupplier: sibling } } }) });

    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { awardedSupplier: WINNER }, { ...META, extractedOnly: ['awardedSupplier'] });

    expect(read(rows).extractedFields).toStrictEqual({
      BID_EVALUATION: { biddingUnits: sibling, awardedSupplier: { ...stored(WINNER), applied: false } },
      AWARD_DECISION: { awardedSupplier: sibling },
    });
  });

  it('只提不写的名单里有不在这一批条目里的字段名：不影响别的条目，也不报错', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'BID_EVALUATION', { biddingUnits: BIDDERS }, { ...META, extractedOnly: ['awardedSupplier'] });

    expect(read(rows).extractedFields.BID_EVALUATION).toStrictEqual({ biddingUnits: stored(BIDDERS) });
  });

  it('落库前截 quote、note', async () => {
    const { db, rows } = makeDb();

    await recordExtractedProvenance(
      db,
      'pm-01',
      'INITIATION',
      { projectReason: { value: '甲', provenance: 'verbatim', quote: '引'.repeat(600), note: '注'.repeat(400) } },
      META,
    );

    expect(read(rows).extractedFields.INITIATION.projectReason).toEqual({
      provenance: 'verbatim',
      quote: '引'.repeat(500),
      note: '注'.repeat(300),
      promptVersion: EXTRACTION_PROMPT_VERSION,
      model: MODEL,
      at: '2026-12-29T08:00:00.000Z',
    });
  });

  it('载荷解析不了：按空载荷重写，并记一条告警', async () => {
    const warnings: string[] = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
    const { db, rows } = makeDb({ [extractedProvenanceKey('pm-01')]: '{不是 json' });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(read(rows).extractedFields).toEqual({ INITIATION: { initiationDate: expect.objectContaining({ provenance: 'verbatim' }) } });
    expect(warnings.some((w) => w.includes('出处留痕载荷损坏') && w.includes('pmi:ai-provenance:pm-01'))).toBe(true);
  });

  it.each(['[1,2]', '"文本"', '42', 'null'])('载荷不是对象（%s）：同样按空载荷重写', async (value) => {
    const { db, rows } = makeDb({ [extractedProvenanceKey('pm-01')]: value });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(Object.keys(read(rows))).toEqual(['extractedFields']);
  });

  it('读的是这个项目自己的那一行', async () => {
    const { db, findUnique } = makeDb();

    await recordExtractedProvenance(db, 'pm-02', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(findUnique).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-02' } });
  });

  it('已有行：走条件更新——值仍是读到的那个才写（where 里带着读到的值）', async () => {
    const before = JSON.stringify({ extractedFields: { AWARD_DECISION: { biddingUnits: { provenance: 'verbatim' } } } });
    const { db, rows, create, updateMany } = makeDb({ [extractedProvenanceKey('pm-01')]: before });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(create).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-01', value: before }, data: { value: expect.any(String) } });
    expect(Object.keys(read(rows).extractedFields).sort()).toEqual(['AWARD_DECISION', 'INITIATION']);
  });

  // —— 并发：本机库上核过，Prisma 的 upsert 生成的是 INSERT … ON CONFLICT DO UPDATE——后到者把先到者整行覆盖、不报错。
  //    所以这里不用 upsert，改成「读—合并—条件更新」；下面三条守住三种交错 ——

  it('并发首写：建行撞唯一键 → 重读先到者写的那一行、合并后条件更新，对方的条目不丢', async () => {
    const other = JSON.stringify({ extractedFields: { AWARD_DECISION: { biddingUnits: { provenance: 'verbatim', promptVersion: '对方那版', at: '2026-12-01T00:00:00.000Z' } } } });
    const { db, rows, create, updateMany } = makeDb();
    // 读的时候行还不存在；轮到建行时对方已经写进去了
    create.mockImplementationOnce(async () => { rows.set(extractedProvenanceKey('pm-01'), other); throw uniqueViolation(); });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(Object.keys(read(rows).extractedFields).sort()).toEqual(['AWARD_DECISION', 'INITIATION']);
    expect(read(rows).extractedFields.AWARD_DECISION).toEqual({ biddingUnits: { provenance: 'verbatim', promptVersion: '对方那版', at: '2026-12-01T00:00:00.000Z' } });
    expect(updateMany).toHaveBeenCalledWith({ where: { key: 'pmi:ai-provenance:pm-01', value: other }, data: { value: expect.any(String) } });
  });

  it('读与写之间有人改过那一行：条件更新落空 → 重读、重新合并再写，对方的条目不丢', async () => {
    const before = JSON.stringify({ extractedFields: { INITIATION: { requesterName: { provenance: 'verbatim' } } } });
    const theirs = JSON.stringify({ extractedFields: { INITIATION: { requesterName: { provenance: 'verbatim' } }, AWARD_DECISION: { awardedSupplier: { provenance: 'verbatim' } } } });
    const { db, rows, updateMany } = makeDb({ [extractedProvenanceKey('pm-01')]: before });
    // 第一次条件更新落空：那一刻对方已经把别的内容写进去了
    updateMany.mockImplementationOnce(async () => { rows.set(extractedProvenanceKey('pm-01'), theirs); return { count: 0 }; });

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0]).toMatchObject({ where: { value: before } });
    expect(updateMany.mock.calls[1][0]).toMatchObject({ where: { value: theirs } });
    expect(read(rows).extractedFields).toEqual({
      INITIATION: { requesterName: { provenance: 'verbatim' }, initiationDate: expect.objectContaining({ provenance: 'verbatim', model: MODEL }) },
      AWARD_DECISION: { awardedSupplier: { provenance: 'verbatim' } },
    });
  });

  it('条件更新一直落空：试满 5 轮后把错误抛给调用方（调用方只告警，不阻断上传）', async () => {
    const before = JSON.stringify({ extractedFields: {} });
    const { db, rows, updateMany, create } = makeDb({ [extractedProvenanceKey('pm-01')]: before });
    updateMany.mockResolvedValue({ count: 0 });

    await expect(recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META)).rejects.toThrow('重试 5 轮仍落空');

    // 上限就是 5 轮，与实现里的常量一致——改了上限这里要跟着改，不留区间
    expect(updateMany).toHaveBeenCalledTimes(5);
    expect(create).not.toHaveBeenCalled();
    expect(rows.get(extractedProvenanceKey('pm-01'))).toBe(before);
  });

  it('建行一直撞唯一键：同样试满 5 轮，把最后那个错原样抛出', async () => {
    const { db, rows, create, updateMany } = makeDb();
    create.mockImplementation(async () => { throw uniqueViolation(); });

    await expect(recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META)).rejects.toMatchObject({ code: 'P2002' });

    expect(create).toHaveBeenCalledTimes(5);
    expect(updateMany).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('建行时撞的不是唯一键（库真的坏了）：原样抛出，不重试', async () => {
    const { db, create } = makeDb();
    create.mockRejectedValue(new Error('db down'));

    await expect(recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META)).rejects.toThrow('db down');

    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('provenanceModelName：条目里记哪个模型', () => {
  // 环境变量经入参给，用例不读进程环境（本机与 CI 的 .env 不同）
  // 每行：模型名 ／ 环境变量里的值 → 条目里记的（说明见各行右侧注释）
  it.each<[string | null | undefined, string | undefined, string | null]>([
    ['deepseek-v4-pro', undefined, 'deepseek-v4-pro'],       // 实际用的模型名优先
    ['', '环境里的模型', '环境里的模型'],                     // 空串算没有
    ['   ', '环境里的模型', '环境里的模型'],                  // 纯空白算没有
    [null, '环境里的模型', '环境里的模型'],                   // null 退到环境变量
    [undefined, '环境里的模型', '环境里的模型'],              // undefined 退到环境变量
    [' 模型名 ', '环境里的模型', '模型名'],                   // 模型名去首尾空白
    [null, '', null],                                        // 环境变量是空串：取不到就是取不到
    [null, undefined, null],                                  // 环境变量没有：取不到就是取不到
    ['', undefined, null],                                    // 两边都空：不写死一个模型名
  ])('模型 %s ／ 环境变量 %s → %s', (model, envValue, expected) => {
    expect(provenanceModelName(model, { DEEPSEEK_MODEL: envValue })).toBe(expected);
  });
});
