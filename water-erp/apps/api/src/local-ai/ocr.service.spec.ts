import { Test, TestingModule } from '@nestjs/testing';
import { Provider, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { OcrService, OCR_UNLIMITED_PAGES } from './ocr.service';

const okJson = {
  text: 'hello',
  page_count: 1,
  processed_pages: 1,
  pages: [{ page: 1, text: 'hello' }],
};

async function makeService(
  url: string,
  redis?: unknown,
  env: Record<string, string> = {},
): Promise<OcrService> {
  const providers: Provider[] = [
    OcrService,
    {
      provide: ConfigService,
      useValue: {
        get: (key: string, def?: string) =>
          key === 'OCR_SERVICE_URL' ? (url ?? def) : (env[key] ?? def),
      },
    },
  ];
  if (redis) {
    providers.push({ provide: 'REDIS_CLIENT', useValue: redis });
  }
  const module: TestingModule = await Test.createTestingModule({
    providers,
  }).compile();
  return module.get(OcrService);
}

describe('OcrService 缺省值（env 未设 OCR_SERVICE_URL）', () => {
  it('config 缺省回落 dev canon :8110（2026-11-16 收编前为 :8100）', async () => {
    const svc = await makeService(undefined as unknown as string);
    const hosts: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      hosts.push(new URL(url).host);
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });
    await svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png');
    expect(hosts).toEqual(['localhost:8110']);
  });

  it('空串/全空白列表同样回落 :8110', async () => {
    const svc = await makeService(' , ');
    const hosts: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      hosts.push(new URL(url).host);
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });
    await svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png');
    expect(hosts).toEqual(['localhost:8110']);
  });
});

describe('OcrService 多副本 round-robin', () => {
  it('逗号列表：连续请求在副本间交替', async () => {
    const svc = await makeService('http://a:8100, http://b:8101');
    const hosts: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      hosts.push(new URL(url).host);
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });
    for (let i = 0; i < 4; i++) {
      await svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png');
    }
    expect(hosts).toEqual(['a:8100', 'b:8101', 'a:8100', 'b:8101']);
  });

  it('单 URL：行为与改造前一致（全部打同一地址）', async () => {
    const svc = await makeService('http://a:8100');
    const hosts: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      hosts.push(new URL(url).host);
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });
    for (let i = 0; i < 3; i++) {
      await svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png');
    }
    expect(hosts).toEqual(['a:8100', 'a:8100', 'a:8100']);
  });

  it('尾斜杠规范化 + 空值回退默认', async () => {
    const svc = await makeService('http://a:8100/ , ');
    const hosts: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      hosts.push(new URL(url).host);
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });
    await svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png');
    expect(hosts).toEqual(['a:8100']); // 无 //ocr 双斜杠
  });

  it('isAvailable：首个副本不可达，第二个健康 → true', async () => {
    const svc = await makeService('http://a:8100,http://b:8101');
    (global as any).fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://a:8100')) throw new Error('ECONNREFUSED');
      return { ok: true };
    });
    await expect(svc.isAvailable()).resolves.toBe(true);
  });

  it('isAvailable：全部副本不可达 → false', async () => {
    const svc = await makeService('http://a:8100,http://b:8101');
    (global as any).fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(svc.isAvailable()).resolves.toBe(false);
  });
});

type FetchRecord = { url: string; form: Record<string, string | null> };

/** 从 fetch init.body 提取表单字段（探测/批量断言用） */
function formOf(init: any): Record<string, string | null> {
  const fd = init?.body as FormData;
  const out: Record<string, string | null> = {};
  if (fd && typeof fd.get === 'function') {
    for (const key of ['dpi', 'max_pages', 'page_range', 'engine']) {
      const v = fd.get(key);
      out[key] = v == null ? null : String(v);
    }
  }
  return out;
}

/** /ocr 请求计数（排除模式探测的 /health——探测在 compute 内、只发一次且与 /ocr 断言无关） */
const ocrCalls = () =>
  (global as any).fetch.mock.calls.filter((c: any[]) => !String(c[0]).endsWith('/health')).length;

/** mock fetch：max_pages=0 探测调用返回 100 页；批量调用按 page_range 生成页；
 *  /health（模式探测）单独回应空体且不入 records——存量用例按 /ocr 请求计数 */
function mockRecordingFetch(records: FetchRecord[], totalPages = 100) {
  return jest.fn(async (url: string, init: any) => {
    if (String(url).endsWith('/health')) {
      return { ok: true, json: async () => ({}), text: async () => '{}' };
    }
    const form = formOf(init);
    records.push({ url, form });
    let payload: any;
    if (form.max_pages === '0') {
      payload = { text: '', page_count: totalPages, processed_pages: 0, pages: [] };
    } else {
      const [s, e] = (form.page_range ?? '1-1').split('-').map(Number);
      const pages = Array.from({ length: e - s + 1 }, (_, i) => ({
        page: i + 1,
        text: `p${s + i}`,
      }));
      payload = {
        text: pages.map((p) => p.text).join('\n\n'),
        page_count: totalPages,
        processed_pages: pages.length,
        pages,
      };
    }
    return {
      ok: true,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  });
}

describe('消费端瘦身后契约：恒定批次 + 不发 dpi + 页数探测零 OCR', () => {
  it('100 页文件默认按 40 分批（3 批 + 1 次零 OCR 探测），无 env 可调', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const big = Buffer.alloc(21 * 1024 * 1024); // >20MB 触发分批路径
    await svc.ocrPdf(big);

    expect(records).toHaveLength(4);
    const batches = records.slice(1).map((r) => r.form.page_range);
    expect(batches).toEqual(['1-40', '41-80', '81-100']);
  });

  it('onProgress：页数探测后先报总数 (0,100)，每批完成累加 (40/80/100,100)', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const big = Buffer.alloc(21 * 1024 * 1024);
    const events: Array<[number, number]> = [];
    const r = await svc.ocrPdf(big, 0, (p, t) => events.push([p, t]));

    expect(r.processedPages).toBe(100);
    // 末次 (100,100) 为 ocrPdf 出口的无条件终值补报（2026-11-10：缓存命中路径行上页数
    // 不再 0/?）——compute 路径与末批上报同值幂等重复，契约=「终值保证至少上报一次」
    expect(events).toEqual([[0, 100], [40, 100], [80, 100], [100, 100], [100, 100]]);
  });

  it('页数探测调用零 OCR：max_pages=0 且无 page_range、无 dpi 字段', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const big = Buffer.alloc(21 * 1024 * 1024);
    await svc.ocrPdf(big);

    expect(records[0].form.max_pages).toBe('0');
    expect(records[0].form.page_range).toBeNull();
    expect(records[0].form.dpi).toBeNull();
  });

  it('默认不截断：800 页文件按 40 分 20 批全量处理，末批 761-800', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records, 800);

    const big = Buffer.alloc(21 * 1024 * 1024);
    const r = await svc.ocrPdf(big);

    expect(records).toHaveLength(21); // 1 探测 + 20 批
    expect(records[1].form.page_range).toBe('1-40');
    expect(records[20].form.page_range).toBe('761-800');
    expect(r.processedPages).toBe(800);
  });

  it('dpi 完全交由服务端：所有请求不带 dpi 字段', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    await svc.ocrPdf(Buffer.from('x'));

    expect(records).toHaveLength(1);
    expect(records[0].form.dpi).toBeNull();
  });
});

/** Redis mock：内部 Map 模拟 get/set 往返，可注入故障 */
function makeRedisMock(
  overrides: { get?: unknown; set?: unknown } = {},
): any {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    ...overrides,
  };
}

describe('消费端 OCR env 旋钮（2026-11-06 推翻零配置面裁定）', () => {
  it('OCR_BATCH_PAGES=20：批界按 20 切', async () => {
    const svc = await makeService('http://a:8100', undefined, { OCR_BATCH_PAGES: '20' });
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(records[1].form.page_range).toBe('1-20');
    expect(records[1].form.max_pages).toBe('20');
  });

  it('OCR_CACHE_TTL_SECONDS=3600：redis.set 以 EX 3600 落盘', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis, { OCR_CACHE_TTL_SECONDS: '3600' });
    (global as any).fetch = mockRecordingFetch([]);
    await svc.ocrPdf(Buffer.from('x'));
    expect(redis.set).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 3600);
  });

  it('非法值回落默认（OCR_BATCH_PAGES=abc → 40）', async () => {
    const svc = await makeService('http://a:8100', undefined, { OCR_BATCH_PAGES: 'abc' });
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(records[1].form.page_range).toBe('1-40');
  });
});

describe('OCR 结果缓存', () => {
  it('相同参数二次调用命中缓存：fetch 仅 1 次，结果一致', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const r1 = await svc.ocrPdf(Buffer.from('same-file'));
    const r2 = await svc.ocrPdf(Buffer.from('same-file'));

    expect(ocrCalls()).toBe(1); // 二次调用命中缓存：仅首次 1 次 /ocr（模式探测 /health 不计）
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(r2.text).toBe(r1.text);
    expect(r2.processedPages).toBe(r1.processedPages);
  });

  it('maxPages 不同 → 键不同 → 两次 fetch', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    (global as any).fetch = mockRecordingFetch([]);

    await svc.ocrPdf(Buffer.from('same-file'));
    await svc.ocrPdf(Buffer.from('same-file'), 50);

    expect(ocrCalls()).toBe(2); // 键不同两次 /ocr；探测在 TTL 内不重复
  });

  it('Redis get/set 双双抛异常 → 不崩、照常 fetch', async () => {
    const redis = makeRedisMock({
      get: jest.fn().mockRejectedValue(new Error('redis down')),
      set: jest.fn().mockRejectedValue(new Error('redis down')),
    });
    const svc = await makeService('http://a:8100', redis);
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const r = await svc.ocrPdf(Buffer.from('x'));

    expect(records).toHaveLength(1);
    expect(r.processedPages).toBe(1);
  });
});

describe('探测重试与非 JSON 归一', () => {
  it('M5: 页数探测失败两次后成功 → 重试拿页数（3 次 fetch）', async () => {
    const svc = await makeService('http://a:8100');
    let n = 0;
    (global as any).fetch = jest.fn(async () => {
      n += 1;
      if (n <= 2) throw new Error('ECONNREFUSED');
      const payload = { text: '', page_count: 42, processed_pages: 0, pages: [] };
      return {
        ok: true,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    });

    const count = await (svc as any).getPdfPageCount(Buffer.from('x'));

    expect(count).toBe(42);
    expect((global as any).fetch).toHaveBeenCalledTimes(3);
  });

  it('M5: 200 但非 JSON → ServiceUnavailableException（非裸 SyntaxError）', async () => {
    const svc = await makeService('http://a:8100');
    (global as any).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '<html>proxy error page</html>',
    }));

    await expect(
      svc.ocrImage(Buffer.from('x'), 'image/png', 'x.png'),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});

describe('批次级缓存与并发合并（2026-11-06 知识库 5 份重复实录）', () => {
  it('串行场景：第二次同文件分批 → 全部批次命中缓存，零 fetch', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);

    const big = Buffer.alloc(21 * 1024 * 1024);
    await svc.ocrPdf(big); // 第一次：探测+3 批，全部落缓存
    const fetchedAfterFirst = (global as any).fetch.mock.calls.length;
    await svc.ocrPdf(big); // 第二次：整体入口缓存命中（不 fetch）

    expect((global as any).fetch.mock.calls.length).toBe(fetchedAfterFirst);
  });

  it('并发场景：5 个同文件同时分批 → 每批次底层只算一次（in-flight 合并）', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const records: FetchRecord[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    (global as any).fetch = jest.fn(async (url: string, init: any) => {
      const form = formOf(init);
      records.push({ url, form });
      if (form.max_pages === '0') {
        return { ok: true, text: async () => JSON.stringify({ text: '', page_count: 100, processed_pages: 0, pages: [] }), json: async () => ({ text: '', page_count: 100, processed_pages: 0, pages: [] }) };
      }
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 150)); // 模拟 OCR 耗时，制造并发窗口
      inFlight -= 1;
      const [s, e] = (form.page_range ?? '1-1').split('-').map(Number);
      const pages = Array.from({ length: e - s + 1 }, (_, i) => ({ page: i + 1, text: `p${s + i}` }));
      const payload = { text: pages.map((p) => p.text).join('\n\n'), page_count: 100, processed_pages: pages.length, pages };
      return { ok: true, text: async () => JSON.stringify(payload), json: async () => payload };
    });

    const big = Buffer.alloc(21 * 1024 * 1024);
    const results = await Promise.all([
      svc.ocrPdf(big), svc.ocrPdf(big), svc.ocrPdf(big), svc.ocrPdf(big), svc.ocrPdf(big),
    ]);

    // 5 份结果一致
    expect(new Set(results.map((r) => r.text)).size).toBe(1);
    // fetch 计数：1 次探测合并 + 3 批各合并一次 = 4（无合并时 = 5×(1+3)=20）
    expect(ocrCalls()).toBe(4);
    expect(maxInFlight).toBe(1); // 计算流唯一：批次串行、无重复并发
  });
});

describe('onProgress 协作式取消（2026-11-09 删除解析中文件实录）', () => {
  it('异步 onProgress 抛错 → 批循环立即中止，后续批次不再发起', async () => {
    const svc = await makeService('http://a:8100');
    const records: FetchRecord[] = [];
    (global as any).fetch = mockRecordingFetch(records);
    const err = new Error('文件已删除，解析中止');
    // 现状（未 await 回调）下拒绝是 unhandled——抑制防进程崩，让断言正常说话
    const swallowed: unknown[] = [];
    const onUnhandled = (e: unknown) => swallowed.push(e);
    process.on('unhandledRejection', onUnhandled);

    await expect(
      svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024), 200, async (processed: number) => {
        if (processed > 0) throw err; // 批 1 完成后的进度回调取消（0 页起始调用放行）
      }),
    ).rejects.toThrow('文件已删除，解析中止');

    process.off('unhandledRejection', onUnhandled);

    // 探测 1 + 批次 1（被取消，批 2/3 不得发起）
    const batches = records.filter((r) => r.form.page_range).length;
    expect(batches).toBe(1);
    expect(swallowed).toHaveLength(0); // 修复后回调被 await，无 unhandled 拒绝
  });
});

describe('缓存命中补进度上报（2026-11-10：行上页数不再 0/?）', () => {
  it('整文件缓存命中（零 fetch）时 onProgress 仍收到终值 (pages, pageCount)', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    (global as any).fetch = mockRecordingFetch([]);

    const big = Buffer.alloc(21 * 1024 * 1024);
    await svc.ocrPdf(big); // 首算落缓存（mock 100 页 3 批）

    const progress: Array<[number, number]> = [];
    (global as any).fetch = jest.fn(); // 二次调用若误发请求会露馅
    const r = await svc.ocrPdf(big, 200, (p, t) => progress.push([p, t]));

    expect((global as any).fetch).not.toHaveBeenCalled(); // 批次键全命中
    expect(r.processedPages).toBe(100);
    expect(progress.length).toBeGreaterThan(0);
    const last = progress[progress.length - 1];
    expect(last).toEqual([100, 100]);
  });

  it('整文件键命中（同参重传）时也补报终值——修复前该路径 onProgress 零调用', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    (global as any).fetch = mockRecordingFetch([]);
    const big = Buffer.alloc(21 * 1024 * 1024);
    await svc.ocrPdf(big); // 默认 maxPages 落整文件键

    const progress: Array<[number, number]> = [];
    (global as any).fetch = jest.fn();
    await svc.ocrPdf(big, undefined, (p, t) => progress.push([p, t]));

    expect((global as any).fetch).not.toHaveBeenCalled(); // 整文件键直接命中
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]).toEqual([100, 100]);
  });
});

// ── 服务端模式分档 + 缓存引擎分桶 + 强制本机（2026-11-30 在线 OCR 12 并发裁决）──

type OnlineHealthBody = {
  enabled: boolean;
  level: 'full' | 'degraded' | 'local';
  concurrency: number;
};

/** mock fetch（模式感知用例）：/health 回应在线档位（online=null 时抛错模拟探测失败）；
 *  /ocr 按 page_range 生成页；batchDelayFor 按起始页控制耗时（制造并发/乱序窗口）；
 *  responseEngine 为函数时按请求表单决定响应 engine（模拟服务端 R-24 契约）。 */
function mockModeFetch(opts: {
  online?: OnlineHealthBody | null;
  totalPages?: number;
  batchDelayMs?: number;
  batchDelayFor?: (startPage: number) => number;
  responseEngine?: 'deepseek' | 'local' | ((form: Record<string, string | null>) => 'deepseek' | 'local');
}) {
  const ctl = { healthCalls: 0, records: [] as FetchRecord[], maxBatchInFlight: 0, fetch: jest.fn() };
  let batchInFlight = 0;
  ctl.fetch = jest.fn(async (url: string, init: any) => {
    if (String(url).endsWith('/health')) {
      ctl.healthCalls += 1;
      if (opts.online === null) throw new Error('health down');
      return { ok: true, json: async () => ({ online: opts.online ?? null }), text: async () => '{}' };
    }
    const form = formOf(init);
    ctl.records.push({ url, form });
    let payload: any;
    if (form.max_pages === '0') {
      payload = { text: '', page_count: opts.totalPages ?? 100, processed_pages: 0, pages: [] };
    } else {
      const [s, e] = (form.page_range ?? '1-1').split('-').map(Number);
      batchInFlight += 1;
      ctl.maxBatchInFlight = Math.max(ctl.maxBatchInFlight, batchInFlight);
      const delay = opts.batchDelayFor ? opts.batchDelayFor(s) : (opts.batchDelayMs ?? 0);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      batchInFlight -= 1;
      const pages = Array.from({ length: e - s + 1 }, (_, i) => ({ page: i + 1, text: `p${s + i}` }));
      const engine = typeof opts.responseEngine === 'function' ? opts.responseEngine(form) : opts.responseEngine;
      payload = {
        text: pages.map((p) => p.text).join('\n\n'),
        page_count: opts.totalPages ?? 100,
        processed_pages: pages.length,
        pages,
        ...(engine ? { engine } : {}),
      };
    }
    return { ok: true, text: async () => JSON.stringify(payload), json: async () => payload };
  });
  return ctl;
}

describe('ocr 模式感知分档（在线 200 页×12 并发 / 本机 40 页串行）', () => {
  it('在线档：200 页批、多批并行、乱序完成仍按页序拼装', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({
      online: { enabled: true, level: 'full', concurrency: 12 },
      totalPages: 600,
      batchDelayFor: (s) => (s === 1 ? 60 : s === 201 ? 30 : 0), // 完成顺序：批3→批2→批1
    });
    (global as any).fetch = ctl.fetch;
    const r = await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(ctl.healthCalls).toBe(1); // 模式探测一次
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-200', '201-400', '401-600']);
    expect(ctl.maxBatchInFlight).toBe(3); // 600 页 = 3 批全部并行
    expect(r.processedPages).toBe(600);
    // 并行完成乱序 → 最终文本必须按页序拼装
    expect(r.text).toBe(Array.from({ length: 600 }, (_, i) => `p${i + 1}`).join('\n\n'));
  });

  it('本机档：40 页批、串行（无并行窗口）', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: false, level: 'local', concurrency: 0 }, totalPages: 120, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-40', '41-80', '81-120']);
    expect(ctl.maxBatchInFlight).toBe(1);
  });

  it('模式探测失败 → 保守回落本机档（40 页、串行）', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: null, totalPages: 120 }); // health 抛错
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-40', '41-80', '81-120']);
    expect(ctl.maxBatchInFlight).toBe(1);
  });

  it('缓存键按引擎分桶；auto 读序=deepseek 桶优先、未中再 local 桶', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const buf = Buffer.from('engine-bucket');
    // 响应 engine=deepseek → 写在线桶
    let ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: 'deepseek' });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf);
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:[0-9a-f]{40}:/)]);
    // 二次调用：deepseek 桶命中即返，不再读 local 桶
    redis.get.mockClear();
    await svc.ocrPdf(buf);
    expect(redis.get.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:/)]);
    // 响应缺 engine 字段（旧版服务）→ 按 local 落桶；auto 先查 deepseek 再查 local
    const buf2 = Buffer.from('engine-bucket-2');
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf2);
    expect(redis.set.mock.calls.map((c: any[]) => c[0]).pop()).toMatch(/^ocr:v3:pdf:local:/);
    redis.get.mockClear();
    await svc.ocrPdf(buf2);
    const getKeys = redis.get.mock.calls.map((c: any[]) => c[0]);
    expect(getKeys[0]).toMatch(/^ocr:v3:pdf:deepseek:/); // 先在线桶
    expect(getKeys[1]).toMatch(/^ocr:v3:pdf:local:/);    // 未中再本机桶
    expect(getKeys).toHaveLength(2);
  });

  it('缓存键前缀 ocr:v3：识别结果不带逐页来源的那几版写入的 ocr:v2 旧结果不再命中', async () => {
    // 识别结果多了逐页来源（2026-12-04）：旧缓存里没有，升一版让它们自然过期，升级后第一次识别就是新结果
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const buf = Buffer.from('cache-version-bump');
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 40);
    redis.store.set(
      `ocr:v2:pdf:deepseek:${hash}:${OCR_UNLIMITED_PAGES}:all`,
      JSON.stringify({ text: '旧结果', pageCount: 1, processedPages: 1, pages: [{ page: 1, text: '旧结果' }], engine: 'deepseek' }),
    );
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: 'deepseek' });
    (global as any).fetch = ctl.fetch;
    const result = await svc.ocrPdf(buf);
    expect(result.text).not.toBe('旧结果');
    expect(ctl.records.length).toBeGreaterThan(0);
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([
      expect.stringMatching(/^ocr:v3:pdf:deepseek:[0-9a-f]{40}:/),
    ]);
  });

  it('模式探测 60s 内存缓存：连续调用只发一次 /health', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.from('probe-cache-a'));
    await svc.ocrPdf(Buffer.from('probe-cache-b'));
    expect(ctl.healthCalls).toBe(1);
  });

  it('R-21：enabled 但档位已是 local（冷却期）→ 本机档旋钮、请求不带 engine 字段', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'local', concurrency: 0 }, totalPages: 120 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-40', '41-80', '81-120']); // 40 页批
    expect(ctl.maxBatchInFlight).toBe(1); // 串行
    expect(batches.every((b) => b.form.engine === null)).toBe(true); // 不带 engine 字段
  });

  it('R-21：degraded 档并发按服务端上报值封顶（8，不是 12）', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'degraded', concurrency: 8 }, totalPages: 2000, batchDelayMs: 30 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches).toHaveLength(10); // 2000 页 / 200 = 10 批
    expect(ctl.maxBatchInFlight).toBe(8); // 池 = min(12, 上报 8)
  });

  it('R-22：在线档批量请求用 OCR_ONLINE_BATCH_TIMEOUT_MS；本机档与强制本机用 OCR_BATCH_TIMEOUT_MS', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    // 在线档：health(3000) + 页数(300000) + 6 批(900000)
    let svc = await makeService('http://a:8100');
    let ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 1200 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(timeoutSpy.mock.calls.map((c) => c[0]).filter((t) => t === 900000)).toHaveLength(6);
    // 本机档：health(3000) + 页数(300000) + 3 批(300000)，无在线超时
    timeoutSpy.mockClear();
    svc = await makeService('http://a:8100');
    ctl = mockModeFetch({ online: { enabled: false, level: 'local', concurrency: 0 }, totalPages: 120 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const phase2 = timeoutSpy.mock.calls.map((c) => c[0]);
    expect(phase2.filter((t) => t === 900000)).toHaveLength(0);
    expect(phase2.filter((t) => t === 300000)).toHaveLength(4);
    // 强制本机：不探测（无 health 超时）+ 全部请求 300000
    timeoutSpy.mockClear();
    svc = await makeService('http://a:8100');
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024), 0, undefined, { engine: 'local' });
    const phase3 = timeoutSpy.mock.calls.map((c) => c[0]);
    expect(phase3.every((t) => t === 300000)).toBe(true);
    expect(phase3).toHaveLength(4); // 页数 + 3 批
    timeoutSpy.mockRestore();
  });

  it('R-23：页数探测键不分引擎——强制本机与 auto 共用一次探测', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const big = Buffer.alloc(21 * 1024 * 1024);
    const respFn = (f: Record<string, string | null>) => (f.engine === 'local' ? 'local' : 'deepseek');
    let ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(big, 0, undefined, { engine: 'local' }); // 强制本机先跑
    const probeRecs = ctl.records.filter((r) => r.form.max_pages === '0');
    expect(probeRecs).toHaveLength(1);
    expect(probeRecs[0].form.engine).toBe('local'); // 强制本机的探测请求带 engine=local
    // auto 再跑：探测缓存键命中（无 engine 段）→ 不再发探测请求
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(big);
    expect(ctl.records.filter((r) => r.form.max_pages === '0')).toHaveLength(0);
    const probeKeys = redis.set.mock.calls.map((c: any[]) => c[0]).filter((k: string) => k.includes(':probe:'));
    expect(probeKeys).toEqual([expect.stringMatching(/^ocr:v3:probe:[0-9a-f]{40}:0:all$/)]);
  });

  it('并行池协作式取消：onProgress 抛错即停派发，在飞批结束不产生未处理拒绝', async () => {
    const svc = await makeService('http://a:8100', undefined, { OCR_ONLINE_BATCH_CONCURRENCY: '3' });
    const ctl = mockModeFetch({
      online: { enabled: true, level: 'full', concurrency: 12 },
      totalPages: 1200,
      batchDelayFor: (s) => (s === 1 ? 30 : 40), // 批1先完成 → 进度 200 放行、派发批4；批2 完成 → 进度 400 取消
    });
    (global as any).fetch = ctl.fetch;
    const err = new Error('cancel by progress');
    const swallowed: unknown[] = [];
    const onUnhandled = (e: unknown) => swallowed.push(e);
    process.on('unhandledRejection', onUnhandled);
    await expect(
      svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024), 1200, async (processed: number) => {
        if (processed >= 400) throw err;
      }),
    ).rejects.toThrow('cancel by progress');
    process.off('unhandledRejection', onUnhandled);
    // 池 3：批 1-3 并行；批 1 完成后派发批 4；批 2 完成后取消 → 批 5/6 永不派发
    const batches = ctl.records.filter((r) => r.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-200', '201-400', '401-600', '601-800']);
    expect(swallowed).toHaveLength(0);
  });

  it('在线档 env 旋钮全带默认：设值生效 / 未设回落 200·12·900000·60000', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    // 设值：批 100 / 池 5 / 在线超时 123000
    const svc = await makeService('http://a:8100', undefined, {
      OCR_ONLINE_BATCH_PAGES: '100',
      OCR_ONLINE_BATCH_CONCURRENCY: '5',
      OCR_ONLINE_BATCH_TIMEOUT_MS: '123000',
    });
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 300, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const batches = ctl.records.filter((r) => r.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-100', '101-200', '201-300']); // 批 100
    expect(ctl.maxBatchInFlight).toBe(3); // 池 min(5, 12)=5 ≥ 3 批全并发
    expect(timeoutSpy.mock.calls.map((c) => c[0]).filter((t) => t === 123000)).toHaveLength(3);
    // 探测 TTL 设 100ms：小文件验证窗口内复用与过期重探测（TTL 与批处理无关）
    const svcTtl = await makeService('http://a:8100', undefined, { OCR_MODE_PROBE_TTL_MS: '100' });
    const ctlTtl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctlTtl.fetch;
    await svcTtl.ocrPdf(Buffer.from('small-a'));
    await svcTtl.ocrPdf(Buffer.from('small-b'));
    expect(ctlTtl.healthCalls).toBe(1); // 窗口内复用
    await new Promise((r) => setTimeout(r, 150)); // 越过 TTL 100ms
    await svcTtl.ocrPdf(Buffer.from('small-c'));
    expect(ctlTtl.healthCalls).toBe(2); // 过期重新探测
    // 未设 env：批 200（超时 900000 由 R-22 用例钉住）
    const svc2 = await makeService('http://a:8100');
    const ctl2 = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 2400, batchDelayMs: 10 });
    (global as any).fetch = ctl2.fetch;
    await svc2.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(ctl2.records.filter((r) => r.form.page_range)).toHaveLength(12); // 2400 / 200 = 12 批
    expect(ctl2.maxBatchInFlight).toBe(12); // 默认并发 12：12 批全并行
    timeoutSpy.mockRestore();
  });
});

// ── 模式探测失败：只短缓存并告警一次（终审 F-5）──

/** 在 mockModeFetch 外包一层：/health 改由给定桩回应（造探测失败），/ocr 一切照旧；返回同一个 ctl */
function withHealth(ctl: ModeFetchCtl, health: () => Promise<any>): ModeFetchCtl {
  const inner = ctl.fetch.getMockImplementation() as (url: string, init: any) => Promise<any>;
  ctl.fetch.mockImplementation(async (url: string, init: any) => {
    if (String(url).endsWith('/health')) {
      ctl.healthCalls += 1;
      return health();
    }
    return inner(url, init);
  });
  return ctl;
}

/** 四种探测失败：非 2xx / 响应不是 JSON / 是 JSON 但不是对象 / 超时（fetch 拒绝）。第三项是告警里应出现的片段 */
const healthFailures: Array<[string, () => Promise<any>, string]> = [
  ['非 2xx', async () => ({ ok: false, status: 503 }), 'HTTP 503'],
  [
    '非 JSON',
    async () => ({ ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
    'JSON',
  ],
  ['JSON 但不是对象', async () => ({ ok: true, json: async () => [] }), 'JSON'],
  [
    '超时',
    async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
    'TimeoutError',
  ],
];

describe('ocr 模式探测失败：只短缓存并告警一次（终审 F-5）', () => {
  it.each(healthFailures)('%s：请求按本机档发，告警恰好一条', async (_label, health, reason) => {
    const svc = await makeService('http://a:8100');
    const warn = jest.spyOn((svc as any).logger, 'warn');
    const ctl = withHealth(mockModeFetch({ totalPages: 120, batchDelayMs: 5 }), health);
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    expect(ctl.healthCalls).toBe(1);
    expect(pageRangesSent(ctl)).toEqual(['1-40', '41-80', '81-120']); // 本机档：40 页批、串行
    expect(ctl.maxBatchInFlight).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('模式探测失败');
    expect(String(warn.mock.calls[0][0])).toContain(reason);
    // 短缓存期内的命中：不再探测，也不再告警
    await svc.ocrPdf(Buffer.from('small'));
    expect([ctl.healthCalls, warn.mock.calls.length]).toEqual([1, 1]);
  });

  it('失败只缓存 min(5 秒, 探测 TTL)；成功探测仍缓存整个 TTL', async () => {
    let now = 1_700_000_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now); // 探测缓存只看 Date.now
    try {
      const svc = await makeService('http://a:8100'); // 探测 TTL 缺省 60000
      const warn = jest.spyOn((svc as any).logger, 'warn');
      let up = false;
      const ctl = withHealth(mockModeFetch({ online: ONLINE_FULL }), async () =>
        up ? { ok: true, json: async () => ({ online: ONLINE_FULL }), text: async () => '{}' } : { ok: false, status: 503 });
      (global as any).fetch = ctl.fetch;
      const cache = () => (svc as any).ocrModeCache;
      await svc.ocrPdf(Buffer.from('a')); // 探测 1：失败
      expect([ctl.healthCalls, warn.mock.calls.length, cache().ttlMs]).toEqual([1, 1, 5000]);
      now += 4999;
      await svc.ocrPdf(Buffer.from('b')); // 5 秒内：命中
      expect(ctl.healthCalls).toBe(1);
      now += 1;
      await svc.ocrPdf(Buffer.from('c')); // 满 5 秒：探测 2，仍失败 → 再记一条
      expect([ctl.healthCalls, warn.mock.calls.length]).toEqual([2, 2]);
      up = true;
      await svc.ocrPdf(Buffer.from('d')); // 第二次失败的短缓存还在：不探测
      expect(ctl.healthCalls).toBe(2);
      now += 5000;
      await svc.ocrPdf(Buffer.from('e')); // 探测 3：成功 → 不告警，按整个 TTL 缓存
      expect([ctl.healthCalls, warn.mock.calls.length, cache().ttlMs, cache().value.mode]).toEqual([
        3, 2, 60000, 'online',
      ]);
      now += 59_999;
      await svc.ocrPdf(Buffer.from('f'));
      expect(ctl.healthCalls).toBe(3);
      now += 1;
      await svc.ocrPdf(Buffer.from('g')); // 满 60 秒：探测 4
      expect(ctl.healthCalls).toBe(4);
    } finally {
      clock.mockRestore();
    }
  });

  it('探测 TTL 设 100 毫秒时失败也只缓存 100 毫秒：过期后下一次计算重新探测（真计时器）', async () => {
    const svc = await makeService('http://a:8100', undefined, { OCR_MODE_PROBE_TTL_MS: '100' });
    const warn = jest.spyOn((svc as any).logger, 'warn');
    const ctl = withHealth(mockModeFetch({}), async () => ({ ok: false, status: 503 }));
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.from('a'));
    await svc.ocrPdf(Buffer.from('b'));
    expect([ctl.healthCalls, warn.mock.calls.length]).toEqual([1, 1]);
    await new Promise((r) => setTimeout(r, 150)); // 越过 100ms
    await svc.ocrPdf(Buffer.from('c'));
    expect([ctl.healthCalls, warn.mock.calls.length]).toEqual([2, 2]);
    expect((svc as any).ocrModeCache.ttlMs).toBe(100);
  });
});

// ── 整文件引擎归因与落桶（R-29）：批量路径（> 分批阈值、多批）的整文件结果，任一批来自在线即 deepseek ──
// 单请求路径的同一口径由上面「缓存键按引擎分桶」一组用例钉着；这里走的是 >20 MB 的分批路径

describe('ocr 批量路径：整文件结果的引擎归因与落桶（R-29）', () => {
  /** 21 MB（> 阈值）、400 页 = 两批；responseEngine 决定各批响应的 engine。返回结果、两批的 page_range、
   *  Redis 里落下的键 */
  async function runBatched(responseEngine: (form: Record<string, string | null>) => 'deepseek' | 'local') {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 400, responseEngine });
    (global as any).fetch = ctl.fetch;
    const result = await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024));
    const keys = redis.set.mock.calls.map((c: any[]) => c[0] as string);
    return {
      result,
      ranges: pageRangesSent(ctl),
      batchKeys: keys.filter((k) => k.includes(':pdfbatch:')),
      wholeFileKeys: keys.filter((k) => k.includes(':pdf:')),
    };
  }

  it('各批 engine 不同（一批 deepseek、其余 local）→ 整文件 engine=deepseek，落 deepseek 桶', async () => {
    const { result, ranges, batchKeys, wholeFileKeys } = await runBatched(
      (f) => (f.page_range === '201-400' ? 'deepseek' : 'local'),
    );
    expect(ranges).toEqual(['1-200', '201-400']); // 布置自证：走了分批路径、两批
    expect(batchKeys).toEqual([
      expect.stringMatching(/^ocr:v3:pdfbatch:local:/),
      expect.stringMatching(/^ocr:v3:pdfbatch:deepseek:/),
    ]);
    expect(result.engine).toBe('deepseek');
    expect(wholeFileKeys).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:[0-9a-f]{40}:\d+:all$/)]);
  });

  it('各批全是 local → 整文件 engine=local，落 local 桶', async () => {
    const { result, ranges, batchKeys, wholeFileKeys } = await runBatched(() => 'local');
    expect(ranges).toEqual(['1-200', '201-400']);
    expect(batchKeys).toEqual([
      expect.stringMatching(/^ocr:v3:pdfbatch:local:/),
      expect.stringMatching(/^ocr:v3:pdfbatch:local:/),
    ]);
    expect(result.engine).toBe('local');
    expect(wholeFileKeys).toEqual([expect.stringMatching(/^ocr:v3:pdf:local:[0-9a-f]{40}:\d+:all$/)]);
  });
});

describe('ocr 强制本机（裁定 6：知识库永远不走在线）', () => {
  it('请求带 engine=local 且跳过模式探测（零 /health）', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024), 0, undefined, { engine: 'local' });
    expect(ctl.healthCalls).toBe(0); // 强制本机不需要知道服务端模式
    expect(ctl.records).toHaveLength(4); // 页数探测 + 3 批
    expect(ctl.records.every((r) => r.form.engine === 'local')).toBe(true); // 每个 /ocr 请求都带
  });

  it('无视探测档位：恒本机档（40 页、串行）', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.alloc(21 * 1024 * 1024), 0, undefined, { engine: 'local' });
    const batches = ctl.records.filter((r) => r.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-40', '41-80', '81-120']);
    expect(ctl.maxBatchInFlight).toBe(1);
  });

  it('不读 deepseek 桶：在线结果已在缓存也不命中，须真发请求', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const buf = Buffer.from('kb-file');
    const respFn = (f: Record<string, string | null>) => (f.engine === 'local' ? 'local' : 'deepseek');
    // 预置在线结果：auto 调用写 deepseek 桶
    let ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf);
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:/)]);
    // 强制本机：不得命中在线桶
    redis.get.mockClear();
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf, 0, undefined, { engine: 'local' });
    expect(ctl.records).toHaveLength(1); // 真发请求
    const getKeys = redis.get.mock.calls.map((c: any[]) => c[0]);
    expect(getKeys.every((k: string) => !k.includes(':pdf:deepseek:'))).toBe(true); // 不读在线桶
    expect(getKeys).toEqual([expect.stringMatching(/^ocr:v3:pdf:local:/)]);
    expect(redis.set.mock.calls.map((c: any[]) => c[0]).pop()).toMatch(/^ocr:v3:pdf:local:/); // 写本机桶
  });

  it('不复用同文件在飞的在线识别（in-flight 按引擎意向分开）', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const big = Buffer.alloc(21 * 1024 * 1024);
    const respFn = (f: Record<string, string | null>) => (f.engine === 'local' ? 'local' : 'deepseek');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, totalPages: 120, batchDelayMs: 50, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    const autoP = svc.ocrPdf(big); // 按开关：在线识别在飞
    await new Promise((r) => setTimeout(r, 10)); // 让 auto 先派发出第一批
    const localP = svc.ocrPdf(big, OCR_UNLIMITED_PAGES, undefined, { engine: 'local' }); // 强制本机：另起本机请求
    const [autoR, localR] = await Promise.all([autoP, localP]);
    const autoBatches = ctl.records.filter((r) => r.form.page_range && r.form.engine === null);
    const localBatches = ctl.records.filter((r) => r.form.page_range && r.form.engine === 'local');
    expect(autoBatches).toHaveLength(1);  // 在线档 120 页 = 1 批
    expect(localBatches).toHaveLength(3); // 本机档 120 页 = 3 批
    expect(autoR.processedPages).toBe(120);
    expect(localR.processedPages).toBe(120);
  });

  it('对照：不带 engine 的调用方照旧先命中在线桶', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const buf = Buffer.from('kb-file-2');
    let ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: (f) => (f.engine === 'local' ? 'local' : 'deepseek') });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf);
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:/)]);
    redis.get.mockClear();
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf);
    expect(ctl.records).toHaveLength(0); // 零请求：在线桶命中
    expect(redis.get.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v3:pdf:deepseek:/)]);
  });
});

describe('ocrImage 恒本机（2026-11-30 裁定：单页图片不走在线）', () => {
  it('不探测服务端模式、请求不带 engine 字段', async () => {
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrImage(Buffer.from('img'), 'image/png', 'a.png');
    expect(ctl.healthCalls).toBe(0);
    expect(ctl.records).toHaveLength(1);
    expect(ctl.records[0].form.engine).toBeNull();
  });

  it('第 4 参不含 engine（图片恒本机，编译期＋运行期双守）', async () => {
    type ImageOptions = NonNullable<Parameters<OcrService['ocrImage']>[3]>;
    const hasNoEngine: 'engine' extends keyof ImageOptions ? never : true = true;
    expect(hasNoEngine).toBe(true);
    const svc = await makeService('http://a:8100');
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrImage(Buffer.from('img'), 'image/png', 'a.png', { source: '专家手写备忘识别' });
    expect(ctl.records).toHaveLength(1);
    expect(ctl.records[0].form.engine).toBeNull();
  });

  it('只读写 ocr:v3:img:local:* 桶——即便存在 deepseek 桶键也不读', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    const img = Buffer.from('img-bytes');
    await svc.ocrImage(img, 'image/png', 'a.png');
    await svc.ocrImage(img, 'image/png', 'a.png'); // 二次命中本地桶
    expect(ctl.records).toHaveLength(1);
    const keys = [
      ...redis.set.mock.calls.map((c: any[]) => c[0]),
      ...redis.get.mock.calls.map((c: any[]) => c[0]),
    ];
    expect(keys.some((k: string) => k.includes(':img:deepseek:'))).toBe(false);
    expect(keys.filter((k: string) => /^ocr:v3:img:local:/.test(k)).length).toBeGreaterThan(0);
  });
});

// ── R-33 在飞请求体字节预算 + 批量路径共用上传 Blob（2026-11-30 评审 Important #1 → 裁决 R-33）──

const MB = 1024 * 1024;
const ONLINE_FULL: OnlineHealthBody = { enabled: true, level: 'full', concurrency: 12 };
/** 批量路径专用 env：3 MB 文件要走分批路径，把分批阈值降到 2 MB；预算单位 MB */
const budgetEnv = (inflightMb: number, extra: Record<string, string> = {}) => ({
  OCR_LARGE_FILE_MB: '2',
  OCR_ONLINE_MAX_INFLIGHT_MB: String(inflightMb),
  ...extra,
});
/** 3 MB 测试文件（seed 区分内容 → 缓存哈希不同） */
const file3Mb = (seed: number) => Buffer.alloc(3 * MB, seed);
const pageOrderText = (pages: number) =>
  Array.from({ length: pages }, (_, i) => `p${i + 1}`).join('\n\n');
type ModeFetchCtl = ReturnType<typeof mockModeFetch>;

/** 在 mockModeFetch 外包一层：捕获每个 /ocr 请求的原始 FormData（比上传体用） */
function captureBodies(ctl: ModeFetchCtl): FormData[] {
  const bodies: FormData[] = [];
  const inner = ctl.fetch.getMockImplementation() as (url: string, init: any) => Promise<any>;
  ctl.fetch.mockImplementation(async (url: string, init: any) => {
    if (!String(url).endsWith('/health')) bodies.push(init.body);
    return inner(url, init);
  });
  return bodies;
}

/** 在 mockModeFetch 外包一层失败注入：命中的 /ocr 请求回 HTTP 500（仍计入 records，可数重试次数）；
 *  返回同一个 ctl，便于内联 */
function failRequests(
  ctl: ModeFetchCtl,
  failFor: (form: Record<string, string | null>) => boolean,
): ModeFetchCtl {
  const inner = ctl.fetch.getMockImplementation() as (url: string, init: any) => Promise<any>;
  ctl.fetch.mockImplementation(async (url: string, init: any) => {
    const form = formOf(init);
    if (!String(url).endsWith('/health') && failFor(form)) {
      ctl.records.push({ url, form });
      return { ok: false, status: 500, text: async () => 'OCR service exploded' };
    }
    return inner(url, init);
  });
  return ctl;
}

const RealBlob = globalThis.Blob;

/** 数全局 Blob 被构造了几次（钉「整次计算只建一个上传 Blob」）。jest.spyOn 对类不可用——spy 不支持 new；
 *  这里用 construct 拦截的 Proxy 顶替全局，造出来的仍是真 Blob。afterEach 统一换回。 */
function countBlobConstructions(): { built: () => number; reset: () => void } {
  let built = 0;
  (globalThis as any).Blob = new Proxy(RealBlob, {
    construct(target, args) {
      built += 1;
      return Reflect.construct(target, args, target);
    },
  });
  return { built: () => built, reset: () => void (built = 0) };
}

describe('ocr 在飞请求体字节预算（R-33：只作用于在线档批量路径）', () => {
  // spy 与顶替的全局一律在这里还原：用例中途断言失败时，行内的还原走不到，会漏给同文件后面的用例
  afterEach(() => {
    (globalThis as any).Blob = RealBlob;
    jest.restoreAllMocks();
  });

  it('online batches wait for the in-flight byte budget', async () => {
    // 预算 1 MB < 单份 3 MB：在飞为 0 才放行 → 一次一批（档位并发是 12）
    const svc = await makeService('http://a:8100', undefined, budgetEnv(1));
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    const r = await svc.ocrPdf(file3Mb(1));
    const batches = ctl.records.filter((x) => x.form.page_range);
    expect(batches.map((b) => b.form.page_range)).toEqual(['1-200', '201-400', '401-600', '601-800', '801-1000', '1001-1200']);
    expect(ctl.maxBatchInFlight).toBe(1);
    expect(r.processedPages).toBe(1200);
    expect(r.text).toBe(pageOrderText(1200)); // 6 批全部完成，按页序
  });

  it('budget admits as many batches as fit', async () => {
    // 预算 7 MB：放得下 2 份 3 MB（3+3≤7），第 3 份要等
    const svc = await makeService('http://a:8100', undefined, budgetEnv(7));
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(file3Mb(2));
    expect(ctl.maxBatchInFlight).toBe(2);
    // 边界：恰好装满（3+3=6）也算放得下——准入是「≤」不是「<」
    const svcExact = await makeService('http://a:8100', undefined, budgetEnv(6));
    const ctlExact = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctlExact.fetch;
    await svcExact.ocrPdf(file3Mb(2));
    expect(ctlExact.maxBatchInFlight).toBe(2);
  });

  it('budget is shared by concurrent computes', async () => {
    // 同一实例、两个不同的 3 MB 文件同时跑、预算 6 MB：合计峰值 2（预算是实例级的，不是每个计算各一份）
    const svc = await makeService('http://a:8100', undefined, budgetEnv(6));
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    const [ra, rb] = await Promise.all([svc.ocrPdf(file3Mb(3)), svc.ocrPdf(file3Mb(4))]);
    expect(ctl.maxBatchInFlight).toBe(2);
    expect([ra.processedPages, rb.processedPages]).toEqual([1200, 1200]);
  });

  it('budget queue is strictly first-in-first-out: a later, smaller waiter does not overtake the head', async () => {
    // 预算 9.5 MB。三份 2.5 / 3 / 3.5 MB 的页数探测在飞（合计 9 MB，应答都扣着不放）；随后 4 MB 的排队
    // （放不下），再来 2.25 MB 的。放行第一份后余 6.5 MB：队头 4 MB 放不下，2.25 MB 本身放得下——但队头
    // 没放行，它不得插队；再放行一份后队头放得下 → 4 MB 的先发出，此时余量又不够 2.25 MB，它继续等
    const svc = await makeService('http://a:8100', undefined, budgetEnv(9.5));
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 200 }); // 每份 200 页 = 1 批
    const gate = gateByFileSize(ctl);
    (global as any).fetch = ctl.fetch;
    const MB = 1024 * 1024;
    const [a, b, c, d, e] = [2.5, 3, 3.5, 4, 2.25].map((n) => Buffer.alloc(Math.round(n * MB), 7));
    const size = (f: Buffer) => f.length;
    const held = [svc.ocrPdf(a), svc.ocrPdf(b), svc.ocrPdf(c)];
    await waitUntil(() => gate.sent().length === 3); // 三份页数探测都已发出（各占着额度，应答被扣）
    const fourth = svc.ocrPdf(d);
    const fifth = svc.ocrPdf(e);
    await flush();
    expect(gate.sent()).toEqual([a, b, c].map(size)); // 4 MB 与 2.25 MB 的探测都在排队：一个都没发出

    gate.release(size(a));
    await flush();
    expect(gate.sent()).toEqual([a, b, c].map(size)); // 队头（4 MB）放不下：放得下的 2.25 MB 也不插队

    gate.release(size(b));
    await flush();
    expect(gate.sent()).toEqual([a, b, c, d].map(size)); // 队头放得下了：4 MB 的探测发出；余量不够 2.25 MB，继续等

    // 收尾：逐个放行直到五份计算全部结束（每次放行后有的计算会再为它的批请求排队，所以循环放行）
    let settled = 0;
    const track = (p: Promise<unknown>) => p.then(() => { settled += 1; });
    const all = Promise.all([...held, fourth, fifth].map(track));
    for (let i = 0; i < 200 && settled < 5; i++) {
      [a, b, c, d, e].forEach((f) => gate.release(size(f)));
      await flush();
    }
    await all;
    expect(settled).toBe(5);
    expect((svc as any).inflightBodyBytes).toBe(0);
  });

  it('a batch waiting for the budget is not sent after cancel', async () => {
    // 6 批、池 4、预算 7 MB 只够 2 批在飞：另 2 个 worker 在等额度
    const svc = await makeService('http://a:8100', undefined, budgetEnv(7, { OCR_ONLINE_BATCH_CONCURRENCY: '4' }));
    const ctl = mockModeFetch({
      online: ONLINE_FULL,
      totalPages: 1200,
      batchDelayFor: (s) => (s === 1 ? 10 : 60), // 批 1 先完成：此刻批 2 仍在飞、worker 3/4 在等额度
    });
    (global as any).fetch = ctl.fetch;
    const swallowed: unknown[] = [];
    const onUnhandled = (e: unknown) => swallowed.push(e);
    process.on('unhandledRejection', onUnhandled);
    await expect(
      svc.ocrPdf(file3Mb(5), 0, async (processed: number) => {
        if (processed >= 200) throw new Error('cancel while waiting for budget');
      }),
    ).rejects.toThrow('cancel while waiting for budget');
    process.off('unhandledRejection', onUnhandled);
    // 只有取消前已在飞的两批发出了请求：等额度的 worker 被唤醒后一个都没发
    expect(ctl.records.filter((r) => r.form.page_range).map((r) => r.form.page_range)).toEqual(['1-200', '201-400']);
    expect(swallowed).toHaveLength(0);
    expect((svc as any).inflightBodyBytes).toBe(0); // 在飞批落定后额度全部归还
    // 之后新的计算拿到全额：预算够 2 份 → 峰值 2
    const ctl2 = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctl2.fetch;
    await svc.ocrPdf(file3Mb(6));
    expect(ctl2.maxBatchInFlight).toBe(2);
  });

  it('budget is released when a batch fails', async () => {
    const svc = await makeService('http://a:8100', undefined, budgetEnv(7, { OCR_RETRY_DELAY_MS: '1' }));
    // 唯一的一批（200 页）重试耗尽：几次重试都在同一次占用内，最终失败后额度必须归还
    let ctl = failRequests(mockModeFetch({ online: ONLINE_FULL, totalPages: 200 }), (f) => f.page_range !== null);
    (global as any).fetch = ctl.fetch;
    await expect(svc.ocrPdf(file3Mb(7))).rejects.toThrow(ServiceUnavailableException);
    expect(ctl.records.filter((r) => r.form.page_range)).toHaveLength(3); // 3 次尝试都失败
    expect((svc as any).inflightBodyBytes).toBe(0);
    // 页数探测重试耗尽同样归还
    ctl = failRequests(mockModeFetch({ online: ONLINE_FULL, totalPages: 200 }), (f) => f.max_pages === '0');
    (global as any).fetch = ctl.fetch;
    await expect(svc.ocrPdf(file3Mb(8))).rejects.toThrow(ServiceUnavailableException);
    expect((svc as any).inflightBodyBytes).toBe(0);
    // 后续计算不受影响：预算够 2 份 → 峰值 2
    ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200, batchDelayMs: 10 });
    (global as any).fetch = ctl.fetch;
    const r = await svc.ocrPdf(file3Mb(9));
    expect(ctl.maxBatchInFlight).toBe(2);
    expect(r.processedPages).toBe(1200);
  });

  it('default in-flight budget is 1000 MB', async () => {
    const byDefault = await makeService('http://a:8100');
    expect((byDefault as any).onlineMaxInflightBytes).toBe(1000 * 1024 * 1024);
    const configured = await makeService('http://a:8100', undefined, { OCR_ONLINE_MAX_INFLIGHT_MB: '7' });
    expect((configured as any).onlineMaxInflightBytes).toBe(7 * 1024 * 1024);
    const invalid = await makeService('http://a:8100', undefined, { OCR_ONLINE_MAX_INFLIGHT_MB: 'abc' });
    expect((invalid as any).onlineMaxInflightBytes).toBe(1000 * 1024 * 1024); // 非法值回落默认（readIntConfig 同款）
  });

  it('batched compute reuses one upload blob', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 600 });
    const bodies = captureBodies(ctl);
    (global as any).fetch = ctl.fetch;
    const blob = countBlobConstructions();
    const big = Buffer.alloc(21 * MB);
    await svc.ocrPdf(big);
    // 页数探测 + 3 批 = 4 个请求，每个都带整文件分片
    expect(bodies).toHaveLength(4);
    expect(bodies.every((fd) => (fd.get('file') as File).size === big.length)).toBe(true);
    // 整次计算只构造了一个上传 Blob。不能比 fd.get('file') 的引用：Node 的 FormData.append 会按规范
    // 给每个请求另包新的 File（只引用底层数据、不拷贝），所以数构造次数
    expect(blob.built()).toBe(1);
    // 整文件键命中缓存 → 零请求，也不建 Blob（惰性：第一次真要发请求时才建）
    await svc.ocrPdf(big);
    expect(bodies).toHaveLength(4);
    expect(blob.built()).toBe(1);
    // 批量路径里全部命中缓存才是惰性建的落点：换 maxPages 让整文件键不中，页数探测与 3 批都中
    // → 进了批量函数却一个请求都不发，同样不建 Blob
    await svc.ocrPdf(big, 600);
    expect(bodies).toHaveLength(4);
    expect(blob.built()).toBe(1);
    // 本机档（服务端未开启在线）走同一条代码路径：页数探测 + 3 批（40 页批）同样只建一个
    const localSvc = await makeService('http://a:8100');
    const localCtl = mockModeFetch({ online: { enabled: false, level: 'local', concurrency: 0 }, totalPages: 120 });
    const localBodies = captureBodies(localCtl);
    (global as any).fetch = localCtl.fetch;
    blob.reset();
    await localSvc.ocrPdf(Buffer.alloc(21 * MB, 3));
    expect(localBodies).toHaveLength(4);
    expect(localBodies.every((fd) => (fd.get('file') as File).size === 21 * MB)).toBe(true);
    expect(blob.built()).toBe(1);
  });

  it('只有在线档批量路径取额度：本机档/强制本机/单请求路径/ocrImage 不取（行为不变）', async () => {
    const svc = await makeService('http://a:8100', undefined, budgetEnv(1000));
    const acquire = jest.spyOn(svc as any, 'acquireInflightBudget');
    // 单请求路径（≤ 分批阈值，在线档）
    let ctl = mockModeFetch({ online: ONLINE_FULL });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(Buffer.from('small-file'));
    // 强制本机的批量路径
    ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 200 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(file3Mb(10), 0, undefined, { engine: 'local' });
    // 单页图片
    await svc.ocrImage(Buffer.from('img'), 'image/png', 'a.png');
    expect(acquire).not.toHaveBeenCalled();
    // 在线档批量路径：页数探测 1 次 + 每批 1 次
    ctl = mockModeFetch({ online: ONLINE_FULL, totalPages: 600 });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(file3Mb(11));
    expect(acquire).toHaveBeenCalledTimes(1 + 3);
    // 本机档（服务端未开启在线）的批量路径
    const localSvc = await makeService('http://a:8100', undefined, budgetEnv(1000));
    const localAcquire = jest.spyOn(localSvc as any, 'acquireInflightBudget');
    ctl = mockModeFetch({ online: { enabled: false, level: 'local', concurrency: 0 }, totalPages: 200 });
    (global as any).fetch = ctl.fetch;
    await localSvc.ocrPdf(file3Mb(12));
    expect(localAcquire).not.toHaveBeenCalled();
  });
});

// ── R-34 某批最终失败 = 与取消同等的停止条件（补充裁决 §7.6：控制者 2026-12-01 采纳修复报告第 6 点）──

/** 轮询到条件成立。真计时器；超时抛错，不让断言静默变成「等到了」 */
async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('waitUntil 超时：条件始终未成立');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const pageRangesSent = (ctl: ModeFetchCtl) =>
  ctl.records.filter((r) => r.form.page_range).map((r) => r.form.page_range);

/** 在 mockModeFetch/failRequests 外再包一层闸门：指定 page_range 的请求照常发出（计入 records、照常
 *  成功或失败），只把它的**应答**扣住——闸门打开前这个请求一直在飞。「仍在飞」由测试自己掌握，不靠计时去凑。
 *  返回放行函数与「该请求是否已落定」的读法。 */
function holdRequests(ctl: ModeFetchCtl, pageRange: string): { release: () => void; settled: () => boolean } {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let done = false;
  const inner = ctl.fetch.getMockImplementation() as (url: string, init: any) => Promise<any>;
  ctl.fetch.mockImplementation(async (url: string, init: any) => {
    const held = formOf(init).page_range === pageRange;
    const pending = inner(url, init);
    pending.catch(() => undefined); // 扣住应答期间先挂上处理器，内层若拒绝不至于被记成未处理拒绝
    if (held) await gate;
    const res = await pending;
    if (held) done = true;
    return res;
  });
  return { release: open, settled: () => done };
}

/** 在 mockModeFetch 外再包一层按文件大小开的闸门：每个 /ocr 请求照常发出（计入 records），只把它的**应答**
 *  扣住，直到对这个大小调用 release——同一份文件的页数探测与各批请求都按上传体大小辨认。用来让几份计算
 *  各自「占着额度不放」，再观察后到的谁被放行、谁还在排队。返回「已发出的各请求的文件大小」（发出顺序）。 */
function gateByFileSize(ctl: ModeFetchCtl): { sent: () => number[]; release: (size: number) => void } {
  const waiting = new Map<number, Array<() => void>>();
  const sent: number[] = [];
  const inner = ctl.fetch.getMockImplementation() as (url: string, init: any) => Promise<any>;
  ctl.fetch.mockImplementation(async (url: string, init: any) => {
    if (String(url).endsWith('/health')) return inner(url, init);
    const size = ((init.body as FormData).get('file') as File).size;
    sent.push(size);
    const pending = inner(url, init);
    pending.catch(() => undefined); // 扣住应答期间先挂上处理器，内层若拒绝不至于被记成未处理拒绝
    await new Promise<void>((open) => {
      const queue = waiting.get(size) ?? [];
      queue.push(open);
      waiting.set(size, queue);
    });
    return pending;
  });
  return {
    sent: () => [...sent],
    release: (size: number) => (waiting.get(size) ?? []).splice(0).forEach((open) => open()),
  };
}

/** 让排队的微任务跑几轮（等额度、续跑都是微任务，不靠计时） */
const flush = () => new Promise<void>((r) => setTimeout(r, 5));

describe('ocr 并行池：某批最终失败即停止派发（R-34）', () => {
  it('a fatal batch failure stops the pool from dispatching further batches', async () => {
    // 池 4、6 批、预算 7 MB 只够 2 批在飞：批 1 重试耗尽失败时批 2 仍挂起，worker 3/4 在等额度
    const redis = makeRedisMock();
    const svc = await makeService(
      'http://a:8100',
      redis,
      budgetEnv(7, { OCR_ONLINE_BATCH_CONCURRENCY: '4', OCR_RETRY_DELAY_MS: '1' }),
    );
    const ctl = failRequests(
      mockModeFetch({ online: ONLINE_FULL, totalPages: 1200 }),
      (f) => f.page_range === '1-200', // 批 1 每次尝试都 500 → 3 次后重试耗尽
    );
    const batch2 = holdRequests(ctl, '201-400');
    (global as any).fetch = ctl.fetch;
    const swallowed: unknown[] = [];
    const onUnhandled = (e: unknown) => swallowed.push(e);
    process.on('unhandledRejection', onUnhandled);
    const progress: Array<[number, number]> = [];
    try {
      await expect(
        svc.ocrPdf(file3Mb(13), 0, async (processed: number, total: number) => {
          progress.push([processed, total]);
        }),
      ).rejects.toThrow(ServiceUnavailableException); // 整体以该批的错误拒绝
      // 调用方立即拿到错误：没等在飞的批 2，它仍占着额度（在飞批不中断）
      expect(batch2.settled()).toBe(false);
      expect((svc as any).inflightBodyBytes).toBeGreaterThanOrEqual(3 * MB);
      // 失败之后不再出现新的 /ocr 请求——等额度的 worker 3/4 被唤醒后也不发（6 批只发出过前 2 批）。
      // 先后：批 1 第 1 次尝试 → 批 2 发出 → 批 1 第 2、3 次重试（重试要等真计时器，落在批 2 之后）
      expect(pageRangesSent(ctl)).toEqual(['1-200', '201-400', '1-200', '1-200']);
      // 失败之后没有再调用 onProgress：只有页数探测后那一次总数上报
      expect(progress).toEqual([[0, 1200]]);
      // 放行批 2：让它跑完——结果照常进缓存，本次计算丢弃；额度最终回到 0
      batch2.release();
      await waitUntil(() => (svc as any).inflightBodyBytes === 0);
      expect(batch2.settled()).toBe(true);
      expect((svc as any).inflightBodyWaiters).toHaveLength(0);
      const cachedKeys: string[] = redis.set.mock.calls.map((c: any[]) => c[0]);
      expect(cachedKeys).toContainEqual(expect.stringMatching(/^ocr:v3:pdfbatch:[a-z]+:[0-9a-f]{40}:200:201-400$/));
      // 全部落定之后再核对一遍：没有新请求、没有新的进度上报、没有未处理拒绝
      expect(pageRangesSent(ctl)).toEqual(['1-200', '201-400', '1-200', '1-200']);
      expect(progress).toEqual([[0, 1200]]);
      expect(swallowed).toEqual([]);
      // 调用方重试：批 2 直接命中缓存，不再为它发请求；其余 5 批照常发出
      const ctl2 = mockModeFetch({ online: ONLINE_FULL, totalPages: 1200 });
      (global as any).fetch = ctl2.fetch;
      const r = await svc.ocrPdf(file3Mb(13));
      expect(pageRangesSent(ctl2)).toEqual(['1-200', '401-600', '601-800', '801-1000', '1001-1200']);
      expect(r.processedPages).toBe(1200);
      expect(r.text).toBe(pageOrderText(1200));
      expect(swallowed).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('取消在先、随后某批最终失败：仍抛取消错误（先发生的说了算）', async () => {
    // 池 2、3 批：批 1 完成 → 进度上报抛错取消；在飞的批 2 此后才重试耗尽
    const svc = await makeService(
      'http://a:8100',
      undefined,
      budgetEnv(1000, { OCR_ONLINE_BATCH_CONCURRENCY: '2', OCR_RETRY_DELAY_MS: '1' }),
    );
    const ctl = failRequests(
      mockModeFetch({ online: ONLINE_FULL, totalPages: 600 }),
      (f) => f.page_range === '201-400',
    );
    const batch2 = holdRequests(ctl, '201-400');
    (global as any).fetch = ctl.fetch;
    const swallowed: unknown[] = [];
    const onUnhandled = (e: unknown) => swallowed.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        svc.ocrPdf(file3Mb(14), 0, async (processed: number) => {
          if (processed >= 200) {
            // 取消即将记下（本回调抛错）后才放批 2 去失败；它的重试之间有真计时器，必然晚于这一轮微任务
            batch2.release();
            throw new Error('cancel first');
          }
        }),
      ).rejects.toThrow('cancel first');
      await waitUntil(() => (svc as any).inflightBodyBytes === 0);
      // 批 2 确实失败过（3 次尝试都发出）；批 3 在取消之后从未派发
      expect(pageRangesSent(ctl)).toEqual(['1-200', '201-400', '201-400', '201-400']);
      expect(swallowed).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('逐页来源标记透传（2026-12-04 难页识别第三层）', () => {
  it('单请求路径保留合法的 engine/remediation/attention，忽略非法值与未带字段', async () => {
    const svc = await makeService('http://a:8100');
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          text: 'p1\n\np2\n\np3',
          page_count: 3,
          processed_pages: 3,
          engine: 'deepseek',
          pages: [
            { page: 1, text: 'p1', source: 'text_layer' },
            {
              page: 2,
              text: 'p2',
              source: 'ocr',
              engine: 'local',
              remediation: 'local_multipass',
              attention: true,
            },
            {
              page: 3,
              text: 'p3',
              source: 'ocr',
              engine: 'bogus',
              remediation: '',
              attention: false,
            },
          ],
        }),
    });
    const res = await svc.ocrPdf(Buffer.from('small-pdf-prov-1'), 0);
    expect(res.pages).toEqual([
      { page: 1, text: 'p1' },
      {
        page: 2,
        text: 'p2',
        engine: 'local',
        remediation: 'local_multipass',
        attention: true,
      },
      { page: 3, text: 'p3' },
    ]);
  });

  it('分批路径合并页码时保留 engine/remediation/attention', async () => {
    const svc = await makeService('http://a:8100', undefined, {
      OCR_LARGE_FILE_MB: '2',
      OCR_BATCH_PAGES: '2',
    });
    (global as any).fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
      if (String(url).endsWith('/health')) {
        return { ok: true, text: async () => JSON.stringify({ status: 'ok' }) };
      }
      const form = formOf(init);
      if (form.max_pages === '0' && !form.page_range) {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({ text: '', page_count: 4, processed_pages: 0, pages: [] }),
        };
      }
      if (form.page_range === '1-2') {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              text: 'a\n\nb',
              page_count: 4,
              processed_pages: 2,
              engine: 'deepseek',
              pages: [
                { page: 1, text: 'a', engine: 'deepseek' },
                { page: 2, text: 'b', engine: 'deepseek', remediation: 'strips_red', attention: true },
              ],
            }),
        };
      }
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            text: 'c\n\nd',
            page_count: 4,
            processed_pages: 2,
            engine: 'local',
            pages: [
              { page: 1, text: 'c', engine: 'local', remediation: 'local_multipass', attention: true },
              { page: 2, text: 'd' },
            ],
          }),
      };
    });
    const res = await svc.ocrPdf(file3Mb(99), 0);
    expect(res.pages).toEqual([
      { page: 1, text: 'a', engine: 'deepseek' },
      { page: 2, text: 'b', engine: 'deepseek', remediation: 'strips_red', attention: true },
      { page: 3, text: 'c', engine: 'local', remediation: 'local_multipass', attention: true },
      { page: 4, text: 'd' },
    ]);
  });
});

async function captureOcrForms(
  run: () => Promise<unknown>,
  totalPages = 100,
): Promise<Array<Record<string, string>>> {
  const forms: Array<Record<string, string>> = [];
  const jsonResp = (payload: unknown) => ({
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  });
  (global as any).fetch = jest.fn(async (url: string, init?: { body?: FormData }) => {
    if (url.endsWith('/health')) {
      return jsonResp({});
    }
    const fd = init?.body as FormData;
    const rec: Record<string, string> = {};
    for (const [k, v] of fd.entries()) {
      rec[k] = k === 'file' ? 'FILE' : String(v);
    }
    forms.push(rec);
    if (rec.max_pages === '0') {
      return jsonResp({ text: '', page_count: totalPages, processed_pages: 0, pages: [], engine: 'local' });
    }
    const range = rec.page_range;
    if (range) {
      const [s, e] = range.split('-').map(Number);
      const count = e - s + 1;
      const pages = Array.from({ length: count }, (_, i) => ({ page: i + 1, text: 'p' }));
      return jsonResp({
        text: pages.map((p) => p.text).join('\n\n'),
        page_count: totalPages,
        processed_pages: count,
        pages,
        engine: 'local',
      });
    }
    return jsonResp({
      text: 'p',
      page_count: 1,
      processed_pages: 1,
      pages: [{ page: 1, text: 'p' }],
      engine: 'local',
    });
  });
  await run();
  return forms;
}

function wholeDocumentLines(log: jest.SpyInstance): string[] {
  return log.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('OCR 整份完成: '));
}

describe('来源与文档名（2026-12-11 日志可读性）', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('单批路径：带了就发，不带就不发', async () => {
    const svc = await makeService('http://a:8100');
    const plain = await captureOcrForms(() => svc.ocrPdf(Buffer.from('small')));
    expect(Object.keys(plain[0]).sort()).toEqual(['file', 'max_pages']);

    const labeled = await captureOcrForms(() =>
      svc.ocrPdf(Buffer.from('small'), 50, undefined, { source: '采购文件审查', docName: 'PDF合并.pdf' }),
    );
    expect(labeled[0]).toEqual({
      file: 'FILE',
      max_pages: '50',
      source: '采购文件审查',
      doc_name: 'PDF合并.pdf',
    });
  });

  it('分批路径：数页数请求与每一批都带；强制本机时 engine 照旧', async () => {
    const svc = await makeService('http://a:8100');
    const forms = await captureOcrForms(
      () =>
        svc.ocrPdf(Buffer.alloc(21 * MB), 0, undefined, {
          engine: 'local',
          source: '知识库解析',
          docName: 'a.pdf',
        }),
      100,
    );
    expect(forms.map((f) => f.max_pages)).toEqual(['0', '40', '40', '20']);
    for (const f of forms) {
      expect(f.engine).toBe('local');
      expect(f.source).toBe('知识库解析');
      expect(f.doc_name).toBe('a.pdf');
    }
  });

  it('ocrImage：带 source 就发；doc_name 取 options.docName，没给就不发', async () => {
    const svc = await makeService('http://a:8100');
    const onlySource = await captureOcrForms(() =>
      svc.ocrImage(Buffer.from('img1'), 'image/png', 'a.png', { source: '专家手写备忘识别' }),
    );
    expect(onlySource[0]).toEqual({ file: 'FILE', source: '专家手写备忘识别' });

    const both = await captureOcrForms(() =>
      svc.ocrImage(Buffer.from('img2'), 'image/jpeg', 'upload.jpg', {
        source: '专家证件识别录入',
        docName: '营业执照.jpg',
      }),
    );
    expect(both[0]).toEqual({ file: 'FILE', source: '专家证件识别录入', doc_name: '营业执照.jpg' });

    const none = await captureOcrForms(() => svc.ocrImage(Buffer.from('img3'), 'image/png', 'c.png'));
    expect(Object.keys(none[0])).toEqual(['file']);
  });

  it('两个字段不进缓存键：同一份内容换来源照旧命中缓存', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const buf = Buffer.from('same-content-for-cache-key');
    const first = await captureOcrForms(() =>
      svc.ocrPdf(buf, 0, undefined, { source: '采购文件审查', docName: 'a.pdf' }),
    );
    const second = await captureOcrForms(() =>
      svc.ocrPdf(buf, 0, undefined, { source: '知识库解析', docName: 'b.pdf' }),
    );
    expect([first.length, second.length]).toEqual([1, 0]);
  });

  it('整份汇总行：分批路径一行，既有行开头带标注', async () => {
    const svc = await makeService('http://a:8100');
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    await captureOcrForms(
      () =>
        svc.ocrPdf(Buffer.alloc(21 * MB), 0, undefined, {
          source: '采购文件审查',
          docName: 'PDF合并.pdf',
        }),
      100,
    );
    const whole = wholeDocumentLines(log);
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatch(/^OCR 整份完成: \[采购文件审查\] PDF合并\.pdf · 100 页 · 3 批 · \d+ 字 · \d+\.\ds$/);
    const allLogs = log.mock.calls.map((c) => String(c[0]));
    expect(allLogs.some((m) => m.startsWith('[采购文件审查] PDF合并.pdf Batch OCR: PDF has 100 pages'))).toBe(true);
    expect(allLogs.some((m) => m.startsWith('[采购文件审查] PDF合并.pdf Batch 1 complete: '))).toBe(true);
  });

  it('整份汇总行：单批路径', async () => {
    const svc = await makeService('http://a:8100');
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    await captureOcrForms(() =>
      svc.ocrPdf(Buffer.from('small-1'), 50, undefined, { source: '采购文件审查', docName: 'a.pdf' }),
    );
    expect(wholeDocumentLines(log)).toHaveLength(1);
    expect(wholeDocumentLines(log)[0]).toMatch(/^OCR 整份完成: \[采购文件审查\] a\.pdf · 1 页 · 1 批 · 1 字 · \d+\.\ds$/);

    log.mockClear();
    await captureOcrForms(() => svc.ocrPdf(Buffer.from('small-2'), 50));
    expect(wholeDocumentLines(log)).toHaveLength(1);
    expect(wholeDocumentLines(log)[0]).toMatch(/^OCR 整份完成: 1 页 · 1 批 · 1 字 · \d+\.\ds$/);
  });

  it('缓存命中与在飞合并的跟随者不打整份行', async () => {
    const redis = makeRedisMock();
    const svc = await makeService('http://a:8100', redis);
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    const buf1 = Buffer.alloc(21 * MB, 1);
    await captureOcrForms(async () => {
      await svc.ocrPdf(buf1, 0, undefined, { source: '采购文件审查', docName: 'a.pdf' });
      await svc.ocrPdf(buf1, 0, undefined, { source: '采购文件审查', docName: 'a.pdf' });
    }, 40);
    expect(wholeDocumentLines(log)).toHaveLength(1);

    const buf2 = Buffer.alloc(21 * MB, 2);
    await captureOcrForms(async () => {
      await Promise.all([
        svc.ocrPdf(buf2, 0, undefined, { source: '采购文件审查', docName: 'b.pdf' }),
        svc.ocrPdf(buf2, 0, undefined, { source: '采购文件审查', docName: 'b.pdf' }),
      ]);
    }, 40);
    expect(wholeDocumentLines(log)).toHaveLength(2);
  });
});

describe('OcrService 本机档并发信号量（OCR_LOCAL_MAX_CONCURRENCY）', () => {
  const origFetch = (global as any).fetch;
  afterEach(() => {
    (global as any).fetch = origFetch;
  });

  it('本机档同时发 4 个不同 PDF 请求 → 在飞 /ocr 严格不超过默认上限 2，其余排队完成不丢失', async () => {
    const svc = await makeService('http://a:8100');
    let inFlight = 0;
    let maxInFlight = 0;
    let ocrCalls = 0;

    (global as any).fetch = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return {
          ok: true,
          json: async () => ({ status: 'ok', online: { enabled: false, level: 'local', concurrency: 0 } }),
        };
      }
      ocrCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => svc.ocrPdf(Buffer.from(`local-doc-${n}`), 10)),
    );
    expect(results).toHaveLength(4);
    expect(ocrCalls).toBe(4);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('在线档不受 OCR_LOCAL_MAX_CONCURRENCY 约束，4 个并发请求可同时在飞', async () => {
    const svc = await makeService('http://a:8100', undefined, { OCR_LOCAL_MAX_CONCURRENCY: '1' });
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseAll!: () => void;
    const allReached = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });

    (global as any).fetch = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return {
          ok: true,
          json: async () => ({ status: 'ok', online: { enabled: true, level: 'full', concurrency: 12 } }),
        };
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 4) releaseAll();
      await Promise.race([
        allReached,
        new Promise((r) => setTimeout(r, 150)),
      ]);
      inFlight -= 1;
      return {
        ok: true,
        json: async () => ({ ...okJson, engine: 'deepseek' }),
        text: async () => JSON.stringify({ ...okJson, engine: 'deepseek' }),
      };
    });

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => svc.ocrPdf(Buffer.from(`online-doc-${n}`), 10)),
    );
    expect(results).toHaveLength(4);
    expect(maxInFlight).toBe(4);
  });

  it('本机档大文件分批路径（>20MB，含 getPdfPageCount 探测与批次请求）：4 个并发大文件在飞 /ocr 严格 ≤ 2', async () => {
    const svc = await makeService('http://a:8100');
    let inFlight = 0;
    let maxInFlight = 0;
    let ocrCalls = 0;

    (global as any).fetch = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return {
          ok: true,
          json: async () => ({ status: 'ok', online: { enabled: false, level: 'local', concurrency: 0 } }),
        };
      }
      ocrCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      const payload = { text: 'p1', page_count: 1, processed_pages: 1, pages: [{ page: 1, text: 'p1' }], engine: 'local' };
      return { ok: true, json: async () => payload, text: async () => JSON.stringify(payload) };
    });

    // 4 个不同的 21 MiB Buffer（触发 ocrPdfBatched 的 getPdfPageCount 探测 + Batch 1/1）
    const bufs = [1, 2, 3, 4].map((n) => {
      const b = Buffer.alloc(21 * 1024 * 1024, 0);
      b[0] = n;
      return b;
    });
    const results = await Promise.all(bufs.map((b) => svc.ocrPdf(b, 10)));
    expect(results).toHaveLength(4);
    expect(ocrCalls).toBe(8); // 4 probes + 4 batches
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('ocrImage（恒走本机）并发 4 次：在飞 /ocr 严格 ≤ OCR_LOCAL_MAX_CONCURRENCY', async () => {
    const svc = await makeService('http://a:8100');
    let inFlight = 0;
    let maxInFlight = 0;

    (global as any).fetch = jest.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return { ok: true, json: async () => okJson, text: async () => JSON.stringify(okJson) };
    });

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => svc.ocrImage(Buffer.from(`img-${n}`), 'image/png', `img-${n}.png`)),
    );
    expect(results).toHaveLength(4);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });
});
