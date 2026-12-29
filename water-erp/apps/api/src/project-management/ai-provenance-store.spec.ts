import { Logger } from '@nestjs/common';
import { EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';
import {
  DEFAULT_PROVENANCE_MODEL,
  extractedProvenanceKey,
  fieldProvenanceOf,
  PROVENANCE_NOTE_MAX_CHARS,
  PROVENANCE_QUOTE_MAX_CHARS,
  provenanceModelName,
  recordExtractedProvenance,
} from './ai-provenance-store';

/** 内存里的键值表：findUnique 回行，upsert 没有就建、有就改 */
function makeDb(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  const db = {
    systemConfig: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) => {
        const value = rows.get(where.key);
        return value === undefined ? null : { key: where.key, value };
      }),
      upsert: jest.fn(async (args: { where: { key: string }; create: { value: string }; update: { value: string } }) => {
        rows.set(args.where.key, rows.has(args.where.key) ? args.update.value : args.create.value);
        return {};
      }),
    },
  };
  return { db: db as never, rows, upsert: db.systemConfig.upsert as jest.Mock, findUnique: db.systemConfig.findUnique as jest.Mock };
}

const NOW = new Date('2026-12-29T08:00:00.000Z');
const MODEL = 'deepseek-v4-flash';
/** 落库时要调用方给的模型名与时刻 */
const META = { model: MODEL, now: NOW };
const VERBATIM = { value: '2026-03-18', provenance: 'verbatim', quote: '日期 2026-03-18' } as const;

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
    const { db, rows, upsert } = makeDb();

    await recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META);

    expect(upsert).toHaveBeenCalledWith({
      where: { key: 'pmi:ai-provenance:pm-01' },
      create: { key: 'pmi:ai-provenance:pm-01', value: expect.any(String) },
      update: { value: expect.any(String) },
    });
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

  it('首写失败（并发撞唯一键）重试一次，第二次成功', async () => {
    const { db, rows, upsert } = makeDb();
    upsert.mockRejectedValueOnce(new Error('P2002'));

    await expect(recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META)).resolves.toBeUndefined();

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(read(rows).extractedFields.INITIATION.initiationDate.provenance).toBe('verbatim');
  });

  it('两次都失败：把错误抛给调用方', async () => {
    const { db, upsert } = makeDb();
    upsert.mockRejectedValue(new Error('db down'));

    await expect(recordExtractedProvenance(db, 'pm-01', 'INITIATION', { initiationDate: VERBATIM }, META)).rejects.toThrow('db down');

    expect(upsert).toHaveBeenCalledTimes(2);
  });
});

describe('provenanceModelName：条目里记哪个模型', () => {
  it('缺省模型名是 deepseek-v4-flash', () => {
    expect(DEFAULT_PROVENANCE_MODEL).toBe('deepseek-v4-flash');
  });

  // 环境变量经入参给，用例不读进程环境（本机与 CI 的 .env 不同）
  // 每行：模型名 ／ 环境变量里的值 → 条目里记的（说明见各行右侧注释）
  it.each<[string | null | undefined, string | undefined, string]>([
    ['deepseek-v4-pro', undefined, 'deepseek-v4-pro'],       // 实际用的模型名优先
    ['', '环境里的模型', '环境里的模型'],                     // 空串算没有
    ['   ', '环境里的模型', '环境里的模型'],                  // 纯空白算没有
    [null, '环境里的模型', '环境里的模型'],                   // null 退到环境变量
    [undefined, '环境里的模型', '环境里的模型'],              // undefined 退到环境变量
    [' 模型名 ', '环境里的模型', '模型名'],                   // 模型名去首尾空白
    [null, '', 'deepseek-v4-flash'],                         // 环境变量是空串退到缺省值
    [null, undefined, 'deepseek-v4-flash'],                  // 环境变量没有退到缺省值
  ])('模型 %s ／ 环境变量 %s → %s', (model, envValue, expected) => {
    expect(provenanceModelName(model, { DEEPSEEK_MODEL: envValue })).toBe(expected);
  });
});
