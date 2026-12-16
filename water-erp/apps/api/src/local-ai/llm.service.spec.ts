import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { EventEmitter } from 'events';
import * as https from 'https';
import * as http from 'http';
import {
  LlmHttpError,
  LlmService,
  LlmServiceError,
  LlmTruncationError,
  LlmUsage,
  resolveLlmRequestTarget,
} from './llm.service';

/* =====================================================================
   传输 mock 基础设施：LlmService 经 node:http(s) 直连 OpenAI 兼容端点
   （不用 global.fetch——那批 mock 对原生 http(s).request 完全失效）。
   假 ClientRequest 是 EventEmitter：实现方挂 error/timeout 监听，
   end() 时经 responder 决定响应/挂起/网络错误。
   ===================================================================== */

/** 响应规格：content 包进 DeepSeek choices 结构 */
interface ResponseSpec {
  status?: number;
  content?: string;
  /** 思考型模型思维链（message.reasoning_content） */
  reasoningContent?: string;
  /** choices[0].finish_reason（'length'=预算截断） */
  finishReason?: string;
  rawBody?: string;
  retryAfter?: string;
  /** 响应体顶层 usage 的原始字段（prompt_tokens 等）；有值时放进响应体 */
  usage?: Record<string, unknown>;
}

const okRes = (content: string): ResponseSpec => ({ status: 200, content });
const errRes = (status: number, retryAfter?: string): ResponseSpec => ({
  status,
  rawBody: 'error body',
  retryAfter,
});
/** 预算截断：思维链吃满 max_tokens、正文未出（content 空 + finish_reason=length） */
const truncRes = (): ResponseSpec => ({
  status: 200,
  content: '',
  reasoningContent: '（思维链耗尽预算，正文未产出）',
  finishReason: 'length',
});

/** 哨兵：挂起（超时/手动响应测试）与网络层失败 */
const HANG = Symbol('hang');
const NETWORK_ERROR = Symbol('network-error');

/** 连接建立阶段失败（请求未发出）：Node 系统错误形态——带 code/address/port。
 *  2026-11-20 生产实录：B 机容器到 api.deepseek.com 的两个 EdgeOne 节点间歇 ECONNREFUSED。 */
const connectError = (code: string) =>
  Object.assign(new Error(`connect ${code} 1.2.3.4:443`), { code, address: '1.2.3.4', port: 443 });

interface CapturedRequest {
  opts: any;
  payload: any;
  req: any;
}

const origHttpsRequest = https.request;
const origHttpRequest = http.request;

class TransportMock {
  request = jest.fn();
  calls: CapturedRequest[] = [];

  constructor(
    private mod: typeof https | typeof http,
    private responder: (
      callIndex: number,
      payload: any,
      req: any,
    ) => ResponseSpec | Error | symbol | undefined,
  ) {
    this.request.mockImplementation((opts: any, cb: (res: any) => void) => {
      const req = new EventEmitter() as any;
      req.write = jest.fn();
      req.end = jest.fn(() => {
        const payload = JSON.parse(req.write.mock.calls[0][0]);
        const spec = this.responder(this.calls.length, payload, req);
        this.calls.push({ opts, payload, req });
        if (spec === NETWORK_ERROR) req.emit('error', new TypeError('fetch failed'));
        else if (spec instanceof Error) req.emit('error', spec); // Node 系统错误（ECONNREFUSED 等）原样上抛
        else if (spec !== HANG && spec !== undefined) this.deliver(req, cb, spec as ResponseSpec);
      });
      req.destroy = jest.fn();
      req.respond = (spec: ResponseSpec) => this.deliver(req, cb, spec);
      return req;
    });
    (this.mod as any).request = this.request;
  }

  private deliver(req: any, cb: (res: any) => void, spec: ResponseSpec) {
    const raw =
      spec.rawBody ??
      JSON.stringify({
        choices: [
          {
            message: {
              content: spec.content ?? '',
              ...(spec.reasoningContent ? { reasoning_content: spec.reasoningContent } : {}),
            },
            ...(spec.finishReason ? { finish_reason: spec.finishReason } : {}),
          },
        ],
        ...(spec.usage ? { usage: spec.usage } : {}),
      });
    const res = new EventEmitter() as any;
    res.statusCode = spec.status ?? 200;
    res.headers = spec.retryAfter ? { 'retry-after': spec.retryAfter } : {};
    cb(res); // 实现方在 cb 内同步挂 data/end 监听
    res.emit('data', Buffer.from(raw));
    res.emit('end');
  }
}

async function makeService(envOverrides: Record<string, string> = {}): Promise<LlmService> {
  const env: Record<string, string> = {
    DEEPSEEK_API_KEY: 'test-key',
    DEEPSEEK_MODEL: 'deepseek-v4-pro',
    LLM_RETRY_BASE_MS: '1', // 退避基数 1ms，测试快进
    ...envOverrides,
  };
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      LlmService,
      {
        provide: ConfigService,
        useValue: { get: (key: string, def?: string) => env[key] ?? def },
      },
    ],
  }).compile();
  return module.get(LlmService);
}

describe('LlmService', () => {
  let service: LlmService;
  let httpsMock: TransportMock;

  beforeEach(async () => {
    service = await makeService();
    httpsMock = new TransportMock(https, () => okRes('hello'));
  });

  afterEach(() => {
    (https as any).request = origHttpsRequest;
    (http as any).request = origHttpRequest;
  });

  const lastPayload = () => httpsMock.calls[httpsMock.calls.length - 1].payload;

  it('chat 成功返回 content，默认 model/max_tokens 来自 env', async () => {
    await expect(service.chat('sys', 'usr')).resolves.toBe('hello');
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
    const body = lastPayload();
    expect(body.model).toBe('deepseek-v4-pro');
    expect(body.max_tokens).toBe(16384);
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ]);
  });

  it('options 覆盖 model/maxTokens 透传请求体', async () => {
    await service.chat('s', 'u', 0.2, undefined, undefined, {
      model: 'deepseek-v4-flash',
      maxTokens: 420,
    });
    const body = lastPayload();
    expect(body.model).toBe('deepseek-v4-flash');
    expect(body.max_tokens).toBe(420);
  });

  it('429 → 200：重试一次后成功', async () => {
    httpsMock = new TransportMock(https, (i) => (i === 0 ? errRes(429, '0') : okRes('x')));
    await expect(service.chat('s', 'u')).resolves.toBe('x');
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  it('500 → 502 → 200：两次重试后成功', async () => {
    httpsMock = new TransportMock(https, (i) => (i === 0 ? errRes(500) : i === 1 ? errRes(502) : okRes('x')));
    await expect(service.chat('s', 'u')).resolves.toBe('x');
    expect(httpsMock.request).toHaveBeenCalledTimes(3);
  });

  it('400 不重试，抛含状态码的错误', async () => {
    httpsMock = new TransportMock(https, () => errRes(400));
    await expect(service.chat('s', 'u')).rejects.toThrow('DeepSeek LLM request failed: 400');
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
  });

  it('chatJson 解析失败重试耗尽后抛（1+2 次）', async () => {
    httpsMock = new TransportMock(https, () => okRes('不是 JSON'));
    await expect(service.chatJson('s', 'u')).rejects.toThrow('无法解析为 JSON');
    expect(httpsMock.request).toHaveBeenCalledTimes(3);
  });

  it('chatJson 解析失败重试后成功', async () => {
    httpsMock = new TransportMock(https, (i) => (i === 0 ? okRes('不是 JSON') : okRes('{"a":1}')));
    await expect(service.chatJson<{ a: number }>('s', 'u')).resolves.toEqual({ a: 1 });
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  it('chatJson 空 content + reasoning_content：不吞思维链散文，按空内容重试', async () => {
    httpsMock = new TransportMock(https, (i) =>
      i === 0
        ? { status: 200, content: '', reasoningContent: '这是一段思维链散文，不是 JSON' }
        : okRes('{"a":1}'),
    );
    await expect(service.chatJson<{ a: number }>('s', 'u')).resolves.toEqual({ a: 1 });
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  it('chat（散文模式）空 content + reasoning_content 仍回退思维链文本', async () => {
    httpsMock = new TransportMock(https, () => ({
      status: 200,
      content: '',
      reasoningContent: 'fallback prose',
    }));
    await expect(service.chat('s', 'u')).resolves.toBe('fallback prose');
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
  });

  it('chatJson 成功时走 response_format json_object', async () => {
    httpsMock = new TransportMock(https, () => okRes('{"a":1}'));
    await expect(service.chatJson<{ a: number }>('s', 'u')).resolves.toEqual({ a: 1 });
    expect(lastPayload().response_format).toEqual({ type: 'json_object' });
  });

  it('调用方 abort 不重试，直接拒绝（甚至不发请求）', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(service.chat('s', 'u', 0.3, ac.signal)).rejects.toBeTruthy();
    expect(httpsMock.request).toHaveBeenCalledTimes(0);
  });

  it('retries: 0 时 429 只尝试一次', async () => {
    httpsMock = new TransportMock(https, () => errRes(429));
    await expect(
      service.chat('s', 'u', 0.3, undefined, undefined, { retries: 0 }),
    ).rejects.toThrow(/429/);
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
  });

  it('网络错误可重试', async () => {
    httpsMock = new TransportMock(https, (i) => (i === 0 ? NETWORK_ERROR : okRes('recovered')));
    await expect(service.chat('s', 'u')).resolves.toBe('recovered');
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  it('超时重试耗尽后抛 timed out', async () => {
    httpsMock = new TransportMock(https, () => HANG);
    await expect(
      service.chat('s', 'u', 0.3, undefined, undefined, { timeoutMs: 10, retries: 1 }),
    ).rejects.toThrow(/timed out/);
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  /* =====================================================================
     连接建立阶段失败（2026-11-20 生产实录）：B 机容器到 api.deepseek.com 两个
     EdgeOne 节点间歇 ECONNREFUSED——一阵 81 行的长发作 + 数日零星「前两次扑空、
     第三次救回」。连接失败时请求根本没发出（零 token 成本、零副作用），且与
     模型输出质量无关：给独立预算 LLM_CONNECT_RETRIES（默认 4）+ 指数退避，
     不与「坏 JSON / 5xx / 已发出请求超时」抢 LLM_MAX_RETRIES。
     ===================================================================== */
  it('ECONNREFUSED ×4 后成功：连接类失败按独立预算 1+4 次重试（原 1+2 次在第 3 次就放弃）', async () => {
    httpsMock = new TransportMock(https, (i) => (i < 4 ? connectError('ECONNREFUSED') : okRes('recovered')));
    await expect(service.chat('s', 'u')).resolves.toBe('recovered');
    expect(httpsMock.request).toHaveBeenCalledTimes(5);
  });

  it('ECONNREFUSED 持续：1+4 次后放弃，末次错误仍为 network error', async () => {
    httpsMock = new TransportMock(https, () => connectError('ECONNREFUSED'));
    await expect(service.chat('s', 'u')).rejects.toThrow(/network error.*ECONNREFUSED/);
    expect(httpsMock.request).toHaveBeenCalledTimes(5);
  });

  it('非连接阶段网络错误（ECONNRESET：请求可能已发出）维持原预算 1+2 次', async () => {
    httpsMock = new TransportMock(https, () => connectError('ECONNRESET'));
    await expect(service.chat('s', 'u')).rejects.toThrow(/network error/);
    expect(httpsMock.request).toHaveBeenCalledTimes(3);
  });

  it('显式 retries: 1（限制昂贵的模型级重试）不掐连接预算——仍 1+4 次', async () => {
    httpsMock = new TransportMock(https, (i) => (i < 4 ? connectError('ECONNREFUSED') : okRes('recovered')));
    await expect(service.chat('s', 'u', 0.3, undefined, undefined, { retries: 1 })).resolves.toBe('recovered');
    expect(httpsMock.request).toHaveBeenCalledTimes(5);
  });

  it('显式 retries: 0（延迟敏感、明确放弃重试）：连接失败也只试一次', async () => {
    httpsMock = new TransportMock(https, () => connectError('ECONNREFUSED'));
    await expect(service.chat('s', 'u', 0.3, undefined, undefined, { retries: 0 })).rejects.toThrow(/network error/);
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
  });

  it('LLM_CONNECT_RETRIES 可调（=1 → 1+1 次）', async () => {
    service = await makeService({ LLM_CONNECT_RETRIES: '1' });
    httpsMock = new TransportMock(https, () => connectError('ECONNREFUSED'));
    await expect(service.chat('s', 'u')).rejects.toThrow(/network error/);
    expect(httpsMock.request).toHaveBeenCalledTimes(2);
  });

  it('连接类退避 500/1000/2000/4000ms + 抖动：四轮累计 ≈ 8-10s 窗口（秒级抖动可跨越）', async () => {
    const svc = await makeService({ LLM_RETRY_BASE_MS: '500' });
    const delay = (attempt: number) =>
      (svc as unknown as { retryDelay: (err: unknown, attempt: number) => number }).retryDelay(connectError('ECONNREFUSED'), attempt);
    const inRange = (v: number, lo: number, hi: number) => v >= lo && v < hi;
    expect(inRange(delay(1), 500, 1000)).toBe(true);
    expect(inRange(delay(2), 1000, 1500)).toBe(true);
    expect(inRange(delay(3), 2000, 2500)).toBe(true);
    expect(inRange(delay(4), 4000, 4500)).toBe(true);
  });

  /* =====================================================================
     预算截断（推理模型思维链与正文共享 max_tokens，2026-11-05 通用审查实录：
     「询比采购邀请」章节思维链独占 16384 → finish_reason=length、content 空）
     ===================================================================== */
  it('content 空 + finish_reason=length：耗尽重试后抛截断错误，不得误标为 network error', async () => {
    httpsMock = new TransportMock(https, () => truncRes());
    const err: any = await service.chat('s', 'u').catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.message).toContain('max_tokens 截断');
    expect(err.message).not.toContain('network error'); // 2026-11-05 实录：曾被兜底 catch 误包
    expect(err.retryable).toBe(true);
    expect(httpsMock.request).toHaveBeenCalledTimes(3); // 1+2 重试
  });

  it('截断重试升级预算：第 2 发 max_tokens 16384→32768', async () => {
    httpsMock = new TransportMock(https, (i) => (i === 0 ? truncRes() : okRes('{"a":1}')));
    await expect(service.chatJson<{ a: number }>('s', 'u')).resolves.toEqual({ a: 1 });
    expect(httpsMock.calls[0].payload.max_tokens).toBe(16384);
    expect(httpsMock.calls[1].payload.max_tokens).toBe(32768);
  });

  it('chatJson 正文截断（finish_reason=length、content 非空）重试同样升级预算', async () => {
    httpsMock = new TransportMock(
      https,
      (i) => (i === 0 ? { status: 200, content: '{"issues":[', finishReason: 'length' } : okRes('{"issues":[]}')),
    );
    await expect(service.chatJson('s', 'u')).resolves.toEqual({ issues: [] });
    expect(httpsMock.calls[0].payload.max_tokens).toBe(16384);
    expect(httpsMock.calls[1].payload.max_tokens).toBe(32768);
  });

  it('预算升级封顶 65536：多重截断逐级翻倍后不再超顶（2026-11-05 直连探针上限）', async () => {
    httpsMock = new TransportMock(https, () => truncRes());
    await expect(
      service.chat('s', 'u', 0.3, undefined, undefined, { retries: 3 }),
    ).rejects.toThrow('max_tokens 截断');
    const budgets = httpsMock.calls.map((c) => c.payload.max_tokens);
    expect(budgets).toEqual([16384, 32768, 65536, 65536]);
  });

  it('chatMessages 透传多轮 messages，默认 max_tokens=8192', async () => {
    httpsMock = new TransportMock(https, () => okRes('hi'));
    const messages = [
      { role: 'system', content: 's1' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ] as any;
    await expect(
      service.chatMessages(messages, { model: 'deepseek-chat' }),
    ).resolves.toBe('hi');
    const body = lastPayload();
    expect(body.messages).toHaveLength(4);
    expect(body.model).toBe('deepseek-chat');
    expect(body.max_tokens).toBe(8192);
  });

  it('未配置 key：getModel() 为 null，chat 抛 not configured', async () => {
    const noKey = await makeService({ DEEPSEEK_API_KEY: '' });
    expect(noKey.getModel()).toBeNull();
    await expect(noKey.chat('s', 'u')).rejects.toThrow('not configured');
  });

  it('内网 http 端点：经 http 模块发往自定义端口，/v1 前缀保留（P0 内网化回归）', async () => {
    const local = await makeService({ DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080/v1' });
    const httpMock = new TransportMock(http, () => okRes('local-ok'));
    await expect(local.chat('s', 'u')).resolves.toBe('local-ok');
    expect(httpMock.request).toHaveBeenCalledTimes(1);
    expect(httpsMock.request).toHaveBeenCalledTimes(0); // 不许再走 https
    const opts = httpMock.calls[0].opts;
    expect(opts.hostname).toBe('127.0.0.1');
    expect(opts.port).toBe(8080); // 旧实现硬编码 443
    expect(opts.path).toBe('/v1/chat/completions'); // 旧实现构造器剥 /v1 → 404
  });
});

describe('resolveLlmRequestTarget（base URL → 请求目标解析）', () => {
  it('https 云端默认：443 + 根路径（无 /v1 前缀）', () => {
    expect(resolveLlmRequestTarget('https://api.deepseek.com', '/chat/completions')).toEqual({
      secure: true,
      hostname: 'api.deepseek.com',
      port: 443,
      path: '/chat/completions',
    });
  });

  it('https 云端带 /v1 写法：前缀保留（DeepSeek 双挂均兼容）', () => {
    expect(resolveLlmRequestTarget('https://api.deepseek.com/v1', '/chat/completions')).toMatchObject({
      secure: true,
      port: 443,
      path: '/v1/chat/completions',
    });
  });

  it('http 本地端点：http 协议 + 自定义端口 + /v1 前缀（llama-server 形态）', () => {
    expect(resolveLlmRequestTarget('http://10.60.14.20:8080/v1', '/chat/completions')).toEqual({
      secure: false,
      hostname: '10.60.14.20',
      port: 8080,
      path: '/v1/chat/completions',
    });
  });

  it('尾斜杠被归一，不影响路径拼接', () => {
    expect(resolveLlmRequestTarget('http://10.60.14.20:8080/v1/', '/chat/completions').path).toBe(
      '/v1/chat/completions',
    );
  });

  it('无显式端口时按协议默认 80/443，自定义端口原样透传', () => {
    expect(resolveLlmRequestTarget('http://host', '/x').port).toBe(80);
    expect(resolveLlmRequestTarget('https://host:8443/v1', '/x').port).toBe(8443);
  });
});

describe('LlmSemaphore', () => {
  let httpsMock: TransportMock;

  afterEach(() => {
    (https as any).request = origHttpsRequest;
    (http as any).request = origHttpRequest;
  });

  it('并发封顶：4 个任务、上限 2 → 同时在飞 ≤ 2', async () => {
    const service = await makeService({ LLM_MAX_CONCURRENCY: '2' });
    let inFlight = 0;
    let maxInFlight = 0;
    httpsMock = new TransportMock(https, (_i, _payload, req) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        req.respond(okRes('ok'));
      }, 20);
      return HANG;
    });
    const results = await Promise.all([1, 2, 3, 4].map(() => service.chat('s', 'u')));
    expect(results).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('出错必释放，后续调用不死锁', async () => {
    const service = await makeService({ LLM_MAX_CONCURRENCY: '2' });
    httpsMock = new TransportMock(https, (i) => (i < 2 ? errRes(400) : okRes('ok')));
    await expect(service.chat('s', 'u')).rejects.toThrow(/400/);
    await expect(service.chat('s', 'u')).rejects.toThrow(/400/);
    await expect(service.chat('s', 'u')).resolves.toBe('ok');
  });

  it('排队中 abort：拒绝且不占槽位', async () => {
    const service = await makeService({ LLM_MAX_CONCURRENCY: '1' });
    httpsMock = new TransportMock(https, () => HANG);

    const p1 = service.chat('s', 'u'); // 占住唯一槽位
    await new Promise((r) => setImmediate(r));

    const ac = new AbortController();
    const p2 = service.chat('s', 'u', 0.3, ac.signal); // 排队
    await new Promise((r) => setImmediate(r));
    ac.abort();
    await expect(p2).rejects.toBeTruthy();

    httpsMock.calls[0].req.respond(okRes('first'));
    await expect(p1).resolves.toBe('first');
    expect(httpsMock.request).toHaveBeenCalledTimes(1); // p2 从未执行
  });

  it('P1-1：未配置 LLM_MAX_CONCURRENCY 时默认并发上限为 18（支持 6 家并发 AI 评标）', async () => {
    const service = await makeService({});
    httpsMock = new TransportMock(https, () => HANG);

    const pending = Array.from({ length: 20 }, () => service.chat('s', 'u'));
    await new Promise((r) => setImmediate(r));

    // 默认并发 18：20 个请求中恰 18 个已发出，其余 2 个排队
    expect(httpsMock.calls.length).toBe(18);

    // 放行全部请求，确认无死锁
    for (let i = 0; i < 18; i++) httpsMock.calls[i].req.respond(okRes(`r-${i}`));
    await new Promise((r) => setImmediate(r));
    expect(httpsMock.calls.length).toBe(20);
    httpsMock.calls[18].req.respond(okRes('r-18'));
    httpsMock.calls[19].req.respond(okRes('r-19'));
    const out = await Promise.all(pending);
    expect(out).toHaveLength(20);
  });
});

describe('LlmService 用量记账（onUsage）', () => {
  let service: LlmService;
  let httpsMock: TransportMock;

  beforeEach(async () => {
    service = await makeService();
    httpsMock = new TransportMock(https, () => okRes('hello'));
  });
  afterEach(() => {
    (https as any).request = origHttpsRequest;
    (http as any).request = origHttpRequest;
  });

  it('onUsage 在成功调用后回调一次并携带 usage 数字', async () => {
    const seen: LlmUsage[] = [];
    httpsMock = new TransportMock(https, () => ({
      status: 200,
      content: 'x',
      usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 10 },
    }));
    await service.chat('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      promptTokens: 100,
      completionTokens: 5,
      promptCacheHitTokens: 90,
      promptCacheMissTokens: 10,
      model: 'deepseek-v4-pro',
    });
  });

  it('响应缺 usage 时回调零值不抛错', async () => {
    const seen: LlmUsage[] = [];
    await service.chat('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) });
    expect(seen[0]).toMatchObject({ promptTokens: 0, completionTokens: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0 });
  });

  it('HTTP 400 不回调（失败调用没有用量）', async () => {
    const seen: LlmUsage[] = [];
    httpsMock = new TransportMock(https, () => errRes(400));
    await expect(service.chat('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) })).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it('重试多次回调多次：每个 2xx 响应各记一次，由调用方累加', async () => {
    const seen: LlmUsage[] = [];
    // 第 1 次正文不是合法 JSON（解析失败可重试），第 2 次成功
    httpsMock = new TransportMock(https, (i) => ({
      status: 200,
      content: i === 0 ? '这不是 JSON' : '{"ok":true}',
      usage: { prompt_tokens: 10 * (i + 1), completion_tokens: 1 },
    }));
    await expect(service.chatJson('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) })).resolves.toEqual({ ok: true });
    expect(seen.map((u) => u.promptTokens)).toEqual([10, 20]);
  });

  it('截断后升级预算重试：截断那一次也是 2xx，同样回调', async () => {
    const seen: LlmUsage[] = [];
    httpsMock = new TransportMock(https, (i) => (i === 0 ? { ...truncRes(), usage: { prompt_tokens: 7 } } : { ...okRes('{"ok":true}'), usage: { prompt_tokens: 8 } }));
    await expect(service.chatJson('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) })).resolves.toEqual({ ok: true });
    expect(seen.map((u) => u.promptTokens)).toEqual([7, 8]);
  });

  it('model 是本次请求实际发出的模型名（单次覆盖时不是默认模型）', async () => {
    const seen: LlmUsage[] = [];
    await service.chat('s', 'u', 0, undefined, undefined, { model: 'other-model', onUsage: (u) => seen.push(u) });
    expect(httpsMock.calls[0].payload.model).toBe('other-model');
    expect(seen[0].model).toBe('other-model');
  });

  it('chatMessages 同样回调', async () => {
    const seen: LlmUsage[] = [];
    httpsMock = new TransportMock(https, () => ({ ...okRes('hi'), usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    await service.chatMessages([{ role: 'user', content: 'u' }], { onUsage: (u) => seen.push(u) });
    expect(seen).toEqual([
      { promptTokens: 3, completionTokens: 4, promptCacheHitTokens: 0, promptCacheMissTokens: 0, model: 'deepseek-v4-pro' },
    ]);
  });

  it('usage 里有字段不是数字 → 该项按 0 计', async () => {
    const seen: LlmUsage[] = [];
    httpsMock = new TransportMock(https, () => ({ ...okRes('x'), usage: { prompt_tokens: 'abc', completion_tokens: 7, prompt_cache_hit_tokens: null } }));
    await service.chat('s', 'u', 0, undefined, undefined, { onUsage: (u) => seen.push(u) });
    expect(seen[0]).toMatchObject({ promptTokens: 0, completionTokens: 7, promptCacheHitTokens: 0 });
  });

  it('回调自己抛错不影响调用结果（记账是旁路）', async () => {
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(service.chat('s', 'u', 0, undefined, undefined, { onUsage: () => { throw new Error('记账出错了'); } })).resolves.toBe('hello');
    expect(warn).toHaveBeenCalled();
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('LlmService 错误类型', () => {
  let service: LlmService;
  let httpsMock: TransportMock;

  beforeEach(async () => {
    service = await makeService();
    httpsMock = new TransportMock(https, () => okRes('hello'));
  });
  afterEach(() => {
    (https as any).request = origHttpsRequest;
    (http as any).request = origHttpRequest;
  });

  it('HTTP 失败带上游状态码，对外仍是 503 的 ServiceUnavailableException', () => {
    const e = new LlmHttpError(402, 'body');
    expect([e.upstreamStatus, e.kind, e.retryable, e.getStatus(), e instanceof ServiceUnavailableException]).toEqual([
      402,
      'http',
      false,
      503,
      true,
    ]);
    expect(e).toBeInstanceOf(LlmServiceError);
  });

  it('HTTP 失败仍带重试信息（429/5xx 可重试、Retry-After）', () => {
    const busy = new LlmHttpError(429, 'body', 1500);
    expect([busy.retryable, busy.retryAfterMs, busy.upstreamStatus]).toEqual([true, 1500, 429]);
    expect(new LlmHttpError(500, 'body').retryable).toBe(true);
    expect(new LlmHttpError(404, 'body').retryable).toBe(false);
  });

  it('未配置 → LlmServiceError（kind=not_configured）', async () => {
    const noKey = await makeService({ DEEPSEEK_API_KEY: '' });
    await expect(noKey.chat('s', 'u')).rejects.toMatchObject({ kind: 'not_configured' });
    await expect(noKey.chatJson('s', 'u')).rejects.toMatchObject({ kind: 'not_configured' });
  });

  it('超时 → LlmServiceError（kind=unavailable），可重试标记保留', async () => {
    httpsMock = new TransportMock(https, () => HANG);
    await expect(service.chat('s', 'u', 0, undefined, undefined, { timeoutMs: 10, retries: 0 })).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
    });
    expect(httpsMock.request).toHaveBeenCalledTimes(1);
  });

  it('网络层失败 → LlmServiceError（kind=unavailable），可重试标记与连接阶段标记保留', async () => {
    httpsMock = new TransportMock(https, () => connectError('ECONNREFUSED'));
    await expect(service.chat('s', 'u', 0, undefined, undefined, { retries: 0 })).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
      connectCode: 'ECONNREFUSED',
    });
  });

  it('空内容、结果不是合法 JSON → LlmServiceError（kind=unavailable），可重试标记保留', async () => {
    httpsMock = new TransportMock(https, () => okRes('   '));
    await expect(service.chatJson('s', 'u', 0, undefined, undefined, { retries: 0 })).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
    });
    httpsMock = new TransportMock(https, () => okRes('这不是 JSON'));
    await expect(service.chatJson('s', 'u', 0, undefined, undefined, { retries: 0 })).rejects.toMatchObject({
      kind: 'unavailable',
      retryable: true,
    });
  });

  it('输出截断 → LlmTruncationError（kind=truncated）', () => {
    expect(new LlmTruncationError('x')).toMatchObject({ kind: 'truncated', retryable: true });
    expect(new LlmTruncationError('x')).toBeInstanceOf(LlmServiceError);
    expect(new LlmServiceError('x').kind).toBe('unavailable');
  });

  it('传输里抛出的截断错误带 kind=truncated', async () => {
    httpsMock = new TransportMock(https, () => truncRes());
    await expect(service.chat('s', 'u', 0, undefined, undefined, { retries: 0 })).rejects.toMatchObject({ kind: 'truncated' });
    httpsMock = new TransportMock(https, () => ({ ...okRes('{"a":'), finishReason: 'length' }));
    await expect(service.chatJson('s', 'u', 0, undefined, undefined, { retries: 0 })).rejects.toMatchObject({ kind: 'truncated' });
  });
});
