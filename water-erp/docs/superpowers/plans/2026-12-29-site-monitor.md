# 开评标现场监控（快照轮询 + 令牌监督入口）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按已批准 spec `docs/superpowers/specs/2026-12-29-site-monitor-design.md` 落地：NestJS `site-monitor` 模块代理海康摄像机 ISAPI 抓图（1 秒共享缓存），:3007 开标大厅监督视图嵌「现场画面」区块 + 公开令牌页 `/bid/supervision?t=…`，:3005 管理页（摄像机 CRUD / 令牌签发吊销 / 访问记录），阶段闸 `stage ∈ {OPENING, EVALUATING}` 服务端实时核验。

**Architecture:** 三端一后端——:3005 管理面（登录+@Roles）、:3007 内部区块（登录）、:3007 令牌页（@OptionalAuth 双通道：`t` 令牌 ∨ 内部登录+`projectId`）。摄像机凭据 `sealPii` 国密落库、明文绝不出服务端；令牌只存 sha256 哈希、完整链接只显示一次。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、Next.js 16 + React 19 + Tailwind v4 + cgzxui（apps/web :3005、apps/bid-portal :3007）、jest（单测/e2e）。

## Global Constraints

- 迁移铁律：**禁 `prisma migrate dev`**（本地库漂移）。流程：改 schema 前 `cp` 旧版 → `npx prisma validate` → `migrate diff --from-schema-datamodel 旧 --to-schema-datamodel 新 --script` 生成 SQL → 手建迁移目录 → `npx prisma db execute` → `npx prisma migrate resolve --applied` → `npx prisma generate`。**`--shadow-database-url` 永不填真库。**
- schema 改完提交前必须 `cd apps/api && npx prisma validate`。
- 用户可见文案全中文（@ApiOperation 中文摘要，守卫 `src/logging/api-operation-summary.spec.ts`）；不写「每2秒自动刷新」类机制表述（2026-11-23 禁机制泄露裁定）；失败提示后端走中文异常消息、前端 `userFacingMessage(error, 兜底)`。
- 摄像机凭据：`sealPii`/`openPii`（`src/common/crypto/sm-field-crypto.ts`）落库，任何响应不回明文/密文；PATCH 带 `*` 的掩码回声=未修改。
- 令牌防探测：无效/过期/吊销统一同一文案，不区分原因。
- 阶段闸：`BidProject.stage`（enum：DOWNLOAD/SUBMIT/OPENING/EVALUATING/ARCHIVED/ABORTED）∈ {OPENING, EVALUATING}，每次快照/会话请求服务端实时核验。
- 高频轮询 GET 必须登记 `src/operation-log/operation-log.filter.ts` 的 `DEFAULT_EXCLUDE_PATHS`；`t` 查询参数登记 `src/operation-log/sensitive-routes.ts`；新控制器前缀补 `src/logging/action-labels.ts` 的 `ROUTE_MODULE_LABELS`。
- 新表登记 `prisma/seed.ts` 的 `ALL_TABLES`（种子不灌数据，仅登记清库表名）。
- 单测不依赖 `apps/api/.env`：涉及 `process.env` 的用例自设自还原；mock 全部显式。
- 并行会话：提交必须带文件路径（禁 `git add -A`/`git add .`）；提交后核 `git log -1 --stat`。
- 命令一律在 `water-erp/` 仓库根执行（除非注明 `cd apps/api`）；API 单测 `pnpm --filter api test -- <pattern>`。
- UI 任务（Task 9/10/11）动手前先调 `cgzxui` skill（五门户视觉体系）；按钮颜色一律写变体类（`is-danger` 等），勿在手写类上叠颜色工具类。
- 最终收尾必跑 `pnpm verify`（`scripts/verify-ci-local.sh`，TZ=UTC 全量镜像 CI validate）。

---

### Task 1: Prisma 模型与迁移

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（文件末尾追加三个 model）
- Create: `apps/api/prisma/migrations/20261229100000_site_monitor/migration.sql`
- Modify: `apps/api/prisma/seed.ts:44`（ALL_TABLES 登记三表）

**Interfaces:**
- Produces: Prisma 模型 `MonitorCamera`/`MonitorAccessToken`/`MonitorAccessLog`，client 代理 `prisma.monitorCamera` / `prisma.monitorAccessToken` / `prisma.monitorAccessLog`（后续任务的全部数据访问）。

- [ ] **Step 1: 备份当前 schema（迁移 diff 的 from 基准）**

```bash
cp apps/api/prisma/schema.prisma /tmp/schema-site-monitor-old.prisma
```

- [ ] **Step 2: schema.prisma 追加模型**

在 `schema.prisma` 文件末尾追加：

```prisma
// ── 现场监控（2026-12-29 spec：docs/superpowers/specs/2026-12-29-site-monitor-design.md）──
// 开评标室摄像机快照轮询：凭据国密落库（passwordEnc=sealPii），种子不灌、管理页录入。
model MonitorCamera {
  id          String   @id @default(cuid())
  name        String
  host        String
  username    String
  passwordEnc String
  channelMain Int      @default(101)
  channelSub  Int      @default(102)
  enabled     Boolean  @default(true)
  sortOrder   Int      @default(0)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

// 监督观看令牌：只存 sha256 哈希；projectId/createdById 为快照字符串（不建外键）
model MonitorAccessToken {
  id             String    @id @default(cuid())
  tokenHash      String    @unique
  projectId      String
  note           String
  createdById    String
  createdByName  String
  expiresAt      DateTime
  revokedAt      DateTime?
  lastViewAt     DateTime?
  viewCount      Int       @default(0)
  createdAt      DateTime  @default(now())
}

// 观看/签发/吊销留痕：同一令牌同一摄像机 view 每分钟至多 1 条（服务层去重）
model MonitorAccessLog {
  id        String   @id @default(cuid())
  tokenId   String
  cameraId  String?
  action    String
  ip        String
  ua        String?
  createdAt DateTime @default(now())

  @@index([tokenId, createdAt])
}
```

- [ ] **Step 3: 校验并生成迁移 SQL**

```bash
cd apps/api && npx prisma validate && npx prisma generate
mkdir -p prisma/migrations/20261229100000_site_monitor
npx prisma migrate diff --from-schema-datamodel /tmp/schema-site-monitor-old.prisma --to-schema-datamodel prisma/schema.prisma --script > prisma/migrations/20261229100000_site_monitor/migration.sql
```

打开生成的 SQL 检查：应只含三条 `CREATE TABLE`（MonitorCamera/MonitorAccessToken/MonitorAccessLog）与一条 `CREATE INDEX "MonitorAccessLog_tokenId_createdAt_idx"`、`MonitorAccessToken_tokenHash_key` 唯一索引。有多余 DDL（重排其他表）立即停手排查。

- [ ] **Step 4: 应用到开发库并登记**

```bash
cd apps/api && npx prisma db execute --file prisma/migrations/20261229100000_site_monitor/migration.sql --schema prisma/schema.prisma \
  && npx prisma migrate resolve --applied 20261229100000_site_monitor \
  && npx prisma migrate status
```

预期 `migrate status` 无 pending。

- [ ] **Step 5: seed.ts ALL_TABLES 登记**

`apps/api/prisma/seed.ts:44` 的 `ALL_TABLES` 数组中（按现有字母序就近）加入三行，带注释：

```ts
  'MonitorCamera', 'MonitorAccessToken', 'MonitorAccessLog', // 现场监控（种子不灌数据，登记只为重灌清库一致）
```

- [ ] **Step 6: 提交**

```bash
git add apps/api/prisma/schema.prisma apps/api/prisma/migrations/20261229100000_site_monitor apps/api/prisma/seed.ts
git commit -m "feat(site-monitor): 现场监控三表模型与迁移（摄像机/令牌/访问留痕）"
git log -1 --stat
```

---

### Task 2: Digest 认证 HTTP 工具（TDD）

**Files:**
- Create: `apps/api/src/site-monitor/digest-http.util.ts`
- Test: `apps/api/src/site-monitor/digest-http.util.spec.ts`

**Interfaces:**
- Produces: `digestHttpGet(url, username, password, options?: { timeoutMs?: number; fetchImpl?: DigestFetch }): Promise<{ status: number; contentType: string; body: Buffer }>`、`parseDigestChallenge(header): Record<string, string>`、`buildDigestAuthorization(params, username, password, method, uri, nc?, cnonce?): string`。海康 ISAPI 为 digest 认证（2026-12-28 实测 curl --digest 可用）。

- [ ] **Step 1: 写失败测试**

```ts
import { buildDigestAuthorization, digestHttpGet, parseDigestChallenge } from './digest-http.util';

/** RFC 2617 §3.5 已知答案向量（Mufasa / Circle Of Life） */
const RFC_CHALLENGE = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"';

describe('digest-http.util', () => {
  it('解析挑战参数', () => {
    const p = parseDigestChallenge(RFC_CHALLENGE);
    expect(p.realm).toBe('testrealm@host.com');
    expect(p.nonce).toBe('dcd98b7102dd2f0e8b11d0f600bfb0c093');
    expect(p.qop).toBe('auth,auth-int');
    expect(p.opaque).toBe('5ccc069c403ebaf9f0171e9517f40e41');
  });

  it('RFC 2617 已知答案：response=6629fae49393a05397450978507c4ef1', () => {
    const p = parseDigestChallenge(RFC_CHALLENGE);
    const auth = buildDigestAuthorization(p, 'Mufasa', 'Circle Of Life', 'GET', '/dir/index.html');
    expect(auth).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(auth).toContain('qop=auth');
  });

  it('首请求非 401 直接透传', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    const res = await digestHttpGet('http://cam/picture', 'a', 'b', { fetchImpl: fetchImpl as any });
    expect(res.status).toBe(200);
    expect(res.body.equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('401 挑战后带 Authorization 重发', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({ status: 401, headers: { get: (n: string) => (n === 'www-authenticate' ? RFC_CHALLENGE : null) }, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([9]).buffer });
    const res = await digestHttpGet('http://cam/ISAPI/Streaming/channels/102/picture', 'admin', 'pwd', { fetchImpl: fetchImpl as any });
    expect(res.status).toBe(200);
    const secondInit = fetchImpl.mock.calls[1][1];
    expect((secondInit.headers.Authorization as string).startsWith('Digest ')).toBe(true);
    expect((secondInit.headers.Authorization as string)).toContain('uri="/ISAPI/Streaming/channels/102/picture"');
  });

  it('二次仍 401 抛中文错误；非 Digest 挑战抛中文错误', async () => {
    const twice = jest.fn()
      .mockResolvedValue({ status: 401, headers: { get: (n: string) => (n === 'www-authenticate' ? RFC_CHALLENGE : null) }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: twice as any })).rejects.toThrow('摄像机认证失败');
    const basic = jest.fn().mockResolvedValue({ status: 401, headers: { get: () => 'Basic realm="x"' }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(digestHttpGet('http://cam/', 'a', 'b', { fetchImpl: basic as any })).rejects.toThrow('不支持的认证方式');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- digest-http
```
预期：FAIL（模块不存在）。

- [ ] **Step 3: 实现**

```ts
import * as crypto from 'crypto';

/* RFC 7616 HTTP Digest（MD5 / qop=auth）最小 GET 客户端——海康 ISAPI 默认认证方式。
   2026-12-28 实测：curl --digest 抓图可用；Node fetch 不内建 digest，故自实现一次挑战-应答。 */

export interface DigestFetch {
  (url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{
    status: number;
    headers: { get(name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
}

export interface DigestHttpGetResult {
  status: number;
  contentType: string;
  body: Buffer;
}

function md5(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

/** 解析 WWW-Authenticate: Digest k="v", k2="v2"（键统一小写） */
export function parseDigestChallenge(header: string): Record<string, string> {
  const params: Record<string, string> = {};
  const body = header.replace(/^Digest\s+/i, '');
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([a-zA-Z0-9_-]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) params[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  return params;
}

export function buildDigestAuthorization(
  params: Record<string, string>,
  username: string,
  password: string,
  method: string,
  uri: string,
  nc = '00000001',
  cnonce = '0a4f113b',
): string {
  const realm = params.realm ?? '';
  const nonce = params.nonce ?? '';
  const qop = (params.qop ?? 'auth').split(',')[0].trim();
  const algorithm = (params.algorithm ?? 'MD5').toUpperCase();
  if (algorithm !== 'MD5') throw new Error('摄像机返回了不支持的摘要算法');
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${username}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`,
    'algorithm=MD5', `response="${response}"`,
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (params.opaque) parts.push(`opaque="${params.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

export async function digestHttpGet(
  url: string,
  username: string,
  password: string,
  options: { timeoutMs?: number; fetchImpl?: DigestFetch } = {},
): Promise<DigestHttpGetResult> {
  const doFetch = options.fetchImpl ?? (fetch as unknown as DigestFetch);
  const signal = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const u = new URL(url);
  const requestUri = `${u.pathname}${u.search}`;

  const asResult = async (r: Awaited<ReturnType<DigestFetch>>) => ({
    status: r.status,
    contentType: r.headers.get('content-type') ?? 'application/octet-stream',
    body: Buffer.from(await r.arrayBuffer()),
  });

  const first = await doFetch(url, { headers: {}, signal });
  if (first.status !== 401) return asResult(first);

  const challenge = first.headers.get('www-authenticate') ?? '';
  if (!/^Digest\s+/i.test(challenge)) throw new Error('摄像机返回了不支持的认证方式');
  const auth = buildDigestAuthorization(parseDigestChallenge(challenge), username, password, 'GET', requestUri);
  const second = await doFetch(url, { headers: { Authorization: auth }, signal });
  if (second.status === 401) throw new Error('摄像机认证失败');
  return asResult(second);
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- digest-http
```
预期：5 passed。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/digest-http.util.ts apps/api/src/site-monitor/digest-http.util.spec.ts
git commit -m "feat(site-monitor): digest 认证抓图 HTTP 工具（RFC 7616 MD5 已知答案测试）"
```

---

### Task 3: 快照服务（缓存/超时/阶段闸判定）

**Files:**
- Create: `apps/api/src/site-monitor/site-monitor.service.ts`
- Test: `apps/api/src/site-monitor/site-monitor.service.spec.ts`

**Interfaces:**
- Consumes: `digestHttpGet`（Task 2）、`openPii`（`../common/crypto/sm-field-crypto`）。
- Produces:
  - `SiteMonitorService.getViewState(projectId): Promise<ViewStageState>`，`ViewStageState = { ok: true; project: { id; projectCode; name; stage } } | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' }`
  - `SiteMonitorService.listCamerasForView(): Promise<Array<{ id; name; sortOrder }>>`
  - `SiteMonitorService.getSnapshot(cameraId, quality: 'sub'|'main'): Promise<{ buffer: Buffer; contentType: string }>`（失败抛 `ServiceUnavailableException('画面暂不可用')`）

- [ ] **Step 1: 写失败测试**

```ts
import { ServiceUnavailableException } from '@nestjs/common';
import { SiteMonitorService } from './site-monitor.service';
import * as digestUtil from './digest-http.util';

/** 最小 prisma 桩：本服务只用到 bidProject.findUnique / monitorCamera.findUnique / monitorCamera.findMany */
function makePrisma(over: Record<string, unknown> = {}) {
  return {
    bidProject: { findUnique: jest.fn() },
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    ...over,
  };
}

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '测试项目', stage: 'OPENING' };

describe('SiteMonitorService', () => {
  let digestSpy: jest.SpyInstance;

  beforeEach(() => { digestSpy = jest.spyOn(digestUtil, 'digestHttpGet'); });
  afterEach(() => { jest.restoreAllMocks(); });

  it('阶段闸：OPENING/EVALUATING 放行，其余按 NOT_STARTED/ENDED/NOT_FOUND 归类', async () => {
    const svc = new SiteMonitorService(makePrisma({
      bidProject: { findUnique: jest.fn()
        .mockResolvedValueOnce(OPENING)
        .mockResolvedValueOnce({ ...OPENING, stage: 'EVALUATING' })
        .mockResolvedValueOnce({ ...OPENING, stage: 'SUBMIT' })
        .mockResolvedValueOnce({ ...OPENING, stage: 'ARCHIVED' })
        .mockResolvedValueOnce(null) },
    }) as any);
    expect((await svc.getViewState('p1')).ok).toBe(true);
    expect((await svc.getViewState('p1')).ok).toBe(true);
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'NOT_STARTED' });
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'ENDED' });
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'NOT_FOUND' });
  });

  it('快照：sub 通道走 channelSub，成功返回且 1 秒内第二次命中缓存（只抓一次）', async () => {
    jest.useFakeTimers();
    digestSpy.mockResolvedValue({ status: 200, contentType: 'image/jpeg', body: Buffer.from([1]) });
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: '10.20.194.43', username: 'admin', passwordEnc: 'sm1:xx:yy', channelMain: 101, channelSub: 102, enabled: true }), findMany: jest.fn() },
    }) as any);
    const first = await svc.getSnapshot('c1', 'sub');
    expect(first.buffer.equals(Buffer.from([1]))).toBe(true);
    await svc.getSnapshot('c1', 'sub');
    expect(digestSpy).toHaveBeenCalledTimes(1);
    expect(digestSpy.mock.calls[0][0]).toBe('http://10.20.194.43/ISAPI/Streaming/channels/102/picture');
    jest.useRealTimers();
  });

  it('快照：fetch 抛错/非 200/非图片一律 503 画面暂不可用', async () => {
    digestSpy.mockRejectedValueOnce(new Error('timeout'));
    digestSpy.mockResolvedValueOnce({ status: 404, contentType: 'text/html', body: Buffer.alloc(0) });
    digestSpy.mockResolvedValueOnce({ status: 200, contentType: 'application/json', body: Buffer.alloc(0) });
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: 'h', username: 'u', passwordEnc: 'e', channelSub: 102, channelMain: 101, enabled: true }), findMany: jest.fn() },
    }) as any);
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
    await expect(svc.getSnapshot('c1', 'sub')).rejects.toThrow('画面暂不可用');
  });

  it('并发去重：同键两个在飞请求只抓一次摄像机', async () => {
    let resolveFetch: (v: any) => void;
    digestSpy.mockImplementation(() => new Promise(r => { resolveFetch = r; }));
    const svc = new SiteMonitorService(makePrisma({
      monitorCamera: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', host: 'h', username: 'u', passwordEnc: 'e', channelSub: 102, channelMain: 101, enabled: true }), findMany: jest.fn() },
    }) as any);
    const a = svc.getSnapshot('c1', 'sub');
    const b = svc.getSnapshot('c1', 'sub');
    resolveFetch!({ status: 200, contentType: 'image/jpeg', body: Buffer.from([7]) });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.buffer.equals(rb.buffer)).toBe(true);
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- site-monitor.service
```
预期 FAIL（服务不存在）。

- [ ] **Step 3: 实现**

```ts
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { digestHttpGet } from './digest-http.util';
import { openPii } from '../common/crypto/sm-field-crypto';

/** 阶段闸单源：只有开标中/评标中可看现场画面（spec §5.1——服务端每次实时核验，流标立即断流） */
export const VIEWABLE_STAGES: ReadonlySet<string> = new Set(['OPENING', 'EVALUATING']);

export type ViewStageState =
  | { ok: true; project: { id: string; projectCode: string; name: string; stage: string } }
  | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' };

const SNAPSHOT_CACHE_MS = 1000;

@Injectable()
export class SiteMonitorService {
  private readonly cache = new Map<string, { buffer: Buffer; contentType: string; at: number }>();
  private readonly inflight = new Map<string, Promise<{ buffer: Buffer; contentType: string }>>();

  constructor(private readonly prisma: PrismaService) {}

  async getViewState(projectId: string): Promise<ViewStageState> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, name: true, stage: true },
    });
    if (!project) return { ok: false, reason: 'NOT_FOUND' };
    if (VIEWABLE_STAGES.has(project.stage)) return { ok: true, project };
    return { ok: false, reason: project.stage === 'ARCHIVED' || project.stage === 'ABORTED' ? 'ENDED' : 'NOT_STARTED' };
  }

  async listCamerasForView() {
    return this.prisma.monitorCamera.findMany({
      where: { enabled: true },
      select: { id: true, name: true, sortOrder: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async getSnapshot(cameraId: string, quality: 'sub' | 'main'): Promise<{ buffer: Buffer; contentType: string }> {
    const key = `${cameraId}:${quality}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < SNAPSHOT_CACHE_MS) return { buffer: hit.buffer, contentType: hit.contentType };
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetchSnapshot(cameraId, quality).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    const result = await pending;
    this.cache.set(key, { ...result, at: Date.now() });
    return result;
  }

  private async fetchSnapshot(cameraId: string, quality: 'sub' | 'main') {
    const camera = await this.prisma.monitorCamera.findUnique({ where: { id: cameraId } });
    if (!camera || !camera.enabled) throw new ServiceUnavailableException('画面暂不可用');
    const channel = quality === 'main' ? camera.channelMain : camera.channelSub;
    try {
      const res = await digestHttpGet(
        `http://${camera.host}/ISAPI/Streaming/channels/${channel}/picture`,
        camera.username,
        openPii(camera.passwordEnc) ?? '',
        { timeoutMs: 5000 },
      );
      if (res.status !== 200 || !res.contentType.startsWith('image/')) throw new Error('bad response');
      return { buffer: res.body, contentType: res.contentType.split(';')[0] };
    } catch {
      throw new ServiceUnavailableException('画面暂不可用');
    }
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- site-monitor.service
```
预期 4 passed。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor.service.ts apps/api/src/site-monitor/site-monitor.service.spec.ts
git commit -m "feat(site-monitor): 快照服务——digest 抓图·1秒共享缓存·并发去重·阶段闸判定"
```

---

### Task 4: 令牌服务（签发/校验/吊销/留痕）

**Files:**
- Create: `apps/api/src/site-monitor/monitor-token.service.ts`
- Test: `apps/api/src/site-monitor/monitor-token.service.spec.ts`

**Interfaces:**
- Produces:
  - `hashToken(token: string): string`（sha256 hex）
  - `MonitorTokenService.issue(input: { projectId; note; ttlHours?; actorId; actorName; ip; ua }): Promise<{ id; token; path; expiresAt }>`
  - `MonitorTokenService.validate(token?: string|null): Promise<MonitorAccessTokenRow | null>`（未命中/过期/吊销一律 null——防探测）
  - `MonitorTokenService.revoke(id, actorId, ip, ua): Promise<void>`（重复吊销幂等）
  - `MonitorTokenService.logView(tokenRowId, cameraId, ip, ua): Promise<void>`（同令牌同摄像机每分钟≤1 条；lastViewAt/viewCount 随留痕节奏维护）

- [ ] **Step 1: 写失败测试**

```ts
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MonitorTokenService, hashToken } from './monitor-token.service';

function makePrisma() {
  return {
    bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p1' }) },
    monitorAccessToken: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    monitorAccessLog: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
    auditLog: { create: jest.fn() },
  };
}
const ACTOR = { actorId: 'u1', actorName: '张经办', ip: '1.2.3.4', ua: 'jest' };

describe('MonitorTokenService', () => {
  it('签发：随机令牌只回一次、库存哈希；有效期默认 4h、越界 400；留 issue 留痕+审计', async () => {
    const prisma = makePrisma();
    prisma.monitorAccessToken.create.mockImplementation(({ data }: any) => ({ id: 't1', ...data }));
    const svc = new MonitorTokenService(prisma as any);
    const r = await svc.issue({ projectId: 'p1', note: '集团督导·王监督', ...ACTOR });
    expect(r.path).toBe(`/bid/supervision?t=${r.token}`);
    expect(prisma.monitorAccessToken.create.mock.calls[0][0].data.tokenHash).toBe(hashToken(r.token));
    expect(prisma.monitorAccessToken.create.mock.calls[0][0].data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3.9 * 3600_000);
    expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'SITE_MONITOR_TOKEN_ISSUE', userId: 'u1' }),
    }));
    await expect(svc.issue({ projectId: 'p1', note: 'x', ttlHours: 73, ...ACTOR })).rejects.toThrow(BadRequestException);
    await expect(svc.issue({ projectId: 'p1', note: 'x', ttlHours: 0, ...ACTOR })).rejects.toThrow(BadRequestException);
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValueOnce(null);
    await expect(svc.issue({ projectId: 'nope', note: 'x', ...ACTOR })).rejects.toThrow(NotFoundException);
  });

  it('校验：未命中/过期/吊销一律 null（防探测统一失效）', async () => {
    const prisma = makePrisma();
    const svc = new MonitorTokenService(prisma as any);
    expect(await svc.validate(undefined)).toBeNull();
    (prisma.monitorAccessToken.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 't1', revokedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000), projectId: 'p1' })
      .mockResolvedValueOnce({ id: 't1', revokedAt: null, expiresAt: new Date(Date.now() - 1000), projectId: 'p1' })
      .mockResolvedValueOnce({ id: 't1', revokedAt: null, expiresAt: new Date(Date.now() + 3600_000), projectId: 'p1' });
    expect(await svc.validate('x')).toBeNull();
    expect(await svc.validate('x')).toBeNull();
    expect(await svc.validate('x')).toBeNull();
    expect((await svc.validate('x'))!.id).toBe('t1');
  });

  it('吊销：写 revokedAt+留痕+审计；重复吊销幂等不报错', async () => {
    const prisma = makePrisma();
    prisma.monitorAccessToken.findUnique.mockResolvedValue({ id: 't1', projectId: 'p1', revokedAt: null });
    const svc = new MonitorTokenService(prisma as any);
    await svc.revoke('t1', 'u1', '1.2.3.4', null);
    expect(prisma.auditLog.create).toHaveBeenCalled();
    prisma.monitorAccessToken.updateMany.mockResolvedValue({ count: 0 }); // 第二次：已吊销
    await expect(svc.revoke('t1', 'u1', '1.2.3.4', null)).resolves.toBeUndefined();
    prisma.monitorAccessToken.findUnique.mockResolvedValueOnce(null);
    await expect(svc.revoke('nope', 'u1', '1.2.3.4', null)).rejects.toThrow(NotFoundException);
  });

  it('观看留痕：60 秒内同令牌同摄像机只写一条', async () => {
    const prisma = makePrisma();
    const svc = new MonitorTokenService(prisma as any);
    await svc.logView('t1', 'c1', '1.2.3.4', 'ua');
    expect(prisma.monitorAccessLog.create).toHaveBeenCalledTimes(1);
    prisma.monitorAccessLog.findFirst.mockResolvedValue({ id: 'recent' }); // 命中近 60s
    await svc.logView('t1', 'c1', '1.2.3.4', 'ua');
    expect(prisma.monitorAccessLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.monitorAccessToken.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 't1' }, data: expect.objectContaining({ viewCount: { increment: 1 } }),
    }));
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- monitor-token
```

- [ ] **Step 3: 实现**

```ts
import * as crypto from 'crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const DEFAULT_TTL_HOURS = 4;
const MAX_TTL_HOURS = 72;

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface IssueTokenInput {
  projectId: string;
  note: string;
  ttlHours?: number;
  actorId: string;
  actorName: string;
  ip: string | null;
  ua: string | null;
}

@Injectable()
export class MonitorTokenService {
  constructor(private readonly prisma: PrismaService) {}

  async issue(input: IssueTokenInput) {
    const ttl = input.ttlHours ?? DEFAULT_TTL_HOURS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_HOURS) {
      throw new BadRequestException('有效期须为 1~72 小时内的整数');
    }
    const project = await this.prisma.bidProject.findUnique({ where: { id: input.projectId }, select: { id: true } });
    if (!project) throw new NotFoundException('关联的投标项目不存在');
    if (!input.note?.trim()) throw new BadRequestException('发放对象说明不能为空');

    const token = crypto.randomBytes(24).toString('base64url');
    const row = await this.prisma.monitorAccessToken.create({
      data: {
        tokenHash: hashToken(token),
        projectId: input.projectId,
        note: input.note.trim(),
        createdById: input.actorId,
        createdByName: input.actorName,
        expiresAt: new Date(Date.now() + ttl * 3600_000),
      },
    });
    await this.prisma.monitorAccessLog.create({ data: { tokenId: row.id, action: 'issue', ip: input.ip ?? '', ua: input.ua ?? null } });
    await this.prisma.auditLog.create({
      data: {
        userId: input.actorId,
        action: 'SITE_MONITOR_TOKEN_ISSUE',
        resourceType: 'monitor_access_token',
        resourceId: row.id,
        details: { projectId: input.projectId, note: input.note.trim(), ttlHours: ttl },
        ipAddress: input.ip ?? null,
        userAgent: input.ua ?? null,
      },
    });
    // 完整令牌只在签发响应出现这一次（库中无明文）
    return { id: row.id, token, path: `/bid/supervision?t=${token}`, expiresAt: row.expiresAt.toISOString() };
  }

  async validate(token: string | null | undefined) {
    if (!token) return null;
    const row = await this.prisma.monitorAccessToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) return null;
    return row;
  }

  async revoke(id: string, actorId: string, ip: string | null, ua: string | null) {
    const row = await this.prisma.monitorAccessToken.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('链接不存在');
    const updated = await this.prisma.monitorAccessToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (updated.count > 0) {
      await this.prisma.monitorAccessLog.create({ data: { tokenId: id, action: 'revoke', ip: ip ?? '', ua: ua ?? null } });
      await this.prisma.auditLog.create({
        data: {
          userId: actorId, action: 'SITE_MONITOR_TOKEN_REVOKE', resourceType: 'monitor_access_token', resourceId: id,
          details: { projectId: row.projectId }, ipAddress: ip ?? null, userAgent: ua ?? null,
        },
      });
    } // 已吊销则幂等返回
  }

  /** 观看留痕：同令牌同摄像机每分钟至多 1 条（防轮询刷表）；lastViewAt/viewCount 与留痕同节奏维护 */
  async logView(tokenRowId: string, cameraId: string, ip: string, ua: string | null) {
    const recent = await this.prisma.monitorAccessLog.findFirst({
      where: { tokenId: tokenRowId, cameraId, action: 'view', createdAt: { gte: new Date(Date.now() - 60_000) } },
      select: { id: true },
    });
    if (recent) return;
    await this.prisma.monitorAccessLog.create({ data: { tokenId: tokenRowId, cameraId, action: 'view', ip, ua: ua ? ua.slice(0, 200) : null } });
    await this.prisma.monitorAccessToken.update({ where: { id: tokenRowId }, data: { lastViewAt: new Date(), viewCount: { increment: 1 } } });
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- monitor-token
```
预期 4 passed。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/monitor-token.service.ts apps/api/src/site-monitor/monitor-token.service.spec.ts
git commit -m "feat(site-monitor): 监督令牌服务——哈希落库/防探测校验/吊销审计/观看留痕去重"
```

---

### Task 5: 管理端控制器（摄像机 CRUD·连通性测试·令牌·访问记录）

**Files:**
- Create: `apps/api/src/site-monitor/site-monitor-admin.controller.ts`
- Test: `apps/api/src/site-monitor/site-monitor-admin.controller.spec.ts`

**Interfaces:**
- Consumes: `SiteMonitorService.getSnapshot`（连通性测试）、`MonitorTokenService.issue/revoke`、`sealPii`。
- Produces（路由前缀 `/api/site-monitor`，全部 `@Roles('staff','leader','admin')`）：
  - `GET cameras` → `Array<{id,name,host,username,channelMain,channelSub,enabled,sortOrder,createdAt}>`（无任何密码字段）
  - `POST cameras` `{name,host,username,password,channelMain?,channelSub?,sortOrder?}` → 同上单行
  - `PATCH cameras/:id`（password 可选，全 `*` 视为未修改）→ 单行
  - `DELETE cameras/:id`
  - `POST cameras/:id/test` → `{ok:true,contentType,sizeBytes}`（诊断：不走阶段闸，失败 503）
  - `GET projects?keyword=` → `Array<{id,projectCode,name,stage}>`（签发表单选项目）
  - `POST tokens` `{projectId,note,ttlHours?}` → `{id,url路径,expiresAt}`（令牌只回一次）
  - `GET tokens` → 列表（无令牌本体）
  - `POST tokens/:id/revoke`
  - `GET tokens/:id/access-log` → `Array<{id,cameraId,action,ip,createdAt}>`

- [ ] **Step 1: 写失败测试**（控制器单测：mock 两个服务，验证 DTO 校验、密码掩码语义、角色装饰器）

```ts
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { SiteMonitorAdminController } from './site-monitor-admin.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { sealPii } from '../common/crypto/sm-field-crypto';

describe('SiteMonitorAdminController', () => {
  const svc = { getSnapshot: jest.fn(), getViewState: jest.fn(), listCamerasForView: jest.fn() };
  const tok = { issue: jest.fn(), revoke: jest.fn() };
  const prisma = {
    monitorCamera: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    monitorAccessToken: { findMany: jest.fn() },
    monitorAccessLog: { findMany: jest.fn() },
    bidProject: { findMany: jest.fn() },
  };
  let ctrl: SiteMonitorAdminController;

  beforeAll(async () => {
    const ref = Test.createTestingModule({ controllers: [SiteMonitorAdminController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : prisma))
      .compile();
    ctrl = ref.get(SiteMonitorAdminController);
  });

  it('类级 @Roles 收口 staff/leader/admin（防漂移）', () => {
    const meta = Reflect.getMetadata(ROLES_KEY, SiteMonitorAdminController);
    expect([...meta].sort()).toEqual(['admin', 'leader', 'staff']);
  });

  it('新增摄像机：密码 sealPii 落库、响应不含密码字段', async () => {
    prisma.monitorCamera.create.mockImplementationOnce(({ data }: any) => ({ id: 'c1', ...data }));
    const row = await ctrl.create({ name: '开标室', host: '10.20.194.43', username: 'admin', password: 'spec-camera-password' } as any);
    const stored = prisma.monitorCamera.create.mock.calls[0][0].data;
    expect(stored.passwordEnc).not.toBe('spec-camera-password');
    expect(stored.passwordEnc.length).toBeGreaterThan(10);
    expect(row.passwordEnc).toBeUndefined();
    expect(row.password).toBeUndefined();
  });

  it('修改摄像机：密码全 * 视为未修改（不动 passwordEnc）；新密码重新密封', async () => {
    prisma.monitorCamera.update.mockImplementationOnce(({ data }: any) => ({ id: 'c1', name: 'n', ...data }));
    await ctrl.update('c1', { name: '评标室', password: '********' } as any);
    expect(prisma.monitorCamera.update.mock.calls[0][0].data.passwordEnc).toBeUndefined();
    await ctrl.update('c1', { name: '评标室', password: 'NewPass1' } as any);
    expect(prisma.monitorCamera.update.mock.calls[1][0].data.passwordEnc).not.toBeUndefined();
  });

  it('连通性测试：走 sub 快照、不走阶段闸、成功回一帧元数据', async () => {
    svc.getSnapshot.mockResolvedValueOnce({ buffer: Buffer.alloc(10), contentType: 'image/jpeg' });
    const r = await ctrl.testCamera('c1');
    expect(r).toEqual({ ok: true, contentType: 'image/jpeg', sizeBytes: 10 });
    expect(svc.getSnapshot).toHaveBeenCalledWith('c1', 'sub');
  });

  it('签发令牌：透传经办身份并回一次性路径', async () => {
    tok.issue.mockResolvedValueOnce({ id: 't1', token: 'abc', path: '/bid/supervision?t=abc', expiresAt: '2030-01-01T00:00:00.000Z' });
    const r = await ctrl.issueToken({ projectId: 'p1', note: '督导', ttlHours: 4 } as any, { user: { sub: 'u1', displayName: '张经办' }, headers: {}, ip: '1.1.1.1' } as any);
    expect(tok.issue).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', actorId: 'u1', actorName: '张经办' }));
    expect(r.path).toContain('/bid/supervision?t=');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- site-monitor-admin.controller
```

- [ ] **Step 3: 实现**

```ts
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Request } from 'express';
import { Roles } from '../common/decorators/roles.decorator';
import { sealPii } from '../common/crypto/sm-field-crypto';
import { getClientIp } from '../common/client-ip.util';
import { PrismaService } from '../prisma/prisma.service';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

export class CreateCameraDto {
  @IsString() @MinLength(1) @MaxLength(60) name!: string;
  @IsString() @Matches(/^[A-Za-z0-9._:-]+$/, { message: '摄像机地址只能是 IP 或主机名' }) host!: string;
  @IsString() @MinLength(1) @MaxLength(60) username!: string;
  @IsString() @MinLength(1) @MaxLength(64) password!: string;
  @IsOptional() @IsInt() channelMain?: number;
  @IsOptional() @IsInt() channelSub?: number;
  @IsOptional() @IsInt() sortOrder?: number;
}

export class UpdateCameraDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) name?: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9._:-]+$/, { message: '摄像机地址只能是 IP 或主机名' }) host?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) username?: string;
  /** 全 * 的掩码回声=未修改 */
  @IsOptional() @IsString() @MaxLength(64) password?: string;
  @IsOptional() @IsInt() channelMain?: number;
  @IsOptional() @IsInt() channelSub?: number;
  @IsOptional() @IsInt() sortOrder?: number;
  @IsOptional() enabled?: boolean;
}

export class IssueTokenDto {
  @IsString() @MinLength(1) projectId!: string;
  @IsString() @MinLength(2) @MaxLength(60) note!: string;
  @IsOptional() @IsInt() ttlHours?: number;
}

const CAMERA_SELECT = { id: true, name: true, host: true, username: true, channelMain: true, channelSub: true, enabled: true, sortOrder: true, createdAt: true } as const;
const reqMeta = (req: Request) => ({
  ip: getClientIp(req) ?? null,
  ua: (req.headers['user-agent'] as string) ?? null,
  actorId: (req as any).user?.sub ?? '',
  actorName: (req as any).user?.displayName ?? (req as any).user?.username ?? '',
});

@ApiTags('现场监控')
@Controller('site-monitor')
@Roles('staff', 'leader', 'admin')
export class SiteMonitorAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
  ) {}

  @Get('cameras')
  @ApiOperation({ summary: '摄像机列表（管理面）' })
  async list() {
    return this.prisma.monitorCamera.findMany({ select: CAMERA_SELECT, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  }

  @Post('cameras')
  @ApiOperation({ summary: '新增摄像机（凭据加密落库）' })
  async create(@Body() dto: CreateCameraDto) {
    const { password, ...rest } = dto;
    return this.prisma.monitorCamera.create({ data: { ...rest, passwordEnc: sealPii(password) ?? '' }, select: CAMERA_SELECT });
  }

  @Patch('cameras/:id')
  @ApiOperation({ summary: '修改摄像机（密码掩码回声视为未修改）' })
  async update(@Param('id') id: string, @Body() dto: UpdateCameraDto) {
    const data: Record<string, unknown> = { ...dto };
    delete data.password;
    if (dto.password && !/^\*+$/.test(dto.password)) data.passwordEnc = sealPii(dto.password);
    return this.prisma.monitorCamera.update({ where: { id }, data, select: CAMERA_SELECT });
  }

  @Delete('cameras/:id')
  @ApiOperation({ summary: '删除摄像机' })
  async remove(@Param('id') id: string) {
    await this.prisma.monitorCamera.delete({ where: { id } });
    return { ok: true };
  }

  @Post('cameras/:id/test')
  @ApiOperation({ summary: '摄像机连通性测试（拉一帧，不走阶段闸）' })
  async testCamera(@Param('id') id: string) {
    const snap = await this.monitor.getSnapshot(id, 'sub');
    return { ok: true, contentType: snap.contentType, sizeBytes: snap.buffer.length };
  }

  @Get('projects')
  @ApiOperation({ summary: '可关联的投标项目（签发链接选择器）' })
  async projects(@Query('keyword') keyword?: string) {
    return this.prisma.bidProject.findMany({
      where: keyword ? { OR: [{ projectCode: { contains: keyword } }, { name: { contains: keyword } }] } : undefined,
      select: { id: true, projectCode: true, name: true, stage: true },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
  }

  @Post('tokens')
  @ApiOperation({ summary: '签发监督观看链接（令牌只返回一次）' })
  async issueToken(@Body() dto: IssueTokenDto, @Req() req: Request) {
    const meta = reqMeta(req);
    const r = await this.tokens.issue({ ...dto, ...meta });
    return { id: r.id, path: r.path, expiresAt: r.expiresAt };
  }

  @Get('tokens')
  @ApiOperation({ summary: '监督链接列表（不含令牌本体）' })
  async listTokens() {
    const rows = await this.prisma.monitorAccessToken.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const projects = await this.prisma.bidProject.findMany({
      where: { id: { in: [...new Set(rows.map(r => r.projectId))] } },
      select: { id: true, projectCode: true, name: true },
    });
    const pmap = new Map(projects.map(p => [p.id, p]));
    return rows.map(r => ({
      id: r.id,
      projectId: r.projectId,
      projectCode: pmap.get(r.projectId)?.projectCode ?? null,
      projectName: pmap.get(r.projectId)?.name ?? null,
      note: r.note,
      createdByName: r.createdByName,
      expiresAt: r.expiresAt.toISOString(),
      revokedAt: r.revokedAt?.toISOString() ?? null,
      lastViewAt: r.lastViewAt?.toISOString() ?? null,
      viewCount: r.viewCount,
    }));
  }

  @Post('tokens/:id/revoke')
  @ApiOperation({ summary: '吊销监督观看链接' })
  async revoke(@Param('id') id: string, @Req() req: Request) {
    const meta = reqMeta(req);
    await this.tokens.revoke(id, meta.actorId, meta.ip, meta.ua);
    return { ok: true };
  }

  @Get('tokens/:id/access-log')
  @ApiOperation({ summary: '监督链接访问记录' })
  async accessLog(@Param('id') id: string) {
    const rows = await this.prisma.monitorAccessLog.findMany({ where: { tokenId: id }, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map(r => ({ id: r.id, cameraId: r.cameraId, action: r.action, ip: r.ip, createdAt: r.createdAt.toISOString() }));
  }
}
```

（`ServiceUnavailableException` 导入供 lint 通过——若未用则去掉。`testCamera` 依赖 `monitor.getSnapshot` 抛 503 即透传。）

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- site-monitor-admin.controller
```
预期 5 passed。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor-admin.controller.ts apps/api/src/site-monitor/site-monitor-admin.controller.spec.ts
git commit -m "feat(site-monitor): 管理端——摄像机CRUD/连通性测试/项目选择器/令牌签发吊销/访问记录"
```

---

### Task 6: 观看端控制器（@OptionalAuth 双通道 + 阶段闸）

**Files:**
- Create: `apps/api/src/site-monitor/site-monitor-view.controller.ts`
- Test: `apps/api/src/site-monitor/site-monitor-view.controller.spec.ts`

**Interfaces:**
- Consumes: `SiteMonitorService.getViewState/listCamerasForView/getSnapshot`、`MonitorTokenService.validate/logView`、`OptionalAuth`（`../common/decorators/optional-auth.decorator`）。
- Produces:
  - `GET /api/site-monitor/view?t=…`（令牌）或 `?projectId=…`（内部登录）→ `{ status: 'OK'|'NOT_STARTED'|'ENDED'|'INVALID', project?, cameras, expiresAt?, note? }`（INVALID 时 cameras 恒空——防探测）
  - `GET /api/site-monitor/view/cameras/:id/snapshot?t=…&q=sub|main` 或 `?projectId=…` → JPEG 二进制（`no-store`）；阶段不可看 409 中文；令牌失效 401 中文

- [ ] **Step 1: 写失败测试**

```ts
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

const OPENING = { id: 'p1', projectCode: 'SWHI-TP-1', name: '谈判采购001', stage: 'OPENING' };

describe('SiteMonitorViewController', () => {
  const svc = { getViewState: jest.fn(), listCamerasForView: jest.fn(), getSnapshot: jest.fn() };
  const tok = { validate: jest.fn(), logView: jest.fn() };
  let ctrl: SiteMonitorViewController;
  const res = { setHeader: jest.fn() } as any;

  beforeAll(async () => {
    const ref = Test.createTestingModule({ controllers: [SiteMonitorViewController] })
      .useMocker((token) => (token === SiteMonitorService ? svc : token === MonitorTokenService ? tok : ({} as any)))
      .compile();
    ctrl = ref.get(SiteMonitorViewController);
  });

  beforeEach(() => { jest.resetAllMocks(); });

  it('令牌通道：有效令牌 → OK + 摄像机 + 失效时刻；无效令牌 → INVALID 且不吐摄像机（防探测）', async () => {
    tok.validate.mockResolvedValueOnce({ id: 't1', projectId: 'p1', note: '督导', expiresAt: new Date('2030-01-01T00:00:00Z') });
    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValueOnce([{ id: 'c1', name: '开标室', sortOrder: 0 }]);
    const ok = await ctrl.getView('TOKEN', undefined, {} as any);
    expect(ok.status).toBe('OK');
    expect(ok.cameras).toHaveLength(1);
    expect(ok.expiresAt).toBe('2030-01-01T00:00:00.000Z');

    tok.validate.mockResolvedValueOnce(null);
    const bad = await ctrl.getView('wrong', undefined, {} as any);
    expect(bad).toEqual({ status: 'INVALID', cameras: [] });
  });

  it('内部通道：登录内部角色 + projectId 可看；未登录且无令牌 → INVALID', async () => {
    svc.getViewState.mockResolvedValue({ ok: true, project: OPENING });
    svc.listCamerasForView.mockResolvedValue([]);
    const ok = await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'staff' } } as any);
    expect(ok.status).toBe('OK');
    expect(ok.expiresAt).toBeNull();
    const anon = await ctrl.getView(undefined, undefined, {} as any);
    expect(anon.status).toBe('INVALID');
    const noRole = await ctrl.getView(undefined, 'p1', { user: { sub: 'u1', role: 'supplier' } } as any);
    expect(noRole.status).toBe('INVALID');
  });

  it('快照：阶段闸 NOT_STARTED/ENDED → 409 中文；令牌通道写观看留痕；响应 no-store', async () => {
    tok.validate.mockResolvedValue({ id: 't1', projectId: 'p1', expiresAt: new Date(Date.now() + 3600_000) });
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'NOT_STARTED' });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow('尚未开标，画面未开放');
    svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'ENDED' });
    await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow(ConflictException);

    svc.getViewState.mockResolvedValueOnce({ ok: true, project: OPENING });
    svc.getSnapshot.mockResolvedValueOnce({ buffer: Buffer.from([1]), contentType: 'image/jpeg' });
    const buf = await ctrl.getSnapshot('c1', 'TOKEN', undefined, 'main', { headers: {} } as any, res);
    expect(buf).toBeDefined();
    expect(svc.getSnapshot).toHaveBeenCalledWith('c1', 'main');
    expect(tok.logView).toHaveBeenCalledWith('t1', 'c1', expect.any(String), null);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

    tok.validate.mockResolvedValueOnce(null);
    await expect(ctrl.getSnapshot('c1', 'bad', undefined, undefined, {} as any, res)).rejects.toThrow(UnauthorizedException);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- site-monitor-view.controller
```

- [ ] **Step 3: 实现**

```ts
import { ConflictException, Controller, Get, Param, Query, Req, Res, StreamableFile, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { OptionalAuth } from '../common/decorators/optional-auth.decorator';
import { getClientIp } from '../common/client-ip.util';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

const INTERNAL_ROLES = ['admin', 'bid_host', 'leader', 'staff'];
type Channel =
  | { kind: 'token'; projectId: string; row: { id: string; note: string; expiresAt: Date } }
  | { kind: 'internal'; projectId: string }
  | { kind: 'invalid' };

@ApiTags('现场监控')
@Controller('site-monitor')
export class SiteMonitorViewController {
  constructor(
    private readonly monitor: SiteMonitorService,
    private readonly tokens: MonitorTokenService,
  ) {}

  /** 双通道（spec §6.2）：t 令牌免登录；否则须内部登录 + projectId。两者同权同尺（阶段闸），互不放宽。 */
  private async resolveChannel(t: string | undefined, projectId: string | undefined, req: Request): Promise<Channel> {
    if (t) {
      const row = await this.tokens.validate(t);
      return row ? { kind: 'token', projectId: row.projectId, row } : { kind: 'invalid' };
    }
    const user = (req as any).user;
    if (user && INTERNAL_ROLES.includes(user.role) && projectId) return { kind: 'internal', projectId };
    return { kind: 'invalid' };
  }

  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('view')
  @ApiOperation({ summary: '观看会话信息（监督令牌或内部登录）' })
  async getView(@Query('t') t?: string, @Query('projectId') projectId?: string, @Req() req: Request = {} as Request) {
    const channel = await this.resolveChannel(t, projectId, req);
    if (channel.kind === 'invalid') return { status: 'INVALID' as const, cameras: [] };
    const state = await this.monitor.getViewState(channel.projectId);
    if (!state.ok) return { status: state.reason === 'ENDED' ? 'ENDED' as const : 'NOT_STARTED' as const, cameras: [] };
    const cameras = await this.monitor.listCamerasForView();
    return {
      status: 'OK' as const,
      project: { projectCode: state.project.projectCode, name: state.project.name },
      cameras,
      expiresAt: channel.kind === 'token' ? channel.row.expiresAt.toISOString() : null,
      note: channel.kind === 'token' ? channel.row.note : null,
    };
  }

  @OptionalAuth()
  @Throttle({ default: { limit: 240, ttl: 60000 } })
  @Get('view/cameras/:id/snapshot')
  @ApiOperation({ summary: '现场画面快照（监督令牌或内部登录）' })
  async getSnapshot(
    @Param('id') id: string,
    @Query('t') t?: string,
    @Query('projectId') projectId?: string,
    @Query('q') q?: string,
    @Req() req: Request = {} as Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const channel = await this.resolveChannel(t, projectId, req);
    if (channel.kind === 'invalid') throw new UnauthorizedException('链接已失效，请联系经办人');
    const state = await this.monitor.getViewState(channel.projectId);
    if (!state.ok) {
      throw new ConflictException(state.reason === 'ENDED' ? '开评标已结束，画面已关闭' : '尚未开标，画面未开放');
    }
    const quality = q === 'main' ? 'main' : 'sub';
    const snap = await this.monitor.getSnapshot(id, quality);
    if (channel.kind === 'token') {
      await this.tokens.logView(channel.row.id, id, getClientIp(req) ?? '', (req.headers['user-agent'] as string) ?? null);
    }
    res?.setHeader('Content-Type', snap.contentType);
    res?.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(snap.buffer);
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- site-monitor-view.controller
```
预期 3 passed。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor-view.controller.ts apps/api/src/site-monitor/site-monitor-view.controller.spec.ts
git commit -m "feat(site-monitor): 观看端——OptionalAuth 双通道/阶段闸实时核验/令牌留痕/no-store"
```

---

### Task 7: 模块注册与三处登记

**Files:**
- Create: `apps/api/src/site-monitor/site-monitor.module.ts`
- Modify: `apps/api/src/app.module.ts`（imports 加 SiteMonitorModule）
- Modify: `apps/api/src/operation-log/operation-log.filter.ts`（DEFAULT_EXCLUDE_PATHS）
- Modify: `apps/api/src/operation-log/sensitive-routes.ts`（SENSITIVE_ROUTE_RULES）
- Modify: `apps/api/src/logging/action-labels.ts`（ROUTE_MODULE_LABELS）

**Interfaces:**
- Produces: 已装配的 `SiteMonitorModule`（controllers: Admin+View；providers: SiteMonitorService/MonitorTokenService/PrismaService 全局）。

- [ ] **Step 1: 模块文件**

```ts
import { Module } from '@nestjs/common';
import { SiteMonitorAdminController } from './site-monitor-admin.controller';
import { SiteMonitorViewController } from './site-monitor-view.controller';
import { SiteMonitorService } from './site-monitor.service';
import { MonitorTokenService } from './monitor-token.service';

@Module({
  controllers: [SiteMonitorAdminController, SiteMonitorViewController],
  providers: [SiteMonitorService, MonitorTokenService],
})
export class SiteMonitorModule {}
```

- [ ] **Step 2: app.module.ts 注册**

`apps/api/src/app.module.ts`：`import { SiteMonitorModule } from './site-monitor/site-monitor.module';` 并在 `imports` 数组（`CaModule` 附近）加入 `SiteMonitorModule,`。

- [ ] **Step 3: 操作日志排除表**

`src/operation-log/operation-log.filter.ts` 的 `DEFAULT_EXCLUDE_PATHS` 高频轮询段加一行：

```ts
  { method: 'GET', path: '/api/site-monitor/view' }, // 现场监控快照 2s 轮询（令牌页/监督视图区块，前缀含 /view 与 /view/cameras/:id/snapshot）；观看审计由 MonitorAccessLog 承担
```

- [ ] **Step 4: 敏感键登记**

`src/operation-log/sensitive-routes.ts` 的 `SENSITIVE_ROUTE_RULES` 追加：

```ts
  // 现场监控监督令牌（2026-12-29）：观看会话与快照的 ?t= 是访问凭据，落库恒 ***
  { method: 'GET', path: '/api/site-monitor/view', queryKeys: ['t'] },
  { method: 'GET', path: '/api/site-monitor/view/cameras/:id/snapshot', queryKeys: ['t'] },
```

- [ ] **Step 5: 动作标签控制器键**

`src/logging/action-labels.ts` 的 `ROUTE_MODULE_LABELS`（键按字母序）加：

```ts
  'site-monitor': '现场监控',
```

- [ ] **Step 6: 跑受影响守卫与启动烟测**

```bash
pnpm --filter api test -- operation-log sensitive-routes action-labels api-operation-summary exception-copy
pnpm --filter api test -- site-monitor
cd apps/api && npx tsc --noEmit
```
预期全绿（api-operation-summary 认中文摘要；exception-copy 认中文异常）。

- [ ] **Step 7: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor.module.ts apps/api/src/app.module.ts apps/api/src/operation-log/operation-log.filter.ts apps/api/src/operation-log/sensitive-routes.ts apps/api/src/logging/action-labels.ts
git commit -m "feat(site-monitor): 模块装配与三处登记（轮询排除/敏感键t/控制器中文名）"
```

---

### Task 8: e2e——管理 CRUD + 令牌全链路 + 阶段流转断流

**Files:**
- Test: `apps/api/test/site-monitor.e2e-spec.ts`

**Interfaces:**
- Consumes: Task 1 表、Task 5/6 端点、seed 账号 `Swhi-CGZX-05`（staff，密码 `Swhi-CGZX-05@2026`，X-Portal: web）。

- [ ] **Step 1: 写 e2e**（快照 stub 掉外呼——CI 无摄像机）

```ts
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SiteMonitorService } from '../src/site-monitor/site-monitor.service';

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', portal).send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('现场监控 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let cameraId: string;
  let projectId: string;
  let tokenPath: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    // 摄像机外呼 stub：CI 无 10.20.194.x 可达
    jest.spyOn(app.get(SiteMonitorService), 'getSnapshot').mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff]), contentType: 'image/jpeg' });
    await app.init();
    prisma = app.get(PrismaService);
    staffCookie = await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');

    const project = await prisma.bidProject.create({
      data: { projectCode: 'E2E-SM-1', name: '现场监控e2e项目', stage: 'OPENING', deadline: new Date(Date.now() + 86400000), openTime: new Date(Date.now() - 3600000) },
    });
    projectId = project.id;
  });

  afterAll(async () => {
    await prisma.monitorAccessLog.deleteMany({});
    await prisma.monitorAccessToken.deleteMany({ where: { projectId } });
    await prisma.monitorCamera.deleteMany({ where: { id: cameraId } });
    await prisma.bidProject.delete({ where: { id: projectId } }).catch(() => undefined);
    await app.close();
  });

  it('摄像机 CRUD + 凭据不出服务端', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/site-monitor/cameras')
      .set('Cookie', staffCookie).set('X-Portal', 'web')
      .send({ name: 'e2e摄像机', host: '10.20.194.43', username: 'admin', password: 'e2e-camera-password' })
      .expect(201);
    expect(created.body.passwordEnc).toBeUndefined();
    cameraId = created.body.id;
    await request(app.getHttpServer())
      .patch(`/api/site-monitor/cameras/${cameraId}`)
      .set('Cookie', staffCookie).set('X-Portal', 'web')
      .send({ name: 'e2e摄像机2', password: '********' }) // 掩码回声=不改
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/site-monitor/cameras/${cameraId}/test`)
      .set('Cookie', staffCookie).set('X-Portal', 'web')
      .expect(201).expect((r) => expect(r.body.ok).toBe(true));
  });

  it('签发令牌 → 令牌页取会话与快照（OPENING 放行）→ 留痕', async () => {
    const issued = await request(app.getHttpServer())
      .post('/api/site-monitor/tokens')
      .set('Cookie', staffCookie).set('X-Portal', 'web')
      .send({ projectId, note: 'e2e督导', ttlHours: 2 })
      .expect(201);
    tokenPath = issued.body.path; // /bid/supervision?t=xxx
    const t = new URLSearchParams(tokenPath.split('?')[1]).get('t')!;

    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200)
      .expect((r) => { expect(r.body.status).toBe('OK'); expect(r.body.cameras).toHaveLength(1); });
    const snap = await request(app.getHttpServer()).get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(200);
    expect(snap.headers['content-type']).toContain('image/jpeg');
    expect(snap.headers['cache-control']).toBe('no-store');
    const logs = await prisma.monitorAccessLog.findMany({ where: { action: 'view' } });
    expect(logs.length).toBeGreaterThanOrEqual(1);
  });

  it('阶段流转断流：ARCHIVED → 会话 ENDED、快照 409；回 OPENING 恢复；吊销后 INVALID/401', async () => {
    const t = new URLSearchParams(tokenPath.split('?')[1]).get('t')!;
    await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'ARCHIVED' } });
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('ENDED'));
    await request(app.getHttpServer()).get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(409);
    await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'OPENING' } });
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('OK'));

    const tokens = await request(app.getHttpServer()).get('/api/site-monitor/tokens').set('Cookie', staffCookie).set('X-Portal', 'web').expect(200);
    await request(app.getHttpServer()).post(`/api/site-monitor/tokens/${tokens.body[0].id}/revoke`).set('Cookie', staffCookie).set('X-Portal', 'web').expect(201);
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect((r) => expect(r.body.status).toBe('INVALID'));
    await request(app.getHttpServer()).get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(401);
  });

  it('内部通道：登录+projectId 可看；匿名不带令牌 INVALID', async () => {
    await request(app.getHttpServer()).get(`/api/site-monitor/view?projectId=${projectId}`).set('Cookie', staffCookie).set('X-Portal', 'web')
      .expect(200).expect((r) => expect(r.body.status).toBe('OK'));
    await request(app.getHttpServer()).get(`/api/site-monitor/view?projectId=${projectId}`)
      .expect(200).expect((r) => expect(r.body.status).toBe('INVALID'));
  });
});
```

注意：`bidProject.create` 必填字段以 `schema.prisma` 为准——跑挂了就按报错补字段（deadline/openTime/procurementMethod 等），不要绕过验证管道。

- [ ] **Step 2: 跑 e2e（本机）**

```bash
pnpm --filter api test:e2e -- site-monitor
```
预期 4 passed。失败先看是夹具字段问题还是守卫拦截（curl 调试须带 `X-Portal` 头——CLAUDE.md 排障口径）。

- [ ] **Step 3: 提交**

```bash
git add apps/api/test/site-monitor.e2e-spec.ts
git commit -m "test(site-monitor): e2e——管理CRUD/令牌全链路/阶段断流/内部通道"
```

---

### Task 9: :3005 管理页（/site-monitor + 菜单）

**Files:**
- Create: `apps/web/src/lib/api/site-monitor.ts`
- Create: `apps/web/src/app/(main)/site-monitor/page.tsx`
- Modify: `apps/web/src/components/app-shell.tsx`（系统管理组加菜单项）

**Interfaces:**
- Consumes: Task 5/6 端点；`api`（`@/lib/api`，`api.get<T>(path)` / `api.post<T>(path, body)` / `api.patch<T>(path, body)`）；`Modal`（`@/components/workbench/modal`，带 `icon` prop）；`copyToClipboard`（`@/lib/copy-to-clipboard`，返回布尔须按真实结果反馈）；`toast`（sonner）；`portalURL`（`@water-erp/config`，`portalURL('bid', path)` 拼完整监督链接）。
- Produces: `siteMonitorApi` 封装（供页面用；类型 `MonitorCameraRow`/`MonitorTokenRow`/`IssueResult`）。

**UI 前置：动手前调用 `cgzxui` skill。**

- [ ] **Step 1: API 封装**

```ts
import { api } from '../api';

export interface MonitorCameraRow {
  id: string; name: string; host: string; username: string;
  channelMain: number; channelSub: number; enabled: boolean; sortOrder: number; createdAt: string;
}
export interface MonitorProjectOption { id: string; projectCode: string; name: string; stage: string }
export interface MonitorTokenRow {
  id: string; projectId: string; projectCode: string | null; projectName: string | null; note: string;
  createdByName: string; expiresAt: string; revokedAt: string | null; lastViewAt: string | null; viewCount: number;
}
export interface IssueResult { id: string; path: string; expiresAt: string }
export interface AccessLogRow { id: string; cameraId: string | null; action: string; ip: string; createdAt: string }

export type CameraFormValues = {
  name: string; host: string; username: string; password?: string;
  channelMain?: number; channelSub?: number; sortOrder?: number;
};

export const siteMonitorApi = {
  listCameras: () => api.get<MonitorCameraRow[]>('/site-monitor/cameras'),
  createCamera: (data: CameraFormValues) => api.post<MonitorCameraRow>('/site-monitor/cameras', data),
  updateCamera: (id: string, data: Partial<CameraFormValues> & { enabled?: boolean }) => api.patch<MonitorCameraRow>(`/site-monitor/cameras/${id}`, data),
  deleteCamera: (id: string) => api.delete(`/site-monitor/cameras/${id}`),
  testCamera: (id: string) => api.post<{ ok: boolean; contentType: string; sizeBytes: number }>(`/site-monitor/cameras/${id}/test`, {}),
  listProjects: (keyword?: string) => api.get<MonitorProjectOption[]>(`/site-monitor/projects${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''}`),
  issueToken: (data: { projectId: string; note: string; ttlHours: number }) => api.post<IssueResult>('/site-monitor/tokens', data),
  listTokens: () => api.get<MonitorTokenRow[]>('/site-monitor/tokens'),
  revokeToken: (id: string) => api.post<{ ok: boolean }>(`/site-monitor/tokens/${id}/revoke`, {}),
  accessLog: (id: string) => api.get<AccessLogRow[]>(`/site-monitor/tokens/${id}/access-log`),
};
```

（`api.delete` 若签名带泛型按现有用法对齐——参考 `src/lib/api/` 下任一文件的 delete 调用。）

- [ ] **Step 2: 页面**（要点，完整实现按 cgzxui；结构三段）

页面骨架（`'use client'`）：

```tsx
'use client';
/**
 * 现场监控管理页（:3005）——摄像机配置 / 监督链接签发吊销 / 访问记录。
 * spec：docs/superpowers/specs/2026-12-29-site-monitor-design.md §7.3
 */
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Camera, Link2, ClipboardCopy, ShieldBan, Radio } from 'lucide-react';
import { Modal } from '@/components/workbench/modal';
import { copyToClipboard } from '@/lib/copy-to-clipboard';
import { userFacingMessage } from '@water-erp/client';
import { portalURL } from '@water-erp/config';
import { siteMonitorApi, type MonitorCameraRow, type MonitorProjectOption, type MonitorTokenRow } from '@/lib/api/site-monitor';

// 三段布局：摄像机卡片（每行 neu-card-static：名称/地址/账号/通道、启停开关、测试、编辑、删除）
// 监督链接卡：表单（项目下拉（listProjects 加载，显示「编号 · 名称」）、发放对象说明 input、
//   有效期 select（1/2/4/8/24/48/72 小时）、签发按钮）→ 签发成功弹 Modal 显示完整链接
//   `${portalURL('bid', issue.path)}` + 「复制」按钮（copyToClipboard 真实结果反馈）+ 提示「链接仅此一次显示」
// 链接列表：note/项目/经办人/失效时刻/状态（有效·已过期·已吊销）/查看次数/最近访问/「访问记录」/「吊销」（is-danger 变体）
// 访问记录：点击行展开（accessLog：时间/ip/cameraId 翻译成摄像机名）
// 状态口径：链接失效判定 = revokedAt != null || expiresAt < now（页面自己算，不写「自动」类机制词）
```

交互细节（写进实现，勿漏）：
- 所有失败提示 `userFacingMessage(e, '加载失败')` / `('操作失败')` —— 不裸 `e.message`（copy-lint S2）。
- 复制按钮：`const ok = await copyToClipboard(url); ok ? toast.success('已复制') : toast.error('复制失败，请手动选择复制')`。
- 删除摄像机用 Modal 确认（共享 Modal，icon=Camera）。
- 「吊销」按钮 `is-danger` 变体类（手写类上勿叠颜色工具类——globals 手写类铁律）。
- 不出现「每2秒自动刷新」「后端会拒绝」类机制表述；文案里不写端口号/工单号/英文。
- 空态：无摄像机 → 「尚未配置摄像机，请新增后使用」。

- [ ] **Step 3: 菜单注册**

`apps/web/src/components/app-shell.tsx` 「系统管理」组（accounts 之前）加：

```tsx
{ key: "site-monitor", label: "现场监控", href: "/site-monitor", icon: Radio, meta: "开评标现场画面与监督链接", roles: ["admin", "leader", "staff"] },
```

（icon 从 lucide-react 导入 `Radio`；如该组约定 admin-only 的位置不合适，可挪到「采购业务」组末尾——保持 roles 不变。）

- [ ] **Step 4: 类型检查 + 页面级测试**

```bash
cd apps/web && npx tsc --noEmit && pnpm --filter web test -- refresh-button-wording 2>/dev/null || true
cd .. && bash scripts/copy-lint.sh
```
copy-lint 必须绿（新增文案全中文、无黑话）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/lib/api/site-monitor.ts "apps/web/src/app/(main)/site-monitor/page.tsx" apps/web/src/components/app-shell.tsx
git commit -m "feat(site-monitor): :3005 管理页——摄像机/监督链接/访问记录 + 侧栏菜单"
```

---

### Task 10: :3007 监督视图「现场画面」区块

**Files:**
- Create: `apps/bid-portal/src/components/bid/site-camera-grid.tsx`（轮询网格，令牌页复用）
- Create: `apps/bid-portal/src/components/bid/site-camera-panel.tsx`（监督视图外壳）
- Modify: `apps/bid-portal/src/components/bid/supervision-view.tsx`（挂载区块）

**Interfaces:**
- Consumes: Task 6 观看端点（同源 `/api/site-monitor/...`，门户转发已存在）；`userFacingMessage`。
- Produces: `<SiteCameraGrid source={{ projectId?: string; t?: string }} />`（自取 view 会话+轮询，状态自包含：OK/NOT_STARTED/ENDED/INVALID/加载失败/单机离线）；`<SiteCameraPanel projectId stage />`。

**UI 前置：调用 `cgzxui` skill。**

- [ ] **Step 1: SiteCameraGrid 组件**（完整实现要点）

```tsx
'use client';
/**
 * 现场画面轮询网格（:3007）——令牌页与监督视图共用。
 * 数据：GET /api/site-monitor/view（t 或 projectId）→ cameras；快照 <img src=/api/site-monitor/view/cameras/:id/snapshot?...&_=<ts>>。
 * 状态：NOT_STARTED「尚未开标，画面未开放」/ ENDED「开评标已结束，画面已关闭」/ INVALID「链接已失效，请联系经办人」。
 * 行为：子码流轮询（逐台错峰）、页签不可见暂停、点击放大切主码流（遮罩层，X 关闭）。
 */
```

实现约定（写进代码）：
- `useEffect` 轮询：每台摄像机 `setInterval(2000)`、首拍错峰 `index * 400ms`；`document.visibilityState !== 'visible'` 时跳过刷新（监听 `visibilitychange`）；卸载清理全部定时器。
- 快照地址：`src={`${base}/api/site-monitor/view/cameras/${c.id}/snapshot?${source.t ? `t=${encodeURIComponent(source.t)}` : `projectId=${source.projectId}`}&_=${ts}`}`；`onError` 置该机 `offline` 显示「画面暂不可用」占位（灰底占位卡，Camera 图标）。
- 放大：点击卡片 → 全屏遮罩 `fixed inset-0 z-[100] bg-black/85` 内 `<img …&q=main>`（同样轮询，间隔同）；右上角关闭按钮（X 图标）；ESC 关闭。
- 文案禁机制泄露：不写轮询间隔、不写「自动刷新」字样；失效时刻显示「失效时刻：YYYY-MM-DD HH:mm」（`expiresAt` 本地化）。
- 布局：`grid gap-4` 自适应（1 台 `grid-cols-1`、2 台 `sm:grid-cols-2`、≥3 台 `sm:grid-cols-2 lg:grid-cols-3`）；卡片 `neu-card-static` + 顶部名称行 + 16:9 画面区（`aspect-video object-contain bg-[oklch(0.18_0.02_258)]`）。
- 加载失败（view 接口非 200）：整体一行「现场画面加载失败」+「刷新」按钮（重取 view——按钮叫「刷新」不叫「重试」，136n 裁定；登记进本门户 refresh-button-wording.test.ts 若该用例存在白名单机制则无需）。

- [ ] **Step 2: SiteCameraPanel 外壳**

```tsx
'use client';
/** 监督视图「现场画面」区块——阶段闸前端侧（服务端为准）：仅 OPENING/EVALUATING 渲染。 */
import { SiteCameraGrid } from './site-camera-grid';

export function SiteCameraPanel({ projectId, stage }: { projectId: string; stage?: string }) {
  if (stage !== 'OPENING' && stage !== 'EVALUATING') return null;
  return (
    <section className="neu-card-static overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-[oklch(0.6_0.04_258_/_0.14)] px-5 py-3.5">
        <h3 className="text-sm font-semibold text-[color:var(--foreground)]">现场画面</h3>
      </div>
      <div className="px-5 py-4">
        <SiteCameraGrid source={{ projectId }} />
      </div>
    </section>
  );
}
```

- [ ] **Step 3: 挂载进监督视图**

`apps/bid-portal/src/components/bid/supervision-view.tsx`：顶部加 `import { SiteCameraPanel } from './site-camera-panel';`，在 `SupervisionView` 返回 JSX 的最外层容器内、**第一个面板之前**插入：

```tsx
<SiteCameraPanel projectId={projectId} stage={project?.stage} />
```

（旧轮 viewOnly：stage=ARCHIVED/ABORTED 时组件自返回 null，无需另判。）

- [ ] **Step 4: 类型检查与门户闸**

```bash
cd apps/bid-portal && npx tsc --noEmit
cd .. && bash scripts/check-cgzxui-redcards.sh --app bid-portal 2>/dev/null || bash scripts/check-cgzxui-redcards.sh
bash scripts/copy-lint.sh
```

- [ ] **Step 5: 提交**

```bash
git add apps/bid-portal/src/components/bid/site-camera-grid.tsx apps/bid-portal/src/components/bid/site-camera-panel.tsx apps/bid-portal/src/components/bid/supervision-view.tsx
git commit -m "feat(site-monitor): :3007 监督视图「现场画面」区块——阶段闸内渲染·轮询网格"
```

---

### Task 11: :3007 令牌页 + proxy 放行

**Files:**
- Create: `apps/bid-portal/src/app/(public)/bid/supervision/page.tsx`
- Modify: `apps/bid-portal/src/proxy.ts`（publicPaths 加 `/bid/supervision`）

**Interfaces:**
- Consumes: `SiteCameraGrid`（Task 10）；`useSearchParams` 取 `t`。

**UI 前置：调用 `cgzxui` skill。**

- [ ] **Step 1: 页面**（`(public)` 路由组只继承根布局——不套 AppShell，无导航无登录入口）

```tsx
'use client';
/**
 * 监督观看令牌页（公开路由，仅凭 ?t= 进入）——外部监督人员无 ERP 账号。
 * 页面只有：标题、项目/发放对象/失效时刻一行信息、画面网格、状态文案。无任何登录入口与导航。
 */
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { SiteCameraGrid } from '@/components/bid/site-camera-grid';

function SupervisionInner() {
  const t = useSearchParams().get('t') ?? '';
  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <header className="mb-4">
        <h1 className="text-lg font-semibold">开评标现场监控</h1>
        <p className="mt-1 text-sm text-[color:var(--muted-foreground,var(--foreground))]">本画面仅供开评标监督使用</p>
      </header>
      <SiteCameraGrid source={{ t }} />
    </main>
  );
}

export default function SupervisionPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm">正在加载…</div>}>
      <SupervisionInner />
    </Suspense>
  );
}
```

（项目名/发放对象/失效时刻由 `SiteCameraGrid` 头部信息行展示——实现时把 view 会话的 `project/note/expiresAt` 渲染在网格上方信息条；状态文案见 Task 10。）

- [ ] **Step 2: proxy 放行**

`apps/bid-portal/src/proxy.ts` 的 `publicPaths` 改为：

```ts
// '/bid/supervision'：监督观看令牌页（2026-12-29）——公开路由仅凭限时令牌可开，
// 鉴权在 API 侧（/api/site-monitor/view 的 t 校验），门户只放行页面本身；先例：专家门户 /tablet/pair。
const publicPaths = ['/api', '/assets', '/socket.io', '/bid/supervision'];
```

- [ ] **Step 3: 验证**

```bash
cd apps/bid-portal && npx tsc --noEmit
```
（运行期验证并入 Task 12 冒烟。）

- [ ] **Step 4: 提交**

```bash
git add "apps/bid-portal/src/app/(public)/bid/supervision/page.tsx" apps/bid-portal/src/proxy.ts
git commit -m "feat(site-monitor): :3007 监督令牌页（公开路由·仅令牌可开）+ proxy 放行"
```

---

### Task 12: 收尾——verify、真机冒烟、CLAUDE.md 补记

**Files:**
- Modify: `CLAUDE.md`（:3007 门户段落后补记一段）
- Modify: `docs/superpowers/specs/2026-12-29-site-monitor-design.md`（状态行改「已实施」）

- [ ] **Step 1: 全量 verify**

```bash
pnpm install && pnpm --filter @water-erp/shared build && pnpm --filter @water-erp/config build && pnpm --filter @water-erp/client build
pnpm verify
```
预期全绿（TZ=UTC 镜像 CI validate：tsc/lint/五闸/单测）。

- [ ] **Step 2: 真机冒烟（开发机可直通摄像机 ~77ms）**

```bash
# 1) 起 dev 链（或确认已起）：10 端口全监听
pnpm dev:kill && pnpm dev
# 2) staff 登录拿 cookie（Swhi-CGZX-05 / Swhi-CGZX-05@2026）
curl -s -c /tmp/sm-cookie.txt -H 'X-Portal: web' -H 'Content-Type: application/json' \
  -d '{"username":"Swhi-CGZX-05","password":"Swhi-CGZX-05@2026"}' http://localhost:4001/api/auth/login
# 3) 建摄像机（真实点位）
curl -s -b /tmp/sm-cookie.txt -H 'X-Portal: web' -H 'Content-Type: application/json' \
  -d '{"name":"3F-1号机","host":"10.20.194.43","username":"admin","password":"<摄像机密码>"}' http://localhost:4001/api/site-monitor/cameras
# 4) 连通性测试（应回 ok:true, image/jpeg, ~38KB）
curl -s -b /tmp/sm-cookie.txt -H 'X-Portal: web' -X POST http://localhost:4001/api/site-monitor/cameras/<id>/test
# 5) 找一个 OPENING 阶段项目（没有就临时把某测试项目置 OPENING），签发令牌并验证：
curl -s -b /tmp/sm-cookie.txt -H 'X-Portal: web' -H 'Content-Type: application/json' \
  -d '{"projectId":"<pid>","note":"冒烟","ttlHours":1}' http://localhost:4001/api/site-monitor/tokens
curl -s "http://localhost:4001/api/site-monitor/view?t=<token>"          # status OK + cameras
curl -s -o /tmp/snap.jpg "http://localhost:4001/api/site-monitor/view/cameras/<id>/snapshot?t=<token>" && file /tmp/snap.jpg
# 6) 浏览器：http://localhost:3007/bid/supervision?t=<token> 看轮询画面与手机宽度（390px）
# 7) :3005 /site-monitor 管理页过一遍；监督视图区块在任一 OPENING/EVALUATING 项目工作区可见
```
预期：4) 回真帧；5) snap.jpg 为 704×576 JPEG；6) 无登录跳转、画面轮询、放大可用。冒烟产生的摄像机/令牌数据留在开发库（真点位，不算脏数据）。

- [ ] **Step 3: CLAUDE.md 补记**

在 `CLAUDE.md` 的 :3007 开评标管理端段落末尾追加（风格对齐现有条目，一段浓缩）：

```markdown
> **现场监控（2026-12-29，spec docs/superpowers/specs/2026-12-29-site-monitor-design.md）**：开评标室海康摄像机（10.20.194.43/44/45）快照轮询页——监督视图「现场画面」区块（登录内部角色）+ 公开令牌页 `/bid/supervision?t=…`（外部监督人员，限时令牌、可吊销、访问留痕 MonitorAccessLog；签发/管理在 :3005 `/site-monitor`）；API `site-monitor` 模块（@OptionalAuth 双通道：t 令牌 ∨ 内部登录+projectId），阶段闸 stage∈{OPENING,EVALUATING} 服务端实时核验（流标即断流）、摄像机凭据 sealPii 落库、快照 1 秒共享缓存、digest 认证抓图（ISAPI /Streaming/channels/{101|102}/picture）。资料包 H5player 路线已否（面向媒体网关、https 混合内容），真视频升级走 go2rtc 届时令牌/管理面复用。快照轮询 GET 已入操作日志排除表、`t` 已入敏感键表。
```

- [ ] **Step 4: spec 状态改已实施并提交**

```bash
git add CLAUDE.md docs/superpowers/specs/2026-12-29-site-monitor-design.md
git commit -m "docs(site-monitor): CLAUDE.md 补记与 spec 状态收尾（真机冒烟通过）"
```

---

## Self-Review 记录

- **Spec coverage**：§3 架构→Task 6/9/10/11；§4 模型→Task 1；§5.1 阶段闸→Task 3/6/8；§5.2 令牌→Task 4/5/6；§5.3 诊断例外→Task 5 testCamera（不走阶段闸天然成立）；§6 接口→Task 5/6；§7.1-7.4 前端→Task 9/10/11；§8 登记→Task 7 + 部署前提在 Task 12 冒烟；§9 边界（不做项未实现，符合）；§10 测试→Task 2-6/8。**部署前提「生产 API 机连通 10.20.194.x」属上线核查项，不在本计划内**——已写入 spec §8。
- **Placeholder scan**：无 TBD/TODO；Task 9/10 页面给了骨架+逐条实现约定（组件较大，逐字代码以 cgzxui skill 现场产出为准，约定条目完整可执行）。
- **Type consistency**：`ViewStageState`（Task 3）与 Task 6 控制器消费一致；`issue()` 返回 `{id,token,path,expiresAt}`（Task 4）与 Task 5 `issueToken` 返回 `{id,path,expiresAt}` 一致；`getSnapshot(cameraId, 'sub'|'main')` 签名 Task 3/5/6 一致；`logView(tokenRowId, cameraId, ip, ua)` Task 4/6 一致。
