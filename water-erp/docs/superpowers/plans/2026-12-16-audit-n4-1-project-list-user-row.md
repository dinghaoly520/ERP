# 审计 N4-1：项目列表不整行带出账号 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /api/project-management` 不再把创建人、终止人的账号整行（密码哈希、密码副本、会话标识、手机号盲索引）下发给 leader、admin、staff。

**Architecture:** 只改一处查询形状——`ProjectManagementService.list()` 里两个账号关系从整行改成只取编号、显示名、账号名三列；平铺的 `createdByName`/`terminatedByName` 与其余字段照旧，门户零改动。验收是一条真库 e2e（设计稿的验收条），另有一条全库绊线管住同款写法（可选）。

**Tech Stack:** NestJS 11 + Prisma（`include` 里嵌 `select`）、jest（接口单测与 e2e）、supertest。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.7 表里「列表 `GET /project-management`」一行。发现原文与验收条在 `water-erp/docs/审查报告-其余门户与模块漏洞审计-2026-11-23.md`（N4-1 一节、验收表「N4-1」行）。

## 现状核对（2026-12-16，树 = 远端 main `ffb741652`）

- **外泄点只有一处**：`apps/api/src/project-management/project-management.service.ts:485-492` 的 `include: { stages: { … }, createdBy: true, terminatedBy: true }`，随后 `...item` 整行展开。`list()` 只有一个调用方——控制器 `GET /api/project-management`（类级 `@Roles('leader', 'admin', 'staff')`）。
- **跟着出去的列**：`passwordHash`、`passwordVault`（仅供应商账号非空）、`passwordChangedAt`、`webSessionId`、`sessionMeta`、`phone`/`email`/`phoneIdx`。
- **门户没有读列表行上这两个对象的代码**。工作台 `components/progress/progress-content.tsx` 与移动驾驶舱 `app/(main)/progress/page.tsx` 读的是进度接口（`progress.service.ts:256` 早已是 `select: { id, displayName, username }`）；工作台类型 `lib/types/project-management.ts` 没有声明这两个对象；其余命中（邀请记录、文件版本、选取记录）各是各的行。
- **全库同款写法**（`<账号关系>: true`）现有 6 处：本处 2 处；另外 4 处都不外泄——证书登录 `ca/ca-auth.controller.ts:182`（取绑定账号判状态，响应只回令牌、角色、账号名）、公司列表 `company/company.controller.ts:139`（`_count` 计数）、台账列表 `procurements/procurements.service.ts:643`（行经 `formatRound` 映射成显式字段）、注册审批 `supplier/supplier.service.ts:2486`（内部读状态）。与审计 Q15 的全库扫描结论一致。
- **没有用例钉旧形状**：`project-management.service.spec.ts` 里对 `list` 的用例只断言可见范围与 `mine=true` 过滤。
- **绊线算法干跑过**（只读脚本 `/tmp/e2e-harness-audit06/dry/guard-dryrun.cjs`，不起应用不连库）：Prisma DMMF 给出 17 个指向账号的关系字段名（`approvedBy`、`assignedHostUser`、`createdBy`、`creator`、`evaluator`、`expertUser`、`matchedUser`、`receiver`、`reviewedBy`、`reviewer`、`sender`、`terminatedBy`、`updatedBy`、`uploadedBy`、`uploader`、`user`、`users`）；去注释后扫全接口 700 个源码文件用时 0.8 秒，命中正是上面 6 处（第 490、491 行在本处）。

## 不在本票（评审时请定）

设计稿只采纳了审计报告修复建议的第一条（`include` 改 `select`）。另外两条和顺带看到的两处，本计划不做：

1. **全库序列化兜底**（响应里按键名剥离密码哈希等五个键）——不建议做。会话设备快照在主持人工位视图里是正当下发的（`bid.service.ts:3879`，键名是 `onlineDevice`）：按键名全局剥离拦不住改了名的外泄，却可能误伤以后正当的同名字段，还要让每个响应多走一遍递归。改用第 2 项的绊线，从「整行读法」这个源头管。
2. **已外泄的密码哈希择机轮换**——代码管不了。生产有没有部署过带这个缺陷的接口、外泄了多久，要您核；上线后建议安排内部账号改一次密码。
3. 列表还带出每个附件的存储键（`objectKey`）与识别全文（`extractedText`）——体量大、存储键不该下发，但不是账号凭据，另票。
4. 专家身份核验后回给专家本人的账号对象（`expert/expert.service.ts:207-210`）只去了密码哈希，仍带本人的会话标识与设备快照——是本人的数据、不是跨账号外泄，另票顺手收成 `select`。

## Global Constraints

- 只改查询形状：响应里其余字段（`...item` 与 `stages.attachments`）不动，不加迁移，不改门户。
- 三列固定为 `id`、`displayName`、`username`（设计稿 §3.7 行、审计报告修复建议、进度接口的先例三处同形）。
- 验收条（设计稿验收表）：leader 读项目列表，响应串不含 `passwordHash`、`passwordVault`、`webSessionId`、`sessionMeta`。
- 新文案遵术语基线：登录凭据叫「密码」，「口令」只指评标室口令。
- 读源码的 jest 用例须经 `apps/api/test/helpers/strip-comments` 去注释，不自己写一份；行号会漂，登记按「文件 :: 关系名」并数处数。
- e2e 只在私有栈上跑（库 `water_erp_e2e_a06`），用例自带库名护栏，不得对开发实时库跑。
- 编辑 `CLAUDE.md` 走 Bash（ARS 守卫拦 Edit 与 Write）。
- 提交只 add 明确的文件路径；提交后核 `git diff --cached --stat` 为空。推送等您明说。

## Review Focus

1. 门户或别的服务在读列表行上 `createdBy` 的其它列（单位、手机）——收窄后页面显示空。**核对步骤**：任务 1 第 8 步的全文检索，不是用例。
2. 创建人账号本来就没有（历史导入）或已不在——姓名字段为空、不报错。任务 1 单测「姓名照旧」的第二行。
3. 显示名为空的账号——姓名回落到账号名。任务 1 单测「姓名照旧」的第一行（终止人）。
4. 终止人与创建人不是同一人——两个关系各自收窄。任务 1 e2e 的 `terminated.terminatedBy` 等于管理员的三列。
5. staff 只见本人、leader 本公司、admin 全量——三条可见范围共用同一份映射。任务 1 e2e 三个角色各读一次。
6. 同款写法在别的模块再出现——任务 2 的绊线；不做任务 2 就没有用例管这一条。

---

## 准备（执行前）

- [x] **Step 1：取远端头，从它切新分支**（旧分支原样留着，内容已在远端）

```bash
WT=/home/asus/桌面/ERP/.claude/worktrees/audit-batch1-06-account-password
HTTPS_PROXY=socks5://127.0.0.1:7897 HTTP_PROXY=socks5://127.0.0.1:7897 git -C "$WT" fetch origin main
git -C "$WT" switch -c worktree-audit-n4-1-project-list origin/main
git -C "$WT" log -1 --format='%h %s'
```

Expected：新分支的头是 `ffb741652` 或更新的远端头；`git status` 里只有本计划文件（未跟踪，收尾随执行记录一起提交）。

- [x] **Step 2：依赖与共享包产物**（铁律：拉取后先装；动了 `packages/*/src` 必重建 dist——四个包都是按 `dist` 消费的，不重建则 e2e 套件编译就红）

```bash
cd "$WT/water-erp" && pnpm install
cd "$WT/water-erp" && pnpm --filter @water-erp/shared build && pnpm --filter @water-erp/config build && pnpm --filter @water-erp/ukey build && pnpm --filter @water-erp/client build
cd "$WT"
```

Expected：五个命令退出码都是 0。

- [x] **Step 3：私有栈**（库、Redis 容器、桶、私有 `.env`、迁移；再生成客户端、灌种子）

```bash
bash /tmp/e2e-harness-audit06/env-fingerprint.sh
bash /tmp/e2e-harness-audit06/dry/stack-up.sh && bash /tmp/e2e-harness-audit06/dry/gen-seed.sh
cd "$WT/water-erp/apps/api" && npx prisma migrate status; cd "$WT"
```

第一行记下开发 `.env` 的指纹与字节数（收尾拆栈后要对得上）。迁移状态要等私有 `.env` 落下来再查（Prisma 从它读连接串）。

Expected：自报连的是私有库 `water_erp_e2e_a06`；`Database schema is up to date!`；种子灌完无报错。

- [x] **Step 4：按 executing-plans 建本计划的台账**

```bash
/home/asus/.claude/plugins/cache/claude-plugins-official/superpowers/7.0.2/skills/subagent-driven-development/scripts/sdd-workspace "$WT/water-erp/docs/superpowers/plans/2026-12-16-audit-n4-1-project-list-user-row.md"
```

预检：两个任务没有共享接口（任务 2 只读源码），记一行 `Pre-flight: no shared interfaces`。

---

### Task 1: 项目列表的创建人、终止人只取三列

**Files:**
- Modify: `water-erp/apps/api/src/project-management/project-management.service.ts:490-491`
- Test: `water-erp/apps/api/src/project-management/project-management.service.spec.ts`（在 `describe('list 项目可见性…')` 之后加一个 describe）
- Test: `water-erp/apps/api/test/project-management-list-user-row.e2e-spec.ts`（新建）
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md:337`、`CLAUDE.md:365` 之前插一行

**Interfaces:**
- Produces: `ProjectManagementService.list()` 返回的每行里 `createdBy`、`terminatedBy` 只剩 `{ id, displayName, username }` 或 `null`；平铺的 `createdByName`、`terminatedByName` 不变。

- [x] **Step 1：写单测**——加在 `describe('list 项目可见性（2026-10-10：staff 本人、leader 本公司、admin 全量）')` 的收尾 `});` 之后、`describe('直接采购「中标单位」收口…` 之前

```ts
  describe('list 创建人与终止人只取三列，不整行带出账号（审计 N4-1）', () => {
    const ACCOUNT_COLS = { id: true, displayName: true, username: true };

    it('两个账号关系都按列取，不是整行', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([]);

      await service.list({}, { sub: 'leader-1', username: 'l', role: 'leader' });

      const { include } = prisma.projectManagementItem.findMany.mock.calls[0][0];
      expect(include.createdBy).toEqual({ select: ACCOUNT_COLS });
      expect(include.terminatedBy).toEqual({ select: ACCOUNT_COLS });
    });

    it('姓名照旧：显示名优先、账号名兜底、没有对应账号时为空（行为不变）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        {
          id: 'a',
          createdBy: { id: 'u1', displayName: '张三', username: 'zhangsan' },
          terminatedBy: { id: 'u2', displayName: null, username: 'lisi' },
        },
        { id: 'b', createdBy: null, terminatedBy: null },
      ]);

      const rows = await service.list({}, { sub: 'leader-1', username: 'l', role: 'leader' });

      expect(rows.map((r) => [r.createdByName, r.terminatedByName])).toEqual([
        ['张三', 'lisi'],
        [null, null],
      ]);
    });
  });
```

- [x] **Step 2：跑单测看红**

Run: `bash /tmp/e2e-harness-audit06/dry/unit.sh n4-1-unit-red project-management.service.spec.ts -t '审计 N4-1'`

Expected：1 failed、1 passed。红的是「两个账号关系都按列取」， received 是 `true`；「姓名照旧」钉的是没改的映射，现在就过。

- [x] **Step 3：写 e2e**——新建 `water-erp/apps/api/test/project-management-list-user-row.e2e-spec.ts`

```ts
/**
 * 项目列表不整行带出创建人与终止人的账号（2026-11-23 审计 N4-1，设计稿 3.7 的验收条）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实建两个项目、直接给其中一个落终止人，收尾按标题删掉。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

const MARK = `E2E列表账号列${Date.now()}-`;
const HDR = (cookie: string[]) => ({ Cookie: cookie, 'X-Portal': 'web' });
/** 账号行里不该离开服务端的列。写成「键位」的样子：出现在的响应键里就是外泄（全局带 g，取全部命中） */
const PRIVATE_KEY = /"(passwordHash|passwordVault|passwordChangedAt|webSessionId|sessionMeta|phoneIdx)"\s*:/g;
const base = (title: string) => ({
  requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: title,
  procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行采购',
  budgetAmount: 1, isAnnualBudget: false, projectReason: '审计 N4-1 验收', supplierRequirements: '无',
  hasProcurementDemand: false,
});

/** 建项目类护栏（样板：project-management-attachment-registration.e2e-spec.ts）：必须在启动应用之前判 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(`本用例会真实建项目，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`);
    }
  } finally {
    await probe.$disconnect();
  }
}

async function loginAs(app: INestApplication, username: string, password: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', 'web').send({ username, password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

/** 登录 cookie 里令牌的主体（账号 id） */
function subjectOf(cookie: string[]): string {
  const token = (cookie.find((c) => c.startsWith('token_web=')) ?? '').split(';')[0].slice('token_web='.length);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

type Role = 'staff' | 'leader' | 'admin';
type Cols = { id: string; displayName: string | null; username: string };

describe('项目列表不外带账号整行 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookies: Record<Role, string[]>;
  let staffCols: Cols;
  let adminCols: Cols;
  let staffName: string;
  let adminName: string;
  let activeId: string;
  let terminatedId: string;

  beforeAll(async () => {
    await assertWillConnectToE2eDatabase();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    cookies = {
      staff: await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026'),
      leader: await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026'),
      admin: await loginAs(app, 'Swhi-CGZX-admin', 'Swhi-CGZX-admin@2026'),
    };
    staffCols = await prisma.user.findUniqueOrThrow({ where: { id: subjectOf(cookies.staff) }, select: { id: true, displayName: true, username: true } });
    adminCols = await prisma.user.findUniqueOrThrow({ where: { id: subjectOf(cookies.admin) }, select: { id: true, displayName: true, username: true } });
    staffName = staffCols.displayName || staffCols.username;
    adminName = adminCols.displayName || adminCols.username;

    const create = (title: string) =>
      request(app.getHttpServer()).post('/api/project-management').set(HDR(cookies.staff)).send(base(`${MARK}${title}`)).expect(201);
    activeId = (await create('在办')).body.id;
    terminatedId = (await create('已终止')).body.id;
    // 终止人只认这一列；怎么置上的与列表读端无关——直接落列，不触发终止联动
    await prisma.projectManagementItem.update({ where: { id: terminatedId }, data: { terminatedById: adminCols.id } });
  });

  afterAll(async () => {
    try {
      if (prisma) await prisma.projectManagementItem.deleteMany({ where: { title: { contains: MARK } } }).catch(() => {});
    } finally {
      if (app) await app.close();
    }
  });

  /** 以该角色读一次列表：整份响应里不许出现账号的敏感列，再取出夹具两行 */
  const listFixtureRows = async (role: Role) => {
    const res = await request(app.getHttpServer()).get('/api/project-management').set(HDR(cookies[role])).expect(200);
    // 列出命中的键，不直接断言整份响应——失败时整份响应会被截断，看不出是哪一列出来了
    const leaked = [...new Set(res.text.match(PRIVATE_KEY) ?? [])];
    expect(leaked).toEqual([]);
    const byId = new Map<string, Record<string, any>>(res.body.map((row: Record<string, any>) => [row.id, row]));
    const active = byId.get(activeId);
    const terminated = byId.get(terminatedId);
    if (!active || !terminated) throw new Error(`${role} 的列表里没有找到夹具两行（三个种子账号应同属一家公司）`);
    return { active, terminated };
  };

  it('对照：夹具用到的两个账号在库里带着密码哈希与活动会话——修复前这些列出得来', async () => {
    for (const id of [staffCols.id, adminCols.id]) {
      const row = await prisma.user.findUniqueOrThrow({ where: { id }, select: { passwordHash: true, webSessionId: true } });
      expect(row.passwordHash).toEqual(expect.any(String));
      expect(row.webSessionId).toEqual(expect.any(String));
    }
  });

  it.each<[Role]>([['staff'], ['leader'], ['admin']])('%s 读项目列表：创建人、终止人只有编号、显示名、账号名三列', async (role) => {
    const { active, terminated } = await listFixtureRows(role);

    expect(active).toMatchObject({
      createdById: staffCols.id, createdBy: staffCols, terminatedBy: null, createdByName: staffName, terminatedByName: null,
    });
    expect(Object.keys(active.createdBy).sort()).toEqual(['displayName', 'id', 'username']);
    expect(terminated).toMatchObject({
      createdById: staffCols.id, createdBy: staffCols, terminatedById: adminCols.id,
      terminatedBy: adminCols, createdByName: staffName, terminatedByName: adminName,
    });
    expect(Object.keys(terminated.terminatedBy).sort()).toEqual(['displayName', 'id', 'username']);
  });
});
```

- [x] **Step 4：跑 e2e 看红**

Run: `bash /tmp/e2e-harness-audit06/dry/e2e.sh n4-1-e2e-red project-management-list-user-row`

Expected：1 passed（对照）、3 failed。三条都红在 `expect(leaked).toEqual([])`，失败信息里列出出来的键：`"passwordHash":`、`"passwordVault":`、`"webSessionId":`、`"sessionMeta":` 等。

- [x] **Step 5：改查询**——`project-management.service.ts` 第 490、491 行两行换成

```ts
        // 只取三列：账号整行带着密码哈希、密码副本、会话标识与手机号盲索引（审计 N4-1）
        createdBy: { select: { id: true, displayName: true, username: true } },
        terminatedBy: { select: { id: true, displayName: true, username: true } },
```

其余不动（`stages` 的 `include`、下面的 `...item` 与两个姓名字段都照旧）。

- [x] **Step 6：单测与 e2e 转绿**

Run:
```bash
bash /tmp/e2e-harness-audit06/dry/unit.sh n4-1-unit-green project-management.service.spec.ts
bash /tmp/e2e-harness-audit06/dry/e2e.sh n4-1-e2e-green project-management-list-user-row
bash /tmp/e2e-harness-audit06/dry/e2e.sh --utc n4-1-e2e-green-utc project-management-list-user-row
```

Expected：单测整个文件全过；e2e 4 passed（本机时区与 UTC 各一次）。

- [x] **Step 7：邻近两套 e2e**

Run: `bash /tmp/e2e-harness-audit06/dry/e2e.sh n4-1-neighbors project-management-attachment-registration tender-review-project`

Expected：两套全过。

- [x] **Step 8：核对没有谁在读列表行的整列**（执行时远端可能已有新消费方）

```bash
cd "$WT/water-erp" && /usr/bin/grep -rn -E "createdBy|terminatedBy" apps/web/src apps/mobile-portal/src apps/bigscreen/src apps/assistant/src apps/supplier-portal-next/src apps/expert-portal/src apps/bid-portal/src apps/public-portal/src --include='*.ts' --include='*.tsx' | /usr/bin/grep -v -E "\.test\.|__tests__" | /usr/bin/grep -v -E "createdById|createdByName|terminatedByName|terminatedById"; cd "$WT"
```

Expected：15 行上下，逐行看都不是项目列表接口（`GET /api/project-management`）来的行——进度接口、邀请记录、文件版本、选取记录各是各的行。要是多出读列表行 `createdBy.*` 的消费方，停下，按它要的列放宽 `select` 并在执行记录里记一条裁定。

- [x] **Step 9：文档同步**

设计稿 §3.7 那一行（第 337 行）行尾补落地状态：

```markdown
| 项目管理 | 列表 `GET /project-management` | `include` 改 `select`，不带出 `createdBy`、`terminatedBy` 整行（N4-1）。**2026-12-16 已落地**：只取 `id`、`displayName`、`username` 三列，平铺的两个姓名字段不变；验收 `apps/api/test/project-management-list-user-row.e2e-spec.ts`；计划 `docs/superpowers/plans/2026-12-16-audit-n4-1-project-list-user-row.md` |
```

`CLAUDE.md`「Security Hardening (API)」一节、`- **投标文件密钥信封加密**：` 那一行之前插一条。走 Bash（ARS 守卫拦 Edit 与 Write），脚本先不带 `--write` 核锚点、再落盘：

```bash
python3 -I /tmp/e2e-harness-audit06/dry/claudemd-n4-1.py insert
python3 -I /tmp/e2e-harness-audit06/dry/claudemd-n4-1.py insert --write
```

插入的那一条：

```markdown
- **关联账号的查询只取要用的列（2026-12-16，审计 N4-1）**：`include`/`select` 里不许把指向账号的关系写成 `createdBy: true` 这类整行——账号行的 `passwordHash`、`passwordVault`、`webSessionId`、`sessionMeta`、`phoneIdx` 会跟着响应出去（项目列表 `GET /project-management` 一处，leader/admin/staff 可见；已改成 `select: { id, displayName, username }`，平铺的 `createdByName`/`terminatedByName` 不变，验收 `test/project-management-list-user-row.e2e-spec.ts`）。要姓名取 `displayName`/`username`，要手机走既有明文出口并留痕。
```

- [x] **Step 10：提交两个**

```bash
git -C "$WT" add water-erp/apps/api/src/project-management/project-management.service.ts water-erp/apps/api/src/project-management/project-management.service.spec.ts water-erp/apps/api/test/project-management-list-user-row.e2e-spec.ts
git -C "$WT" commit -F /tmp/e2e-harness-audit06/dry/commit-msg-n4-1-fix.txt
git -C "$WT" add CLAUDE.md water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md
git -C "$WT" commit -F /tmp/e2e-harness-audit06/dry/commit-msg-n4-1-docs.txt
git -C "$WT" diff --cached --stat
```

提交说明（末行都是 `Co-Authored-By: Claude Code <noreply@anthropic.com>`）：

```
fix(project-management): 项目列表不再整行带出创建人与终止人的账号（审计 N4-1）

GET /api/project-management 的 include 把 createdBy、terminatedBy 整行带出：密码哈希、
密码副本、会话标识与会话设备快照、手机号盲索引随响应下发给 leader/admin/staff。
改成只取编号、显示名、账号名三列；平铺的 createdByName/terminatedByName 不变。
```

```
docs(audit): N4-1 落地——设计稿行状态与规范补一条「关联账号的查询只取要用的列」
```

Expected：`git diff --cached --stat` 输出为空；`git log -2 --stat` 的文件数分别是 3 和 2。

---

### Task 2（可选）: 同款写法的全库绊线

**Files:**
- Create: `water-erp/apps/api/src/common/user-relation-whole-row.spec.ts`
- Modify: `CLAUDE.md`（任务 1 那一条末尾补一句）

**Interfaces:**
- Consumes: 任务 1 之后的源码树（项目列表那两处已是 `select`）。
- Produces: 守卫 `common/user-relation-whole-row.spec.ts`——全接口源码里 `<账号关系>: true` 只许是登记在册的 4 处，处数也要对得上。

- [x] **Step 1：写绊线**

```ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { stripComments } from '../../test/helpers/strip-comments';

const SRC_ROOT = path.resolve(__dirname, '..');
/** 在册登记的路径都相对 apps/api（带 `src/` 前缀），与规范、文档里的写法一致 */
const API_ROOT = path.resolve(__dirname, '../..');

/**
 * 登记在册的整行读法（相对 apps/api 的路径 :: 关系名）。行号会漂，所以按「文件 :: 关系名」认、再数处数。
 * 每一处都写明账号行为什么不会跟着响应出去；新增一处先想清楚，再来登记。
 */
const REGISTERED: Record<string, { count: number; why: string }> = {
  'src/ca/ca-auth.controller.ts :: user': { count: 1, why: '证书登录：取绑定的账号判状态，响应只回令牌、角色与账号名' },
  'src/company/company.controller.ts :: users': { count: 1, why: '按公司数账号人数（_count），不是关系行' },
  'src/procurements/procurements.service.ts :: createdBy': { count: 1, why: '台账列表：行经 formatRound 映射成显式字段，创建人只出姓名、单位与联系电话' },
  'src/supplier/supplier.service.ts :: user': { count: 1, why: '注册审批：内部读账号状态，不回账号行' },
};

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** 指向账号（User 模型）的关系字段名——表里加了新的账号关系、客户端重新生成后自动纳入 */
function userRelationNames(): string[] {
  const names = new Set<string>();
  for (const model of Prisma.dmmf.datamodel.models) {
    for (const field of model.fields) {
      if (field.kind === 'object' && field.type === 'User') names.add(field.name);
    }
  }
  return [...names].sort();
}

/** `include` 与 `select` 两种写法都算：关系名后面跟着 `: true` */
function wholeRowReads(code: string, names: string[]): Array<{ name: string; line: number }> {
  const pattern = new RegExp(`(?<![\\w$.])(${names.join('|')})\\s*:\\s*true\\b`, 'g');
  const found: Array<{ name: string; line: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(code)) !== null) {
    found.push({ name: m[1], line: code.slice(0, m.index).split('\n').length });
  }
  return found;
}

describe('关联账号的查询不整行带出（审计 N4-1 同款写法绊线）', () => {
  const names = userRelationNames();

  it('账号关系名读得出，且包含项目上的两个', () => {
    expect(names).toEqual(expect.arrayContaining(['createdBy', 'terminatedBy', 'user']));
  });

  it('写法认得对：整行算、按列取不算、注释里的不算', () => {
    const sample = [
      'const a = { include: { createdBy: true } };',
      'const b = { select: { createdBy: { select: { displayName: true } } } };',
      'const c = { where: { createdBy: { id: "x" } } };',
      '// const d = { include: { terminatedBy: true } };',
      'const e = { data: { someFlag: true } };',
    ].join('\n');
    expect(wholeRowReads(stripComments(sample), names)).toEqual([{ name: 'createdBy', line: 1 }]);
  });

  it('整行读法只有登记在册的几处，处数也对得上', () => {
    const found = new Map<string, string[]>();
    for (const file of walkTs(SRC_ROOT)) {
      const rel = path.relative(API_ROOT, file).split(path.sep).join('/');
      const code = stripComments(fs.readFileSync(file, 'utf8'), { keepLines: true });
      for (const site of wholeRowReads(code, names)) {
        const key = `${rel} :: ${site.name}`;
        found.set(key, [...(found.get(key) ?? []), `${rel}:${site.line}`]);
      }
    }
    const unregistered = [...found]
      .filter(([key]) => !(key in REGISTERED))
      .map(([key, where]) => `${key}（${where.join('、')}）`);
    const mismatched = [...found]
      .filter(([key, where]) => key in REGISTERED && where.length !== REGISTERED[key].count)
      .map(([key, where]) => `${key}：在册 ${REGISTERED[key].count} 处，现有 ${where.length} 处（${where.join('、')}）`);
    const stale = Object.keys(REGISTERED).filter((key) => !found.has(key));
    expect({ 未登记: unregistered, 处数不对: mismatched, 已不存在: stale }).toEqual({ 未登记: [], 处数不对: [], 已不存在: [] });
  });
});
```

- [x] **Step 2：跑一次，现在是绿的**（修复已在）

Run: `bash /tmp/e2e-harness-audit06/dry/unit.sh n4-1-guard-green user-relation-whole-row`

Expected：3 passed。

- [x] **Step 3：看红——临时把任务 1 的修复撤回**

用编辑工具把 `project-management.service.ts` 那两行改回 `createdBy: true,` 与 `terminatedBy: true,`（注释行一并删掉），再跑：

Run: `bash /tmp/e2e-harness-audit06/dry/unit.sh n4-1-guard-red user-relation-whole-row`

Expected：1 failed、2 passed。「整行读法只有登记在册的几处」的 `未登记` 里有两条——`src/project-management/project-management.service.ts :: createdBy` 与 `:: terminatedBy`，带行号。

恢复：`git -C "$WT" checkout HEAD -- water-erp/apps/api/src/project-management/project-management.service.ts`，再跑一次回 3 passed。

- [x] **Step 4：另外两个分支看红——处数改错、登记的键改成不存在的路径**

把 `REGISTERED` 里公司那一行的 `count` 临时改成 2，再把供应商那一行的键临时改成 `src/supplier/supplier.serviceX.ts :: user`，跑同一条命令。

Expected：1 failed，三列同时有内容——`处数不对`（在册 2 处，现有 1 处）、`已不存在`（改过名的那一条）、`未登记`（真实的 `supplier.service.ts :: user`，带行号）。改回来，回 3 passed。

（只把登记注掉不够：那一处会算进「未登记」，「已不存在」这一列走不到。）

- [x] **Step 5：规范那一条补一句**

`CLAUDE.md` 任务 1 那一条的句尾接上。走 Bash，同一个脚本的两步：

```bash
python3 -I /tmp/e2e-harness-audit06/dry/claudemd-n4-1.py append
python3 -I /tmp/e2e-harness-audit06/dry/claudemd-n4-1.py append --write
```

补的那一句：

```markdown
同款绊线 `common/user-relation-whole-row.spec.ts`：关系名取自 Prisma DMMF（表里加了指向账号的新关系、客户端重新生成后自动纳入），整行读法须在册、写明为什么不外泄、处数对得上。
```

- [x] **Step 6：提交**

```bash
git -C "$WT" add water-erp/apps/api/src/common/user-relation-whole-row.spec.ts CLAUDE.md
git -C "$WT" commit -F /tmp/e2e-harness-audit06/dry/commit-msg-n4-1-guard.txt
git -C "$WT" diff --cached --stat
```

```
test(api): 关联账号的整行读法加全库绊线（审计 N4-1 同类写法）

关系名取自 Prisma DMMF；在册四处各写明为什么不外泄，新增一处不登记、处数变了、登记失效都红。
```

Expected：暂存区为空；`git log -1 --stat` 是 2 个文件。

---

## 收尾

- [x] **Step 1：本地 verify 闸**

Run: `bash /tmp/e2e-harness-audit06/dry/verify.sh n4-1-final`

Expected：`pnpm verify` 退出码 0、30 步全过；接口单测套件数比任务前多 1（任务 2 做了才有）。

- [x] **Step 2：术语扫描**（只读）

Run:
```bash
python3 -I /tmp/e2e-harness-audit06/dry/term-scan-branch.py origin/main HEAD 源码
python3 -I /tmp/e2e-harness-audit06/dry/term-scan-branch.py origin/main HEAD 测试
python3 -I /tmp/e2e-harness-audit06/dry/term-scan-branch.py origin/main HEAD 文档
```

Expected：三路都没有命中。

- [x] **Step 3：独立评审**（Native 走法）——按 executing-plans 出评审包、派一个新上下文的评审者看整条分支，评审重点带上本计划 Review Focus 原文；Critical 与 Important 进一轮修复（每条先红后绿再跑全套），Minor 记台账。

- [x] **Step 4：拆私有栈**——`bash /tmp/e2e-harness-audit06/teardown.sh`，再跑 `verify-teardown.sh` 与 `env-fingerprint.sh`。

Expected：私有库、容器、桶都没了；开发 `.env` 的指纹与字节数和执行前 `env-fingerprint.sh` 的读数一致（动手前先跑一次记下来）。

- [x] **Step 5：执行记录**——在本计划末尾写提交号、红绿证据、评审结论与裁定；记忆里把「第 7 处零实现（N4-1 …）」那一行改成已做完。合入与推送等您明说。

## 执行记录（2026-12-16，Native）

**裁定与分支**：用户「任务 2 的绊线做，Native」。分支 `worktree-audit-n4-1-project-list`，基点 `38189afb3`（出计划时远端是 `ffb741652`，其后进了术语巡查收官线 11 个提交；与本计划相关的文件只动了 `CLAUDE.md` 两行，锚点仍唯一）。私有栈：库 `water_erp_e2e_a06`、273 条迁移；开发 `.env` 指纹 `9d492364c0d714b3`／6367 字节。

**提交**

| 提交 | 内容 |
|---|---|
| `bac1b06de` | 修复（两个关系各取三列）＋单测两条＋e2e |
| `cb12c9693` | 设计稿行状态、`CLAUDE.md`「安全加固」一条 |
| `3d7d11ba8` | 全库绊线 `common/user-relation-whole-row.spec.ts`、`CLAUDE.md` 那条补句 |
| `311f8af47` | 顺手修：供应商密码重置申请列表的接口摘要去英文（远端头自己红，见下） |
| （其后一个） | 本计划与执行记录 |

**红绿证据**（日志在 `/tmp/e2e-harness-audit06/dry/`）

- 单测 `project-management.service.spec.ts`：修复前 1 failed（收到 `true`）、1 passed；修复后 165/165。
- e2e `project-management-list-user-row`：修复前 3 failed——失败信息列出 `"passwordHash":`、`"passwordVault":`、`"webSessionId":`、`"sessionMeta":` 等键，对照 1 passed；修复后本机时区 4/4、UTC 4/4。
- 邻近两套 `project-management-attachment-registration`＋`tender-review-project`：14/14。
- 绊线 `user-relation-whole-row`：3/3。变异看红：临时撤回修复 → 「未登记」两条，带行号 490、491；处数改成 2 → 「处数不对」；登记的键改名 → 「已不存在」与「未登记」同出。
- 门户消费方：全文检索 20 行，逐行看过，没有读项目列表行上 `createdBy`／`terminatedBy` 对象的。

**与计划的出入（都是执行中的裁定）**

1. 准备段漏了「拉取后重建共享包 dist」。远端新导出 `isLegalTenderMethod`，e2e 套件编译就红（TS2724）；重建四个共享包后恢复。准备段已补。
2. e2e 的外泄断言由「整份响应不匹配」改成「列出命中的键、再断言为空」。jest 会把整份响应截断，原写法红了也看不出是哪一列出来了。
3. 绊线的相对路径少了 `src/` 前缀，在册四条全对不上、修好的树上反而红；改成相对 `apps/api` 起算，登记的键保留 `src/` 前缀。
4. 计划原先的「反向变异」说错了：只把登记注掉，那一处算「未登记」，走不到「已不存在」；要触发它得把键改成不存在的路径。两种变异各看了一次，计划已改。

**远端头自己是红的**：`38189afb3` 的 CI（run 49747572357）validate 失败在接口单测——`logging/api-operation-summary.spec.ts` 点名 `auth/supplier-password-reset.controller.ts:22` 的摘要里有 `admin`。术语巡查线把守卫扩成「摘要不含英文」（`5330b32c3`），审计第 6 处线带进来的这句摘要没跟着改，合并后没人收口。本分支顺手修（「非 admin」写「非管理员」），单列提交 `311f8af47`；守卫 6/6 转绿。

**术语扫描**：源码 0；测试 6 处、本计划 8 处，都是引号里的代码记号（展开运算符、`...item`、`deleteMany(...)`）与被引用的原句——其中一句开发用报错「已在启动应用之前中止」与 6 份既有 e2e 同句，不是用户可见文案（「中止」在基线里只限作项目状态时）。没有新增的用户可见文案。

**verify**：`pnpm verify` 两次。第一次（头 `3d7d11ba8`）29/30，红在接口摘要守卫，就是上面那条；第二次（头 `311f8af47`）30/30，接口单测 507 套件 7779 条，各包 node:test 失败 0。

**全量 e2e**（私有栈，本机时区）：32 套件 358 条。主跑 31 套件 357 条过；`announcement-tender-source-key` 在带后缀的私有库上被库名护栏挡在启动前（预期内，与上一轮同），带 `CI=true` 单跑 1/1。

**独立评审**（新上下文的评审者只读整分支 `38189afb3..3d7d11ba8`）：结论能合入，Critical 0、Important 0、Minor 7。评审者逐处核过：`list()` 只有控制器一个调用方；在册 4 处有 3 处的理由与代码完全相符；直接读账号表不带 `select` 的 16 处现在都不进响应；e2e 每条断言都没有空过的口子（夹具缺失即抛错、键集合精确断言、对照用例不成立时是红）；三个种子账号同属 `co-swhi-sjy`；e2e 串行（`maxWorkers: 1`）。第 4 个提交 `311f8af47` 在评审范围之外。

**延后的次要项**（评审 7 条 Minor，没修，等用户定另票还是顺手改）：

1. 绊线只认「关系: true」这一种写法，看不到直接读账号表不带 `select`、键加引号或用计算键、`关系: {}`；`CLAUDE.md` 那条与登记表注释没写这个边界。
2. 在册 `procurements.service.ts :: createdBy` 的理由多列了「联系电话」——核实属实：`formatRound` 从这一处只取显示名与单位，联系电话出自另几处带 `select` 的读取。
3. e2e 收尾 `deleteMany(...).catch(() => {})` 把失败吞掉（样板用例同款写法）。
4. 对照用例的标题「修复前这些列出得来」说的比验的多。
5. 非 Prisma 的对象字面量（权限表、投影白名单里的 `{ user: true }`）也会被当成整行读法，登记表注释没说这类理由怎么写。
6. 计划正文四处没同步——评审者读的是同步前的版本，执行中已改，就是上面「与计划的出入」那四条。
7. 单测新增块后面两个空行——原文件那里本来就是两个，插入时原样保留，不是新增。

**评审放下不判的十一条，逐条裁定**：序列化兜底、密码哈希轮换、附件存储键与识别全文、专家本人账号对象——计划「不在本票」已列，等用户定；把「直接读账号表不带 `select`」纳入绊线——本票不扩，随第 1 条次要项交用户；非账号模型的整行读法、绊线不扫 `scripts`／`seed`／`test`、`CLAUDE.md` 存量「口令」措辞、e2e 留下的日志行与部门行、种子账号会话被轮换、账号删除后的外键行为——都不属本票，维持。

**拆栈**：私有库、Redis 容器、桶、私有 `.env` 都已清掉并独立核对；别的会话的库、容器、桶没动；开发 `.env` 指纹 `9d492364c0d714b3`／6367 字节，与起栈前一致。

**证据**：`/tmp/e2e-harness-audit06/`——`dry/u-n4-1-*.log`、`dry/e-n4-1-*.log`、`dry/verify-exec.txt`、`final-review-n4-1.md`、`ledger-n4-1.md`。

## 合回本地 main 与顺手修（2026-12-16 晚）

**用户裁定**：「合回本地 main」（不推送）；远端头的第二处红「工作台这条顺手修」。

**第一次没合成**：19:40 跑带守卫的快进脚本，两条守卫拦下、主检出没写。本地 `main` 在 18:36 被别的会话同步到 `549edee11`（带进远端 152 个提交），19:08 又加了 `3e1ee3f63`——与本分支的 `311f8af47` 是同一处、同一句话（用户 19:05 指示那个会话单独收口的），不再是核对过的 `7eb8db8f8`；主检出里另有 CA 解绑线的 13 个已跟踪文件未提交，其中 `CLAUDE.md` 与本分支有交集。别的会话正在写的工作区不动，等它提交后按当时的头重做。

**顺手修的第二处红**：`0fb7175e7`（17:51）按用户二次裁定把阶段卡的操作按钮改回右侧纵列——标题列占余宽、放不下自然换行，按钮列恒在右侧、不落行。读源码用例「阶段卡标题行放不下时换行」还钉在 2026-12-15 的换行契约上，自 17:51 起在远端 main 与本地 main 的工作台单测里都红；远端 CI 自 `38189afb3` 起连红 5 次，两处原因就是它与上面的接口摘要。这条用例要有了远端头的新组件才红，所以先把远端 main 到 `ad891807b`（本地 main 已含的那个头）并进本分支，再在它上面改——组件不动；更新的 3 个远端提交（到 `b41a65f1d`，含一条迁移）留到推送时再并。

**新增提交**（本分支）

| 提交 | 内容 |
|---|---|
| `61ecbb889` | Merge：N4-1 分支 × 远端 main（`ad891807b`），零冲突 |
| `bfcbe0a28` | 工作台 `opening-field-ui-contract.test.ts` 那条按现行排布重写：所在行不写 `flex-wrap`、标题列 `min-w-0` 加 `flex-1`、按钮列开在标题列之后且带 `shrink-0` 与 `flex-col` |
| （其后一个） | 本节 |

**红绿证据**

- 并进远端头后先红：该文件 12 条红 1 条，报「标题与操作按钮所在行须允许换行」。重写后 12/12。
- 变异六种都红在对应那条上：标题列退回 `grow basis-max`、标题列去掉 `min-w-0`、按钮列去掉 `shrink-0`、按钮列去掉 `flex-col`、所在行加回 `flex-wrap`、整份换回 `38189afb3` 的旧排布。还原后组件与提交里的逐字节一致，12/12。
- 工作台全量 610 条（606 过、4 跳过、0 红）。术语扫描：这个提交的测试文件 0 处。

**取舍**：这条用例不再保证窄屏下标题不折行——按钮恒在右侧时标题只能占余宽，这是二次裁定自带的；要改回收标题下方，得连同这条契约一起改。

**verify 与 e2e**

| 树 | verify | e2e |
|---|---|---|
| 分支头 `bfcbe0a28` | 30/30；接口单测 507 套件 7779 条；门户与共享包的 node:test 合计 1907 条（1903 过、4 跳过、0 红） | 列表用例加两个邻居 3 套件 18 条过 |
| 合并提交 `e2e39795f`（父 `bfcbe0a28`、`3e1ee3f63`） | 30/30；接口单测 507 套件 7779 条；node:test 合计 1907 条（1903 过、4 跳过、0 红） | 3 套件 18 条过；列表用例另在 UTC 下 4 条过 |

**合回本地 main 的做法**：合并提交只放在本地的分支 `integrate/n4-1-into-local-main` 上——推送仍推本分支，别推合并提交（它带着别的会话两个没推的文档提交）。合并提交比本地 `main` 只多 8 个文件（上面的 7 个加这条用例），不带来迁移、依赖与共享包的变化。主检出由用户跑带守卫的脚本快进：在 `main`、头没动、没有进行中的操作、暂存区空、已跟踪文件零脏、进来的路径没有同名未跟踪文件，全过才写；夹具仓库上 18 种情形试过。本节提交在合并提交之后，所以主检出快进的目标是含本节的那个合并提交（这里写不下它自己的提交号）。CA 解绑线一提交，`main` 就会再动，届时按新的头重做一次合并与上表两项（`CLAUDE.md` 两边都改，动手前重算冲突）。
