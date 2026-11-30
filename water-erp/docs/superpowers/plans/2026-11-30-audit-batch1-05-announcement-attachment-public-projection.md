# 第 5 处：公告附件与公开投影 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 公告只能挂本人上传的公告附件；删附件不再销毁源文件；附件下载不再信自报的类型；公开端不再把公告整行连同整个 `metadata` 交给任何人。

**Architecture:** 四件事都在公告模块内完成。挂载口收编：`add` 只认「公告类目 + 本人上传 + 未被引用」的文件记录，`remove` 只在文件确属这条挂载独占时才删对象。类型由内容决定：新增按文件头识别的 `detectMimeByMagic`，`from-object` 入库取识别结果，下载时再识别一次——只有五种可内联的类型内联，其余一律按附件下载。公开端改白名单投影：新建纯函数模块 `public-projection.ts`，`publicList`、`getPublic`、`supplierList`、标题壳四个出口都只出白名单字段。

**Tech Stack:** NestJS 11、Prisma 6.19、MinIO（`minio` 8.0.7）、jest（ts-jest）、supertest（e2e）。

**Spec:** `docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（3.5 节，封 I4-1、I3-1、I3-2、I5-1；通用做法见第 2 节）。

## Global Constraints

- 计划对照的代码是 main `8ed5d7634`（2026-11-30 12:20 的 main；行号按它。main 还在往前走，开工后以函数名为准，行号只作定位提示）。下文路径省略 `apps/api/src/` 前缀的，均在该目录下。`<仓库>` 指当前工作区根：隔离工作区里是 `/home/asus/桌面/ERP/.worktrees/<名字>`，主工作区里是 `/home/asus/桌面/ERP`。
- 范围：`announcement/` 与 `upload/file-content-policy.ts`。不动 `bid-document.service.ts`（招标文件的 `attachFromObject` 是另一处，第 1 处已修）、不动 `upload.service.ts`、不动两个门户的前端代码。
- `add`（`POST /announcements/:id/attachments`）只收同时满足三条的文件记录：`category === 'announcement'`、`uploaderId` 是操作人、未被 `announcementAttachments` / `bidDocuments` / `chatMessages` / `expertMemos` / `archiveMeta` 任一引用。不满足一律 400 `ATTACHMENT_ASSET_NOT_ADOPTABLE`。文件记录不存在仍是 404 `FILE_NOT_FOUND`。
- `remove`（`DELETE /announcements/attachments/:aid`）：只有 `category === 'announcement'` 且删掉本挂载后无其他引用时，才删对象与 `FileAsset` 行；否则只解挂。
- `detectMimeByMagic(buffer)` 覆盖 pdf / png / jpeg / gif / webp / doc / docx / xls / xlsx / zip，识别不出返回 `null`。
- `attachFromObject` 忽略入参 `mimeType` 与 `size`：类型取识别结果，识别不出存 `application/octet-stream`；`size` 取实际字节数；存储键扩展名随识别结果。
- `stream` 先取对象头 4KB 识别。只有 pdf / png / jpeg / gif / webp 用 inline，其余一律 `attachment` 加 `application/octet-stream`；恒带 `X-Content-Type-Options: nosniff`。响应长度取对象实际大小；对象已不在存储里回 404 `FILE_MISSING`。
- 公开投影：顶层只出 `id`、`title`、`type`、`status`、`summary`、`content`、`aiSummary`、`publishDate`、`publicityEnd`、`viewCount`、`relatedProjectCode`、`companyName`、`isTop`、`createdAt`、`attachments`、`metadata`；`attachments[]` 只含 `id`、`title`、`fileAsset{id, originalName, size, mimeType}`；`metadata` 只出 `PUBLIC_ANNOUNCEMENT_METADATA_KEYS` 里的键（45 个，Task 6 列全）。标题壳不带 `attachments`，另带 `titleOnly`、`offlinedReason`，`metadata` 只出 `projectCode`、`deadline`。`supplierList` 另带顶层 `visibility`。管理端接口（`GET /announcements`、`GET /announcements/:id`、`GET /announcements/:id/attachments`）的响应不变。
- 存量数据：不写迁移、不跑订正脚本。下载时识别就是为了覆盖存量附件；修复前挂进来的共享型附件删除时只解挂。
- 请求体里多余的键会被全局 `ValidationPipe({ whitelist: true })` 剥掉：旧客户端继续发 `mimeType`、`size` 不会报错，只会被忽略。
- 路由的角色标注不变：附件端点都是 `@Roles('admin', 'bid_host', 'leader', 'staff')`，下载是 `@OptionalAuth()`。没有新增端点。
- 报错文案只写中文、不用内部术语（`ATTACHMENT_ASSET_NOT_ADOPTABLE` 的文案见 Task 1）。
- 单测与类型检查不经 pnpm（`pnpm test` 会触发自动 install 且失败）：在 `<仓库>/water-erp/apps/api` 下用 `./node_modules/.bin/jest <pattern>` 与 `./node_modules/.bin/tsc --noEmit --incremental false`。每条命令开头用绝对路径 `cd`。新 spec 的「红」多半是编译失败（ts-jest 带类型诊断，整套件跑不起来）；要逐条看红，给 jest 加 `--transform '{"^.+\\.ts$": ["ts-jest", { "isolatedModules": true }]}'`。
- 隔离 e2e：Task 8 的用例会真实发布公告，只能对着隔离环境跑（库 `water_erp_e2e`、Redis 6390、桶 `water-erp-e2e`，私有挂载命名空间里用 e2e 专用 env 覆盖 `apps/api/.env`）。完整做法与坑见记忆 `local-e2e-isolated-harness-seed-gotchas`；在隔离 worktree 里跑时 Prisma 客户端读的是主工作区路径的 `.env`，那个路径也要在同一个命名空间里盖掉（记忆 `parallel-wip-isolated-worktree` 第 12 条）。共享栈被别的会话占用时自建私有栈（同一条记忆的第 16 条）。
- 主工作区有别的会话的未提交改动，不在主工作区动手：在 `.worktrees/` 下建隔离工作区（建议 `.worktrees/b1-cluster5`、分支 `fix/b1-cluster5`，基点用本地 main），建完记下基点提交 `git rev-parse main`，Task 8 要用。做法与坑见记忆 `parallel-wip-isolated-worktree`。
- 提交：只 `git add` 本任务列出的文件，禁 `git add -A` / `git add .`；不 push；提交前 `git branch --show-current` 与 `git status --short` 确认分支正确、没有卷入他人改动；提交信息前缀 `fix(audit-b1): 第 5 处（…）`，末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- CLAUDE.md 只能用脚本改（仓库的守卫会拦 Edit 与 Write），并单独提交。

## Review Focus

1. 存量附件行的 `size` 与对象实际大小不一致（旧 `from-object` 的 `size` 取自请求）——下载以对象实际大小为准，不截断、不挂起。（Task 4）
2. 记录还在、对象已不在存储里——回 404 `FILE_MISSING`，不是 500，也不是把连接挂住。（Task 4）
3. 空文件（0 字节）附件——不去取文件头，按附件下发、长度 0，不报错。（Task 4）
4. 公告的 `metadata` 不是对象（`null`、数组、字符串的存量脏数据）——投影出 `{}`，页面照常打开而不是 500。（Task 6）
5. 上传 Word 文档时上传端会自动转成 PDF 存——内容识别为 pdf、照常内联打开；真正的 Word、Excel、压缩包按附件下载。（Task 4）

---

### Task 0: 建隔离工作区（只在开工时做一次）

主工作区里有别的会话的未提交改动，整个第 5 处都在隔离工作区里做。不跑任何安装命令（会剪掉共享的依赖）；依赖用符号链接接进来。

**Files:** 不改任何受跟踪文件（只多出 `.worktrees/b1-cluster5` 这个工作区）。

- [ ] **Step 1: 建工作区、接依赖、记下基点**

```bash
cd /home/asus/桌面/ERP
git worktree add .worktrees/b1-cluster5 -b fix/b1-cluster5 main
WT=/home/asus/桌面/ERP/.worktrees/b1-cluster5
ln -s /home/asus/桌面/ERP/water-erp/node_modules "$WT/water-erp/node_modules"
ln -s /home/asus/桌面/ERP/water-erp/apps/api/node_modules "$WT/water-erp/apps/api/node_modules"
ln -s /home/asus/桌面/ERP/water-erp/apps/api/.env "$WT/water-erp/apps/api/.env"
git -C "$WT" rev-parse --short HEAD
```

Expected: 最后一条输出一个提交号——这就是基点，Task 8 的红绿对照要用，记下来。

- [ ] **Step 2: 基线自检——动手前存量是绿的**

Run:
```bash
cd /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service announcement.service upload.service
cd /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false
```
Expected: jest 三个文件全过；tsc 退出码 0。有存量失败就先记下条数，后面每个任务都不许比它多。

- [ ] **Step 3: 把本计划移进工作区并提交**

主工作区里这份计划是未跟踪文件。留在那儿的话，合回时 git 会因为「未跟踪文件将被覆盖」拒绝快进。

```bash
mv /home/asus/桌面/ERP/water-erp/docs/superpowers/plans/2026-11-30-audit-batch1-05-announcement-attachment-public-projection.md \
   /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/docs/superpowers/plans/
cd /home/asus/桌面/ERP/.worktrees/b1-cluster5
git add water-erp/docs/superpowers/plans/2026-11-30-audit-batch1-05-announcement-attachment-public-projection.md
git commit -m "docs(audit-b1): 第 5 处（公告附件与公开投影）实施计划

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Expected: `git status --short` 只剩两行未跟踪的 `node_modules` 链接（`node_modules/` 这条忽略规则不匹配符号链接；`.env` 被忽略，不显示）。

---

### Task 1: 挂载收编——`add` 只收本人上传的公告类目文件

封 I4-1 的「挂」这一半：修复前 `add` 只查文件记录存在，任何类目、任何人上传的文件都能挂到公告上，挂上就能匿名下载。

**Files:**
- Create: `water-erp/apps/api/src/announcement/attachment-adoption.util.ts`
- Create: `water-erp/apps/api/src/announcement/attachment-adoption.util.spec.ts`
- Create: `water-erp/apps/api/src/announcement/dto/add-attachment.dto.ts`
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts:32-41`（`add`）
- Modify: `water-erp/apps/api/src/announcement/announcement.controller.ts:152-158`（`addAttachment`）与顶部 import
- Test: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`

**Interfaces:**
- Produces（Task 2、8 都用）：
  ```ts
  // attachment-adoption.util.ts
  /** 可以被公告挂载收编的文件类目 */
  export const ATTACHMENT_ASSET_CATEGORY = 'announcement';

  /** FileAsset 上代表「被业务引用」的列表型关系（进 Prisma 的 _count） */
  export const FILE_ASSET_LIST_REFERENCE_RELATIONS = ['announcementAttachments', 'bidDocuments', 'chatMessages', 'expertMemos'] as const;
  /** 同上，一对一的关系（不进 _count，单独查） */
  export const FILE_ASSET_SINGLE_REFERENCE_RELATIONS = ['archiveMeta'] as const;

  export type AssetReferenceCounts = Record<
    (typeof FILE_ASSET_LIST_REFERENCE_RELATIONS)[number] | (typeof FILE_ASSET_SINGLE_REFERENCE_RELATIONS)[number],
    number
  >;

  /** 文件能否被操作人挂到公告上：公告类目、本人上传、没有任何业务引用 */
  export function isAssetAdoptable(
    asset: { category: string; uploaderId: string | null },
    referenceCounts: AssetReferenceCounts,
    operatorId: string,
  ): boolean;

  /** 五个引用关系里任一不为 0 */
  export function hasOtherReferences(referenceCounts: AssetReferenceCounts): boolean;
  ```
- Produces（控制器用）：
  ```ts
  // dto/add-attachment.dto.ts
  export class AddAnnouncementAttachmentDto {
    fileAssetId: string; // 必填，字符串，最长 64
    title?: string;      // 可选，字符串，最长 255
  }
  ```
- Produces（服务签名变更，Task 8 的 e2e 按它调用）：
  ```ts
  // announcement-attachment.service.ts
  async add(announcementId: string, fileAssetId: string, title: string, operatorId: string): Promise<AnnouncementAttachment & { fileAsset: { id: string; originalName: string; size: number; mimeType: string } }>;

  /** 文件记录在各业务关系上的引用数——挂载与删除共用这一个口径 */
  private async countReferences(fileAssetId: string): Promise<AssetReferenceCounts>;
  ```

- [ ] **Step 1: 写失败的测试（判定函数与关系登记守卫）** —— 新建 `attachment-adoption.util.spec.ts`

```ts
import { Prisma } from '@prisma/client';
import {
  ATTACHMENT_ASSET_CATEGORY,
  FILE_ASSET_LIST_REFERENCE_RELATIONS,
  FILE_ASSET_SINGLE_REFERENCE_RELATIONS,
  hasOtherReferences,
  isAssetAdoptable,
} from './attachment-adoption.util';

const NONE = { announcementAttachments: 0, bidDocuments: 0, chatMessages: 0, expertMemos: 0, archiveMeta: 0 };

describe('isAssetAdoptable / hasOtherReferences（审计第 5 处）', () => {
  it('公告类目、本人上传、没有任何引用 → 可以挂载', () => {
    expect(isAssetAdoptable({ category: 'announcement', uploaderId: 'u-1' }, NONE, 'u-1')).toBe(true);
  });

  it.each([
    ['别的类目（证据件）', { category: 'bid_evaluation_handover', uploaderId: 'u-1' }, {}],
    ['别的类目（服务端密封的通用上传）', { category: 'general', uploaderId: 'u-1' }, {}],
    ['他人上传', { category: 'announcement', uploaderId: 'u-2' }, {}],
    ['没有上传人', { category: 'announcement', uploaderId: null }, {}],
    ['已被公告挂载引用', { category: 'announcement', uploaderId: 'u-1' }, { announcementAttachments: 1 }],
    ['已被招标文件引用', { category: 'announcement', uploaderId: 'u-1' }, { bidDocuments: 1 }],
    ['已被聊天消息引用', { category: 'announcement', uploaderId: 'u-1' }, { chatMessages: 1 }],
    ['已被专家备忘引用', { category: 'announcement', uploaderId: 'u-1' }, { expertMemos: 1 }],
    ['已有归档记录', { category: 'announcement', uploaderId: 'u-1' }, { archiveMeta: 1 }],
  ])('%s → 不能挂载', (_name, asset, refs) => {
    expect(isAssetAdoptable(asset as never, { ...NONE, ...refs } as never, 'u-1')).toBe(false);
  });

  it('操作人缺失时一律不能挂载（哪怕文件记录也没有上传人）', () => {
    expect(isAssetAdoptable({ category: 'announcement', uploaderId: null }, NONE, '')).toBe(false);
  });

  it('hasOtherReferences：五个引用关系任一不为 0 即为真', () => {
    expect(hasOtherReferences(NONE)).toBe(false);
    for (const key of [...FILE_ASSET_LIST_REFERENCE_RELATIONS, ...FILE_ASSET_SINGLE_REFERENCE_RELATIONS]) {
      expect(hasOtherReferences({ ...NONE, [key]: 1 })).toBe(true);
    }
  });

  it('类目名是固定常量', () => {
    expect(ATTACHMENT_ASSET_CATEGORY).toBe('announcement');
  });
});

/**
 * 守卫：FileAsset 上新增关系字段时这里先红——那时必须回到 attachment-adoption.util.ts 登记，
 * 并在 AnnouncementAttachmentService.countReferences 的查询里补上，否则新关系引用着的文件会被当成「没人用」。
 * 读的是 Prisma 生成客户端自带的模型元数据（关系字段在元数据里的 kind 是 'object'）。
 */
describe('FileAsset 引用关系登记的守卫', () => {
  const relations = Prisma.dmmf.datamodel.models.find((m) => m.name === 'FileAsset')!.fields.filter((f) => f.kind === 'object');

  it('列表型关系与登记的一致', () => {
    expect(relations.filter((f) => f.isList).map((f) => f.name).sort())
      .toEqual([...FILE_ASSET_LIST_REFERENCE_RELATIONS].sort());
  });

  it('一对一关系除上传人外只有归档记录，且已登记', () => {
    expect(relations.filter((f) => !f.isList).map((f) => f.name).sort())
      .toEqual(['uploader', ...FILE_ASSET_SINGLE_REFERENCE_RELATIONS].sort());
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-adoption`
Expected: FAIL —— `Cannot find module './attachment-adoption.util'`

- [ ] **Step 3: 写失败的测试（服务与请求体）** —— 改 `announcement-attachment.service.spec.ts`

分三处改，共三个代码块：把文件顶部的 `jest.mock('../upload/minio.client', …)` 整段换成第一块（后面的任务都要用这几个桩）；第二块里的 `import` 行放到文件顶部、与现有 import 并列，`NO_REFS` 与 `buildService` 放在 `makeService` 函数之后；第三块（两个 describe）追加到文件末尾。

```ts
jest.mock('../upload/minio.client', () => ({
  minioClient: {
    putObject: jest.fn(),
    getObject: jest.fn(),
    getPartialObject: jest.fn(),
    statObject: jest.fn(),
    removeObject: jest.fn(),
  },
  MINIO_BUCKET: 'test-bucket',
}));
```

```ts
import { AddAnnouncementAttachmentDto } from './dto/add-attachment.dto'; // validateSync 文件顶部已 import，这里只补 DTO

/** 收编、删除、下载用例共用的构造器：fileAsset.findUnique 带不带 _count 回不同的结果 */
const NO_REFS = { announcementAttachments: 0, bidDocuments: 0, chatMessages: 0, expertMemos: 0 };

function buildService(opts: {
  asset?: Record<string, unknown> | null;
  refs?: Partial<typeof NO_REFS>;
  archiveMeta?: { id: string } | null;
} = {}) {
  const prisma = {
    announcement: { findUnique: jest.fn().mockResolvedValue({ id: 'ann-1' }) },
    fileAsset: {
      findUnique: jest.fn().mockImplementation((args: any) =>
        args?.select?._count
          ? Promise.resolve({ _count: { ...NO_REFS, ...opts.refs }, archiveMeta: opts.archiveMeta ?? null })
          : Promise.resolve(
              opts.asset === undefined
                ? { id: 'fa-1', category: 'announcement', uploaderId: 'u-1', originalName: '原文件名.pdf' }
                : opts.asset,
            )),
      create: jest.fn().mockResolvedValue({ id: 'fa-new' }),
      delete: jest.fn().mockResolvedValue({}),
    },
    announcementAttachment: {
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'aa-1' }),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  return { svc: new AnnouncementAttachmentService(prisma as never), prisma };
}
```

```ts
describe('AnnouncementAttachmentService.add — 挂载收编（审计第 5 处）', () => {
  it('本人上传、未被引用的公告类目文件 → 建挂载；标题为空时回落原文件名', async () => {
    const { svc, prisma } = buildService();
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).resolves.toMatchObject({ id: 'aa-1' });
    expect(prisma.announcementAttachment.create).toHaveBeenCalledWith({
      data: { announcementId: 'ann-1', fileAssetId: 'fa-1', title: '原文件名.pdf' },
      include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } },
    });
  });

  it.each([
    ['非公告类目', { category: 'bid_evaluation_handover', uploaderId: 'u-1' }, {}],
    ['他人上传', { category: 'announcement', uploaderId: 'u-2' }, {}],
    ['已被别的公告引用', { category: 'announcement', uploaderId: 'u-1' }, { announcementAttachments: 1 }],
    ['已被招标文件引用', { category: 'announcement', uploaderId: 'u-1' }, { bidDocuments: 1 }],
  ])('%s → 400 ATTACHMENT_ASSET_NOT_ADOPTABLE，不建挂载', async (_name, asset, refs) => {
    const { svc, prisma } = buildService({ asset, refs });
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).rejects.toMatchObject({
      status: 400,
      response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
    });
    expect(prisma.announcementAttachment.create).not.toHaveBeenCalled();
  });

  it('已有归档记录的文件 → 同样不能挂载', async () => {
    const { svc } = buildService({ archiveMeta: { id: 'arc-1' } });
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).rejects.toMatchObject({
      response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
    });
  });

  it('文件记录不存在 → 404 FILE_NOT_FOUND（既有语义不变）', async () => {
    const { svc, prisma } = buildService({ asset: null });
    await expect(svc.add('ann-1', 'nope', '', 'u-1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'FILE_NOT_FOUND' },
    });
    expect(prisma.announcementAttachment.create).not.toHaveBeenCalled();
  });
});

describe('AddAnnouncementAttachmentDto（审计第 5 处：请求体从内联类型改为 DTO）', () => {
  const errorsOf = (body: Record<string, unknown>) => {
    const dto = new AddAnnouncementAttachmentDto();
    Object.assign(dto, body);
    return validateSync(dto, { whitelist: true });
  };

  it('只带 fileAssetId 通过；缺它、或它不是字符串 → 报错', () => {
    expect(errorsOf({ fileAssetId: 'cmabc' })).toHaveLength(0);
    expect(errorsOf({ title: '只有标题' })).not.toHaveLength(0);
    expect(errorsOf({ fileAssetId: 123 })).not.toHaveLength(0);
  });

  it('标题超过 255 字 → 报错', () => {
    expect(errorsOf({ fileAssetId: 'cmabc', title: '标'.repeat(256) })).not.toHaveLength(0);
  });
});
```

- [ ] **Step 4: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-adoption announcement-attachment.service`
Expected: FAIL —— 前一个套件找不到模块；后一个套件编译不过（`add` 还没有第四个入参、DTO 文件不存在）

- [ ] **Step 5: 实现 `attachment-adoption.util.ts`**

按 Interfaces 里的签名建文件，零依赖（不 import Nest、Prisma 客户端、存储）。

- `isAssetAdoptable`：`operatorId` 非空串、`asset.category === ATTACHMENT_ASSET_CATEGORY`、`asset.uploaderId === operatorId`、`!hasOtherReferences(referenceCounts)` 四者同时成立才为真。
- `hasOtherReferences`：五个关系里任一计数大于 0 即为真。

- [ ] **Step 6: 实现 `add` 的挂载闸与 `countReferences`** —— 改 `announcement-attachment.service.ts`

`add` 加第四个入参 `operatorId`。公告不存在、文件记录不存在的两个分支不动；在两者之间加引用计数查询，判定不过就抛 400。`countReferences` 的查询形态如下（一对一的 `archiveMeta` 不进 `_count`，要单独查——已对本地库实跑确认）：

```ts
private async countReferences(fileAssetId: string): Promise<AssetReferenceCounts> {
  const row = await this.prisma.fileAsset.findUnique({
    where: { id: fileAssetId },
    select: {
      _count: { select: { announcementAttachments: true, bidDocuments: true, chatMessages: true, expertMemos: true } },
      archiveMeta: { select: { id: true } },
    },
  });
  return {
    announcementAttachments: row?._count.announcementAttachments ?? 0,
    bidDocuments: row?._count.bidDocuments ?? 0,
    chatMessages: row?._count.chatMessages ?? 0,
    expertMemos: row?._count.expertMemos ?? 0,
    archiveMeta: row?.archiveMeta ? 1 : 0,
  };
}
```

400 的文案固定为：`只能挂载本人上传的公告附件，且不能是已被其它公告或业务引用的文件`。

- [ ] **Step 7: 新建请求体 DTO 并改控制器** —— 新建 `dto/add-attachment.dto.ts`，改 `announcement.controller.ts:152-158`

DTO 两个字段：`fileAssetId` 带 `@IsString() @IsNotEmpty() @MaxLength(64)`，`title` 带 `@IsString() @IsOptional() @MaxLength(255)`。控制器的 `addAttachment` 把内联类型 `body: { fileAssetId: string; title?: string }` 换成 `@Body() body: AddAnnouncementAttachmentDto`，调用改成 `this.attachmentService.add(id, body.fileAssetId, body.title ?? '', user?.sub ?? '')`，并补 import。

- [ ] **Step 8: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest attachment-adoption announcement-attachment.service`
Expected: PASS（两个文件全绿）

- [ ] **Step 9: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/attachment-adoption.util.ts \
  water-erp/apps/api/src/announcement/attachment-adoption.util.spec.ts \
  water-erp/apps/api/src/announcement/dto/add-attachment.dto.ts \
  water-erp/apps/api/src/announcement/announcement-attachment.service.ts \
  water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts \
  water-erp/apps/api/src/announcement/announcement.controller.ts
git commit -m "fix(audit-b1): 第 5 处（一）——公告附件挂载收编：只收本人上传、公告类目、未被引用的文件记录

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 删除挂载不再销毁源文件

封 I4-1 的「删」这一半：修复前删一条公告附件会连带删掉文件记录与对象存储里的对象，绕过上传端点的删除保护——证据件也能借此销毁。

**Files:**
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts`（`remove`，Task 1 之后紧跟在 `attachFromObject` 后面）
- Test: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `ATTACHMENT_ASSET_CATEGORY`、`hasOtherReferences`、`countReferences`。
- Produces: 签名不变（`remove(attachmentId: string): Promise<{ deleted: true }>`）。行为分三种：独占的公告附件删对象再删记录；别的类目或仍被别处引用的只解挂；对象删不掉时保留记录。

- [ ] **Step 1: 写失败的测试** —— 在 `announcement-attachment.service.spec.ts` 末尾追加

```ts
describe('AnnouncementAttachmentService.remove — 只在文件确属这条挂载独占时才删源文件（审计第 5 处）', () => {
  const OWN = { id: 'fa-1', key: 'uploads/2026-11-30/a.pdf', category: 'announcement' };
  const mount = (fileAsset: Record<string, unknown>) => ({ id: 'aa-1', fileAssetId: 'fa-1', fileAsset });
  const removeObject = minioClient.removeObject as jest.Mock;

  beforeEach(() => {
    removeObject.mockReset();
    removeObject.mockResolvedValue(undefined);
  });

  it('本人独占的公告附件：删挂载 → 删对象 → 删文件记录', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.announcementAttachment.delete).toHaveBeenCalledWith({ where: { id: 'aa-1' } });
    expect(removeObject).toHaveBeenCalledWith('test-bucket', OWN.key);
    expect(prisma.fileAsset.delete).toHaveBeenCalledWith({ where: { id: 'fa-1' } });
  });

  it.each([
    ['别的类目（修复前挂进来的证据件）', { id: 'fa-1', key: 'evidence/x.pdf', category: 'bid_evaluation_handover' }, {}],
    ['公告类目，但删掉本挂载后仍被招标文件引用', OWN, { bidDocuments: 1 }],
    ['公告类目，但删掉本挂载后仍有别的公告引用', OWN, { announcementAttachments: 1 }],
  ])('%s → 只解挂：不删对象、不删文件记录', async (_name, fileAsset, refs) => {
    const { svc, prisma } = buildService({ refs });
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(fileAsset));
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.announcementAttachment.delete).toHaveBeenCalledWith({ where: { id: 'aa-1' } });
    expect(removeObject).not.toHaveBeenCalled();
    expect(prisma.fileAsset.delete).not.toHaveBeenCalled();
  });

  it('对象删不掉 → 保留文件记录并告警（不留一个查不到的孤儿对象）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    removeObject.mockRejectedValueOnce(new Error('对象存储不可用'));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.fileAsset.delete).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('对象已删、文件记录删不掉 → 仍返回已删除并告警（挂载行已删，附件对使用者已经不在）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    prisma.fileAsset.delete.mockRejectedValueOnce(new Error('数据库不可用'));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(warn).toHaveBeenCalled();
  });

  it('挂载不存在 → 404 NOT_FOUND', async () => {
    const { svc } = buildService();
    await expect(svc.remove('nope')).rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service`
Expected: FAIL —— 三条「只解挂」失败（修复前 `removeObject` 与 `fileAsset.delete` 总被调用）；「对象删不掉」失败（修复前对象删不掉也照样删文件记录）；「文件记录删不掉」失败（修复前不出声地吞掉、不打告警）

- [ ] **Step 3: 改写 `remove`**

顺序固定，三步都不放进数据库事务：

1. 删挂载行（不变）。
2. 取挂载上的文件记录。没有记录、类目不是 `announcement`、或 `hasOtherReferences(await this.countReferences(asset.id))` 为真——到此为止，只解挂。
3. 这条挂载独占该文件：先删对象存储里的对象，成功了再删 `FileAsset` 行。删对象抛错时打一条 `logger.warn`（带上对象键与原因）就返回，文件记录留着——不留一个查不到的孤儿对象。删 `FileAsset` 行抛错也只告警、照常返回：挂载行已经删了，对使用者来说附件已经不在。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/announcement-attachment.service.ts \
  water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts
git commit -m "fix(audit-b1): 第 5 处（二）——删除公告附件只在文件确属这条挂载独占时才删对象，存量共享型只解挂

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 按文件头识别内容类型

Task 4、5 的地基。仓库里已有一份给合同文件用的魔数核对（`matchesFileContentPolicy`），那份不动——它管的是「扩展名、声明类型、内容三者一致」，行为保持原样；这里加一个独立的识别函数，用测试把两处口径钉在一起。识别规则已在仓库外对合成样本与仓库内 20 个真实文件（pdf / png / jpg / jpeg / webp / docx / xlsx / zip）干跑过。

**Files:**
- Modify: `water-erp/apps/api/src/upload/file-content-policy.ts`（文件末尾追加导出；`matchesFileContentPolicy` 与 `hasExpectedMagic` 不动）
- Create: `water-erp/apps/api/src/upload/file-content-policy.spec.ts`

**Interfaces:**
- Produces（Task 4、5 都用；完整代码在 Step 3，三个导出一起追加）：
  ```ts
  // upload/file-content-policy.ts
  /** 识别得出的十种类型（pdf、四种图片、doc、docx、xls、xlsx、zip） */
  export type DetectedMime;
  /** 按文件头识别内容类型；识别不出（HTML、SVG、XML、文本、空内容…）返回 null。不要求是完整文件——下载时只传前 4KB */
  export function detectMimeByMagic(buffer: Buffer): DetectedMime | null;
  /** 识别清单内各类型对应的存储扩展名（jpeg 是 jpg）；清单外的类型返回 null */
  export function extensionForMime(mime: string): string | null;
  ```

- [ ] **Step 1: 写失败的测试** —— 新建 `file-content-policy.spec.ts`

```ts
import { detectMimeByMagic, extensionForMime, matchesFileContentPolicy, PDF_WORD_IMAGE_MIME_TYPES } from './file-content-policy';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PK = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** [期望类型, 文件头样本] */
const SAMPLES: Array<[string, Buffer]> = [
  ['application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF')],
  ['image/png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR')])],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])],
  ['image/gif', Buffer.from('GIF89a\u0000\u0000')],
  ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 ')])],
  ['application/msword', Buffer.concat([OLE2, Buffer.alloc(512)])],
  ['application/vnd.ms-excel', Buffer.concat([OLE2, Buffer.from('Workbook', 'utf16le'), Buffer.alloc(16)])],
  [DOCX_MIME, Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')])],
  [XLSX_MIME, Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('xl/workbook.xml')])],
  ['application/zip', Buffer.concat([PK, Buffer.from('readme.txt')])],
];

describe('detectMimeByMagic（审计第 5 处）', () => {
  it.each(SAMPLES)('识别 %s', (mime, buffer) => {
    expect(detectMimeByMagic(buffer)).toBe(mime);
  });

  it.each([
    ['HTML', Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>')],
    ['SVG', Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['XML', Buffer.from('<?xml version="1.0"?><root/>')],
    ['纯文本', Buffer.from('采购公告正文')],
    ['CSV', Buffer.from('a,b\n1,2\n')],
    ['空内容', Buffer.alloc(0)],
    ['魔数不满五字节的 %PDF', Buffer.from('%PDF')],
    ['RIFF 但不是 WEBP（WAV 音频）', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])],
  ])('%s → null（不能内联的类型一律识别不出）', (_name, buffer) => {
    expect(detectMimeByMagic(buffer)).toBeNull();
  });

  it('只看文件头：同一个样本只给前 4KB 结果不变', () => {
    const docx = Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml'), Buffer.alloc(9000)]);
    expect(detectMimeByMagic(docx.subarray(0, 4096))).toBe(DOCX_MIME);
  });

  it('extensionForMime：清单内给扩展名（jpeg 是 jpg），清单外给 null', () => {
    expect(extensionForMime('application/pdf')).toBe('pdf');
    expect(extensionForMime('image/jpeg')).toBe('jpg');
    expect(extensionForMime(DOCX_MIME)).toBe('docx');
    expect(extensionForMime(XLSX_MIME)).toBe('xlsx');
    expect(extensionForMime('application/vnd.ms-excel')).toBe('xls');
    expect(extensionForMime('text/html')).toBeNull();
    expect(extensionForMime('application/octet-stream')).toBeNull();
  });

  it('合同文件内容闸认的五种类型，识别结果与它一致（两处口径不分叉）', () => {
    const cases: Array<[string, string, Buffer]> = [
      ['a.pdf', 'application/pdf', SAMPLES[0][1]],
      ['a.doc', 'application/msword', SAMPLES[5][1]],
      ['a.docx', DOCX_MIME, SAMPLES[7][1]],
      ['a.jpg', 'image/jpeg', SAMPLES[2][1]],
      ['a.png', 'image/png', SAMPLES[1][1]],
    ];
    for (const [originalname, mimetype, buffer] of cases) {
      expect(matchesFileContentPolicy({ originalname, mimetype, buffer }, PDF_WORD_IMAGE_MIME_TYPES)).toBe(true);
      expect(detectMimeByMagic(buffer)).toBe(mimetype);
    }
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest file-content-policy`
Expected: FAIL —— 编译不过（`Module has no exported member 'detectMimeByMagic'`）

- [ ] **Step 3: 实现 `detectMimeByMagic` 与 `extensionForMime`** —— 在 `file-content-policy.ts` 末尾追加下面全部内容

三个导出（类型与两个函数）都在这段里，原样落文件。判定顺序与样本一一对应；OLE2 容器只分得出 Word 与 Excel 两种（含 UTF-16LE 的 `Workbook` 记 Excel，其余记 Word），OOXML 容器按 `word/`、`xl/` 分，分不出的记 zip：

```ts
/** 识别得出的十种类型（pdf、四种图片、doc、docx、xls、xlsx、zip） */
export type DetectedMime =
  | 'application/pdf'
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'application/msword'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.ms-excel'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'application/zip';

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGICS = ['PK\x03\x04', 'PK\x05\x06', 'PK\x07\x08'];

export function detectMimeByMagic(buffer: Buffer): DetectedMime | null {
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefix(buffer, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (hasPrefix(buffer, OLE2_MAGIC)) {
    return buffer.includes(Buffer.from('Workbook', 'utf16le')) ? 'application/vnd.ms-excel' : 'application/msword';
  }
  if (ZIP_MAGICS.includes(buffer.subarray(0, 4).toString('latin1'))) {
    if (buffer.includes(Buffer.from('[Content_Types].xml'))) {
      if (buffer.includes(Buffer.from('word/'))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (buffer.includes(Buffer.from('xl/'))) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    }
    return 'application/zip';
  }
  return null;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/zip': 'zip',
};

export function extensionForMime(mime: string): string | null {
  return EXTENSION_BY_MIME[mime] ?? null;
}
```

- [ ] **Step 4: 跑测试确认通过，并确认合同文件内容闸没有回归**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest file-content-policy upload.service registration-upload attachment-rules`
Expected: PASS（新 spec 全绿；`upload.service`、`registration-upload` 两个存量套件的失败数与动手前相同——没有新增失败）

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/upload/file-content-policy.ts water-erp/apps/api/src/upload/file-content-policy.spec.ts
git commit -m "fix(audit-b1): 第 5 处（三）——新增按文件头识别内容类型（pdf/图片/Office/压缩包），识别不出返回空

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 下载按文件头识别，不再信行内存的类型

封 I5-1。修复前下载响应的类型与「内联还是附件」都取自文件记录里的 `mimeType`，而它来自上传时的自报；存量附件行因此可能把 HTML 当网页在同源里渲染。在下载时识别而不是入库时订正，是为了覆盖存量附件、不必跑脚本。

**Files:**
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts`（`stream`，响应头一段，:193-198）与顶部 import
- Test: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`

**Interfaces:**
- Consumes: Task 3 的 `detectMimeByMagic`；`announcement/bid-document.crypto.ts` 已有的 `streamToBuffer(stream)`。
- Produces: 签名不变。响应头规则见 Global Constraints；对象不在存储里抛 404 `FILE_MISSING`。

- [ ] **Step 1: 写失败的测试** —— 在 spec 文件顶部补 `import { PassThrough, Readable } from 'node:stream';`，末尾追加

```ts
describe('AnnouncementAttachmentService.stream — 按文件头识别（审计第 5 处）', () => {
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');
  const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
  const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const statObject = minioClient.statObject as jest.Mock;
  const getPartialObject = minioClient.getPartialObject as jest.Mock;
  const getObject = minioClient.getObject as jest.Mock;

  const LIVE_ANNOUNCEMENT = { id: 'ann-1', status: 'PUBLISHED', publicityEnd: null, dataClass: null, relatedProjectCode: null, metadata: {} };

  /** 造一条已发布公告上的附件并下载；realSize 是对象存储里对象的真实大小 */
  const serve = async (fileAsset: Record<string, unknown>, content: Buffer, realSize = content.length) => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({ id: 'aa-1', fileAsset, announcement: LIVE_ANNOUNCEMENT });
    statObject.mockResolvedValue({ size: realSize });
    getPartialObject.mockResolvedValue(Readable.from([content]));
    getObject.mockResolvedValue(Readable.from([content]));
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    res.resume();
    await svc.stream('aa-1', res, undefined);
    return res;
  };

  beforeEach(() => {
    [statObject, getPartialObject, getObject].forEach((mock) => mock.mockReset());
  });

  it('内容是 PDF → 内联打开；类型取识别结果，长度取对象实际大小而不是行内的 size', async () => {
    const res = await serve({ id: 'fa-1', key: 'uploads/x.pdf', originalName: '附件.pdf', mimeType: 'application/pdf', size: 1 }, PDF);
    expect(getPartialObject).toHaveBeenCalledWith('test-bucket', 'uploads/x.pdf', 0, PDF.length);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'inline; filename="%E9%99%84%E4%BB%B6.pdf"');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', String(PDF.length));
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  });

  it('行内自报的类型不可信：声明 octet-stream、内容是 PDF → 照样内联打开', async () => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName: 'a.pdf', mimeType: 'application/octet-stream', size: PDF.length }, PDF);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringMatching(/^inline;/));
  });

  it.each([
    ['自报 text/html 的 HTML', 'text/html', 'evil.pdf', HTML],
    ['自报 image/svg+xml 的 SVG', 'image/svg+xml', 'evil.svg', SVG],
    ['自报 application/pdf 的 HTML', 'application/pdf', 'evil.pdf', HTML],
    ['Word 文档', DOCX_MIME, '文件.docx', DOCX],
  ])('%s → 按附件下载', async (_name, declared, originalName, content) => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName, mimeType: declared, size: content.length }, content);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `attachment; filename="${encodeURIComponent(originalName)}"`);
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  });

  it('只取文件头 4KB 来识别：大文件不会整个读进内存', async () => {
    await serve({ id: 'fa-1', key: 'k', originalName: '大.pdf', mimeType: 'application/pdf', size: 99 }, PDF, 99 * 1024 * 1024);
    expect(getPartialObject).toHaveBeenCalledWith('test-bucket', 'k', 0, 4096);
  });

  it('空文件：不取文件头，按附件下发、长度 0', async () => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName: '空.pdf', mimeType: 'application/pdf', size: 0 }, PDF, 0);
    expect(getPartialObject).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', '0');
  });

  it('对象已不在存储里 → 404 FILE_MISSING：不写任何响应头、不取对象', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({
      id: 'aa-1',
      fileAsset: { id: 'fa-1', key: 'gone.pdf', originalName: 'gone.pdf', mimeType: 'application/pdf', size: 5 },
      announcement: LIVE_ANNOUNCEMENT,
    });
    statObject.mockRejectedValue(Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' }));
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    await expect(svc.stream('aa-1', res, undefined)).rejects.toMatchObject({ status: 404, response: { code: 'FILE_MISSING' } });
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(getPartialObject).not.toHaveBeenCalled();
    expect(getObject).not.toHaveBeenCalled();
  });

  it('公告已下线：可见性闸门在前，不碰对象存储（既有口径）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({
      id: 'aa-1',
      fileAsset: { id: 'fa-1', key: 'k', originalName: 'a.pdf', mimeType: 'application/pdf', size: PDF.length },
      announcement: { ...LIVE_ANNOUNCEMENT, status: 'ARCHIVED' },
    });
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    await expect(svc.stream('aa-1', res, undefined)).rejects.toMatchObject({ response: { code: 'OFFLINED' } });
    expect(statObject).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service`
Expected: FAIL —— 新 describe 里除「公告已下线」外全部失败（响应头还是行内自报的类型，`statObject` 也没被调用）

- [ ] **Step 3: 改 `stream` 的响应头一段**

顶部补 import：`detectMimeByMagic`（`../upload/file-content-policy`）、`streamToBuffer`（`./bid-document.crypto`）。`assertDownloadable` 调用之后、取整对象之前，换成下面这段（`X-Content-Type-Options` 是新增的头；其余三个头的取值规则变了）：

```ts
const PUBLIC_INLINE_MIME_TYPES: ReadonlySet<string> = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const SNIFF_BYTES = 4096;
```

```ts
const fa = att.fileAsset;
// 长度取对象实际大小：存量行的 size 曾取自请求，与对象不符会让下载被截断或挂起
const stat = await minioClient.statObject(MINIO_BUCKET, fa.key).catch((e: { code?: string }) => {
  if (e?.code === 'NoSuchKey' || e?.code === 'NotFound') {
    throw new NotFoundException({ error: '附件文件不存在', code: 'FILE_MISSING' });
  }
  throw e;
});
const size = Number(stat.size ?? 0);
const head = size > 0
  ? await streamToBuffer(await minioClient.getPartialObject(MINIO_BUCKET, fa.key, 0, Math.min(SNIFF_BYTES, size)))
  : Buffer.alloc(0);
// 类型只认文件头：行内的 mimeType 是上传时的自报，存量行可能把网页脚本存成了「PDF」
const detected = detectMimeByMagic(head);
const inlineType = detected && PUBLIC_INLINE_MIME_TYPES.has(detected) ? detected : null;
res.setHeader('X-Content-Type-Options', 'nosniff');
res.setHeader('Content-Type', inlineType ?? 'application/octet-stream');
res.setHeader('Content-Length', String(size));
res.setHeader('Content-Disposition', `${inlineType ? 'inline' : 'attachment'}; filename="${encodeURIComponent(fa.originalName)}"`);
```

后面取整对象并 `pipe` 的两行不变。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/announcement-attachment.service.ts \
  water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts
git commit -m "fix(audit-b1): 第 5 处（四）——公告附件下载按文件头识别：只有 PDF 与图片内联，其余按附件下载并禁用类型嗅探

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: `from-object` 的类型、大小、键扩展名取自内容

封 I5-1 的入库一半。`POST /announcements/:id/attachments/from-object` 把一份项目采购文件复制成公告附件，修复前类型与大小都取自请求、键的扩展名取自请求里的文件名——可以造出「叫 `.pdf`、报 `text/html`、内容是网页脚本」的公开附件。这个端点自 2026-11-05 起没有任何前端调用方（见文末「留给用户裁定」），按设计加固保留。

**Files:**
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts`（`attachFromObject` 的入参类型与 :78-97）
- Modify: `water-erp/apps/api/src/announcement/dto/attach-from-object.dto.ts:6-31`
- Test: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`

**Interfaces:**
- Consumes: Task 3 的 `detectMimeByMagic`、`extensionForMime`。
- Produces: `attachFromObject(announcementId, dto: { objectKey: string; fileName?: string; title?: string }, userId?: string)`——入参类型去掉 `mimeType` 与 `size`；`AttachFromObjectDto` 同步删掉这两个字段。

- [ ] **Step 1: 写失败的测试** —— 改 spec 里第一条用例的样本与断言，末尾追加一个 describe

第一条用例（「本地 miss + MinIO 副本命中 → 引用成功」）整条换成下面这段（`const DOCX` 与 `it` 都放在它原来的位置，下一条用例「两轨皆失」之前）——样本从 `Buffer.from('docx-copy')` 换成真实的 Word 文件头，存进去的大小与类型跟着变：

```ts
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);

it('本地 miss + MinIO 副本命中 → 引用成功（putObject + 落 FileAsset/AnnouncementAttachment）', async () => {
  readBufferMock.mockResolvedValue(DOCX);
  const svc = makeService();

  const out = await svc.attachFromObject('ann-1', DTO, 'u-1');

  expect(minioClient.putObject).toHaveBeenCalledWith(
    'test-bucket',
    expect.stringMatching(/^uploads\/\d{4}-\d{2}-\d{2}\/.+\.docx$/),
    DOCX,
    DOCX.length,
    expect.objectContaining({ 'Content-Type': DTO.mimeType }),
  );
  expect(out).toMatchObject({ id: 'aa-1' });
});
```

末尾追加：

```ts
describe('AnnouncementAttachmentService.attachFromObject — 类型、大小、键扩展名取自内容（审计第 5 处）', () => {
  const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
  const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  beforeEach(() => {
    readBufferMock.mockReset();
    (minioClient.putObject as jest.Mock).mockReset();
  });

  it('声明 text/html 的网页脚本：存成 octet-stream、键 .bin、大小取实际字节数（入参 size 被忽略）', async () => {
    readBufferMock.mockResolvedValue(HTML);
    const { svc, prisma } = buildService();
    // 多带 mimeType、size 两个已作废的入参：旧客户端还会发它们
    const dto = { objectKey: 'project-management/600-x-evil.pdf', fileName: 'evil.pdf', title: '采购文件', mimeType: 'text/html', size: 1 };

    await svc.attachFromObject('ann-1', dto, 'u-1');

    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket',
      expect.stringMatching(/^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.bin$/),
      HTML,
      HTML.length,
      { 'Content-Type': 'application/octet-stream' },
    );
    expect(prisma.fileAsset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        mimeType: 'application/octet-stream', size: HTML.length, originalName: 'evil.pdf', category: 'announcement', uploaderId: 'u-1',
      }),
    });
  });

  it('内容是 Word 文档、文件名却叫 .pdf → 按 docx 存（键 .docx）', async () => {
    readBufferMock.mockResolvedValue(DOCX);
    const { svc } = buildService();
    await svc.attachFromObject('ann-1', { objectKey: 'project-management/600-x-采购文件.pdf', fileName: '采购文件.pdf' }, 'u-1');
    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket', expect.stringMatching(/\.docx$/), DOCX, DOCX.length, { 'Content-Type': DOCX_MIME },
    );
  });

  it('内容是 PDF、声明却是 text/html → 仍按 PDF 存（内容优先）', async () => {
    readBufferMock.mockResolvedValue(Buffer.from('%PDF-1.4\n%%EOF'));
    const { svc } = buildService();
    const dto = { objectKey: 'project-management/600-x-a.pdf', fileName: 'a.pdf', mimeType: 'text/html' };
    await svc.attachFromObject('ann-1', dto, 'u-1');
    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket', expect.stringMatching(/\.pdf$/), expect.any(Buffer), expect.any(Number), { 'Content-Type': 'application/pdf' },
    );
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service`
Expected: FAIL —— 新 describe 里三条全失败（存的类型还是入参的、键的扩展名还取自文件名、大小还取 `dto.size`）；首条改过样本的用例本来就该通过。入参类型里的多余字段在实现之前只是多余属性，不报编译错

- [ ] **Step 3: 改 `attachFromObject` 与 DTO**

服务方法入参类型改成 `{ objectKey: string; fileName?: string; title?: string }`。原来四行（`baseName`、`ext`、`key`、`mimeType`）换成三行，`fileAsset.create` 的 `size` 改成 `buffer.length`：

```ts
const baseName = dto.fileName || dto.objectKey;
// 类型只认文件头（审计第 5 处）：入参的 mimeType、size 不再参与
const mimeType = detectMimeByMagic(buffer) ?? 'application/octet-stream';
const key = `uploads/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${extensionForMime(mimeType) ?? 'bin'}`;
```

DTO 删掉 `mimeType`、`size` 两个属性，import 里的 `IsInt`、`Min` 一并删掉；文件头注释补一句「类型与大小由服务端按内容判定（2026-11-30）」。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: PASS，类型检查 0 错

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/announcement-attachment.service.ts \
  water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts \
  water-erp/apps/api/src/announcement/dto/attach-from-object.dto.ts
git commit -m "fix(audit-b1): 第 5 处（五）——from-object 的类型、大小、键扩展名取自内容，不再收请求里的 mimeType 与 size

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: 公开投影的纯函数与门户契约用例

封 I3-1、I3-2 的地基。把「公告整行减去招标文件」换成白名单投影，做成一个不依赖 Nest、Prisma、存储的纯函数模块，Task 7 的四个出口都走它。

白名单不是凭印象列的——下面的用例直接读两个门户的源码做契约。盘点结论：

- 两个门户的「关键信息」字段表各 43 个键，两张表完全相同；
- 表外两个门户还直接读 `downloadPeriod`、`objectionContact`（详情页异议联系方式与下载期）——合计 45 个 metadata 键；
- 标题壳仍要 `projectCode`（两个门户的提示页上方显示项目编号）与 `deadline`（:3002 首页特色卡片显示报名截止）；
- 两个门户都不读 `metadata.visibility`：定向标记是 `supplierList` 另加的**顶层** `visibility`（:3004 公告列表读 `a.visibility`）。

**Files:**
- Create: `water-erp/apps/api/src/announcement/public-projection.ts`
- Create: `water-erp/apps/api/src/announcement/public-projection.spec.ts`

**Interfaces:**
- Produces（Task 7 用）：
  ```ts
  // public-projection.ts（完整代码在 Step 3，这里只列 Task 7 要用的两个签名）
  export function projectForPublic(a: Row, overrides?: PublicProjectionOverrides): PublicAnnouncement;
  export function titleOnlyShellForPublic(a: Row, offlinedReason: PublicOfflinedReason, overrides?: PublicProjectionOverrides): PublicAnnouncement;
  ```
  `Row` 是文件内部的类型别名（`Record<string, any>`，不导出）；`PublicProjectionOverrides`（`content?`、`visibility?`）、`PublicAnnouncement`、`PublicOfflinedReason` 是同文件导出的类型。两个函数都不修改入参、不读环境；`overrides.content` 是调用方归一后的正文，不传则取行里的原值。

- [ ] **Step 1: 写失败的测试** —— 新建 `public-projection.spec.ts`

```ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PUBLIC_ANNOUNCEMENT_METADATA_KEYS,
  SHELL_ANNOUNCEMENT_METADATA_KEYS,
  projectForPublic,
  titleOnlyShellForPublic,
} from './public-projection';

const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'];
const SHELL_KEYS = LIVE_KEYS.filter((k) => k !== 'attachments').concat(['offlinedReason', 'titleOnly']);
const sortedKeys = (row: object) => Object.keys(row).sort();

/** 一条「什么都有」的公告行：管理端才该见的列、敏感的 metadata、招标文件、带存储键的附件、一条坏附件行 */
const ROW = {
  id: 'w1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: '<p>正文</p>', summary: 's', aiSummary: 'a',
  publishDate: '2026-11-01T00:00:00.000Z', publicityEnd: null, viewCount: 7, relatedProjectCode: 'P-1', companyName: '某公司', isTop: true,
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', authorId: 'u-9', companyId: 'co-9',
  dataClass: 'public_mandatory', dataDomain: 'trade',
  metadata: {
    projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z',
    downloadPassword: 'pw', restrictedSupplierIds: ['S1'], recycle: { by: '张三' }, selectedTenderObjectKey: 'project-management/x', contactEmail: 'a@b.c',
  },
  attachments: [
    { id: 'att1', title: '附件', announcementId: 'w1', fileAssetId: 'fa1', createdAt: 'x', fileAsset: { id: 'fa1', key: 'uploads/x.pdf', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } },
    { id: 'att2', title: '坏行（没有文件记录）' },
  ],
  bidDocument: { id: 'bd', title: '招标文件' },
};
const KEEP = { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z' };

describe('projectForPublic — 在投公告（审计第 5 处）', () => {
  const live = projectForPublic(ROW, { content: ROW.content });

  it('顶层只出 16 个键', () => {
    expect(sortedKeys(live)).toEqual([...LIVE_KEYS].sort());
  });

  it('metadata 只出白名单键', () => {
    expect(live.metadata).toEqual(KEEP);
  });

  it('附件只出 id、title 与文件记录的 id/原名/大小/类型；坏行跳过', () => {
    expect(live.attachments).toEqual([
      { id: 'att1', title: '附件', fileAsset: { id: 'fa1', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } },
    ]);
  });

  it('壳字段与 visibility 不出现', () => {
    expect(live).not.toHaveProperty('titleOnly');
    expect(live).not.toHaveProperty('offlinedReason');
    expect(live).not.toHaveProperty('visibility');
  });

  it('正文用调用方传入的版本；不传则取行里的原值', () => {
    expect(projectForPublic(ROW, { content: '<p>归一后</p>' }).content).toBe('<p>归一后</p>');
    expect(projectForPublic(ROW).content).toBe('<p>正文</p>');
  });
});

describe('titleOnlyShellForPublic — 已下线标题壳', () => {
  it('顶层键：在投公告去掉 attachments，加 titleOnly、offlinedReason', () => {
    expect(sortedKeys(titleOnlyShellForPublic(ROW, 'OFFLINED'))).toEqual([...SHELL_KEYS].sort());
  });

  it('正文、摘要、AI 摘要清空', () => {
    const shell = titleOnlyShellForPublic(ROW, 'PUBLICITY_ENDED', { content: '<p>不该出现</p>' });
    expect([shell.content, shell.summary, shell.aiSummary]).toEqual(['', null, null]);
    expect(shell.offlinedReason).toBe('PUBLICITY_ENDED');
  });

  it('metadata 只出 projectCode 与 deadline', () => {
    expect(titleOnlyShellForPublic(ROW, 'RECYCLED').metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
  });

  it('供应商视角另带 visibility', () => {
    const shell = titleOnlyShellForPublic(ROW, 'PUBLICITY_ENDED', { visibility: 'RESTRICTED' });
    expect(shell.visibility).toBe('RESTRICTED');
    expect(sortedKeys(shell)).toEqual([...SHELL_KEYS, 'visibility'].sort());
  });
});

describe('投影的边界', () => {
  it.each([
    ['null', null],
    ['数组', ['a']],
    ['字符串', 'x'],
  ])('metadata 是%s（存量脏数据）→ 投影成 {}，不报错', (_name, metadata) => {
    expect(projectForPublic({ ...ROW, metadata }).metadata).toEqual({});
    expect(titleOnlyShellForPublic({ ...ROW, metadata }, 'OFFLINED').metadata).toEqual({});
  });

  it('metadata 里的 __proto__ 键不被带出', () => {
    const metadata = JSON.parse('{"__proto__":{"polluted":1},"budget":"1"}');
    expect(Object.keys(projectForPublic({ ...ROW, metadata }).metadata)).toEqual(['budget']);
  });

  it('缺字段的行不报错：空值按类型给默认', () => {
    expect(projectForPublic({ id: 'x', title: 'y', type: 'POLICY', status: 'PUBLISHED' })).toEqual({
      id: 'x', title: 'y', type: 'POLICY', status: 'PUBLISHED', summary: null, content: '', aiSummary: null,
      publishDate: null, publicityEnd: null, viewCount: 0, relatedProjectCode: null, companyName: null, isTop: false,
      createdAt: null, attachments: [], metadata: {},
    });
  });

  it('白名单 45 个键，敏感键一个都不在', () => {
    expect(PUBLIC_ANNOUNCEMENT_METADATA_KEYS.size).toBe(45);
    expect([...SHELL_ANNOUNCEMENT_METADATA_KEYS].sort()).toEqual(['deadline', 'projectCode']);
    const sensitive = ['downloadPassword', 'restrictedSupplierIds', 'recycle', 'selectedTenderObjectKey', 'selectedTenderFileName', 'sunshinePublish', 'scheduledPublishError', 'scheduledPublishDate', 'contactEmail', 'contactPhone', 'supervisionContact', 'projectOverview', 'visibility', 'notifyOnPublish', 'winCandidates', 'announcementStart', 'announcementEnd'];
    expect(sensitive.filter((k) => PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  it('壳的两个键都在白名单内', () => {
    expect([...SHELL_ANNOUNCEMENT_METADATA_KEYS].every((k) => PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toBe(true);
  });
});

/**
 * 门户契约：白名单必须盖住 :3002 与 :3004 实际读取的字段（读的是两个门户的源码）。
 * 门户加了展示字段而这里红了——先确认那个字段该不该公开，该就加进白名单，并在上面的条数断言里改数。
 */
describe('门户契约：白名单盖住两个门户实际读取的字段', () => {
  const APPS = resolve(__dirname, '../../../');
  /** [字段表所在文件, 字段表声明处的标记] */
  const TABLES: Array<[string, string]> = [
    ['public-portal/src/lib/announcements.ts', 'export const ANNOUNCEMENT_TYPE_META'],
    ['supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx', 'const ANNO_TYPE_META'],
  ];
  /** 字段表对象字面量里的键：从声明处截到第一个顶格的 `};`——同一文件里类型页签表的 key 是公告类型，不能算 */
  const tableKeysOf = (source: string, marker: string): Set<string> => {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`没找到字段表声明：${marker}`);
    const block = source.slice(start, source.indexOf('\n};', start));
    const keys = new Set<string>();
    const re = /\bkey:\s*['"]([A-Za-z0-9_]+)['"]/g;
    for (let m = re.exec(block); m; m = re.exec(block)) keys.add(m[1]);
    return keys;
  };
  const [publicTable, supplierTable] = TABLES.map(([file, marker]) => tableKeysOf(readFileSync(resolve(APPS, file), 'utf8'), marker));

  it('两张字段表的键完全相同', () => {
    expect([...publicTable].filter((k) => !supplierTable.has(k))).toEqual([]);
    expect([...supplierTable].filter((k) => !publicTable.has(k))).toEqual([]);
  });

  it('字段表的键都在白名单内', () => {
    expect([...publicTable].filter((k) => !PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  it('白名单里没有字段表之外的闲置键——只多两个门户在表外直接读取的键', () => {
    expect([...PUBLIC_ANNOUNCEMENT_METADATA_KEYS].filter((k) => !publicTable.has(k)).sort()).toEqual(['downloadPeriod', 'objectionContact']);
  });

  it.each([
    ['门户详情页', 'public-portal/src/app/announcements/[id]/page.tsx'],
    ['供应商门户详情页', 'supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx'],
  ])('%s在字段表之外直接读取的 metadata 键都在白名单内', (_name, file) => {
    const source = readFileSync(resolve(APPS, file), 'utf8');
    const reads = new Set<string>();
    const re = /\b(?:meta|metaFields\.meta|item\.metadata\??|announcement\.metadata \|\| \{\}\))\.([A-Za-z_]\w*)/g;
    for (let m = re.exec(source); m; m = re.exec(source)) reads.add(m[1]);
    expect(reads.size).toBeGreaterThan(0);
    expect([...reads].filter((k) => !PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  it('门户首页卡片的报名截止读 metadata.deadline（所以标题壳仍下发它）', () => {
    expect(readFileSync(resolve(APPS, TABLES[0][0]), 'utf8')).toMatch(/\ba\?\.metadata\?\.deadline\b/);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest public-projection`
Expected: FAIL —— `Cannot find module './public-projection'`

- [ ] **Step 3: 实现 `public-projection.ts`** —— 新建文件，内容如下（白名单的 45 个键就在这里，别处不再列）

```ts
/**
 * 公开端白名单投影（2026-11-24 审计第 5 处，封 I3-1、I3-2）。
 * `publicList`、`getPublic`、`supplierList` 与标题壳四个出口都只出这里的字段——公告整行不再外发。
 * 纯函数：不依赖 Nest、Prisma、存储。门户新增展示字段时先加进白名单（public-projection.spec.ts 读门户源码做契约）。
 */

/** 两个门户「关键信息」字段表里的 43 个键，加表外直接读取的 downloadPeriod、objectionContact */
export const PUBLIC_ANNOUNCEMENT_METADATA_KEYS: ReadonlySet<string> = new Set([
  'projectCode', 'relatedAnnouncementTitle', 'changes', 'newOpenTime', 'newDeadline', 'method', 'budget',
  'downloadDeadline', 'deadline', 'openTime', 'contact', 'downloadMode', 'requirements', 'applyDeadline',
  'documents', 'validUntil', 'title', 'winner', 'amount', 'period', 'publicityPeriod', 'objection',
  'bidder1Name', 'bidder1Price', 'remark', 'contractCode', 'supplierName', 'signedAt', 'result',
  'changeRound', 'sourceAnnouncement', 'changeReason', 'quality', 'experts', 'docNo', 'issuer',
  'effectiveDate', 'status', 'scope', 'impactScope', 'schedule', 'guide', 'support',
  'downloadPeriod', 'objectionContact',
]);

/** 已下线标题壳仍下发的 metadata 键：两个门户的提示页上方显示项目编号，门户首页卡片显示报名截止 */
export const SHELL_ANNOUNCEMENT_METADATA_KEYS: ReadonlySet<string> = new Set(['projectCode', 'deadline']);

export type PublicOfflinedReason = 'PUBLICITY_ENDED' | 'OFFLINED' | 'RECYCLED';

export interface PublicAttachment {
  id: string;
  title: string;
  fileAsset: { id: string; originalName: string; size: number; mimeType: string };
}

export interface PublicAnnouncement {
  id: string;
  title: string;
  type: string;
  status: string;
  summary: string | null;
  content: string;
  aiSummary: string | null;
  publishDate: unknown;
  publicityEnd: unknown;
  viewCount: number;
  relatedProjectCode: string | null;
  companyName: string | null;
  isTop: boolean;
  createdAt: unknown;
  attachments?: PublicAttachment[];
  metadata: Record<string, unknown>;
  titleOnly?: true;
  offlinedReason?: PublicOfflinedReason;
  /** 供应商视角列表另带：定向公告对被选供应商可见的标记 */
  visibility?: 'PUBLIC' | 'RESTRICTED';
}

export interface PublicProjectionOverrides {
  /** 调用方归一后的正文 */
  content?: string;
  visibility?: 'PUBLIC' | 'RESTRICTED';
}

type Row = Record<string, any>;

function pickMetadata(metadata: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(metadata as Record<string, unknown>)) {
    if (allowed.has(key)) out[key] = (metadata as Record<string, unknown>)[key];
  }
  return out;
}

function projectAttachments(value: unknown): PublicAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: PublicAttachment[] = [];
  for (const att of value as Row[]) {
    if (!att?.id || !att.fileAsset?.id) continue;
    const fa = att.fileAsset;
    out.push({
      id: att.id,
      title: String(att.title ?? ''),
      fileAsset: { id: fa.id, originalName: String(fa.originalName ?? ''), size: Number(fa.size ?? 0), mimeType: String(fa.mimeType ?? 'application/octet-stream') },
    });
  }
  return out;
}

/** 在投公告与标题壳共有的部分：不含附件（壳不带，在投公告另加） */
function projectBase(a: Row, overrides: PublicProjectionOverrides): PublicAnnouncement {
  const out: PublicAnnouncement = {
    id: a.id,
    title: a.title,
    type: a.type,
    status: a.status,
    summary: a.summary ?? null,
    content: overrides.content ?? a.content ?? '',
    aiSummary: a.aiSummary ?? null,
    publishDate: a.publishDate ?? null,
    publicityEnd: a.publicityEnd ?? null,
    viewCount: a.viewCount ?? 0,
    relatedProjectCode: a.relatedProjectCode ?? null,
    companyName: a.companyName ?? null,
    isTop: a.isTop === true,
    createdAt: a.createdAt ?? null,
    metadata: {},
  };
  if (overrides.visibility) out.visibility = overrides.visibility;
  return out;
}

export function projectForPublic(a: Row, overrides: PublicProjectionOverrides = {}): PublicAnnouncement {
  return {
    ...projectBase(a, overrides),
    attachments: projectAttachments(a.attachments),
    metadata: pickMetadata(a.metadata, PUBLIC_ANNOUNCEMENT_METADATA_KEYS),
  };
}

export function titleOnlyShellForPublic(
  a: Row,
  offlinedReason: PublicOfflinedReason,
  overrides: PublicProjectionOverrides = {},
): PublicAnnouncement {
  return {
    ...projectBase(a, overrides),
    content: '',
    summary: null,
    aiSummary: null,
    metadata: pickMetadata(a.metadata, SHELL_ANNOUNCEMENT_METADATA_KEYS),
    titleOnly: true,
    offlinedReason,
  };
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest public-projection`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/public-projection.ts water-erp/apps/api/src/announcement/public-projection.spec.ts
git commit -m "fix(audit-b1): 第 5 处（六）——公开端白名单投影的纯函数，附两个门户实际读取字段的契约用例

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 四个公开出口接上投影

`publicList`、`getPublic`、`supplierList` 与标题壳四个出口都改走 Task 6 的投影；`stripForPublic` 与 `titleOnlyStub` 两个旧方法删掉。三道可见性闸门（数据分级、定向、未发布）一行不动——它们本来就在投影之前。

**Files:**
- Modify: `water-erp/apps/api/src/announcement/announcement.service.ts`（`publicList` :608-618、`supplierList` :628-666、`titleOnlyStub` :687-690、`getPublic` :704-755、`stripForPublic` :758-761、顶部 import）
- Test: `water-erp/apps/api/src/announcement/announcement.service.spec.ts`（文件末尾追加）

**Interfaces:**
- Consumes: Task 6 的 `projectForPublic`、`titleOnlyShellForPublic`。
- Produces: 三个公开方法的签名不变；返回值从公告整行变成 `PublicAnnouncement`（`supplierList` 的每行另带 `visibility`）。

- [ ] **Step 1: 写失败的测试** —— 在 `announcement.service.spec.ts` 末尾追加

```ts
describe('AnnouncementService — 公开端白名单投影（审计第 5 处）', () => {
  let service: AnnouncementService;
  let prisma: any;

  /** 一条「什么都有」的公告行：管理端才该见的列、敏感的 metadata、招标文件、带存储键的附件 */
  const FULL_ROW = {
    id: 'w1', title: '标题', type: 'BID_NOTICE', status: 'PUBLISHED',
    content: '<p>正文</p><p>第二段</p>', summary: '摘要', aiSummary: 'AI 摘要',
    publishDate: new Date('2026-11-01T00:00:00Z'), publicityEnd: null, viewCount: 7,
    relatedProjectCode: 'P-1', companyName: '某公司', isTop: true, createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-02T00:00:00Z'), authorId: 'u-9', companyId: 'co-9', dataClass: 'public_mandatory', dataDomain: 'trade',
    metadata: { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z', downloadPassword: 'pw', restrictedSupplierIds: ['S1'], recycle: { by: '张三' } },
    attachments: [{ id: 'att1', title: '附件', announcementId: 'w1', fileAssetId: 'fa1', createdAt: 'x', fileAsset: { id: 'fa1', key: 'uploads/x.pdf', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } }],
    bidDocument: { id: 'bd', title: '招标文件' },
  };
  const sortedKeys = (row: object) => Object.keys(row).sort();
  const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'].sort();
  const SHELL_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'metadata', 'titleOnly', 'offlinedReason'].sort();
  const KEEP = { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z' };
  /** 修复前会随整行外发的东西 */
  const LEAKS = ['downloadPassword', 'restrictedSupplierIds', 'recycle', 'uploads/x.pdf', 'authorId', 'companyId', 'bidDocument', 'updatedAt'];

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      announcement: { findUnique: jest.fn(), count: jest.fn().mockResolvedValue(1), findMany: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ companyId: 'co-9' }]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('publicList：顶层只出白名单字段，metadata 只留白名单键，附件不带存储键', async () => {
    prisma.announcement.findMany.mockResolvedValue([FULL_ROW]);
    const res = await service.publicList({});
    expect(sortedKeys(res.items[0])).toEqual(LIVE_KEYS);
    expect(res.items[0].metadata).toEqual(KEEP);
    expect(res.items[0].attachments).toEqual([{ id: 'att1', title: '附件', fileAsset: { id: 'fa1', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } }]);
    expect(res.items[0].content).toBe('<p>正文</p><p>第二段</p>');
    for (const leak of LEAKS) expect(JSON.stringify(res)).not.toContain(leak);
  });

  it('getPublic：匿名详情是同一投影', async () => {
    prisma.announcement.findUnique.mockResolvedValue(FULL_ROW);
    const detail = await service.getPublic('w1');
    expect(sortedKeys(detail)).toEqual(LIVE_KEYS);
    expect(detail.metadata).toEqual(KEEP);
    for (const leak of LEAKS) expect(JSON.stringify(detail)).not.toContain(leak);
  });

  it.each([
    ['公示期满', { publicityEnd: new Date(Date.now() - 1000) }, 'PUBLICITY_ENDED'],
    ['已下线（ARCHIVED）', { status: 'ARCHIVED' }, 'OFFLINED'],
    ['回收站（HIDDEN）', { status: 'HIDDEN' }, 'RECYCLED'],
  ])('getPublic：%s → 精简标题壳，不计浏览', async (_name, patch, reason) => {
    prisma.announcement.findUnique.mockResolvedValue({ ...FULL_ROW, ...patch });
    const shell = await service.getPublic('w1');
    expect(sortedKeys(shell)).toEqual(SHELL_KEYS);
    expect(shell).toMatchObject({ titleOnly: true, offlinedReason: reason, content: '', summary: null, aiSummary: null });
    expect(shell.metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('publicList：已下线的行同样出精简标题壳', async () => {
    prisma.announcement.findMany.mockResolvedValue([{ ...FULL_ROW, status: 'ARCHIVED' }]);
    const shell = (await service.publicList({})).items[0];
    expect(sortedKeys(shell)).toEqual(SHELL_KEYS);
    expect(shell.metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
  });

  it('supplierList：公开公告带 visibility=PUBLIC，其余与匿名投影一致', async () => {
    prisma.announcement.findMany.mockImplementation((args: any) => Promise.resolve(args?.select?.id ? [] : [FULL_ROW]));
    const res = await service.supplierList({}, 'S1');
    expect(sortedKeys(res.items[0])).toEqual([...LIVE_KEYS, 'visibility'].sort());
    expect(res.items[0].visibility).toBe('PUBLIC');
    expect(res.items[0].metadata).toEqual(KEEP);
    for (const leak of LEAKS) expect(JSON.stringify(res)).not.toContain(leak);
  });

  it('supplierList：定向公告对被点名的供应商出 RESTRICTED 标记，点名名单本身不出', async () => {
    const restricted = { ...FULL_ROW, metadata: { ...FULL_ROW.metadata, visibility: 'RESTRICTED', restrictedSupplierIds: ['S1'] } };
    prisma.announcement.findMany.mockImplementation((args: any) => Promise.resolve(args?.select?.id ? [{ id: 'w1', metadata: restricted.metadata }] : [restricted]));
    const res = await service.supplierList({}, 'S1');
    expect(res.items[0].visibility).toBe('RESTRICTED');
    expect(res.items[0].metadata).toEqual(KEEP);
    expect(JSON.stringify(res)).not.toContain('restrictedSupplierIds');
  });

  it('管理端接口不受影响：list 与 get 照旧返回整行', async () => {
    prisma.announcement.findMany.mockResolvedValue([FULL_ROW]);
    prisma.announcement.findUnique.mockResolvedValue(FULL_ROW);
    expect(Object.keys((await service.list({})).items[0])).toContain('authorId');
    expect(Object.keys(await service.get('w1'))).toContain('bidDocument');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement.service`
Expected: FAIL —— 新 describe 里只有「管理端接口不受影响」通过，其余都因为多出了内部字段而失败

- [ ] **Step 3: 四个出口改走投影** —— 改 `announcement.service.ts`

顶部补 import：`import { projectForPublic, titleOnlyShellForPublic } from './public-projection';`。用下面这个私有方法替掉 `titleOnlyStub` 与 `stripForPublic`（两个旧方法删除）：

```ts
/** 公开端出口统一走白名单投影（审计第 5 处）：已下线出标题壳，否则出在投公告；visibility 只有供应商视角列表带 */
private toPublicView(a: any, overrides: { visibility?: 'PUBLIC' | 'RESTRICTED' } = {}) {
  return this.isOfflined(a)
    ? titleOnlyShellForPublic(a, this.offlinedReason(a) ?? 'OFFLINED', overrides)
    : projectForPublic(a, { content: this.normalizePublicContent(a.content), ...overrides });
}
```

四个出口的改法（闸门与查询都不动）：

- `publicList` 的 `.map(...)` 改成 `.map((a: any) => this.toPublicView(a))`（前面的 `.filter` 不动——它读的是投影前整行里的 `metadata.visibility`）。
- `supplierList` 的 map 改成：
  ```ts
  return { ...res, items: res.items.map((a: any) => this.toPublicView(a, {
    visibility: (a.metadata as Record<string, any>)?.visibility === 'RESTRICTED' ? 'RESTRICTED' : 'PUBLIC',
  })) };
  ```
- `getPublic`：两处 `return this.titleOnlyStub(announcement);` 与末尾的 `return this.stripForPublic(announcement);` 都改成 `return this.toPublicView(announcement);`（前两处此时已下线，自然出标题壳）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest announcement.service && ./node_modules/.bin/tsc --noEmit --incremental false`
Expected: PASS（整个 `announcement.service` spec 文件全绿，含存量用例）；类型检查 0 错

- [ ] **Step 5: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/src/announcement/announcement.service.ts water-erp/apps/api/src/announcement/announcement.service.spec.ts
git commit -m "fix(audit-b1): 第 5 处（七）——公告公开端四个出口只出白名单字段，整行与整个 metadata 不再外发

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: e2e——在真实链路上把四件事各验一遍

前面的任务都是对着桩测的。这里起一个真实的应用，对着隔离环境把设计里的验收项逐条走一遍：挂载闸、存量挂载删除只解挂、合法附件匿名可下、下载按内容识别、公开端不漏内部键、`from-object` 不收请求里的类型。本用例**会真实发布公告**，只能在隔离 e2e 环境跑（Global Constraints 里的那条）。

**Files:**
- Create: `water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts`
- Create（仓库外，一次性）: `/tmp/e2e-harness/ns-wt.sh`

**Interfaces:**
- Consumes: Task 1–7 的全部改动；`minioClient`/`MINIO_BUCKET`/`ensureBucket`（`src/upload/minio.client.ts`）。
- Produces: 无（纯验证）。

- [ ] **Step 1: 确认共享栈空闲，从空库重建**

先看有没有别的会话在用（有就等，或者按记忆 `local-e2e-isolated-harness-seed-gotchas` 的「私有隔离栈」一节自建一套——本用例的护栏认私有库名 `water_erp_e2e_<后缀>`，不用排除）：

```bash
pgrep -af 'jest-e2e.json|e2e-harness/(run|rebuild|fresh)\.sh' | /usr/bin/grep -v pgrep
docker exec water-erp-postgres psql -U water_erp -d water_erp_e2e -Atc "select count(*) from pg_stat_activity where datname='water_erp_e2e' and pid<>pg_backend_pid()"
```
Expected: 第一条无输出，第二条是 `0`。两条都要看——别的会话两轮之间的空档里连接数也是 0。然后重建（脚本不在了就按上面那条记忆重建）：

Run: `bash /tmp/e2e-harness/rebuild.sh`
Expected: 末行 `fresh: seeded (exit=0) …`

`rebuild.sh` 与 `fresh.sh` 写死了主工作区路径：库结构、迁移、种子都取自主工作区当前的文件（本计划不改 schema 与种子，所以够用）。主工作区里有别人未提交的 `schema.prisma` 改动时，重建出来的库可能与本分支用的 Prisma 客户端对不上——成片报「列不存在」先想到这一层（记忆 `parallel-wip-isolated-worktree` 第 18 条），**不要在自己的工作区里跑 `prisma generate`**。

- [ ] **Step 2: 写 worktree 版的隔离包装脚本**

现成的 `/tmp/e2e-harness/ns.sh` 只盖主工作区那一份 `apps/api/.env`、也只在主工作区里跑。在 worktree 里跑要多盖一处：生成的 Prisma 客户端经 `node_modules` 链接读的是**主工作区**那份 `.env`，不盖掉就会连到开发库。两份都盖在同一个私有挂载命名空间里，命名空间外看不到（记忆 `parallel-wip-isolated-worktree` 第 12 条）。守卫与 `ns.sh` 逐条相同；同样先把 `env.e2e` 指向的三个密钥库目录建好（`ns.sh` 每次都会建，只经本脚本启动时目录可能还没有）。

```bash
cat > /tmp/e2e-harness/ns-wt.sh <<'EOF'
#!/usr/bin/env bash
# 隔离 e2e（worktree 版）：同一私有挂载命名空间里盖掉两份 apps/api/.env——worktree 自己的与主工作区的
# （生成的 Prisma 客户端经 node_modules 链接读的是主工作区那份），然后到 worktree 的 apps/api 下执行命令。
# 用法：WT_API=<worktree>/water-erp/apps/api bash ns-wt.sh <命令…>
set -euo pipefail
H=/tmp/e2e-harness; ENV_FILE=$H/env.e2e
MAIN_API=/home/asus/桌面/ERP/water-erp/apps/api
WT_API=${WT_API:?usage: WT_API=<worktree>/water-erp/apps/api bash ns-wt.sh <command...>}
fail() { echo "GUARD FAIL: $*" >&2; exit 1; }
[ -f "$ENV_FILE" ] || fail "missing $ENV_FILE"
[ -f "$WT_API/.env" ] || fail "missing $WT_API/.env"
[ -f "$MAIN_API/.env" ] || fail "missing $MAIN_API/.env"
/usr/bin/grep -qE '^DATABASE_URL=postgresql://[^@]+@localhost:5432/water_erp_e2e$' "$ENV_FILE" || fail "DATABASE_URL must target localhost:5432/water_erp_e2e"
/usr/bin/grep -qE '^DIRECT_URL=postgresql://[^@]+@localhost:5432/water_erp_e2e$' "$ENV_FILE" || fail "DIRECT_URL must target localhost:5432/water_erp_e2e"
/usr/bin/grep -qE '^REDIS_URL=redis://localhost:6390$' "$ENV_FILE" || fail "REDIS_URL must be redis://localhost:6390"
/usr/bin/grep -qE '^MINIO_BUCKET=water-erp-e2e$' "$ENV_FILE" || fail "MINIO_BUCKET must be water-erp-e2e"
! /usr/bin/grep -qE '54321|6432|6380|kingbase|ssycdb|/water_erp$' "$ENV_FILE" || fail "env file references a live/dev resource"
ss -tlnH '( sport = :5432 )' | /usr/bin/grep -q LISTEN || fail "docker postgres :5432 not listening"
ss -tlnH '( sport = :6390 )' | /usr/bin/grep -q LISTEN || fail "e2e redis :6390 not listening"
mkdir -p "$H/admin-keystore" "$H/supervision-keystore" "$H/trusted-ca"
exec unshare -Urm bash -c 'set -e; mount --bind "$1" "$2"; mount --bind "$1" "$3"; cd "$4"; shift 4; exec "$@"' _ "$ENV_FILE" "$WT_API/.env" "$MAIN_API/.env" "$WT_API" "$@"
EOF
chmod +x /tmp/e2e-harness/ns-wt.sh
# worktree 的 .env 从软链换成空占位文件（软链留着会让绑定挂载落到主工作区那份上）
rm /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api/.env
: > /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api/.env
```

- [ ] **Step 3: 写 e2e** —— 新建 `apps/api/test/announcement-attachment-public.e2e-spec.ts`

```ts
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ensureBucket, minioClient, MINIO_BUCKET } from '../src/upload/minio.client';

/**
 * 公告附件与公开投影（2026-11-24 审计第 5 处：封 I4-1、I3-1、I3-2、I5-1）。
 *
 * 只能在隔离 e2e 环境跑：本用例真实发布两条平台通知（关掉了发布通知），并往 e2e 桶里放几个小对象。
 */
const MARK = 'E2E公告附件公开面-';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');
const HTML = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml'), Buffer.alloc(64)]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** 不该出现在任何公开响应里的值 */
const SECRET = `E2E内部值-不得外泄-${Date.now()}`;

const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'];
const SHELL_KEYS = LIVE_KEYS.filter((k) => k !== 'attachments').concat(['offlinedReason', 'titleOnly']);
const LIVE_METADATA = ['budget', 'deadline', 'docNo', 'objectionContact', 'projectCode'];
const sortedKeys = (row: Record<string, unknown>) => Object.keys(row).sort();
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/**
 * 发布前护栏：本用例会真实发布公告，只能落在隔离 e2e 库上。必须在启动 AppModule 之前判——
 * 应用一启动，定时任务等就已经对着 .env 指向的库跑起来了（样板：announcement-tender-source-key.e2e-spec.ts）。
 * CI（CI=true）在一次性容器库上跑，库名与开发实时库同名，靠 CI 标记放行；本机只认共享的 water_erp_e2e，
 * 或别的会话占着共享栈时自建的私有库 water_erp_e2e_<后缀>。
 */
async function assertWillConnectToE2eDatabase(): Promise<void> {
  const probe = new PrismaClient();
  try {
    const rows = await probe.$queryRawUnsafe<{ db: string }[]>('SELECT current_database() AS db');
    const db = rows[0]?.db ?? '';
    const isolated = db === 'water_erp_e2e' || /^water_erp_e2e_[a-z0-9]+$/.test(db);
    if (process.env.CI !== 'true' && !isolated) {
      throw new Error(
        `本用例会真实发布公告，只允许在隔离 e2e 库上跑；当前进程会连到「${db || '无法确定'}」，已在启动应用之前中止`,
      );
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

/** 从 cookie 里的令牌取登录账号的 id */
function subjectOf(cookie: string[], name: string): string {
  const token = (cookie.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0].slice(name.length + 1);
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).sub as string;
}

describe('公告附件与公开投影 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let staffCookie: string[];
  let leaderCookie: string[];
  let supplierCookie: string[];
  let staffId: string;
  let supplierId: string;
  let annA: string;
  let annB: string;
  /** 收尾要清的东西 */
  const announcementIds: string[] = [];
  const assetIds: string[] = [];
  const objectKeys: string[] = [];

  /** 让 supertest 把响应体收成一个 Buffer */
  const asBuffer = (req: request.Test) =>
    req.buffer(true).parse((res: any, cb: (err: Error | null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

  /** 以内部账号上传一个 PDF（登记下来，供收尾清理） */
  const uploadPdf = async (cookie: string[], category: string, name: string) => {
    const res = await request(app.getHttpServer())
      .post(`/api/upload?category=${category}`)
      .set({ Cookie: cookie, 'X-Portal': 'web' })
      .attach('file', PDF, { filename: name, contentType: 'application/pdf' })
      .expect(201);
    assetIds.push(res.body.id);
    objectKeys.push(res.body.key);
    return res.body as { id: string; key: string };
  };

  /** 模拟修复前留下的挂载行：不经挂载接口，直接往对象存储和两张表里写 */
  const legacyMount = async (announcementId: string, content: Buffer, declared: string, name: string, category = 'announcement') => {
    const key = `uploads/e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`;
    await minioClient.putObject(MINIO_BUCKET, key, content, content.length, { 'Content-Type': declared });
    objectKeys.push(key);
    const asset = await prisma.fileAsset.create({
      data: { key, originalName: name, mimeType: declared, size: content.length, sha256: sha256(content), category, uploaderId: staffId },
    });
    assetIds.push(asset.id);
    const att = await prisma.announcementAttachment.create({ data: { announcementId, fileAssetId: asset.id, title: name } });
    return { attachmentId: att.id, assetId: asset.id };
  };

  beforeAll(async () => {
    // 护栏在一切之前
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
    supplierCookie = await loginAs(app, '重庆蜀通岩土工程有限公司', 'supplier@2026', 'supplier');
    staffId = subjectOf(staffCookie, 'token_web');
    supplierId = (await prisma.supplier.findUnique({ where: { userId: subjectOf(supplierCookie, 'token_supplier') }, select: { id: true } }))!.id;

    for (const name of ['甲', '乙']) {
      const res = await request(app.getHttpServer())
        .post('/api/announcements')
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({
          title: `${MARK}${name}-${Date.now()}`,
          content: '<p>e2e</p>',
          type: 'PLATFORM',
          status: 'PUBLISHED',
          aiSummary: 'e2e',                // 给定摘要，不调模型
          metadata: { notifyOnPublish: false }, // 关掉发布通知，不给供应商发站内信
        })
        .expect(201);
      // 公告要落在经办人公司名下，后面的管理端操作才过得了公司隔离校验
      expect(res.body.companyId).toBeTruthy();
      announcementIds.push(res.body.id);
      if (name === '甲') annA = res.body.id;
      else annB = res.body.id;
    }
  });

  afterAll(async () => {
    // 启动失败时 prisma 可能还没赋值：收尾不能再抛一个错把真正的失败原因盖住
    try {
      if (!prisma) return;
      await prisma.notification.deleteMany({ where: { title: { contains: MARK } } }).catch(() => {});
      await prisma.announcementHistory.deleteMany({ where: { announcementId: { in: announcementIds } } }).catch(() => {});
      await prisma.announcement.deleteMany({ where: { title: { startsWith: MARK } } }).catch(() => {});
      await prisma.fileAsset.deleteMany({ where: { id: { in: assetIds } } }).catch(() => {});
      for (const key of objectKeys) await minioClient.removeObject(MINIO_BUCKET, key).catch(() => {});
    } finally {
      if (app) await app.close();
    }
  });

  it('① 合法流程：本人上传的公告附件挂得上、匿名可下，PDF 内联打开', async () => {
    const asset = await uploadPdf(staffCookie, 'announcement', 'attachment.pdf');
    const mounted = await request(app.getHttpServer())
      .post(`/api/announcements/${annA}/attachments`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .send({ fileAssetId: asset.id, title: '附件' })
      .expect(201);
    expect(mounted.body.fileAsset).toMatchObject({ id: asset.id, size: PDF.length });

    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`))
      .expect(200)
      .expect('Content-Type', 'application/pdf')
      .expect('Content-Length', String(PDF.length))
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Disposition', 'inline; filename="attachment.pdf"');
    expect((dl.body as Buffer).equals(PDF)).toBe(true);
  });

  it('② 挂载闸：别的类目、他人上传、已被引用的文件记录一律 400，不建挂载', async () => {
    const add = (announcementId: string, fileAssetId: string) =>
      request(app.getHttpServer())
        .post(`/api/announcements/${announcementId}/attachments`)
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({ fileAssetId });
    const notAdoptable = (res: request.Response) => expect(res.body.code).toBe('ATTACHMENT_ASSET_NOT_ADOPTABLE');
    const mountedCount = () => prisma.announcementAttachment.count({ where: { announcementId: { in: [annA, annB] } } });
    const before = await mountedCount();

    const otherCategory = await uploadPdf(staffCookie, 'procurement_document', 'other.pdf');
    await add(annA, otherCategory.id).expect(400).expect(notAdoptable);

    const someoneElses = await uploadPdf(leaderCookie, 'announcement', 'foreign.pdf');
    await add(annA, someoneElses.id).expect(400).expect(notAdoptable);

    const mine = await uploadPdf(staffCookie, 'announcement', 'mine.pdf');
    await add(annA, mine.id).expect(201);
    await add(annB, mine.id).expect(400).expect(notAdoptable);

    await add(annA, 'no-such-file-record').expect(404).expect((res) => expect(res.body.code).toBe('FILE_NOT_FOUND'));

    expect(await mountedCount()).toBe(before + 1);
  });

  it('③ 存量的他类目挂载：删除只解挂——文件记录与对象都还在，原下载口照常可下', async () => {
    const { attachmentId, assetId } = await legacyMount(annA, PDF, 'application/pdf', '存量附件.pdf', 'procurement_document');
    await request(app.getHttpServer())
      .delete(`/api/announcements/attachments/${attachmentId}`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .expect(200)
      .expect({ deleted: true });
    expect(await prisma.fileAsset.findUnique({ where: { id: assetId } })).not.toBeNull();
    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/upload/files/${assetId}`).set({ Cookie: staffCookie, 'X-Portal': 'web' })).expect(200);
    expect((dl.body as Buffer).equals(PDF)).toBe(true);
  });

  it('④ 本人独占的附件：删除后挂载与文件记录都没了，直链 404，对象也删了', async () => {
    const asset = await uploadPdf(staffCookie, 'announcement', 'own.pdf');
    const mounted = await request(app.getHttpServer())
      .post(`/api/announcements/${annA}/attachments`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .send({ fileAssetId: asset.id })
      .expect(201);
    await request(app.getHttpServer())
      .delete(`/api/announcements/attachments/${mounted.body.id}`)
      .set({ Cookie: staffCookie, 'X-Portal': 'web' })
      .expect(200);
    expect(await prisma.fileAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    await request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`).expect(404);
    await expect(minioClient.statObject(MINIO_BUCKET, asset.key)).rejects.toBeTruthy();
  });

  it.each([
    ['自报 text/html 的网页', HTML, 'text/html', 'evil.pdf'],
    ['自报 image/svg+xml 的 SVG', SVG, 'image/svg+xml', 'evil.svg'],
    ['自报 application/pdf 的网页', HTML, 'application/pdf', 'evil.pdf'],
    ['自报 octet-stream 的 PDF', PDF, 'application/octet-stream', 'real.pdf'],
  ])('⑤ 下载按内容识别：%s', async (_name, content, declared, name) => {
    const { attachmentId } = await legacyMount(annA, content, declared, name);
    const isPdf = content === PDF;
    const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${attachmentId}/download`))
      .expect(200)
      .expect('Content-Type', isPdf ? 'application/pdf' : 'application/octet-stream')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Content-Disposition', `${isPdf ? 'inline' : 'attachment'}; filename="${encodeURIComponent(name)}"`);
    expect((dl.body as Buffer).equals(content)).toBe(true);
  });

  it('⑥ 引用采购文件：类型、大小、键扩展名取自内容，匿名可下', async () => {
    const ts = Date.now();
    const cases = [
      { objectKey: `project-management/e2e-${ts}-采购文件.docx`, content: DOCX, fileName: '采购文件.docx', mime: DOCX_MIME, ext: '.docx' },
      { objectKey: `project-management/e2e-${ts}-evil.pdf`, content: HTML, fileName: 'evil.pdf', mime: 'application/octet-stream', ext: '.bin' },
    ];
    for (const c of cases) {
      await minioClient.putObject(MINIO_BUCKET, c.objectKey, c.content, c.content.length, { 'Content-Type': 'application/octet-stream' });
      objectKeys.push(c.objectKey);
      // 多带 mimeType、size：旧客户端还会发，必须被忽略
      const mounted = await request(app.getHttpServer())
        .post(`/api/announcements/${annA}/attachments/from-object`)
        .set({ Cookie: staffCookie, 'X-Portal': 'web' })
        .send({ objectKey: c.objectKey, fileName: c.fileName, title: c.fileName, mimeType: 'text/html', size: 1 })
        .expect(201);
      const asset = await prisma.fileAsset.findUnique({ where: { id: mounted.body.fileAsset.id } });
      assetIds.push(asset!.id);
      objectKeys.push(asset!.key);
      expect(asset).toMatchObject({ mimeType: c.mime, size: c.content.length, originalName: c.fileName, category: 'announcement' });
      expect(asset!.key.endsWith(c.ext)).toBe(true);
      const dl = await asBuffer(request(app.getHttpServer()).get(`/api/announcements/attachments/${mounted.body.id}/download`))
        .expect(200)
        .expect('Content-Disposition', `attachment; filename="${encodeURIComponent(c.fileName)}"`);
      expect(dl.headers['content-type']).toBe('application/octet-stream');
      expect((dl.body as Buffer).equals(c.content)).toBe(true);
    }
  });

  it('⑦ 公开投影：匿名列表与详情只出白名单字段；管理端详情照旧是整行', async () => {
    const managed = await request(app.getHttpServer()).get(`/api/announcements/${annB}`).set({ Cookie: staffCookie, 'X-Portal': 'web' }).expect(200);
    expect(managed.body).toHaveProperty('authorId');

    await prisma.announcement.update({
      where: { id: annA },
      data: {
        companyId: null,
        metadata: {
          notifyOnPublish: false, projectCode: 'E2E-P1', budget: '100', deadline: '2026-12-01T00:00:00.000Z', docNo: 'E2E-1', objectionContact: '张工 028-00000000',
          downloadPassword: SECRET, sunshinePublish: { enabled: true, token: SECRET }, recycle: { by: SECRET }, restrictedSupplierIds: [SECRET], scheduledPublishError: { message: SECRET },
        },
      },
    });
    const list = await request(app.getHttpServer()).get(`/api/announcements/public?search=${encodeURIComponent(MARK)}&pageSize=50`).expect(200);
    const detail = await request(app.getHttpServer()).get(`/api/announcements/public/${annA}`).expect(200);
    const inList = list.body.items.find((i: any) => i.id === annA);
    expect(inList).toBeTruthy();
    for (const row of [inList, detail.body]) {
      expect(sortedKeys(row)).toEqual([...LIVE_KEYS].sort());
      expect(Object.keys(row.metadata).sort()).toEqual(LIVE_METADATA);
      expect(row.content).toBe('<p>e2e</p>');
      const text = JSON.stringify(row);
      for (const leak of [SECRET, 'authorId', 'companyId', 'bidDocument', 'downloadPassword', 'recycle', 'sunshinePublish', 'scheduledPublishError']) {
        expect(text).not.toContain(leak);
      }
    }
  });

  it('⑧ 供应商公告中心：同一投影并带 visibility；定向公告只给被点名的供应商出标记、名单不出；公示期满出标题壳', async () => {
    const metadata = { notifyOnPublish: false, projectCode: 'E2E-P2', downloadPassword: SECRET, restrictedSupplierIds: [SECRET] };
    // 平台级（无归属公司）公告，任何供应商都看得到
    await prisma.announcement.update({ where: { id: annB }, data: { companyId: null, metadata } });
    const listMine = async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/supplier-portal/announcements?search=${encodeURIComponent(MARK)}&pageSize=50`)
        .set({ Cookie: supplierCookie, 'X-Portal': 'supplier' })
        .expect(200);
      const row = res.body.items.find((i: any) => i.id === annB);
      expect(row).toBeTruthy();
      return row;
    };

    let row = await listMine();
    expect(sortedKeys(row)).toEqual([...LIVE_KEYS, 'visibility'].sort());
    expect(row).toMatchObject({ visibility: 'PUBLIC', metadata: { projectCode: 'E2E-P2' } });
    expect(JSON.stringify(row)).not.toContain(SECRET);

    await prisma.announcement.update({ where: { id: annB }, data: { metadata: { ...metadata, visibility: 'RESTRICTED', restrictedSupplierIds: [supplierId] } } });
    row = await listMine();
    expect(row.visibility).toBe('RESTRICTED');
    expect(row.metadata).toEqual({ projectCode: 'E2E-P2' });
    expect(JSON.stringify(row)).not.toContain(SECRET);
    await request(app.getHttpServer()).get(`/api/announcements/public/${annB}`).expect(400).expect((res) => expect(res.body.code).toBe('NOT_PUBLIC'));

    await prisma.announcement.update({ where: { id: annB }, data: { publicityEnd: new Date(Date.now() - 60_000) } });
    row = await listMine();
    expect(sortedKeys(row)).toEqual([...SHELL_KEYS, 'visibility'].sort());
    expect(row).toMatchObject({ titleOnly: true, offlinedReason: 'PUBLICITY_ENDED', content: '', visibility: 'RESTRICTED' });
    expect(row.metadata).toEqual({ projectCode: 'E2E-P2' });
  });
});
```

- [ ] **Step 4: 跑本套件**

Run:
```bash
WT_API=/home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api bash /tmp/e2e-harness/ns-wt.sh \
  ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit test/announcement-attachment-public.e2e-spec.ts
```
Expected: PASS（共 11 条：①–④、⑥–⑧ 各一条，⑤ 四条）。实现已在 Task 1–7 完成，这一步应当直接是绿的——它红说明前面的单测没盖住真实链路上的某个差别，回去查，不要改用例去迁就。本套件自己收尾（公告、历史、文件记录、对象都清），跑完不依赖重灌种子。

- [ ] **Step 5: 红绿对照——确认这套用例真能抓住修复前的问题**

把四个改过的已有文件临时换回基点版本，再跑一遍（上一轮若是中途被打断、库里留了东西，先 `bash /tmp/e2e-harness/fresh.sh`）：

```bash
cd <仓库>
BASE=<Task 0 记下的基点提交>
git checkout "$BASE" -- water-erp/apps/api/src/announcement/announcement-attachment.service.ts \
  water-erp/apps/api/src/announcement/announcement.service.ts \
  water-erp/apps/api/src/announcement/announcement.controller.ts \
  water-erp/apps/api/src/announcement/dto/attach-from-object.dto.ts
```
Run: （同 Step 4 的命令）
Expected: FAIL —— 10 条失败、1 条通过：①②③⑤（四条）⑥⑦⑧ 失败，④ 通过（修复前删附件同样会删对象，④ 是回归保护，不是修复的证明）。失败的形状应当是断言本身：① 报缺 `X-Content-Type-Options` 头；② 报「expected 400, got 201」；③ 报文件记录成了 null；⑤ 报 `Content-Type` 是 `text/html` 这类自报类型；⑥ 报 `toMatchObject` 不等；⑦⑧ 报多出 5 个顶层键（`authorId`、`companyId`、`dataClass`、`dataDomain`、`updatedAt`）。出现 401、403、500 之类不是断言的失败，先查环境。

恢复并确认工作区干净：
```bash
git checkout HEAD -- water-erp/apps/api/src/announcement
git status --short
```
Expected: 已跟踪文件没有残留改动；未跟踪的只有两行 `node_modules` 链接，加上 Step 6 才提交的 e2e 用例文件（共三行）。然后按 Step 4 再跑一遍，确认恢复全绿。

- [ ] **Step 6: 提交**

```bash
cd <仓库> && git branch --show-current && git status --short
git add water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts
git commit -m "test(audit-b1): 第 5 处（八）——公告附件与公开投影的 e2e：挂载闸、删除只解挂、按内容识别、公开端不漏内部键

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 文档——CLAUDE.md 记下口径与两个「以后会红」的闸

合回 main 之后在主工作区做（CLAUDE.md 不进分支：别的会话手上有它的未提交改动时，带着它的分支快进不回来）。

**Files:**
- Modify: `/home/asus/桌面/ERP/CLAUDE.md`（「File Uploads (MinIO)」一节，只能用脚本改）

- [ ] **Step 1: 确认 CLAUDE.md 没有别人的未提交改动**

Run: `cd /home/asus/桌面/ERP && git status --short -- CLAUDE.md`
Expected: 无输出。有输出就等对方提交后再做这一步。

- [ ] **Step 2: 用脚本插入一段** —— 存成 `/tmp/b1c5-claudemd-para.md` 的正文：

```markdown
> **公告附件与公开投影（2026-11-30，审计第 5 处）**：①挂载收编——`POST /announcements/:id/attachments` 只收「`category=announcement` + 本人上传 + 未被 `announcementAttachments/bidDocuments/chatMessages/expertMemos/archiveMeta` 任一引用」的文件记录（`announcement/attachment-adoption.util.ts`），否则 400 `ATTACHMENT_ASSET_NOT_ADOPTABLE`（记录不存在仍 404 `FILE_NOT_FOUND`）；②删除挂载只在文件确属这条挂载独占时才删对象与 `FileAsset` 行，存量共享型与他类目挂载只解挂；③类型只认内容——`upload/file-content-policy.ts` 的 `detectMimeByMagic`（pdf/四种图片/doc/docx/xls/xlsx/zip，识别不出 null）：`from-object` 的类型、大小、键扩展名取自内容（入参 `mimeType`/`size` 作废），下载时再识别一次，**只有 pdf 与四种图片内联**，其余 `attachment` + `application/octet-stream`，恒带 `nosniff`，长度取对象实际大小，对象不在回 404 `FILE_MISSING`——**别再按行内 `mimeType` 设下载响应头**；④公开端四个出口（`publicList`/`getPublic`/`supplierList`/标题壳）统一走 `announcement/public-projection.ts` 白名单投影：顶层 16 个字段、`metadata` 45 键（两门户字段表 43 键 + `downloadPeriod`/`objectionContact`）、标题壳只出 `projectCode`/`deadline`、`supplierList` 另带顶层 `visibility`；管理端接口不变。**门户新增展示字段须先加白名单**（`public-projection.spec.ts` 读两门户源码做契约，门户字段表加了键而白名单没加会红）。**FileAsset 新增关系字段时 `attachment-adoption.util.spec.ts` 的守卫会红**——回 `attachment-adoption.util.ts` 登记并在 `countReferences` 补查，否则被新关系引用的文件会被当成「没人用」。e2e：`test/announcement-attachment-public.e2e-spec.ts`。
```

```bash
cd /home/asus/桌面/ERP && python3 - <<'PY'
from pathlib import Path
target = Path("CLAUDE.md")
text = target.read_text(encoding="utf-8")
anchor = "> **审查源文件（2026-11-25 审计第 3 处）**"
assert text.count(anchor) == 1, "锚点应恰好出现一次"
para = Path("/tmp/b1c5-claudemd-para.md").read_text(encoding="utf-8").rstrip("\n")
target.write_text(text.replace(anchor, para + "\n\n" + anchor, 1), encoding="utf-8")
PY
git diff --stat -- CLAUDE.md
```
Expected: 只多 2 行（新段落与一个空行），位置在「审查源文件」那段之前。

- [ ] **Step 3: 单独提交**

```bash
cd /home/asus/桌面/ERP && git status --short
git commit -m "docs(claude-md): 审计第 5 处——公告附件挂载收编、按内容识别、公开端白名单投影的口径与两个契约闸

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- CLAUDE.md
```
Expected: 这一次提交只含 `CLAUDE.md`。

---

## 合回与收尾

1. **变基到最新 main**：`cd <仓库> && git rebase main`（冲突就解；别的会话很可能又动了 `announcement.service.ts`）。变基后在**新基点上**重跑，之前的绿不算数：
   - `cd <仓库>/water-erp/apps/api && ./node_modules/.bin/jest`（全量单测，失败数不多于基线）；
   - `./node_modules/.bin/tsc --noEmit --incremental false`；
   - `./node_modules/.bin/eslint <本分支改动的 .ts 文件>`（不带 `--fix`）；
   - e2e 全量：按 Task 8 Step 1 确认共享栈空闲并 `bash /tmp/e2e-harness/rebuild.sh`，再 `WT_API=<仓库>/water-erp/apps/api bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit`，然后再加 `TZ=UTC` 跑一遍（CI 的 runner 是 UTC）。单套件绿不等于全量绿。
   - e2e 成片报 `The column … does not exist in the current database`：先查主工作区有没有别人未提交的 `schema.prisma` 改动——共用的 Prisma 客户端被带偏了（记忆 `parallel-wip-isolated-worktree` 第 18 条），不是本分支的问题；别在自己的工作区里跑 `prisma generate`。
2. **合回**：等主工作区干净（`git -C /home/asus/桌面/ERP status --short` 没有已跟踪文件的改动）→ `git -C /home/asus/桌面/ERP merge --ff-only fix/b1-cluster5`。主工作区一直不干净就停在分支上，向用户报告，不要想办法绕。合回后做 Task 9。
3. **页面走查（只读，合回后在开发环境做）**：开发库里有 22 条公告、3 条带 PDF 附件的已发布公告（2026-11-30 写计划时查的，会变），够走。合回后 dev API 的 watch 约 2 秒内自动重编译重启——走查前确认 :4001 是合并之后起来的（进程启动时间晚于合并时刻），别拿旧进程的响应当结果。:3002 公告列表与详情、:3004 公告中心，各类型各点一条（中标公告的候选人、流标公告、政策、平台通知）；带附件的那条分两步看——①点下载按钮：两个门户都是取回后另存文件（:3002 的 `downloadAnnouncementAttachment`、:3004 的 `authedFileAction(…, "download")` 都是 fetch→blob→`a.download`），应当存下文件名正确、内容完整的文件，不是在浏览器里打开；②另开标签页直接访问下载地址 `/api/announcements/attachments/<附件 id>/download`（:3002 同源，匿名）：PDF 应当在浏览器里直接打开（`Content-Type: application/pdf`、`Content-Disposition: inline`、带 `X-Content-Type-Options: nosniff`），非 PDF 与图片的附件应当变成下载而不是当网页渲染；:3005 公告详情页看附件列表照常显示。不在开发库发布、删除任何公告或附件——写操作的验证在 e2e 里做过了。
4. **清理**：先删两条 `node_modules` 链接与 `.env` 占位文件（`rm` 不带 `-r`、路径末尾不带斜杠——只删链接本身，不进主工作区的目录），再删工作区与分支：
   ```bash
   cd /home/asus/桌面/ERP
   rm /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/node_modules \
      /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api/node_modules \
      /home/asus/桌面/ERP/.worktrees/b1-cluster5/water-erp/apps/api/.env
   git worktree remove .worktrees/b1-cluster5
   git branch -d fix/b1-cluster5
   ```
   `git worktree remove` 被拒，是工作区里还有未跟踪的文件：`git -C /home/asus/桌面/ERP/.worktrees/b1-cluster5 status --short` 看还剩什么，确认是本计划留下的再删。
5. **不推送**。向用户报告未推送的提交数，等用户明确说推送。
6. **记入台账**：文末「留给用户裁定」三条有了结论，或实施中另有的裁定，记到 `docs/审查模板-其余门户漏洞审计.md` 第 5 节（设计第 6 节「文档同步」的口径）。

## 上线前只读核对（生产）

三条都是只读查询，部署前后各跑一次（表名、列名按 Prisma 模型默认，带引号）：

部署面：本处只改 API——前端零改动、没有脚本。ai-bid worker 不调用这些代码（`file-content-policy.ts` 只是追加了导出），按惯例与 API 镜像一并重建即可。**2026-11-30 起多了一条迁移**（用户裁定加的唯一约束，`20261130210000_announcement_attachment_fileasset_id_unique`）：先跑下面的核对、③ 为 0，再 `prisma migrate deploy`，然后换 API 镜像——migrate 先于 recreate api+ai-worker。③ 不为 0 时迁移在建索引这一步失败、整次 deploy 中止（不会删任何行）；先在管理页把多余的挂载删掉（只解挂，不动文件）再部署。

```sql
-- ① 已挂载的公告附件按文件类目分组。announcement 之外的行是修复前挂进来的共享型——修复后删除时只解挂，要不要主动下架由业务定
SELECT fa."category", count(*) AS n
FROM "AnnouncementAttachment" aa JOIN "FileAsset" fa ON fa."id" = aa."fileAssetId"
GROUP BY 1 ORDER BY 2 DESC;

-- ② 自报类型为不可内联类型的附件行。修复后这些行按附件下载，不需要处理；这个数说明影响面
SELECT count(*) FROM "AnnouncementAttachment" aa JOIN "FileAsset" fa ON fa."id" = aa."fileAssetId"
WHERE fa."mimeType" IN ('text/html', 'image/svg+xml', 'text/xml', 'application/xml', 'application/xhtml+xml');

-- ③ 同一个文件记录挂了多条公告。**2026-11-30 起部署前必须为 0**：不为 0 时唯一约束的迁移建索引失败、整次 migrate deploy 中止——先在管理页解挂（只解挂，不动文件）再部署
SELECT count(*) FROM (
  SELECT aa."fileAssetId" FROM "AnnouncementAttachment" aa GROUP BY 1 HAVING count(*) > 1
) t;
```

开发实时库的现状供对照（2026-11-30 写计划时查的，会变）：公告附件行全部是 `announcement` 类目（① 只有一行），②③ 都是 0。

## 与设计的出入（需用户知情）

| # | 设计写的 | 计划做的 | 为什么 |
|---|---------|---------|-------|
| 1 | `archiveMeta` 与另外四个引用并列 | `archiveMeta` 单独查，不进 `_count` | 它是一对一关系，Prisma 的 `_count` 只收列表型关系（已对本地库实跑确认） |
| 2 | `metadata` 白名单点名了 `visibility` | 白名单 45 键里没有 `visibility` | 两个门户都不读 `metadata.visibility`，读的是 `supplierList` 另加的顶层字段 |
| 3 | 留给实施：标题壳要不要单独的精简投影 | 要——壳只出 `projectCode`、`deadline` | 回收站、手动下线的公告经壳外发整份 metadata 的问题，与在投公告同根 |
| 4 | 下载「先取对象头 4KB 识别」 | 多取一次对象大小：长度按实际大小给，对象不在回 404 `FILE_MISSING` | 旧 `from-object` 的 `size` 取自请求，与对象不符会截断或挂起；对象缺失此前是把连接挂住 |
| 5 | 未提 `add` 的请求体 | 内联类型改成 DTO | 内联类型在 `ValidationPipe` 下零校验，缺 `fileAssetId` 会变成 500——与第 3 处修过的同类问题 |
| 6 | 「其余键在实施时盘点后写进单测」 | 契约用例放在 API 单测里，读两个门户的源码 | 白名单在 API 侧；不依赖两个门户的构建产物 |
| 7 | `from-object` 入库类型：识别不出**或不在安全集**都存 `application/octet-stream` | 识别得出的十种类型都存识别结果（Word、Excel、压缩包存真实类型），只有识别不出才存 `application/octet-stream` | 下载端已不再看行内类型、只按内容决定是否内联，存真实类型不会放宽任何一端；键的扩展名与它一致，Word 才能存成 `.docx` |

## 留给用户裁定

1. **`POST /announcements/:id/attachments/from-object` 要不要下线。** 自 2026-11-05（`eb79cd69d` 删掉工作台里唯一的调用）起没有任何前端调用方；设计选择加固保留，本计划照做。它出现在第三方测试交底附件的 API 清单与报价附录里——下线要同步改文档，所以留给用户定。**2026-11-30 用户裁定：下线，已落地**（计划 `docs/superpowers/plans/2026-11-30-audit-batch1-05b-rulings.md`）；两份定稿快照未改，缘由记在那份计划的「执行记录」。
2. **存量非公告类目的挂载怎么处置。** 修复后在管理页删除它们只解挂，源文件不受影响，可以放心下架；是否主动清理由业务定（上线前核对 ① 给出数量）。
3. **要不要给 `AnnouncementAttachment.fileAssetId` 加唯一约束。** 挂载闸是先查后建，同一个人并发把同一个文件记录挂到两条公告在理论上仍可能（设计定了不写迁移，本计划没加）。以上线前核对 ③ 为 0 为前提，要加的话另出一处。**2026-11-30 用户裁定：加，已落地**（计划 `docs/superpowers/plans/2026-11-30-audit-batch1-05b-rulings.md`，迁移 `20261130210000_announcement_attachment_fileasset_id_unique`）。核对 ③ 从此是部署的硬前提——见「上线前只读核对」。

## 已知残留（不在本处）

- 「引用采购文件」的源键没有绑定到操作人有权访问的附件行（第 7 处）。
- 通用下载 `GET /upload/files/:id` 仍按自报类型内联——内部角色之间（第 7 处 `canAccessFile`）。
- 附件响应没有单独下发 CSP（报告建议过，设计未列；全局 CSP 允许内联脚本）。
- 按文件头识别只看前 4KB：个别 Word、Excel 文件在前 4KB 里看不出 `word/`、`xl/`，会按压缩包算——两者都不内联，下载结果相同。`from-object` 是对整个文件识别，不受影响。

## 计划干跑记录（2026-11-30，写计划时在仓库外做过一遍）

代码块不是照着想象写的。写完计划后把它整个套到 main 上验过一轮，仓库里一个文件没动（产物在 `/tmp/b1c5-dryrun`，验完即删）。做法：`git archive` 导出 main `8ed5d7634`，把计划里的源码改动、spec、e2e 按本计划写的真实路径落上去，依赖软链主工作区的，然后跑 CI 的那几道闸。

| 干跑了什么 | 结果 |
|-----------|------|
| 计划新增或改动的单测（新 spec 三个共 58 条，两个存量 spec 里新增 38 条、改写 1 条，合计 97 条） | 全过 |
| API 全量单测（CI validate 的同范围） | 389 个套件、5283 条全过。**这一行不完整**（执行后回查发现）：干跑的全量树把 `announcement.service.spec.ts` 整份换成了只含计划新用例的探针文件，这份 spec 的 214 条存量用例没有在新代码上跑过。真执行时它们全过（见「执行记录」） |
| 同一批计划测试对现行代码（确认「红」是断言红） | 51 条失败、14 条通过。通过的 14 条都是不该变的：6 条存量用例，加 8 条钉住既有行为的新用例（合法流程照常、两处 404、请求体校验、管理端接口不变） |
| 类型检查（API 自己的 tsc 5.9.3）：整棵 `src`；全部 spec 加计划的 e2e 文件 | 0 错 |
| eslint（CI 同范围：`src/**/*.ts`、`test/**/*.ts`） | 0 错。计划新增的文件零告警；计划改到的两个文件里有告警，是原有的未用 import |
| copy-lint（CI 同款 `--ci`） | 通过 |
| e2e（Task 8）× 套上计划的代码，经计划里的 `ns-wt.sh` 跑共享隔离栈 | 11 条全过 |
| e2e × 现行代码（Task 8 Step 5 的红绿对照） | 10 条失败、1 条通过，失败形状与 Step 5 写的一致 |
| 每轮 e2e 之后查隔离库与桶 | 本用例的公告、历史、文件记录、通知、对象均为 0 |
| Task 9 的 CLAUDE.md 插入脚本（对临时拷贝跑） | 恰好多 2 行，落在「审查源文件」那段之前 |

干跑抓到并已在计划里改掉的：Task 3 的实现块漏了 `DetectedMime` 类型声明（类型检查报错）；e2e 的登录断言写成了 201（登录接口是 200）；`ns-wt.sh` 少传了工作目录（一启动就报「不是目录」）；Task 2、Task 5 两处「预期红」的描述与实测不符。写完逐项自审又抓到三处：Task 2 的测试块重复了一条用例；Task 6 的接口签名与实现对不上；Task 9 的脚本少插一个空行。

没干跑的：全量 e2e、页面走查——都要等实现真的落在工作区之后做（见「合回与收尾」）。main 在这之后还会往前走，开工后每个任务照常自己验，这里的数字不能代替。

## 执行记录

（2026-11-30 执行完、终审完之后填。Task 0–8 已做；合回 main、Task 9、页面走查、清理还没做，见本节末。）

**执行方式**：本会话逐任务做（executing-plans）——每个任务先写失败测试、看红、再实现、看绿；全部任务做完后，由一个全新的复核者审整条分支。隔离工作区 `.worktrees/b1-cluster5`、分支 `fix/b1-cluster5`。

**基点与提交**：开工时基点是本地 main `8ed5d7634`；做完后变基到 main `35bbbfa7f`（只多一个提交，文件与本分支零重叠，无冲突；`git range-diff` 十个提交逐一相同）。变基后的提交：

| 提交 | 内容 |
|---|---|
| `8cda80112` | 本计划 |
| `978d17fa2` | 计划更正：Task 1 Step 3 是三个代码块 |
| `073d58d8d` | （一）挂载收编 |
| `5df600f78` | （二）删除只在独占时删对象 |
| `5b1e349df` | （三）按文件头识别内容类型 |
| `985479ab5` | （四）下载按文件头识别 |
| `0d7451d11` | （五）from-object 取内容 |
| `464c6a353` | （六）公开投影纯函数 |
| `b7d4f7939` | （七）四出口接线 |
| `7d3b902e4` | （八）e2e 11 条 |

**每个任务的红与绿**（都是当场看到的输出）

| 任务 | 实现前的红 | 实现后的绿 |
|---|---|---|
| 0 基线 | — | 四个套件 330 条全过（计划写三个，模式实际命中四个）；tsc 0 错 |
| 1 挂载收编 | 编译红：找不到 `attachment-adoption.util`；找不到 DTO；控制器四处参数个数不符 | 两个文件 30 条 |
| 2 删除只解挂 | 5 条失败：三条「只解挂」、对象删不掉、文件记录删不掉 | 22 条 |
| 3 文件头识别 | 编译红（TS2305） | 五个套件 144 条（新 21 条；`upload.service`、`registration-upload`、`attachment-rules` 动手前后都全过） |
| 4 下载识别 | 9 条失败（除「公告已下线」外全部） | 32 条 |
| 5 from-object | 3 条失败 | 35 条 |
| 6 公开投影 | 找不到模块 | 22 条（含读两个门户源码的 6 条契约用例） |
| 7 四出口接线 | 8 条失败（除「管理端接口不受影响」外全部） | 222 条（存量 214 + 新 8） |
| 8 e2e | 四个文件换回基点版本：10 条失败、1 条通过（④），失败形状与 Step 5 写的逐条相符，没有 401／403／500 | 11 条全过（Step 4、恢复后各一遍） |

**与计划的差异**（执行时都记在账本里）

1. **Task 7 改了一句存量断言**（裁定）。`announcement.service.spec.ts` 里「定向公告命中本供应商 → …剥 bidDocument」这条用例的 `expect(res.items[0].bidDocument).toBeUndefined()`，在新的返回类型下是编译错（ts-jest 报 TS2339，整套件跑不起来），改成了 `expect(res.items[0]).not.toHaveProperty('bidDocument')`。断言意图不变，而且更严（键必须不存在）。终审复核者认可。
2. **Task 6 的提交说明**一度写成执行者自己的措辞、没照计划原文；发现后当场把未推送的 HEAD amend 成计划原文，内容不变。
3. **Task 8 Step 5 恢复后的 Expected** 写「只剩两行」，实际是三行（e2e 用例文件在 Step 6 提交前也是未跟踪的）。本提交已更正。
4. **「合回与收尾」第 3 条的走查预期写错**（终审指出）：两个门户的下载按钮都是取回后另存，不会在浏览器里直接打开。本提交已更正。
5. **Task 1 Step 3 的块数笔误**，开工时就更正了（`978d17fa2`）。

**「计划干跑记录」里那处不实的来历**：干跑的全量树把 `announcement.service.spec.ts` 整份换成了只含计划新用例的探针文件，这份 spec 的 214 条存量用例因此没在新代码上跑过（另导出基点量过：基点 386 套件 5400 条，套上计划 389 套件 5496 条，计划新增 96 条；干跑报的 5283 ＝ 基点 5400 条 − 没跑的 214 条 + 探针里的 97 条）。真执行时这些存量用例全过，只撞出上面第 1 条那一句。

**变基后的复跑**（main `35bbbfa7f`，HEAD `7d3b902e4`）

| 闸 | 结果 |
|---|---|
| 全量单测（仓库自己的 `jest.config.js`） | 389 个套件、5508 条全过（`35bbbfa7f` 自身比 `8ed5d7634` 多 12 条） |
| `tsc --noEmit --incremental false` | 0 错 |
| eslint（本分支改动的 14 个 `.ts` 文件，不带 `--fix`） | 0 错；1 条告警是原有的（`announcement-attachment.service.ts:2` 未用的 `resolve` import） |
| copy-lint `--ci` | 通过 |
| 全量 e2e：空库重建后跑，本地时区 | 28 个套件、263 条全过 |
| 全量 e2e：再重建一次，`TZ=UTC` | 28 个套件、263 条全过 |

e2e 每轮之后查隔离库（公告、历史、文件记录、挂载、通知）与 e2e 桶，都没有残留；主工作区的 `.env` 没被碰过（前后大小与修改时间一致）。Task 8 Step 5 的红绿对照是在变基前的 `8ed5d7634` 上做的；变基后新套件在全量 e2e 里又过了两遍，红绿对照没有重做（代码没变，`git range-diff` 十个提交相同）。

**合回前的第二次变基与复跑**（2026-11-30 下午，等主工作区干净的期间 main 又前移了 9 个提交——`20f516374`→`98d389116`（copy-lint 闸补缺）→`97a9c0a60`（error-page 收尾一批））。变基到 `97a9c0a60`：与分支零冲突，其中两个提交各改了 `announcement-attachment.service.ts`、`announcement.service.ts` 的**一行报错文案**（from-object 越界文案、gbProcureCode 补录文案），变基时自动并入；提交号相应变化（HEAD `3c41d64cc` → `69de76faa`，`git range-diff` 11 个提交逐一相同）。在新基点上复跑：

| 闸 | 结果 |
|---|---|
| 全量单测 | 389 个套件、5513 条全过（比上次多 4 条，是 main 上新加的测试） |
| `tsc --noEmit --incremental false` | 0 错 |
| eslint（分支的 14 个 `.ts` 文件） | 0 错；还是那条原有告警 |
| copy-lint `--ci` | 通过 |
| 全量 e2e：空库重建，本地时区 | 28 个套件、263 条全过 |
| 全量 e2e：再重建，`TZ=UTC` | 28 个套件、263 条全过 |

e2e 两轮后照旧查隔离库与 e2e 桶，无残留；主工作区 `.env` 未被触碰。

**终审**（全新复核者，只读，审 `35bbbfa7f..7d3b902e4`）：**可合并**——Critical 0、Important 0、Minor 6，没有进修复通道的代码改动。

留作后续、这次不改的 4 条：

- `stream` 先设响应头、后取整对象；两者之间出错时，错误页带着过期的下载头（浏览器显示「损坏的 PDF」而不是错误信息）。修复前同样是先设头后取对象，不是回归。改法是把取对象提到设头之前。
- 每次下载对对象存储三次往返（取大小、取文件头 4KB、取整对象）。
- e2e 没在真实栈上盖到的四条：对象缺失回 404 `FILE_MISSING`、行内大小与对象不符、空文件、存量同类目被两条挂载共享时删第一条只解挂——都只有桩测。对象缺失这条在隔离桶上手工探过：`statObject` 回 `NotFound`、`getPartialObject` 回 `NoSuchKey`，实现两种码都接。
- `announcement-attachment.service.spec.ts` 首条 from-object 用例里类型那一句对修复前的代码也会过（计划本就写明这条用例应当通过；「类型取自内容」另有三条专用用例）。

复核者搁置不判的 13 条，逐条裁定，全部维持：

1. 下载不校验文件类目——设计 §3.5 没采纳，本处只堵新增、处置存量交给业务。**所以「上线前只读核对」的 ① 若不是 0，必须有人在管理页解挂（修复后解挂不删源文件），或由业务明确裁定保留**；那些行部署后仍然可以匿名下载。
2. 通用下载 `GET /upload/files/:id` 仍按自报类型内联——「已知残留」第 2 条，归第 7 处。
3. 「引用采购文件」的源键没有绑定到操作人有权访问的附件行——「已知残留」第 1 条，归第 7 处。
4. 附件响应没有单独的 CSP——「已知残留」第 3 条。
5. `from-object` 端点是否下线——「留给用户裁定」第 1 条。
6. `AnnouncementAttachment.fileAssetId` 要不要加唯一约束——「留给用户裁定」第 3 条。并发面复核者逐条推过：`FileAsset.key` 唯一、from-object 是复制到新键、删与挂并发只影响同一人同时操作同一个文件记录，没有安全面。
7. `remove` 不校验上传人（同公司的人可删）——既有的公司范围模型，本处只收窄未放宽。
8. `add` 不校验公告状态——既有行为；下载端对未发布、已下线、公示期满一律拒。
9. 下载不支持 Range 与条件请求——既有行为。
10. `attachFromObject` 的 `originalName` 取自入参——既有行为；存储键扩展名已随识别结果。
11. OLE2 容器里的 ppt、msi 被记成 `application/msword`——都不内联，下载结果相同。
12. Task 9 不在分支内——按计划，合回后在主工作区做。
13. 设计与计划的两处出入——见「与设计的出入」第 2、3 行。

**收尾（2026-11-30 16:46 合回后，全部做完）**

- **合回 main**：等了约一个小时（别的会话在跑「报错直出用户」文案战役，主工作区从 7 个未提交改动涨到 144 个再归零）；最后只剩一个与本分支零重叠的未提交文件（`project-management/attachment-duplicate-check.spec.ts`，别的会话的），用户裁定「不等那个文件」→ 守卫复核（main 在已验基点 `97a9c0a60`、除该文件外无其它已跟踪改动）后 `merge --ff-only` 快进合回，main → `69de76faa`。那个文件原样未动。
- **Task 9（CLAUDE.md 注记）**：合回后按计划用脚本插入（恰好多 2 行，落在「审查源文件」段之前），单独提交 `0b1010873`，只含 CLAUDE.md。
- **页面走查（只读）**：:4001 在合回后自动重启（16:46:15），:3002/:3004/:3005 全项 42/42 通过——:3002 列表 21 条与 7 个详情全部是白名单形状（在投 16 键、标题壳 17 键且 metadata 只有 projectCode/deadline、页面是提示页无附件区）、附件下载 PDF 内联带 nosniff、长度与对象实际大小一致、点按钮另存文件完整；:3004 公告中心 5 条全白名单带 visibility、详情同投影；:3005 管理端仍是整行、附件列表照常。护栏 0 写请求、控制台 0 报错、无 5xx。唯一走不到的一项：:3004 点附件下载——测试账号（四川省通信产业服务）所在公司没有带附件的在投公告，如实报告。两个账号走完即登出。
- **清理**：worktree 与分支已删。
- **不推送**：main 领先 origin/main 20 个提交（含别的会话的 9 个与本处的 11 个）。
- 「留给用户裁定」三条仍待定（from-object 是否下线、存量非公告类目挂载处置、fileAssetId 唯一约束）；上线前核对 ① 非 0 必须处理。（同日晚更新：第 1、3 条已由用户裁定并落地，见 `docs/superpowers/plans/2026-11-30-audit-batch1-05b-rulings.md`；仍待定的只剩第 2 条。上线前核对 ① 非 0 必须处理；③ 不为 0 时那条迁移会失败。）

