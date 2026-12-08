# 第 2 处：建项目附件改为服务端登记 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建项目时附件只认服务端登记的记录 id；凡是由附件键得到落盘路径的代码都出自一个解析函数；归档目录名与文件名先清洗；附件下载按内容决定类型；解析后没建项目的暂存附件定期清掉。

**Architecture:** 解析入口（`extract-initiation`、`extract-demand`）落盘后立即登记一条暂存 `Attachment` 行（项目、阶段为空；不加表、不加列），建项目在事务内凭 id 认领。键的规则写成纯函数放在 `common/attachment-key.util.ts`，存储模块 `attachment-object-store.ts` 只做薄包装。归档名字的清洗写成纯函数放在 `project-management/archive-name.util.ts`，写入侧、读取侧、归档包导出三处共用。清理是 scheduler 里的一个每日任务。

**Tech Stack:** NestJS 11、Prisma 6.19、MinIO（`minio` 8.0.7）、jest（ts-jest）、node:test（工作台 `tsx --test`）、supertest（e2e）。

**Spec:** `docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（3.2 节，封 N3-1、N3-2、N5-1 三条 P0；N5-3、N9-1 两条 P1；N3-3、N15-1；N3-4；顺带 N5-2。通用做法见第 2 节，部署核对见第 5 节）。漏洞原文在 `docs/审查报告-其余门户与模块漏洞审计-2026-11-23.md` 的 N3、N5、N9、N15 各条。

## Global Constraints

- 计划对照的代码是 main `d95df5c26`（2026-12-02 的 main；行号按它。写完后又对着 `c83eacea2` 逐项核了一遍，本计划涉及的文件没有变；其后 main 进到 `2c973de74`（别的会话合回的 AI 分析报告修复线），与本计划涉及的文件零交集。main 还在往前走，开工后以函数名为准，行号只作定位提示）。`<仓库>` 指隔离工作区 `/home/asus/桌面/ERP/.worktrees/b1-cluster2`。API 的路径省略 `apps/api/src/` 前缀时，相对 `<仓库>/water-erp/apps/api/src/`。
- **范围**：`common/attachment-key.util.ts`、`common/attachment-object-store.ts`、`project-management/`（服务、控制器、建项 DTO）、`archive/archive-export.service.ts` 的一行、`upload/file-content-policy.ts` 的一个常量、`scheduler/` 新增一个服务、工作台的建项对话框与接口封装。不动 schema、不写迁移、不跑订正脚本；不动 `bid/non-tender-deal.service.ts`（成交文件挂的是通用上传的文件记录，另案）；不动「附件须属路径里的项目」那条（归第 7 处）。
- **键白名单（读）**：只有 `project-management/`、`tender-doc-versions/`、`uploads/` 三个前缀的键能落到 `uploads/` 目录下或回退对象存储；形态还要过现成的 `isSafeAttachmentKey`（长度 1..512、字符集 `^[A-Za-z0-9一-龥][A-Za-z0-9一-龥/_\-.%]*$`、没有等于 `..` 的路径段）。不合规一律 400 `INVALID_OBJECT_KEY`，文案沿用现成的「非法附件键（路径越界或含非法字符）」。
- **键白名单（对象存储写、删）**：写副本、删副本只对 `project-management/`、`tender-doc-versions/` 两个前缀生效。`uploads/` 是通用上传的对象，项目管理只读不删。
- **删除路径遇到不合规的键**：不碰任何文件、打一条警告，数据库行照常删掉（修复前落进来的恶意行要删得掉，项目才归得了档）。
- **暂存行**：`extract-initiation`、`extract-demand` 落盘后立即建行——`projectManagementItemId`、`projectManagementStageId` 为空，`attachmentType='SUPPORTING_MATERIAL'`，`fileName`、`objectKey`、`sha256` 取落盘结果，`mimeType` 取内容识别结果（识别不出取声明类型），`fileSize` 取 `file.buffer.length`，`uploadedById` 取登录人。返回给前端的 `attachment` 只有 `{ id, fileName, mimeType, fileSize }`，**不带 `objectKey`**。
- **建项目只认 id**：DTO 的附件项是 `{ attachmentId }`；`CreateProjectFromInitiationDto.createdById` 删除；服务签名多第三个参数 `operatorId`（登录人）。事务内逐条认领：`updateMany`，条件「`id` 匹配、`uploadedById` 是登录人、`projectManagementItemId` 与 `projectManagementStageId` 都为空」，写入项目与阶段。命中不是 1 行即 400 `ATTACHMENT_NOT_CLAIMABLE`（事务整体回滚）。带附件却拿不到登录人，同样 400。文件名、键、类型、大小、上传人一律取行内值。
- **归档清洗**：`safeDirSegment` 去掉 `/`、`\`、控制字符与开头的点、空白，再去掉结尾的点、空白，限长 120 字符；结果为空回退项目编号，编号也没有用 `未命名项目`。`safeFileName` 先取最后一段（按 `/`、`\` 切），同款清洗，限长 120 且尽量保留扩展名，结果为空用 `attachment.bin`。写入侧只用清洗后的名字；读取侧清洗后的名字在前，原名只有在落不出归档月份目录时才试（兼容存量目录）。
- **下载**：`getAttachmentFile` 按文件头识别类型，识别不出按 `application/octet-stream`；控制器只对 `application/pdf`、`image/png`、`image/jpeg`、`image/gif`、`image/webp` 用 inline，其余 `attachment` 加 `application/octet-stream`；响应恒带 `X-Content-Type-Options: nosniff`。
- **清理**：每日 03:40（北京时间，装饰器里显式指定时区）跑一次；删「创建超过 7 天、四个归属列都为空、没有版本记录与归档元数据、没被任何阶段行标成正式盖章版」的附件行。顺序是先带条件删行，删掉了才删文件。键不在白名单的只删行。
- **存量数据**（开发库，2026-12-02 查的，会变）：80 条附件行全部是 `project-management/` 前缀、形态合规；无主行 1 条（2026-07-22）；标题需要清洗的项目 1 个（`cs `，带尾空格）；修订版本 0 行。生产库没查，见文末「上线前只读核对」。
- **测试命令**（不经 pnpm；不在 `apps/api` 目录里跑 `pnpm exec`、`pnpm test`）：
  - API 单测：`cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest <pattern>`。
  - 新导出还没实现时跑 RED：在上面的命令上加 `--transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`——否则 ts-jest 的类型诊断会让整套用例「failed to run」，看不到断言失败。
  - API 类型：`./node_modules/.bin/tsc --noEmit --incremental false`（在 `apps/api` 下）。
  - 工作台类型与单测：`cd <仓库>/water-erp/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false`、`./node_modules/.bin/tsx --test "src/**/*.test.ts"`（只跑一个文件就把引号里的内容换成那个路径）。
- `project-management.service.spec.ts` 把 `node:fs/promises` 的 `mkdir`、`readFile`、`writeFile`、`unlink`、`stat`、`rename` 换成了工厂桩（`:387-394`），`mkdtemp`、`rm`、`access`、`copyFile`、`readdir` 还是真实的。**要真读写文件的用例**：`makeService()` 之后把要用的桩临时指回 `jest.requireActual('node:fs/promises')` 里的真实实现，在 `mkdtemp` 出来的临时目录里 `process.chdir`，`afterEach` 切回并删掉临时目录。
- `common/attachment-object-store.ts` 在多份 spec 里被整体桩成只剩几个函数的假模块（工厂写法的三份：`project-management.service.spec.ts:10`、`project-management/stage-attachment-extraction.spec.ts:26`、`expert/expert.service.spec.ts:39`；另有一份 `supplier-portal/supplier-portal.service.spec.ts:30`）。**纯规则不放进去**；本计划给它新增的导出只有 `removeAttachmentFiles`，用到它的那份工厂桩自己补一行。
- 请求体里多余的键会被全局 `ValidationPipe({ whitelist: true })` 剥掉：旧页面继续发 `fileName`、`objectKey` 不会报「未知字段」，而是嵌套对象里只剩 `{}`、缺 `attachmentId` 而 400——这是要的结果。
- 报错文案只写中文、不带内部术语与字段名。
- 主工作区有别的会话在干活（现在还有 `.worktrees/ai-bid-report-fix`），不在主工作区动手：在 `.worktrees/b1-cluster2`（分支 `fix/b1-cluster2`，基点用本地 main）里做。不跑任何安装命令、不跑 `prisma generate`；依赖用符号链接接进来。
- 提交：只 `git add` 本任务列出的文件，禁 `git add -A` / `git add .`；不 push；提交前 `git branch --show-current` 与 `git status --short` 确认分支正确、没卷入他人改动；提交信息前缀 `fix(audit-b1):`（测试 `test(audit-b1):`、文档 `docs(audit-b1):` / `docs(claude-md):`），末尾一行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。禁用 `git stash`（栈是共用的）。
- CLAUDE.md 只能用脚本改（仓库的守卫会拦 Edit 与 Write），并单独提交。

## Review Focus

1. **存量行的键不在白名单里**（生产库没查过）——读它：400 带业务码，不是 500，也不碰文件；删它：行删得掉、文件不碰；分析与归档遇到它：只跳过或明确报错，不去读别的文件。→ Task 1 的 `removeAttachmentFiles` 用例、Task 2 的「键越界的存量行」「`readAttachmentText`」用例。
2. **认领与清理撞车**（对话框开了 7 天以上才提交）——先带条件删行、删掉了才删文件，不会出现「认领成功但文件已被删」。→ Task 7 的「删行与认领撞车」用例。
3. **解析请求做到一半失败**（取文抛错，被现有的兜底吞成空串）——暂存行已经建好，不会留下一个库里没账的文件。→ Task 3 的「取文失败也不丢登记」用例。
4. **旧标签页在新接口上提交旧形状**——400、不建项目（校验在进服务之前就挡下，项目编号也没被占）。→ Task 8 的 ②。
5. **标题需要清洗的存量归档**（标题带 `/` 的嵌套目录、带尾空格的目录）——取件仍找得到。→ Task 5 的「按原标题命名的存量归档目录仍能取到件」用例。

---

### Task 0: 建隔离工作区（只在开工时做一次）

**Files:** 不改任何受跟踪文件（只多出 `.worktrees/b1-cluster2` 这个工作区，加上本计划文件）。

- [ ] **Step 1: 建工作区、接依赖、记下基点**

```bash
cd /home/asus/桌面/ERP
git worktree add .worktrees/b1-cluster2 -b fix/b1-cluster2 main
WT=/home/asus/桌面/ERP/.worktrees/b1-cluster2
ln -s /home/asus/桌面/ERP/water-erp/node_modules "$WT/water-erp/node_modules"
ln -s /home/asus/桌面/ERP/water-erp/apps/api/node_modules "$WT/water-erp/apps/api/node_modules"
ln -s /home/asus/桌面/ERP/water-erp/apps/web/node_modules "$WT/water-erp/apps/web/node_modules"
ln -s /home/asus/桌面/ERP/water-erp/apps/api/.env "$WT/water-erp/apps/api/.env"
git -C "$WT" rev-parse --short=9 HEAD
git -C "$WT" status --short
```

Expected: 倒数第二条输出一个提交号——这就是基点，Task 8 的红绿对照要用，记下来。`status --short` 只有未跟踪的 `node_modules` 链接（`.env` 被忽略，不显示）。工作区自己的 `apps/api/uploads/` 不存在（该目录被忽略、不随检出），单测因此碰不到开发环境的附件文件——**本计划的 API 单测只在这个工作区里跑**。

- [ ] **Step 2: 基线自检——动手前存量是绿的**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest project-management common/attachment official-tender-freeze archive-export scheduler
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web && ./node_modules/.bin/tsx --test "src/**/*.test.ts"
```
Expected: jest 全过、两条 tsc 退出码都是 0；工作台单测失败 0（2026-12-02 主工作区是 330 条、过 326、跳过 4）。有存量失败就先记下条数，后面每个任务都不许比它多。

- [ ] **Step 3: 把本计划移进工作区并提交**

主工作区里这份计划是未跟踪文件。留在那儿的话，合回时 git 会因为「未跟踪文件将被覆盖」拒绝快进。

```bash
mv /home/asus/桌面/ERP/water-erp/docs/superpowers/plans/2026-12-02-audit-batch1-02-project-attachments-server-registered.md \
   /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/docs/superpowers/plans/
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2
git add water-erp/docs/superpowers/plans/2026-12-02-audit-batch1-02-project-attachments-server-registered.md
git commit -m "docs(audit-b1): 第 2 处（建项目附件改为服务端登记）实施计划

Co-Authored-By: Claude Code <noreply@anthropic.com>"
git status --short
```

Expected: 提交只含这一个文件；`status --short` 只剩三行未跟踪的 `node_modules` 链接。

---

### Task 1: 键解析单源——纯规则与存储模块的薄包装

封 N3-1 的「对象存储回退」半边（N3-3）与 N3-2 的「删桶内任意对象」半边，并为 Task 2 提供唯一的解析函数。

**Files:**
- Modify: `water-erp/apps/api/src/common/attachment-key.util.ts`
- Modify: `water-erp/apps/api/src/common/attachment-object-store.ts:16-19`（导入）、`:24-33`（本地路径）、`:63-79`（写副本）、`:82-90`（删副本）
- Test: `water-erp/apps/api/src/common/attachment-key.util.spec.ts`、`water-erp/apps/api/src/common/attachment-object-store.spec.ts`

**Interfaces:**
- Consumes: 现成的 `isSafeAttachmentKey`（`attachment-key.util.ts`）。
- Produces（Task 2、Task 7 用）:
  ```ts
  // common/attachment-key.util.ts
  export const STORED_ATTACHMENT_KEY_PREFIXES: readonly string[];        // ['project-management/', 'tender-doc-versions/', 'uploads/']
  export const PMI_OWNED_ATTACHMENT_KEY_PREFIXES: readonly string[];     // ['project-management/', 'tender-doc-versions/']
  export function isAllowedStoredAttachmentKey(objectKey: unknown): objectKey is string;
  export function isPmiOwnedAttachmentKey(objectKey: unknown): objectKey is string;
  export function isPathInside(baseDir: string, candidate: string): boolean;
  /** 违规抛 BadRequestException({ error: '非法附件键（路径越界或含非法字符）', code: 'INVALID_OBJECT_KEY' }) */
  export function resolveLocalAttachmentPath(objectKey: string): string;
  // common/attachment-object-store.ts（新增导出；其余三个函数签名不变）
  export async function removeAttachmentFiles(objectKey: string): Promise<void>;
  ```

- [ ] **Step 1: 写失败的测试（解析函数）** —— 在 `attachment-key.util.spec.ts` 末尾追加

导入处补 `resolve`（`node:path`）与三个新函数；文件里已有的 `codeOf` 直接用。

```ts
describe('落盘附件键的单一解析（审计第 2 处）', () => {
  const cwd = process.cwd();

  it('白名单内三个前缀的合法键解析到 uploads/ 下的绝对路径', () => {
    expect(resolveLocalAttachmentPath('project-management/1733123456789-initiation-采购立项申请表.pdf'))
      .toBe(resolve(cwd, 'uploads/project-management/1733123456789-initiation-采购立项申请表.pdf'));
    expect(resolveLocalAttachmentPath('tender-doc-versions/project-management/1-a-x.pdf-1733123456789.docx'))
      .toBe(resolve(cwd, 'uploads/tender-doc-versions/project-management/1-a-x.pdf-1733123456789.docx'));
    // 非招标成交登记挂进来的通用上传件：本地不在这一轨，路径照算，读不到再回退对象存储
    expect(resolveLocalAttachmentPath('uploads/2026-12-02/0123456789abcdef.pdf'))
      .toBe(resolve(cwd, 'uploads/uploads/2026-12-02/0123456789abcdef.pdf'));
  });

  it.each<[string, string]>([
    ['绝对路径', '/proc/self/environ'],
    ['上跳到 uploads 之外', '../../.env'],
    ['前缀之内上跳', 'project-management/../../.env'],
    ['不在白名单的前缀', 'knowledge/x'],
    ['反斜杠', 'project-management/a\\..\\..\\x'],
    ['空键', ''],
    ['只写前缀名不带斜杠', 'uploads'],
    ['控制字符', 'project-management/a\n.env'],
    ['超过 512 字符', `project-management/${'a'.repeat(513)}`],
  ])('%s → 400 INVALID_OBJECT_KEY', (_label, key) => {
    expect(codeOf(() => resolveLocalAttachmentPath(key))).toBe('INVALID_OBJECT_KEY');
    expect(isAllowedStoredAttachmentKey(key)).toBe(false);
  });

  it('对象存储的写与删只认项目管理自己的两个前缀：通用上传的 uploads/ 键只读不删', () => {
    expect(isPmiOwnedAttachmentKey('project-management/1-a-x.pdf')).toBe(true);
    expect(isPmiOwnedAttachmentKey('tender-doc-versions/project-management/1-a-x.pdf-1.docx')).toBe(true);
    expect(isPmiOwnedAttachmentKey('uploads/2026-12-02/0123456789abcdef.pdf')).toBe(false);
    expect(isPmiOwnedAttachmentKey('operation-log-archive/2026_11.jsonl.gz')).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-key.util --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL——新加的 11 条全红，报 `resolveLocalAttachmentPath is not a function` 一类（导出还不存在）；存量 15 条照常通过。

- [ ] **Step 3: 实现（`attachment-key.util.ts`）**

- `isAllowedStoredAttachmentKey`：`isSafeAttachmentKey` 为真，且以 `STORED_ATTACHMENT_KEY_PREFIXES` 之一开头。
- `isPmiOwnedAttachmentKey`：同上，换成 `PMI_OWNED_ATTACHMENT_KEY_PREFIXES`。
- `isPathInside`：`resolve(candidate)` 以 `resolve(baseDir) + sep` 开头。
- `resolveLocalAttachmentPath`：键不过 `isAllowedStoredAttachmentKey` 即抛 400；`resolve(resolve(process.cwd(), 'uploads'), objectKey)` 之后再拿 `isPathInside` 比对一次根目录，不过也抛 400。函数注释写明：**由 `Attachment.objectKey` 得到本地路径的代码只许调它**，不再手写 `resolve(process.cwd(), 'uploads', …)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-key.util`
Expected: PASS（存量 15 条 + 新 11 条）。

- [ ] **Step 5: 写失败的测试（存储模块）** —— 改 `attachment-object-store.spec.ts`

`jest.mock('node:fs/promises', …)` 的工厂桩多盖一个函数：返回里加 `unlink: jest.fn()`。导入处补 `unlink`（`node:fs/promises`）、`resolve`（`node:path`）、`MINIO_BUCKET`（`../upload/minio.client`）、`removeAttachmentFiles`；常量区补一行 `const mockedUnlink = unlink as jest.Mock;`（`mockedPutObject`、`mockedRemoveObject` 文件里已经有，别重复声明）。文件末尾追加：

```ts
describe('白名单前缀（审计第 2 处 N3-3：桶内任意对象不可经附件键读出）', () => {
  it.each(['/proc/self/environ', 'knowledge/x', 'operation-log-archive/2026_11.jsonl.gz', '.data/admin-keystore/k1'])(
    'readAttachmentBuffer(%s)：本地与 MinIO 都不碰，400 INVALID_OBJECT_KEY', async (key) => {
      await expect(readAttachmentBuffer(key)).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
      expect(mockedReadFile).not.toHaveBeenCalled();
      expect(mockedGetObject).not.toHaveBeenCalled();
    });
});

describe('removeAttachmentFiles（审计第 2 处 N3-2：删附件不可删任意文件、任意对象）', () => {
  beforeEach(() => {
    mockedUnlink.mockReset();
    mockedUnlink.mockResolvedValue(undefined); // 工厂桩默认返回 undefined，而被测代码要往它的返回值上接 .catch
  });

  it('项目管理自己的键：本地文件经解析器定位后删除，MinIO 副本一并删除', async () => {
    await removeAttachmentFiles('project-management/1-a-x.pdf');
    expect(mockedUnlink).toHaveBeenCalledWith(resolve(process.cwd(), 'uploads/project-management/1-a-x.pdf'));
    expect(mockedRemoveObject).toHaveBeenCalledWith(MINIO_BUCKET, 'project-management/1-a-x.pdf');
  });

  it('通用上传的 uploads/ 键：本地照解析器去找，MinIO 对象不删', async () => {
    await removeAttachmentFiles('uploads/2026-12-02/0123456789abcdef.pdf');
    expect(mockedUnlink).toHaveBeenCalledWith(resolve(process.cwd(), 'uploads/uploads/2026-12-02/0123456789abcdef.pdf'));
    expect(mockedRemoveObject).not.toHaveBeenCalled();
  });

  it.each(['../../.env', 'knowledge/x', '.data/admin-keystore/k1'])('键 %s 不在白名单：任何文件都不碰，也不抛', async (key) => {
    await expect(removeAttachmentFiles(key)).resolves.toBeUndefined();
    expect(mockedUnlink).not.toHaveBeenCalled();
    expect(mockedRemoveObject).not.toHaveBeenCalled();
  });

  it('本地文件已经不在：不抛，MinIO 副本照删', async () => {
    mockedUnlink.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    await expect(removeAttachmentFiles('project-management/1-a-x.pdf')).resolves.toBeUndefined();
    expect(mockedRemoveObject).toHaveBeenCalledWith(MINIO_BUCKET, 'project-management/1-a-x.pdf');
  });

  it('removeAttachmentCopy 与 writeAttachmentCopy：白名单外的键不删也不写（写返回 false）', async () => {
    await removeAttachmentCopy('operation-log-archive/2026_11.jsonl.gz');
    await removeAttachmentCopy('uploads/2026-12-02/a.pdf');
    await expect(writeAttachmentCopy('knowledge/x', Buffer.from('x'), 'text/plain')).resolves.toBe(false);
    expect(mockedRemoveObject).not.toHaveBeenCalled();
    expect(mockedPutObject).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 6: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-object-store --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL——白名单四条里只有「绝对路径」那条通过（现有的越界拦截已经拦下它），其余三条报「期望拒绝、实际返回 null」；调 `removeAttachmentFiles` 的六条报 not a function；最后一条里 `writeAttachmentCopy('knowledge/x')` 实际返回了 true 并调用了 `putObject`、两次 `removeAttachmentCopy` 实际调用了 `removeObject`。

- [ ] **Step 7: 实现（`attachment-object-store.ts`）**

- 从 `./attachment-key.util` 导入 `isAllowedStoredAttachmentKey`、`isPmiOwnedAttachmentKey`、`resolveLocalAttachmentPath`。
- `readAttachmentBuffer`：原 `:25-33` 那段本地 containment 换成一行 `const localPath = resolveLocalAttachmentPath(objectKey);`。后面的对象存储回退因此只对白名单内的键发生。
- `writeAttachmentCopy`、`removeAttachmentCopy`：函数第一句判 `isPmiOwnedAttachmentKey`，不是就 `logger.warn`（前缀 `[ATTACHMENT_STORE]`；键经 `JSON.stringify` 再截断到 120 字符）后分别返回 `false`、`undefined`。
- 新增 `removeAttachmentFiles(objectKey)`：键不过 `isAllowedStoredAttachmentKey` → 同样 warn 后返回；否则 `await unlink(resolveLocalAttachmentPath(objectKey)).catch(() => undefined);`，再 `await removeAttachmentCopy(objectKey);`。

- [ ] **Step 8: 跑测试确认通过，并确认共用方没被带坏**

这一步改的是五个模块共用的读函数，读不到的键从「返回 null」变成了「抛 400」——所以不挑文件，API 全量单测跑一遍：

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest 2>&1 | tail -40
```
Expected: 失败数不多于基线。要点：共用 `readAttachmentBuffer` 的四个模块（AI 分析 worker、供应商门户、专家端、招标文件）的 spec 都把存储模块整体桩掉了，不走真实实现，一条不变；不桩它、直接构造项目管理服务的几份 spec（`official-tender-freeze` 等）只在删除路径上带着 `pm/…` 这类假键——删除只调 `removeAttachmentCopy`，此时还没加白名单，照旧通过（Task 2 之后才换成 `removeAttachmentFiles`）。有红的先看键是不是不在白名单里：是，就按 Review Focus 第 1 条定这一处该跳过还是该报错，记进台账，不许放宽白名单。

- [ ] **Step 9: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/common/attachment-key.util.ts water-erp/apps/api/src/common/attachment-key.util.spec.ts \
        water-erp/apps/api/src/common/attachment-object-store.ts water-erp/apps/api/src/common/attachment-object-store.spec.ts
git commit -m "fix(audit-b1): 第 2 处（一）——落盘附件键的单一解析函数：白名单三前缀，违规一律 400；对象存储写删只认项目管理自己的键

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这四个文件。

---

### Task 2: 项目管理服务里的读写删全部改走解析函数

封 N3-1 的「本地读取无路径约束」半边与 N3-2 的「删任意本地文件」半边。

**Files:**
- Modify: `water-erp/apps/api/src/project-management/project-management.service.ts`（`:7093-7100`、`:7128-7135`、`:7856-7870`、`:8470`、`:8573-8574`、`:8934`、`:8937`，及文件头导入）
- Test: `water-erp/apps/api/src/project-management/project-management.service.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `resolveLocalAttachmentPath`、`removeAttachmentFiles`（`removeAttachmentCopy` 保留，白名单在它里面）。
- Produces: 服务里凡是由 `Attachment.objectKey`（或修订版本键）得到本地路径的地方都经过解析函数；三处「本地文件 + 副本」的删除都调 `removeAttachmentFiles`。

盘点结论（写计划时逐行核过；实施时以此为准，另发现要记进台账）：

| 位置 | 现在的做法 | 改成 |
|---|---|---|
| `ensureAttachmentLocal` `:8470` | `resolve(process.cwd(), 'uploads', objectKey)` 后只 `stat` | 第一行换成 `resolveLocalAttachmentPath(objectKey)` |
| `readAttachmentText` `:7856-7870` | 本地取键的最后一段拼目录（出不了目录）；未命中走 `this.storage.download(objectKey)`——**对象存储回退按原始全键取、不过白名单**（设计没点名的第七处；五个调用点 `:1090`、`:1237`、`:1367`、`:1418`、`:5338` 都把它包在 try/catch 里） | 改调 `ensureAttachmentLocal`；拿到路径后 `readFile` 再解析。拿不到路径抛 `NotFoundException({ error: '附件文件缺失（本地与对象存储均未找到）', code: 'ATTACHMENT_FILE_MISSING' })` |
| `archiveAttachmentVersion` `:8934`、`:8937` | 裸 `resolve` 源文件与 `tender-doc-versions/…` 目标 | 两处都换 `resolveLocalAttachmentPath` |
| 彻底删除项目 `:7093-7100` | `unlink` 裸路径 + `removeAttachmentCopy` | try 里一句 `await removeAttachmentFiles(att.objectKey);` |
| `deleteAttachment` `:7128-7135` | 同上 | 一句 `await removeAttachmentFiles(attachment.objectKey);` |
| `replaceAttachmentWithText` `:8573-8574` | 同上 | 一句 `await removeAttachmentFiles(oldAttachment.objectKey);` |
| `:8432-8433`、`:8903-8904` | 本地路径来自 `ensureAttachmentLocal`（已安全），副本走 `removeAttachmentCopy` | 不动 |

- [ ] **Step 1: 写失败的测试** —— 改 `project-management.service.spec.ts`

工厂桩（`:10-14`）补一行 `removeAttachmentFiles: jest.fn()`；第 7 行的导入补 `removeAttachmentFiles`；再补 `mkdtemp`（`node:fs/promises`）、`tmpdir`（`node:os`）、`join`、`resolve`（`node:path`）、`readFileSync`（`node:fs`）。`makeService` 里的 `storage` 桩补 `download: jest.fn()`，返回对象里加 `storage`。

把现有的「deleteAttachment → 本地 unlink 后 removeAttachmentCopy 以 objectKey 调用一次」（`:3395`）改名成「deleteAttachment → 两轨文件交 removeAttachmentFiles 以 objectKey 处理一次」，两处断言换成对 `removeAttachmentFiles` 的 `toHaveBeenCalledTimes(1)` 与 `toHaveBeenCalledWith('project-management/300-x.pdf')`。

在 `describe('deletePermanently 终版…')`（`:1934`）里、`makeReady` 定义之后加一条：

```ts
    it('附件的两轨文件逐个交 removeAttachmentFiles；单个失败不阻断（事务已提交）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.attachment.findMany.mockResolvedValue([{ objectKey: 'project-management/1.pdf' }, { objectKey: 'project-management/2.pdf' }]);
      const removeFiles = removeAttachmentFiles as jest.Mock;
      removeFiles.mockReset();
      removeFiles.mockResolvedValue(undefined);
      removeFiles.mockRejectedValueOnce(new Error('boom')); // 只有第一件的文件删失败

      await service.deletePermanently('pm-01', USER);

      expect(removeFiles.mock.calls.map((c) => c[0])).toEqual(['project-management/1.pdf', 'project-management/2.pdf']);
      expect(prisma.attachment.deleteMany).toHaveBeenCalledTimes(1);
    });
```

文件末尾追加：

```ts
describe('落盘路径单一解析（审计第 2 处：封 N3-1、N3-2）', () => {
  const real = jest.requireActual('node:fs/promises') as typeof import('node:fs/promises');
  const removeFiles = removeAttachmentFiles as jest.Mock;
  let home: string;
  let tmp: string;
  let probe: string;

  /** 这几条用例要真读文件：把工厂桩指回真实实现。makeService 会把它们重置成空桩，所以必须放在它之后 */
  const useRealFs = () => {
    (stat as jest.Mock).mockImplementation(real.stat);
    (readFile as jest.Mock).mockImplementation(real.readFile);
  };

  beforeEach(async () => {
    home = process.cwd();
    tmp = await real.mkdtemp(join(tmpdir(), 'pmi-resolve-'));
    process.chdir(tmp);
    await real.mkdir(resolve(tmp, 'uploads/project-management'), { recursive: true });
    // 探针放在 uploads/ 的上一层：库里把键写成 ../probe.txt，修复前它就指向这个文件
    probe = resolve(tmp, 'probe.txt');
    await real.writeFile(probe, 'PROBE');
    removeFiles.mockReset();
  });
  afterEach(async () => {
    process.chdir(home);
    await real.rm(tmp, { recursive: true, force: true });
  });

  it('键越界的存量行（../probe.txt）：读附件 400 INVALID_OBJECT_KEY，探针读不出来', async () => {
    const ctx = makeService();
    useRealFs();
    ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'probe.txt', objectKey: '../probe.txt', mimeType: 'text/plain' });

    await expect(ctx.service.getAttachmentFile('att-x')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(await real.readFile(probe, 'utf8')).toBe('PROBE');
  });

  it('键不在白名单前缀的存量行（knowledge/x）：同样 400，不去对象存储按原始全键取', async () => {
    const ctx = makeService();
    useRealFs();
    ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'x', objectKey: 'knowledge/x', mimeType: 'text/plain' });
    (readAttachmentBuffer as jest.Mock).mockClear();

    await expect(ctx.service.getAttachmentFile('att-x')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(readAttachmentBuffer).not.toHaveBeenCalled();
  });

  it('键越界的存量行：删附件照常删行，文件交 removeAttachmentFiles（它对白名单外的键不碰文件）', async () => {
    const ctx = makeService();
    ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'probe.txt', objectKey: '../probe.txt', projectManagementItemId: 'pm-1', projectManagementStageId: null });
    ctx.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });

    await (ctx.service as unknown as { deleteAttachment: (p: string, a: string) => Promise<void> }).deleteAttachment('pm-1', 'att-x');

    expect(ctx.prisma.attachment.delete).toHaveBeenCalledWith({ where: { id: 'att-x' } });
    expect(removeFiles).toHaveBeenCalledTimes(1);
    expect(removeFiles).toHaveBeenCalledWith('../probe.txt');
  });

  it('修订版本归档：源键越界 → 400，不读探针', async () => {
    const ctx = makeService();
    useRealFs();

    await expect((ctx.service as unknown as { archiveAttachmentVersion: (id: string, key: string, size: number, hash: string, uid?: string) => Promise<void> })
      .archiveAttachmentVersion('a1', '../probe.txt', 5, 'h')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
  });

  it('readAttachmentText：键不在白名单 → 抛出，不去对象存储按原始全键取（分析与归档的调用点都包着 try/catch，只跳过这一个文件）', async () => {
    const ctx = makeService();
    useRealFs();

    await expect((ctx.service as unknown as { readAttachmentText: (k: string, m?: string | null, f?: string) => Promise<string> })
      .readAttachmentText('knowledge/x', 'application/pdf', 'x.pdf')).rejects.toBeTruthy();
    expect(ctx.storage.download).not.toHaveBeenCalled();
  });

  it('replaceAttachmentWithText：旧附件的两轨文件交 removeAttachmentFiles', async () => {
    const { service, prisma } = makeService();
    (writeAttachmentCopy as jest.Mock).mockResolvedValue(true);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    prisma.attachment.findUnique.mockResolvedValue({ id: 'old-1', fileName: '旧.docx', objectKey: 'project-management/1-old.docx', projectManagementItemId: 'pm-1', projectManagementStageId: null });

    await service.replaceAttachmentWithText('pm-1', 'old-1', '新文本', '新.docx', 'u-1');

    expect(removeFiles).toHaveBeenCalledTimes(1);
    expect(removeFiles).toHaveBeenCalledWith('project-management/1-old.docx');
  });

  it('服务里不再有绕过解析函数、直接拿键拼 uploads 路径的写法（读源码守接线）', () => {
    const source = readFileSync(resolve(__dirname, 'project-management.service.ts'), 'utf8');
    const bare = source.match(/resolve\(process\.cwd\(\), 'uploads', (?!'archive')[^)]*\)/g) ?? [];
    expect(bare).toEqual([]);
    expect(source).not.toMatch(/this\.storage\.download\(/);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management.service -t '落盘路径单一解析|两轨文件' --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL，匹配到的 9 条全红，形状是断言本身——「越界读」报「期望拒绝、实际返回了探针内容」；「前缀读」报业务码不是 `INVALID_OBJECT_KEY`；三条删除用例与 `replaceAttachmentWithText` 报 `removeAttachmentFiles` 没被调用（调用的是 `removeAttachmentCopy`）；`readAttachmentText` 报 `download` 被调用；修订版本那条报的错误不带业务码；读源码那条报匹配到 6 处裸 `resolve` 与 1 处 `this.storage.download(`。

- [ ] **Step 3: 实现** —— 按上面盘点表逐处改 `project-management.service.ts`

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management common/attachment`
Expected: PASS——包括不桩存储模块、直接构造服务的 `official-tender-freeze.spec.ts`（它带着 `pm/…` 这种不在白名单里的假键走删除：现在是「不碰文件、照常删行」，四条删除用例照旧通过，输出里会多四行 `[ATTACHMENT_STORE]` 开头的警告，属预期）。其他不桩存储模块的 spec 要么把服务方法整个桩掉（`pmi-stage-upload.service`、`reproc-round-isolation` 等），要么把 `ensureAttachmentLocal` 换成了假实现（`attachment-duplicate-check`），不走真实路径。有存量用例因为内部路径变了而红，先把它的预期与现状记进台账再改它，不许改实现去迁就。

- [ ] **Step 5: 类型检查并提交**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 退出码 0。`storage` 这个构造参数在服务里不再有调用点——**保留参数**（七份 spec 与模块装配都按位置传参），在它上面加一行注释说明。

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/project-management/project-management.service.ts \
        water-erp/apps/api/src/project-management/project-management.service.spec.ts
git commit -m "fix(audit-b1): 第 2 处（二）——项目管理服务的读写删全部改走解析函数；删附件的两轨文件统一经 removeAttachmentFiles

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这两个文件。

---

### Task 3: 上传即登记、建项目只认 id（后端）

封 N3-1 的写入半边（附件对象键客户端自报落库）与 N3-4（上传人、类型、大小客户端自报）。

**Files:**
- Modify: `water-erp/apps/api/src/project-management/dto/create-project-from-initiation.dto.ts:14-55`（删两个附件类）、`:192-203`、`:204-206`、`:218-227`
- Modify: `water-erp/apps/api/src/project-management/project-management.service.ts:1549-1571`（签名）、`:1650`、`:1721-1733`、`:1748-1760`、`:1781-1804`、`:3903-3926`
- Modify: `water-erp/apps/api/src/project-management/project-management.controller.ts:196-208`
- Test: `water-erp/apps/api/src/project-management/project-management.service.spec.ts`、`water-erp/apps/api/src/project-management/project-management.controller.spec.ts`

**Interfaces:**
- Consumes: `upload/file-content-policy.ts` 的 `detectMimeByMagic(buffer)`（十种类型，识别不出返回 `null`）。
- Produces（Task 4、Task 8 用）:
  ```ts
  // dto/create-project-from-initiation.dto.ts
  export class AttachmentRefDto { attachmentId!: string; }   // @IsString + @IsNotEmpty，消息都是中文
  // CreateProjectFromInitiationDto：四个附件字段的类型换成 AttachmentRefDto / AttachmentRefDto[]；createdById 删除
  // project-management.service.ts
  type StagedAttachment = { id: string; fileName: string; mimeType: string; fileSize: number };
  async createFromInitiation(dto: CreateProjectFromInitiationDto, companyStamp: { companyId?: string; companyName?: string } = {}, operatorId?: string);
  // 两个解析入口的返回：attachment 是 StagedAttachment（不再带 objectKey）
  ```

- [ ] **Step 1: 写失败的测试（服务）** —— 改 `project-management.service.spec.ts`

`makeService` 的 `prisma.attachment` 补 `updateMany: jest.fn()`。

四处存量用例改用新形状。`:575`、`:635` 两条单数附件用例：把 `initiationAttachment: { fileName…, objectKey… }` 整个对象换成 `initiationAttachment: { attachmentId: 'stg-i1' }`，删掉 `prisma.attachment.create.mockResolvedValue({ id: 'att-01' });`，调用前加 `prisma.attachment.updateMany.mockResolvedValue({ count: 1 });`，调用 `createFromInitiation` 时在实参对象后面补 `, {}, 'u-1'`。`describe('多文件建项…')`（`:2837`）：`mkAtt` 改成 `const mkAtt = (id: string) => ({ attachmentId: id });`，调用处的实参换成 `'stg-d1'`、`'stg-d2'`、`'stg-i1'` 这样的 id；`mockCreatePath` 里加 `prisma.attachment.updateMany.mockResolvedValue({ count: 1 });`；两处调用补 `, {}, 'u-1'`；对 `createMany` 的断言换成下面的形状（单数那条只核对调用次数与 `where.id`）。

多附件那条的断言：

```ts
    expect(prisma.attachment.createMany).not.toHaveBeenCalled();
    expect(prisma.attachment.updateMany).toHaveBeenCalledTimes(3);
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'stg-d1', uploadedById: 'u-1', projectManagementItemId: null, projectManagementStageId: null },
      data: { projectManagementItemId: 'pm-m', projectManagementStageId: 'st-PROCUREMENT_DEMAND' },
    });
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: expect.objectContaining({ id: 'stg-d2' }) }));
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(3, {
      where: { id: 'stg-i1', uploadedById: 'u-1', projectManagementItemId: null, projectManagementStageId: null },
      data: { projectManagementItemId: 'pm-m', projectManagementStageId: 'st-INITIATION' },
    });
```

文件末尾追加：

```ts
describe('上传即登记、建项目只认 id（审计第 2 处：封 N3-1 的写入半边、N3-4）', () => {
  const FILE = (buf: Buffer, mimetype = 'text/plain', declaredSize = buf.length) =>
    ({ originalname: '立项表.txt', buffer: buf, mimetype, size: declaredSize, fieldname: 'file', encoding: '7bit', stream: null, destination: '', filename: '', path: '' }) as unknown as Express.Multer.File;
  const BASE = { requesterName: '张三', requesterDepartment: '采购中心', procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行招标', budgetAmount: 10, isAnnualBudget: false, hasProcurementDemand: false, projectReason: '测试', supplierRequirements: '无' };
  const mockCreatePath = (prisma: any) => {
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-c', title: '认领', currentStage: 'INITIATION', status: 'ACTIVE' });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });
    prisma.projectManagementStage.findFirst.mockImplementation(({ where }: any) => Promise.resolve(where.stageKey ? { id: `st-${where.stageKey}`, stageKey: where.stageKey } : undefined));
    prisma.attachment.updateMany.mockResolvedValue({ count: 1 });
  };

  it('extractInitiationFromUploadedFile：落盘后先登记一条不挂项目、不挂阶段的暂存行；返回里没有存储键', async () => {
    const { service, prisma } = makeService();
    prisma.attachment.create.mockResolvedValue({ id: 'stg-1', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });

    const result = await service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

    const [args] = prisma.attachment.create.mock.calls;
    expect(args.data).toMatchObject({
      attachmentType: 'SUPPORTING_MATERIAL', fileName: '立项表.txt',
      objectKey: expect.stringMatching(/^project-management\/\d+-initiation-/),
      mimeType: 'text/plain', fileSize: 5, uploadedById: 'u-1', sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(args.data).not.toHaveProperty('projectManagementItemId');
    expect(args.data).not.toHaveProperty('projectManagementStageId');
    expect(args.select).toEqual({ id: true, fileName: true, mimeType: true, fileSize: true });
    expect(result.attachment).toEqual({ id: 'stg-1', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });
  });

  it('extractDemandFromUploadedFile：同样登记暂存行', async () => {
    const { service, prisma } = makeService();
    prisma.attachment.create.mockResolvedValue({ id: 'stg-2', fileName: '需求表.txt', mimeType: 'text/plain', fileSize: 5 });

    const result = await service.extractDemandFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

    expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ uploadedById: 'u-1', objectKey: expect.stringMatching(/^project-management\/\d+-demand-/) });
    expect(result.attachment.id).toBe('stg-2');
  });

  it('类型按内容识别、大小按实际字节数：内容是 PDF、声明成 octet-stream 且自报 1 字节 → application/pdf、真实长度；认不出取声明类型', async () => {
    const { service, prisma } = makeService();
    prisma.attachment.create.mockImplementation(async ({ data }: any) => ({ id: 'stg-3', fileName: data.fileName, mimeType: data.mimeType, fileSize: data.fileSize }));
    const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');

    await service.extractInitiationFromUploadedFile(FILE(PDF, 'application/octet-stream', 1), 'u-1');
    expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ mimeType: 'application/pdf', fileSize: PDF.length });

    await service.extractInitiationFromUploadedFile(FILE(Buffer.from('plain'), 'text/html'), 'u-1');
    expect(prisma.attachment.create.mock.calls[1][0].data).toMatchObject({ mimeType: 'text/html' });
  });

  it('取文失败（识别服务也救不回来）：暂存行已经建好、照常返回——不留一个库里没账的文件', async () => {
    const { service, prisma, documentParser } = makeService();
    prisma.attachment.create.mockResolvedValue({ id: 'stg-4', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });
    documentParser.parse.mockRejectedValue(new Error('parser down'));
    documentParser.parseWithOcr.mockRejectedValue(new Error('ocr down'));

    await expect(service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1')).resolves.toMatchObject({ attachment: { id: 'stg-4' }, extractedText: '' });
    expect(prisma.attachment.create).toHaveBeenCalledTimes(1);
  });

  it('认领不到（不是本人上传、已被别的项目用掉、或 id 不存在）→ 400 ATTACHMENT_NOT_CLAIMABLE', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);
    prisma.attachment.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.createFromInitiation({ ...BASE, procurementTitle: '认领失败', initiationAttachments: [{ attachmentId: '别人的' }] } as never, {}, 'u-2'))
      .rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_CLAIMABLE' } });
  });

  it('带附件却拿不到登录人 → 400 ATTACHMENT_NOT_CLAIMABLE（不能让「上传人为空」这个过滤条件被静默忽略）', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);

    await expect(service.createFromInitiation({ ...BASE, procurementTitle: '无登录人', initiationAttachments: [{ attachmentId: 'stg-1' }] } as never, {}, undefined))
      .rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_CLAIMABLE' } });
    expect(prisma.attachment.updateMany).not.toHaveBeenCalled();
  });

  it('同一个暂存 id 在一份请求里出现两次 → 只认领一次', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);

    await service.createFromInitiation({ ...BASE, procurementTitle: '重复 id', initiationAttachments: [{ attachmentId: 'stg-1' }, { attachmentId: 'stg-1' }] } as never, {}, 'u-1');

    expect(prisma.attachment.updateMany).toHaveBeenCalledTimes(1);
  });

  it('项目创建人取第三个参数（登录人），不再读请求体', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);

    await service.createFromInitiation({ ...BASE, procurementTitle: '创建人' } as never, { companyId: 'co-1' }, 'u-1');

    expect(prisma.projectManagementItem.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ createdById: 'u-1' }) }));
  });

  it('空文件：大小按实际字节数落 0（旧校验要求不小于 1，那是信客户端的说法）', async () => {
    const { service, prisma } = makeService();
    prisma.attachment.create.mockResolvedValue({ id: 'stg-5', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 0 });

    const result = await service.extractInitiationFromUploadedFile(FILE(Buffer.alloc(0)), 'u-1');

    expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ fileSize: 0 });
    expect(result.attachment.fileSize).toBe(0);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management.service -t '上传即登记' --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`
Expected: FAIL，九条全红——解析入口各条报 `attachment.create` 没被调用（读 `mock.calls[0]` 时抛「Cannot read properties of undefined」）；认领各条报期望拒绝实际通过、`updateMany` 被调用 0 次；创建人那条报 `createdById` 对不上。Step 1 改写的四处存量用例此时也是红的（形状变了），实现之后一并转绿。

- [ ] **Step 3: 写失败的测试（控制器）** —— 在 `project-management.controller.spec.ts` 第一个 `describe`（`:24`）里追加一条

```ts
  it('新建项目：请求体原样、登录人作为第三个参数交给服务（附件认领要核对上传人）', async () => {
    const createFromInitiation = jest.fn().mockResolvedValue({ id: 'pm-1' });
    // 构造函数共六个参数（服务、公司范围、时间轴、草稿、变更、上传协调），本用例只用前两个，其余占位——少传一个是类型错，ts-jest 会让整套用例跑不起来
    const controller = new ProjectManagementController({ createFromInitiation } as never, { stampFor: jest.fn().mockResolvedValue({ companyId: 'co-1' }) } as never, {} as never, {} as never, {} as never, {} as never);
    const dto = { procurementTitle: 'x', initiationAttachments: [{ attachmentId: 'stg-1' }] };

    await controller.create(dto as never, { sub: 'user-01', username: 'Swhi-CGZX-05', role: 'staff' });

    expect(createFromInitiation).toHaveBeenCalledWith(dto, { companyId: 'co-1' }, 'user-01');
  });
```

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management.controller`
Expected: FAIL——报被调用的是两个参数，且第一个参数里多出 `createdById`。

- [ ] **Step 4: 实现**

- **DTO**：新增 `AttachmentRefDto`（`@IsString({ message: '附件标识格式不正确' })`、`@IsNotEmpty({ message: '附件标识不能为空' })`），删掉 `InitiationAttachmentDto`、`DemandAttachmentDto` 两个类；四个附件字段的类型与 `@Type` 换成它；删 `createdById`。
- **服务签名**：`createFromInitiation(dto, companyStamp = {}, operatorId?)`；`:1650` 改 `createdById: operatorId ?? null`。
- **认领**：两处 `tx.attachment.createMany` 换成 `await this.claimStagedAttachments(tx, demandAtts, { projectManagementItemId: project.id, projectManagementStageId: demandStage.id }, operatorId)`（立项那处同理）。新私有方法：
  ```ts
  /** 建项目只认 id：逐条认领暂存附件——必须是登录人自己上传、还没挂到任何项目上的行。认不到即 400，整个事务回滚。 */
  private async claimStagedAttachments(
    tx: Prisma.TransactionClient,
    refs: Array<{ attachmentId: string }>,
    target: { projectManagementItemId: string; projectManagementStageId: string },
    operatorId?: string,
  ): Promise<void>
  ```
  先按 `attachmentId` 去重；有附件却没有 `operatorId` 即抛；逐条 `tx.attachment.updateMany({ where: { id, uploadedById: operatorId, projectManagementItemId: null, projectManagementStageId: null }, data: { …target } })`，`count !== 1` 即抛 `BadRequestException({ error: '附件无法使用：不存在、不是本人上传或已被项目使用。若刚提交过，请先刷新确认项目是否已建好；没有建好就重新上传附件', code: 'ATTACHMENT_NOT_CLAIMABLE' })`（「不存在」里有几种情况：对话框开了七天以上、暂存行被清理了；换了台设备接着填；页面刷新后状态丢了——下一步都是重新上传）。
- **登记**：两个解析入口在 `persistUploadedFile` 之后立刻 `const registered = await this.registerStagedAttachment(file, attachment, uploadedById);`，再取文；返回的 `attachment` 换成 `registered`。新私有方法 `registerStagedAttachment(file, stored: StoredAttachment, uploadedById?): Promise<StagedAttachment>` 按「Global Constraints · 暂存行」写 `prisma.attachment.create`（另带 `sha256: stored.sha256`；`select` 只取四个字段），类型识别用 `detectMimeByMagic(file.buffer.subarray(0, 4096)) ?? file.mimetype`。取文那一步照旧传声明类型（`file.mimetype`），不换。
- **控制器 `create`**：删 `dtoWithOwner` 两行，改成 `return this.projectManagementService.createFromInitiation(dto, stamp, user?.sub);`。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management`
Expected: PASS（被改写的四处存量用例也过）。

- [ ] **Step 6: 类型检查并提交**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 退出码 0。

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/project-management/dto/create-project-from-initiation.dto.ts \
        water-erp/apps/api/src/project-management/project-management.service.ts \
        water-erp/apps/api/src/project-management/project-management.service.spec.ts \
        water-erp/apps/api/src/project-management/project-management.controller.ts \
        water-erp/apps/api/src/project-management/project-management.controller.spec.ts
git commit -m "fix(audit-b1): 第 2 处（三）——解析入口落盘即登记暂存行；建项目只认记录 id，事务内按「本人上传且未挂项目」认领

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这五个文件。

---

### Task 4: 工作台——提交时附件只带记录 id

**Files:**
- Modify: `water-erp/apps/web/src/lib/types/project-management.ts`（`ProjectManagementAttachment`（`:165`）之后加两个类型）
- Modify: `water-erp/apps/web/src/lib/api/project-management.ts:53-57`（载荷类型）、`:63`（`createdById`）、`:84-95`（载荷构造）、`:202-203`、`:217-218`（两个解析函数的返回类型）
- Modify: `water-erp/apps/web/src/components/projects/create-project-dialog.tsx:27`、`:35-41`、`:66-68`（注释）、`:73`、`:78`、`:97`、`:157-162`、`:263`、`:298`、`:460`
- Test: `water-erp/apps/web/src/lib/api/project-management.test.ts`、`water-erp/apps/web/src/components/projects/create-project-dialog.test.ts`

**Interfaces:**
- Consumes: Task 3 的接口契约（载荷里附件是 `{ attachmentId }`；解析入口返回 `StagedAttachment`）。
- Produces:
  ```ts
  // lib/types/project-management.ts
  /** 解析入口登记的暂存附件：只有记录 id 与展示字段，不带存储键 */
  export type ExtractedAttachment = { id: string; fileName: string; mimeType: string; fileSize: number };
  /** 提交到接口的附件引用——只带解析入口返回的记录 id（`buildProjectManagementCreatePayload` 的返回里用它） */
  export type AttachmentRef = { attachmentId: string };
  // lib/api/project-management.ts
  /** 模块内部函数，不导出：映射成 [{ attachmentId }]；有一件拿不到 id 返回 null */
  function toAttachmentRefs(atts: ReadonlyArray<{ id?: string }> = []): AttachmentRef[] | null;
  /** 签名不变；返回值里其余字段照旧展开，两个附件数组换成 AttachmentRef[]（没有附件的一边不出现）。
   *  有一件附件拿不到 id 时抛 Error('附件信息已失效，请重新上传')，不出载荷 */
  export function buildProjectManagementCreatePayload(fields: InitiationFields);
  ```

流标重采对话框（`abort-restart-dialog.tsx`）只用解析结果里的字段，不建项目，不用改；它调解析入口留下的暂存行由 Task 7 的清理任务收走。

- [ ] **Step 1: 写失败的测试（载荷构造）** —— 在 `lib/api/project-management.test.ts` 追加

第 4 行的导入补 `buildProjectManagementCreatePayload`，下面加一行 `import type { ExtractedAttachment } from "../types/project-management";`，文件末尾追加：

```ts
const ATT = (id: string) => ({ id, fileName: "采购需求申请表.pdf", mimeType: "application/pdf", fileSize: 1024 });
const FIELDS = {
  requesterName: "张三", requesterDepartment: "采购中心", procurementTitle: "载荷映射",
  procurementMethod: "谈判采购" as const, procurementCategory: "货物", procurementOrganizationForm: "自行招标",
  budgetAmount: 10, isAnnualBudget: false, projectReason: "测试", supplierRequirements: "无", hasProcurementDemand: true,
};

test("建项目载荷：附件只带记录 id——存储键、文件名、类型、大小、上传人、创建人都不进载荷", () => {
  const payload = buildProjectManagementCreatePayload({
    ...FIELDS, demandAttachments: [ATT("stg-1"), ATT("stg-2")], initiationAttachments: [ATT("stg-3")],
  });
  assert.deepEqual(payload.demandAttachments, [{ attachmentId: "stg-1" }, { attachmentId: "stg-2" }]);
  assert.deepEqual(payload.initiationAttachments, [{ attachmentId: "stg-3" }]);
  const wire = JSON.stringify(payload);
  for (const key of ["objectKey", "fileName", "mimeType", "fileSize", "uploadedById", "createdById"]) {
    assert.ok(!wire.includes(`"${key}"`), `载荷里不该出现 ${key}`);
  }
});

test("建项目载荷：没有附件的一边不出现在载荷里", () => {
  const payload = buildProjectManagementCreatePayload({ ...FIELDS, hasProcurementDemand: false, initiationAttachments: [ATT("stg-3")] });
  assert.ok(!("demandAttachments" in payload));
  assert.deepEqual(payload.initiationAttachments, [{ attachmentId: "stg-3" }]);
});

test("建项目载荷：有一件附件拿不到 id（页面与接口版本不齐）→ 不出载荷，抛出带中文说明的错误", () => {
  // 只在运行时出现的状态，类型上写不出来：这一件故意按 ExtractedAttachment 断言
  const NO_ID = { fileName: "采购需求申请表.pdf", mimeType: "application/pdf", fileSize: 1024 } as ExtractedAttachment;
  assert.throws(
    () => buildProjectManagementCreatePayload({ ...FIELDS, demandAttachments: [ATT("stg-1"), NO_ID] }),
    /附件信息已失效，请重新上传/,
  );
});
```

- [ ] **Step 2: 写失败的测试（对话框接线）** —— 在 `create-project-dialog.test.ts` 末尾追加

```ts
test("建项目对话框：附件状态只存解析入口返回的记录，提交不再带创建人与存储键", () => {
  assert.match(source, /useState<ExtractedAttachment\[\]>/);
  assert.ok(!source.includes("createdById"), "创建人由接口按登录态取，页面不再传");
  assert.ok(!source.includes("objectKey"), "存储键不出现在建项目对话框里");
});
```

- [ ] **Step 3: 跑测试确认失败**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web && ./node_modules/.bin/tsx --test src/lib/api/project-management.test.ts src/components/projects/create-project-dialog.test.ts
```
Expected: FAIL，四条全红——第一条 `deepEqual` 报载荷里是完整附件对象；第三条报没有抛出；「没有附件的一边」那条此时也是红的（`initiationAttachments` 还是完整的附件对象）；对话框那条报源码里有 `objectKey` 与 `createdById`。

- [ ] **Step 4: 实现**

- **类型**：`lib/types/project-management.ts` 加 `ExtractedAttachment`、`AttachmentRef`。`ProjectManagementAttachment` 不动（项目详情里的附件列表照旧带存储键）。
- **接口封装**（`lib/api/project-management.ts`）：`InitiationFields` 的四个附件字段类型换成 `ExtractedAttachment` / `ExtractedAttachment[]`（页面手里拿的就是解析入口返回的那种对象，带 `id`；提交时才由下面的构造函数换成只带 `attachmentId` 的形状——直接写成 `AttachmentRef[]` 的话对话框传不进来，类型检查过不了），删 `createdById?: string`；两个解析函数返回类型里的 `attachment` 换成 `ExtractedAttachment`；新增 `toAttachmentRefs`；`buildProjectManagementCreatePayload` 把两个附件数组从 `rest` 里解构出来，经 `toAttachmentRefs` 映射，任一为 `null` 就 `throw new Error('附件信息已失效，请重新上传')`，空数组不出现在载荷里。对话框的提交在 try 块里构造载荷，这个错误会被现有的 `catch` 经 `userFacingMessage` 原样显示（消息是中文）。
- **对话框**（`create-project-dialog.tsx`）：删本地 `type Attachment`（`:35-41`），在文件头那组 `from '@/lib/types/project-management'` 的导入里加上 `type ExtractedAttachment`（不要另起一行重复导入同一个模块），两处 `useState<Attachment[]>` 与两处 `const atts: Attachment[] = []` 换成 `ExtractedAttachment`；删 `:460` 的 `createdById: currentUser?.id,`；`currentUser` 因此只剩 `:73` 的声明与 `:157-162` 的取数——一并删掉，连同 `:27` 里的 `fetchCurrentUser, type AuthUser` 导入（删之前搜一遍确认没有别的用处）；`:66-68` 的注释改成「第二次提交会被接口拒掉：暂存附件已被第一次提交认领（`ATTACHMENT_NOT_CLAIMABLE`）——所以这里仍要先挡住重复点击」。

- [ ] **Step 5: 跑测试、类型检查**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web && ./node_modules/.bin/tsx --test "src/**/*.test.ts"
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false
```
Expected: 四条新用例通过，总数比基线多 4、失败 0；tsc 退出码 0。

- [ ] **Step 6: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/web/src/lib/types/project-management.ts water-erp/apps/web/src/lib/api/project-management.ts \
        water-erp/apps/web/src/lib/api/project-management.test.ts \
        water-erp/apps/web/src/components/projects/create-project-dialog.tsx \
        water-erp/apps/web/src/components/projects/create-project-dialog.test.ts
git commit -m "fix(audit-b1): 第 2 处（四）——工作台建项目只提交附件记录 id，不再回传存储键与创建人

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这五个文件。

---

### Task 5: 归档路径清洗

封 N5-1（归档目录名与目的文件名可做路径穿越）、N5-3（取件直接拼附件名）、N15-1（归档包条目名），顺带 N5-2（取件不比归档钩子）。

**Files:**
- Create: `water-erp/apps/api/src/project-management/archive-name.util.ts`、`archive-name.util.spec.ts`
- Modify: `water-erp/apps/api/src/project-management/project-management.service.ts`（`:5363`、`:5370`、`:5506`、`:5510`、`:6678-6722`、`:6764`、`:6836-6874`）
- Modify: `water-erp/apps/api/src/archive/archive-export.service.ts:121`
- Test: `water-erp/apps/api/src/project-management/project-management.service.spec.ts`、`water-erp/apps/api/src/archive/archive-export-guards.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `isPathInside`（`common/attachment-key.util.ts`）。
- Produces:
  ```ts
  // project-management/archive-name.util.ts（纯函数，零依赖）
  export const ARCHIVE_NAME_MAX_LENGTH = 120;
  /** 归档目录名：清洗后为空回退项目编号，编号也没有用「未命名项目」 */
  export function safeDirSegment(title: string, fallback: string): string;
  /** 归档文件名：清洗后为空用 attachment.bin */
  export function safeFileName(name: string): string;
  /** 读侧候选目录名：清洗后的在前；原标题只有在落不出归档月份目录时才入选（去重） */
  export function archiveDirCandidates(title: string, fallback: string): string[];
  /** 读侧候选文件名：清洗后的在前；原名只有在是单个目录项时才入选（去重） */
  export function archiveFileCandidates(fileName: string): string[];
  /** 归档包卷内「项目管理」阶段附件的条目名：两位序号 + 清洗后的附件名 */
  export function pmiAttachmentEntryName(seq: number, fileName: string): string;
  // project-management.service.ts（私有；getArchiveDetail 与 serveArchiveFile 共用）
  /** 按归档钩子在本地与 NAS 两个归档根下定位项目目录 */
  private async locateArchiveProjectDir(pmItem: { title: string; projectCode: string | null; archivedAt: Date; archiveHook: string | null }):
    Promise<{ projectDir: string; txtPath: string } | null>;
  ```

- [ ] **Step 1: 写失败的测试（纯函数）** —— 新建 `archive-name.util.spec.ts`

```ts
import {
  ARCHIVE_NAME_MAX_LENGTH, archiveDirCandidates, archiveFileCandidates, pmiAttachmentEntryName, safeDirSegment, safeFileName,
} from './archive-name.util';

describe('safeDirSegment（审计第 2 处 N5-1：归档目录名）', () => {
  it.each<[string, string]>([
    ['../../x', 'x'],
    ['办公家具采购', '办公家具采购'],
    ['cs ', 'cs'],
    ['2026年水表/阀门采购', '2026年水表阀门采购'],
    ['a\\..\\b', 'a..b'],
    ['a\nb', 'ab'],
    ['.hidden', 'hidden'],
  ])('%j → %j', (title, expected) => {
    expect(safeDirSegment(title, 'GB-1')).toBe(expected);
  });

  it.each(['..', '...', '   ', '/', '\\'])('%j 清洗后是空的 → 回退项目编号', (title) => {
    expect(safeDirSegment(title, 'GB-1')).toBe('GB-1');
  });

  it('项目编号也没有 → 未命名项目', () => {
    expect(safeDirSegment('..', '')).toBe('未命名项目');
  });

  it('限长 120 字符', () => {
    expect(safeDirSegment('标'.repeat(300), 'GB-1')).toHaveLength(ARCHIVE_NAME_MAX_LENGTH);
  });
});

describe('safeFileName（审计第 2 处 N5-1、N15-1：归档文件名与归档包条目名）', () => {
  it.each<[string, string]>([
    ['a/../../b', 'b'],
    ['report.pdf', 'report.pdf'],
    ['../../main.js', 'main.js'],
    ['C:\\temp\\x.pdf', 'x.pdf'],
    ['report.pdf ', 'report.pdf'],
    ['.bashrc', 'bashrc'],
    ['a\x00b.pdf', 'ab.pdf'],
  ])('%j → %j', (name, expected) => {
    expect(safeFileName(name)).toBe(expected);
  });

  it.each(['', '..', 'a/../..', '/'])('%j 清洗后是空的 → attachment.bin', (name) => {
    expect(safeFileName(name)).toBe('attachment.bin');
  });

  it('限长 120 且保留扩展名', () => {
    const out = safeFileName(`${'文'.repeat(300)}.pdf`);
    expect(out).toHaveLength(ARCHIVE_NAME_MAX_LENGTH);
    expect(out.endsWith('.pdf')).toBe(true);
  });
});

describe('pmiAttachmentEntryName', () => {
  it('两位序号 + 清洗后的附件名：路径分隔符进不了归档包条目', () => {
    expect(pmiAttachmentEntryName(1, 'x/../../../../其他/元数据.json')).toBe('01_元数据.json');
    expect(pmiAttachmentEntryName(12, '采购文件.pdf')).toBe('12_采购文件.pdf');
  });
});

describe('读侧候选（存量归档目录仍要取得到件）', () => {
  it('目录名：清洗后的在前；原标题只有在落不出归档月份目录时才入选', () => {
    expect(archiveDirCandidates('../../x', 'GB-1')).toEqual(['x']);
    expect(archiveDirCandidates('办公家具采购', 'GB-1')).toEqual(['办公家具采购']);
    expect(archiveDirCandidates('cs ', 'GB-1')).toEqual(['cs', 'cs ']);
    expect(archiveDirCandidates('2026年水表/阀门采购', 'GB-1')).toEqual(['2026年水表阀门采购', '2026年水表/阀门采购']);
    expect(archiveDirCandidates('.hidden', 'GB-1')).toEqual(['hidden', '.hidden']);
    expect(archiveDirCandidates('a\\..\\b', 'GB-1')).toEqual(['a..b']);
    expect(archiveDirCandidates('a//b', 'GB-1')).toEqual(['ab']);
  });

  it('文件名：清洗后的在前；原名只有在是单个目录项时才入选', () => {
    expect(archiveFileCandidates('report.pdf')).toEqual(['report.pdf']);
    expect(archiveFileCandidates('report.pdf ')).toEqual(['report.pdf', 'report.pdf ']);
    expect(archiveFileCandidates('a/../../b')).toEqual(['b']);
    expect(archiveFileCandidates('..')).toEqual(['attachment.bin']);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest archive-name.util`
Expected: FAIL——报找不到模块 `./archive-name.util`。

- [ ] **Step 3: 实现 `archive-name.util.ts`**

- 两个函数共用一段清洗：去掉 `/`、`\` 与 `\x00-\x1f`、`\x7f`，去掉开头的点与空白（`^[\s.]+`），去掉结尾的点与空白（`[\s.]+$`）。
- 限长：超过 120 字符时截到 120；末尾是扩展名（最后一个点之后不超过 16 字符）就留着扩展名、只截前面。
- `safeFileName` 先按 `/`、`\` 切开取最后一段再清洗。
- 「单个目录项」的判据：非空、不是 `.` 或 `..`、不含两种分隔符与控制字符。目录名的原标题按 `/` 切开后**每一段**都得是单个目录项才入选（存量归档里带 `/` 的标题落在嵌套目录）；文件名的原名要求整个就是单个目录项。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest archive-name.util`
Expected: PASS（参数化展开后共 29 条：目录名 14、文件名 12、条目名 1、读侧候选 2）。

- [ ] **Step 5: 写失败的测试（服务与导出）**

`archive-export-guards.spec.ts` 导入处补 `readFileSync`（`node:fs`）、`resolve`（`node:path`）、`pmiAttachmentEntryName`（`../project-management/archive-name.util`），末尾追加：

```ts
describe('项目管理阶段附件的条目名（审计第 2 处 N15-1）', () => {
  it('条目名经清洗：路径分隔符进不了归档包', () => {
    expect(pmiAttachmentEntryName(1, 'x/../../../../其他/元数据.json')).toBe('01_元数据.json');
  });

  it('导出服务用的是它（读源码守接线）', () => {
    const source = readFileSync(resolve(__dirname, 'archive-export.service.ts'), 'utf8');
    expect(source).toMatch(/pmiAttachmentEntryName\(seq, att\.fileName\)/);
    expect(source).not.toMatch(/\$\{String\(seq\)\.padStart\(2, '0'\)\}_\$\{att\.fileName\}/);
  });
});
```

`project-management.service.spec.ts` 导入处补 `Writable`（`node:stream`），末尾追加：

```ts
describe('归档路径清洗（审计第 2 处：封 N5-1、N5-3，顺带 N5-2）', () => {
  const real = jest.requireActual('node:fs/promises') as typeof import('node:fs/promises');
  const HOME = process.cwd();
  const ARCHIVED_AT = new Date('2026-12-02T10:00:00+08:00');
  let tmp: string;
  let monthDir: string;
  let prevNas: string | undefined;
  const exists = (p: string) => real.access(p).then(() => true, () => false);
  /** 归档要走真实的建目录、写文件、拷贝 */
  const useRealFs = () => {
    (mkdir as jest.Mock).mockImplementation(real.mkdir);
    (writeFile as jest.Mock).mockImplementation(real.writeFile);
    (readFile as jest.Mock).mockImplementation(real.readFile);
  };
  const STAGE = { id: 'st-1', stageKey: 'TENDER_DOCUMENT', stageName: '采购文件', stageOrder: 1, round: 1, status: 'COMPLETED' };
  const archivedItem = (over: Record<string, unknown> = {}) => ({
    id: 'pm-b', title: '同名项目', projectCode: 'GB-B', archivedAt: ARCHIVED_AT, archiveHook: 'ARCHIVE-B', departmentNumber: null, currentRound: 1,
    stages: [{ ...STAGE, attachments: [{ id: 'att-b', fileName: '采购文件.pdf', mimeType: 'application/pdf', fileSize: 6 }] }],
    ...over,
  });
  /** serveArchiveFile 直接往响应里灌流：用可写流收下来，等它写完；响应头一并带回（Task 6 要断言 nosniff） */
  const collect = (run: (res: unknown) => Promise<void>) => {
    const chunks: Buffer[] = [];
    const res = Object.assign(new Writable({ write(c, _enc, cb) { chunks.push(Buffer.from(c)); cb(); } }), { setHeader: jest.fn() });
    const finished = new Promise<void>((resolveDone) => res.on('finish', resolveDone));
    return run(res).then(() => finished).then(() => ({ body: Buffer.concat(chunks).toString('utf8'), headers: (res.setHeader as jest.Mock).mock.calls }));
  };
  /** 同月归档的两个同名项目：先归档的占着「同名项目」，后归档的在「同名项目（1）」 */
  const seedArchives = async () => {
    await real.mkdir(join(monthDir, '同名项目/1.采购文件'), { recursive: true });
    await real.mkdir(join(monthDir, '同名项目（1）/1.采购文件'), { recursive: true });
    await real.writeFile(join(monthDir, '同名项目/项目归档说明.txt'), '归档标识：ARCHIVE-A\n');
    await real.writeFile(join(monthDir, '同名项目（1）/项目归档说明.txt'), '归档标识：ARCHIVE-B\n');
    await real.writeFile(join(monthDir, '同名项目/1.采购文件/采购文件.pdf'), 'A-FILE');
    await real.writeFile(join(monthDir, '同名项目（1）/1.采购文件/采购文件.pdf'), 'B-FILE');
  };

  beforeEach(async () => {
    tmp = await real.mkdtemp(join(tmpdir(), 'pmi-archive-'));
    process.chdir(tmp);
    // 归档还会往备份目录写一份：指到临时目录下一个不存在的位置，哪台机器上跑都不会碰真的备份目录
    prevNas = process.env.NAS_PATH;
    process.env.NAS_PATH = join(tmp, 'nas-本用例不建');
    await real.mkdir(resolve(tmp, 'uploads/project-management'), { recursive: true });
    monthDir = resolve(tmp, 'uploads/archive', `${ARCHIVED_AT.getFullYear()}年${String(ARCHIVED_AT.getMonth() + 1).padStart(2, '0')}月`);
  });
  afterEach(async () => {
    if (prevNas === undefined) delete process.env.NAS_PATH;
    else process.env.NAS_PATH = prevNas;
    process.chdir(HOME);
    await real.rm(tmp, { recursive: true, force: true });
  });

  it('标题 ../../x、附件名 a/../../b：归档目录与文件都落在当月归档目录之内', async () => {
    const { service } = makeService();
    useRealFs();
    const src = resolve(tmp, 'uploads/project-management/1-src.pdf');
    await real.writeFile(src, 'SRC');
    jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal').mockResolvedValue(src);

    await (service as unknown as { generateArchiveFiles: (p: any, s: any[], at: Date, hook: string) => Promise<void> }).generateArchiveFiles(
      { id: 'pm-x', title: '../../x', projectCode: 'GB-X', requesterName: '张三', requesterDepartment: '采购中心', procurementMethod: '询比采购', procurementCategory: '货物', budgetAmount: 1, projectReason: '', supplierRequirements: '', initiationDate: null, demandProject: '', contractNumber: '', departmentNumber: '' },
      [{ ...STAGE, attachments: [{ fileName: 'a/../../b', objectKey: 'project-management/1-src.pdf' }] }],
      ARCHIVED_AT, 'ARCHIVE-pm-x-1',
    );

    // 修复前：目录是 join(当月目录, '../../x') = uploads/x；文件是 join(阶段目录, 'a/../../b') = uploads/x/b
    expect(await exists(resolve(tmp, 'uploads/x'))).toBe(false);
    expect(await real.readFile(resolve(monthDir, 'x', '1.采购文件', 'b'), 'utf8')).toBe('SRC');
    expect(await real.readFile(resolve(monthDir, 'x', '项目归档说明.txt'), 'utf8')).toContain('归档标识：ARCHIVE-pm-x-1');
  });

  it('同名项目同月归档两份：取件按归档钩子找目录，拿到的是自己那一份（N5-2）', async () => {
    await seedArchives();
    const { service, prisma } = makeService();
    useRealFs();
    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

    const { body } = await collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never));

    expect(body).toBe('B-FILE');
  });

  it('库里附件名是 ../../secret：取件 404，归档目录外的诱饵读不到（N5-3）', async () => {
    await seedArchives();
    // 修复前的取件路径是 join(项目目录, '1.采购文件', '../../secret') = 当月目录/secret
    await real.writeFile(join(monthDir, 'secret'), 'SECRET');
    const { service, prisma } = makeService();
    useRealFs();
    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({
      stages: [{ ...STAGE, attachments: [{ id: 'att-x', fileName: '../../secret', mimeType: 'text/plain', fileSize: 6 }] }],
    }));

    await expect(service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, { setHeader: jest.fn() } as never))
      .rejects.toMatchObject({ status: 404 });
  });

  it('按原标题命名的存量归档目录仍能取到件：标题带斜杠的嵌套目录、没有归档钩子的旧目录', async () => {
    await real.mkdir(join(monthDir, '2026年水表/阀门采购/1.采购文件'), { recursive: true });
    await real.writeFile(join(monthDir, '2026年水表/阀门采购/项目归档说明.txt'), '归档标识：ARCHIVE-OLD\n');
    await real.writeFile(join(monthDir, '2026年水表/阀门采购/1.采购文件/采购文件.pdf'), 'LEGACY-FILE');
    const { service, prisma } = makeService();
    useRealFs();

    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({ title: '2026年水表/阀门采购', archiveHook: 'ARCHIVE-OLD' }));
    expect((await collect((res) => service.serveArchiveFile('round-old', 'TENDER_DOCUMENT', 0, res as never))).body).toBe('LEGACY-FILE');

    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({ title: '2026年水表/阀门采购', archiveHook: null }));
    expect((await collect((res) => service.serveArchiveFile('round-old', 'TENDER_DOCUMENT', 0, res as never))).body).toBe('LEGACY-FILE');
  });

  it('归档详情用同一个定位结果：第二个同名项目的详情指向它自己的目录，文件名是清洗后的', async () => {
    await seedArchives();
    const { service, prisma } = makeService();
    useRealFs();
    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

    const detail = await service.getArchiveDetail('round-b');

    expect(detail.archiveDir).toBe(join(monthDir, '同名项目（1）'));
    expect(detail.stages[0].attachments[0].filePath).toBe(join(monthDir, '同名项目（1）', '1.采购文件', '采购文件.pdf'));
  });
});
```

- [ ] **Step 6: 跑测试确认失败**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest archive-export-guards -t '条目名'
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest project-management.service -t '归档路径清洗'
```
Expected: FAIL——导出那条「读源码守接线」红（源码里还是 `${String(seq).padStart(2, '0')}_${att.fileName}`）；服务五条里前三条红：归档那条报 `uploads/x` 存在，钩子那条报拿到 `A-FILE`，穿越名那条报实际返回了内容而不是 404。后两条（存量目录、归档详情）修复前就通过——它们是回归保护，不是修复的证明。

- [ ] **Step 7: 实现**

- **写入侧**（`generateArchiveFiles`）：函数开头算一次 `const archiveTitle = safeDirSegment(project.title, project.projectCode ?? '');`，`:5363`、`:5370` 两处 `createUniqueProjectDir(…, project.title)` 换成传 `archiveTitle`；`:5506`、`:5510` 的目的文件名换成 `safeFileName(att.fileName)`。说明文件里的「文件：…」一行照旧写库里原来的文件名。
- **定位函数**（新私有方法 `locateArchiveProjectDir`）：把 `getArchiveDetail` 里 `:6678-6722` 那段「先本地后 NAS、按名字找目录、读说明文件比对归档钩子、没有钩子取第一个」的逻辑抽过来，候选目录名换成 `archiveDirCandidates(pmItem.title, pmItem.projectCode ?? '')` 展开的「本名、本名（1）…本名（99）」；每个候选拼出目录后先用 `isPathInside(月份目录, 候选目录)` 过一遍，不在月份目录内的跳过。
- **`getArchiveDetail`**：改调定位函数；`:6764` 的 `filePath` 换成 `join(projectDir, stageDir, safeFileName(att.fileName))`。
- **`serveArchiveFile`**：改调定位函数（找不到仍是 404「未找到归档目录。」）；取文件时按 `archiveFileCandidates(attachment.fileName)` 逐个试 `join(projectDir, \`${stage.stageOrder}.${stage.stageName}\`, 名字)`，同样先用 `isPathInside(projectDir, 候选)` 过；都不在是 404「未找到归档文件。」。响应头这一步先不动（Task 6 改）。
- **归档包**：`archive-export.service.ts:121` 改成 `const name = pmiAttachmentEntryName(seq, att.fileName);`（导入该函数）。

- [ ] **Step 8: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest project-management archive-export`
Expected: PASS。

- [ ] **Step 9: 类型检查并提交**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 退出码 0。

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/project-management/archive-name.util.ts water-erp/apps/api/src/project-management/archive-name.util.spec.ts \
        water-erp/apps/api/src/project-management/project-management.service.ts \
        water-erp/apps/api/src/project-management/project-management.service.spec.ts \
        water-erp/apps/api/src/archive/archive-export.service.ts water-erp/apps/api/src/archive/archive-export-guards.spec.ts
git commit -m "fix(audit-b1): 第 2 处（五）——归档目录名与文件名先清洗；取件按归档钩子定位目录；归档包条目名不带路径分隔符

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这六个文件。

---

### Task 6: 附件下载按内容识别类型、恒带 nosniff

封 N9-1：附件响应的类型取库里的声明值并以 inline 下发，上传一份内容是网页脚本、类型写成 PDF 的文件就能在页面的预览框里执行。

**Files:**
- Modify: `water-erp/apps/api/src/upload/file-content-policy.ts`（文件末尾追加一个常量、一个函数）
- Modify: `water-erp/apps/api/src/project-management/project-management.service.ts`（`getAttachmentFile` `:8492-8509`；`serveArchiveFile` 的响应头 `:6898-6899`）
- Modify: `water-erp/apps/api/src/project-management/project-management.controller.ts:581-592`
- Test: `water-erp/apps/api/src/upload/file-content-policy.spec.ts`、`water-erp/apps/api/src/project-management/project-management.service.spec.ts`、`water-erp/apps/api/src/project-management/project-management.controller.spec.ts`

**Interfaces:**
- Consumes: `detectMimeByMagic`（同文件，Task 3 已在服务里导入）。
- Produces:
  ```ts
  // upload/file-content-policy.ts
  export const INLINE_ATTACHMENT_MIME_TYPES: ReadonlySet<string>;   // application/pdf、image/png、image/jpeg、image/gif、image/webp
  export function isInlineAttachmentMime(mime: string): boolean;
  // project-management.service.ts —— 签名不变；mimeType 的含义变成「按文件头识别的结果，识别不出为 application/octet-stream」
  async getAttachmentFile(attachmentId: string): Promise<{ buffer: Buffer; mimeType: string; fileName: string }>;
  ```


- [ ] **Step 1: 写失败的测试** —— 三份 spec

`file-content-policy.spec.ts` 导入处补 `isInlineAttachmentMime`，末尾追加：

```ts
describe('isInlineAttachmentMime（审计第 2 处 N9-1）', () => {
  it('只认 PDF 与四种图片；Word、Excel、压缩包、网页脚本、未知类型都不内联', () => {
    for (const m of ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']) expect(isInlineAttachmentMime(m)).toBe(true);
    for (const m of ['text/html', 'application/zip', 'application/octet-stream', DOCX_MIME, XLSX_MIME, 'image/svg+xml', '']) expect(isInlineAttachmentMime(m)).toBe(false);
  });
});
```

`project-management.service.spec.ts`：把现有的「getAttachmentFile 本地 miss + MinIO 命中 → 物化后返回 buffer」（`:3293`）里的 `expect(result.mimeType).toBe('application/pdf');` 改成 `'application/octet-stream'`，上面加一行注释「类型改按内容识别：这段样本不是 PDF」。在 Task 5 的 `describe('归档路径清洗…')` 里追加一条：

```ts
  it('归档取件的响应恒带 X-Content-Type-Options: nosniff', async () => {
    await seedArchives();
    const { service, prisma } = makeService();
    useRealFs();
    prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

    const { headers } = await collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never));

    expect(headers).toContainEqual(['X-Content-Type-Options', 'nosniff']);
  });
```

文件末尾再追加：

```ts
describe('附件下载按内容识别（审计第 2 处：封 N9-1）', () => {
  const ATT_ROW = (mimeType: string) => ({ id: 'att-1', fileName: 'x.pdf', objectKey: 'project-management/100-x.pdf', mimeType });
  const localHit = (buffer: Buffer) => {
    (stat as jest.Mock).mockResolvedValue({ isFile: () => true });
    (readFile as jest.Mock).mockResolvedValue(buffer);
  };

  it('库里写的是 text/html、内容是 PDF → application/pdf', async () => {
    const { service, prisma } = makeService();
    localHit(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF'));
    prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('text/html'));

    await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/pdf' });
  });

  it('认不出内容 → application/octet-stream，不认库里的声明类型', async () => {
    const { service, prisma } = makeService();
    localHit(Buffer.from('<script>alert(1)</script>'));
    prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('application/pdf'));

    await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/octet-stream' });
  });

  it('空文件：不去读文件头，按 application/octet-stream 下发、长度 0', async () => {
    const { service, prisma } = makeService();
    localHit(Buffer.alloc(0));
    prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('application/pdf'));

    await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) });
  });
});
```

`project-management.controller.spec.ts` 第一个 `describe` 里追加一条：

```ts
  it('附件下载：PDF 与图片内联，其余按附件下发且类型统一为 octet-stream；恒带 nosniff', async () => {
    const getAttachmentFile = jest.fn();
    const controller = new ProjectManagementController({ getAttachmentFile } as never, { stampFor: jest.fn() } as never, {} as never, {} as never, {} as never, {} as never);
    const PDF = Buffer.from('%PDF-1.7\n');
    const cases: Array<[string, string, string, string]> = [
      // [服务给的类型, 响应 Content-Type, Content-Disposition 的方式, 文件名]
      ['application/pdf', 'application/pdf', 'inline', '采购文件.pdf'],
      ['image/png', 'image/png', 'inline', '截图.png'],
      ['application/zip', 'application/octet-stream', 'attachment', '附件.zip'],
      ['application/octet-stream', 'application/octet-stream', 'attachment', '说明.txt'],
    ];

    for (const [serviceMime, contentType, disposition, fileName] of cases) {
      const res = { setHeader: jest.fn(), send: jest.fn() };
      getAttachmentFile.mockResolvedValue({ buffer: PDF, mimeType: serviceMime, fileName });

      await controller.serveAttachmentFile('pm-1', `att-${serviceMime}`, res as never);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', contentType);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `${disposition}; filename="${encodeURIComponent(fileName)}"`);
      expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(res.send).toHaveBeenCalledWith(PDF);
    }
  });
```

- [ ] **Step 2: 跑测试确认失败**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest file-content-policy -t 'isInlineAttachmentMime' --transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default
cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest project-management -t '内容识别|nosniff|本地 miss \+ MinIO 命中'
```
Expected: FAIL——`isInlineAttachmentMime` 报 not a function；服务三条报类型还是库里的 `application/pdf`；改过的那条存量用例与归档 nosniff 那条红；控制器那条报缺 `X-Content-Type-Options` 头、压缩包那条的类型是 `application/zip`。

- [ ] **Step 3: 实现**

- `file-content-policy.ts` 末尾：常量与 `isInlineAttachmentMime`（注释写明「只认按文件头识别出的结果」）。
- 服务 `getAttachmentFile`：返回前 `mimeType: detectMimeByMagic(buffer.subarray(0, 4096)) ?? 'application/octet-stream'`。
- 控制器 `serveAttachmentFile`：`const inline = isInlineAttachmentMime(data.mimeType);`，三个响应头改成 nosniff、`inline ? data.mimeType : 'application/octet-stream'`、`${inline ? 'inline' : 'attachment'}; filename="…"`（写法与第 5 处公告附件下载一致）。
- 服务 `serveArchiveFile`：设响应头之前加一行 `res.setHeader('X-Content-Type-Options', 'nosniff');`。类型仍按扩展名给。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api && ./node_modules/.bin/jest project-management file-content-policy`
Expected: PASS。

- [ ] **Step 5: 类型检查并提交**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 退出码 0。

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/upload/file-content-policy.ts water-erp/apps/api/src/upload/file-content-policy.spec.ts \
        water-erp/apps/api/src/project-management/project-management.service.ts \
        water-erp/apps/api/src/project-management/project-management.service.spec.ts \
        water-erp/apps/api/src/project-management/project-management.controller.ts \
        water-erp/apps/api/src/project-management/project-management.controller.spec.ts
git commit -m "fix(audit-b1): 第 2 处（六）——附件下载按内容识别类型，只对 PDF 与图片内联；附件下载与归档取件恒带 nosniff

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这六个文件。

---

### Task 7: 暂存附件的每日清理

设计的第 6 点：解析后没建项目的暂存行，连同两轨文件定期清掉。

**Files:**
- Create: `water-erp/apps/api/src/scheduler/staged-attachment-cleanup.service.ts`、`.spec.ts`
- Modify: `water-erp/apps/api/src/scheduler/scheduler.module.ts`（`providers` 数组加一项）
- Test: `water-erp/apps/api/src/scheduler/staged-attachment-cleanup.service.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `removeAttachmentFiles`（对白名单外的键自己不碰文件、吞掉存储错误）。
- Produces:
  ```ts
  // scheduler/staged-attachment-cleanup.service.ts
  export const STAGED_ATTACHMENT_TTL_MS = 7 * 24 * 3600 * 1000;
  @Injectable() export class StagedAttachmentCleanupService {
    constructor(private readonly prisma: PrismaService);
    @Cron('40 3 * * *', { timeZone: 'Asia/Shanghai' }) cronCleanup(): Promise<void>;   // 每日 03:40（北京时间）；03:40 这一刻没有别的任务
    cleanupOnce(now?: Date): Promise<{ removed: number; kept: number }>;
  }
  ```

- [ ] **Step 1: 写失败的测试** —— 新建 `staged-attachment-cleanup.service.spec.ts`

```ts
/**
 * 建项目暂存附件每日清理的单测（审计第 2 处）。
 * 看三件事：挑了谁（四个归属列、三个关系、七天）、先后顺序（先带条件删行、删掉了才删文件）、满批续批不空转。
 */
jest.mock('../common/attachment-object-store', () => ({ removeAttachmentFiles: jest.fn() }));

import { Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { removeAttachmentFiles } from '../common/attachment-object-store';
import { SchedulerModule } from './scheduler.module';
import { STAGED_ATTACHMENT_TTL_MS, StagedAttachmentCleanupService } from './staged-attachment-cleanup.service';

const removeFiles = removeAttachmentFiles as jest.Mock;
const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-02T03:40:00');
type Row = {
  id: string; objectKey: string; createdAt: Date;
  projectManagementItemId: string | null; projectManagementStageId: string | null; projectId: string | null; procurementRoundId: string | null;
  versions: unknown[]; archiveMeta: unknown; officialTenderStages: unknown[];
};
const row = (over: Partial<Row> = {}): Row => ({
  id: 'a', objectKey: 'project-management/1-a.pdf', createdAt: new Date(NOW.getTime() - 8 * DAY),
  projectManagementItemId: null, projectManagementStageId: null, projectId: null, procurementRoundId: null,
  versions: [], archiveMeta: null, officialTenderStages: [], ...over,
});

/** 假库：where、orderBy、take 都照做——「先限量后过滤」这类取数缺陷只有 take 说了算的假库才测得出来。
 *  claimAt：模拟「取到候选之后、删行之前，这个行被建项目认领了」 */
function mkHarness(initial: Row[], claimAt?: string) {
  const rows = [...initial];
  const deleted: string[] = [];
  const prisma = {
    attachment: {
      findMany: jest.fn().mockImplementation(async (args: any) => {
        const w = args.where;
        const hit = rows
          .filter((r) =>
            r.createdAt < w.createdAt.lt &&
            ['projectManagementItemId', 'projectManagementStageId', 'projectId', 'procurementRoundId'].every((k) => r[k] === null) &&
            r.versions.length === 0 && r.archiveMeta === null && r.officialTenderStages.length === 0)
          .sort((a, b) => +a.createdAt - +b.createdAt)
          .slice(0, args.take ?? rows.length);
        return hit.map(({ id, objectKey }) => ({ id, objectKey }));
      }),
      // 条件删行：归属两列在库里再成立一次才删得到
      deleteMany: jest.fn().mockImplementation(async (args: any) => {
        if (claimAt) {
          const i = rows.findIndex((r) => r.id === claimAt);
          if (i >= 0) rows[i] = { ...rows[i], projectManagementItemId: 'pm-1', projectManagementStageId: 'st-1' };
        }
        const i = rows.findIndex((r) => r.id === args.where.id && r.projectManagementItemId === null && r.projectManagementStageId === null);
        if (i < 0) return { count: 0 };
        rows.splice(i, 1);
        deleted.push(args.where.id);
        return { count: 1 };
      }),
    },
  };
  const service = new StagedAttachmentCleanupService(prisma as never);
  return { service, prisma, rows, deleted };
}

beforeEach(() => {
  removeFiles.mockReset();
  removeFiles.mockResolvedValue(undefined);
});

describe('挑谁', () => {
  it('超过 7 天仍未挂项目的暂存行：删除', async () => {
    const { service } = mkHarness([
      row({ id: 'old', objectKey: 'project-management/1-old.pdf' }),
      row({ id: 'older', objectKey: 'project-management/1-older.pdf', createdAt: new Date(NOW.getTime() - 30 * DAY) }),
    ]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 2, kept: 0 });
    expect(removeFiles.mock.calls.map((c) => c[0]).sort()).toEqual(['project-management/1-old.pdf', 'project-management/1-older.pdf']);
  });

  it('没满 7 天的不删（差一毫秒也不删）', async () => {
    const { service, prisma } = mkHarness([row({ id: 'fresh', createdAt: new Date(NOW.getTime() - STAGED_ATTACHMENT_TTL_MS + 1) })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 0 });
    expect(prisma.attachment.deleteMany).not.toHaveBeenCalled();
    expect(removeFiles).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Row>]>([
    ['挂了项目', { projectManagementItemId: 'pm-1' }],
    ['只挂了阶段', { projectManagementStageId: 'st-1' }],
    ['挂了旧的 projectId', { projectId: 'p-1' }],
    ['挂了采购轮次', { procurementRoundId: 'round-1' }],
    ['有修订版本', { versions: [{ id: 'v1' }] }],
    ['有归档元数据', { archiveMeta: { id: 'm1' } }],
    ['被标成正式盖章版', { officialTenderStages: [{ id: 'st-1' }] }],
  ])('%s 的行不算暂存行', async (_label, over) => {
    const { service, prisma } = mkHarness([row({ id: 'keep', ...over })]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.deleteMany).not.toHaveBeenCalled();
    expect(removeFiles).not.toHaveBeenCalled();
  });

  it('查候选的条件：创建时间早于七天前、按创建时间升序、每批 200', async () => {
    const { service, prisma } = mkHarness([]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.findMany).toHaveBeenCalledWith({
      where: {
        createdAt: { lt: new Date(NOW.getTime() - STAGED_ATTACHMENT_TTL_MS) },
        projectManagementItemId: null, projectManagementStageId: null, projectId: null, procurementRoundId: null,
        versions: { none: {} }, archiveMeta: { is: null }, officialTenderStages: { none: {} },
      },
      select: { id: true, objectKey: true },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  });
});

describe('顺序与容错', () => {
  it('先带条件删行、删掉了才删文件', async () => {
    const { service, prisma, deleted } = mkHarness([row({ id: 'old-1' })]);

    await service.cleanupOnce(NOW);

    expect(prisma.attachment.deleteMany).toHaveBeenCalledWith({ where: { id: 'old-1', projectManagementItemId: null, projectManagementStageId: null } });
    expect(deleted).toEqual(['old-1']);
    expect(prisma.attachment.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(removeFiles.mock.invocationCallOrder[0]);
  });

  it('删行与认领撞车：删 0 行时文件不动（项目已经用上了它）', async () => {
    const { service, rows } = mkHarness([row({ id: 'raced' })], 'raced');

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 1 });
    expect(removeFiles).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].projectManagementItemId).toBe('pm-1');
  });

  it('键不在白名单的行：行照删，文件交 removeAttachmentFiles（它对这类键不碰文件）', async () => {
    const { service } = mkHarness([row({ id: 'bad', objectKey: 'knowledge/x' })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 1, kept: 0 });
    expect(removeFiles).toHaveBeenCalledWith('knowledge/x');
  });

  it('删文件出错不影响结果（行已删掉，不重试、不抛）', async () => {
    removeFiles.mockRejectedValue(new Error('boom'));
    const { service } = mkHarness([row({ id: 'old-1' })]);

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 1, kept: 0 });
  });

  it('满一批就接着清下一批，直到没有候选', async () => {
    const many = Array.from({ length: 450 }, (_, i) => row({ id: `old-${i}`, objectKey: `project-management/${i}.pdf` }));
    const { service, prisma } = mkHarness(many);

    await expect(service.cleanupOnce(NOW)).resolves.toMatchObject({ removed: 450 });
    // 200、200、50，再一次取到空候选才结束
    expect(prisma.attachment.findMany).toHaveBeenCalledTimes(4);
  });

  it('无进展守卫：一整批一行都没删掉就停，不死循环', async () => {
    const { service, prisma } = mkHarness(Array.from({ length: 3 }, (_, i) => row({ id: `raced-${i}` })));
    prisma.attachment.deleteMany.mockResolvedValue({ count: 0 }); // 三行都在删行之前被认领了

    await expect(service.cleanupOnce(NOW)).resolves.toEqual({ removed: 0, kept: 3 });
    expect(prisma.attachment.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('定时壳与装配', () => {
  it('cronCleanup：清理抛错时只记一条错误日志，不向外抛', async () => {
    const { service } = mkHarness([]);
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(service, 'cleanupOnce').mockRejectedValue(new Error('db down'));

    await expect(service.cronCleanup()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('StagedAttachmentCleanupService 登记在 SchedulerModule 的 providers 里', () => {
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, SchedulerModule);
    expect(providers).toContain(StagedAttachmentCleanupService);
  });
});
```


- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest staged-attachment-cleanup`
Expected: FAIL——报找不到模块 `./staged-attachment-cleanup.service`。

- [ ] **Step 3: 实现服务并登记**

`StagedAttachmentCleanupService.cleanupOnce(now = new Date())`：

1. `cutoff = now - STAGED_ATTACHMENT_TTL_MS`；循环取候选，`findMany` 的实参就是上面用例里那一份（四个归属列为空、三个关系为空、`createdAt` 早于 `cutoff`、按创建时间升序、每批 200）。
2. 候选为空就结束。逐条 `prisma.attachment.deleteMany({ where: { id, projectManagementItemId: null, projectManagementStageId: null } })`；`count !== 1` 记一次「保留」并跳过（刚被建项目认领）；删掉了才 `await removeAttachmentFiles(objectKey).catch(() => undefined)`——真实的 `removeAttachmentFiles` 自己吞存储错误，这里再包一层是因为「行已经删了，文件删不掉也不重试、不抛」（用例里把它桩成会抛的），记一次「删除」。
3. 这一批一条都没删掉就结束（无进展守卫）；否则回到第 1 步。
4. 有删有留时打一条 `logger.log`（两个数）；返回 `{ removed, kept }`。

`cronCleanup` 调 `cleanupOnce()`，失败只 `logger.error`。装饰器写成 `@Cron('40 3 * * *', { timeZone: 'Asia/Shanghai' })`：生产容器没有设时区，不显式指定的话「03:40」是容器时区的 03:40（差八个小时，清理性任务落在白天）；国资监管每日 02:00 的任务已经这么写了，照它。`scheduler.module.ts` 的 `providers` 加上 `StagedAttachmentCleanupService`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest scheduler`
Expected: PASS（新文件 18 条 + 存量）。

- [ ] **Step 5: 类型检查并提交**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: 退出码 0（单测全绿不等于能启动：这里只加了一个 provider，启动冒烟在合回前的全量闸里做）。

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/scheduler/staged-attachment-cleanup.service.ts \
        water-erp/apps/api/src/scheduler/staged-attachment-cleanup.service.spec.ts \
        water-erp/apps/api/src/scheduler/scheduler.module.ts
git commit -m "fix(audit-b1): 第 2 处（七）——建项目暂存附件的每日清理：满 7 天未挂项目的连行带文件清掉，先删行后删文件

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这三个文件。

---

### Task 8: e2e——在真实链路上把验收项各验一遍

前面的任务都是对着桩测的。这里起一个真实的应用，对着隔离环境把设计里的验收项逐条走一遍：解析入口登记、三种键的旧形状被拒、别人的暂存 id 被拒、本人认领成功、三种键的存量行读不出删得掉、归档落在归档根内、按原标题命名的存量归档目录仍能取件、清理任务。本用例**会真实建项目、归档其中两个**，并往运行目录的 `uploads/` 与上一级写文件（收尾清掉），只能在隔离 e2e 环境跑。

**Files:**
- Create: `water-erp/apps/api/test/project-management-attachment-registration.e2e-spec.ts`
- Create（仓库外，一次性）: `/tmp/e2e-harness/ns-wt.sh`（现在还在；不在了按 Task 8 Step 2 重建）

**Interfaces:**
- Consumes: Task 1–7 的全部改动；`StagedAttachmentCleanupService.cleanupOnce`；`minioClient`/`MINIO_BUCKET`/`ensureBucket`（`src/upload/minio.client.ts`）；`SasacService`（只为了等它的后台自动发布跑完）。
- Produces: 无（纯验证）。

- [ ] **Step 1: 确认共享栈空闲，从空库重建**

先看有没有别的会话在用（有就等，或者按记忆 `local-e2e-isolated-harness-seed-gotchas` 的「私有隔离栈」一节自建一套——本用例的护栏认私有库名 `water_erp_e2e_<后缀>`）：

```bash
pgrep -af 'jest-e2e.json|e2e-harness/(run|rebuild|fresh)\.sh' | /usr/bin/grep -v pgrep
docker exec water-erp-postgres psql -U water_erp -d water_erp_e2e -Atc "select count(*) from pg_stat_activity where datname='water_erp_e2e' and pid<>pg_backend_pid()"
```
Expected: 第一条无输出，第二条是 `0`。两条都要看——别的会话两轮之间的空档里连接数也是 0。然后重建：

Run: `bash /tmp/e2e-harness/rebuild.sh`
Expected: 末行 `fresh: seeded (exit=0) …`

`rebuild.sh` 与 `fresh.sh` 写死了主工作区路径：库结构、迁移、种子都取自主工作区当前的文件（本计划不改 schema 与种子，所以够用）。主工作区里有别人未提交的 `schema.prisma` 改动时，重建出来的库可能与本分支用的 Prisma 客户端对不上——成片报「列不存在」先想到这一层。

- [ ] **Step 2: 确认 worktree 版的隔离包装脚本在**

Run: `sed -n '1,8p' /tmp/e2e-harness/ns-wt.sh`
Expected: 开头是「隔离 e2e（worktree 版）…用法：`WT_API=<worktree>/water-erp/apps/api bash ns-wt.sh <命令…>`」。它在同一个私有挂载命名空间里盖掉两份 `apps/api/.env`——worktree 自己的与主工作区的（生成的 Prisma 客户端经 `node_modules` 链接读的是主工作区那份），不盖就会连到开发库。脚本不在了，照这段说明重写：用 `unshare --mount --propagation private`，把 `/tmp/e2e-harness/env.e2e` 分别 bind 到上面两份 `.env` 的位置，再 `cd "$WT_API"` 执行命令（细节与坑见记忆 `parallel-wip-isolated-worktree` 第 12 条）。

- [ ] **Step 3: 写 e2e** —— 新建 `apps/api/test/project-management-attachment-registration.e2e-spec.ts`

```ts
/**
 * 建项目附件只认记录 id（2026-12-02 审计第 2 处：封 N3-1、N3-2、N3-3、N3-4、N5-1、N5-2、N5-3、N9-1、N15-1）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实建项目、归档其中两个，并往运行目录的 uploads/ 下及其上一层写文件（收尾清掉）。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { access, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SasacService } from '../src/sasac/sasac.service';
import { StagedAttachmentCleanupService } from '../src/scheduler/staged-attachment-cleanup.service';
import { ensureBucket, minioClient, MINIO_BUCKET } from '../src/upload/minio.client';

const MARK = `E2E建项附件${Date.now()}-`;
const HDR = (cookie: string[]) => ({ Cookie: cookie, 'X-Portal': 'web' });
/** 解析入口收的文本：超过 50 字，取文就不会落到识别服务那条兜底上去 */
const TEXT = (s: string) => Buffer.from(`${MARK}${s}。${'用于验收的填充文字。'.repeat(8)}`);
const base = (title: string, extra: Record<string, unknown> = {}) => ({
  requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: title,
  procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行采购',
  budgetAmount: 1, isAnnualBudget: false, projectReason: '审计第 2 处验收', supplierRequirements: '无',
  hasProcurementDemand: false, ...extra,
});
const exists = (p: string) => access(p).then(() => true, () => false);
const sortedKeys = (row: Record<string, unknown>) => Object.keys(row).sort();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const monthDirOf = (archivedAt: Date) =>
  resolve(process.cwd(), 'uploads/archive', `${archivedAt.getFullYear()}年${String(archivedAt.getMonth() + 1).padStart(2, '0')}月`);

/**
 * 发布与建项类护栏：只能在隔离 e2e 库上跑。必须在启动 AppModule 之前判——应用一启动，定时任务等就已经对着 .env 指向的库跑起来了
 *  （样板：announcement-attachment-public.e2e-spec.ts）。CI 在一次性容器库上跑，库名与开发实时库同名，靠 CI 标记放行。
 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(`本用例会真实建项目并归档，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`);
    }
  } finally {
    await probe.$disconnect();
  }
}

async function loginAs(app: INestApplication, username: string, password: string, portal: string): Promise<string[]> {
  const res = await request(app.getHttpServer()).post('/api/auth/login').set('X-Portal', portal).send({ username, password });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  return Array.isArray(cookie) ? cookie : cookie ? [cookie] : [];
}

function subjectOf(cookie: string[], name: string): string {
  const token = (cookie.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0].slice(name.length + 1);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

describe('建项目附件只认记录 id (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let leaderCookie: string[];
  let staffId: string;
  let probe: string;
  let startedAt: number;
  /** 修复前可能落进库的三种键：绝对路径、上跳到探针、别的模块的前缀 */
  let evilKeys: string[];
  let stagedInitiationId: string;
  let stagedDemandId: string;
  let ownProjectId: string;
  /** 收尾要清的东西 */
  const attachmentIds: string[] = [];
  const objectKeys: string[] = [];
  const dirsToRemove: string[] = [];

  /** 走一次解析入口，拿到登记后的附件 */
  const extract = (content: Buffer, filename: string, contentType = 'text/plain') =>
    request(app.getHttpServer()).post('/api/project-management/extract-initiation')
      .set(HDR(staffCookie)).attach('file', content, { filename, contentType }).expect(201);

  /** 记下一条暂存行的本地键，收尾清文件 */
  const track = async (attachmentId: string) => {
    attachmentIds.push(attachmentId);
    objectKeys.push((await prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } })).objectKey);
  };

  /** 归档是后台生成的：等说明文件写出来、归档钩子落库（最多 20 秒），返回归档后的项目行 */
  const waitArchived = async (projectId: string, cleanTitle: string) => {
    for (let i = 0; i < 40; i++) {
      const item = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: projectId } });
      if (item.archiveHook && (await exists(join(monthDirOf(item.archivedAt!), cleanTitle, '项目归档说明.txt')))) return item;
      await sleep(500);
    }
    throw new Error(`归档目录 20 秒内没有就绪：${projectId}`);
  };

  /** 归档后的自动发布在后台跑（进程内串行）。关应用前等它跑完，否则它在应用关闭后还在查库，报一串连接错误 */
  const drainAutoPublish = async () => {
    const chain = (app.get(SasacService) as unknown as { autoPublishChain: Promise<unknown> }).autoPublishChain;
    await Promise.race([chain, sleep(30000)]).catch(() => undefined);
  };

  /** 红绿对照时旧代码只落文件、不建行，这些文件没人认领。落盘名以时间戳开头，按它扫掉本轮写下的
   *  （e2e 是单进程串行跑的，运行目录的 uploads/ 里只有本用例往 project-management/ 下写过东西） */
  const sweepOrphans = async () => {
    const since = String(startedAt - 5000);
    const isFromThisRun = (name: string) => /^\d+-/.test(name) && name.slice(0, name.indexOf('-')) >= since;
    const dir = resolve(process.cwd(), 'uploads/project-management');
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (isFromThisRun(name)) await rm(join(dir, name), { force: true }).catch(() => {});
    }
    const objects: string[] = [];
    await new Promise<void>((done) => {
      const stream = minioClient.listObjectsV2(MINIO_BUCKET, 'project-management/', true);
      stream.on('data', (o: { name: string }) => objects.push(o.name));
      stream.on('end', () => done());
      stream.on('error', () => done());
    });
    for (const name of objects) {
      if (isFromThisRun(name.split('/').pop() ?? '')) await minioClient.removeObject(MINIO_BUCKET, name).catch(() => {});
    }
  };

  beforeAll(async () => {
    startedAt = Date.now();
    await assertWillConnectToE2eDatabase();
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    await ensureBucket();
    staffCookie = await loginAs(app, 'Swhi-CGZX-05', 'Swhi-CGZX-05@2026', 'web');
    leaderCookie = await loginAs(app, 'Swhi-CGZX-01', 'Swhi-CGZX-01@2026', 'web');
    staffId = subjectOf(staffCookie, 'token_web');
    // 探针放在运行目录下（uploads/ 的上一层）
    probe = resolve(process.cwd(), `e2e-probe-${Date.now()}.txt`);
    await writeFile(probe, 'PROBE');
    evilKeys = ['/proc/self/environ', `../${basename(probe)}`, 'knowledge/x'];
    // 上一轮中途断掉可能留下这些键的行（键唯一，留着会让本用例建不了行）
    await prisma.attachment.deleteMany({ where: { objectKey: { in: evilKeys } } });
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await drainAutoPublish();
      const items = await prisma.projectManagementItem.findMany({ where: { title: { contains: MARK } }, select: { id: true } }).catch(() => []);
      const ids = items.map((i) => i.id);
      // 附件行到项目的外键不级联：先删挂在项目上的附件行，再删项目（阶段随之删）与归档时建的台账项目（轮次随之删）
      if (ids.length > 0) await prisma.attachment.deleteMany({ where: { projectManagementItemId: { in: ids } } }).catch(() => {});
      await prisma.attachment.deleteMany({ where: { id: { in: attachmentIds } } }).catch(() => {});
      await prisma.attachment.deleteMany({ where: { objectKey: { in: evilKeys } } }).catch(() => {});
      if (ids.length > 0) await prisma.projectManagementItem.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
      await prisma.project.deleteMany({ where: { name: { contains: MARK } } }).catch(() => {});
      for (const key of objectKeys) {
        await rm(resolve(process.cwd(), 'uploads', key), { force: true }).catch(() => {});
        await minioClient.removeObject(MINIO_BUCKET, key).catch(() => {});
      }
      for (const dir of dirsToRemove) await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(probe, { force: true }).catch(() => {});
      await sweepOrphans();
    } finally {
      if (app) await app.close();
    }
  });

  it('① 两个解析入口：返回的附件只有记录 id 与展示字段；库里是不挂项目、不挂阶段、上传人是本人的暂存行，文件在本地', async () => {
    const a = await extract(TEXT('立项'), 'e2e-initiation.txt');
    expect(sortedKeys(a.body.attachment)).toEqual(['fileName', 'fileSize', 'id', 'mimeType']);
    const b = await request(app.getHttpServer()).post('/api/project-management/extract-demand').set(HDR(staffCookie))
      .attach('file', TEXT('需求'), { filename: 'e2e-demand.txt', contentType: 'text/plain' }).expect(201);
    expect(sortedKeys(b.body.attachment)).toEqual(['fileName', 'fileSize', 'id', 'mimeType']);

    for (const att of [a.body.attachment, b.body.attachment]) {
      const row = await prisma.attachment.findUniqueOrThrow({ where: { id: att.id } });
      expect(row).toMatchObject({
        projectManagementItemId: null, projectManagementStageId: null,
        attachmentType: 'SUPPORTING_MATERIAL', uploadedById: staffId, fileSize: att.fileSize,
      });
      expect(row.objectKey).toMatch(/^project-management\/\d+-(initiation|demand)-/);
      expect(await readFile(resolve(process.cwd(), 'uploads', row.objectKey), 'utf8')).toContain(MARK);
      await track(row.id);
    }
    stagedInitiationId = a.body.attachment.id;
    stagedDemandId = b.body.attachment.id;
  });

  it('② 旧形状（带存储键等五个字段）：三种键全部 400，不建项目', async () => {
    for (const key of ['/proc/self/environ', '../e2e-probe.txt', 'knowledge/x']) {
      const res = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie)).send(base(`${MARK}旧形状`, {
        initiationAttachments: [{ fileName: 'x.txt', objectKey: key, mimeType: 'text/plain', fileSize: 5, uploadedById: staffId }],
      }));

      expect(res.status).toBe(400);
    }
    expect(await prisma.projectManagementItem.count({ where: { title: `${MARK}旧形状` } })).toBe(0);
  });

  it('③ 别人的暂存 id → 400 ATTACHMENT_NOT_CLAIMABLE，不建项目，暂存行仍未挂', async () => {
    const res = await request(app.getHttpServer()).post('/api/project-management').set(HDR(leaderCookie))
      .send(base(`${MARK}别人的`, { initiationAttachments: [{ attachmentId: stagedInitiationId }] }));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ATTACHMENT_NOT_CLAIMABLE');
    expect(await prisma.projectManagementItem.count({ where: { title: `${MARK}别人的` } })).toBe(0);
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: stagedInitiationId } })).projectManagementItemId).toBeNull();
  });

  it('④ 本人的暂存 id → 201；行挂到新项目的需求与立项两个阶段；库里类型是网页脚本的附件，下载时不内联、带 nosniff', async () => {
    const SCRIPT = '<script>alert(1)</script>'.repeat(4);
    const htmlish = await extract(Buffer.from(SCRIPT), 'e2e-note.txt', 'text/html');
    await track(htmlish.body.attachment.id);
    // 认不出内容的文本，登记时取声明类型
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: htmlish.body.attachment.id } })).mimeType).toBe('text/html');

    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie)).send(base(`${MARK}本人`, {
      hasProcurementDemand: true,
      demandAttachments: [{ attachmentId: stagedDemandId }],
      initiationAttachments: [{ attachmentId: stagedInitiationId }, { attachmentId: htmlish.body.attachment.id }],
    })).expect(201);
    ownProjectId = created.body.id;

    const linked = await prisma.attachment.findMany({
      where: { id: { in: [stagedDemandId, stagedInitiationId, htmlish.body.attachment.id] } },
      include: { projectManagementStage: { select: { stageKey: true } } },
    });
    expect(linked.map((a) => a.projectManagementStage?.stageKey).sort()).toEqual(['INITIATION', 'INITIATION', 'PROCUREMENT_DEMAND']);
    expect(linked.every((a) => a.projectManagementItemId === ownProjectId)).toBe(true);

    const download = await request(app.getHttpServer())
      .get(`/api/project-management/${ownProjectId}/attachment-file/${htmlish.body.attachment.id}`).set(HDR(staffCookie)).expect(200);
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['content-type']).toBe('application/octet-stream');
    expect(download.headers['content-disposition']).toMatch(/^attachment;/);
    expect(download.text).toBe(SCRIPT);
  });

  it('⑤ 修复前落进来的三种键的行：读 → 400 INVALID_OBJECT_KEY；删 → 行没了；探针原样', async () => {
    const stage = await prisma.projectManagementStage.findFirstOrThrow({ where: { projectManagementItemId: ownProjectId, stageKey: 'INITIATION' } });
    for (const key of evilKeys) {
      const evil = await prisma.attachment.create({ data: {
        attachmentType: 'SUPPORTING_MATERIAL', fileName: 'x.txt', objectKey: key,
        mimeType: 'text/plain', fileSize: 5, uploadedById: staffId, projectManagementItemId: ownProjectId, projectManagementStageId: stage.id,
      } });

      const read = await request(app.getHttpServer()).get(`/api/project-management/${ownProjectId}/attachment-file/${evil.id}`).set(HDR(staffCookie));
      expect(read.status).toBe(400);
      expect(read.body.code).toBe('INVALID_OBJECT_KEY');

      await request(app.getHttpServer()).delete(`/api/project-management/${ownProjectId}/attachments/${evil.id}`).set(HDR(staffCookie)).expect(200);
      expect(await prisma.attachment.count({ where: { id: evil.id } })).toBe(0);
    }
    expect(await readFile(probe, 'utf8')).toBe('PROBE');
  });

  it('⑥ 归档：标题 ../../探针、附件名 a/../../b → 目录与文件都落在当月归档目录之内；取件按归档钩子拿得到件、带 nosniff', async () => {
    const plain = (await extract(Buffer.from('ARCHIVE-FILE'), 'e2e-archive.txt')).body.attachment;
    const tricky = (await extract(Buffer.from('TRICKY-FILE'), 'e2e-tricky.txt')).body.attachment;
    await track(plain.id);
    await track(tricky.id);
    // 修复前建项目时文件名是客户端报的，存量行里可能带着路径
    await prisma.attachment.update({ where: { id: tricky.id }, data: { fileName: 'a/../../b.txt' } });

    const cleanTitle = `${MARK}归档探针`;
    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie))
      .send(base(`../../${cleanTitle}`, { initiationAttachments: [{ attachmentId: plain.id }, { attachmentId: tricky.id }] })).expect(201);
    await request(app.getHttpServer()).post(`/api/project-management/${created.body.id}/complete`).set(HDR(staffCookie))
      .send({ confirmedCompleted: true, allowIncomplete: true }).expect(201);

    // 先把可能落目录的两个位置记下来等收尾，再等后台归档（红绿对照时旧代码落在第二个位置）
    const archived = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: created.body.id } });
    const monthDir = monthDirOf(archived.archivedAt!);
    const stray = resolve(process.cwd(), 'uploads', cleanTitle); // 修复前的目录：当月目录/../../探针
    dirsToRemove.push(join(monthDir, cleanTitle), stray);
    const item = await waitArchived(created.body.id, cleanTitle);
    expect(await exists(stray)).toBe(false);

    const roundId = item.archivedProcurementRoundId!;
    const detail = await request(app.getHttpServer()).get(`/api/project-management/archive/${roundId}`).set(HDR(staffCookie)).expect(200);
    expect(detail.body.archiveDir).toBe(join(monthDir, cleanTitle));
    const initiation = detail.body.stages.find((s: { stageKey: string }) => s.stageKey === 'INITIATION');
    expect(initiation.attachments.map((a: { filePath: string }) => basename(a.filePath)).sort()).toEqual(['b.txt', 'e2e-archive.txt']);
    for (const a of initiation.attachments) expect(await exists(a.filePath)).toBe(true);

    const index = initiation.attachments.findIndex((a: { fileName: string }) => a.fileName === 'e2e-archive.txt');
    const file = await request(app.getHttpServer())
      .get(`/api/project-management/archive-file/${roundId}/INITIATION/${index}?round=1`).set(HDR(staffCookie)).expect(200);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(file.text).toBe('ARCHIVE-FILE');
  });

  it('⑦ 按原标题命名的存量归档目录（标题带尾空格）仍能取到件', async () => {
    const att = (await extract(Buffer.from('LEGACY-FILE'), 'e2e-legacy.txt')).body.attachment;
    await track(att.id);
    const legacyTitle = `${MARK}存量目录 `;
    const cleanTitle = legacyTitle.trimEnd();
    const created = await request(app.getHttpServer()).post('/api/project-management').set(HDR(staffCookie))
      .send(base(legacyTitle, { initiationAttachments: [{ attachmentId: att.id }] })).expect(201);
    await request(app.getHttpServer()).post(`/api/project-management/${created.body.id}/complete`).set(HDR(staffCookie))
      .send({ confirmedCompleted: true, allowIncomplete: true }).expect(201);

    const archived = await prisma.projectManagementItem.findUniqueOrThrow({ where: { id: created.body.id } });
    const monthDir = monthDirOf(archived.archivedAt!);
    const legacyDir = join(monthDir, legacyTitle);
    dirsToRemove.push(join(monthDir, cleanTitle), legacyDir); // 旧代码直接落在第二个位置
    const item = await waitArchived(created.body.id, cleanTitle);
    // 改回修复前的样子：目录按原标题（带尾空格）命名
    await rename(join(monthDir, cleanTitle), legacyDir);

    const roundId = item.archivedProcurementRoundId!;
    const detail = await request(app.getHttpServer()).get(`/api/project-management/archive/${roundId}`).set(HDR(staffCookie)).expect(200);
    expect(detail.body.archiveDir).toBe(legacyDir);
    const file = await request(app.getHttpServer())
      .get(`/api/project-management/archive-file/${roundId}/INITIATION/0?round=1`).set(HDR(staffCookie)).expect(200);
    expect(file.text).toBe('LEGACY-FILE');
  });

  it('⑧ 暂存附件清理：满 7 天的连行带文件删掉，没满的不动', async () => {
    const old = (await extract(Buffer.from('OLD'), 'e2e-old.txt')).body.attachment;
    const fresh = (await extract(Buffer.from('FRESH'), 'e2e-fresh.txt')).body.attachment;
    await track(old.id);
    await track(fresh.id);
    const oldKey = objectKeys[objectKeys.length - 2];
    await prisma.attachment.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } });

    await app.get(StagedAttachmentCleanupService).cleanupOnce();

    expect(await prisma.attachment.count({ where: { id: old.id } })).toBe(0);
    expect(await exists(resolve(process.cwd(), 'uploads', oldKey))).toBe(false);
    expect(await prisma.attachment.count({ where: { id: fresh.id } })).toBe(1);
  });
});
```

两点说明。本机与 CI 都没有归档备份目录（`NAS_PATH` 没设、`/home/swhi/nas_procurement` 不存在），归档只落本地；哪天跑 e2e 的机器有了这个目录，收尾要把同名目录从那里也删掉。「归档包条目名」这里验不到——导出要先过四性检测——由 Task 5 的单测与读源码用例守着。

- [ ] **Step 4: 跑本套件**

Run:
```bash
WT_API=/home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api bash /tmp/e2e-harness/ns-wt.sh \
  ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit test/project-management-attachment-registration.e2e-spec.ts
```
Expected: PASS（8 条，半分钟上下）。实现已在 Task 1–7 完成，这一步应当直接是绿的——它红说明前面的单测没盖住真实链路上的某个差别，回去查，不要改用例去迁就。本套件自己收尾（行、项目、本地文件、副本、归档目录、探针都清）。跑完看两处：`git -C <仓库> status --short` 里不该多出受跟踪的改动；`<仓库>/water-erp/apps/api/uploads/` 下不该剩 `project-management/` 里的文件和 `archive/` 里带 `E2E建项附件` 的目录（整个目录被忽略，`status` 看不到，要 `ls` 看）。

- [ ] **Step 5: 红绿对照——确认这套用例真能抓住修复前的问题**

把本分支改过的七个已有文件临时换回基点版本，再跑一遍（上一轮若是中途被打断、库里留了东西，先 `bash /tmp/e2e-harness/fresh.sh`）：

```bash
cd <仓库>
BASE=<Task 0 记下的基点提交>
git checkout "$BASE" -- water-erp/apps/api/src/common/attachment-key.util.ts \
  water-erp/apps/api/src/common/attachment-object-store.ts \
  water-erp/apps/api/src/project-management/project-management.service.ts \
  water-erp/apps/api/src/project-management/project-management.controller.ts \
  water-erp/apps/api/src/project-management/dto/create-project-from-initiation.dto.ts \
  water-erp/apps/api/src/archive/archive-export.service.ts \
  water-erp/apps/api/src/scheduler/scheduler.module.ts
```
Run: （同 Step 4 的命令）
Expected: FAIL——8 条全红，每条都应当红在断言上（不是编译错或 500）。① 报返回里多出 `objectKey`；② 报「expected 400, got 201」；③④ 红在状态码或业务码的断言上（旧接口把 `{ attachmentId }` 当成附件往库里写，缺必填的列——它给的状态码是多少都算红，只要不是「400 且业务码是 `ATTACHMENT_NOT_CLAIMABLE`」）；⑤ 接不上（④ 没有建成项目），红在找不到项目；⑥⑦ 报「归档目录 20 秒内没有就绪」（旧代码把目录落到了别的位置）；⑧ 报取不到 `StagedAttachmentCleanupService`。有两点旧代码下验不到、由单测证明，不要当成用例写坏了：⑤ 走不到「删」那一步（**真正会删掉探针的路径**由 Task 1、Task 2 的用例证明）；⑥ 的 `a/../../b` 文件名同理（Task 5 第一条）。这一轮旧代码会往 `uploads/` 下和运行目录里落文件、往库里建带三种键的行，收尾钩子都按时间戳和项目标题扫掉；跑完按 Step 4 的两处再核一遍。

恢复并确认工作区干净：
```bash
git checkout HEAD -- water-erp/apps/api/src
git status --short
```
Expected: 已跟踪文件没有残留改动；未跟踪的只有三行 `node_modules` 链接，加上 Step 6 才提交的 e2e 用例文件（共四行）。然后按 Step 4 再跑一遍，确认恢复全绿。

- [ ] **Step 6: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/test/project-management-attachment-registration.e2e-spec.ts
git commit -m "test(audit-b1): 第 2 处（八）——建项目附件只认记录 id 的 e2e：登记、旧形状被拒、认领、存量穿越键行、归档、清理

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这一个文件。

- [ ] **Step 7: 全量闸**

单套件绿不等于全量绿。在 `<仓库>` 里把 CI validate 与 e2e 两个作业的每一步都跑一遍（不经 pnpm）：

```bash
cd <仓库>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false
cd <仓库>/water-erp/apps/api && ./node_modules/.bin/eslint "src/**/*.ts" "test/**/*.ts"
cd <仓库>/water-erp && bash scripts/check-cgzxui-redcards.sh --ci && bash scripts/copy-lint.selftest.sh && bash scripts/copy-lint.sh --ci
cd <仓库>/water-erp/apps/api && TZ=UTC ./node_modules/.bin/jest
cd <仓库>/water-erp/apps/api && TZ=Asia/Shanghai ./node_modules/.bin/jest
cd <仓库>/water-erp/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false && ./node_modules/.bin/tsx --test "src/**/*.test.ts"
cd <仓库>/water-erp && node /tmp/push-verify/run-pkg-test.js packages/shared
cd <仓库>/water-erp/apps/api && ./node_modules/.bin/nest build
```
Expected: 全部退出码 0；两个时区的 API 单测失败数都不多于基线；工作台单测比基线多 4 条、失败 0。`run-pkg-test.js` 不在了就照它的做法（读该包 `package.json` 的 `scripts.test`，在包目录里执行）手工跑；本计划没动 `packages/`，这一步只是确认没带坏。`eslint` 报的问题只许修本分支改过的行。

然后是 e2e 全量、两个时区：

```bash
bash /tmp/e2e-harness/rebuild.sh
WT_API=<仓库>/water-erp/apps/api bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit
bash /tmp/e2e-harness/fresh.sh
WT_API=<仓库>/water-erp/apps/api TZ=UTC bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit
```
Expected: 两轮都全过，各比基点多 1 个套件、8 条（2026-12-02 的 main 是 29 个套件、273 条上下，会变）。成片报 `The column … does not exist in the current database`：先查主工作区有没有别人未提交的 `schema.prisma` 改动——共用的 Prisma 客户端被带偏了，不是本分支的问题；别在自己的工作区里跑 `prisma generate`。

---

### Task 9: 文档

**Files:**
- Modify: `CLAUDE.md`（仓库根；用脚本插入一段，单独提交）
- Modify: `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（3.2 节标题下加一行落地注记）

- [ ] **Step 1: 确认 CLAUDE.md 没有别人的未提交改动**

Run: `git -C <仓库> status --short -- CLAUDE.md; git -C /home/asus/桌面/ERP status --short -- CLAUDE.md`
Expected: 两处都没有输出。主工作区那一处有输出就先等——CLAUDE.md 是共享高危文件。

- [ ] **Step 2: 用脚本插入一段** —— 存成 `/tmp/b1c2-claudemd-para.md` 的正文：

> **建项目附件只认记录 id（2026-12-02，审计第 2 处）**：①解析入口 `extract-initiation`/`extract-demand` 落盘即建一条暂存 `Attachment` 行（项目/阶段为空，返回的 `attachment` 只有 `id/fileName/mimeType/fileSize`、不带存储键）；`POST /project-management` 的四个附件字段只收 `{ attachmentId }`（`createdById` 已删，创建人取登录人），事务内按「本人上传且未挂项目」认领，认不到 400 `ATTACHMENT_NOT_CLAIMABLE` 整体回滚——**新增建项目入口的附件必须走这条认领，不要再收 `objectKey`**。②落盘路径只出自 `common/attachment-key.util.ts` 的 `resolveLocalAttachmentPath`（键须是 `project-management/`、`tender-doc-versions/`、`uploads/` 三前缀之一且形态合规，违规 400 `INVALID_OBJECT_KEY`）——**凡由 `Attachment.objectKey` 得到本地路径的代码一律调它，不许再写 `resolve(process.cwd(),'uploads',…)`**（`project-management.service.spec.ts` 有读源码的用例守着）；对象存储写副本、删副本只对前两个前缀生效；删附件一律走 `removeAttachmentFiles`（白名单外的键不碰文件、行照删）。③归档目录名、归档文件名、归档包条目名过 `project-management/archive-name.util.ts` 清洗（限长 120、空回退项目编号）；归档取件按归档钩子定位目录（`locateArchiveProjectDir`），读侧兼容按原标题命名的存量目录。④`attachment-file` 与 `archive-file` 响应按内容识别类型、只对 PDF 与图片 inline、恒带 nosniff。⑤暂存行满 7 天由 `StagedAttachmentCleanupService`（每日 03:40 北京时间）先删行后删文件。上线前核对：附件键不在三前缀内的行数须为 0（语句见实施计划文末）。

```bash
cd <仓库>
python3 - <<'PY'
import pathlib
p = pathlib.Path('CLAUDE.md')
s = p.read_text()
anchor = '> **公告附件与公开投影（2026-11-30，审计第 5 处）**'
para = pathlib.Path('/tmp/b1c2-claudemd-para.md').read_text().rstrip('\n')
assert s.count(anchor) == 1, '锚点应恰好出现一次'
assert '建项目附件只认记录 id' not in s, '已经插过'
i = s.index(anchor)
j = s.index('\n', i)
p.write_text(s[:j] + '\n\n' + para + '\n' + s[j:])
PY
git diff --stat -- CLAUDE.md
git add CLAUDE.md
git commit -m "docs(claude-md): 审计第 2 处——建项目附件只认记录 id、落盘路径单一解析函数、归档名字清洗、暂存行清理的口径

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- CLAUDE.md
```

Expected: `diff --stat` 只有 CLAUDE.md 一个文件、新增 2 行（一段加一个空行）；这一次提交只含 `CLAUDE.md`。

- [ ] **Step 3: 设计文档 3.2 节加落地注记**

在 3.2 节开头「封 N3-1、N3-2、N5-1（P0）…」这一行下面加一行空行与一段引用（位置与写法同 3.5 节那段「后续裁定」；日期写合回 main 的那一天）：

> **2026-12-xx 已落地**（实施计划 `docs/superpowers/plans/2026-12-02-audit-batch1-02-project-attachments-server-registered.md`）。与设计的出入记在计划文末的表里，要点：纯规则放在 `attachment-key.util.ts`、存储模块只留薄包装；对象存储写删只认 `project-management/`、`tender-doc-versions/` 两个前缀；删除路径遇到不合规的键不碰文件、照常删行；读侧的原标题、原文件名只在落不出目录时才试；另收口了设计没点名的 `readAttachmentText` 对象存储回退。

```bash
cd <仓库> && git status --short
git add water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md
git commit -m "docs(audit-b1): 设计文档 3.2 节记下第 2 处的落地与出入

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: 提交只含这一个文件。

---

## 合回与收尾

1. **变基到最新 main**：`cd <仓库> && git rebase main`（冲突就解；别的会话很可能又动了 `project-management.service.ts`——那个文件平均每天都有提交）。变基后在**新基点上**重跑 Task 8 Step 7 的全部步骤，之前的绿不算数。
2. **合回**（等用户点头再做）：等主工作区干净（`git -C /home/asus/桌面/ERP status --short` 没有已跟踪文件的改动）→ `git -C /home/asus/桌面/ERP merge --ff-only fix/b1-cluster2`。主工作区一直不干净就停在分支上，向用户报告，不要想办法绕。
3. **页面走查（合回后在开发环境做）**：合回后 dev API 的 watch 会自动重编译重启——走查前确认 :4001 是合并之后起来的（进程启动时间晚于合并时刻），别拿旧进程的响应当结果。账号用空闲的 staff（`webSessionId` 为空的那个），验完登出。
   - 新建项目：带需求表与立项表各一份上传、识别、提交 → 项目建成，详情里两个阶段下各有那一份附件，点开能预览/下载；刷新页面后附件还在。**这一步会在开发库建一个项目**（标题用「审计第2处走查-<日期>」），所以动手前先问用户一句。走完不要自行处置这个项目：把项目名告诉用户，由用户定——已终止的项目才能移除，移除会在「删除留痕」里留一条记录；移除时顺带看 `apps/api/uploads/project-management/` 下那两个文件没有了。
   - 流标重采对话框：库里有流标项目才走（上传、识别、取消），没有就跳过并说明。
   - 归档取件：开发库现在没有已归档的项目（43 个项目、0 个归档，2026-12-02 查的），**这一项在页面上走不了**——读侧逻辑由 Task 5 的单测与 Task 8 的 ⑥ 覆盖。要不要为走查专门归档一个测试项目，听用户的。
4. **清理**（等用户点头再做）：先删三条 `node_modules` 链接与 `.env` 链接（`rm` 不带 `-r`、路径末尾不带斜杠——只删链接本身，不进主工作区的目录），再删工作区与分支：
   ```bash
   cd /home/asus/桌面/ERP
   rm /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/node_modules \
      /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api/node_modules \
      /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/web/node_modules \
      /home/asus/桌面/ERP/.worktrees/b1-cluster2/water-erp/apps/api/.env
   git worktree remove .worktrees/b1-cluster2
   git branch -d fix/b1-cluster2
   ```
   `git worktree remove` 被拒，是工作区里还有未跟踪的文件（多半是 e2e 留下的 `apps/api/uploads/`）：`git -C <仓库> status --short --ignored | head` 看还剩什么，确认是本计划留下的再删。
5. **不推送**。向用户报告未推送的提交数，等用户明确说推送。
6. **记入台账**：文末「留给用户裁定」三条有了结论，或实施中另有的裁定，记到 `docs/审查模板-其余门户漏洞审计.md` 第 5 节（设计第 6 节「文档同步」的口径）。

## 上线前只读核对（生产）

三条都是只读查询，部署前跑一次（表名、列名按 Prisma 模型默认，带引号；语句在开发库的金仓上实跑过）。部署面：API 与 **ai-bid worker 必须同批**（共用的 `attachment-object-store.ts` 改了，worker 的标书取文也走它），**:3005 同批且在 API 之后**（接口契约变了：旧页面的建项目会 400，刷新即恢复）。本处不改 schema、没有迁移、没有脚本。

```sql
-- ① 键不在三个白名单前缀内、或形态不安全的附件行。**必须为 0**：不为 0 时这些行修复后读不出（400）、归档文件里会缺这一件（留一条警告，其余照常生成）——先看是哪些行再定
SELECT count(*) FROM "Attachment"
WHERE "objectKey" !~ '^(project-management|tender-doc-versions|uploads)/'
   OR "objectKey" !~ '^[A-Za-z0-9一-龥][A-Za-z0-9一-龥/_\-.%]*$'
   OR "objectKey" ~ '(^|/)\.\.(/|$)'
   OR length("objectKey") > 512;

-- ② 上线后会被清理任务删掉的无主附件行：满 7 天就连行带本地文件、对象存储副本一起删。要留的先挂到项目上
SELECT a."id", a."createdAt", a."fileName", a."objectKey", a."uploadedById"
FROM "Attachment" a
WHERE a."projectManagementItemId" IS NULL AND a."projectManagementStageId" IS NULL
  AND a."projectId" IS NULL AND a."procurementRoundId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "AttachmentVersion" v WHERE v."attachmentId" = a."id")
  AND NOT EXISTS (SELECT 1 FROM "ArchiveMetadata" m WHERE m."attachmentId" = a."id")
  AND NOT EXISTS (SELECT 1 FROM "ProjectManagementStage" s WHERE s."officialTenderAttachmentId" = a."id");

-- ③ 标题需要清洗的项目。只说明影响面：这些项目归档时目录名与原标题不同；已归档的按原标题仍能取件
SELECT count(*) FROM "ProjectManagementItem"
WHERE "title" ~ '[/\\]' OR "title" ~ '[[:cntrl:]]' OR "title" ~ '^[\s.]' OR "title" ~ '[\s.]$';
```

开发实时库的现状供对照（2026-12-02 写计划时查的，会变）：① 0；② 1 行（2026-07-22 建的，有上传人，没有版本记录）；③ 1 个（标题 `cs `）。

## 与设计的出入（需用户知情）

| # | 设计写的 | 计划做的 | 为什么 |
|---|---------|---------|-------|
| 1 | 解析函数与 `removeAttachmentFiles` 加在 `common/attachment-object-store.ts` | 纯规则加在 `common/attachment-key.util.ts`，存储模块只留薄包装（对外名字不变） | 存储模块在多份 spec 里被整体桩成只剩读写删三个函数的假模块，规则放在那里会在那些测试里变成 undefined（第 1 处踩过） |
| 2 | 「对象存储删除只对白名单前缀生效」，没列前缀 | 写副本、删副本只认 `project-management/`、`tender-doc-versions/`；`uploads/` 只读不删 | 审计报告 N3-2 的修复建议就是这样列的；`uploads/` 是通用上传的对象，文件记录还在、对象被删会留下悬空记录 |
| 3 | 读到不合规的键一律 400 | 读路径一律 400；**删除路径**遇到不合规的键不碰文件、照常删行 | 否则修复前落进来的恶意行永远删不掉，项目也归不了档 |
| 4 | 读取侧候选目录「同时试原标题与清洗后标题」 | 清洗后的在前；原标题只有在落不出归档月份目录时才试（带 `..`、反斜杠的不试）。文件名同理 | 「../../x」这种原标题本身就是攻击载荷，不能为了兼容去跟它走 |
| 5 | 目录名限长 120；文件名「同款清洗，保留扩展名」 | 文件名也限长 120，截断时保留扩展名 | 上传名没有长度上限，归档时超长文件名会让拷贝静默失败、归档缺件 |
| 6 | 认领的 SQL 写法留给实施 | `updateMany` 带条件；带附件却拿不到登录人直接 400 | Prisma 会忽略值为 `undefined` 的过滤条件，「上传人 = undefined」等于不过滤 |
| 7 | 解析返回的 `attachment`「带 `id`」 | 只有 `id/fileName/mimeType/fileSize`，不带 `objectKey` | 验收要求「返回里不含可伪造的入库路径」；页面展示只需要文件名、类型、大小 |
| 8 | 「六处裸 `resolve` 全部替换」 | 六处之外，另把 `readAttachmentText`（五个分析与归档调用点共用）的对象存储回退也收进来 | 它按原始全键 `storage.download`，是同一个洞（桶内任意对象进模型上下文），设计盘点时漏了 |
| 9 | 下载「PDF 与图片 inline」 | 内联集合与第 5 处公告附件下载相同（PDF + png/jpeg/gif/webp）；归档取件也加 nosniff | 两处口径不分叉；归档取件是同一类文件出口 |
| 10 | 清理「删除超过 7 天仍未挂项目的暂存行」 | 判定加严：四个归属列都为空 + 没有版本记录、归档元数据、正式盖章引用；不区分新流程登记的与修复前留下的无主行；删行时按同一组条件复核（2026-12-08） | 不加表、不加列就分不出来；修复前的无主行本来就没人能看到。开发库现有 1 行会被首次清理删掉（见上面 ②） |
| 11 | 清理任务的执行时刻留给实施 | 每日 03:40，**北京时间**（装饰器里显式指定时区） | 03:40 这一刻没有别的任务；生产容器没设时区，不显式指定就落到容器时区的 03:40。与其余按服务器本地时间的旧任务不同，与国资监管 02:00 那个新任务一致 |
| 12 | 读到不合规的键一律 400 | 归档文件生成遇到键不合规的存量行只跳过那一件并留警告，别的错照抛 | 一件坏行不该让整个项目的归档文件都生成不出来（2026-12-08 用户裁定「顺手做」） |

## 留给用户裁定

1. **`replaceAttachmentWithText` 的存量缺陷**（`POST /project-management/:id/replace-attachment-text`，`project-management.service.ts:8545-8600`）：用文本替换附件后**不建新附件记录**——新文件落盘成了没人认领的孤儿，接着按新键 `findFirst` 自然找不到，旧记录却已经删了。工作台没有调用这个端点（全库只有控制器与它的 DTO），所以没人碰到。不在本处范围，本计划只在它里面换掉了删除那一行。要不要另立一票修，请定。**2026-12-08 有了答复**：另立一票，并且把上面「实施中的裁定里要留意的」说的三处存量读法（`local-ai/tender-text.service.ts`、`archive-export.service.ts`、`archive-check.service.ts`）在这一票里一起带上；届时仍先出实施计划、等用户确认再动代码。
2. **开发库那 1 行无主附件**（2026-07-22 建的）：上线后第一次清理（满 7 天的判定它早就满足）会连行带文件删掉。要留就先挂到某个项目上，或者从「上线前只读核对 ②」的结果里划出去。
3. **归档目录名里的 Windows 保留字符**（`: * ? " < > |`）：设计只要求去掉路径分隔符与控制字符，本计划照做。归档会往 NAS 备一份，如果在 Windows 上打开，带这些字符的目录名会出问题——要不要一并清洗，请定（清洗会改变这类项目的归档目录名，读侧要多试一个候选）。

## 计划自检记录

写计划时实际跑过的（都是只读或在 `/tmp` 里）：

| 跑了什么 | 结果 |
|---|---|
| 纯函数干跑：解析函数与两个键白名单（19 项）、目录名/文件名清洗与读侧候选、归档包条目名（25 项）、归档与取件用例里的路径口径（4 项）。脚本在 `/tmp/audit-recheck/dryrun/`，易失 | 全部符合计划里写的预期 |
| 清理任务的算法按计划步骤实现后，对计划里 18 条用例的数字跑了一遍（26 项） | 全部一致（含「450 行要取 4 次候选」「无进展时只取 1 次」） |
| 「新导出未实现时跑 RED」的命令形式（带 `isolatedModules` 的 ts-jest 变换 + 默认报告器，对 `attachment-key.util` 存量 15 条） | 可用 |
| 工作台单测基线（主工作区，只读） | 330 条，过 326，跳过 4，失败 0 |
| 开发库只读核对（金仓）：附件键前缀与形态、无主行、修订版本、需清洗的标题，以及文末三条核对语句 | 80 行全部合规；无主 1；标题 1；三条语句都能跑 |
| 逐行盘点项目管理服务里由键得到路径的全部位置（101 处 `objectKey` 出现点里筛出读写删路径），与共用 `readAttachmentBuffer` 的另外四个模块传进来的键 | 找到设计没点名的 `readAttachmentText`；其余模块传的都是附件行或已过前缀闸的键 |
| 整份写完后对着现行代码（main `c83eacea2`）把每个任务引用的行号、用例文件里现有的桩与夹具、控制器构造函数的参数个数、路由与请求体、模型的外键与级联、定时任务的时刻表逐项再核一遍 | 改了七处：控制器用例少传一个参数（会让整套用例编译不过）、存储模块用例里重复声明一个已有常量、RED 时红了几条的数目、不桩存储模块的用例实际是哪几份、e2e 补上设计点名的三种键与存量目录两条并把收尾补全、清理任务改成显式北京时间、上线前核对 ② 补上正式盖章版的排除条件 |
| 把计划里的用例原文放进 `/tmp` 下的源码真副本（只读地接主工作区的 `node_modules`），照计划走红绿：Task 1 两份用例、Task 4 工作台两份用例、Task 5 纯函数用例与归档包导出用例、Task 6 的类型判定用例与控制器用例、Task 7 清理任务用例、Task 3 的控制器用例 | 全部先红后绿，条数与计划一致（11 / 10、4、29 / 1、1 / 1、18、1）；`tsc` 退出码 0（接口整棵源码树含新用例；工作台全量 334 条、过 330、跳过 4）。又改了两处用例：存储模块用例的 `unlink` 桩要返回一个已解决的 Promise；工作台「拿不到 id」那条按类型断言来写。同一份副本里带上这些改动跑了存量子集（项目管理、共用存储、归档、调度、标书取文、招标文件、专家端——52 个套件 969 条），全部照常通过 |
| e2e 用例原文连同它导入的整棵接口源码树做类型检查（新服务用一个只有签名的桩代替），并用故意的类型错做了一次变异自查 | 原文零类型错；变异能被报出来 |

没跑的：Task 2、3、5、6 的**服务层**用例（要改 `project-management.service.ts` 才跑得起来，只对着现行代码逐条读过）；Task 8 的 e2e 只做了类型检查，没有真跑。main 在这之后还会往前走，开工后每个任务照常自己验，这里的数字不能代替。

## 执行记录（2026-12-07）

在隔离工作区（分支 `fix/b1-cluster2`）上照本计划逐任务执行，每一步先红后绿；2026-12-08 已合回本地 main，同日合并远端后推送，经过见文末「2026-12-08 合回、走查与清理」。执行中的逐条裁定原记在计划工作区的台账里（台账随工作区清理一并删去），全部裁定在文末「裁定一览」留了索引，要紧的收在下面。

**提交**（基点 main `4f1d1cdda`；2026-12-08 从 `3b3831601` 变基过来，19 个补丁逐个相同。下表是变基后的提交号）：

| 提交 | 任务 | 内容 |
|---|---|---|
| `605e794d2` | Task 0 | 实施计划 |
| `2755d0bbc` | Task 1 | （一）落盘附件键的单一解析函数 |
| `91dda0a7e` | Task 2 | （二）项目管理服务的读、写、删全部改走解析函数；删附件的两轨文件统一经 `removeAttachmentFiles` |
| `de706d197` | Task 3 | （三）解析入口落盘即登记暂存行；建项目只认记录 id |
| `a312d1c5d` | Task 4 | （四）工作台建项目只提交附件记录 id |
| `04f45c033` | Task 5 | （五）归档目录名与文件名先清洗；取件按归档钩子定位目录；归档包条目名不带路径分隔符 |
| `60bb5dabc` | Task 6 | （六）附件下载按内容识别类型、其余按附件下发、两处出口恒带 nosniff |
| `6ddb7992a` | Task 7 | （七）建项目暂存附件的每日清理 |
| `10311fb60` | Task 8 | （八）e2e 八条 |
| `7bb57711f`、`466566ea7` | Task 8 | 服务单测去掉没用到的引入；读源码的守卫用例先去注释再数 |
| `14f17b80f`、`019f0c6ac` | Task 9、终审 | CLAUDE.md 段落；终审更正「存量例外」的处数 |
| `39e71635e`、`70ce5ffa9` | Task 9、终审 | 设计文档 3.2 节的落地注记；终审更正为三件 |
| `d889a0d98` | 终审 | 补用例：`isPathInside` 原语单测、建项目 DTO 四个附件字段走真管道的校验 |
| `e01cf8339`、`10c818ba1` | Task 9、终审 | 实施计划补「执行记录（2026-12-07）」；审计台账第 5 节加第 40 条 |
| `621383b27` | 终审 | 终审记下的四件小事（2026-12-08 用户裁定「顺手做」） |

**验证**（变基到 main `3b3831601` 之后整套重跑；终审只加了用例与文档、没改实现，改完重跑了接口单测、类型检查、eslint 与两道文案闸）：

| 跑了什么 | 结果 |
|---|---|
| 接口类型检查、eslint | 退出码 0；eslint 0 错误（告警 197 条，本分支改过的行上 0） |
| 红牌闸、文案自测、文案巡检 | 0 处；42 项全过；通过 |
| 工作台类型检查、单测 | 退出码 0；398 条（过 394、跳过 4、失败 0；main 基线 394） |
| 共享包单测、`nest build` | 82/82；退出码 0 |
| 接口单测（UTC、上海时区各一轮） | 各 440 个套件、6429 条；UTC 下 4 个套件 2 条红，上海时区下 3 个套件 1 条红——都是 main 基线就红的（见下） |
| e2e 全量（本地时区、UTC 各一轮，隔离环境） | 各 30 个套件 292 条，28 个套件 280 条过；本套件 8 条两轮都过。红的两个套件 main 基线同红（见下） |
| e2e 的红证 | 五个业务文件回基点后八条全红（红因多半在「旧解析入口不返回 id」，与计划预期不同）；另做七条定向变异（归档目录名不清洗、文件名不清洗、去掉存量目录候选、清理空转、下载按声明类型且内联、读闸关、删闸关），各被对应用例抓住 |
| 终审代码评审 | Critical 0、Important 0、Minor 4（都记为暂缓，见下） |
| 终审变异核查 | 41 个变异 35 个被抓住；6 个存活——2 个是用例缺口（已补，补完后被抓住）、4 个判等价。另补跑 6 个候选，全部被抓住 |
| 四件小事改完（2026-12-08，`621383b27`） | 接口类型检查、eslint（0 错误）、`nest build`、红牌闸、文案巡检都过；接口单测两个时区各 440 个套件 6442 条，红的与上面相同；e2e 全量两个时区各 30 个套件 292 条、本套件 8 条两轮都过，红的与上面相同；另做 9 个变异自查，全部符合预期。工作台与共享包这次没动 |

**main 基线自己就红的**（不是本分支引入，没有修）：单测 `ai/ai.service.spec.ts` 与 `bid/bid-opening-field-config.endpoint.spec.ts`（构造函数参数个数对不上、整套跑不起来）、`bid/bid.service.spec.ts` 的 SCM0005「招标基础信息」（只在 UTC 下红）、`project-management/stage-attachment-extraction.spec.ts` 的 dryRun 一条；e2e `platform-push`（11 条，回 403）与 `expert-admin`（1 条「抽取预览：AI 不可用时确定性降级规则引擎」，回 403）——e2e 这两个套件在 main 基点上同红。

**实施中的裁定里要留意的**（其余是计划文本与用例夹具的更正，不影响实现）：

- `replaceAttachmentWithText` 现状恒 500（文件名以 Buffer 传进落盘函数即抛），计划的用例走不到断言——只证「删除那一行已换成 `removeAttachmentFiles`」，端点本身另票（「留给用户裁定」第 1 条）。
- 三处删附件都用 try 包住并打警告：删文件是尽力而为，不该挡住数据库行的删除。
- 回退到的项目编号同样过清洗（`safeDirSegment('..', '..')` 原会回一个 `..`）。
- 清理任务另加「七天是七天」（与常量无关的日期差）和一条真时钟用例——18 条都以常量或注入时钟为基准时，把七天写成七分钟测不出来。
- 读源码的守卫用例一律经共用的去注释助手（`stripComments`）。
- **不经解析函数、拿附件键取本地路径的存量有三处，都不在本处范围、另票处理**：`local-ai/tender-text.service.ts`（去前缀拼上传目录）；`archive/archive-export.service.ts`、`archive/archive-check.service.ts`（拿键的文件名拼固定目录——取不出目录之外的东西，但不走解析函数、不回退对象存储）。计划写的时候只知道第一处、它当时还在别的文件里。

**终审记下的四件小事**（2026-12-07 记下时暂不改；2026-12-08 用户裁定「顺手做」，已在分支上做完，提交 `621383b27`，每条先红后绿）：

1. 归档文件生成对 `ensureAttachmentLocal` 没有兜底——修复后一件键不合规的行会让该项目整份归档文件都不生成。**已收**：键不合规的存量行只跳过那一件并留一条警告，其余附件与说明文件照常生成；取附件时出的别的错照旧抛（磁盘坏了这类故障不能悄悄变成归档缺件）。判「键不合规」走 `attachment-key.util.ts` 的 `isInvalidAttachmentKeyError`（状态码加业务码，不看报错文字）。
2. 读源码守卫的正则 `(?!'archive')[^)]*\)` 有前瞻盲区。**已收紧**为 `(?!'archive'\))`：只排除归档根目录那两处，`'archive'` 后面还接着别的参数的写法照样要抓（用探针变异证过：新正则下守卫用例红，换回旧正则则绿）。
3. 解析入口先落盘、后建行，建行失败时已落盘的文件没有行、每日清理清不到它。**已收**：建行失败时清掉刚落盘的文件，尽力而为、不改写原来的错误；同一个键已有行在用时不动（同一毫秒传了同名文件时后一份会覆盖前一份的文件，它归先来的那一行）。
4. 清理任务带条件删行的复核条件（项目、阶段两列为空）窄于取候选的条件。**已补齐**：两处写成同一份条件（四个归属列、三个关系、创建时间），删行时只多一个「就是这一行」。

**上线前只读核对补两条**（「与设计的出入」第 4 条的量级，与白名单内的边缘情形；开发库 2026-12-07 实查都是 0）：

```sql
-- ④ 已归档、且标题带反斜杠、控制字符或 .. 段的项目：修复后这些项目的归档取件按标题找不到目录（有意不兼容）。
--    不为 0 先回来定要不要放宽读侧
SELECT count(*) FROM "ProjectManagementItem"
WHERE "status" = 'ARCHIVED'
  AND ("title" ~ '[\\[:cntrl:]]' OR "title" ~ '(^|/)\.\.(/|$)');

-- ⑤ 键以 uploads/ 开头的附件行（通用上传件被挂成附件）：在白名单内、不在第 ① 条的否决范围里，
--    只能经植入者自己本来就有读权限的项目读到。列出看一眼即可
SELECT count(*) FROM "Attachment" WHERE "objectKey" LIKE 'uploads/%';
```

**开发实时库现状**（2026-12-07 查的，会变）：附件 80 行，第 ① 条 0；无主行 1（2026-07-22 建）；标题需要清洗的项目 1；已归档项目 0；第 ④ ⑤ 条都是 0。「留给用户裁定」三条 2026-12-07 有了答复：第 1 条另立一票；第 2 条交给每日清理删；第 3 条这次不清。

**2026-12-08**：用户答复五项——合回本地 main、页面走查、清理工作区都做；另一票把三处存量读法一起带上（见「留给用户裁定」第 1 条）；四件小事顺手做（见上）。合回前本地 main 又前进一个提交（`4f1d1cdda`，供应商门户的一个用例文件），分支变基到它之上：变基前后树只差这一个文件（`git diff --name-status` 一条），19 个补丁逐个相同（`git range-diff` 全是 `=`），整套验证不重跑；那个用例文件只读供应商门户自己的源码，在 main 现有检出上单跑 9/9。

**2026-12-08 合回、走查与清理**：

- **合回**：主工作区没有已跟踪文件的改动，`git merge --ff-only fix/b1-cluster2` 于 10:20 快进到 `54bfa51e8`（本地 main）。合并后的树与四件小事验过的树（变基前的 `a58aec5cb`）差四个文件——一个是 main 上别的会话的用例文件，三个是文档，`apps/api` 下没有。开发链的接口进程 10:20:59 重启（晚于合并），在 main 现有检出上把这一轮的三个套件（`attachment-key.util`、`staged-attachment-cleanup`、`project-management.service`）单跑一遍，206/206。
- **页面走查**（开发环境，合回之后；账号用库里没有会话的员工账号，验完登出）：
  - **新建项目**：真实登录表单 → 新建项目弹窗 → 需求表（文本，344 字节）与立项表（PDF，2652 字节）各一份 →「解析文档」→「确认并继续」→ 确认页选采购类别与采购方式 →「创建项目」回 201，详情打开。解析接口回的 `attachment` 只有 `id/fileName/mimeType/fileSize`；建项目的请求体是 `demandAttachments: [{ attachmentId }]`、`initiationAttachments: [{ attachmentId }]`，没有存储键、没有创建人。
  - **落库与落盘**：采购需求、采购立项两个阶段下各一条附件行（类型与大小同上传），都挂在项目与各自阶段上；本地文件在 `apps/api/uploads/project-management/` 下，对象存储各有副本。
  - **详情里看与取**：两个阶段卡选得上，附件行带类型与大小。预览：文本件出「该文件类型暂不支持在线预览，请下载后查看」；PDF 件由浏览器内置查看器内联显示（工具栏、页码、正文都在——无头浏览器要等几秒才画得出来，第一轮截早了是空白，另跑一轮等够才看到）。下载：文本件 200、`application/octet-stream`、`attachment`、`nosniff`、344 字节，浏览器按原文件名存盘；PDF 件 200、`application/pdf`、`inline`、`nosniff`、2652 字节、以 `%PDF` 开头。刷新后两个阶段的附件还在。
  - **旧形状探测**：请求体带存储键（`/proc/self/environ`、`../../b1c2-walk-probe.txt`、`knowledge/x` 各一次）都是 400 `VALIDATION_ERROR`；探测的项目没有建成，探测要写的那个文件不存在。
  - **控制台**：登录之后全程没有 4xx/5xx（逐条记过）；仅有的 400 是通知通道的轮询在登录态切换时报「Session ID unknown」，与本处无关（本处没动通知通道）。
  - **没走的两项**：流标重采对话框——开发库的两个流标项目都是另一位领导建的（另一家公司），员工账号对他人项目只读，没有可用的账号，跳过；归档取件——开发库没有已归档的项目，页面上走不了（由 Task 5 的单测与 Task 8 的 ⑥ 覆盖）。
  - **走查留下的两样——用户 2026-12-08 裁定「终止后移除」「现在就清」，当天做掉**：
    - ①项目「审计第2处走查-20261208」（询比采购）：用建它的那个员工账号走产品自己的两个接口——`POST /project-management/:id/terminate`（原因写明是走查样本，不通知供应商）回 201，再 `DELETE /project-management/:id` 回 200，做完登出。项目、八个阶段、两条附件行、终止时建的台账项目与那一轮（「项目已终止」）都没了，两份文件的本地件与对象存储件都没了；删除记录按设计留一条（它没有删除接口）。操作前后，供应商通知与短信投递记录都是 0 条。
    - ②四条暂存附件行（脚本前两次写错中断时各留下两条，磁盘与对象存储各有文件）：带守卫的单事务里删行——临时表按四个记录号、四个存储键、四个归属列全空、上传人、上传时间窗同时限定，条数不等于四、或被附件版本与归档引用，就整笔回滚；实删 4 行。文件用产品自己的 `removeAttachmentFiles` 按这四个存储键删，本地与对象存储都已不在。附件表回到 80 行；库里剩的一条暂存行是 2026-07-22 的、不是本线的，仍交给每日清理。
    - 两样动手前各留了一份回滚材料（`water-erp/backups/b1c2-walk-cleanup-20261208/`，不入库；样本是自造的）。
  - **顺带看到的、与本处无关**：合成样本里「需求申请人」「需求部门」被识别成带冒号的「：走查甲」「：走查测试部」，「采购事项名称」没有识别出来（存量的提取行为，样本是自造的）；打开详情会自动生成「项目简报」，调了模型（存量行为）。
- **清理**：四条链接（三条 `node_modules`、一条 `.env`）逐条核过是链接后只删链接本身，主工作区的目标原样；`git worktree remove`（不带 `--force`）一次通过，随后 `git worktree prune`、`git branch -d fix/b1-cluster2`。计划工作区（台账、两份评审报告、日志）随工作区一并删去。
- **推送**（用户 2026-12-08 指示「推送，合完重跑验证」）。合回时本地 main 领先远端 23 个提交（本线 20 个，另有本地原有的 3 个——别的会话的用例提交），落后 17 个（同事 2026-12-07 下午以来的提交，带一条 schema 改动与迁移 `20261207160000_bid_participants_ip`）。照预定的做法在临时工作区里做：本地头 `e7fdeaeca`（连同上一样的小记录共 25 个）与远端头 `62b74284d` 合并成 `c6ab47dae`。两边都动过的文件三个——`CLAUDE.md`、`project-management.service.ts`、它的用例文件；唯一一处冲突是用例文件的引入行（同事新加一行引入，本线在相邻那一行里多引入一个 `removeAttachmentFiles`），两行都留。逐文件核对成立：只远端改过的 39 个文件等于远端，只本地改过的 28 个等于本地，两边都改过的三个文件里两侧的新增行都在。
  - **合并后的树重跑过一遍**（CI 两个作业的本机复现；私有库、私有 Redis、私有桶，不碰开发库，也不碰共享的隔离库）：
    - validate 作业 27 步：类型检查（接口与八个门户）、接口 eslint、红牌闸、文案闸及其自测、手写类颜色闸及其自测都过；九个包的单测 1437 条 0 失败（shared 82、供应商门户 600、工作台 409〔其中 4 条是既有的跳过〕、助手 2、信息门户 62、开评标端 83、专家门户 151、大屏 15、移动驾驶舱 33）。
    - 接口单测两个时区：442 套 6483 条。UTC 下 3 套红、1 条红；Asia/Shanghai 下 2 套红、0 条红。
    - e2e 两个时区各从空库来一轮，结果一致：迁移链重放 267 条、状态干净；启动冒烟 `/api/docs` 200；30 套 292 条，27 套 279 条过（本处新加的那套单跑 8/8）；默认拒绝抽查通过（供应商 403、管理员 200）。
    - **红的都不是这次合并带来的**，与远端头自己的 CI 是同一批：单测 `ai/ai.service.spec.ts`、`bid/bid-opening-field-config.endpoint.spec.ts` 编译不过（构造函数参数个数对不上，报错逐字相同），`bid.service.spec.ts` 的 SCM0005 那条只在 UTC 下红；e2e `platform-push` 11 条、`expert-admin` 1 条（标题逐条相同）。
    - 另有 e2e 1 条（`announcement-tender-source-key`）是它自己的守卫在私有库上拦下的——那条用例本机只认共享隔离库的库名；带上 CI 标记在同一个私有库上单跑 1/1 通过。
  - 这份记录随合并结果一并上远端。**本地 main 与开发库没有跟着动**（本地 main 停在合并前的头，等用户说「同步」；同步会带来上面那条加列迁移）。
- **CLAUDE.md 没有再改**：四件小事不改文档里写的口径（暂存行满七天由每日清理先删行后删文件；归档遇到键不合规的行跳过——记在上面「与设计的出入」第 12 条）。

**裁定一览**（台账删去之前抄下来的索引，共 47 条，按先后；「错了的代价」是裁定当时记的）：

| 编号 | 裁定 | 错了的代价 |
|---|---|---|
| R-1 | Task 6 按代码定位 `serveArchiveFile`，不按行号 | 无 |
| R-2 | Task 0 先把计划移进工作区并提交，再跑基线 | 无 |
| R-3 | 计划里的基线数字过期，以基点实测为准 | 无 |
| R-4 | 计划范围外的一处「由附件键得到落盘路径」（当时在 `bid/score-point-extractor.service.ts`，后来挪到 `local-ai/tender-text.service.ts`）本处不改，并入 `replaceAttachmentWithText` 那一票 | 那一处在另一票修好之前继续绕过解析函数（上线前核对 ① 为 0 时不可达） |
| R-5 | 存储模块对白名单外的键「留一条警告」补两条断言 | 无 |
| R-6 | 新 describe 放进外层 describe 之内（`makeService` 在那个作用域） | 无 |
| R-7 | `replaceAttachmentWithText` 现状恒 500（文件名以 Buffer 传进落盘函数即抛）——本处只证删除那一行换了人，端点归另一票 | 端点修好之前不可用（工作台没有调用它） |
| R-8 | 三处删附件都用 try 包住并留警告：删文件尽力而为，不挡住删行 | `removeAttachmentFiles` 违约抛错时文件成孤儿、只留一条警告 |
| R-9 | 「创建人取第三个参数」用例的公司归属传 `{}`，请求体里塞 `createdById` | 无 |
| R-10 | 用例取参的笔误更正 | 无 |
| R-11 | Task 5 的夹具按真实落盘的名字改成「标题（2）」 | 无 |
| R-12 | Task 5 加小工厂 `makeArchiveService()`，不改共用的假库 | 无 |
| R-13 | 取件用例改用收流，让它红在「读出了诱饵」 | 无 |
| R-14 | Task 5 另加三条用例（清洗后的文件名、同名同月两份真实写入、修复后新位置取得回） | 无 |
| R-15 | 回退到的项目编号同样过清洗 | 无 |
| R-16 | 读源码的用例先去注释再匹配 | 无 |
| R-17 | Task 6 的取件用例用 `makeArchiveService()` | 无 |
| R-18 | 同 R-6 | 无 |
| R-19 | 控制器用例加 GIF（内联）、docx（按附件下发）两行 | 无 |
| R-20 | 清理任务另加「七天是七天」与一条真时钟用例 | 无 |
| R-21 | 做 e2e 之前先变基到本地 main `111c2e95c`（库已是新的，不变基则代码是旧的） | 无 |
| R-22 | e2e 取字节用 `asBuffer`，按字节比对 | 无 |
| R-23 | e2e 的红证改成「五个业务文件回基点、两个基础件留本分支版本」 | 红绿对照的说服力不足（已由七条变异补证） |
| R-24 | 混合态下几条的红因与计划不同，另加七条定向变异 | 无 |
| R-25 | main 前进两个提交后变基到 `3b3831601`，在新基点整套重跑 | 无 |
| R-26 | 读源码的守卫改成先去注释再数 | 无 |
| R-27 | CLAUDE.md 插入脚本的换行更正 | 无 |
| R-28 | CLAUDE.md 段落两处照实际写（归档取件按扩展名给类型；存量例外按 main 现状的位置） | 无 |
| R-29 | 设计文档落地注记的日期写实现完成的那天，合回另记 | 无 |
| R-30 | 合回前本地 main 又前进一个提交（供应商门户的一个用例文件，与本分支没有共同文件），变基后不重跑整套 | 真漏了也是合回的树里多一个本就在 main 上的文件 |
| R-31 | 四件小事放在合回之前、在分支上做 | 合回晚了一会儿；四件小事没有单独一轮验收，逐条列在报告里 |
| B-S4 | 删附件时先删副本还是先删本地文件，对调后用例照旧绿——判等价，不补用例 | 无 |
| B-A2 | 归档名字清洗里「等于 `.` 或 `..`」的判断走不到——判等价、留着当冗余防线 | 多一行走不到的代码 |
| B-P10 | 归档取件里「落在项目目录之内」的复核拿掉后用例照旧绿——判等价，不强行造用例 | 将来有人放开候选名的规则时，这道复核被拆掉没有信号 |
| A-D1 | 附件下载与归档取件不校验附件属不属于路径里的项目——已在审计报告立案（N1-1、N2-1，第 7 处），本处只改响应头 | 第 7 处没做之前，拿得到附件 id 的内部账号仍能经自己有读权限的项目读到别家的附件 |
| A-D2 | `local-ai/tender-text.service.ts` 里按前缀拼上传目录的读法本处不改，随另一票（同 R-4） | 那一票没修之前，修复前落进来的越界键行在这条读路上仍可能读到上传目录之外的文件（上线前核对 ① 为 0 时不可达） |
| A-D3 | `replaceAttachmentWithText` 现状恒 500——本处只换掉删除那一行（同 R-7） | 同 R-7 |
| A-D4 | 归档模块 `archive-export.service.ts`、`archive-check.service.ts` 拿键的文件名拼固定目录——取不出目录之外的东西，并入另一票 | 那一票没带上之前，归档包导出与四性检测遇到这类附件仍报「不可读」 |
| A-D5 | 同一阶段两份附件清洗后同名，归档目录里后者覆盖前者——存量行为，要不要加序号留给用户 | 真出现时归档里少一份文件 |
| A-D6 | 归档目录名不清 Windows 保留字符（用户 2026-12-07 裁定，见「留给用户裁定」第 3 条） | — |
| A-D7 | 定时清理的时刻（03:40）与时区（北京时间）没有用例守，列入未守清单 | 时刻写错要到上线才看得出（删的行不变） |
| A-D8 | 归档详情把服务器绝对路径回给页面——存量模式，谁能调这两个端点归第 7 处，本处沿用 | 内部账号看得到服务器目录结构（低） |
| A-D9 | 标题或文件名带反斜杠、控制字符、`..` 段的存量归档，修复后取不到件——有意不兼容，上线前核对 ④ | 生产真有这种已归档项目时，那几个项目的归档取件会 404 |
| A-D10 | `uploads/` 前缀留在白名单内，上线前核对 ⑤ | 生产若有这种行，它们不在核对 ① 的否决范围里 |
| A-D11 | 同一份文件重复解析会产生多条暂存行、多份文件——设计如此 | 无（满七天由清理收走） |
| A-D12 | 代码评审没有复跑 e2e——以执行记录里的两轮全量、本套件 8 条与七条变异为准 | — |
| A-D13 | `project-management/stage-attachment-extraction.spec.ts` 的 dryRun 一条红是 main 基线的，不记在本分支头上 | — |

终审记下、暂缓过的四件小事（A-1 到 A-4）2026-12-08 已全部做掉，现在没有暂缓的小事。
