# 日志里带项目名 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 请求完成行在网址之外带上项目的编号与名称，同一份写进 `OperationLog.meta.project`；:3005 操作日志页面每行显示项目、点一下按项目筛、导出 txt 多一行项目。

**Architecture:** 两个打印点（操作日志拦截器、异常过滤器）在请求收尾时，把路径参数里形似主键的值交给新服务 `LogResourceService`（按 投标项目 → 项目管理项 → 旧立项表 查编号与名称，带缓存、300 毫秒时限、在途合并），解析完再走原来的打行与落库；没有可查的参数时走原来的同步路径。完成行的项目段只从 `entry.meta.project` 取，所以行里显示的与库里存的是同一份。读端加一条可见性规则（非 admin 读不到失败行的项目）和关键词匹配；工作台在现有行里加一行、展开项加一项、改一句提示。

**Tech Stack:** NestJS 11、Prisma 6.19、jest（ts-jest）、supertest（e2e，隔离库）；工作台 Next.js 16 / React 19 / node:test（`tsx --test`）。

**Spec:** `docs/superpowers/specs/2026-12-08-log-project-label-design.md`（用户 2026-12-08 通过；第 10 节替用户定的十二条一并通过）

## 审阅要点（先看这一节）

- **改哪里**：接口侧新增 `log-resource.util.ts`（纯函数）与 `log-resource.service.ts`（解析器）两个文件，改拦截器、异常过滤器、完成行排版、读端、模块登记五处；工作台改类型、视图函数、导出、行组件、页签五个文件；e2e 在现有 `operation-log.e2e-spec.ts` 里加四条。没有迁移、没有新环境变量。
- **现有行为唯一的变化**：路径里带形似主键的参数的请求，完成行与落库晚到几毫秒（至多 300 毫秒），行里多一段项目、库里多一个键；其余请求一步不变。
- **连带改动**：拦截器的构造函数多一个必注入的依赖，另有两份项目管理模块的用例（它们把拦截器挂进测试模块）各补一行依赖——Task 5。解析器设成必注入而不是可选：可选的话漏了就静默不显示项目，没法发现。
- **行里的名字与库里的名字同源**：都出自 `entry.meta.project`；行里截 40 字，库里存到 100 字。
- **读端规则是新加的限制**：非 admin 读不到自己失败请求（状态码不小于 400）带的项目名——设计稿 5.7 已通过；实现上是「库里照存、读时摘掉」，不是写库时就不存（admin 排障要看）。
- **e2e 样本**：新建一个没有归属公司的 OPENING 阶段投标项目，用它的主键打三条真实路由（200、409、被守卫拒的 403），跑完删掉项目与日志行。
- **合回与推送都不会自动发生**：Task 13 的前提是用户同意合回；推送等用户说。

## Global Constraints

- **基点与工作区**：代码基点是本地 main `99228a183`，行号按它。全部改动在隔离工作区 `/home/asus/桌面/ERP/.worktrees/log-project-name`（分支 `feat/log-project-name`）里做；主检出有别的会话，不在那里动手，不跑任何安装命令。下文 `<WT>` 指这个工作区的 `water-erp/`，`<WT_API>` 指 `<WT>/apps/api`。
- **不加表、不加列、不加迁移、不加环境变量**（设计稿 5.4、6）。
- **查什么**：只看路径参数 `req.params` 的值，形状 `^[A-Za-z0-9_-]{10,64}$`；按出现顺序去重，至多取前 3 个。按 投标项目（`bidProject`，取 `projectCode`/`name`）→ 项目管理项（`projectManagementItem`，取 `projectCode`/`title`）→ 旧立项表（`procurementProject`，取 `projectCode`/`title`）的顺序查，命中即停，一行至多带一个项目；只 `select` 这两列（设计稿 5.1）。
- **什么时候不查**：这一行既不打完成行（`HTTP_ACCESS_LOG=off`）也不落库（操作日志关着，或命中排除表）时不查。
- **解析器**：每个请求 300 毫秒，超时按查不到，后到的结果照样进缓存；查到的缓存 10 分钟、查不到 60 秒、至多 5,000 条（满了淘汰最早写入的）；同一个主键同时只发一条查询；任何异常都按查不到处理，不往上抛，返回的承诺不拒绝；查库出错或超时，每分钟至多一条 `warn`（设计稿 5.2）。
- **完成行**：`→ 动作〔项目 编号 · 名称〕 方法 路径 状态 耗时ms`。项目段在动作之后、方法之前，没有动作名时紧跟箭头；没有编号时只有名称；过 `singleLineLogText`，`〔〕` 换成 `?`，名称 40 字、编号 64 字截断（带 `…[截断]`）；不着色；4xx、5xx 行同样带。项目段之后的内容与现在逐字一致（设计稿 5.3）。
- **落库**：`meta.project = { kind: 'bid' | 'pmi' | 'procurement', id, code?, name }`，`code` 为空时没有这个键；`name`、`code` 先过 `sanitizeLogText`、去首尾空白，再按名称 100 字、编号 64 字截断（不带标记）；查不到时没有 `project` 键（设计稿 5.4）。
- **两个出口**：没有可查的参数——与现在逐步相同（同步打行、同步落库）。有——「这次请求已记过」的标志位 `__oplogRecorded` 同步置上，解析完才打行与落库；不等它（响应先走），`durationMs` 在解析之前算好。异步段里的收尾函数自带 try/catch：微任务里抛出去没人接，Node 默认会让进程退出（设计稿 5.5）。
- **读端**：admin 以外的读者，状态码不小于 400 的行不带 `meta.project`；`keyword`（包含即命中、区分大小写）另外匹配 `meta.project.code`、`meta.project.name`，非 admin 只对状态码小于 400 的行生效（设计稿 5.7、5.8）。
- **页面文案（逐字）**：关键词框提示「关键词（路径 / 查询串 / 项目）」；项目按钮的悬浮提示「只看这个项目的记录」；展开详情的项名「项目」；导出 txt 多一行「    项目：编号 名称」（编号与名称之间一个空格；没有项目不加）。文案只写中文，不带内部术语。
- **行组件**：项目那一行只用工具类（CLAUDE.md「手写类上的工具类不生效」）；点击不触发行的展开。动手写页面元素之前按仓库的 cgzxui 技能对一遍。
- **测试命令**（不经 pnpm；不在 `apps/api` 里跑 `pnpm exec`、`pnpm test`）：
  - API 单测：`cd <WT_API> && ./node_modules/.bin/jest <pattern>`。新导出还没实现时跑 RED，加 `--transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`（否则类型诊断会让整套用例「failed to run」，看不到断言）。
  - API 类型：同目录 `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`（不重建 `dist`）。
  - 工作台：`cd <WT>/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false`、`./node_modules/.bin/tsx --test "src/**/*.test.ts"`（只跑一个文件，就把引号里的内容换成那个路径）。
  - 全库闸（`cd <WT>`）：`bash scripts/check-cgzxui-redcards.sh --ci`、`bash scripts/copy-lint.selftest.sh && bash scripts/copy-lint.sh --ci`、`node scripts/check-hand-class-color.selftest.mjs && node scripts/check-hand-class-color.mjs --ci`。
  - e2e：只经隔离环境——`WT_API=<WT_API> bash /tmp/e2e-harness/ns-wt.sh <命令…>`（命令在 `<WT_API>` 下执行，例如 `./node_modules/.bin/jest --config test/jest-e2e.json --forceExit test/operation-log.e2e-spec.ts`）。不碰开发库。
- **提交**：每个任务一个提交；只 `git add` 本任务列出的文件，禁 `git add -A` / `git add .`；提交前 `git branch --show-current` 与 `git status --short` 确认在 `feat/log-project-name` 上、没卷入别人的改动；提交信息前缀 `feat(logging):`（测试与文档任务用 `test(logging):`、`docs(logging):`），结尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；**不推送**。
- **CLAUDE.md 只能用脚本改**（仓库的守卫会拦 Edit 与 Write），单独一个提交。
- **合回 main 另行请示**：先告知 erp-28 会话，确认主检出没有已跟踪文件的改动，变基后在新基点重跑 Task 11，再 `--ff-only` 合回。

## Review Focus

1. **项目名称是用户填的**——名称带换行、控制字符、转义码或 `〔〕` 时：完成行仍是一行、项目段不会被提前闭合，库里存的是净化后的值。→ Task 2 的「净化后存」「名称与编号里的换行、控制字符、〔〕换成 ?」，Task 4 的排版用例，Task 9 的导出用例。
2. **项目管理项可以不填编号**——存下来的没有 `code` 键，行里只有名称，页面按名称筛。→ Task 2 的「项目 编号 · 名称；没有编号只有名称」，Task 3 的「按三张表的顺序查」，Task 9 的「点项目时筛选用」。
3. **数据库卡住或出错时请求收尾**——至多等 300 毫秒，行照打、库照落；同一个主键只占一条查询；收尾自身出错也不留下没人接的拒绝。→ Task 3 的「超过 300 毫秒」「同一个主键的并发请求」「查库出错」，Task 5、Task 6 的「解析器拒绝了、或收尾自身出错」。
4. **非 admin 拿主键探被拒的请求**——自己的操作历史里读不到那个项目的名字，拿名称片段试关键词也试不出来。→ Task 7 的两条读端用例，Task 8 的 ③。
5. **请求转后台**（项目管理慢接口回 202）——任务结束时补记的那一条也带项目。→ Task 5 的「转后台的请求」。

## 文件结构

| 文件 | 职责 | 任务 |
|---|---|---|
| `apps/api/src/operation-log/operation-log.types.ts` | `LogProjectKind`、`LogProject`、`OperationLogMeta.project` | 2 |
| `apps/api/src/operation-log/log-resource.util.ts`（新） | 纯函数：候选参数、落库前的净化与截断、完成行里的项目段、并入 meta | 2 |
| `apps/api/src/operation-log/log-resource.service.ts`（新） | `LogResourceService`：查三张表、缓存、时限、在途合并、告警节流 | 3 |
| `apps/api/src/operation-log/operation-log.module.ts` | 提供并导出 `LogResourceService` | 3 |
| `apps/api/src/logging/request-line.util.ts`、`request-line.ts` | 完成行多一段项目 | 4 |
| `apps/api/src/operation-log/operation-log.interceptor.ts` | 打印点一 | 5 |
| `apps/api/src/common/filters/http-exception.filter.ts` | 打印点二 | 6 |
| `apps/api/src/operation-log/operation-log.service.ts` | 读端：关键词匹配、非 admin 的失败行不带项目 | 7 |
| `apps/api/test/operation-log.e2e-spec.ts` | 端到端 | 8 |
| `apps/web/src/lib/api/operation-log.ts`、`operation-log-view.ts`、`history-export.ts` | 类型、视图函数、导出 | 9 |
| `apps/web/src/components/admin/health/operation-log-row.tsx`、`operation-log-tab.tsx` | 行里加一行、展开项、筛选接线 | 10 |

---

### Task 1: 工作区接线与基线

**Files:** 无（只动工作区里不入库的东西）

- [ ] **Step 1: 接依赖（不安装，用符号链接）**

```bash
WT=/home/asus/桌面/ERP/.worktrees/log-project-name/water-erp
MAIN=/home/asus/桌面/ERP/water-erp
ln -s "$MAIN/node_modules" "$WT/node_modules"
ln -s "$MAIN/apps/api/node_modules" "$WT/apps/api/node_modules"
ln -s "$MAIN/apps/web/node_modules" "$WT/apps/web/node_modules"
: > "$WT/apps/api/.env"          # 空占位：e2e 的包装脚本要求它在；单测不读它
mkdir -p "$WT/apps/api/uploads"
git -C "$WT" status --short
```

Expected: 只有三个 `??` 行（三个软链——`node_modules/` 这条忽略规则不匹配软链，它们永远不能 `git add`）；`.env` 与 `uploads/` 不出现。

- [ ] **Step 2: API 基线**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/operation-log src/logging src/common/filters src/project-management/pmi-pending.interceptor.spec.ts src/project-management/project-management.controller.spec.ts 2>&1 | tail -n 8`
Expected: `Tests:   <N> passed, <N> total`，没有失败的套件。记下 N。
Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 3: 工作台基线**

Run: `cd <WT>/apps/web && ./node_modules/.bin/tsx --test "src/**/*.test.ts" 2>&1 | tail -n 10`
Expected: `# fail 0`。记下 pass 数。
Run: `./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 没有输出。

基线有红：停下来报告，不往下做。本任务没有提交。

---

### Task 2: 类型与纯函数

**Files:**
- Modify: `apps/api/src/operation-log/operation-log.types.ts:2-8`
- Create: `apps/api/src/operation-log/log-resource.util.ts`
- Test: `apps/api/src/operation-log/log-resource.util.spec.ts`

**Interfaces:**
- Produces（`operation-log.types.ts`）:

```ts
export type LogProjectKind = 'bid' | 'pmi' | 'procurement';
export interface LogProject { kind: LogProjectKind; id: string; code?: string; name: string }
// OperationLogMeta 多一个键
project?: LogProject;
```

- Produces（`log-resource.util.ts`）:

```ts
export const PROJECT_CANDIDATE_MAX = 3;
export const PROJECT_ID_SHAPE = /^[A-Za-z0-9_-]{10,64}$/;
/** 路径参数里形似主键的值：按出现顺序去重，至多前 PROJECT_CANDIDATE_MAX 个 */
export function projectCandidates(params: unknown): string[];
/** 查到的行 → 落库形状：净化、去首尾空白、按上限截断；编号为空不带 code 键 */
export function toLogProject(row: { kind: LogProjectKind; id: string; code?: string | null; name: string }): LogProject;
/** 完成行里的项目段（不含括号）：`项目 编号 · 名称`；不是项目、或两样都空为 null */
export function projectLineLabel(value: unknown): string | null;
/** 把项目并进 entry.meta（原有键不动）；project 为 null 时什么都不做 */
export function attachLogProject(entry: OperationLogEntry, project: LogProject | null): void;
```

上限：落库 名称 100、编号 64（`slice`，不带标记）；完成行 名称 40、编号 64（`truncateLogText`，带 `…[截断]`）。净化用 `logging/log-format.util.ts` 现成的 `sanitizeLogText`、`singleLineLogText`、`truncateLogText`。

- [ ] **Step 1: 写失败的用例**（`log-resource.util.spec.ts`）

```ts
import type { LogProject, OperationLogEntry } from './operation-log.types';
import { attachLogProject, projectCandidates, projectLineLabel, toLogProject } from './log-resource.util';

describe('projectCandidates（设计稿 5.1）', () => {
  it('按出现顺序取形似主键的值并去重；短值、非文本不算', () => {
    expect(projectCandidates({ id: 'cmvt4oyta02lguur8a8ep21b5' })).toEqual(['cmvt4oyta02lguur8a8ep21b5']);
    expect(projectCandidates({ id: 'cmqhero-bid-proj01' })).toEqual(['cmqhero-bid-proj01']); // 早期的固定主键
    expect(projectCandidates({ month: '2026_11', round: '1', id: 'cmvt4oyta02lguur8a8ep21b5', again: 'cmvt4oyta02lguur8a8ep21b5' }))
      .toEqual(['cmvt4oyta02lguur8a8ep21b5']);
    expect(projectCandidates({ id: ['a', 'b'] })).toEqual([]);
  });
  it('至多取前 3 个；没有参数时为空', () => {
    expect(projectCandidates({ a: 'aaaaaaaaaaaa', b: 'bbbbbbbbbbbb', c: 'cccccccccccc', d: 'dddddddddddd' }))
      .toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc']);
    expect(projectCandidates(undefined)).toEqual([]);
    expect(projectCandidates({})).toEqual([]);
  });
});

describe('toLogProject（设计稿 5.4）', () => {
  it('净化后存：控制字符换 ?；编号为空就没有 code 键', () => {
    expect(toLogProject({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003\u001b[31m' }))
      .toEqual({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003?[31m' });
    expect(toLogProject({ kind: 'pmi', id: 'x', code: null, name: '合同及编' })).toEqual({ kind: 'pmi', id: 'x', name: '合同及编' });
    expect(toLogProject({ kind: 'pmi', id: 'x', code: '  ', name: ' 合同及编 ' })).toEqual({ kind: 'pmi', id: 'x', name: '合同及编' });
  });
  it('名称超过 100 字截断、不带标记；编号超过 64 字截断', () => {
    expect(toLogProject({ kind: 'bid', id: 'x', code: 'C'.repeat(70), name: '名'.repeat(120) }))
      .toEqual({ kind: 'bid', id: 'x', code: 'C'.repeat(64), name: '名'.repeat(100) });
  });
});

describe('projectLineLabel（设计稿 5.3）', () => {
  const p = (over: Partial<LogProject>): LogProject =>
    ({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003', ...over });
  it('项目 编号 · 名称；没有编号只有名称', () => {
    expect(projectLineLabel(p({}))).toBe('项目 DMGY-TP-2026103006 · 1030谈判采购003');
    expect(projectLineLabel(p({ code: undefined }))).toBe('项目 1030谈判采购003');
  });
  it('名称与编号里的换行、控制字符、〔〕换成 ?；名称超过 40 字截断并带标记', () => {
    expect(projectLineLabel(p({ name: '第一行\n第二行\u001b[0m〔甲〕' }))).toBe('项目 DMGY-TP-2026103006 · 第一行?第二行?[0m?甲?');
    expect(projectLineLabel(p({ code: '编〔号〕', name: '' }))).toBe('项目 编?号?');
    expect(projectLineLabel(p({ name: '长'.repeat(41) }))).toBe(`项目 DMGY-TP-2026103006 · ${'长'.repeat(40)}…[截断]`);
    expect(projectLineLabel(p({ code: 'C'.repeat(65), name: '' }))).toBe(`项目 ${'C'.repeat(64)}…[截断]`); // 编号超过 64 字
  });
  it('不是项目、或编号与名称都是空的：null', () => {
    expect(projectLineLabel(null)).toBeNull();
    expect(projectLineLabel({ kind: 'bid', id: 'x' })).toBeNull();
    expect(projectLineLabel(p({ code: ' ', name: '' }))).toBeNull();
  });
});

describe('attachLogProject', () => {
  const base = {
    userId: null, username: null, role: null, portal: null, method: 'GET', path: '/api/x', query: null, body: null,
    statusCode: 200, durationMs: 1, ipAddress: null, userAgent: null, referer: null, error: null,
  };
  it('把项目并进 meta、原有的键不动；没有项目时 meta 不变', () => {
    const project = toLogProject({ kind: 'bid', id: 'x', code: 'B-1', name: '项目一' });
    const entry: OperationLogEntry = { ...base, meta: { requestId: '4be10a77' } };
    attachLogProject(entry, project);
    expect(entry.meta).toEqual({ requestId: '4be10a77', project });
    const bare: OperationLogEntry = { ...base };
    attachLogProject(bare, null);
    expect(bare.meta).toBeUndefined();
  });
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/operation-log/log-resource.util.spec.ts --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL，`Cannot find module './log-resource.util'`。

- [ ] **Step 3: 实现**（两个文件按 Interfaces 写；`projectLineLabel` 先判形状——对象且 `name` 是文本，再 `singleLineLogText` → `〔〕` 换 `?` → 截断，编号与名称用 ` · ` 连接）
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/jest src/operation-log/log-resource.util.spec.ts`
Expected: `Tests:   8 passed, 8 total`。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 5: 提交**（`git add water-erp/apps/api/src/operation-log/operation-log.types.ts water-erp/apps/api/src/operation-log/log-resource.util.ts water-erp/apps/api/src/operation-log/log-resource.util.spec.ts`；信息 `feat(logging): 日志行带项目名——类型与纯函数`）

---

### Task 3: 解析器 `LogResourceService`

**Files:**
- Create: `apps/api/src/operation-log/log-resource.service.ts`
- Test: `apps/api/src/operation-log/log-resource.service.spec.ts`
- Modify: `apps/api/src/operation-log/operation-log.module.ts:14-15`

**Interfaces:**
- Consumes: Task 2 的 `projectCandidates`、`toLogProject`。
- Produces:

```ts
export const LOOKUP_BUDGET_MS = 300;

@Injectable()
export class LogResourceService {
  /** 用例里替换它来拨时钟 */
  now: () => number = Date.now;
  constructor(private readonly prisma: PrismaService);
  /** 没有可查的参数：返回 null（调用方走同步路径）；有：一个不会拒绝的承诺，查不到时兑现 null */
  resolve(req: { params?: unknown }): Promise<LogProject | null> | null;
}
```

`OperationLogModule` 的 `providers` 加 `LogResourceService`，`exports` 变成 `[OperationLogService, LogResourceService]`。

实现要点（签名与用例定不下来的那几处）：缓存两张表——`Map<string, { project: LogProject | null; expiresAt: number }>`（命中 10 分钟、未命中 60 秒，`now < expiresAt` 才算有效；满了删最早写入的一个）与在途表 `Map<string, Promise<LogProject | null>>`（`lookupOne` 的 `.finally` 里摘掉）。每个候选主键：先看缓存；没命中且已过时限就停；否则 `Promise.race`（查询 vs. 定时器，定时器 `unref`）。出错不进缓存。告警节流：距上一次告警不足 60 秒不再打。三张表逐个 `findUnique({ where: { id }, select })`。日志用 `this.logger`。

- [ ] **Step 1: 写失败的用例**

```ts
import { Logger } from '@nestjs/common';
import { LogResourceService } from './log-resource.service';

const ID = 'cmvt4oyta02lguur8a8ep21b5';
const bidRow = { projectCode: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
const flush = () => new Promise((r) => setImmediate(r));

describe('LogResourceService（设计稿 5.2）', () => {
  let clock: number;
  let prisma: any;
  let svc: LogResourceService;
  let warn: jest.SpyInstance;
  const req = (params?: Record<string, string>) => ({ params });
  const missAll = () => { for (const m of [prisma.bidProject, prisma.projectManagementItem, prisma.procurementProject]) m.findUnique.mockResolvedValue(null); };

  beforeEach(() => {
    clock = 1_700_000_000_000;
    prisma = { bidProject: { findUnique: jest.fn() }, projectManagementItem: { findUnique: jest.fn() }, procurementProject: { findUnique: jest.fn() } };
    svc = new LogResourceService(prisma as never);
    svc.now = () => clock;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { warn.mockRestore(); jest.useRealTimers(); });

  it('没有可查的参数：同步返回 null，不查库', () => {
    expect(svc.resolve(req())).toBeNull();
    expect(svc.resolve(req({ month: '2026_11' }))).toBeNull();
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('按三张表的顺序查，命中即停；只查编号与名称两列；项目管理项的编号可空', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'DMGY-YQ-2026102901', title: '合同及编' });
    await expect(svc.resolve(req({ id: ID }))).resolves.toEqual({ kind: 'pmi', id: ID, code: 'DMGY-YQ-2026102901', name: '合同及编' });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith({ where: { id: ID }, select: { projectCode: true, name: true } });
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith({ where: { id: ID }, select: { projectCode: true, title: true } });
    expect(prisma.procurementProject.findUnique).not.toHaveBeenCalled();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: null, title: '没有编号的项目' });
    await expect(svc.resolve(req({ id: 'cmvt4oyta02lguur8a8ep21b6' }))).resolves.toEqual({ kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b6', name: '没有编号的项目' });
    prisma.bidProject.findUnique.mockResolvedValue(bidRow);
    await expect(svc.resolve(req({ id: 'cmvt4oyta02lguur8a8ep21b7' }))).resolves.toEqual({ kind: 'bid', id: 'cmvt4oyta02lguur8a8ep21b7', code: 'DMGY-TP-2026103006', name: '1030谈判采购003' });
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(2); // 第三个主键在第一张表就命中
  });

  it('旧立项表也认', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    prisma.procurementProject.findUnique.mockResolvedValue({ projectCode: 'LEG-1', title: '旧立项项目' });
    await expect(svc.resolve(req({ id: ID }))).resolves.toEqual({ kind: 'procurement', id: ID, code: 'LEG-1', name: '旧立项项目' });
  });

  it('三张表都没有：按查不到；60 秒内不再查库，过期后重查', async () => {
    missAll();
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 59_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 2_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
  });

  it('查到的缓存 10 分钟', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(bidRow);
    await svc.resolve(req({ id: ID }));
    clock += 10 * 60_000 - 1;
    await expect(svc.resolve(req({ id: ID }))).resolves.toMatchObject({ kind: 'bid', id: ID });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 2; // 满 10 分钟即过期
    await svc.resolve(req({ id: ID }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
  });

  it('多个候选：第一个查不到接着查第二个，查到就不再查后面的', async () => {
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => Promise.resolve(where.id === ID ? null : bidRow));
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    prisma.procurementProject.findUnique.mockResolvedValue(null);
    await expect(svc.resolve(req({ expertId: ID, id: 'cmvt4oyta02lguur8a8ep21b6' }))).resolves.toMatchObject({ id: 'cmvt4oyta02lguur8a8ep21b6' });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(1);
    await svc.resolve(req({ id: 'cmvt4oyta02lguur8a8ep21b6', expertId: ID }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2); // 两头都走缓存
  });

  it('同一个主键的并发请求只查一次库，共用结果', async () => {
    let release!: (v: unknown) => void;
    prisma.bidProject.findUnique.mockReturnValue(new Promise((r) => { release = r; }));
    const a = svc.resolve(req({ id: ID }))!;
    const b = svc.resolve(req({ id: ID }))!;
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    release(bidRow);
    expect(await a).toEqual(await b);
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
  });

  it('超过 300 毫秒按查不到返回并告警；后到的结果照样进缓存', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    let release!: (v: unknown) => void;
    prisma.bidProject.findUnique.mockReturnValue(new Promise((r) => { release = r; }));
    const pending = svc.resolve(req({ id: ID }))!;
    jest.advanceTimersByTime(300);
    await expect(pending).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    release(bidRow);
    await flush();
    prisma.bidProject.findUnique.mockClear();
    await expect(svc.resolve(req({ id: ID }))).resolves.toMatchObject({ kind: 'bid', id: ID });
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('查库出错按查不到处理、不往上抛；出错不进缓存；每分钟至多告警一次', async () => {
    prisma.bidProject.findUnique.mockRejectedValue(new Error('connection lost'));
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    clock += 61_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('缓存至多 5000 条，满了淘汰最早写入的', async () => {
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => Promise.resolve({ ...bidRow, name: where.id }));
    const id = (i: number) => `id-${String(i).padStart(12, '0')}`;
    for (let i = 0; i < 5001; i += 1) await svc.resolve(req({ id: id(i) }));
    prisma.bidProject.findUnique.mockClear();
    await svc.resolve(req({ id: id(0) }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1); // 最早的那条已被淘汰
    await svc.resolve(req({ id: id(5000) }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/operation-log/log-resource.service.spec.ts --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL，`Cannot find module './log-resource.service'`。

- [ ] **Step 3: 实现服务并在模块里登记**
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/jest src/operation-log/log-resource.service.spec.ts`
Expected: `Tests:   10 passed, 10 total`。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出（模块登记后 `LogResourceService` 有了提供者；此刻还没有人注入它）。

- [ ] **Step 5: 提交**（三个文件；信息 `feat(logging): 项目名解析器——三张表、缓存、时限、在途合并`）

---

### Task 4: 完成行排版

**Files:**
- Modify: `apps/api/src/logging/request-line.util.ts:12-22, 52-56`
- Modify: `apps/api/src/logging/request-line.ts:44-54`
- Test: `apps/api/src/logging/request-line.util.spec.ts`、`apps/api/src/logging/request-line.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `projectLineLabel`。
- Produces: `RequestLineInput` 多一个可选键 `project?: string | null`（已经排好、不带括号的那一段，如 `项目 DMGY-TP-2026103006 · 1030谈判采购003`）。

`formatRequestLine` 在动作段之后、方法之前插入 `${input.project ? `〔${input.project}〕 ` : ''}`（不着色）。`printRequestLine` 传 `project: projectLineLabel(entry.meta?.project)`。

- [ ] **Step 1: 写失败的用例**

`request-line.util.spec.ts` 第一个 describe 末尾加：

```ts
it('项目段（2026-12-08）：放在动作之后、方法之前；没有动作名时紧跟箭头', () => {
  const project = '项目 DMGY-TP-2026103006 · 1030谈判采购003';
  expect(formatRequestLine({ method: 'POST', path: '/api/project-management/cmvukm6km01b0uudiosouybmt/analyze', query: null, statusCode: 201, durationMs: 7, action: 'AI 分析项目', project }))
    .toBe('→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST /api/project-management/cmvukm6km01b0uudiosouybmt/analyze 201 7ms');
  expect(formatRequestLine({ method: 'GET', path: '/api/x', query: null, statusCode: 200, durationMs: 5, action: null, project: '项目 四川水发科创中心三方满意度调研服务项目' }))
    .toBe('→ 〔项目 四川水发科创中心三方满意度调研服务项目〕 GET /api/x 200 5ms');
});
```

同一个文件「请求完成行着色」describe 里加（`base` 是那里现成的样本）：

```ts
it('项目段不着色，与动作、路径同为终端默认色', () => {
  expect(formatRequestLine({ ...base, project: '项目 DMGY-TP-2026103006 · 1030谈判采购003' }, { color: true }))
    .toBe('\u001b[32m→\u001b[0m 读取〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 \u001b[36mGET\u001b[0m /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m');
});
```

`request-line.spec.ts` 末尾加：

```ts
it('项目段取自 meta.project（2026-12-08）：4xx 行同样带；形状不对就不带', () => {
  const project = { kind: 'pmi', id: 'cmvt4oyta02lguur8a8ep21b5', code: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
  printRequestLine(mk({ meta: { action: 'AI 分析项目', project } }));
  expect(spies.log.mock.calls).toEqual([['→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 GET /api/x 200 5ms']]);
  printRequestLine(mk({ statusCode: 403, meta: { action: '读取', project } }), new ForbiddenException());
  expect(spies.warn.mock.calls[0][0]).toBe('→ 读取〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 GET /api/x 403 5ms [FORBIDDEN] 无权访问该功能 参数={"a":1}');
  spies.log.mockClear();
  printRequestLine(mk({ meta: { action: '读取', project: { kind: 'bid', id: 'x' } as any } }));
  expect(spies.log.mock.calls).toEqual([['→ 读取 GET /api/x 200 5ms']]);
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/logging/request-line --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: 新加的三条 FAIL（多出来的键被忽略，行里没有 `〔项目 …〕`；不加那个 transform 时类型诊断会让两份用例「failed to run」，看不到断言）。

- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/jest src/logging src/operation-log/log-resource.util.spec.ts`
Expected: 全部通过（新加 3 条）。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 5: 提交**（四个文件；信息 `feat(logging): 请求完成行在动作之后带〔项目 编号 · 名称〕`）

---

### Task 5: 拦截器接入

**Files:**
- Modify: `apps/api/src/operation-log/operation-log.interceptor.ts:19, 33-50`
- Modify: `apps/api/src/operation-log/operation-log.interceptor.spec.ts:10-20, 87-93`（另加用例）
- Modify: `apps/api/src/project-management/pmi-pending.interceptor.spec.ts:52-54`
- Modify: `apps/api/src/project-management/project-management.controller.spec.ts:280-281`

**Interfaces:**
- Consumes: Task 3 的 `LogResourceService.resolve`、Task 2 的 `attachLogProject`。
- Produces: `OperationLogInterceptor` 的构造函数多第二个参数 `private readonly resources: LogResourceService`（必注入）；私有方法 `output(entry: OperationLogEntry, project: LogProject | null, error: unknown | null): void`——打行并落库，自带 try/catch。

`record` 里：`buildLogEntry` 之后立刻 `const pending = this.resources.resolve(req)`。返回 null：`this.output(entry, null, error)`，与现在同步。返回承诺：`void pending.then((project) => this.output(entry, project, error), () => this.output(entry, null, error))`。`finally` 里置标志位那句不动。原来的打行、落库两行搬进 `output`（开头 `attachLogProject(entry, project)`）。

另有两份用例用 `APP_INTERCEPTOR` 挂这个拦截器、只提供了 `OperationLogService`——构造函数多一个依赖后它们会起不来，各补一行 `{ provide: LogResourceService, useValue: { resolve: () => null } }`（连同 `import { LogResourceService } from '../operation-log/log-resource.service';`）。

- [ ] **Step 1: 先改已有用例的接线**（此时不改实现）

`operation-log.interceptor.spec.ts`：`make()` 里加 `const resources = { resolve: jest.fn().mockReturnValue(null) }`，`new OperationLogInterceptor(service as never, resources as never)`，一并返回；第二个 describe 加 `let resources: { resolve: jest.Mock }`，`beforeEach` 里 `resources = { resolve: jest.fn().mockReturnValue(null) }`，`build()` 的 providers 加 `{ provide: LogResourceService, useValue: resources }`。上面两份 project-management 的用例各补那一行。

- [ ] **Step 2: 写新用例**（加在第二个 describe「请求完成行」里，共用那里的 `baseReq`、`ctxFor`、`inRequest`、`spies`、`svc`、`resources`）

```ts
const ID = 'cmvukm6km01b0uudiosouybmt';
const project = { kind: 'pmi' as const, id: ID, code: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
/** 带项目主键的请求；动作仍是 baseReq 里的「专家个人资料」 */
const withProject = () => ({
  ...baseReq(), method: 'POST', params: { id: ID },
  path: `/api/project-management/${ID}/analyze`, originalUrl: `/api/project-management/${ID}/analyze`, url: `/api/project-management/${ID}/analyze`,
});
const flush = () => new Promise((r) => setTimeout(r, 0));
```

用例名与断言：

1. 「项目名：没有可查的参数——同步打行、同步落库，与改动前一致」：`baseReq()`，`await inRequest(...)` 之后不加等待，`spies.log` 1 次、`svc.create` 1 次、`resources.resolve` 被以 `req` 调用 1 次。
2. 「项目名：有可查的参数——标志位当场置上，解析完才打行与落库，两处都带项目，各只有一次」：`resources.resolve.mockReturnValue(new Promise((r) => { settle = r; }))`；`await inRequest(withProject(), …)` 之后 `req.__oplogRecorded === true`、`spies.log` 与 `svc.create` 都没被调；`settle(project); await flush();` 之后 `spies.log.mock.calls[0][0]` 匹配 `/^→ 专家个人资料〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST \/api\/project-management\/cmvukm6km01b0uudiosouybmt\/analyze 200 \d+ms$/`，`svc.create.mock.calls[0][0].meta` 等于 `{ requestId: '4be10a77', handler: 'ExpertController.getProfile', route: '/api/expert/profile', action: '专家个人资料', project }`，两者各 1 次。
3. 「项目名：查不到——行照打、库照落，meta 没有项目」：`mockResolvedValue(null)`；`await flush()`；`svc.create.mock.calls[0][0].meta` 等于不带 `project` 的那四个键。
4. 「项目名：出错的请求同样带项目」：`fail(() => new BadRequestException('缺件'))`；`spies.warn.mock.calls[0][0]` 含 `〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕`，`svc.create.mock.calls[0][0]` 匹配 `{ statusCode: 400, meta: expect.objectContaining({ project }) }`。
5. 「项目名：耗时不包含查项目名的时间」：用没兑现的承诺；`await inRequest(...)` 之后 `await new Promise((r) => setTimeout(r, 30))` 再 `settle(project); await flush();`；`svc.create.mock.calls[0][0].durationMs` 不小于 50、小于 80。
6. 「项目名：转后台的请求，任务结束时补记的那条也带项目」：`markOplogDeferred(req)`；响应后 `settleDeferredOplog(req, { status: 200, error: null })`；`await flush()`；`svc.create.mock.calls[0][0].meta.project` 等于 `project`。
7. 「项目名：不打完成行时，库里照样带项目」：`process.env.HTTP_ACCESS_LOG = 'off'`；`spies.log` 没被调；`svc.create.mock.calls[0][0].meta.project` 等于 `project`。
8. 「项目名：解析器拒绝了、或收尾自身出错——不留没人接的拒绝」：先挂 `process.on('unhandledRejection', onUnhandled)`；一次 `mockRejectedValue(new Error('解析器出错'))`，一次 `jest.spyOn(requestLine, 'printRequestLine').mockImplementation(() => { throw new Error('打行出错'); })`（`requestLine` 是 `import * as requestLine from '../logging/request-line'`）；各 `await flush()` 后：前者 `spies.log` 1 次、`svc.create` 1 次；后者 `spies.warn` 被调过；两种情况 `onUnhandled` 都没被调。finally 里摘监听、还原 spy。

- [ ] **Step 3: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/operation-log/operation-log.interceptor.spec.ts src/project-management/pmi-pending.interceptor.spec.ts src/project-management/project-management.controller.spec.ts --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: 拦截器用例新加的 ②–⑦ FAIL（标志位与打行、落库都抢在解析之前，行里没有项目）；①⑧ 是回归锁，旧实现也绿。另两份用例起不来（拦截器缺依赖）。

- [ ] **Step 4: 改拦截器**（按 Interfaces）
- [ ] **Step 5: 跑 GREEN**

Run: `./node_modules/.bin/jest src/operation-log src/logging src/project-management/pmi-pending.interceptor.spec.ts src/project-management/project-management.controller.spec.ts`
Expected: 全部通过（拦截器用例新加 8 条）。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 6: 提交**（四个文件；信息 `feat(logging): 操作日志拦截器接入项目名`）

---

### Task 6: 异常过滤器接入

**Files:**
- Modify: `apps/api/src/common/filters/http-exception.filter.ts:30, 45-60`
- Test: `apps/api/src/common/filters/http-exception.filter.spec.ts:25-33, 202-206, 306-310`（另加用例）

**Interfaces:**
- Consumes: Task 3 的 `LogResourceService.resolve`、Task 2 的 `attachLogProject`、`logging/request-line.ts` 的 `httpAccessLogEnabled`。
- Produces: `HttpExceptionFilter` 构造函数多第二个参数 `private readonly resources: LogResourceService`；私有方法 `writeLine(entry: OperationLogEntry, project: LogProject | null, error: unknown, withParams: boolean, store: boolean): void`——打行（`params: withParams`），`store` 为真才落库，自带 try/catch。

`catch` 里标志未设的分支：`const store = this.oplogEnabled && !excluded;` → `buildLogEntry` → `const pending = store || httpAccessLogEnabled() ? this.resources.resolve(request) : null;`。返回承诺：`store` 时当场置 `__oplogRecorded`，再 `void pending.then((project) => this.writeLine(entry, project, exception, !excluded, store), () => this.writeLine(entry, null, exception, !excluded, store))`。返回 null：`this.writeLine(entry, null, exception, !excluded, store)`，然后 `store` 时置标志（与现在的先后一致）。响应照常同步发出，不在改动范围。

- [ ] **Step 1: 先改已有用例的接线**（此时不改实现：三处 `Test.createTestingModule` 的 providers 各加 `{ provide: LogResourceService, useValue: … }`；第一个 describe 加 `let resources: { resolve: jest.Mock }`，`beforeEach` 里 `resources = { resolve: jest.fn().mockReturnValue(null) }`，另两处用字面量 `{ provide: LogResourceService, useValue: { resolve: () => null } }`）
- [ ] **Step 2: 写新用例**（加在第一个 describe 里；用例自己存取 `HTTP_ACCESS_LOG`，打行的断言用 `jest.spyOn(Logger.prototype, 'warn')`，等异步段用 `await new Promise((r) => setTimeout(r, 0))`）

```ts
const ID = 'cmvukm6km01b0uudiosouybmt';
const project = { kind: 'bid', id: ID, code: 'BID-LOGP-1', name: '日志项目名测试' };
const refused = (over: Record<string, unknown> = {}) => makeHost({
  method: 'POST', url: `/api/bid/projects/${ID}/open-submission`, path: `/api/bid/projects/${ID}/open-submission`, params: { id: ID }, ...over,
});
```

1. 「项目名：没有可查的参数——同步打行、同步落库，不查项目」：`filter.catch(new ForbiddenException(), makeHost())`；`resources.resolve` 没被调，`oplog.create` 1 次。
2. 「项目名：有可查的参数——响应照发，标志位当场置上，解析完才打行与落库，两处都带项目」：`resources.resolve.mockReturnValue(new Promise((r) => { settle = r; }))`；`filter.catch(new ForbiddenException(), host)` 之后 `host._res.status` 已被以 403 调过、`host._req.__oplogRecorded === true`、`oplog.create` 与 warn 都没被调；`settle(project); await flush();` 之后 warn 的那一行等于 `'→ 〔项目 BID-LOGP-1 · 日志项目名测试〕 POST /api/bid/projects/cmvukm6km01b0uudiosouybmt/open-submission 403 0ms [FORBIDDEN] 无权访问该功能'`，`oplog.create` 1 次、`oplog.create.mock.calls[0][0].meta` 等于 `{ project }`。
3. 「项目名：排除表路径上的失败——打行带项目、不落库」：`refused({ url: '/api/docs', path: '/api/docs' })`，`mockResolvedValue(project)`，`new HttpException('boom', 500)`；`await flush()`；error spy 的那一行含 `〔项目 BID-LOGP-1 · 日志项目名测试〕 POST /api/docs 500`、不含 `参数=`；`oplog.create` 没被调。
4. 「项目名：操作日志关着——只打行，行里带项目」：`process.env.OPERATION_LOG_ENABLED = 'false'` 后另建一份过滤器再跑 ② 的请求；warn 那一行带项目段，`oplog.create` 没被调；finally 还原环境变量。
5. 「项目名：既不打也不存——不查项目」：`OPERATION_LOG_ENABLED=false`、`HTTP_ACCESS_LOG=off`，排除表路径；`resources.resolve` 没被调。
6. 「项目名：解析器拒绝了、或收尾自身出错——不留没人接的拒绝」：同 Task 5 的 8。
7. 「项目名：标志已设——不查、不打、不存」：`refused({ __oplogRecorded: true })`；`resources.resolve` 没被调，`oplog.create` 没被调。

- [ ] **Step 3: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/common/filters/http-exception.filter.spec.ts --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: ②③④ FAIL（旧实现不查项目：落库与打行抢在解析之前，行里没有项目）；①⑤⑥⑦ 是回归锁，旧实现也绿。

- [ ] **Step 4: 改过滤器**（按 Interfaces）
- [ ] **Step 5: 跑 GREEN**

Run: `./node_modules/.bin/jest src/common/filters src/operation-log`
Expected: 全部通过（过滤器用例新加 7 条）。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 6: 提交**（两个文件；信息 `feat(logging): 异常过滤器接入项目名`）

---

### Task 7: 读端——关键词匹配项目、非 admin 的失败行不带项目

**Files:**
- Modify: `apps/api/src/operation-log/operation-log.service.ts:266-286, 294-296`
- Test: `apps/api/src/operation-log/operation-log.service.spec.ts`

**Interfaces:**
- Produces: `private async buildWhere(q: OperationLogQuery, viewerRole: string | null | undefined): Promise<Prisma.OperationLogWhereInput>`（多一个参数）；`private projectKeywordClauses(keyword: string, viewerRole: string | null | undefined): Prisma.OperationLogWhereInput[]`；`private withholdFailedProjects(items: OperationLog[], viewerRole: string | null | undefined): OperationLog[]`。

`buildWhere` 里关键词那三行改成 `where.OR = [{ path: { contains: q.keyword } }, { query: { contains: q.keyword } }, ...this.projectKeywordClauses(q.keyword, viewerRole)]`。`projectKeywordClauses`：admin 返回 `{ meta: { path: ['project', 'code'], string_contains: keyword } }` 与同款的 `name` 两条；其余角色返回一条 `{ AND: [{ statusCode: { lt: 400 } }, { OR: [那两条] }] }`。Json 路径过滤的类型断言照 `common/audit-search.util.ts:24-30` 的先例。`withholdFailedProjects`：admin 原样返回；其余角色把状态码不小于 400 的行里的 `meta.project` 摘掉（`meta` 只剩空对象时就留空对象；没有 `meta` 的行不动）。`findAll`、`findMine` 里两处调用改成 `this.buildWhere(q, viewerRole)`，返回处改成 `this.withDisplayNames(this.withholdFailedProjects(this.maskBodiesForReader(items, viewerRole), viewerRole))`。

- [ ] **Step 1: 写失败的用例**（第一个 describe 末尾）

```ts
it('关键词同时匹配项目编号与名称；非 admin 只对状态码小于 400 的行生效（设计稿 5.7、5.8）', async () => {
  prisma.operationLog.findMany.mockResolvedValue([]);
  prisma.operationLog.count.mockResolvedValue(0);
  await service.findAll({ keyword: 'DMGY-TP' }, 'admin');
  const or = prisma.operationLog.findMany.mock.calls[0][0].where.OR;
  const byCode = { meta: { path: ['project', 'code'], string_contains: 'DMGY-TP' } };
  const byName = { meta: { path: ['project', 'name'], string_contains: 'DMGY-TP' } };
  expect(or).toEqual([{ path: { contains: 'DMGY-TP' } }, { query: { contains: 'DMGY-TP' } }, byCode, byName]);
  await service.findMine('u1', { keyword: 'DMGY-TP' }, 'staff');
  const mine = prisma.operationLog.findMany.mock.calls[1][0].where;
  expect(mine.userId).toBe('u1');
  expect(mine.OR).toEqual([{ path: { contains: 'DMGY-TP' } }, { query: { contains: 'DMGY-TP' } }, { AND: [{ statusCode: { lt: 400 } }, { OR: [byCode, byName] }] }]);
  expect(prisma.operationLog.count.mock.calls[1][0].where).toEqual(mine); // 条数用同一个 where，不然「筛得到」与「数得出」对不上
  await service.findAll({}, 'admin');
  expect('OR' in prisma.operationLog.findMany.mock.calls[2][0].where).toBe(false); // 没有关键词时不加
});

it('非 admin 读到的失败行不带项目名，成功行带；admin 全带', async () => {
  const project = { kind: 'bid', id: 'p1', code: 'C-1', name: '项目一' };
  prisma.operationLog.findMany.mockResolvedValue([
    { id: '1', userId: null, statusCode: 200, meta: { action: '读取', project }, body: null },
    { id: '2', userId: null, statusCode: 403, meta: { action: '读取', project }, body: null },
    { id: '3', userId: null, statusCode: 500, meta: { project }, body: null },
    { id: '4', userId: null, statusCode: 403, meta: null, body: null },
    { id: '5', userId: null, statusCode: 403, body: null },
  ]);
  prisma.operationLog.count.mockResolvedValue(5);
  const asStaff = (await service.findAll({}, 'staff')).items;
  expect(asStaff.map((r) => r.meta)).toEqual([{ action: '读取', project }, { action: '读取' }, {}, null, undefined]);
  expect((await service.findAll({}, 'admin')).items.map((r) => r.meta)).toEqual([{ action: '读取', project }, { action: '读取', project }, { project }, null, undefined]);
  expect((await service.findMine('u1', {}, 'bid_host')).items[2].meta).toEqual({});
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT_API> && ./node_modules/.bin/jest src/operation-log/operation-log.service.spec.ts --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: 新加的两条 FAIL（`OR` 长度是 2；失败行仍带项目）。

- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/jest src/operation-log`
Expected: 全部通过（本用例文件新加 2 条）。

Run: `./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`
Expected: 没有输出。

- [ ] **Step 5: 提交**（两个文件；信息 `feat(logging): 操作日志读端——关键词匹配项目、非 admin 读不到失败行的项目`）

---

### Task 8: 端到端（隔离库）

**Files:**
- Modify: `apps/api/test/operation-log.e2e-spec.ts`（文件末尾 `});` 之前加辅助函数调用与四条用例；辅助函数放在 `loginAs` 之后）

**Interfaces:**
- Consumes: Task 5、6、7 的行为。
- Produces: 无（只验证）。

样本路由：`GET /api/bid/projects/:id/score-items`（纯读，200）；`POST /api/bid/projects/:id/open-submission`（阶段是 OPENING 时 409，走拦截器的出错路）；`POST /api/bid/projects/:id/expert-verification/:expertId/confirm-pairing-photo`（非 admin 被类级的 `BidCompanyScopeGuard` 拒，403，走异常过滤器）。

- [ ] **Step 0: 确认隔离库可用**

Run: `pgrep -af 'test/jest-e[2]e'`（先确认没别的会话在用这套库；写成带方括号的样子，免得这条命令自己匹配到自己）；`WT_API=<WT_API> bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/prisma migrate status`
Expected: `pgrep` 没有输出；`No pending migrations`。落后了且没人在用：`bash /tmp/e2e-harness/rebuild.sh`。

- [ ] **Step 1: 写用例**

`loginAs` 之后加：

```ts
/** 轮询等到 probe 给出真值（至多 3 秒）：带项目主键的请求要等解析完才打行、才落库 */
async function until<T>(probe: () => Promise<T | null | undefined | false>): Promise<NonNullable<T>> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error('等不到预期的状态');
    await new Promise((r) => setTimeout(r, 50));
  }
}
/** 打开请求完成行并收进行来（2xx 走 log、4xx 走 warn）；用完调 restore */
function captureRequestLines(): { lines: string[]; restore: () => void } {
  const previous = process.env.HTTP_ACCESS_LOG;
  process.env.HTTP_ACCESS_LOG = 'on';
  const lines: string[] = [];
  const spies = (['log', 'warn'] as const).map((m) =>
    jest.spyOn(Logger.prototype, m).mockImplementation((message: unknown) => { lines.push(String(message)); }));
  return { lines, restore: () => { spies.forEach((s) => s.mockRestore()); if (previous === undefined) delete process.env.HTTP_ACCESS_LOG; else process.env.HTTP_ACCESS_LOG = previous; } };
}
/** 一个阶段是 OPENING 的投标项目（没有归属公司）；测试结束删掉它与它产生的日志行 */
async function makeProject() {
  const suffix = String(Date.now());
  return prisma.bidProject.create({ data: {
    projectCode: `BID-LOGP-${suffix}`, name: `日志项目名测试${suffix}`, stage: 'OPENING', procurementMethod: '公开招标',
    openTime: new Date('2099-12-31T09:00:00Z'), deadline: new Date('2099-12-30T17:00:00Z'),
  } });
}
async function cleanupProject(projectId: string) {
  await prisma.operationLog.deleteMany({ where: { path: { startsWith: `/api/bid/projects/${projectId}` } } });
  await prisma.bidProject.deleteMany({ where: { id: projectId } });
}
const metaProject = (row: { meta: unknown }) => (row.meta as { project?: unknown } | null)?.project;
```

四条用例（都在 `finally` 里 `restore()`、`cleanupProject(proj.id)`；第四条只删日志行）：

1. 「带项目主键的请求：落库的 meta.project 有编号与名称，完成行带〔项目 …〕；关键词按编号、按名称都筛得到」——admin 发 `GET …/score-items`（200）；`until` 等到该路径最新的日志行且 `metaProject(row)` 有值；`expect(metaProject(row)).toEqual({ kind: 'bid', id: proj.id, code: proj.projectCode, name: proj.name })`；`until(() => lines.find((l) => l.includes(`〔项目 ${proj.projectCode} · ${proj.name}〕 GET /api/bid/projects/${proj.id}/score-items 200`)))`；`GET /api/operation-log?keyword=<编号>` 与 `?keyword=<名称>`（admin）的 `items` 里都有这条路径。
2. 「出错的请求（拦截器的出错路）同样带项目」——admin 发 `POST …/open-submission`，`.expect(409)`；最新的该路径日志行 `statusCode` 是 409、`metaProject(row)` 匹配 `{ code, name }`；`lines` 里有匹配 `/〔项目 <编号> · <名称>〕 POST \/api\/bid\/projects\/<id>\/open-submission 409 /` 的行。
3. 「被守卫拒绝的请求带项目落库，但非 admin 读不到、也搜不到；admin 读得到」——staff `Swhi-CGZX-05` 发 `POST …/expert-verification/logp-expert-0001/confirm-pairing-photo`（`.send({})`），`.expect(403)`；`until` 等到该路径最新的日志行且 `metaProject(row)` 有值（库里有）；staff 读 `GET /api/operation-log/my?path=<该路径>`：`items[0]` 匹配 `{ statusCode: 403 }`、`items[0].meta.project` 是 `undefined`；staff 读 `/my?keyword=<名称>`：`total` 是 0；admin 读 `GET /api/operation-log?path=<该路径>`：`items[0].meta.project` 匹配 `{ code, name }`。
4. 「查不到项目时没有这个键」——admin 发 `GET /api/bid/projects/logp-not-exist-<时间戳>/score-items`，状态码小于 500；`until` 等到该路径最新的日志行；`expect(metaProject(row)).toBeUndefined()`。

- [ ] **Step 2: 跑**

Run: `WT_API=<WT_API> bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit test/operation-log.e2e-spec.ts`
Expected: 套件里全部通过（原 11 条 + 新 4 条）。这一步同时是启动冒烟——应用从 `AppModule` 起得来，说明 `LogResourceService` 的注入没接错。

- [ ] **Step 3: 提交**（一个文件；信息 `test(logging): 项目名端到端——落库、完成行、读端规则、关键词`）

---

### Task 9: 工作台——类型、视图函数与导出

**Files:**
- Modify: `apps/web/src/lib/api/operation-log.ts:3-4`
- Modify: `apps/web/src/lib/operation-log-view.ts:55-63`（`handlerLabelOf` 之后加三个函数）
- Modify: `apps/web/src/lib/history-export.ts:87-103, 123-131`
- Test: `apps/web/src/lib/operation-log-view.test.ts`、`apps/web/src/lib/history-export.test.ts`

**Interfaces:**
- Produces:

```ts
// lib/api/operation-log.ts
export type OperationLogProject = { kind: 'bid' | 'pmi' | 'procurement'; id: string; code?: string; name: string };
export type OperationLogMeta = { requestId?: string; handler?: string; route?: string; action?: string; source?: string; project?: OperationLogProject | null } | null;

// lib/operation-log-view.ts
/** 这一行带的项目；没有、或形状不对（project 不是对象、name 不是文本）都算没有 */
export function projectOf(row: Pick<OperationLogRow, 'meta'>): OperationLogProject | null;
/** 项目一行字：编号 · 名称；没有编号只有名称；两样都空的为 null */
export function projectText(project: OperationLogProject | null): string | null;
/** 点项目时用来筛的关键词：有编号用编号，没有编号用名称 */
export function projectFilterKey(project: OperationLogProject): string;

// lib/history-export.ts
export interface OperationLogExportEntry { /* 原有键 */ project?: { code?: string | null; name: string } | null }
```

`buildOperationLogTxt` 在动作行之后、方法行之前加：`e.project` 存在时输出 `    项目：编号 名称`——编号与名称各自把换行压成空格、去首尾空白，用一个空格连接；两样都是空的行不加这一行。

- [ ] **Step 1: 写失败的用例**

`operation-log-view.test.ts`（import 里加 `projectFilterKey, projectOf, projectText`）：

```ts
test("项目：有编号是「编号 · 名称」，没有编号只有名称；形状不对、为空都算没有", () => {
  const p = { kind: "pmi", id: "c1", code: "DMGY-TP-2026103006", name: "1030谈判采购003" };
  assert.equal(projectOf({ meta: { action: "AI 分析项目", project: p } }), p);
  assert.equal(projectText(p), "DMGY-TP-2026103006 · 1030谈判采购003");
  assert.equal(projectText({ kind: "pmi", id: "c1", name: "三方满意度调研" }), "三方满意度调研");
  assert.equal(projectOf({ meta: null }), null);
  assert.equal(projectOf({ meta: { project: null } }), null);
  assert.equal(projectOf({ meta: { project: { kind: "bid", id: "x" } as any } }), null);
  assert.equal(projectOf({ meta: { project: "x" as any } }), null);
  assert.equal(projectText(null), null);
});

test("点项目时筛选用：有编号用编号，没有编号用名称", () => {
  assert.equal(projectFilterKey({ kind: "bid", id: "b1", code: "BID-1", name: "项目一" }), "BID-1");
  assert.equal(projectFilterKey({ kind: "pmi", id: "m1", name: "项目二" }), "项目二");
});
```

`history-export.test.ts`：

```ts
test("操作日志导出：带项目的记录在动作行下面多一行「项目：编号 名称」；名称里的换行压成空格；没有项目的不加", () => {
  const out = buildOperationLogTxt("全部记录（无筛选）", [
    { ...row, project: { code: "DMGY-TP-2026103006", name: "1030谈判采购003" } },
    { ...row, at: "2026-11-26T02:29:42.000Z" },
    { ...row, at: "2026-11-26T02:29:44.000Z", project: { name: "第一行\n第二行" } },
    { ...row, at: "2026-11-26T02:29:45.000Z", project: null },
  ]);
  assert.match(out, /    获取当前用户信息\n    项目：DMGY-TP-2026103006 1030谈判采购003\n    GET \/api\/auth\/me → 200/);
  assert.ok(out.includes("    项目：第一行 第二行"));
  assert.equal(out.split("\n").filter((l) => l.startsWith("    项目：")).length, 2);
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT>/apps/web && ./node_modules/.bin/tsx --test src/lib/operation-log-view.test.ts src/lib/history-export.test.ts`
Expected: 新加的三条 FAIL（`projectOf` 等不是函数；导出里没有「项目：」行）。

- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/tsx --test "src/**/*.test.ts" 2>&1 | tail -n 10`
Expected: `# fail 0`。

Run: `./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 没有输出。

- [ ] **Step 5: 提交**（五个文件；信息 `feat(logging): 工作台——操作日志的类型、视图函数与导出带项目`）

---

### Task 10: 工作台——行组件与筛选接线

**Files:**
- Modify: `apps/web/src/components/admin/health/operation-log-row.tsx:15-19, 39-54, 97-106`
- Modify: `apps/web/src/components/admin/health/operation-log-tab.tsx:98-111, 143, 240-245`
- Test: `apps/web/src/lib/operation-log-project.test.ts`（新，读源码）

**Interfaces:**
- Consumes: Task 9 的 `projectOf`、`projectText`、`projectFilterKey`、`OperationLogExportEntry.project`。
- Produces: `OperationLogTableRow` 多一个必填属性 `onFilterProject: (keyword: string) => void`。

行组件：`const project = projectOf(row);`。主行「操作」列里，动作那一块（`{primary && (…)}`）之后、方法与路径那一块（`<div className="flex items-center gap-1.5">`）之前加：

```tsx
{project && (
  <div className="flex min-w-0 items-center gap-1.5">
    <button
      type="button"
      className="shrink-0 max-w-[280px] truncate font-mono text-[0.7rem] font-bold text-[var(--foreground)] hover:text-[var(--accent)] hover:underline"
      title="只看这个项目的记录"
      onClick={(e) => { e.stopPropagation(); onFilterProject(projectFilterKey(project)); }}
    >
      {projectFilterKey(project)}
    </button>
    {project.code && project.name && (
      <span className="truncate text-[0.72rem]" title={project.name}>{project.name}</span>
    )}
  </div>
)}
```

展开详情第一列的第一项（「查询串」之前）：`{project && <DetailItem label="项目" value={projectText(project) ?? '—'} />}`。

tab：关键词框 `placeholder="关键词（路径 / 查询串 / 项目）"`；导出映射加一行 `project: projectOf(r),`；`<OperationLogTableRow … />` 加 `onFilterProject={(keyword) => applyFilter('keyword', keyword)}`（`applyFilter` 本来就回到第一页）。

- [ ] **Step 1: 写失败的用例**（`operation-log-project.test.ts`；写法照 `lib/compliance-rules-retry.test.ts`——`stripComments` 取自 `./__tests__/helpers/strip-comments`，`readFileSync(new URL(相对路径, import.meta.url))`。用例里别出现块注释的起止写法）

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

const rowSrc = stripComments(readFileSync(new URL("../components/admin/health/operation-log-row.tsx", import.meta.url), "utf8"));
const tabSrc = stripComments(readFileSync(new URL("../components/admin/health/operation-log-tab.tsx", import.meta.url), "utf8"));

/** needle 在 src 里恰好出现一次，返回它的下标 */
function only(src: string, needle: string, what: string): number {
  const at = src.indexOf(needle);
  assert.ok(at >= 0, `${what}：源码里找不到`);
  assert.equal(src.indexOf(needle, at + 1), -1, `${what}：应当在源码里恰好出现一次`);
  return at;
}

test("操作日志行：项目渲染在动作与方法之间；点项目调用筛选且不触发展开；展开详情有「项目」", () => {
  const action = only(rowSrc, "{primary && (", "动作块");
  const project = only(rowSrc, "{project && (", "项目块");
  const method = only(rowSrc, '<div className="flex items-center gap-1.5">', "方法与路径块");
  assert.ok(action < project && project < method, "项目块应当在动作块之后、方法与路径块之前");
  assert.match(rowSrc, /\{\s*e\.stopPropagation\(\);\s*onFilterProject\(projectFilterKey\(project\)\);\s*\}/);
  only(rowSrc, "onFilterProject: (keyword: string) => void;", "行组件的筛选属性");
  only(rowSrc, '<DetailItem label="项目" value={projectText(project) ?? \'—\'} />', "展开详情的项目项");
  only(rowSrc, 'title="只看这个项目的记录"', "项目按钮的悬浮提示");
});

test("操作日志页：点项目即按关键词筛；关键词框的提示提到项目；导出带项目", () => {
  only(tabSrc, "onFilterProject={(keyword) => applyFilter('keyword', keyword)}", "筛选接线");
  only(tabSrc, 'placeholder="关键词（路径 / 查询串 / 项目）"', "关键词框提示");
  assert.equal(tabSrc.includes("关键词（路径 / 查询串）"), false);
  only(tabSrc, "project: projectOf(r),", "导出映射");
});
```

- [ ] **Step 2: 跑 RED**

Run: `cd <WT>/apps/web && ./node_modules/.bin/tsx --test src/lib/operation-log-project.test.ts`
Expected: 两条 FAIL（找不到项目块与筛选接线）。

- [ ] **Step 3: 实现**（先按 cgzxui 技能对一遍那段 JSX）
- [ ] **Step 4: 跑 GREEN**

Run: `./node_modules/.bin/tsx --test "src/**/*.test.ts" 2>&1 | tail -n 10`
Expected: `# fail 0`（含「刷新 / 重试」叫法那条——`operation-log-tab.tsx` 里仍有「刷新」按钮）。

Run: `./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 没有输出。

Run: `./node_modules/.bin/eslint src/lib/api/operation-log.ts src/lib/operation-log-view.ts src/lib/history-export.ts src/lib/operation-log-view.test.ts src/lib/history-export.test.ts src/lib/operation-log-project.test.ts src/components/admin/health/operation-log-row.tsx src/components/admin/health/operation-log-tab.tsx`
Expected: 没有输出。

- [ ] **Step 5: 提交**（四个文件；信息 `feat(logging): 工作台——操作日志行显示项目、点编号筛选`）

---

### Task 11: 全量回归与全库闸

**Files:** 无（只在有红时修，修了就单独提交并记进执行记录）

- [ ] **Step 1: API 类型与 lint**

Run: `cd <WT_API> && ./node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false && ./node_modules/.bin/eslint "src/**/*.ts" "test/**/*.ts"`
Expected: 没有输出（不带 `--fix`）。

- [ ] **Step 2: API 全量单测**

Run: `./node_modules/.bin/jest 2>&1 | tail -n 12`（耗时长，输出落文件后再看）
Expected: `Tests:   <N> passed, <N> total`，没有失败的套件。

- [ ] **Step 3: 工作台全量**

Run: `cd <WT>/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false && ./node_modules/.bin/tsx --test "src/**/*.test.ts" 2>&1 | tail -n 10`
Expected: 类型没有输出；`# fail 0`。

- [ ] **Step 4: 全库闸**

Run: `cd <WT> && bash scripts/check-cgzxui-redcards.sh --ci && bash scripts/copy-lint.selftest.sh && bash scripts/copy-lint.sh --ci && node scripts/check-hand-class-color.selftest.mjs && node scripts/check-hand-class-color.mjs --ci`
Expected: 各闸以通过收尾；`git status --short water-erp/scripts` 为空（两个基线文件没动）。

- [ ] **Step 5: e2e 再跑一遍**（最终树上）

Run: 同 Task 8 Step 2。
Expected: 全部通过。

把各项数字记进文末「执行记录」。

---

### Task 12: 文档

**Files:**
- Modify: `CLAUDE.md`（「后端日志口径」最后加一条；用脚本改）
- Modify: `water-erp/docs/superpowers/plans/2026-12-08-log-project-label.md`（执行记录）

- [ ] **Step 1: 写之前逐条对代码**——下一条里的每个事实（文件名、类名、时限、缓存时长、上限、读端规则、页面行为）都与落地后的代码对一遍，对不上就改文字。
- [ ] **Step 2: 用脚本插入**——写一个一次性的 python 脚本（放 `/tmp` 下自己建的目录，不入库）：读 `CLAUDE.md`，断言以 `## CI 流水线（2026-08-25）` 开头的行恰好有一处，在它前面（现有的空行之前）插入下面这一条加一个空行；先干跑打印 diff，确认只多两行再写回。

```
- **项目名（2026-12-08，用户看控制台日志提出「项目名都是乱码」）**：网址里的项目主键在记完成行时翻译一次——行里在动作之后带一段 `〔项目 编号 · 名称〕`（网址原样保留；用户认可的形式，如 `→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST /api/project-management/<主键>/analyze 201 7ms`），同一份写进 `OperationLog.meta.project`（`kind`/`id`/`code`/`name`；净化后存，名称至多 100 字；查不到时没有这个键；不加列、不加迁移）。解析只有一处：`operation-log/log-resource.service.ts`（`LogResourceService`——只看路径参数，形似主键的值至多取前 3 个，按 投标项目→项目管理项→旧立项表 查、命中即停；命中缓存 10 分钟、未命中 60 秒、至多 5000 条；同一个主键在途合并；每个请求 300 毫秒，超时与出错都按查不到、只每分钟告警一次）。拦截器与异常过滤器有可查的参数时**先置 `__oplogRecorded` 再异步解析，解析完才打行与落库**（响应不等它，耗时不含它）；没有可查的参数走原来的同步路径；这一行既不打也不存时不查。**admin 以外的读者读不到、也搜不到状态码不小于 400 的行的项目名**（`/operation-log` 与 `/my`——否则拿主键探一下被拒的请求，就能从自己的操作历史里读出无权访问的项目名）；`keyword` 同时匹配项目编号与名称（Json 路径过滤，不建索引）。不覆盖：查询串、`参数=` 摘要与业务代码手写的主键。:3005 操作日志页「操作」列在动作与方法之间显示项目，点编号（没有编号点名称）即按关键词筛；导出 txt 带「项目：」行。设计稿 `docs/superpowers/specs/2026-12-08-log-project-label-design.md`。
```

- [ ] **Step 3: 提交**（`git commit --only -- CLAUDE.md`；信息 `docs(logging): CLAUDE.md「后端日志口径」记下项目名`）
- [ ] **Step 4: 执行记录**——文末表格填完；部署说明写上：接口镜像与工作台镜像各重出一个，没有迁移、没有新环境变量，先后都行；回退＝换回旧镜像（多出来的 `meta.project` 旧代码不读）。提交（信息 `docs(logging): 实施计划记下执行记录`）。

---

### Task 13: 合回与开发环境实走

**前提**：用户同意合回。主检出在合回之前一直不动。

- [ ] **Step 1: 通知与确认**——`ListAgents` 后告知 erp-28 会话要合回哪些提交；`git -C /home/asus/桌面/ERP status --short --untracked-files=no` 为空（没有已跟踪文件的改动）。
- [ ] **Step 2: 变基**——main 前进了就 `git rebase main`；变基后按 Task 11 在新基点重跑（差异只有文档、或与本分支没有共同文件时不重跑整套，用 `git diff --name-only` 证明并记下）。
- [ ] **Step 3: 合回**——`git -C /home/asus/桌面/ERP merge --ff-only feat/log-project-name`。
- [ ] **Step 4: 开发环境实走**（设计稿第 7 节末条；开发链的接口在 watch、工作台在热更新，不用重启）——以 `Swhi-CGZX-admin` 登 :3005，请求一个带项目主键的接口后打开「系统健康 → 操作日志」：这一行在动作与方法之间显示项目；点编号，列表只剩这个项目的记录、关键词框里是编号；展开详情第一项是「项目」；导出的 txt 带「项目：」行。控制台那一行请用户在自己跑开发链的终端里看（本会话读不到那个终端的输出）；库里那一行用设计稿排查时的 ksql 查法看 `meta->>'project'`。
- [ ] **Step 5: 收尾**——告知用户：未推送的提交数；生产要重出接口与工作台两个镜像（由用户决定）。不推送。

---

## 执行记录（2026-12-08）

执行方式：本会话直接做（executing-plans，逐任务先写会红的用例、看它红、再写实现）。基点变基过两次——`99228a183` → `1b0fb6126`（主检出被同步）→ `514cbca15`（同事修 CI 红）；下面的提交号是变基到 `514cbca15` 之后的，合回前若 main 再前进、再变基，号会变。**未合回、未推送**（任务 13 的前提是用户同意合回）。

| 项 | 结果 |
|---|---|
| 基线（Task 1） | 接口相关套件 21 套 269 项全过；工作台 409 项（过 405、败 0、跳 4） |
| 提交 | 18 个：设计稿 4、计划 1、任务 2–10 共 9、CLAUDE.md 1、整支评审后的修复 2、本记录 1 |
| 验证 | 最终提交 `3be462c8b` 上全绿：接口 447 套 6613 项、工作台 435 项（431 过 0 败 4 跳）、端到端 30 套 296 项、两端类型检查 0 错、五道闸全过 |
| 与计划的出入 | 30 条裁定，每条带「判断错了的代价」（见下） |
| 留给用户 | 5 件（见文末） |

### 提交

- 设计稿 `fd721bf1c`、`fb399a32f`、`418508371`、`f58441d6b`；实施计划 `89ee54126`
- 任务 2 `e3a39c3a0`、3 `f3e37667d`、4 `ab97eb6fe`、5 `ce471285b`、6 `857d9c34d`、7 `0a3e1dd3d`、8 `a7688601e`、9 `c9db33f69`、10 `5f385479c`
- CLAUDE.md「后端日志口径」那一条 `eb10c80d2`
- 整支评审后的修复：`71a6e7d8b`（落库截断按字符截）、`3be462c8b`（项目这一行加宽度上限）
- 本记录：所在的这个提交

### 验证（最终提交 `3be462c8b`，基点 `514cbca15`）

- 接口：类型检查 0 错；eslint 0 错、197 条存量警告；全量单测 447 套 6613 项全过
- 工作台：类型检查 0 错；单测 435 项（过 431、败 0、跳 4）；eslint 0 错、932 条存量警告
- 全库闸：红牌 0 处；文案巡检自测 42 项全过、全量通过；手写类颜色自测 18 项全过、没有新增（基线 24 处没动）
- 端到端：30 套 296 项全过（隔离库 `water_erp_e2e`，按主检出的结构重建、268 条迁移）；隔离库事后盘点没有残留
- 变异自查（一次只改坏一处，跑完按指纹还原）：任务 8 三处、任务 9 八处、任务 10 九处、评审修复 4 + 8 处，全部被抓住
- 此前几轮：变基前（基点 `99228a183`）接口 444 套 442 过（2 套是基点上就红的）、6522 项全过，工作台 414 项，端到端 16/16；第一次变基后（基点 `1b0fb6126`）接口 6610 项里有 3 项红、工作台类型检查 2 处错、文案闸 1 处——都是同事带进 main 的，已由 `28c05856a` 至 `514cbca15` 四个提交修掉，最终提交上不再有

### 整支评审

全新上下文的评审者（带上设计稿、计划里的五类评审要点、台账里的裁定）对 `1b0fb6126..34ee447ee` 整支评审：严重 0、重要 2、次要 5、没去判 12，结论「修完能」。接口侧没有找到缺陷（并发、时限、在途合并、两个打印点的时序、读端可见性与关键词逐项核过）。两处重要已修：

1. **名称撑宽「操作」列**（设计稿 5.6 的「超宽截断」实际不发生）——这张表是自动布局，项目这一行没有上限，名称再长也不出省略号。改成这一行上限 280 像素（与路径相同）、名称先缩、旁边有名称时编号至多 184 像素。用真行组件与真样式表的静态页在无头 Chrome 里量过（1366 / 1440 / 1920）：修前「操作」列 1342 像素、整表横向滚动；修后各列宽度与没有项目行时逐像素相同。**真实页面还没看过**——合回后按任务 13 第 4 步在 :3005 看。
2. **落库截断切开四字节字符**——名称 100 字的上限正好落在 emoji 或扩展区汉字中间时，按码元截会存下半个代理项，数据库拒收整行，这条日志静默丢失。改成按字符截。

评审者列的次要五条里，第 7 条是提醒别漏填这份记录（已填）；其余四条没有动，连同修复时看到的一处，列在下面「次要（评审提出，没有做）」里。评审者「没去判」的十二条逐条做了裁定（第 19–30 条），其中「金仓上关键词过滤的行为」补做了只读核对：开发库（金仓）上四种形状都跑通，多约 2 毫秒。

### 裁定（按先后；每条是「决定了什么 — 为什么 — 判断错了的代价」）

1. **Setup**：工作台的「读源码」用例保留 — 设计稿第 7 节点名要它，页面没有行为测试的环境；写成结构不变量、不锁行号 — 代价：改了写法要同步用例。
2. **任务 1**：接依赖后未跟踪的软链是两个，不是计划写的三个 — 工作台的 .gitignore 把软链也忽略了 — 代价：无。
3. **任务 3**：计划的十条用例漏了「查询按时回来后定时器还留着」，补第十一条，实现改成查询一回来就撤定时器 — 第一版在查询成功 300 毫秒后仍会误报一次「超时」告警，十条全绿没抓到 — 代价：无（多一条用例）。
4. **任务 4**：用例样本写 `kind: 'pmi' as const` — 字面量被推成 string，过不了类型检查 — 代价：无。另：第一版实现在动作与〔之间多了一个空格，用例当场抓住。
5. **任务 5**：RED 时红的是四条不是计划写的六条 —「查不到」「耗时不包含解析时间」两条在旧实现上也绿，是回归锁；用例不动 — 代价：无。
6. **任务 6**：新用例放单独一段 describe、直接构造过滤器 — 第一个 describe 共用同一个实例，新用例要逐条控制开关与解析器的返回 — 代价：只是用例的组织方式不同。
7. **任务 8**：用到 prisma 的辅助函数与三个轮询小函数放进 describe 里 — prisma 是 describe 里的变量，顶层读不到 — 代价：只是位置不同。
8. **任务 8**：第 3 条用例多验一项——被守卫拒绝的那一行在控制台上也带项目 — 这是异常过滤器这条路唯一的端到端覆盖 — 代价：只是多一条断言。
9. **任务 9**：用例样本写 `as const`、坏形状写 `as unknown as`（计划写 `as any`）— 工作台的类型检查连测试文件一起查 — 代价：无。
10. **任务 9**：比计划多三条断言（名称全是空白、编号不是文本、导出里两样都空白）— 变异自查发现最后一条在计划给的用例下存活 — 代价：只是多三条断言。
11. **任务 10**：项目按钮的类名与计划给的不同 — 操作列里编号不让缩会把名称挤没、按钮文字默认居中 — 代价：只是排版。整支评审后这一处又改过一次，见第 18 条。
12. **任务 10**：eslint 的输出不是计划写的「没有输出」— 两条存量警告，不在改动的行里，没动 — 代价：无。
13. **任务 11**：接口 eslint 有 197 条存量警告、基点上全量单测有两套红，计划写的「没有输出」「没有失败的套件」与事实不符 — 修复不属于这张计划（已在 main 上修掉）— 代价：无。
14. **任务 11**：变基提前到任务 13 之前 — 主检出被同步，全量回归与评审只有在将要合回的那棵树上做才算数；只改写自己没推送的分支 — 代价：旧头留在 reflog 里。
15. **任务 11**：完成检查不拿「接口全量单测」当命令（main 上红着同事的 3 项），改拿本分支牵涉的接口套件加工作台全量 — 全量与端到端的真实数字记在台账和最终汇报里 — 代价：完成行里的命令比计划窄，数字没有瞒。
16. **任务 12**：CLAUDE.md 那一条只插一行，没按计划再加一个空行 — 标题前本来就有空行 — 代价：无。
17. **任务 12**：执行记录挪到整支评审之后再写 — 评审后的修复提交会让先写的清单过期 — 代价：无。
18. **整支评审后**：修「名称撑宽列」不取评审建议的两种改法（只给名称加 280 上限，列宽仍封顶在六百像素左右；或包一层 `w-0 min-w-full` 保住列宽），改成整行上限 280、名称先缩、旁边有名称时编号至多 184 — 自动布局的表格里只有固定的宽度上限管得住单元格的最小宽度；包一层的做法在别的浏览器上没法在这里验 — 代价：宽屏下名称与路径一样在 280 像素处就截断、用不满列宽（悬浮与展开详情都能看全称）。
19. 查询串、`参数=` 摘要里的主键不翻译 — 设计稿非目标 — 代价：这几处照旧显示主键。
20. 存量旧行不回填 — 设计稿非目标 — 代价：升级前记下的行没有项目名。
21. 项目以外的对象（公告、供应商、文件）不翻译 — 设计稿非目标 — 代价：这些行还是主键。
22. 个人中心的操作历史窗口不加项目显示 — 设计稿非目标；接口已经带了 — 代价：个人历史里看不到项目名。
23. 关键词的 Json 路径过滤不建索引、逐行匹配 — 设计稿 5.8 明确；原有的路径匹配本来就是全表扫，金仓开发库（103,955 行）实测只多约 2 毫秒 — 代价：日志量大几十倍时关键词搜索变慢，量级与原有的路径匹配相同。
24. 数据库卡住时查询不取消（至多 3 个主键 × 3 张表排队）— 设计稿 5.2 明确，在途合并与未命中缓存兜着，收尾至多等 300 毫秒 — 代价：数据库已经卡住时多占几个连接位。
25. 缓存淘汰按写入先后、不是 LRU — 设计稿写明 — 代价：常用项目被挤出缓存时多查几次库，没有看得见的影响。
26. 改名后至多 10 分钟显示旧名 — 设计稿 5.2 — 代价：刚改名的项目日志里最长 10 分钟是旧名。
27. 完成行相对响应延后、并发请求之间行序可能变化 — 设计稿 5.5 已列，每行有自己的时间 — 代价：按行序判断先后时可能错位。
28. 金仓上关键词过滤的行为 — 补做只读核对（开发库金仓上四种形状都跑通，近 3 天 `meta` 为空与为对象的行都在、没报错）— 代价：无。
29. 项目段里制表符保留、双向控制字符不净化 — 沿用上游 `sanitizeLogText` 的口径，不是本分支引入 — 代价：名称里带双向控制字符时终端里可能显示错位（存量行为）。
30. 生产库 `ProcurementProject` 表按存在处理 — Prisma 迁移建表；真不在时按查不到处理、每分钟告警一次 — 代价：生产若没有这张表，既不是投标项目也不是项目管理项的主键查不到名字。

### 次要（评审提出，没有做）

- 没填编号的项目：名称在按钮里，悬浮提示固定是「只看这个项目的记录」、看不到全名；名称全是空白时页面会出一个没有字的按钮（名称在库里是必填，实际够不着）。
- 点项目用的是「包含」匹配：编号是另一个编号的前缀、没填编号的同名项目会混进别的记录；名称里有反斜杠的筛不出来。
- bid_host 读全站日志（接口本来就允许）时，别人成功请求的行带出他公司以外项目的名称。
- 两处测试缺口：转后台链路只有拦截器层的模拟；异步段里打行时请求上下文还在，两条路都没有用例守着。
- 完成行用的 `truncateString` 同样按码元截，打印时换成替换字符、无害；它还管请求体、User-Agent、Referer，没动。

### 留给用户

1. **合回 main（任务 13）**：需要同意。合回后以 `Swhi-CGZX-admin` 登 :3005，请求一个带项目主键的接口后看「系统健康 → 操作日志」——这一行在动作与方法之间显示项目、点编号按关键词筛、展开详情第一项是「项目」、导出带「项目：」行；页面布局的量测是在静态页上做的，真实页面请在这一步看。控制台那一行在用户自己跑开发链的终端里看。
2. **生产部署**：接口镜像与工作台镜像各重出一个，没有迁移、没有新环境变量，先后都行；回退＝换回旧镜像（多出来的 `meta.project` 旧代码不读）。
3. **点项目的「包含」匹配**（上面「次要」第二条）要不要改成按 `meta.project.id` 精确筛——编号与名称两种情形都解决。
4. **bid_host 读全站日志时带项目名**要不要收——比如非 admin 读全站日志一律不带项目名，或收回 bid_host 读全站日志的权限。
5. **宽屏下名称在 280 像素处截断**（与路径同口径）——想用满列宽再另做。
