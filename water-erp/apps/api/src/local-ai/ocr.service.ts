import {
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { createHash } from 'crypto';

export interface OcrPageResult {
  page: number;
  text: string;
  /** 本页最终文本的识别来源（文字层页、空白页没有） */
  engine?: 'deepseek' | 'local';
  /** 走过难页补救的页：最后起作用的那一步（如 upright/strips/strips_red/trim/local_multipass） */
  remediation?: string;
  /** 需要请人对照原件核对的页（strips_red/trim/local_multipass） */
  attention?: boolean;
}

export interface OcrResult {
  text: string;
  pageCount: number;
  processedPages: number;
  pages?: OcrPageResult[];
  /** 响应顶层 engine（Task 3 服务端契约）：'deepseek'=至少一页的最终文本来自在线（R-24，混合批也算）；
   *  缺字段（旧版服务）按 'local' 落桶。仅 PDF 路径有意义。 */
  engine?: 'deepseek' | 'local';
}

function normalizeOcrPage(raw: any, pageOverride?: number): OcrPageResult {
  const out: OcrPageResult = {
    page: pageOverride ?? raw.page,
    text: typeof raw.text === 'string' ? raw.text : '',
  };
  if (raw.engine === 'deepseek' || raw.engine === 'local') {
    out.engine = raw.engine;
  }
  if (typeof raw.remediation === 'string' && raw.remediation.length > 0) {
    out.remediation = raw.remediation;
  }
  if (raw.attention === true) {
    out.attention = true;
  }
  return out;
}

/** OCR 服务 /health 的在线档位段（Task 3 服务端契约；旧版服务无此段） */
export type OcrOnlineMode = {
  enabled: boolean;
  level: 'full' | 'degraded' | 'local';
  concurrency: number;
};

/**
 * 页数不截断哨兵（2026-11-05 用户裁定：文件有多少页就处理多少页）。
 * 值仅作实际上限保护（防手滑传入病态值），远超任何真实文档页数；
 * 服务端 max_pages=0 是「零 OCR 页数探测」专用语义，与此无关。
 */
export const OCR_UNLIMITED_PAGES = 1_000_000;

/** 服务端模式探测**失败**结果的缓存上限（毫秒）：只短缓存，尽快重探。实际时长 = min(本值, OCR_MODE_PROBE_TTL_MS)；
 *  探测成功的缓存时长不受它影响。常量、不设 env 旋钮。 */
const MODE_PROBE_FAILURE_TTL_MS = 5_000;

function toBlobPart(buffer: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer);
}

/** 整文件上传体的惰性构造器（R-33）：第一次真要发请求时才建，之后每次返回同一个 Blob */
type UploadBlobFactory = () => Blob;

/** 批量路径的整文件上传体（R-33，2026-11-30 评审 Important #1）：整次计算只建一个，页数探测与各批复用。
 *  惰性——全部命中缓存、一个请求都不发时不建。
 *  依据：toBlobPart 的 new Uint8Array(buffer) 整份拷贝一次、new Blob([...]) 再拷一次；此前每个在飞
 *  批次各建一个，池 12 时仅此一项常驻就是文件大小的 12 倍（500 MB 上传上限 → 约 6 GB）。
 *  复用是安全的：Node 的 FormData.append(name, blob, filename) 只给 Blob 另包新的 File（引用同一份数据，
 *  不拷贝），同一个 Blob 可以放进多个请求。
 *  共用只省掉每个在飞批次自己那一份，不是全部：fetch 自身还会给每个未应答的请求保留一份完整请求体
 *  （2026-12-01 实测，Node v24.16.0），所以真正的上限是下方的在飞请求体字节预算。 */
function lazyUploadBlob(buffer: Buffer): UploadBlobFactory {
  let blob: Blob | null = null;
  return () => {
    if (!blob) {
      blob = new Blob([toBlobPart(buffer)]);
    }
    return blob;
  };
}

export interface OcrRequestOptions {
  engine?: 'local';
  /** 来源功能标签——取 OCR_SOURCES 里的值；只进识别服务日志，不进缓存键 */
  source?: string;
  /** 文档显示名（识别服务日志用）；缺省时识别服务显示上传文件名 */
  docName?: string;
}

export type OcrLogLabel = Pick<OcrRequestOptions, 'source' | 'docName'>;

function ocrLogTag(label?: OcrLogLabel): string {
  const parts: string[] = [];
  if (label?.source) parts.push(`[${label.source}]`);
  if (label?.docName) parts.push(label.docName);
  return parts.length > 0 ? `${parts.join(' ')} ` : '';
}

@Injectable()
export class OcrService {
  private readonly baseUrls: string[];
  private rrIndex = 0;
  private readonly logger = new Logger(OcrService.name);

  // ── 消费端 OCR 旋钮（2026-11-06 用户裁定推翻 11-05 零配置面，回归 env 装配）──
  // 9+5 项全带默认=原常量值，env 缺省时零行为变化；非法值回落默认并 warn 一次。
  // 单副本 OCR 服务有 2 个并行 worker，每批 40 页 = 每 worker 20 页；
  // OCR_SERVICE_URL 配逗号多副本时，各批再 round-robin 分发到不同副本（见 nextBaseUrl）
  // 2026-11-30 在线 OCR 分档：OCR_BATCH_PAGES 语义=本机档批页数；在线档走 OCR_ONLINE_* 四项
  private readonly batchPages: number;
  private readonly batchTimeoutMs: number;
  private readonly imageTimeoutMs: number;
  private readonly batchRetries: number;
  private readonly retryDelayMs: number;
  private readonly largeFileMb: number;
  // 结果缓存：内容哈希键，rerun/重试零重复计算；故障不阻断 OCR（仅随 Redis 缺席禁用）
  private readonly cacheEnabled: boolean;
  private readonly cacheTtlSeconds: number;
  private readonly cacheMaxEntryBytes: number;
  // 在线档旋钮（2026-11-30）：批页数/批并发上限/单批超时（R-22：在线读超时 240s+本机回落 ≈665s 必超 300s）
  private readonly onlineBatchPages: number;
  private readonly onlineBatchConcurrency: number;
  private readonly onlineBatchTimeoutMs: number;
  private readonly modeProbeTtlMs: number;
  // 在飞请求体字节预算（R-33）：在线档批量路径同一时刻已发出、未落定的整文件请求体总字节上限
  private readonly onlineMaxInflightBytes: number;
  // 本机档跨文档进程内并发上限（2026-12-13 P1-1）：6 路并发 AI 评标降级到本机 OCR 时防止把 2-worker CPU 服务打超时
  private readonly localMaxConcurrency: number;
  private localActive = 0;
  private readonly localWaiters: Array<() => void> = [];

  constructor(
    private config: ConfigService,
    // @Global RedisModule 的 token；worker 进程可能未导入该模块 → Optional 缺席即禁用缓存
    @Optional() @Inject('REDIS_CLIENT') private readonly redis?: Redis | null,
  ) {
    // 缺省回落 dev 链 canon :8110（2026-11-16 收编前为 :8100）；生产 .env 恒显式设置，不依赖缺省
    const raw = config.get<string>('OCR_SERVICE_URL', 'http://localhost:8110');
    this.baseUrls = raw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    if (this.baseUrls.length === 0) {
      this.baseUrls = ['http://localhost:8110'];
    }
    if (this.baseUrls.length > 1) {
      this.logger.log(
        `OCR 多副本模式：${this.baseUrls.join(', ')}（round-robin 分发）`,
      );
    }
    this.cacheEnabled = !!this.redis;
    this.batchPages = this.readIntConfig('OCR_BATCH_PAGES', 40);
    this.batchTimeoutMs = this.readIntConfig('OCR_BATCH_TIMEOUT_MS', 300_000);
    this.imageTimeoutMs = this.readIntConfig('OCR_IMAGE_TIMEOUT_MS', 120_000);
    this.batchRetries = this.readIntConfig('OCR_BATCH_RETRIES', 3);
    this.retryDelayMs = this.readIntConfig('OCR_RETRY_DELAY_MS', 500);
    this.largeFileMb = this.readIntConfig('OCR_LARGE_FILE_MB', 20);
    this.cacheTtlSeconds = this.readIntConfig('OCR_CACHE_TTL_SECONDS', 7 * 24 * 3600);
    this.cacheMaxEntryBytes = this.readIntConfig('OCR_CACHE_MAX_ENTRY_KB', 2048) * 1024;
    this.onlineBatchPages = this.readIntConfig('OCR_ONLINE_BATCH_PAGES', 200);
    this.onlineBatchConcurrency = this.readIntConfig('OCR_ONLINE_BATCH_CONCURRENCY', 12);
    this.onlineBatchTimeoutMs = this.readIntConfig('OCR_ONLINE_BATCH_TIMEOUT_MS', 900_000);
    this.modeProbeTtlMs = this.readIntConfig('OCR_MODE_PROBE_TTL_MS', 60_000);
    this.onlineMaxInflightBytes = this.readIntConfig('OCR_ONLINE_MAX_INFLIGHT_MB', 1000) * 1024 * 1024;
    this.localMaxConcurrency = this.readIntConfig('OCR_LOCAL_MAX_CONCURRENCY', 2);
  }

  /** 本机档进程内并发信号量（直接槽位交接，避免唤醒间隙并发超限）；仅作用于本机档 /ocr 识别请求 */
  private async withLocalConcurrency<T>(fn: () => Promise<T>): Promise<T> {
    if (this.localActive < this.localMaxConcurrency) {
      this.localActive += 1;
    } else {
      await new Promise<void>((resolve) => this.localWaiters.push(resolve));
    }
    try {
      return await fn();
    } finally {
      const next = this.localWaiters.shift();
      if (next) {
        next();
      } else {
        this.localActive -= 1;
      }
    }
  }

  /** env 整数读取：缺失/非法/非正回落默认并 warn 一次（Number 严格解析，'20abc' 拒收） */
  private readIntConfig(key: string, def: number): number {
    const raw = this.config.get<string>(key, '');
    if (raw) {
      const val = Number(raw);
      if (Number.isFinite(val) && val > 0) {
        return val;
      }
      this.logger.warn(`OCR env ${key}=${raw} 非法，回落默认 ${def}`);
    }
    return def;
  }

  // ── OCR 结果缓存（Redis）──

  /** 缓存键：scope + 引擎桶 + 文件内容哈希 + 影响产出的请求参数（dpi 由服务端统一掌控，不入键）。
   *  ocr:v2 起按引擎分桶（裁定 6：本机桶只允许「零在线产出」结果）；probe 不传 engine（R-23：
   *  页数与引擎无关，所有调用方共用）。
   *  ocr:v3（2026-12-04）：识别结果多了逐页来源（engine / remediation / attention），键里没有代码版本——
   *  不升版的话，升级前 7 天内识别过的文件会一直命中不带来源的旧结果，「重新分析」也补不出来。
   *  旧键自然过期（TTL 7 天），不做迁移；以后识别产出变了照此升版，不要手工清缓存。 */
  private cacheKey(
    scope: 'pdf' | 'img' | 'probe' | 'pdfbatch',
    buffer: Buffer,
    maxPages: number = 0,
    pageRange: string | null = null,
    engine?: 'deepseek' | 'local',
  ): string {
    const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 40);
    const engineSeg = engine ? `:${engine}` : '';
    return `ocr:v3:${scope}${engineSeg}:${hash}:${maxPages}:${pageRange ?? 'all'}`;
  }

  private async cacheGet(key: string): Promise<OcrResult | null> {
    if (!this.cacheEnabled || !this.redis) return null;
    try {
      const raw = await this.redis.get(key);
      if (!raw) return null;
      return JSON.parse(raw) as OcrResult;
    } catch (e) {
      this.logger.warn(`OCR cache get failed (${key.slice(0, 60)}…): ${e}`);
      return null;
    }
  }

  /** 同键并发合并 + 结果缓存（2026-11-06 知识库实录：代理重放致 5 份同文件并发 OCR）。
   *  readKeys 按序查（auto 意向先在线桶后本机桶；强制本机只读本机桶）；
   *  writeKey 按响应 engine 决定落桶（响应缺字段时 OcrResult.engine 已按 local 归一）；
   *  inflightKey 含引擎意向——强制本机与「按开关」的请求互不复用（裁定 6）。 */
  private readonly inflight = new Map<string, Promise<OcrResult>>();

  private async ocrOnce(
    inflightKey: string,
    label: string,
    readKeys: string[],
    writeKey: (result: OcrResult) => string,
    compute: () => Promise<OcrResult>,
  ): Promise<OcrResult> {
    for (const key of readKeys) {
      const cached = await this.cacheGet(key);
      if (cached) {
        this.logger.log(`OCR cache hit (${label})`);
        return cached;
      }
    }
    const existing = this.inflight.get(inflightKey);
    if (existing) {
      this.logger.log(`OCR in-flight merge (${label})`);
      return existing;
    }
    const p = (async () => {
      const result = await compute();
      await this.cacheSet(writeKey(result), result);
      return result;
    })().finally(() => this.inflight.delete(inflightKey));
    this.inflight.set(inflightKey, p);
    return p;
  }

  private async cacheSet(key: string, result: OcrResult): Promise<void> {
    if (!this.cacheEnabled || !this.redis) return;
    try {
      const raw = JSON.stringify(result);
      if (Buffer.byteLength(raw) > this.cacheMaxEntryBytes) {
        this.logger.log(
          `OCR cache skip store (${key.slice(0, 60)}…): ` +
            `${Math.round(Buffer.byteLength(raw) / 1024)}KB 超条目上限`,
        );
        return;
      }
      await this.redis.set(key, raw, 'EX', this.cacheTtlSeconds);
    } catch (e) {
      this.logger.warn(`OCR cache set failed (${key.slice(0, 60)}…): ${e}`);
    }
  }

  /** 响应体 JSON 解析守卫：非 JSON（代理错误页等）归一为 ServiceUnavailableException */
  private async parseJsonResponse(response: any): Promise<any> {
    const raw = await response.text();
    try {
      return JSON.parse(raw);
    } catch {
      throw new ServiceUnavailableException(
        `OCR service returned non-JSON (status ${response.status}): ${raw.slice(0, 200)}`,
      );
    }
  }

  /** round-robin 取下一个副本地址（请求无会话亲和，任意副本可服务任意请求） */
  private nextBaseUrl(): string {
    const url = this.baseUrls[this.rrIndex % this.baseUrls.length];
    this.rrIndex = (this.rrIndex + 1) % this.baseUrls.length;
    return url;
  }

  /** 服务端模式探测：/health 的 online 段（Task 3 契约）。内存缓存 OCR_MODE_PROBE_TTL_MS（默认 60s）；
   *  异常/缺字段 → 本机档。R-21：enabled===true 且 concurrency>0 才判在线档——档位已是 local 的
   *  冷却期不算在线，否则 API 会按在线并行把请求压向串行的本机引擎（每批排到三十几分钟）。
   *  只在 ocrOnce 的 compute 闭包内调用：缓存命中与 in-flight 合并路径不发任何请求。
   *  探测失败（非 2xx / 响应不是 JSON 对象 / 超时等请求被拒）只短缓存 MODE_PROBE_FAILURE_TTL_MS，
   *  并在记下缓存的那一刻告警一条：服务刚起、刚打开开关或一次网络抖动时，把失败按整个 TTL 缓存会让请求
   *  在本机档上压满一个 TTL（缺省 60 秒）而无人知晓。探测成功的缓存时长不变。 */
  private ocrModeCache: {
    at: number;
    ttlMs: number;
    value: { mode: 'online' | 'local'; concurrency: number };
  } | null = null;

  private async getOcrMode(): Promise<{ mode: 'online' | 'local'; concurrency: number }> {
    const now = Date.now();
    if (this.ocrModeCache && now - this.ocrModeCache.at < this.ocrModeCache.ttlMs) {
      return this.ocrModeCache.value;
    }
    let mode: { mode: 'online' | 'local'; concurrency: number } = { mode: 'local', concurrency: 1 };
    let failure: string | null = null;
    try {
      const res = await fetch(`${this.nextBaseUrl()}/health`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) {
        failure = `HTTP ${res.status}`;
      } else {
        const body = typeof res.json === 'function' ? await res.json().catch(() => undefined) : undefined;
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          failure = '响应不是 JSON 对象';
        } else {
          const online = body.online;
          if (online?.enabled === true && typeof online.concurrency === 'number' && online.concurrency > 0) {
            mode = { mode: 'online', concurrency: online.concurrency };
          }
        }
      }
    } catch (e) {
      // AbortSignal.timeout 到点抛 TimeoutError；连不上等传输错误走这里（fetch failed，原因码在 cause.code）
      const err = e as { name?: string; cause?: { code?: string } } | null;
      failure = `请求失败 ${err?.name ?? 'Error'}${err?.cause?.code ? ` ${err.cause.code}` : ''}`;
    }
    const ttlMs = failure === null
      ? this.modeProbeTtlMs
      : Math.min(MODE_PROBE_FAILURE_TTL_MS, this.modeProbeTtlMs);
    this.ocrModeCache = { at: Date.now(), ttlMs, value: mode };
    if (failure !== null) {
      // 失败记下缓存的这一刻告警一条；短缓存期内的命中在上面直接返回，不再重复打
      const wait = ttlMs < 1000 ? `${ttlMs} 毫秒` : `${Math.round(ttlMs / 1000)} 秒`;
      this.logger.warn(`OCR 模式探测失败（${failure}），暂按本机档处理，${wait}后重新探测`);
    }
    return mode;
  }

  // ── 在飞请求体字节预算（R-33，2026-11-30 评审 Important #1）──
  // 在线档批量路径的每个 /ocr 请求都带整文件，池 12 时多份整文件同时在路上，大文件并发足以撑爆进程。
  // 预算是 OcrService 实例级的（生产=进程级，API 与 worker 各一份）、该实例的所有计算共用——只按单个
  // 计算限池不够：worker 默认 2 个任务并行，大文件并发是常态。
  // 只管「此刻最多几个整文件请求体在路上」，不改并行度：poolSize 仍 = min(并发上限, 服务端上报并发)。
  // 额度按请求体字节计，不等于内存：实测（2026-12-01）在飞 N 份、文件大小 S 时，等待应答期间常驻约
  // (1+N)×S、上传瞬时峰值约 (1+2N)×S（多出的一份是共用上传体）——调缺省值时按峰值估。
  private inflightBodyBytes = 0;
  private readonly inflightBodyWaiters: Array<{ bytes: number; admit: () => void }> = [];

  /** 放不放得下：在飞为 0 必放行（单份就达到或超过预算的文件退化为一次一批，不会死锁）；
   *  否则 在飞字节数 + bytes ≤ 预算 才放行 */
  private fitsInflightBudget(bytes: number): boolean {
    return this.inflightBodyBytes === 0
      || this.inflightBodyBytes + bytes <= this.onlineMaxInflightBytes;
  }

  /** 取一份额度，取到才返回。放得下且没人在等 → 立即放行；否则排到队尾（新来的不插队）。 */
  private async acquireInflightBudget(bytes: number): Promise<void> {
    if (this.inflightBodyWaiters.length === 0 && this.fitsInflightBudget(bytes)) {
      this.inflightBodyBytes += bytes;
      return;
    }
    const since = Date.now();
    await new Promise<void>((admit) => this.inflightBodyWaiters.push({ bytes, admit }));
    this.logger.log(
      `OCR 在飞请求体额度：等待 ${Date.now() - since}ms 后放行（本份 ${(bytes / 1024 / 1024).toFixed(1)} MB，` +
        `预算 ${Math.round(this.onlineMaxInflightBytes / 1024 / 1024)} MB）`,
    );
  }

  /** 归还一份额度，并从队头起连续放行到放不下为止（严格先进先出：队头放不下，后面的也不插队） */
  private releaseInflightBudget(bytes: number): void {
    this.inflightBodyBytes -= bytes;
    while (this.inflightBodyWaiters.length > 0) {
      const head = this.inflightBodyWaiters[0];
      if (!this.fitsInflightBudget(head.bytes)) break;
      this.inflightBodyWaiters.shift();
      this.inflightBodyBytes += head.bytes;
      head.admit();
    }
  }

  /** 占一份请求体额度执行 fn：成功、失败、重试耗尽、取消一律在 finally 归还，不泄漏额度 */
  private async withInflightBudget<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
    await this.acquireInflightBudget(bytes);
    try {
      return await fn();
    } finally {
      this.releaseInflightBudget(bytes);
    }
  }

  async isAvailable(): Promise<boolean> {
    for (const base of this.baseUrls) {
      try {
        const res = await fetch(`${base}/health`, {
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) return true;
      } catch {
        // 试下一个副本
      }
    }
    return false;
  }

  /** 逐副本 healthz 探活（系统健康页用）：每副本可用性与延迟；
   *  ok 副本附 /health 响应体的 online 段（Task 3 契约）——解析失败/字段缺失/非 ok 副本 → online 省略，
   *  不抛错：健康聚合不能因为一个副本的 health 体不合预期而整体失败 */
  async probeReplicas(): Promise<Array<{ url: string; ok: boolean; latencyMs: number; online?: OcrOnlineMode }>> {
    return Promise.all(this.baseUrls.map(async (base) => {
      const t0 = Date.now();
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
        const entry: { url: string; ok: boolean; latencyMs: number; online?: OcrOnlineMode } = {
          url: base, ok: res.ok, latencyMs: Date.now() - t0,
        };
        if (res.ok) {
          const body = typeof res.json === 'function' ? await res.json().catch(() => undefined) : undefined;
          const online = body?.online;
          if (online && typeof online.enabled === 'boolean' && typeof online.level === 'string' && typeof online.concurrency === 'number') {
            entry.online = online;
          }
        }
        return entry;
      } catch {
        return { url: base, ok: false, latencyMs: Date.now() - t0 };
      }
    }));
  }

  /**
   * OCR 处理 PDF - 支持分批处理大文件
   *
   * 关键改进：使用 page_range 参数让 OCR 服务只处理指定页面范围
   * 这样避免了每次都处理整个 PDF 文件
   *
   * dpi 不再由消费端指定——统一走服务端 OCR_DEFAULT_DPI（单一配置面，2026-11-05 裁定）
   *
   * 批量路径里某一批最终失败（重试耗尽）：停止派发其余批次，本方法立即以该错误拒绝；在飞的批次
   * 不中断，跑完的结果照常进缓存（R-34）。协作式取消见 onProgress。
   */
  async ocrPdf(
    buffer: Buffer,
    maxPages = OCR_UNLIMITED_PAGES,
      /** 进度回调；类型保持 void（特例兼容同步任意返回/异步 Promise）——调用点 await，
     *  异步回调抛错=协作式取消（中止批循环，2026-11-09 删除解析中文件实录） */
    onProgress?: (processed: number, total: number) => void,
    /** engine: 'local' = 强制本机（裁定 6，知识库解析）：不探测服务端模式、恒本机档旋钮、
     *  每个 /ocr 请求带 engine=local、只读写本机桶。不传 = 按开关（探测服务端档位自动分档）。 */
    options?: OcrRequestOptions,
  ): Promise<OcrResult> {
    const intent: 'auto' | 'local' = options?.engine === 'local' ? 'local' : 'auto';
    const label: OcrLogLabel | undefined =
      options?.source || options?.docName ? { source: options.source, docName: options.docName } : undefined;
    const result = await this.ocrPdfCached(buffer, maxPages, onProgress, intent, label);
    // 缓存命中路径 compute 被跳过、onProgress 零调用（行上页数 0/? 显示缺口，2026-11-10）——
    // 无条件补报终值；compute 路径已按批报过，末次重复同值幂等无害
    await onProgress?.(result.processedPages, result.pageCount);
    return result;
  }

  private logWholeDocument(label: OcrLogLabel | undefined, result: OcrResult, batches: number, startedAt: number): void {
    const tag = ocrLogTag(label);
    const prefix = tag ? `${tag.trimEnd()} · ` : '';
    const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
    this.logger.log(
      `OCR 整份完成: ${prefix}${result.processedPages} 页 · ${batches} 批 · ${result.text.length} 字 · ${sec}s`,
    );
  }

  /** 整文件路径：按意向读桶（auto=deepseek→local，local=仅 local）、in-flight 按意向合并、按响应 engine 落桶 */
  private ocrPdfCached(
    buffer: Buffer,
    maxPages: number,
    onProgress?: (processed: number, total: number) => void | Promise<void>,
    intent: 'auto' | 'local' = 'auto',
    label?: OcrLogLabel,
  ): Promise<OcrResult> {
    const localKey = this.cacheKey('pdf', buffer, maxPages, null, 'local');
    const readKeys = intent === 'local'
      ? [localKey]
      : [this.cacheKey('pdf', buffer, maxPages, null, 'deepseek'), localKey];
    const inflightKey = intent === 'local' ? localKey : this.cacheKey('pdf', buffer, maxPages, null, 'deepseek');
    return this.ocrOnce(
      inflightKey,
      'pdf',
      readKeys,
      (r) => this.cacheKey('pdf', buffer, maxPages, null, r.engine ?? 'local'),
      () => this.ocrPdfUncached(buffer, maxPages, onProgress, intent, label),
    );
  }

  /** 红戳检测（2026-12-22，合同校验证据支撑）：PDF 低清渲染统计红色印记，OCR 服务 /seal-detect；
   *  失败/不可用返回 null（调用方维持文本判断并留痕）。 */
  async detectSeals(buffer: Buffer): Promise<{
    detected: boolean;
    rendered_pages: number;
    pages: Array<{ page: number; red_pixels: number; red_ratio: number; seal_scale: boolean }>;
  } | null> {
    try {
      const formData = new FormData();
      formData.append('file', new Blob([toBlobPart(buffer)], { type: 'application/pdf' }), 'contract.pdf');
      const res = await fetch(`${this.nextBaseUrl()}/seal-detect`, { method: 'POST', body: formData });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  private async ocrPdfUncached(
    buffer: Buffer,
    maxPages: number,
    onProgress?: (processed: number, total: number) => void | Promise<void>,
    intent: 'auto' | 'local' = 'auto',
    label?: OcrLogLabel,
  ): Promise<OcrResult> {
    const startedAt = Date.now();
    const fileSizeMB = buffer.length / (1024 * 1024);

    if (fileSizeMB <= this.largeFileMb) {
      // 单请求路径：批大小/并发不适用，仅单批超时随档位（R-22）；强制本机不探测、恒本机超时
      const mode = intent === 'local'
        ? { mode: 'local' as const, concurrency: 1 }
        : await this.getOcrMode();
      const timeoutMs = mode.mode === 'online' ? this.onlineBatchTimeoutMs : this.batchTimeoutMs;
      const runSingle = () =>
        this.ocrPdfSingle(
          buffer,
          maxPages,
          null,
          intent === 'local' ? 'local' : undefined,
          timeoutMs,
          undefined,
          label,
        );
      const result = mode.mode === 'local'
        ? await this.withLocalConcurrency(runSingle)
        : await runSingle();
      await onProgress?.(result.processedPages, result.pageCount);
      this.logWholeDocument(label, result, 1, startedAt);
      return result;
    }

    // 大文件分批处理 - 使用 page_range 参数
    this.logger.log(
      `${ocrLogTag(label)}Large PDF (${fileSizeMB.toFixed(1)} MB), using batch processing with page_range`,
    );
    return this.ocrPdfBatched(buffer, maxPages, onProgress, intent, label, startedAt);
  }

  /**
   * 单次 OCR 调用（不携带 dpi——服务端默认生效）
   *
   * uploadBlob（R-33）：批量路径传入整次计算共用的整文件上传体；不传则每次请求各建一个（现状）
   */
  private async ocrPdfSingle(
    buffer: Buffer,
    maxPages: number,
    pageRange: string | null,
    engine?: 'local',
    timeoutMs?: number,
    uploadBlob?: UploadBlobFactory,
    label?: OcrLogLabel,
  ): Promise<OcrResult> {
    const formData = new FormData();
    formData.append(
      'file',
      uploadBlob ? uploadBlob() : new Blob([toBlobPart(buffer)]),
      'document.pdf',
    );
    formData.append('max_pages', String(maxPages));
    if (pageRange) {
      formData.append('page_range', pageRange);
    }
    // 强制本机（裁定 6）请求带 engine=local；auto 不带（服务端缺省 auto，R-21 冷却期亦不带——
    // 服务端升档后这批自然回到在线）
    if (engine === 'local') {
      formData.append('engine', 'local');
    }
    if (label?.source) {
      formData.append('source', label.source);
    }
    if (label?.docName) {
      formData.append('doc_name', label.docName);
    }

    const rangeDesc = pageRange ? `pages ${pageRange}` : `${maxPages} pages`;
    this.logger.log(
      `${ocrLogTag(label)}OCR request: ${(buffer.length / 1024 / 1024).toFixed(1)} MB, ${rangeDesc}`,
    );

    const ocrBase = this.nextBaseUrl();
    const response = await fetch(`${ocrBase}/ocr`, {
      method: 'POST',
      body: formData,
      // 单批超时：在线档 OCR_ONLINE_BATCH_TIMEOUT_MS（R-22：在线读超时 240s+本机回落 ≈665s，
      // 沿用 300s 则回落结果永远送不到）；本机档/页数探测用 OCR_BATCH_TIMEOUT_MS
      signal: AbortSignal.timeout(timeoutMs ?? this.batchTimeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new ServiceUnavailableException(
        `OCR request failed: ${response.status} ${errorText}`,
      );
    }

    const data = await this.parseJsonResponse(response);
    this.logger.log(
      `${ocrLogTag(label)}OCR complete: ${data.processed_pages} pages, ${data.text.length} chars`,
    );
    return {
      text: data.text,
      pageCount: data.page_count,
      processedPages: data.processed_pages,
      pages: Array.isArray(data.pages)
        ? data.pages.map((p: unknown) => normalizeOcrPage(p))
        : undefined,
      // 响应 engine 是缓存路由键（R-24）：'deepseek'=至少一页最终文本来自在线（混合批也算）；
      // 缺字段（旧版服务）→ 按 local 落桶
      engine: data.engine === 'deepseek' ? 'deepseek' : 'local',
    };
  }

  /**
   * 分批 OCR 处理（大文件）
   *
   * 使用 page_range 参数，每批只让 OCR 服务处理指定页数（档位决定：在线 200 / 本机 40）。
   * 在线档多批并行（池=min(env 并发上限, 服务端上报并发)），本机档池=1 退化为串行。
   * 两个档位共用同一个整文件上传 Blob（R-33）；在线档另受在飞请求体字节预算约束（见 guarded）。
   */
  private async ocrPdfBatched(
    buffer: Buffer,
    maxPages: number,
    onProgress?: (processed: number, total: number) => void | Promise<void>,
    intent: 'auto' | 'local' = 'auto',
    label?: OcrLogLabel,
    startedAt = Date.now(),
  ): Promise<OcrResult> {
    // 模式只决定三件事：批大小、批并发、单批超时。强制本机不探测、三件全本机档（裁定 6）。
    const mode = intent === 'local'
      ? { mode: 'local' as const, concurrency: 1 }
      : await this.getOcrMode();
    const engine = intent === 'local' ? 'local' as const : undefined;
    const batchPages = mode.mode === 'online' ? this.onlineBatchPages : this.batchPages;
    const poolSize = mode.mode === 'online' ? Math.min(this.onlineBatchConcurrency, mode.concurrency) : 1;
    const batchTimeout = mode.mode === 'online' ? this.onlineBatchTimeoutMs : this.batchTimeoutMs;

    // R-33 在飞请求体字节预算：只作用于在线档批量路径（full 与 degraded 都算）。本机档与强制本机
    // 池=1、不取额度（budgetBytes=0 → guarded 直通），行为不变。
    const budgetBytes = mode.mode === 'online' ? buffer.length : 0;
    const guarded = <T>(fn: () => Promise<T>): Promise<T> =>
      budgetBytes > 0 ? this.withInflightBudget(budgetBytes, fn) : fn();
    // 整文件上传体整次计算只建一个（惰性），页数探测与各批复用同一实例
    const uploadBlob = lazyUploadBlob(buffer);

    // 页数探测同样「先取额度后发」；本机档同样受 OCR_LOCAL_MAX_CONCURRENCY 限流（25MB+ 大扫描件
    // 探测亦传完整文件至 /ocr，不限流会在 6 路并行时把在飞 /ocr 推超上限）
    const totalPages = await guarded(() =>
      this.getPdfPageCount(buffer, engine, uploadBlob, label, mode.mode === 'local'),
    );
    const effectivePages =
      maxPages > 0 ? Math.min(totalPages, maxPages) : totalPages;
    const batches = Math.ceil(effectivePages / batchPages);

    // 页数探测完成即报总数（消费端可先渲染「x/y 页」分母）
    await onProgress?.(0, effectivePages);

    const tag = ocrLogTag(label);
    this.logger.log(
      `${tag}Batch OCR: PDF has ${totalPages} pages, will process ${effectivePages} pages in ${batches} batches (mode ${mode.mode}, pool ${poolSize})`,
    );

    // 并行池（2026-11-30）：在线档多批并发。两个停止条件共用一个标志 stopError，记先发生的那个（R-34）：
    //  · 协作式取消——onProgress 抛错：立即停止派发新批、不再报进度；等在飞批结束后整体以该错误拒绝
    //    （回调被 await，不留浮动 rejection——2026-11-09 worker 进程崩溃实录）；
    //  · 某批最终失败（重试耗尽）：同样停止派发、不再报进度，但调用方**立即**收到该错误——在飞的批次
    //    不中断，跑完的结果照常进缓存（调用方重试时直接命中），本次计算丢弃它们。此前其余 worker 不看
    //    失败、把剩下的批次继续派完：调用方已拿到错误，这次计算却还在占额度、发请求。
    const results: Array<OcrResult | null> = new Array(batches).fill(null);
    let next = 0;
    let completedPages = 0;
    let stopError: unknown = null;
    const worker = async (): Promise<void> => {
      while (next < batches && stopError === null) {
        const idx = next++;
        const startPage = idx * batchPages + 1;
        const endPage = Math.min((idx + 1) * batchPages, effectivePages);
        const pageRange = `${startPage}-${endPage}`;

        // 额度取在 worker 循环里（不进 ocrOnce 的 compute 闭包）：这一批连同它的几次重试占一份额度
        await guarded(async () => {
          if (stopError !== null) return; // 等额度期间已停止：不发请求，额度随 finally 归还

          this.logger.log(
            `${tag}Batch ${idx + 1}/${batches}: extracting pages ${pageRange}`,
          );

          let result: OcrResult;
          try {
            result = await this.ocrPdfBatchCached(
              buffer,
              endPage - startPage + 1,
              pageRange,
              idx + 1,
              intent,
              engine,
              batchTimeout,
              uploadBlob,
              label,
              mode.mode === 'local',
            );
          } catch (e) {
            // 这一批重试耗尽：与取消同等的停止条件。只记第一个——失败与取消先后都发生时，抛先发生的那个
            if (stopError === null) {
              stopError = e;
              this.logger.warn(
                `${tag}Batch ${idx + 1}/${batches} failed for good: no further batches will be dispatched, ` +
                  `in-flight batches finish and their results are discarded`,
              );
            }
            throw e; // 这个 worker 到此为止；它的 promise 在下面的 Promise.all 里，不会成为未处理拒绝
          }
          if (stopError !== null) return; // 已停止：结果已进缓存，本次丢弃、不再报进度

          results[idx] = result;
          completedPages += result.processedPages;
          try {
            await onProgress?.(completedPages, effectivePages);
          } catch (e) {
            if (stopError === null) stopError = e;
            return;
          }
        });
      }
    };
    // 失败：那个 worker 一抛，Promise.all 立即拒绝 → 调用方立即拿到错误（其余 worker 在后台把在飞批跑完）。
    // 取消：worker 不抛，等在飞批结束、Promise.all 兑现后在下一条语句抛。两条路径抛的都是 stopError。
    await Promise.all(Array.from({ length: poolSize }, () => worker())).catch((e: unknown) => {
      if (stopError === null) stopError = e; // 兜底：worker 里只有「某批最终失败」会抛，抛之前已经记下
    });
    if (stopError !== null) throw stopError;

    // 并行完成乱序 → 按页序归位拼装
    const allPages: Array<{ page: number; text: string }> = [];
    for (let idx = 0; idx < batches; idx++) {
      const startPage = idx * batchPages + 1;
      allPages.push(...this.normalizeBatchPages(results[idx]!, startPage));
      this.logger.log(
        `${tag}Batch ${idx + 1} complete: ${results[idx]!.processedPages} pages, total accumulated: ${allPages.length}`,
      );
    }

    const missingPages = this.findMissingPages(allPages, effectivePages);
    if (missingPages.length > 0) {
      throw new ServiceUnavailableException(
        `OCR batch result incomplete, missing pages: ${missingPages.join(', ')}`,
      );
    }

    const fullText = allPages.map((p) => p.text).join('\n\n');

    this.logger.log(
      `${tag}Batch OCR complete: ${allPages.length} pages, ${fullText.length} chars`,
    );

    const out: OcrResult = {
      text: fullText,
      pageCount: totalPages,
      processedPages: allPages.length,
      pages: allPages,
      // 整文件结果的引擎归因同 R-24 口径：任一页来自在线即 deepseek——保证本机桶只含
      // 「零在线产出」结果（裁定 6 缓存层保证的落点）
      engine: results.some((r) => r?.engine === 'deepseek') ? 'deepseek' : 'local',
    };
    this.logWholeDocument(label, out, batches, startedAt);
    return out;
  }

  /** 单批：按意向读桶（auto=deepseek→local，local=仅 local）+ in-flight 按意向合并（互不复用）
   *  + 按响应 engine 落桶 */
  private ocrPdfBatchCached(
    buffer: Buffer,
    rangePages: number,
    pageRange: string,
    batchNumber: number,
    intent: 'auto' | 'local',
    engine: 'local' | undefined,
    timeoutMs: number,
    uploadBlob?: UploadBlobFactory,
    label?: OcrLogLabel,
    limitLocal = false,
  ): Promise<OcrResult> {
    const localKey = this.cacheKey('pdfbatch', buffer, rangePages, pageRange, 'local');
    const deepseekKey = this.cacheKey('pdfbatch', buffer, rangePages, pageRange, 'deepseek');
    const readKeys = intent === 'local' ? [localKey] : [deepseekKey, localKey];
    const inflightKey = intent === 'local' ? localKey : deepseekKey;
    return this.ocrOnce(
      inflightKey,
      `batch ${pageRange}`,
      readKeys,
      (r) => this.cacheKey('pdfbatch', buffer, rangePages, pageRange, r.engine ?? 'local'),
      () => this.ocrPdfBatchWithRetry(buffer, rangePages, pageRange, batchNumber, engine, timeoutMs, uploadBlob, label, limitLocal),
    );
  }

  private async getPdfPageCount(
    buffer: Buffer,
    engine?: 'local',
    uploadBlob?: UploadBlobFactory,
    label?: OcrLogLabel,
    limitLocal = false,
  ): Promise<number> {
    // max_pages=0 且无 page_range：服务端零 OCR 早返回页数（原实现 OCR 第 1 页纯浪费）。
    // ocrOnce 并发合并：重复上传不重复探测；探测键不分引擎（R-23：页数与引擎无关，所有调用方共用）。
    const probeKey = this.cacheKey('probe', buffer);
    const probe = await this.ocrOnce(
      probeKey,
      'probe',
      [probeKey],
      () => probeKey,
      () => this.probeWithRetry(buffer, engine, uploadBlob, label, limitLocal),
    );
    if (!probe.pageCount || probe.pageCount < 1) {
      throw new ServiceUnavailableException(
        'OCR service did not return a valid PDF page count',
      );
    }
    return probe.pageCount;
  }

  /** 页数探测带重试（与批处理同权重：BATCH_RETRIES/RETRY_DELAY_MS）。
   *  超时恒本机档 OCR_BATCH_TIMEOUT_MS——页数请求是轻量零 OCR 调用，与档位无关（R-22 只管识别批）。 */
  private async probeWithRetry(
    buffer: Buffer,
    engine?: 'local',
    uploadBlob?: UploadBlobFactory,
    label?: OcrLogLabel,
    limitLocal = false,
  ): Promise<OcrResult> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.batchRetries; attempt++) {
      try {
        const run = () => this.ocrPdfSingle(buffer, 0, null, engine, undefined, uploadBlob, label);
        return limitLocal ? await this.withLocalConcurrency(run) : await run();
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `${ocrLogTag(label)}Page count probe attempt ${attempt}/${this.batchRetries} failed: ${error}`,
        );
        if (attempt < this.batchRetries) {
          await this.delay(this.retryDelayMs);
        }
      }
    }
    throw lastError;
  }

  private async ocrPdfBatchWithRetry(
    buffer: Buffer,
    maxPages: number,
    pageRange: string,
    batchNumber: number,
    engine?: 'local',
    timeoutMs?: number,
    uploadBlob?: UploadBlobFactory,
    label?: OcrLogLabel,
    limitLocal = false,
  ): Promise<OcrResult> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.batchRetries; attempt++) {
      try {
        const run = () =>
          this.ocrPdfSingle(buffer, maxPages, pageRange, engine, timeoutMs, uploadBlob, label);
        return limitLocal ? await this.withLocalConcurrency(run) : await run();
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `${ocrLogTag(label)}Batch ${batchNumber} attempt ${attempt}/${this.batchRetries} failed: ${error}`,
        );
        if (attempt < this.batchRetries) {
          await this.delay(this.retryDelayMs);
        }
      }
    }

    this.logger.error(
      `${ocrLogTag(label)}Batch ${batchNumber} failed after ${this.batchRetries} attempts: ${lastError}`,
    );
    throw lastError;
  }

  private normalizeBatchPages(
    result: OcrResult,
    startPage: number,
  ): OcrPageResult[] {
    if (result.pages?.length) {
      return result.pages.map((p) => normalizeOcrPage(p, p.page + startPage - 1));
    }

    if (result.text) {
      return [{ page: startPage, text: result.text }];
    }

    return [];
  }

  private findMissingPages(
    pages: Array<{ page: number; text: string }>,
    expectedPages: number,
  ): number[] {
    const pageNumbers = new Set(pages.map((p) => p.page));
    const missing: number[] = [];
    for (let page = 1; page <= expectedPages; page++) {
      if (!pageNumbers.has(page)) {
        missing.push(page);
      }
    }
    return missing;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async ocrImage(
    buffer: Buffer,
    mimeType: string,
    filename: string,
    options?: OcrLogLabel,
  ): Promise<OcrResult> {
    // 恒本机（2026-11-30 裁定：单页图片不走在线——本机单页 0.9s 快于在线 4.4s 且免费）：
    // 不探测模式、请求不带 engine 字段、engine 段写死 local
    const key = this.cacheKey('img', buffer, 0, null, 'local');
    const cached = await this.cacheGet(key);
    if (cached) {
      this.logger.log('OCR cache hit (img)');
      return cached;
    }

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([toBlobPart(buffer)], { type: mimeType }),
      filename,
    );
    if (options?.source) {
      formData.append('source', options.source);
    }
    if (options?.docName && options.docName !== filename) {
      formData.append('doc_name', options.docName);
    }

    const ocrBase = this.nextBaseUrl();
    const data = await this.withLocalConcurrency(async () => {
      const response = await fetch(`${ocrBase}/ocr`, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(this.imageTimeoutMs),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new ServiceUnavailableException(
          `OCR service request failed: ${response.status} ${errorText}`,
        );
      }

      return this.parseJsonResponse(response);
    });
    const result: OcrResult = {
      text: data.text,
      pageCount: data.page_count,
      processedPages: data.processed_pages,
    };
    await this.cacheSet(key, result);
    return result;
  }
}
