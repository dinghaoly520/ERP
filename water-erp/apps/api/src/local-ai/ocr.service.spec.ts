import { Test, TestingModule } from '@nestjs/testing';
import { Provider, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v2:pdf:deepseek:[0-9a-f]{40}:/)]);
    // 二次调用：deepseek 桶命中即返，不再读 local 桶
    redis.get.mockClear();
    await svc.ocrPdf(buf);
    expect(redis.get.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v2:pdf:deepseek:/)]);
    // 响应缺 engine 字段（旧版服务）→ 按 local 落桶；auto 先查 deepseek 再查 local
    const buf2 = Buffer.from('engine-bucket-2');
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf2);
    expect(redis.set.mock.calls.map((c: any[]) => c[0]).pop()).toMatch(/^ocr:v2:pdf:local:/);
    redis.get.mockClear();
    await svc.ocrPdf(buf2);
    const getKeys = redis.get.mock.calls.map((c: any[]) => c[0]);
    expect(getKeys[0]).toMatch(/^ocr:v2:pdf:deepseek:/); // 先在线桶
    expect(getKeys[1]).toMatch(/^ocr:v2:pdf:local:/);    // 未中再本机桶
    expect(getKeys).toHaveLength(2);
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
    expect(probeKeys).toEqual([expect.stringMatching(/^ocr:v2:probe:[0-9a-f]{40}:0:all$/)]);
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
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v2:pdf:deepseek:/)]);
    // 强制本机：不得命中在线桶
    redis.get.mockClear();
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 }, responseEngine: respFn });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf, 0, undefined, { engine: 'local' });
    expect(ctl.records).toHaveLength(1); // 真发请求
    const getKeys = redis.get.mock.calls.map((c: any[]) => c[0]);
    expect(getKeys.every((k: string) => !k.includes(':pdf:deepseek:'))).toBe(true); // 不读在线桶
    expect(getKeys).toEqual([expect.stringMatching(/^ocr:v2:pdf:local:/)]);
    expect(redis.set.mock.calls.map((c: any[]) => c[0]).pop()).toMatch(/^ocr:v2:pdf:local:/); // 写本机桶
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
    expect(redis.set.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v2:pdf:deepseek:/)]);
    redis.get.mockClear();
    ctl = mockModeFetch({ online: { enabled: true, level: 'full', concurrency: 12 } });
    (global as any).fetch = ctl.fetch;
    await svc.ocrPdf(buf);
    expect(ctl.records).toHaveLength(0); // 零请求：在线桶命中
    expect(redis.get.mock.calls.map((c: any[]) => c[0])).toEqual([expect.stringMatching(/^ocr:v2:pdf:deepseek:/)]);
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

  it('签名恒 3 参（buffer/mimeType/filename）——加第 4 参 engine 会在此编译期报错', async () => {
    const arity: Parameters<OcrService['ocrImage']>['length'] = 3;
    expect(arity).toBe(3);
  });

  it('只读写 ocr:v2:img:local:* 桶——即便存在 deepseek 桶键也不读', async () => {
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
    expect(keys.filter((k: string) => /^ocr:v2:img:local:/.test(k)).length).toBeGreaterThan(0);
  });
});
