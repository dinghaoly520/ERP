# 国资监管数据提取「发送监管平台」（发布快照 + 对方随时提取接口）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** :3005 采购台账「国资监管数据提取」弹窗加「发送监管平台」：把弹窗当前三张表（含人工补录）经完备性确认后发布为版本，另一套国资监管数据平台通过签名鉴权的固定接口随时提取最新版本。

**Architecture:** 新模块 `apps/api/src/sasac/`——完备性检查与发布落 `SasacPublishedSnapshot`（范围 + 版本自增），对外只读控制器 `@Public()` + HMAC 签名守卫 + 限流，凭证 `SasacOpenCredential`（Secret 密文落库），每次提取落 `SasacOpenAccessLog`；前端在提取弹窗工具栏加按钮，发布窗只展示完备性结果、发布结果、接口地址、凭证、提取记录。

**Tech Stack:** NestJS 11 + Prisma（迁移=三张 CREATE TABLE）；class-validator DTO；node:crypto HMAC-SHA256；Next.js 16 + React 19（web）+ cgzxui；Jest（api 单测/e2e）；node:test（web 纯函数）。

## Global Constraints

- spec：`docs/superpowers/specs/2026-11-30-sasac-open-extract-api-design.md`
- 对外只发送弹窗表格列（§5.2）；不带 `id` / `archived` / `steps` / `isTemporary`
- 发布前完备性确认：服务端复检，未完备且无 `confirmIncomplete=true` → 400 `SASAC_INCOMPLETE`
- 弹窗内不写解释性文字；文案去英文（键名 `AppKey` / `AppSecret` 保留）
- 对外接口基址 `https://ssyc.scsfjt.com/api/sasac/open/v1`；签名串 `METHOD\n路径\n时间戳`，路径含 `/api` 前缀
- 仓库惯例：main 直接提交；`git -C /Users/qihao/ERP2/ERP add <明确路径>`（禁 `git add -A`）；中文提交信息 + `feat(sasac):` 前缀 + `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- schema 改动提交前 `npx prisma validate`；本机迁移走 SQL 文件 → `prisma db execute` → `migrate resolve --applied` → `generate`（禁 `migrate dev`）
- e2e 自建 admin 账号，不用种子 admin 登录（单设备登录会踢掉正在看页面的用户）

---

### Task 1: Schema 迁移（三张表）

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（`model PlatformPushLog` 块的闭合 `}` 之后，约 :3738）
- Create: `apps/api/prisma/migrations/20261130120000_sasac_open_extract/migration.sql`

**Interfaces:**
- Produces: Prisma 模型 `SasacPublishedSnapshot` / `SasacOpenCredential` / `SasacOpenAccessLog`（字段见下方 schema）——Task 3/4/5 消费

- [ ] **Step 1: schema.prisma 追加三个模型**

在 `model PlatformPushLog { … }` 的闭合 `}` 后空一行插入：

```prisma
/// 国资监管数据发布快照（2026-11-30）：发布=弹窗当前三张表整版落库，对外接口恒返回最新版本
model SasacPublishedSnapshot {
  id              String   @id @default(cuid())
  scopeKey        String // 发布范围：'ALL'=全部公司，否则 companyId
  version         Int // 范围内自增
  projects        Json // 采购项目行（19 列）
  suppliers       Json // 供应商行（7 列）
  orgTree         Json // 组织结构树行（4 列；本次恒 []）
  incompleteCount Int // 发布时未完备项数（确认发布时 >0）
  publishedById   String?
  publishedByName String? // 操作人显示名快照
  publishedAt     DateTime @default(now())

  @@unique([scopeKey, version])
  @@index([publishedAt])
  @@map("sasac_published_snapshots")
}

/// 国资监管对外提取接口凭证：AppSecret 密文落库（sealPii），仅生成时明文返回一次
model SasacOpenCredential {
  id           String    @id @default(cuid())
  appKey       String    @unique // 24 位随机 hex
  appSecretEnc String // sm1: 密文
  createdAt    DateTime  @default(now())
  createdBy    String?
  lastUsedAt   DateTime?

  @@map("sasac_open_credentials")
}

/// 国资监管对外提取访问日志：每次请求（含鉴权失败）一条，保留 180 天
model SasacOpenAccessLog {
  id         String   @id @default(cuid())
  appKey     String
  ip         String?
  method     String
  path       String
  version    Int?
  rowCount   Int?
  statusCode Int
  durationMs Int
  createdAt  DateTime @default(now())

  @@index([createdAt])
  @@map("sasac_open_access_logs")
}
```

- [ ] **Step 2: 校验 schema**

Run: `cd /Users/qihao/ERP2/ERP/water-erp/apps/api && npx prisma validate`
Expected: `The schema at prisma/schema.prisma is valid 🚀`

- [ ] **Step 3: 写迁移 SQL**

`apps/api/prisma/migrations/20261130120000_sasac_open_extract/migration.sql`：

```sql
-- 国资监管数据提取「发送监管平台」（2026-11-30 spec）：发布快照 + 对外提取凭证 + 访问日志
CREATE TABLE "sasac_published_snapshots" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "projects" JSONB NOT NULL,
    "suppliers" JSONB NOT NULL,
    "orgTree" JSONB NOT NULL,
    "incompleteCount" INTEGER NOT NULL,
    "publishedById" TEXT,
    "publishedByName" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sasac_published_snapshots_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sasac_published_snapshots_scopeKey_version_key" ON "sasac_published_snapshots"("scopeKey", "version");
CREATE INDEX "sasac_published_snapshots_publishedAt_idx" ON "sasac_published_snapshots"("publishedAt");

CREATE TABLE "sasac_open_credentials" (
    "id" TEXT NOT NULL,
    "appKey" TEXT NOT NULL,
    "appSecretEnc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    CONSTRAINT "sasac_open_credentials_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sasac_open_credentials_appKey_key" ON "sasac_open_credentials"("appKey");

CREATE TABLE "sasac_open_access_logs" (
    "id" TEXT NOT NULL,
    "appKey" TEXT NOT NULL,
    "ip" TEXT,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "version" INTEGER,
    "rowCount" INTEGER,
    "statusCode" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sasac_open_access_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sasac_open_access_logs_createdAt_idx" ON "sasac_open_access_logs"("createdAt");
```

- [ ] **Step 4: 应用迁移并生成 client**

Run:
```bash
cd /Users/qihao/ERP2/ERP/water-erp/apps/api
npx prisma db execute --file prisma/migrations/20261130120000_sasac_open_extract/migration.sql --schema prisma/schema.prisma
npx prisma migrate resolve --applied 20261130120000_sasac_open_extract
npx prisma generate
docker exec water-erp-postgres psql -U water_erp -d water_erp -Atc "select table_name from information_schema.tables where table_name like 'sasac_%' order by 1;"
```
Expected: 三行 `sasac_open_access_logs` / `sasac_open_credentials` / `sasac_published_snapshots`

- [ ] **Step 5: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/prisma/schema.prisma water-erp/apps/api/prisma/migrations/20261130120000_sasac_open_extract/migration.sql
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 国资监管发布快照/凭证/访问日志三表迁移（2026-11-30 spec）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 完备性检查工具（TDD）

**Files:**
- Create: `apps/api/src/sasac/sasac-completeness.util.ts`
- Test: `apps/api/src/sasac/sasac-completeness.util.spec.ts`

**Interfaces:**
- Produces:
  - `SASAC_FIELDS: Record<SasacTable, SasacFieldDef[]>`（三张表的列定义：key / label / kind / limit）
  - `SASAC_TABLE_LABEL: Record<SasacTable, string>`
  - `type SasacRow = Record<string, string | number | null>`
  - `type IncompleteReason = 'empty' | 'type' | 'length'`
  - `interface IncompleteItem { table; rowName; field; label; reason }`
  - `sanitizeRow(table, raw): SasacRow`（只留表格列，非标量 → null）
  - `checkCompleteness(rows: Record<SasacTable, SasacRow[]>): IncompleteItem[]`
  ——Task 3 消费

- [ ] **Step 1: 写失败测试**

`apps/api/src/sasac/sasac-completeness.util.spec.ts`：

```ts
import { SASAC_FIELDS, checkCompleteness, sanitizeRow } from './sasac-completeness.util';

const completeProject = {
  name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
  contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
  budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
  centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
  wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
};
const completeSupplier = {
  name: '某公司', creditCode: '915100000000000001', mainBusiness: '钻机', foundingDate: '2020-01-01',
  industry: '制造业', profile: '简介', registeredCapital: 500,
};
const none = { projects: [], suppliers: [], orgTree: [] };

describe('sasac-completeness.util', () => {
  it('列数锁定：采购项目 19（含统一身份代码）、供应商 7、组织结构树 4', () => {
    expect(SASAC_FIELDS.projects).toHaveLength(19);
    expect(SASAC_FIELDS.suppliers).toHaveLength(7);
    expect(SASAC_FIELDS.orgTree).toHaveLength(4);
    expect(SASAC_FIELDS.projects.map((f) => f.key)).toContain('purchaserCode');
  });

  it('全部已填 → 零未完备', () => {
    expect(checkCompleteness({ projects: [completeProject], suppliers: [completeSupplier], orgTree: [] })).toEqual([]);
  });

  it('空值 / 空白串 / null → empty；rowName 取行首列', () => {
    const r = checkCompleteness({ ...none, projects: [{ ...completeProject, awardDate: '', contact: '  ', stage: null }] });
    expect(r.map((x) => [x.table, x.rowName, x.field, x.reason])).toEqual([
      ['projects', '钻机采购', 'contact', 'empty'],
      ['projects', '钻机采购', 'awardDate', 'empty'],
      ['projects', '钻机采购', 'stage', 'empty'],
    ]);
    expect(checkCompleteness({ ...none, projects: [{ ...completeProject, name: '' }] })[0].rowName).toBe('（未命名）');
  });

  it('类型不符：金额非数值或负数、日期格式错 → type', () => {
    const r = checkCompleteness({
      ...none,
      projects: [{ ...completeProject, budgetAmount: '一百万', awardAmount: -1, procurementDate: '2026/11/01' }],
      suppliers: [{ ...completeSupplier, registeredCapital: '500' }],
    });
    expect(r.every((x) => x.reason === 'type')).toBe(true);
    expect(r.map((x) => x.field).sort()).toEqual(['awardAmount', 'budgetAmount', 'procurementDate', 'registeredCapital']);
  });

  it('超长 → length（上限按字符数）', () => {
    const r = checkCompleteness({ ...none, projects: [{ ...completeProject, category: 'x'.repeat(65) }], suppliers: [{ ...completeSupplier, profile: 'x'.repeat(256) }] });
    expect(r.map((x) => [x.field, x.reason])).toEqual([['category', 'length'], ['profile', 'length']]);
  });

  it('sanitizeRow：只留表格列，内部字段剥除，非标量 → null', () => {
    const row = sanitizeRow('projects', { ...completeProject, id: 'p1', archived: true, steps: [{ order: 1 }], isTemporary: false, budgetAmount: undefined });
    expect(row).not.toHaveProperty('id');
    expect(row).not.toHaveProperty('steps');
    expect(row.budgetAmount).toBeNull();
    expect(Object.keys(row)).toEqual(SASAC_FIELDS.projects.map((f) => f.key));
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd /Users/qihao/ERP2/ERP/water-erp && pnpm --filter api test -- sasac-completeness`
Expected: FAIL `Cannot find module './sasac-completeness.util'`

- [ ] **Step 3: 实现**

`apps/api/src/sasac/sasac-completeness.util.ts`：

```ts
/** 国资监管数据完备性检查（2026-11-30 spec §5.2/§5.3）：列定义=弹窗表格列；
 *  发布前单一实现（check 与 publish 共用），前端只展示结果。 */

export type SasacTable = 'projects' | 'suppliers' | 'orgTree';
export type CellKind = 'string' | 'number' | 'date';
export interface SasacFieldDef {
  key: string;
  label: string;
  kind: CellKind;
  limit?: number; // 字符数上限（指标库长度）
}

export const SASAC_FIELDS: Record<SasacTable, SasacFieldDef[]> = {
  projects: [
    { key: 'name', label: '采购项目名称', kind: 'string', limit: 512 },
    { key: 'purchaserName', label: '采购单位名称', kind: 'string', limit: 512 },
    { key: 'purchaserCode', label: '统一身份代码', kind: 'string', limit: 255 },
    { key: 'contact', label: '采购联系人', kind: 'string', limit: 255 },
    { key: 'category', label: '采购类别', kind: 'string', limit: 64 },
    { key: 'method', label: '采购方式', kind: 'string', limit: 64 },
    { key: 'publishForm', label: '发布形式', kind: 'string', limit: 64 },
    { key: 'budgetAmount', label: '采购预算金额（元）', kind: 'number' },
    { key: 'awardAmount', label: '采购中标（成交）金额（元）', kind: 'number' },
    { key: 'procurementDate', label: '采购日期（采购公告日期）', kind: 'date' },
    { key: 'awardDate', label: '中标日期', kind: 'date' },
    { key: 'centralized', label: '是否集中采购', kind: 'string', limit: 522 },
    { key: 'salePeriodOk', label: '文件发售期是否满足要求', kind: 'string', limit: 522 },
    { key: 'salePeriodNote', label: '发售期不满足要求详情', kind: 'string', limit: 522 },
    { key: 'publicityPeriodOk', label: '候选人公示期是否满足要求', kind: 'string', limit: 522 },
    { key: 'publicityPeriodNote', label: '公示期不满足要求详情', kind: 'string', limit: 522 },
    { key: 'wonSupplierName', label: '中标供应商名称', kind: 'string', limit: 255 },
    { key: 'wonSupplierCode', label: '中标供应商代码（统一社会信用代码）', kind: 'string', limit: 255 },
    { key: 'stage', label: '采购实施阶段名称', kind: 'string', limit: 255 },
  ],
  suppliers: [
    { key: 'name', label: '供应商名', kind: 'string', limit: 255 },
    { key: 'creditCode', label: '供应商统一信用代码', kind: 'string', limit: 255 },
    { key: 'mainBusiness', label: '主营业务', kind: 'string', limit: 255 },
    { key: 'foundingDate', label: '成立日期', kind: 'date' },
    { key: 'industry', label: '所属行业', kind: 'string', limit: 255 },
    { key: 'profile', label: '企业简介', kind: 'string', limit: 255 },
    { key: 'registeredCapital', label: '注册资金（万元）', kind: 'number' },
  ],
  orgTree: [
    { key: 'creditCode', label: '单位统一社会信用代码', kind: 'string', limit: 255 },
    { key: 'purchaserId', label: '采购单位ID', kind: 'string', limit: 255 },
    { key: 'parentId', label: '上级单位ID', kind: 'string', limit: 255 },
    { key: 'groupId', label: '所属集团ID', kind: 'string', limit: 255 },
  ],
};

export const SASAC_TABLE_LABEL: Record<SasacTable, string> = {
  projects: '采购项目',
  suppliers: '供应商',
  orgTree: '采购组织结构树',
};

export type SasacRow = Record<string, string | number | null>;
export type IncompleteReason = 'empty' | 'type' | 'length';
export interface IncompleteItem {
  table: SasacTable;
  rowName: string;
  field: string;
  label: string;
  reason: IncompleteReason;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TABLES: SasacTable[] = ['projects', 'suppliers', 'orgTree'];

/** 行归一：只保留表格列（id / archived / steps / isTemporary 一并剥除）；非标量与 undefined → null。
 *  入参用 object 而非 Record——控制器传入的是 DTO 类实例，类类型不可赋给 Record<string, unknown>。 */
export function sanitizeRow(table: SasacTable, raw: object | null | undefined): SasacRow {
  const row: SasacRow = {};
  const src = raw as Record<string, unknown> | null | undefined;
  for (const f of SASAC_FIELDS[table]) {
    const v = src?.[f.key];
    row[f.key] = typeof v === 'string' || typeof v === 'number' ? v : null;
  }
  return row;
}

function checkCell(f: SasacFieldDef, v: string | number | null | undefined): IncompleteReason | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return 'empty';
  switch (f.kind) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? null : 'type';
    case 'date':
      return typeof v === 'string' && DATE_RE.test(v) ? null : 'type';
    default:
      return typeof v === 'string' ? (f.limit !== undefined && v.length > f.limit ? 'length' : null) : 'type';
  }
}

/** 三张表逐格检查；rowName 取行首列（项目名 / 供应商名 / 单位代码） */
export function checkCompleteness(rows: Record<SasacTable, SasacRow[]>): IncompleteItem[] {
  const out: IncompleteItem[] = [];
  for (const table of TABLES) {
    const defs = SASAC_FIELDS[table];
    for (const row of rows[table] ?? []) {
      const rowName = String(row[defs[0].key] ?? '') || '（未命名）';
      for (const f of defs) {
        const reason = checkCell(f, row[f.key]);
        if (reason) out.push({ table, rowName, field: f.key, label: f.label, reason });
      }
    }
  }
  return out;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- sasac-completeness`
Expected: 6 passed

- [ ] **Step 5: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/src/sasac/sasac-completeness.util.ts water-erp/apps/api/src/sasac/sasac-completeness.util.spec.ts
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 国资监管数据完备性检查工具——三张表列定义与逐格规则

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 发布服务（检查 / 发布 / 版本 / 访问日志）

**Files:**
- Create: `apps/api/src/sasac/sasac.service.ts`
- Test: `apps/api/src/sasac/sasac.service.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `sanitizeRow` / `checkCompleteness` / 类型
- Produces:
  - `SASAC_ALL_SCOPE = 'ALL'`
  - `toBeijingIso(d: Date): string`（`2026-11-30T14:02:11+08:00`）
  - `interface SasacPublishInput { companyId?; projects; suppliers; orgTree; confirmIncomplete? }`
  - `SasacService.scopeKeyOf(companyId?)`
  - `SasacService.check(input)` → `{ incompleteCount, incomplete（≤500）, counts }`
  - `SasacService.publish(input, user)` → `{ version, publishedAt, incompleteCount }`；未完备无确认 → 400 `SASAC_INCOMPLETE`
  - `SasacService.latest(companyId?)`、`listVersions(companyId?)`、`getSnapshot(companyId?, version?)`
  - `SasacService.recordAccess(log)`、`accessLogs(limit = 20)`、`config()`
  ——Task 4/5 消费

- [ ] **Step 1: 写失败测试**

`apps/api/src/sasac/sasac.service.spec.ts`（本文件含 Task 4 的凭证用例，Task 4 时追加）：

```ts
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { SASAC_ALL_SCOPE, SasacService, toBeijingIso } from './sasac.service';

const completeProject = {
  name: '钻机采购', purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
  contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
  budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
  centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
  wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
};
const none = { suppliers: [], orgTree: [] };
const ADMIN = { sub: 'u1', username: 'admin', name: '管理员' };

describe('SasacService 发布', () => {
  let service: SasacService;
  const prisma = {
    sasacPublishedSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), deleteMany: jest.fn() },
  };
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SasacService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenAccessLog.create.mockResolvedValue({});
  });

  it('publish：未完备且未确认 → 400 SASAC_INCOMPLETE，不落库', async () => {
    await expect(service.publish({ ...none, projects: [{ ...completeProject, awardDate: '' }] }, ADMIN))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'SASAC_INCOMPLETE' }) });
    expect(prisma.sasacPublishedSnapshot.create).not.toHaveBeenCalled();
  });

  it('publish：确认后落库，版本=同范围 max+1，操作人取显示名，时间转北京 ISO', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: 2 } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's1', ...data, publishedAt: new Date('2026-11-30T06:02:11Z') }));
    const r = await service.publish({ ...none, projects: [completeProject], confirmIncomplete: true }, ADMIN);
    expect(r).toEqual({ version: 3, publishedAt: '2026-11-30T14:02:11+08:00', incompleteCount: 0 });
    const data = prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data;
    expect(data.scopeKey).toBe(SASAC_ALL_SCOPE);
    expect(data.publishedByName).toBe('管理员');
    expect((data.projects as unknown[]).slice(0, 1)[0]).not.toHaveProperty('id');
  });

  it('publish：公司范围与 ALL 的 scopeKey 隔离', async () => {
    prisma.sasacPublishedSnapshot.aggregate.mockResolvedValue({ _max: { version: null } });
    prisma.sasacPublishedSnapshot.create.mockImplementation(async ({ data }: any) => ({ id: 's2', ...data, publishedAt: new Date() }));
    await service.publish({ companyId: 'co-x', ...none, projects: [] }, ADMIN);
    expect(prisma.sasacPublishedSnapshot.aggregate).toHaveBeenCalledWith({ where: { scopeKey: 'co-x' }, _max: { version: true } });
    expect(prisma.sasacPublishedSnapshot.create.mock.calls[0][0].data).toMatchObject({ scopeKey: 'co-x', version: 1 });
  });

  it('publish：版本唯一冲突（P2002）重试一次', async () => {
    prisma.sasacPublishedSnapshot.aggregate
      .mockResolvedValueOnce({ _max: { version: 1 } })
      .mockResolvedValueOnce({ _max: { version: 2 } });
    prisma.sasacPublishedSnapshot.create
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
      .mockImplementation(async ({ data }: any) => ({ id: 's3', ...data, publishedAt: new Date() }));
    const r = await service.publish({ ...none, projects: [] }, ADMIN);
    expect(r.version).toBe(3);
    expect(prisma.sasacPublishedSnapshot.create).toHaveBeenCalledTimes(2);
  });

  it('latest / getSnapshot / listVersions：无数据 → null；有数据带行数统计', async () => {
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(null);
    expect(await service.latest()).toBeNull();
    expect(await service.getSnapshot(undefined)).toBeNull();

    const row = {
      id: 's4', scopeKey: SASAC_ALL_SCOPE, version: 1, publishedAt: new Date('2026-11-30T06:02:11Z'),
      publishedByName: '管理员', incompleteCount: 2,
      projects: [{ name: 'A' }], suppliers: [{ name: 'S1' }, { name: 'S2' }], orgTree: [],
    };
    prisma.sasacPublishedSnapshot.findFirst.mockResolvedValue(row);
    prisma.sasacPublishedSnapshot.findMany.mockResolvedValue([row]);
    expect(await service.latest()).toEqual({
      version: 1, publishedAt: '2026-11-30T14:02:11+08:00', publishedByName: '管理员', incompleteCount: 2,
      counts: { projects: 1, suppliers: 2, orgTree: 0 },
    });
    expect(await service.getSnapshot(undefined, 1)).toMatchObject({ version: 1, projects: [{ name: 'A' }] });
    expect(await service.listVersions()).toEqual({ versions: [{ version: 1, publishedAt: '2026-11-30T14:02:11+08:00', counts: { projects: 1, suppliers: 2, orgTree: 0 } }] });
  });

  it('check：incomplete 最多返回 500 条，counts 按行数', async () => {
    const projects = Array.from({ length: 600 }, () => ({ ...completeProject, awardDate: '' }));
    const r = await service.check({ ...none, projects });
    expect(r.incompleteCount).toBe(600);
    expect(r.incomplete).toHaveLength(500);
    expect(r.counts).toEqual({ projects: 600, suppliers: 0, orgTree: 0 });
  });

  it('accessLogs：limit 夹在 1..100，时间转北京 ISO；config 读 env', async () => {
    prisma.sasacOpenAccessLog.findMany.mockResolvedValue([
      { at: 0, ip: '10.0.0.1', method: 'GET', path: '/api/sasac/open/v1/extract', version: 1, rowCount: 3, statusCode: 200, durationMs: 12, createdAt: new Date('2026-11-30T06:02:11Z') },
    ]);
    await service.accessLogs(999);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenCalledWith({ orderBy: { createdAt: 'desc' }, take: 100 });
    await service.accessLogs(0);
    expect(prisma.sasacOpenAccessLog.findMany).toHaveBeenLastCalledWith({ orderBy: { createdAt: 'desc' }, take: 1 });
    expect((await service.accessLogs(20))[0]).toMatchObject({ at: '2026-11-30T14:02:11+08:00', rowCount: 3 });

    delete process.env.SASAC_OPEN_BASE_URL;
    expect(service.config()).toEqual({ baseUrl: '/api/sasac/open/v1' });
    process.env.SASAC_OPEN_BASE_URL = 'https://ssyc.scsfjt.com/api/sasac/open/v1';
    expect(service.config()).toEqual({ baseUrl: 'https://ssyc.scsfjt.com/api/sasac/open/v1' });
    delete process.env.SASAC_OPEN_BASE_URL;
  });
});

describe('toBeijingIso', () => {
  it('UTC → 北京墙钟 +08:00', () => {
    expect(toBeijingIso(new Date('2026-11-30T06:02:11Z'))).toBe('2026-11-30T14:02:11+08:00');
    expect(toBeijingIso(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01T00:00:00+08:00');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- sasac.service`
Expected: FAIL `Cannot find module './sasac.service'`

- [ ] **Step 3: 实现**

`apps/api/src/sasac/sasac.service.ts`（凭证方法在 Task 4 追加到同类）：

```ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { checkCompleteness, sanitizeRow, type IncompleteItem, type SasacRow, type SasacTable } from './sasac-completeness.util';

/** 国资监管数据发布（2026-11-30 spec §3/§4）：发布=弹窗当前三张表整版落库；
 *  版本按范围（'ALL'=全部公司 / companyId）自增；对外接口只读最新版本。 */

export const SASAC_ALL_SCOPE = 'ALL';
const INCOMPLETE_LIST_CAP = 500;
const ACCESS_LOG_RETENTION_DAYS = 180;
const DEFAULT_BASE_URL = '/api/sasac/open/v1';

export interface SasacPublishInput {
  companyId?: string;
  projects: object[];
  suppliers: object[];
  orgTree: object[];
  confirmIncomplete?: boolean;
}

export interface SasacSnapshotView {
  version: number;
  publishedAt: string;
  projects: SasacRow[];
  suppliers: SasacRow[];
  orgTree: SasacRow[];
}

type SnapshotRow = {
  version: number;
  publishedAt: Date;
  publishedByName: string | null;
  incompleteCount: number;
  projects: unknown;
  suppliers: unknown;
  orgTree: unknown;
};

const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/** Date → ISO 8601 带 +08:00（北京墙钟口径） */
export function toBeijingIso(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}T${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}+08:00`;
}

@Injectable()
export class SasacService {
  private readonly logger = new Logger(SasacService.name);

  constructor(private readonly prisma: PrismaService) {}

  static scopeKeyOf(companyId?: string): string {
    return companyId?.trim() || SASAC_ALL_SCOPE;
  }

  /** 归一 + 完备性检查（check 与 publish 共用） */
  private prepare(input: SasacPublishInput) {
    const rows: Record<SasacTable, SasacRow[]> = {
      projects: (input.projects ?? []).map((r) => sanitizeRow('projects', r)),
      suppliers: (input.suppliers ?? []).map((r) => sanitizeRow('suppliers', r)),
      orgTree: (input.orgTree ?? []).map((r) => sanitizeRow('orgTree', r)),
    };
    const incomplete = checkCompleteness(rows);
    return {
      rows,
      incomplete,
      incompleteCount: incomplete.length,
      counts: { projects: rows.projects.length, suppliers: rows.suppliers.length, orgTree: rows.orgTree.length },
    };
  }

  async check(input: SasacPublishInput): Promise<{ incompleteCount: number; incomplete: IncompleteItem[]; counts: Record<SasacTable, number> }> {
    const p = this.prepare(input);
    return { incompleteCount: p.incompleteCount, incomplete: p.incomplete.slice(0, INCOMPLETE_LIST_CAP), counts: p.counts };
  }

  /** 发布：未完备须显式确认（confirmIncomplete）；版本=同范围 max+1，唯一冲突重试一次 */
  async publish(input: SasacPublishInput, user: { sub: string; username: string; name?: string }) {
    const p = this.prepare(input);
    if (p.incompleteCount > 0 && !input.confirmIncomplete) {
      throw new BadRequestException({ error: '存在未完备项，确认后才能发布', code: 'SASAC_INCOMPLETE', incompleteCount: p.incompleteCount });
    }
    const scopeKey = SasacService.scopeKeyOf(input.companyId);
    for (let attempt = 0; ; attempt++) {
      const version = await this.nextVersion(scopeKey);
      try {
        const row = await this.prisma.sasacPublishedSnapshot.create({
          data: {
            scopeKey,
            version,
            projects: p.rows.projects as unknown as Prisma.InputJsonValue,
            suppliers: p.rows.suppliers as unknown as Prisma.InputJsonValue,
            orgTree: p.rows.orgTree as unknown as Prisma.InputJsonValue,
            incompleteCount: p.incompleteCount,
            publishedById: user.sub,
            publishedByName: user.name ?? user.username,
          },
        });
        return { version: row.version, publishedAt: toBeijingIso(row.publishedAt), incompleteCount: row.incompleteCount };
      } catch (e) {
        if (attempt === 0 && (e as { code?: string }).code === 'P2002') continue;
        throw e;
      }
    }
  }

  private async nextVersion(scopeKey: string): Promise<number> {
    const agg = await this.prisma.sasacPublishedSnapshot.aggregate({ where: { scopeKey }, _max: { version: true } });
    return (agg._max.version ?? 0) + 1;
  }

  async latest(companyId?: string) {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
    });
    return row ? this.toMeta(row) : null;
  }

  async listVersions(companyId?: string) {
    const rows = await this.prisma.sasacPublishedSnapshot.findMany({
      where: { scopeKey: SasacService.scopeKeyOf(companyId) },
      orderBy: { version: 'desc' },
    });
    return { versions: rows.map((r) => ({ version: r.version, publishedAt: toBeijingIso(r.publishedAt), counts: this.countsOf(r) })) };
  }

  /** 对外读取：缺省最新版本；不存在 → null（404 由控制器判定） */
  async getSnapshot(companyId: string | undefined, version?: number): Promise<SasacSnapshotView | null> {
    const row = await this.prisma.sasacPublishedSnapshot.findFirst({
      where: { scopeKey: SasacService.scopeKeyOf(companyId), ...(version !== undefined ? { version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!row) return null;
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      projects: Array.isArray(row.projects) ? (row.projects as SasacRow[]) : [],
      suppliers: Array.isArray(row.suppliers) ? (row.suppliers as SasacRow[]) : [],
      orgTree: Array.isArray(row.orgTree) ? (row.orgTree as SasacRow[]) : [],
    };
  }

  private toMeta(row: SnapshotRow) {
    return {
      version: row.version,
      publishedAt: toBeijingIso(row.publishedAt),
      publishedByName: row.publishedByName,
      incompleteCount: row.incompleteCount,
      counts: this.countsOf(row),
    };
  }

  private countsOf(row: Pick<SnapshotRow, 'projects' | 'suppliers' | 'orgTree'>): Record<SasacTable, number> {
    return { projects: len(row.projects), suppliers: len(row.suppliers), orgTree: len(row.orgTree) };
  }

  // ── 访问日志 ──

  /** 对外接口访问留痕（失败不抛——日志尽力而为） */
  async recordAccess(log: { appKey: string; ip?: string; method: string; path: string; version?: number; rowCount?: number; statusCode: number; durationMs: number }): Promise<void> {
    try {
      await this.prisma.sasacOpenAccessLog.create({ data: log });
    } catch (e) {
      this.logger.warn(`国资监管访问日志写入失败: ${(e as Error).message}`);
    }
  }

  async accessLogs(limit = 20) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const rows = await this.prisma.sasacOpenAccessLog.findMany({ orderBy: { createdAt: 'desc' }, take });
    return rows.map((r) => ({
      at: toBeijingIso(r.createdAt), ip: r.ip, method: r.method, path: r.path,
      version: r.version, rowCount: r.rowCount, statusCode: r.statusCode, durationMs: r.durationMs,
    }));
  }

  @Cron('30 4 * * *')
  async purgeAccessLogs(): Promise<void> {
    const cutoff = new Date(Date.now() - ACCESS_LOG_RETENTION_DAYS * 86_400_000);
    const r = await this.prisma.sasacOpenAccessLog.deleteMany({ where: { createdAt: { lt: cutoff } } }).catch(() => null);
    if (r && r.count > 0) this.logger.log(`国资监管访问日志清理 ${r.count} 条`);
  }

  /** 发布窗显示用接口基址 */
  config() {
    return { baseUrl: (process.env.SASAC_OPEN_BASE_URL ?? '').trim() || DEFAULT_BASE_URL };
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- sasac.service`
Expected: 8 passed

- [ ] **Step 5: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/src/sasac/sasac.service.ts water-erp/apps/api/src/sasac/sasac.service.spec.ts
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 国资监管发布服务——完备性复检、版本自增、快照读取、访问日志

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 凭证 + 对外签名守卫（TDD）

**Files:**
- Modify: `apps/api/src/sasac/sasac.service.ts`（类内追加三个凭证方法）
- Create: `apps/api/src/sasac/sasac-open-auth.guard.ts`
- Test: `apps/api/src/sasac/sasac.service.spec.ts`（追加 describe）、`apps/api/src/sasac/sasac-open-auth.guard.spec.ts`

**Interfaces:**
- Produces:
  - `SasacService.getCredential()` → `{ appKey, createdAt, lastUsedAt } | null`
  - `SasacService.createCredential({ sub })` → `{ appKey（24 位 hex）, appSecret（48 位 hex） }`；旧钥先删
  - `SasacService.findSecretByKey(appKey)` → 明文 secret | null（并更新 `lastUsedAt`）
  - `SasacOpenAuthGuard`（构造注入 `SasacService`）：失败抛 401 `{ code:'SASAC_AUTH_FAILED' }` / 403 `{ code:'SASAC_IP_FORBIDDEN' }` 并落访问日志
  ——Task 5/6 消费

- [ ] **Step 1: 写失败测试（凭证）**

在 `sasac.service.spec.ts` 末尾追加：

```ts
describe('SasacService 凭证', () => {
  let service: SasacService;
  const prisma = {
    sasacPublishedSnapshot: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), aggregate: jest.fn() },
    sasacOpenCredential: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    sasacOpenAccessLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn(), deleteMany: jest.fn() },
  };
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [SasacService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SasacService);
    Object.values(prisma).forEach((g) => Object.values(g as Record<string, jest.Mock>).forEach((m) => m.mockReset()));
    prisma.sasacOpenCredential.create.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
  });

  it('createCredential：旧钥先删；appKey 24 位、appSecret 48 位 hex；库中为密文不含明文', async () => {
    prisma.sasacOpenCredential.deleteMany.mockResolvedValue({ count: 1 });
    const r = await service.createCredential({ sub: 'u1' });
    expect(r.appKey).toMatch(/^[0-9a-f]{24}$/);
    expect(r.appSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(prisma.sasacOpenCredential.deleteMany).toHaveBeenCalledWith({});
    const data = prisma.sasacOpenCredential.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ appKey: r.appKey, createdBy: 'u1' });
    expect(data.appSecretEnc).toMatch(/^sm1:/);
    expect(data.appSecretEnc).not.toContain(r.appSecret);
  });

  it('findSecretByKey：解密返回明文并更新 lastUsedAt；未知 appKey → null', async () => {
    const r = await service.createCredential({ sub: 'u1' });
    const stored = prisma.sasacOpenCredential.create.mock.calls[0][0].data.appSecretEnc;
    prisma.sasacOpenCredential.findUnique.mockResolvedValue({ id: 'c1', appKey: r.appKey, appSecretEnc: stored });
    prisma.sasacOpenCredential.update.mockResolvedValue({});
    await expect(service.findSecretByKey(r.appKey)).resolves.toBe(r.appSecret);
    expect(prisma.sasacOpenCredential.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1' }, data: { lastUsedAt: expect.any(Date) } }));
    prisma.sasacOpenCredential.findUnique.mockResolvedValue(null);
    await expect(service.findSecretByKey('nope')).resolves.toBeNull();
  });

  it('getCredential：无 → null；有 → 脱敏视图（不带密文）', async () => {
    prisma.sasacOpenCredential.findFirst.mockResolvedValue(null);
    expect(await service.getCredential()).toBeNull();
    prisma.sasacOpenCredential.findFirst.mockResolvedValue({ appKey: 'k1', appSecretEnc: 'sm1:x', createdAt: new Date('2026-11-30T06:02:11Z'), lastUsedAt: null });
    expect(await service.getCredential()).toEqual({ appKey: 'k1', createdAt: '2026-11-30T14:02:11+08:00', lastUsedAt: null });
  });
});
```

- [ ] **Step 2: 写失败测试（守卫）**

`apps/api/src/sasac/sasac-open-auth.guard.spec.ts`：

```ts
import { createHmac } from 'node:crypto';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';

const PATH = '/api/sasac/open/v1/extract';
const SECRET = 'unit-test-secret';

function signed(secret: string, ts = String(Date.now()), path = PATH): Record<string, string> {
  return {
    'x-app-key': 'k1',
    'x-timestamp': ts,
    'x-sign': createHmac('sha256', secret).update(`GET\n${path}\n${ts}`).digest('hex'),
  };
}

function ctx(headers: Record<string, string>) {
  const req = { method: 'GET', path: PATH, ip: '10.0.0.9', headers };
  return { switchToHttp: () => ({ getRequest: () => req }) } as never;
}

describe('SasacOpenAuthGuard', () => {
  let guard: SasacOpenAuthGuard;
  const sasac = { findSecretByKey: jest.fn(), recordAccess: jest.fn() };
  beforeEach(() => {
    guard = new SasacOpenAuthGuard(sasac as never);
    sasac.findSecretByKey.mockReset().mockResolvedValue(SECRET);
    sasac.recordAccess.mockReset().mockResolvedValue(undefined);
    delete process.env.SASAC_OPEN_IP_ALLOWLIST;
  });

  it('合法签名放行，不落访问日志', async () => {
    await expect(guard.canActivate(ctx(signed(SECRET)))).resolves.toBe(true);
    expect(sasac.recordAccess).not.toHaveBeenCalled();
  });

  it('签名算法锁定：X-Sign = hex(HMAC-SHA256(secret, "GET\\n路径\\n时间戳"))', async () => {
    const ts = '1700000000000';
    const h = signed(SECRET, ts);
    expect(h['x-sign']).toBe('e0cf6ba6b5e1f1abbb9d9f9a889d0b4ef5f18c936b4d63a4ea8c23e1cf5c7735');
    // 向量时间戳已出窗 → 401（时间窗规则）
    await expect(guard.canActivate(ctx(h))).rejects.toMatchObject({ status: 401 });
  });

  it('签名错 / 缺头 / 时间窗外 / 换路径 → 401 SASAC_AUTH_FAILED，并落访问日志', async () => {
    const cases = [
      signed('wrong-secret'),
      { 'x-app-key': 'k1', 'x-timestamp': String(Date.now()) },
      { 'x-app-key': 'k1', 'x-timestamp': String(Date.now() - 6 * 60_000), 'x-sign': 'a'.repeat(64) },
      signed(SECRET, String(Date.now()), '/api/sasac/open/v1/versions'),
    ];
    for (const h of cases) {
      await expect(guard.canActivate(ctx(h))).rejects.toMatchObject({ status: 401, response: expect.objectContaining({ code: 'SASAC_AUTH_FAILED' }) });
    }
    expect(sasac.recordAccess).toHaveBeenCalledTimes(4);
    expect(sasac.recordAccess.mock.calls[0][0]).toMatchObject({ appKey: 'k1', ip: '10.0.0.9', path: PATH, statusCode: 401 });
  });

  it('未知 appKey → 401', async () => {
    sasac.findSecretByKey.mockResolvedValue(null);
    await expect(guard.canActivate(ctx(signed(SECRET)))).rejects.toMatchObject({ status: 401 });
  });

  it('IP 白名单：未配置不启用；未命中 → 403 SASAC_IP_FORBIDDEN', async () => {
    process.env.SASAC_OPEN_IP_ALLOWLIST = '10.0.0.1, 10.0.0.9';
    await expect(guard.canActivate(ctx(signed(SECRET)))).resolves.toBe(true);
    process.env.SASAC_OPEN_IP_ALLOWLIST = '10.0.0.1';
    await expect(guard.canActivate(ctx(signed(SECRET)))).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'SASAC_IP_FORBIDDEN' }) });
    delete process.env.SASAC_OPEN_IP_ALLOWLIST;
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm --filter api test -- sasac`
Expected: 守卫文件 FAIL `Cannot find module './sasac-open-auth.guard'`；凭证 3 条 FAIL（方法不存在）

- [ ] **Step 4: 实现凭证方法**

`sasac.service.ts`：import 增 `import { randomBytes } from 'node:crypto';` 与 `import { openPii, sealPii } from '../common/crypto/sm-field-crypto';`，类内 `config()` 之前追加：

```ts
  // ── 凭证 ──

  async getCredential() {
    const c = await this.prisma.sasacOpenCredential.findFirst({ orderBy: { createdAt: 'desc' } });
    return c ? { appKey: c.appKey, createdAt: toBeijingIso(c.createdAt), lastUsedAt: c.lastUsedAt ? toBeijingIso(c.lastUsedAt) : null } : null;
  }

  /** 生成或重置（界面只维护一套）：旧钥先删即失效；AppSecret 明文只在本响应出现一次 */
  async createCredential(user: { sub: string }) {
    const appKey = randomBytes(12).toString('hex'); // 24 位
    const appSecret = randomBytes(24).toString('hex'); // 48 位
    await this.prisma.sasacOpenCredential.deleteMany({});
    await this.prisma.sasacOpenCredential.create({ data: { appKey, appSecretEnc: sealPii(appSecret) ?? '', createdBy: user.sub } });
    return { appKey, appSecret };
  }

  /** 守卫用：按 appKey 取明文 Secret（找不到 → null）；命中即更新 lastUsedAt */
  async findSecretByKey(appKey: string): Promise<string | null> {
    const c = await this.prisma.sasacOpenCredential.findUnique({ where: { appKey } });
    if (!c) return null;
    await this.prisma.sasacOpenCredential.update({ where: { id: c.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    return openPii(c.appSecretEnc);
  }
```

- [ ] **Step 5: 实现守卫**

`apps/api/src/sasac/sasac-open-auth.guard.ts`：

```ts
import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Request } from 'express';
import { SasacService } from './sasac.service';

/** 对外提取接口签名守卫（2026-11-30 spec §5.1）：
 *  X-App-Key + X-Timestamp（毫秒，±5 分钟）+ X-Sign = hex(HMAC-SHA256(AppSecret, "METHOD\n路径\n时间戳"))
 *  路径含全局前缀 /api、不含查询串。失败落访问日志后抛 401 SASAC_AUTH_FAILED；可选 IP 白名单 → 403。 */

const TIMESTAMP_WINDOW_MS = 5 * 60_000;
const AUTH_FAILED = { error: '签名校验失败', code: 'SASAC_AUTH_FAILED' };

function header(req: Request, name: string): string {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

@Injectable()
export class SasacOpenAuthGuard implements CanActivate {
  constructor(private readonly sasac: SasacService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const started = Date.now();
    const appKey = header(req, 'x-app-key');
    const reject = async (ex: UnauthorizedException | ForbiddenException): Promise<never> => {
      await this.sasac.recordAccess({ appKey, ip: req.ip, method: req.method, path: req.path, statusCode: ex.getStatus(), durationMs: Date.now() - started });
      throw ex;
    };

    const allow = (process.env.SASAC_OPEN_IP_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allow.length > 0 && !allow.includes(req.ip ?? '')) {
      return reject(new ForbiddenException({ error: 'IP 不在白名单', code: 'SASAC_IP_FORBIDDEN' }));
    }

    const ts = header(req, 'x-timestamp');
    const sign = header(req, 'x-sign').toLowerCase();
    if (!appKey || !/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/.test(sign)) return reject(new UnauthorizedException(AUTH_FAILED));
    if (Math.abs(Date.now() - Number(ts)) > TIMESTAMP_WINDOW_MS) return reject(new UnauthorizedException(AUTH_FAILED));

    const secret = await this.sasac.findSecretByKey(appKey);
    if (!secret) return reject(new UnauthorizedException(AUTH_FAILED));
    const expected = createHmac('sha256', secret).update(`${req.method}\n${req.path}\n${ts}`).digest();
    if (!timingSafeEqual(expected, Buffer.from(sign, 'hex'))) return reject(new UnauthorizedException(AUTH_FAILED));
    return true;
  }
}
```

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm --filter api test -- sasac`
Expected: 全部通过（util 6 + service 8 + 凭证 3 + guard 5 = 22）

- [ ] **Step 7: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/src/sasac/sasac.service.ts water-erp/apps/api/src/sasac/sasac.service.spec.ts water-erp/apps/api/src/sasac/sasac-open-auth.guard.ts water-erp/apps/api/src/sasac/sasac-open-auth.guard.spec.ts
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 对外提取凭证（Secret 密文落库）与 HMAC 签名守卫

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: DTO + 控制器 + 模块注册

**Files:**
- Create: `apps/api/src/sasac/dto/sasac.dto.ts`、`apps/api/src/sasac/sasac-publish.controller.ts`、`apps/api/src/sasac/sasac-open.controller.ts`、`apps/api/src/sasac/sasac.module.ts`
- Modify: `apps/api/src/app.module.ts`（import + imports 数组 `ProcurementsModule,` 之后加 `SasacModule,`）

**Interfaces:**
- Consumes: Task 3/4 的 `SasacService`、`SasacOpenAuthGuard`
- Produces（管理端 `@Roles('admin')`）: `POST /api/sasac/publish/check`、`POST /api/sasac/publish`、`GET /api/sasac/publish/latest`、`GET /api/sasac/config`、`GET /api/sasac/credential`、`POST /api/sasac/credential`、`GET /api/sasac/access-logs`
- Produces（对外 `@Public()` + 守卫 + 限流 60/分钟）: `GET /api/sasac/open/v1/extract`、`/versions`、`/versions/:version`（可带 `?companyId=`）
- ——Task 6/7 消费

- [ ] **Step 1: DTO**

`apps/api/src/sasac/dto/sasac.dto.ts`：

```ts
import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

/** 发布入参（2026-11-30 spec §4）：三张表的行；只声明表格列——whitelist 自动剥除 id / archived / steps / isTemporary。
 *  字符串列上限放宽到 4000，指标库长度由完备性检查判定（超长=未完备项，不是 400）；
 *  数值列用 @Allow 放行任意标量（空串=未填写），类型由完备性检查判定。 */

const MAX_ROWS = 20_000;

export class SasacProjectRowDto {
  @IsOptional() @IsString() @MaxLength(4000) name?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserName?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) contact?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) category?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) method?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publishForm?: string | null;
  @IsOptional() @Allow() budgetAmount?: string | number | null;
  @IsOptional() @Allow() awardAmount?: string | number | null;
  @IsOptional() @IsString() @MaxLength(4000) procurementDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) awardDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) centralized?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) salePeriodOk?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) salePeriodNote?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publicityPeriodOk?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publicityPeriodNote?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) wonSupplierName?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) wonSupplierCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) stage?: string | null;
}

export class SasacSupplierRowDto {
  @IsOptional() @IsString() @MaxLength(4000) name?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) creditCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) mainBusiness?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) foundingDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) industry?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) profile?: string | null;
  @IsOptional() @Allow() registeredCapital?: string | number | null;
}

export class SasacOrgTreeRowDto {
  @IsOptional() @IsString() @MaxLength(4000) creditCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserId?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) parentId?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) groupId?: string | null;
}

export class SasacPublishDto {
  @IsOptional() @IsString() @MaxLength(64) companyId?: string;

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacProjectRowDto)
  projects: SasacProjectRowDto[] = [];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacSupplierRowDto)
  suppliers: SasacSupplierRowDto[] = [];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacOrgTreeRowDto)
  orgTree: SasacOrgTreeRowDto[] = [];
}

export class SasacPublishConfirmDto extends SasacPublishDto {
  @IsOptional() @IsBoolean() confirmIncomplete?: boolean;
}
```

- [ ] **Step 2: 管理端控制器**

`apps/api/src/sasac/sasac-publish.controller.ts`：

```ts
import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/auth.types';
import { SasacService } from './sasac.service';
import { SasacPublishConfirmDto, SasacPublishDto } from './dto/sasac.dto';

/** 国资监管数据发布管理端（2026-11-30 spec §4）——仅管理员（与数据提取端点同口径） */
@Controller('sasac')
@Roles('admin')
export class SasacPublishController {
  constructor(private readonly sasac: SasacService) {}

  @Post('publish/check')
  check(@Body() dto: SasacPublishDto) {
    return this.sasac.check(dto);
  }

  @Post('publish')
  publish(@Body() dto: SasacPublishConfirmDto, @CurrentUser() user: AuthenticatedUser) {
    return this.sasac.publish(dto, user);
  }

  @Get('publish/latest')
  latest(@Query('companyId') companyId?: string) {
    return this.sasac.latest(companyId);
  }

  @Get('config')
  config() {
    return this.sasac.config();
  }

  @Get('credential')
  credential() {
    return this.sasac.getCredential();
  }

  @Post('credential')
  createCredential(@CurrentUser() user: AuthenticatedUser) {
    return this.sasac.createCredential({ sub: user.sub });
  }

  @Get('access-logs')
  accessLogs(@Query('limit') limit?: string) {
    return this.sasac.accessLogs(limit ? Number(limit) : 20);
  }
}
```

- [ ] **Step 3: 对外控制器**

`apps/api/src/sasac/sasac-open.controller.ts`：

```ts
import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacService } from './sasac.service';

/** 国资监管数据对外提取接口（2026-11-30 spec §5）：无登录、签名守卫、限流；
 *  响应只含表格行 + version / publishedAt；每次请求落访问日志（鉴权失败由守卫落）。 */
@UseGuards(SasacOpenAuthGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('sasac/open/v1')
export class SasacOpenController {
  constructor(private readonly sasac: SasacService) {}

  @Public()
  @Get('extract')
  extract(@Req() req: Request, @Query('companyId') companyId?: string) {
    return this.serve(req, companyId);
  }

  @Public()
  @Get('versions')
  async versions(@Req() req: Request, @Query('companyId') companyId?: string) {
    const started = Date.now();
    const r = await this.sasac.listVersions(companyId);
    await this.sasac.recordAccess({
      appKey: req.header('x-app-key') ?? '', ip: req.ip, method: req.method, path: req.path,
      version: r.versions[0]?.version, rowCount: r.versions.length, statusCode: 200, durationMs: Date.now() - started,
    });
    return r;
  }

  @Public()
  @Get('versions/:version')
  byVersion(@Req() req: Request, @Param('version') version: string, @Query('companyId') companyId?: string) {
    const n = Number(version);
    if (!Number.isInteger(n) || n < 1) throw new NotFoundException({ error: '版本不存在', code: 'SASAC_VERSION_NOT_FOUND' });
    return this.serve(req, companyId, n);
  }

  private async serve(req: Request, companyId: string | undefined, version?: number) {
    const started = Date.now();
    const appKey = req.header('x-app-key') ?? '';
    const snap = await this.sasac.getSnapshot(companyId, version);
    if (!snap) {
      await this.sasac.recordAccess({ appKey, ip: req.ip, method: req.method, path: req.path, statusCode: 404, durationMs: Date.now() - started });
      throw new NotFoundException({
        error: version !== undefined ? '版本不存在' : '尚未发布数据',
        code: version !== undefined ? 'SASAC_VERSION_NOT_FOUND' : 'SASAC_NOT_PUBLISHED',
      });
    }
    const rowCount = snap.projects.length + snap.suppliers.length + snap.orgTree.length;
    await this.sasac.recordAccess({
      appKey, ip: req.ip, method: req.method, path: req.path, version: snap.version, rowCount, statusCode: 200, durationMs: Date.now() - started,
    });
    return snap;
  }
}
```

- [ ] **Step 4: 模块 + 注册**

`apps/api/src/sasac/sasac.module.ts`：

```ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SasacService } from './sasac.service';
import { SasacOpenAuthGuard } from './sasac-open-auth.guard';
import { SasacPublishController } from './sasac-publish.controller';
import { SasacOpenController } from './sasac-open.controller';

@Module({
  imports: [PrismaModule],
  controllers: [SasacPublishController, SasacOpenController],
  providers: [SasacService, SasacOpenAuthGuard],
})
export class SasacModule {}
```

`app.module.ts`：`import { ProcurementsModule } from './procurements/procurements.module';` 下一行加 `import { SasacModule } from './sasac/sasac.module';`；imports 数组 `ProcurementsModule,` 下一行加 `SasacModule,`。

- [ ] **Step 5: 编译、lint、路由覆盖、启动冒烟**

Run:
```bash
cd /Users/qihao/ERP2/ERP/water-erp/apps/api && npx tsc --noEmit -p tsconfig.json; echo "tsc exit=$?"
cd /Users/qihao/ERP2/ERP/water-erp && pnpm --filter api lint
cd apps/api && npx tsx scripts/list-uncovered-routes.ts | grep -i sasac || echo "sasac 路由全部已覆盖"
# dev API（nest watch）重启后冒烟：最多等 60s
for i in $(seq 1 12); do code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:4001/api/docs); [ "$code" = "200" ] && break; sleep 5; done; echo "docs=$code"
curl -s http://127.0.0.1:4001/api/sasac/open/v1/extract
```
Expected: tsc exit=0；lint 0 error；无 sasac 未覆盖路由；`docs=200`；无签名请求返回 `{"statusCode":401,"code":"SASAC_AUTH_FAILED",...}`

- [ ] **Step 6: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/src/sasac/dto/sasac.dto.ts water-erp/apps/api/src/sasac/sasac-publish.controller.ts water-erp/apps/api/src/sasac/sasac-open.controller.ts water-erp/apps/api/src/sasac/sasac.module.ts water-erp/apps/api/src/app.module.ts
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 发布管理端 + 对外提取接口（签名守卫·限流·访问留痕）与模块注册

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: e2e（发布 → 提取往返）

**Files:**
- Create: `apps/api/test/sasac-open.e2e-spec.ts`

**Interfaces:**
- Consumes: Task 5 的全部端点
- Produces: 回归保护

- [ ] **Step 1: 写 e2e**

```ts
// 国资监管数据提取接口 e2e（2026-11-30 spec §8）：发布 → 无签名 401 → 生成凭证 → 带签名提取一致
// → 版本列表 → 未发布范围 404 → 提取记录。自建 admin 账号（不踢在线用户）；凭证先备份后还原
// （createCredential 会清空旧钥——不能动开发者本机已生成的凭证）。
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { createHmac } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

async function loginAs(app: INestApplication, username: string, password: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', 'web').send({ username, password });
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

describe('国资监管数据提取接口 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const ts = Date.now();
  const ADMIN = `e2e-sasac-admin-${ts}`;
  const PASSWORD = `E2e!sasac-${ts}`;
  const SCOPE = `e2e-sasac-scope-${ts}`;
  const NONE_SCOPE = `e2e-sasac-none-${ts}`;
  let credentialBackup: Array<{ id: string; appKey: string; appSecretEnc: string; createdAt: Date; createdBy: string | null; lastUsedAt: Date | null }> = [];
  let appKey = '';
  let appSecret = '';

  const project = {
    name: `E2E-SASAC-钻机采购`, purchaserName: '四川水发建设有限公司', purchaserCode: '915101002068004920',
    contact: '张三', category: '货物', method: '询比采购', publishForm: '公告公示',
    budgetAmount: 1000000, awardAmount: 900000, procurementDate: '2026-11-01', awardDate: '2026-11-20',
    centralized: '是', salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无',
    wonSupplierName: '某公司', wonSupplierCode: '915100000000000001', stage: '合同',
    id: 'internal-id-must-be-stripped', archived: true, steps: [],
  };
  const body = (extra: Record<string, unknown> = {}) => ({ companyId: SCOPE, projects: [project], suppliers: [], orgTree: [], ...extra });
  const signed = (path: string) => {
    const t = String(Date.now());
    return { 'X-App-Key': appKey, 'X-Timestamp': t, 'X-Sign': createHmac('sha256', appSecret).update(`GET\n${path}\n${t}`).digest('hex') };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.user.create({ data: { username: ADMIN, role: 'admin', isActive: true, passwordHash: hashSync(PASSWORD, 10), displayName: 'e2e-国资监管' } });
    cookie = await loginAs(app, ADMIN, PASSWORD);
    credentialBackup = await prisma.sasacOpenCredential.findMany();
  }, 60_000);

  afterAll(async () => {
    await prisma.sasacPublishedSnapshot.deleteMany({ where: { scopeKey: { in: [SCOPE, NONE_SCOPE] } } });
    if (appKey) await prisma.sasacOpenAccessLog.deleteMany({ where: { appKey } });
    await prisma.sasacOpenCredential.deleteMany({});
    if (credentialBackup.length > 0) await prisma.sasacOpenCredential.createMany({ data: credentialBackup });
    await prisma.user.deleteMany({ where: { username: ADMIN } }).catch(() => undefined);
    await app.close();
  });

  it('无签名 → 401 SASAC_AUTH_FAILED', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('SASAC_AUTH_FAILED');
  });

  it('完备性检查 → 未确认 400 SASAC_INCOMPLETE → 确认后发布 v1，再发布 v2', async () => {
    const check = await request(app.getHttpServer()).post('/api/sasac/publish/check').set('Cookie', cookie).send(body());
    expect(check.status).toBe(201);
    expect(check.body).toMatchObject({ incompleteCount: 0, counts: { projects: 1, suppliers: 0, orgTree: 0 } });

    const denied = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).send(body({ projects: [{ ...project, awardDate: '' }] }));
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('SASAC_INCOMPLETE');

    const v1 = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).send(body());
    expect(v1.status).toBe(201);
    expect(v1.body).toMatchObject({ version: 1, incompleteCount: 0 });
    const v2 = await request(app.getHttpServer()).post('/api/sasac/publish').set('Cookie', cookie).send(body({ confirmIncomplete: true }));
    expect(v2.body.version).toBe(2);
  });

  it('非 admin 不得发布', async () => {
    const r = await request(app.getHttpServer()).post('/api/sasac/publish/check').send(body());
    expect(r.status).toBe(401);
  });

  it('生成凭证 → 带签名提取：版本 2、行数一致、内部字段已剥除', async () => {
    const c = await request(app.getHttpServer()).post('/api/sasac/credential').set('Cookie', cookie).send();
    expect(c.status).toBe(201);
    appKey = c.body.appKey;
    appSecret = c.body.appSecret;

    const r = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE }).set(signed('/api/sasac/open/v1/extract'));
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(2);
    expect(r.body.projects).toHaveLength(1);
    expect(r.body.projects[0].name).toBe(project.name);
    expect(r.body.projects[0]).not.toHaveProperty('id');
    expect(r.body.projects[0]).not.toHaveProperty('steps');
    expect(r.body).not.toHaveProperty('incompleteCount');
  });

  it('签名错误 → 401；版本列表 → 两版；未发布范围 → 404 SASAC_NOT_PUBLISHED', async () => {
    const bad = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: SCOPE })
      .set({ 'X-App-Key': appKey, 'X-Timestamp': String(Date.now()), 'X-Sign': '0'.repeat(64) });
    expect(bad.status).toBe(401);

    const list = await request(app.getHttpServer()).get('/api/sasac/open/v1/versions').query({ companyId: SCOPE }).set(signed('/api/sasac/open/v1/versions'));
    expect(list.status).toBe(200);
    expect(list.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);

    const none = await request(app.getHttpServer()).get('/api/sasac/open/v1/extract').query({ companyId: NONE_SCOPE }).set(signed('/api/sasac/open/v1/extract'));
    expect(none.status).toBe(404);
    expect(none.body.code).toBe('SASAC_NOT_PUBLISHED');
  });

  it('提取记录含本次成功与失败请求', async () => {
    const r = await request(app.getHttpServer()).get('/api/sasac/access-logs').set('Cookie', cookie);
    expect(r.status).toBe(200);
    const statuses = r.body.map((l: { statusCode: number }) => l.statusCode);
    expect(statuses).toEqual(expect.arrayContaining([200, 401, 404]));
    expect(r.body.find((l: { version?: number }) => l.version === 2)).toMatchObject({ rowCount: 1, path: '/api/sasac/open/v1/extract' });
  });
});
```

- [ ] **Step 2: 跑 e2e**

Run: `cd /Users/qihao/ERP2/ERP/water-erp && pnpm --filter api test:e2e -- sasac-open`
Expected: 6 passed（需本机 Postgres/Redis/MinIO 在跑）

- [ ] **Step 3: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/api/test/sasac-open.e2e-spec.ts
git -C /Users/qihao/ERP2/ERP commit -m "test(sasac): 发布→提取往返 e2e（签名鉴权·版本·未发布 404·提取记录）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 前端接口客户端 + 纯函数

**Files:**
- Create: `apps/web/src/lib/sasac-publish.ts`、`apps/web/src/lib/api/sasac.ts`
- Test: `apps/web/src/lib/sasac-publish.test.ts`

**Interfaces:**
- Produces:
  - `lib/sasac-publish.ts`：`SasacTableKey`、`SasacIncompleteItem`、`SASAC_TABLE_LABEL`、`formatIncompleteReason(reason)`、`formatPublishedChip(iso)`（`11-30 14:02`）、`formatPublishedAt(iso)`（`2026-11-30 14:02`）
  - `lib/api/sasac.ts`：`SasacPublishScope`、`SasacCheckResult`、`SasacLatest`、`SasacAccessLog`；`checkSasacPublish(scope)`、`publishSasac(scope & { confirmIncomplete })`、`fetchSasacLatest(companyId?)`、`fetchSasacConfig()`、`fetchSasacCredential()`、`createSasacCredential()`、`fetchSasacAccessLogs()`
  ——Task 8 消费

- [ ] **Step 1: 写失败测试**

`apps/web/src/lib/sasac-publish.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { formatIncompleteReason, formatPublishedAt, formatPublishedChip, SASAC_TABLE_LABEL } from "./sasac-publish.ts";

test("未完备原因文案", () => {
  assert.equal(formatIncompleteReason("empty"), "未填写");
  assert.equal(formatIncompleteReason("type"), "格式不符");
  assert.equal(formatIncompleteReason("length"), "超长");
});

test("分区名", () => {
  assert.deepEqual(SASAC_TABLE_LABEL, { projects: "采购项目", suppliers: "供应商", orgTree: "采购组织结构树" });
});

test("发布时间：ISO(+08:00) → 11-30 14:02 / 2026-11-30 14:02；非 ISO 原样", () => {
  assert.equal(formatPublishedChip("2026-11-30T14:02:11+08:00"), "11-30 14:02");
  assert.equal(formatPublishedAt("2026-11-30T14:02:11+08:00"), "2026-11-30 14:02");
  assert.equal(formatPublishedChip("x"), "x");
  assert.equal(formatPublishedAt(""), "");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd /Users/qihao/ERP2/ERP/water-erp && pnpm --filter web exec tsx --test src/lib/sasac-publish.test.ts`
Expected: FAIL `Cannot find module './sasac-publish.ts'`

- [ ] **Step 3: 实现纯函数**

`apps/web/src/lib/sasac-publish.ts`：

```ts
/** 国资监管「发送监管平台」发布窗纯函数（2026-11-30 spec §6）——无 DOM 依赖，node:test 可测 */

export type SasacTableKey = "projects" | "suppliers" | "orgTree";
export type SasacIncompleteReason = "empty" | "type" | "length";

export interface SasacIncompleteItem {
  table: SasacTableKey;
  rowName: string;
  field: string;
  label: string;
  reason: SasacIncompleteReason;
}

export const SASAC_TABLE_LABEL: Record<SasacTableKey, string> = {
  projects: "采购项目",
  suppliers: "供应商",
  orgTree: "采购组织结构树",
};

export function formatIncompleteReason(reason: SasacIncompleteReason): string {
  return reason === "empty" ? "未填写" : reason === "type" ? "格式不符" : "超长";
}

/** ISO(+08:00) → 「11-30 14:02」 */
export function formatPublishedChip(iso: string): string {
  const m = iso.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}

/** ISO(+08:00) → 「2026-11-30 14:02」 */
export function formatPublishedAt(iso: string): string {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : iso;
}
```

- [ ] **Step 4: 接口客户端**

`apps/web/src/lib/api/sasac.ts`：

```ts
import { api } from "../api";
import type { SasacIncompleteItem, SasacTableKey } from "../sasac-publish";

// ── 国资监管「发送监管平台」（2026-11-30）：发布快照 / 对外接口凭证 / 提取记录 ──

export interface SasacPublishScope {
  /** 缺省=全部公司 */
  companyId?: string;
  projects: unknown[];
  suppliers: unknown[];
  orgTree: unknown[];
}

export interface SasacCheckResult {
  incompleteCount: number;
  incomplete: SasacIncompleteItem[];
  counts: Record<SasacTableKey, number>;
}

export interface SasacLatest {
  version: number;
  publishedAt: string;
  publishedByName: string | null;
  incompleteCount: number;
  counts: Record<SasacTableKey, number>;
}

export interface SasacAccessLog {
  at: string;
  ip: string | null;
  method: string;
  path: string;
  version: number | null;
  rowCount: number | null;
  statusCode: number;
  durationMs: number;
}

const q = (companyId?: string) => (companyId ? `?companyId=${encodeURIComponent(companyId)}` : "");

export const checkSasacPublish = (body: SasacPublishScope) =>
  api.post<SasacCheckResult>("/sasac/publish/check", body);

export const publishSasac = (body: SasacPublishScope & { confirmIncomplete: boolean }) =>
  api.post<{ version: number; publishedAt: string; incompleteCount: number }>("/sasac/publish", body);

export const fetchSasacLatest = (companyId?: string) =>
  api.get<SasacLatest | null>(`/sasac/publish/latest${q(companyId)}`);

export const fetchSasacConfig = () => api.get<{ baseUrl: string }>("/sasac/config");

export const fetchSasacCredential = () =>
  api.get<{ appKey: string; createdAt: string; lastUsedAt: string | null } | null>("/sasac/credential");

export const createSasacCredential = () =>
  api.post<{ appKey: string; appSecret: string }>("/sasac/credential");

export const fetchSasacAccessLogs = () => api.get<SasacAccessLog[]>("/sasac/access-logs?limit=20");
```

- [ ] **Step 5: 验证**

Run: `pnpm --filter web exec tsx --test src/lib/sasac-publish.test.ts && pnpm --filter web exec tsc --noEmit`
Expected: 3 tests pass；tsc exit 0

- [ ] **Step 6: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/web/src/lib/sasac-publish.ts water-erp/apps/web/src/lib/sasac-publish.test.ts water-erp/apps/web/src/lib/api/sasac.ts
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 国资监管发布窗纯函数与接口客户端（:3005）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: 发布窗组件 + 提取弹窗接线（cgzxui）

**Files:**
- Create: `apps/web/src/components/procurements/sasac-publish-dialog.tsx`
- Modify: `apps/web/src/components/procurements/sasac-extract-modal.tsx`

**Interfaces:**
- Consumes: Task 7 全部导出；`@/components/workbench` 的 `Modal`；`@/components/copy-icon-button` 的 `CopyIconButton`
- Produces: `SasacPublishDialog({ open, onClose, scope, onPublished })`

> 实现前先调用 `cgzxui` skill。弹窗内不写解释性文字；无内联 `style`（表格列宽除外）；按钮用 `neu-btn-primary` / `neu-btn-soft`；表格用 `neu-table-card` + `neu-table`。

- [ ] **Step 1: 发布窗组件**

`apps/web/src/components/procurements/sasac-publish-dialog.tsx`：

```tsx
"use client";

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/workbench";
import { CopyIconButton } from "@/components/copy-icon-button";
import {
  checkSasacPublish, publishSasac, fetchSasacConfig, fetchSasacCredential, createSasacCredential, fetchSasacAccessLogs,
  type SasacAccessLog, type SasacCheckResult, type SasacPublishScope,
} from "@/lib/api/sasac";
import { SASAC_TABLE_LABEL, formatIncompleteReason, formatPublishedAt } from "@/lib/sasac-publish";

type Phase = "checking" | "confirm" | "publishing" | "published";

/** 「发送监管平台」发布窗（2026-11-30 spec §6）：检查 → 确认（未完备明细）→ 发布 → 已发布（版本 / 接口地址 / 凭证 / 提取记录） */
export function SasacPublishDialog({ open, onClose, scope, onPublished }: {
  open: boolean;
  onClose: () => void;
  scope: SasacPublishScope;
  onPublished: (r: { version: number; publishedAt: string }) => void;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [check, setCheck] = useState<SasacCheckResult | null>(null);
  const [published, setPublished] = useState<{ version: number; publishedAt: string } | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [appKey, setAppKey] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [logs, setLogs] = useState<SasacAccessLog[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runCheck = useCallback(async () => {
    setPhase("checking");
    setError(null);
    try {
      setCheck(await checkSasacPublish(scope));
    } catch (e) {
      setError(e instanceof Error ? e.message : "检查失败");
    }
    setPhase("confirm");
  }, [scope]);
  useEffect(() => { if (open) void runCheck(); }, [open, runCheck]);

  const loadPublished = useCallback(async () => {
    const [cfg, cred, rows] = await Promise.all([fetchSasacConfig(), fetchSasacCredential(), fetchSasacAccessLogs()]);
    setBaseUrl(cfg.baseUrl);
    setAppKey(cred?.appKey ?? null);
    setLogs(rows);
  }, []);

  const publish = async () => {
    setPhase("publishing");
    setError(null);
    try {
      const r = await publishSasac({ ...scope, confirmIncomplete: (check?.incompleteCount ?? 0) > 0 });
      setPublished(r);
      onPublished(r);
      toast.success(`已发布 v${r.version}`);
      await loadPublished();
      setPhase("published");
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
      setPhase("confirm");
    }
  };

  const generateCredential = async () => {
    setBusy(true);
    try {
      const r = await createSasacCredential();
      setAppKey(r.appKey);
      setSecret(r.appSecret);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(false);
    }
  };

  const incomplete = check?.incomplete ?? [];
  const incompleteCount = check?.incompleteCount ?? 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Send size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">发送监管平台</span>}
      footer={
        phase === "confirm" || phase === "publishing" ? (
          <>
            <button type="button" onClick={onClose} disabled={phase === "publishing"} className="neu-btn-soft">返回</button>
            <button type="button" onClick={() => void publish()} disabled={phase === "publishing" || !check} className="neu-btn-primary">
              {phase === "publishing" ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {incompleteCount > 0 ? "确认发布" : "发布"}
            </button>
          </>
        ) : (
          <button type="button" onClick={onClose} className="neu-btn-primary">完成</button>
        )
      }
    >
      {phase === "checking" ? (
        <div className="flex min-h-[160px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" /> 正在检查
        </div>
      ) : phase === "confirm" || phase === "publishing" ? (
        <>
          <div className="text-sm text-[var(--foreground)]">
            采购项目 {check?.counts.projects ?? 0} 条 · 供应商 {check?.counts.suppliers ?? 0} 条
          </div>
          {error && (
            <div className="mt-3 rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>
          )}
          {incompleteCount === 0 ? (
            <div className="mt-3 text-sm font-semibold text-[var(--success)]">所有信息已完备</div>
          ) : (
            <>
              <div className="mt-3 text-sm font-semibold text-[var(--warning)]">未完备 {incompleteCount} 项</div>
              <div className="neu-table-card mt-2">
                <div className="max-h-[320px] overflow-y-auto">
                  <table className="neu-table w-full">
                    <thead>
                      <tr>
                        <th style={{ width: 120 }}>分区</th>
                        <th>行</th>
                        <th style={{ width: 230 }}>指标</th>
                        <th style={{ width: 90 }}>原因</th>
                      </tr>
                    </thead>
                    <tbody>
                      {incomplete.slice(0, 200).map((it, i) => (
                        <tr key={`${it.table}-${it.rowName}-${it.field}-${i}`}>
                          <td>{SASAC_TABLE_LABEL[it.table]}</td>
                          <td className="text-left">{it.rowName}</td>
                          <td>{it.label}</td>
                          <td className="text-[var(--warning)]">{formatIncompleteReason(it.reason)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      ) : (
        <>
          <div className="text-sm text-[var(--foreground)]">
            已发布 <span className="font-semibold text-[var(--accent)]">v{published?.version}</span> · {published ? formatPublishedAt(published.publishedAt) : ""}
          </div>
          <KV label="接口地址" value={baseUrl} />
          <KV label="AppKey" value={appKey ?? ""} />
          {secret !== null && <KV label="AppSecret" value={secret} />}
          <div className="mt-3">
            <button type="button" onClick={() => void generateCredential()} disabled={busy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
              {busy ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
              {appKey ? "重置凭证" : "生成凭证"}
            </button>
          </div>
          <div className="wb-section-rule my-3" />
          <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">提取记录</div>
          <div className="neu-table-card mt-2">
            <div className="overflow-x-auto">
              <table className="neu-table w-full min-w-[560px]">
                <thead>
                  <tr>
                    <th style={{ width: 150 }}>时间</th>
                    <th style={{ width: 130 }}>IP</th>
                    <th>路径</th>
                    <th style={{ width: 70 }}>版本</th>
                    <th style={{ width: 70 }}>行数</th>
                    <th style={{ width: 70 }}>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((l, i) => (
                    <tr key={`${l.at}-${i}`}>
                      <td className="tabular-nums">{formatPublishedAt(l.at)}</td>
                      <td className="tabular-nums">{l.ip ?? "—"}</td>
                      <td className="font-mono text-[11px]">{l.path}</td>
                      <td className="tabular-nums">{l.version ?? "—"}</td>
                      <td className="tabular-nums">{l.rowCount ?? "—"}</td>
                      <td className={l.statusCode === 200 ? "text-[var(--success)]" : "text-[var(--danger)]"}>{l.statusCode}</td>
                    </tr>
                  ))}
                  {logs.length === 0 && (
                    <tr><td colSpan={6} className="py-8 text-center text-sm text-[color:var(--muted-foreground)]">暂无记录</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}

/** 键值行：标签 + 只读输入（点击全选）+ 复制图标 */
function KV({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-3 flex items-center gap-3">
      <span className="w-[72px] shrink-0 text-[11px] text-[var(--muted-foreground)]">{label}</span>
      <input
        readOnly
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        aria-label={label}
        className="neu-input !h-8 flex-1 font-mono text-xs"
      />
      <CopyIconButton value={value} label={label} />
    </div>
  );
}
```

- [ ] **Step 2: 提取弹窗接线**

`sasac-extract-modal.tsx` 五处编辑：

① import 行：
```ts
import {
  BookOpen, Check, ChevronDown, ClipboardCheck, FileSpreadsheet, Loader2, Network, PencilLine, Search, Send,
} from "lucide-react";
import { SasacPublishDialog } from "@/components/procurements/sasac-publish-dialog";
import { fetchSasacLatest, type SasacLatest, type SasacPublishScope } from "@/lib/api/sasac";
import { formatPublishedChip } from "@/lib/sasac-publish";
```

② 组件内 state（`const [sheetOpen, setSheetOpen] = useState(false);` 之后）：
```ts
  const [publishScope, setPublishScope] = useState<SasacPublishScope | null>(null);
  const [latest, setLatest] = useState<SasacLatest | null>(null);
  const scopeCompanyId = companyId && companyId !== "all" ? companyId : undefined;
```

③ `load()` 内 `setDirtyIds(new Set());` 之后：
```ts
      setLatest(await fetchSasacLatest(scopeCompanyId).catch(() => null));
```
`load` 的依赖数组 `[companyId]` → `[companyId, scopeCompanyId]`。

④ `patchSupplier`（金额列转数值——否则注册资金编辑后变字符串、被判「格式不符」）：
```ts
  const patchSupplier = (id: string, key: keyof SasacSupplierRow, v: string) => {
    setSuppliers((prev) =>
      prev.map((s) => (s.id === id ? { ...s, [key]: key === "registeredCapital" && v !== "" ? Number(v) : v } : s)),
    );
    markDirty(id);
  };
```

⑤ 工具栏（`<button …>导出 Excel</button>` 之后、同一右侧容器内）：
```tsx
            <div className="flex items-center gap-2">
              {latest && (
                <span className="text-[11px] text-[color:var(--muted-foreground)]">
                  {`已发布 v${latest.version} · ${formatPublishedChip(latest.publishedAt)}`}
                </span>
              )}
              <button type="button" onClick={exportExcel} className="neu-btn-primary !h-9 gap-1.5 text-xs">
                <FileSpreadsheet size={14} strokeWidth={1.9} />
                导出 Excel
              </button>
              <button
                type="button"
                onClick={() => setPublishScope({ companyId: scopeCompanyId, projects, suppliers, orgTree: [] })}
                className="neu-btn-primary !h-9 gap-1.5 text-xs"
              >
                <Send size={14} strokeWidth={1.9} />
                发送监管平台
              </button>
            </div>
```
即把原「导出 Excel」按钮包进 `flex items-center gap-2` 容器，前面加已发布状态、后面加新按钮。

⑥ 组件 return 末尾（`{sheetOpen && <IndicatorSheetModal … />}` 之后）：
```tsx
      {publishScope && (
        <SasacPublishDialog
          open
          scope={publishScope}
          onClose={() => setPublishScope(null)}
          onPublished={(r) => setLatest((prev) => (prev ? { ...prev, version: r.version, publishedAt: r.publishedAt } : prev))}
        />
      )}
```

- [ ] **Step 3: 验证**

Run:
```bash
cd /Users/qihao/ERP2/ERP/water-erp && pnpm --filter web exec tsc --noEmit; echo "tsc exit=$?"
pnpm --filter web lint
pnpm --filter web test
```
Expected: tsc exit 0；lint 0 error；全部 web 测试通过

手动核对（:3005，admin 登录，采购台账 → 国资监管数据生成）：
1. 工具栏出现「发送监管平台」主按钮；
2. 点击 → 检查 → 显示「采购项目 N 条 · 供应商 M 条」与「未完备 N 项」明细（或「所有信息已完备」）；
3. 「确认发布」→ 「已发布 vN · 时间」+ 接口地址 + 凭证区；「生成凭证」→ AppKey 与 AppSecret 显示，复制可用；
4. 关闭后弹窗 tab 栏右侧显示「已发布 vN · MM-DD HH:mm」；
5. 用 AppKey/Secret 签名请求 `{接口地址}/extract` 返回 200 且行数与弹窗一致（可用下方 curl 脚本）。

```bash
APP_KEY=<AppKey> APP_SECRET=<AppSecret> BASE=https://ssyc.scsfjt.com/api/sasac/open/v1  # 本机用 http://127.0.0.1:4001/api/sasac/open/v1
TS=$(date +%s000); SIGN=$(printf 'GET\n%s/extract\n%s' "$BASE" "$TS" | openssl dgst -sha256 -hmac "$APP_SECRET" | awk '{print $NF}')
curl -s "$BASE/extract" -H "X-App-Key: $APP_KEY" -H "X-Timestamp: $TS" -H "X-Sign: $SIGN" | head -c 400
```

- [ ] **Step 4: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/apps/web/src/components/procurements/sasac-publish-dialog.tsx water-erp/apps/web/src/components/procurements/sasac-extract-modal.tsx
git -C /Users/qihao/ERP2/ERP commit -m "feat(sasac): 「发送监管平台」发布窗与提取弹窗接线（完备性确认·版本·凭证·提取记录）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 接口说明文档 + 环境变量样例 + 项目注记

**Files:**
- Create: `docs/国资监管数据提取接口说明-V1.0.md`
- Modify: `apps/api/.env.example`（`SUNSHINE_IDENTITY=` 行之后）、`/Users/qihao/ERP2/ERP/CLAUDE.md`（文末追加一节）

- [ ] **Step 1: 接口说明（交付对方）**

`docs/国资监管数据提取接口说明-V1.0.md`：

```markdown
# 国资监管数据提取接口说明 V1.0

提供方：智慧水发·蜀水云采 ERP（四川省水利发展集团有限公司）　日期：2026-11-30

## 1. 接口地址

基址：`https://ssyc.scsfjt.com/api/sasac/open/v1`（全部 GET，UTF-8 JSON）

| 路径 | 说明 |
|---|---|
| `/extract` | 最新一版数据（可带 `?companyId=` 指定公司范围，缺省为全部公司） |
| `/versions` | 已发布版本列表（新到旧） |
| `/versions/{version}` | 指定版本数据，形状同 `/extract` |

数据由我方管理员审核后发布；每次发布版本号 +1，`/extract` 始终返回最新版本。

## 2. 鉴权

每次请求携带三个请求头：

| 请求头 | 内容 |
|---|---|
| `X-App-Key` | 我方分配的 AppKey |
| `X-Timestamp` | 当前毫秒时间戳，与我方服务器时差不得超过 5 分钟 |
| `X-Sign` | 签名：`hex( HMAC-SHA256( AppSecret, "GET\n路径\n时间戳" ) )`，小写 |

- 路径含 `/api` 前缀、不含查询串，须与实际请求路径完全一致，如 `/api/sasac/open/v1/extract`。
- 三行以 `\n` 连接，例：`GET\n/api/sasac/open/v1/extract\n1764482400000`。

签名示例（AppSecret=`demo-secret-0123456789abcdef0123456789`，时间戳 `1764482400000`）：
`X-Sign = ce699cb9955ee3a9efadc327d412a92e473ca4e87cbb15834464cdd7c4d88770`

Java：
```java
String data = "GET\n" + path + "\n" + ts;            // 如 GET\n/api/sasac/open/v1/extract\n1764482400000
Mac mac = Mac.getInstance("HmacSHA256");
mac.init(new SecretKeySpec(appSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
StringBuilder sign = new StringBuilder();
for (byte b : mac.doFinal(data.getBytes(StandardCharsets.UTF_8))) sign.append(String.format("%02x", b));
// sign 即 X-Sign
```
Python：
```python
import hmac, hashlib, time
ts = str(int(time.time() * 1000))
sign = hmac.new(app_secret.encode(), f"GET\n{path}\n{ts}".encode(), hashlib.sha256).hexdigest()
```

限流 60 次/分钟。

## 3. 错误码

| HTTP | code | 含义 |
|---|---|---|
| 401 | `SASAC_AUTH_FAILED` | 签名、时间戳或 AppKey 校验失败 |
| 403 | `SASAC_IP_FORBIDDEN` | 来源 IP 不在白名单 |
| 404 | `SASAC_NOT_PUBLISHED` | 该范围尚未发布数据 |
| 404 | `SASAC_VERSION_NOT_FOUND` | 版本不存在 |
| 429 | `TOO_MANY_REQUESTS` | 超出限流 |

响应形如 `{"statusCode":401,"code":"SASAC_AUTH_FAILED","error":"签名校验失败","timestamp":…,"path":"…"}`。

## 4. 响应结构

```json
{
  "version": 3,
  "publishedAt": "2026-11-30T14:02:11+08:00",
  "projects": [ { "name": "…", "purchaserName": "…", "…": "…" } ],
  "suppliers": [ { "name": "…", "creditCode": "…", "…": "…" } ],
  "orgTree": []
}
```

`/versions` 返回 `{"versions":[{"version":3,"publishedAt":"…","counts":{"projects":12,"suppliers":30,"orgTree":0}}]}`。

## 5. 字段（与《四川省国资监管九大领域业务数据指标库》采购领域一致）

### 5.1 projects（采购项目）

| 字段 | 指标 | 类型 |
|---|---|---|
| name | 采购项目名称 | 字符串 |
| purchaserName | 采购单位名称 | 字符串 |
| purchaserCode | 统一身份代码 | 字符串（18 位统一社会信用代码） |
| contact | 采购联系人 | 字符串 |
| category | 采购类别 | 字符串（工程 / 货物 / 服务） |
| method | 采购方式 | 字符串 |
| publishForm | 发布形式 | 字符串（公告公示 / 供应商邀请） |
| budgetAmount | 采购预算金额 | 数值，元 |
| awardAmount | 采购中标（成交）金额 | 数值，元 |
| procurementDate | 采购日期（采购公告日期） | 日期 yyyy-MM-dd |
| awardDate | 中标日期 | 日期 yyyy-MM-dd |
| centralized | 是否集中采购 | 字符串（是 / 否） |
| salePeriodOk | 文件发售期是否满足要求 | 字符串（是 / 否） |
| salePeriodNote | 发售期不满足要求详情 | 字符串 |
| publicityPeriodOk | 候选人公示期是否满足要求 | 字符串（是 / 否） |
| publicityPeriodNote | 公示期不满足要求详情 | 字符串 |
| wonSupplierName | 中标供应商名称 | 字符串 |
| wonSupplierCode | 中标供应商代码（统一社会信用代码） | 字符串 |
| stage | 采购实施阶段名称 | 字符串 |

### 5.2 suppliers（采购供应商）

| 字段 | 指标 | 类型 |
|---|---|---|
| name | 供应商名 | 字符串 |
| creditCode | 供应商统一信用代码 | 字符串 |
| mainBusiness | 主营业务 | 字符串 |
| foundingDate | 成立日期 | 日期 yyyy-MM-dd |
| industry | 所属行业 | 字符串 |
| profile | 企业简介 | 字符串 |
| registeredCapital | 注册资金 | 数值，万元 |

### 5.3 orgTree（采购组织结构树）

字段：`creditCode` 单位统一社会信用代码、`purchaserId` 采购单位ID、`parentId` 上级单位ID、`groupId` 所属集团ID。本期为空数组。

未填写的单元格为 `null`。
```

- [ ] **Step 2: `.env.example`**

`SUNSHINE_IDENTITY=` 行之后追加：

```bash

# ── 国资监管数据提取接口（2026-11-30）──
# 发布窗显示的对外接口基址；生产 https://ssyc.scsfjt.com/api/sasac/open/v1（根域须反代 /api/ 到 API，否则改 api-ssyc 子域）
SASAC_OPEN_BASE_URL=
# 对外接口来源 IP 白名单（逗号分隔；留空不启用）
SASAC_OPEN_IP_ALLOWLIST=
```

- [ ] **Step 3: CLAUDE.md 文末追加**

```markdown
## 国资监管数据提取·发送监管平台（2026-11-30，spec docs/superpowers/specs/2026-11-30-sasac-open-extract-api-design.md）

- :3005 采购台账「国资监管数据生成」弹窗工具栏「发送监管平台」= 把弹窗当前三张表（含人工补录）**发布为版本**（`POST /api/sasac/publish`，admin）；发布前完备性检查（空值 / 类型 / 超长逐格判定，服务端单一实现 `sasac/sasac-completeness.util.ts`），有未完备项须 `confirmIncomplete=true` 才可发布。
- 对方（另一套国资监管数据平台）**拉取**：`GET /api/sasac/open/v1/extract|versions|versions/:version`（`@Public()` + `SasacOpenAuthGuard`：`X-App-Key`/`X-Timestamp`/`X-Sign`=hex(HMAC-SHA256(AppSecret,"METHOD\n路径\n时间戳"))，±5 分钟，路径含 /api 前缀；限流 60/分钟；可选 `SASAC_OPEN_IP_ALLOWLIST`）。响应只含表格列 + version/publishedAt。
- 凭证：发布窗生成/重置（AppSecret 密文落库、明文仅生成时返回一次）；每次提取落 `SasacOpenAccessLog`（保留 180 天）。对外基址显示取 `SASAC_OPEN_BASE_URL`（生产 `https://ssyc.scsfjt.com/api/sasac/open/v1`，前提根域 `/api/` 反代到 API）。与阳光采购 SCM 推送、platform-push（省公共资源交易平台）、supervision-push（监督平台）互不相干。
```

- [ ] **Step 4: 提交**

```bash
git -C /Users/qihao/ERP2/ERP add water-erp/docs/国资监管数据提取接口说明-V1.0.md water-erp/apps/api/.env.example CLAUDE.md
git -C /Users/qihao/ERP2/ERP commit -m "docs(sasac): 国资监管数据提取接口说明 V1.0 + 环境变量样例 + 项目注记

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## 收尾核对（对照 spec）

- [ ] §2 流程五步逐条在 :3005 手动走通（Task 8 Step 3）
- [ ] §4 七个管理端点、§5.1 三个对外端点与 spec 表一致（`npx tsx scripts/list-uncovered-routes.ts` 无 sasac 未覆盖）
- [ ] `pnpm --filter api test -- sasac` 全绿；`pnpm --filter api test:e2e -- sasac-open` 全绿；`pnpm --filter web test` 全绿
- [ ] 对外响应不含 `id` / `archived` / `steps` / `isTemporary` / `incompleteCount`（e2e 已锁）
- [ ] 生产：env `SASAC_OPEN_BASE_URL=https://ssyc.scsfjt.com/api/sasac/open/v1`；`curl -i https://ssyc.scsfjt.com/api/sasac/open/v1/extract` 得 401 `SASAC_AUTH_FAILED`（若为门户 404 → 改 api-ssyc 子域并同步文档）；`/api/sasac/open/` 已由代码默认排除 GET（`operation-log.filter.ts`），无需再设 env

---

## 执行期修订（2026-11-30）

实施与终审（终审修复提交 `fix(sasac): 终审修复——…`）期间对本计划的偏离，**全部以 spec §11「执行期修订」为准**，此处只列条目名：快照行数统计列 `projectCount/supplierCount/orgTreeCount`（Task 1 迁移之后追加 `20261130150000_sasac_snapshot_counts`）；`stripInternalFields()` 由 `sanitizeRow()` 白名单替代（Task 2）；空白单元格发布为 `null`（Task 2）；`/versions/:version` 路径参数正则 `/^[1-9]\d{0,8}$/`（Task 5）；DTO 三表必填、不给默认值（Task 5）；发布窗「重置凭证」与提取记录「路径」列、凭证生成中禁关（Task 8）；对外 GET 默认排除出 OperationLog（Task 9 的 `OPERATION_LOG_EXCLUDE` 建议已落为代码默认）；发布人显示名按 `sub` 查库；凭证密文不可解 → 401 而非 500；访问日志 `appKey`/`path` 截断；发布窗按指标汇总提示、`check` 响应改为 `{ incompleteCount, affectedRows, summary, counts }`（2026-12-01 用户裁定，Task 3 / Task 7 / Task 8）。
