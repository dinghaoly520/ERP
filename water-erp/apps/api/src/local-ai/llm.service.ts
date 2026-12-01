import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as http from 'http';
import * as https from 'https';
import { ConfigService } from '@nestjs/config';
import { stripMojibake, stripMojibakeDeep } from '../common/text-clean.util';

/**
 * LlmService（DeepSeek-only 精简版）—— 全系统 LLM 调用唯一入口
 *
 * 移植自 procurement apps/api/src/local-ai/llm.service.ts，按 v4.1 方案 8.1 精简；
 * 2026-07 生产加固：
 *  - 收口全部直连 fetch 调用点（announcement-ai / supplier-selection-ai / ai.service.dashboardSummary / assistant DeepSeekProvider）
 *  - 新增 `LlmCallOptions`（model/maxTokens/timeoutMs/retries）—— 位置签名向后兼容
 *  - 新增 `chatMessages()` 多轮对话 API（assistant 用）
 *  - 429/5xx/网络/超时/空内容/截断/JSON 解析失败自动重试（LLM_MAX_RETRIES，指数退避，遵守 Retry-After≤8s；解析失败重试系 2026-10-10 增）；截断类重试升级 max_tokens（2026-11-05 增，封顶 65536）；调用方 abort 不重试
 *  - 进程内并发信号量（LLM_MAX_CONCURRENCY）：突发并发排队而非打爆上游配额
 */

interface DeepSeekConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

/** 一次模型调用的用量（token）：随每个 2xx 响应经 onUsage 回调一次 */
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  /** 本次请求实际发出的模型名（不是响应里的字段） */
  model: string | null;
}

export interface LlmCallOptions {
  /** 本次调用模型覆盖（默认 env DEEPSEEK_MODEL）——供 flash/chat 等不同档位的调用点使用 */
  model?: string;
  /** 默认 chat/chatJson 16384、chatMessages 8192；截断（finish_reason=length）重试自动翻倍，
   *  封顶 LlmService.MAX_TOKENS_CEILING=65536（2026-11-05 探针验证；升顶须与 timeoutMs 成对） */
  maxTokens?: number;
  /** 默认 180_000 ms */
  timeoutMs?: number;
  /** 覆盖 env LLM_MAX_RETRIES（模型级重试预算：坏 JSON/截断/429/5xx/已发出请求的失败）。
   *  连接建立阶段失败（ECONNREFUSED 等，请求未发出）另走 LLM_CONNECT_RETRIES 预算，
   *  仅 retries: 0（延迟敏感、明确放弃重试）连连接预算一并关闭——见 withRetry。 */
  retries?: number;
  /** 用量记账：每收到一个 HTTP 2xx 响应回调一次（重试多次回调多次，调用方自行累加）；
   *  响应体没有 usage 时也回调（四项为 0）；非 2xx 不回调。回调抛错不影响调用本身。 */
  onUsage?: (usage: LlmUsage) => void;
}

/** 模型服务出错的类别：失败原因按它归类，不看报错文字 */
export type LlmErrorKind = 'http' | 'truncated' | 'not_configured' | 'unavailable';

/**
 * 模型服务出错基类（2026-11-30）：对外仍是 503 的 ServiceUnavailableException——
 * 存量按 `instanceof ServiceUnavailableException` 判断的调用点不受影响；
 * 多带一个 kind，供调用方按类型写「失败原因」，不必去解析报错文字。
 * retryable / connectCode 仍由抛出点按需赋值（做法不变）。
 */
export class LlmServiceError extends ServiceUnavailableException {
  constructor(
    message: string,
    readonly kind: LlmErrorKind = 'unavailable',
  ) {
    super(message);
  }
}

/** HTTP 失败：429/5xx 可重试，携带上游状态码与 Retry-After（毫秒，已解析） */
export class LlmHttpError extends LlmServiceError {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  /** 上游 HTTP 状态码（402 余额不足、400 请求被拒、429/5xx 繁忙） */
  readonly upstreamStatus: number;
  constructor(status: number, body: string, retryAfterMs?: number) {
    super(
      `DeepSeek LLM request failed: ${status} ${body.slice(0, 200)}`,
      'http',
    );
    this.retryable = status === 429 || status >= 500;
    this.retryAfterMs = retryAfterMs;
    this.upstreamStatus = status;
  }
}

/**
 * 预算截断（finish_reason=length）：可重试；重试外壳升级 max_tokens 后重发。
 * 类型化标记（2026-11-05）：requestOnce 的网络兜底 catch 曾把本类误包成
 * "DeepSeek LLM network error" 前缀（截断≠网络故障，排障误导）——现按类型透传。
 */
export class LlmTruncationError extends LlmServiceError {
  readonly retryable = true;

  constructor(message: string) {
    super(message, 'truncated');
  }
}

/** 请求目标：base URL + API 路径解析出的协议/主机/端口/路径 */
export interface LlmRequestTarget {
  secure: boolean;
  hostname: string;
  port: number;
  path: string;
}

/**
 * base URL → 实际请求目标解析（纯函数，P0 内网化 2026-10-30）。
 * 旧实现按 DeepSeek 云定制：https.request + 硬编码 port 443 + 构造器剥 /v1——
 * 本地 OpenAI 兼容端点（llama-server 等，http + 自定义端口 + /v1 前缀）三者皆撞。
 * 现按 URL 本身取协议/端口并保留 /v1（云端有无 /v1 均兼容：DeepSeek 双挂）。
 */
export function resolveLlmRequestTarget(
  baseUrl: string,
  apiPath: string,
): LlmRequestTarget {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${apiPath}`);
  const secure = url.protocol === 'https:';
  return {
    secure,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : secure ? 443 : 80,
    path: url.pathname + url.search,
  };
}

function intEnv(
  config: ConfigService,
  name: string,
  fallback: number,
  min = 0,
): number {
  const v = Number(config.get<string>(name));
  return Number.isInteger(v) && v >= min ? v : fallback;
}

/**
 * 连接建立阶段失败的系统错误码（2026-11-20）：请求根本没发出去——零 token 成本、
 * 零副作用、与模型输出质量无关，故单列重试预算（LlmService.retryBudget）。
 * ECONNRESET/socket hang up 不在内：请求可能已发出（服务端可能已计费），维持模型级预算。
 */
const CONNECT_PHASE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** 响应体里 usage 的四个 token 计数；没有 usage 对象时为 null */
interface RawLlmUsage {
  promptTokens: number;
  completionTokens: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
}

/** 取响应体顶层的 usage：不是对象 → null；各项不是非负有限数 → 0 */
function readLlmUsage(body: unknown): RawLlmUsage | null {
  const usage = (body as { usage?: unknown } | null)?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const count = (key: string): number => {
    const v = (usage as Record<string, unknown>)[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  };
  return {
    promptTokens: count('prompt_tokens'),
    completionTokens: count('completion_tokens'),
    promptCacheHitTokens: count('prompt_cache_hit_tokens'),
    promptCacheMissTokens: count('prompt_cache_miss_tokens'),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}

/** FIFO 并发信号量：abort 感知、出错必释放 */
export class LlmSemaphore {
  private active = 0;
  private warnedHighWater = false;
  private readonly queue: Array<{
    resolve: (release: () => void) => void;
    reject: (err: unknown) => void;
  }> = [];

  constructor(
    private readonly max: number,
    private readonly onHighWater?: () => void,
  ) {}

  get pending(): number {
    return this.queue.length;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(this.makeRelease());
    }
    if (this.queue.length > 20 && !this.warnedHighWater) {
      this.warnedHighWater = true;
      this.onHighWater?.();
    }
    return new Promise<() => void>((resolve, reject) => {
      const item = { resolve, reject };
      this.queue.push(item);
      signal?.addEventListener(
        'abort',
        () => {
          const i = this.queue.indexOf(item);
          if (i >= 0) {
            this.queue.splice(i, 1);
            reject(signal.reason ?? new Error('aborted while queued'));
          }
        },
        { once: true },
      );
    });
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next) next.resolve(this.makeRelease());
      else this.active--;
    };
  }
}

@Injectable()
export class LlmService {
  /**
   * 截断升级预算封顶：2026-11-05 直连探针（max_tokens=65536 → HTTP 200）已验证；
   * API 硬上限 393216（400 错误信息自报区间 [1,393216]），但预算越大生成墙钟越长，
   * 再高会被默认 180s 超时先掐掉——升顶须与 timeoutMs 成对提，勿单方面调高。
   */
  static readonly MAX_TOKENS_CEILING = 65_536;

  private readonly logger = new Logger(LlmService.name);
  private readonly deepseek: DeepSeekConfig | null;
  private readonly maxRetries: number;
  /** 连接建立阶段失败（请求未发出）的独立重试预算，见 CONNECT_PHASE_CODES */
  private readonly connectRetries: number;
  private readonly retryBaseMs: number;
  private readonly retryAfterCapMs = 8_000;
  private readonly semaphore: LlmSemaphore;

  constructor(private readonly config: ConfigService) {
    const apiKey = config.get<string>('DEEPSEEK_API_KEY');
    const rawBaseUrl = apiKey
      ? config.get<string>(
          'DEEPSEEK_BASE_URL',
          config.get<string>('DEEPSEEK_API_URL', 'https://api.deepseek.com'),
        )
      : '';
    this.deepseek = apiKey
      ? {
          // 原样保留（含 /v1 前缀）：协议/端口/路径统一由 resolveLlmRequestTarget 按 URL 解析
          baseUrl: rawBaseUrl,
          // ★ v4.1：原 procurement 硬编码 'deepseek-v4-pro'，改为 env 驱动（.env DEEPSEEK_MODEL）
          model: config.get<string>('DEEPSEEK_MODEL', 'deepseek-v4-pro'),
          apiKey,
        }
      : null;
    this.maxRetries = intEnv(config, 'LLM_MAX_RETRIES', 2);
    this.connectRetries = intEnv(config, 'LLM_CONNECT_RETRIES', 4, 0);
    this.retryBaseMs = Math.max(1, intEnv(config, 'LLM_RETRY_BASE_MS', 500, 1));
    this.semaphore = new LlmSemaphore(
      Math.max(1, intEnv(config, 'LLM_MAX_CONCURRENCY', 10, 1)),
      () =>
        this.logger.warn(
          `LLM 并发排队超过 20（LLM_MAX_CONCURRENCY=${Math.max(
            1,
            intEnv(config, 'LLM_MAX_CONCURRENCY', 10, 1),
          )}）——上游可能过载或配额不足`,
        ),
    );
  }

  private getPrimary(): DeepSeekConfig {
    if (!this.deepseek) {
      throw new LlmServiceError(
        'DeepSeek LLM not configured. Set DEEPSEEK_API_KEY in .env',
        'not_configured',
      );
    }
    return this.deepseek;
  }

  /** P0-D：暴露当前模型名（供 aiProvenance 快照；未配置返回 null，不抛错） */
  getModel(): string | null {
    return this.deepseek?.model ?? null;
  }

  async chat(
    systemPrompt: string,
    userPrompt: string,
    temperature = 0.3,
    signal?: AbortSignal,
    seed?: number,
    options?: LlmCallOptions,
  ): Promise<string> {
    this.getPrimary();
    const r = await this.withBudgetEscalation(
      (maxTokens) =>
        this.requestOnce({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature,
          maxTokens,
          timeoutMs: options?.timeoutMs ?? 180_000,
          model: options?.model,
          seed,
          signal,
          onUsage: options?.onUsage,
        }),
      options?.maxTokens ?? 16384,
      options,
      signal,
    );
    // 出口剔除 U+FFFD：多字节字符传输损坏的替换符绝不让它流入业务字段/公告
    // （全系统 LLM 文本唯一漏斗，2026-10-15 公告乱码实录的根修）
    return stripMojibake(r.content);
  }

  async chatJson<T>(
    systemPrompt: string,
    userPrompt: string,
    temperature = 0,
    signal?: AbortSignal,
    seed?: number,
    options?: LlmCallOptions,
  ): Promise<T> {
    this.getPrimary();
    // DeepSeek 官方 JSON mode（api-docs.deepseek.com/guides/json_mode）：
    //  - response_format {'type':'json_object'} + prompt 含 "json" 词 + 格式示例
    //  - 明示禁止 Markdown 代码围栏（v4 系模型偶发包裹围栏/空内容，官方已知问题）
    //  - 空 content / finish_reason=length 截断 → 抛 retryable 错误走重试（截断类升级预算）
    const parsed = await this.withBudgetEscalation(
      (maxTokens) =>
        this.requestOnce({
          messages: [
            {
              role: 'system',
              content:
                systemPrompt +
                '\n\n请以 JSON 格式输出。Return only valid JSON, no Markdown fences, no extra text.',
            },
            { role: 'user', content: userPrompt },
          ],
          temperature,
          maxTokens,
          timeoutMs: options?.timeoutMs ?? 180_000,
          model: options?.model,
          seed,
          signal,
          responseFormat: { type: 'json_object' },
          onUsage: options?.onUsage,
        }).then((r) => {
          // 官方已知问题：JSON 输出偶发空 content → 可重试
          if (!r.content.trim()) {
            const e = new LlmServiceError(
              'AI 服务返回空内容，请稍后重试',
            ) as LlmServiceError & { retryable: boolean };
            e.retryable = true;
            throw e;
          }
          // 截断检测：finish_reason=length → JSON 必不完整，重试（升级预算）
          if (r.finishReason === 'length') {
            throw new LlmTruncationError(
              'AI 服务返回的内容不完整，请稍后重试',
            );
          }
          return r.content;
        }).then((content) => {
          // 解析失败可重试（2026-10-10 实录：模型偶发输出非法 JSON，阶段合规审查
          // 自动加载场景直接 503 到用户面前）——预算与传输错误同池（LLM_MAX_RETRIES
          // 默认 2，最坏 1+2 次有界），系统性坏提示词不会无限烧钱
          try {
            return this.parseJson<T>(content);
          } catch (err) {
            (err as { retryable?: boolean }).retryable = true;
            throw err;
          }
        }),
      options?.maxTokens ?? 16384,
      options,
      signal,
    );
    // 同 chat()：JSON 值内字符串递归剔除替换符（供字段自动填充等结构化消费方）
    return stripMojibakeDeep(parsed);
  }

  /** 多轮对话（assistant 等需要完整 messages 历史的场景） */
  async chatMessages(
    messages: ChatMessage[],
    options?: LlmCallOptions & {
      temperature?: number;
      signal?: AbortSignal;
      seed?: number;
    },
  ): Promise<string> {
    this.getPrimary();
    const r = await this.withBudgetEscalation(
      (maxTokens) =>
        this.requestOnce({
          messages,
          temperature: options?.temperature ?? 0.7,
          maxTokens,
          timeoutMs: options?.timeoutMs ?? 180_000,
          model: options?.model,
          seed: options?.seed,
          signal: options?.signal,
          onUsage: options?.onUsage,
        }),
      options?.maxTokens ?? 8192,
      options,
      options?.signal,
    );
    return stripMojibake(r.content);
  }

  /** 重试外壳：仅 retryable 错误重试；调用方 abort 立即放弃 */
  private async withRetry<T>(
    fn: () => Promise<T>,
    options: LlmCallOptions | undefined,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.semaphore.run(fn, callerSignal);
      } catch (err) {
        const retryable = (err as { retryable?: boolean })?.retryable === true;
        const retries = this.retryBudget(err, options);
        if (!retryable || attempt >= retries || callerSignal?.aborted) {
          throw err;
        }
        attempt++;
        const delay = this.retryDelay(err, attempt);
        this.logger.warn(
          `LLM 第 ${attempt}/${retries + 1} 次尝试失败（${String(
            (err as Error)?.message,
          ).slice(0, 120)}），${Math.round(delay)}ms 后重试`,
        );
        await sleep(delay, callerSignal);
      }
    }
  }

  /**
   * 本轮错误适用的重试预算（2026-11-20 生产实录：B 机容器到 api.deepseek.com 的两个
   * EdgeOne 节点间歇 ECONNREFUSED——一阵 81 行的长发作 + 数日零星「前两次扑空、第三次
   * 救回」，而原 1+2 次退避窗口仅约 3s）。连接建立阶段失败另走独立预算 connectRetries
   * + 指数退避（500/1000/2000/4000ms，累计 ≈8-10s），不与模型级预算互相挤占。
   * 调用方显式 retries ≥1 限制的是昂贵的模型级重试，不因此掐掉连接预算；
   * retries: 0（延迟敏感、明确放弃重试）连接预算一并关闭。
   */
  private retryBudget(err: unknown, options?: LlmCallOptions | undefined): number {
    const explicit = options?.retries;
    if ((err as { connectCode?: string })?.connectCode) {
      return explicit === 0 ? 0 : Math.max(explicit ?? 0, this.connectRetries);
    }
    return explicit ?? this.maxRetries;
  }

  /**
   * 截断预算升级重试外壳（2026-11-05）：推理模型思维链与正文共享 max_tokens，
   * 预算耗尽时同参数重放在低温下近似确定性（通用审查实录：temp=0 三发全截断），
   * 重试价值低——截断类错误重试前将 max_tokens 翻倍，给思维链留增长空间。
   * 封顶 MAX_TOKENS_CEILING=65536（2026-11-05 直连探针验证；升顶须与 timeoutMs 成对提，见常量注）。
   */
  private withBudgetEscalation<T>(
    buildCall: (maxTokens: number) => Promise<T>,
    baseMaxTokens: number,
    options: LlmCallOptions | undefined,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    let maxTokens = baseMaxTokens;
    return this.withRetry(
      async () => {
        try {
          return await buildCall(maxTokens);
        } catch (err) {
          if (
            err instanceof LlmTruncationError &&
            maxTokens < LlmService.MAX_TOKENS_CEILING
          ) {
            maxTokens = Math.min(maxTokens * 2, LlmService.MAX_TOKENS_CEILING);
            this.logger.warn(
              `LLM 预算截断，重试预算升至 max_tokens=${maxTokens}`,
            );
          }
          throw err;
        }
      },
      options,
      callerSignal,
    );
  }

  private retryDelay(err: unknown, attempt: number): number {
    const retryAfter = (err as LlmHttpError)?.retryAfterMs;
    if (retryAfter != null) {
      return Math.min(retryAfter, this.retryAfterCapMs);
    }
    // 指数退避 500/1000/2000ms + 抖动
    return this.retryBaseMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseMs;
  }

  /** 使用 Node 原生 http(s) 模块直连（绕过 undici IPv6 超时问题）；协议/端口按 URL 解析（P0 内网化） */
  private deepseekRequest(
    baseUrl: string,
    apiKey: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    status: number;
    content: string;
    reasoningContent: string;
    finishReason: string | null;
    errorText: string;
    retryAfter: string | null;
    usage: RawLlmUsage | null;
  }> {
    return new Promise((resolve, reject) => {
      const target = resolveLlmRequestTarget(baseUrl, '/chat/completions');
      const payload = JSON.stringify(body);
      const req = (target.secure ? https : http).request({
        hostname: target.hostname,
        port: target.port,
        path: target.path,
        method: 'POST',
        family: 4, // 强制 IPv4，绕过 undici/IPv6 DNS 超时
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 0, // 由外部 AbortController 控制超时
      }, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => {
          let content = '';
          let reasoningContent = '';
          let finishReason: string | null = null;
          let usage: RawLlmUsage | null = null;
          try {
            const parsed = JSON.parse(data);
            const msg = parsed.choices?.[0]?.message;
            content = msg?.content ?? '';
            reasoningContent = msg?.reasoning_content ?? '';
            finishReason = parsed.choices?.[0]?.finish_reason ?? null;
            usage = readLlmUsage(parsed);
          } catch {
            // 非 JSON 响应体：content 留空，由上层按错误处理
          }
          resolve({
            ok: res.statusCode != null && res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            content,
            reasoningContent,
            finishReason,
            errorText: data,
            retryAfter: res.headers['retry-after'] ?? null,
            usage,
          });
        });
      });
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' && signal?.aborted) return;
        reject(err);
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
      if (signal) {
        // abort 后必须 settle 本 Promise：仅 destroy() 会触发 ECONNRESET，被下方 error
        // 处理分支静默吞掉（signal.aborted 时 return），timeout/调用方取消两条路径将永久挂起
        const abortError = () => {
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          return e;
        };
        signal.addEventListener('abort', () => { req.destroy(); reject(abortError()); }, { once: true });
        if (signal.aborted) { req.destroy(); reject(abortError()); return; }
      }
      req.write(payload);
      req.end();
    });
  }

  /** 单次 HTTP 请求（无重试）；超时/网络错误标记 retryable，调用方 abort 原样上抛 */
  private async requestOnce(p: {
    messages: ChatMessage[];
    temperature: number;
    maxTokens: number;
    timeoutMs: number;
    model?: string;
    seed?: number;
    signal?: AbortSignal;
    responseFormat?: { type: 'json_object' };
    onUsage?: (usage: LlmUsage) => void;
  }): Promise<{ content: string; finishReason: string | null }> {
    const provider = this.getPrimary();
    // 调用方已取消：快速失败，不发起请求
    if (p.signal?.aborted) {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      throw e;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, p.timeoutMs);
    const onCallerAbort = () => controller.abort();
    p.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const response = await this.deepseekRequest(provider.baseUrl, provider.apiKey, {
        model: p.model ?? provider.model,
        temperature: p.temperature,
        max_tokens: p.maxTokens,
        ...(p.responseFormat ? { response_format: p.responseFormat } : {}),
        ...(p.seed != null ? { seed: p.seed } : {}),
        messages: p.messages,
      }, controller.signal);

      if (!response.ok) {
        throw new LlmHttpError(
          response.status,
          response.errorText,
          response.status === 429 || response.status >= 500
            ? parseRetryAfter(response.retryAfter)
            : undefined,
        );
      }

      // 用量记账：2xx 校验通过之后回调，此后不论正文是否完整都会记上这一次的花费。
      // 记账是旁路——回调自己出错只记日志，不影响本次调用，也不触发重试。
      if (p.onUsage) {
        try {
          p.onUsage({
            promptTokens: response.usage?.promptTokens ?? 0,
            completionTokens: response.usage?.completionTokens ?? 0,
            promptCacheHitTokens: response.usage?.promptCacheHitTokens ?? 0,
            promptCacheMissTokens: response.usage?.promptCacheMissTokens ?? 0,
            model: p.model ?? provider.model,
          });
        } catch (err) {
          this.logger.warn(
            `onUsage 回调出错（不影响本次调用）：${String((err as Error)?.message ?? err).slice(0, 200)}`,
          );
        }
      }

      // 推理型模型预算截断（2026-09-11）：思维链与正文共享 max_tokens——reasoning 波动超预算时
      // finish_reason=length 且 content 为空。此时回退 reasoning_content 只会拿到思维链文本
      // （上层摘要场景即此前「指令复述」入库的来源），正确处置是视为可重试：重试常能赶上
      // 较短思维链产出完整正文；2026-11-05 起重试外壳还会升级预算（withBudgetEscalation）。
      if (!response.content.trim() && response.finishReason === 'length') {
        throw new LlmTruncationError(
          'LLM 输出被 max_tokens 截断（思维链耗尽预算，content 为空），将重试',
        );
      }

      // 思考模式兜底：content 为空但 reasoning_content 有内容时取后者（官方文档：
      // 思考模式下仅读 message.content；偶发空 content 属已知问题）。
      // json_object 模式不兜底（2026-10-10）：思维链是散文，喂给 parseJson 必败——
      // 放行空 content 由 chatJson 的空内容 retryable 分支重试重新生成
      if (
        !response.content.trim() &&
        response.reasoningContent.trim() &&
        !p.responseFormat
      ) {
        this.logger.warn(
          'LLM message.content 为空，回退使用 reasoning_content（思考模式）',
        );
        return { content: response.reasoningContent, finishReason: response.finishReason };
      }

      return { content: response.content, finishReason: response.finishReason };
    } catch (err) {
      if (err instanceof LlmHttpError) throw err;
      // 预算截断已带准确文案：原样上抛，勿再套网络错误前缀（2026-11-05 误标实录）
      if (err instanceof LlmTruncationError) throw err;
      // 调用方主动取消：原样上抛（不重试）
      if (p.signal?.aborted) throw err;
      if (timedOut || (err as Error)?.name === 'AbortError') {
        const e = new LlmServiceError(
          `DeepSeek LLM request timed out after ${p.timeoutMs}ms`,
        ) as LlmServiceError & { retryable: boolean };
        e.retryable = true;
        throw e;
      }
      // 网络层失败（fetch failed 等）
      const e = new LlmServiceError(
        `DeepSeek LLM network error: ${String((err as Error)?.message ?? err).slice(0, 200)}`,
      ) as LlmServiceError & { retryable: boolean; connectCode?: string };
      e.retryable = true;
      // 连接建立阶段失败打标（请求未发出）——withRetry 据此切到独立重试预算
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code && CONNECT_PHASE_CODES.has(code)) e.connectCode = code;
      throw e;
    } finally {
      clearTimeout(timeout);
      p.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private parseJson<T>(content: string): T {
    let cleaned = content.trim();
    // 围栏剥离：容忍模型在任意位置包裹 ```json ... ``` 或 ``` ... ```
    cleaned = cleaned.replace(/```(?:json)?/g, '`').replace(/`/g, '').trim();
    if (!cleaned) {
      this.logger.warn('JSON parse failed: content is empty');
      throw new LlmServiceError(
        'LLM 返回内容为空，无法解析为 JSON，请重试或检查模型配置',
      );
    }
    try {
      return JSON.parse(cleaned) as T;
    } catch {
      // 兜底：截取首 '{' 到末 '}'（容忍前后夹杂说明文字）
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const slice = cleaned.slice(start, end + 1);
        try {
          this.logger.warn('JSON 解析失败后按首{尾}截取成功（模型输出夹杂额外文本）');
          return JSON.parse(slice) as T;
        } catch {
          /* 继续走统一报错 */
        }
      }
      this.logger.warn(
        `JSON parse failed, raw content (first 500): ${cleaned.slice(0, 500)}`,
      );
      this.logger.error(
        `JSON parse failed for content: ${cleaned.slice(0, 200)}...`,
      );
      throw new LlmServiceError(
        'LLM 返回内容无法解析为 JSON 格式，请重试或检查模型配置',
      );
    }
  }
}
