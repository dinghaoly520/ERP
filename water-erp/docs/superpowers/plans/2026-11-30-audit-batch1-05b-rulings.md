# 审计第 5 处·两条用户裁定的实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落实 2026-11-30 用户对第 5 处「留给用户裁定」第 1、3 条的决定：`from-object` 端点下线；`AnnouncementAttachment.fileAssetId` 加唯一约束。

**Architecture:** 两个改动互不依赖，各自一条任务。唯一约束走手写迁移（KingBase 下 `prisma migrate dev` 报 `gen_random_uuid` 的老问题，见记忆 `kingbase-live-db`）；`from-object` 的删除是纯删（前端零调用方、后端只有招标文件侧同名 `bidDocumentService.attachFromObject` 仍被公告向导 DTO 路径使用、不动）。

**Tech Stack:** NestJS 11 + Prisma（KingBase :54321 / e2e 用 postgres :5432 `water_erp_e2e`）；jest 30.4 + ts-jest（带类型诊断）；supertest。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md`（§3.5）+ `water-erp/docs/superpowers/plans/2026-11-30-audit-batch1-05-announcement-attachment-public-projection.md`（「留给用户裁定」第 1、3 条，用户 2026-11-30 已拍板）。

## Global Constraints

- TDD 铁律：先写失败测试、看红、再实现、看绿；RED 必须是「断言红」或「编译红」，不是跑不起来。
- 隔离 worktree `.worktrees/b1-rulings`、分支 `fix/b1-cluster5-rulings`，从 main `ac4695aa1` 建；不在主工作区改代码（另一会话有未提交改动）。
- e2e 只能在隔离环境跑（凡是要把公告置为已发布的用例一律不在开发实时库上发）。
- 提交信息前缀 `fix(audit-b1):`，结尾 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；只 add 自己明确改动的文件。
- 改 `schema.prisma` 后提交前必须 `npx prisma validate`（worktree 的 `.env` 是空占位，命令行要带 `DATABASE_URL`/`DIRECT_URL`，否则报 `Environment variable not found: DIRECT_URL`）。
- 迁移经 `/tmp/e2e-harness/rebuild.sh` 不会落到 e2e 库——它读主工作区的迁移（记忆 `parallel-wip-isolated-worktree`）：每轮 rebuild 之后要把本分支的迁移补到 `water_erp_e2e`，否则唯一约束的 e2e 用例在隔离栈上永远红。**执行时修订**：不手工 psql 补索引，而是在 worktree 里对本分支跑 `prisma migrate deploy`（带上 `env.e2e` 的隔离库地址并先断言库名含 `/water_erp_e2e`；脚本在仓库外的 `/tmp/b1c5-exec/deploy-wt.sh`），`_prisma_migrations` 的记录与主工作区同口径；迁移链健康由它与 CI 重放证明。
- CLAUDE.md 注记合回后在主工作区用脚本改、单独提交（ARS 守卫拦 Edit/Write）。

## Review Focus

1. `add` 的 P2002 兜底只在「先查后建」的并发窗口触发——撞了必须回到 400 `ATTACHMENT_ASSET_NOT_ADOPTABLE`，不能裸 500；P2002 也可能来自别的列，捕获得太宽会把别的唯一冲突误报成「已挂载」。
2. `from-object` 删除后，`announcement.service.ts` 里三处 `bidDocumentService.attachFromObject` 必须原样保留——公告向导「引用采购文件」的招标文件轨道不受影响。
3. 唯一约束让「同一条挂载行之外的公告共享同一文件记录」在数据库层不可能。`remove` 里数 `announcementAttachments` 引用**不是死分支、不删**：约束还没部署到库里时（代码先于迁移上线的窗口）共享挂载仍可能存在，而挂载行对文件记录是级联删除——漏数会连带抹掉别的公告上的挂载。约束部署之后这一项恒为 0，行为不回归。
4. e2e 直插第二行共享挂载必须绕开服务层闸（`prisma.announcementAttachment.create` 直写），否则测的是应用层预检而不是数据库约束。
5. 两份定稿快照（仓库根报价附录 B、2026-10-08 第三方测试交底附件的 API 清单）仍列着 `from-object` 端点。**执行时裁定不改**（见「执行记录」）：它们是带总数与源码哈希的历史快照，单改一行会破坏快照完整性——是否重出一版或另行告知第三方测试团队，由用户定。

---

### Task 1: `AnnouncementAttachment.fileAssetId` 唯一约束

**Files:**
- Modify: `water-erp/apps/api/prisma/schema.prisma`（`AnnouncementAttachment.fileAssetId` 加 `@unique`）
- Create: `water-erp/apps/api/prisma/migrations/20261130210000_announcement_attachment_fileasset_id_unique/migration.sql`
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts`（`add` 捕获 P2002）
- Test: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`
- Test: `water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts`

**Interfaces:**
- Consumes: 第 5 处已合回的 `add`/`countReferences`/`isAssetAdoptable`（`attachment-adoption.util.ts`）。
- Produces: 数据库层防共享挂载 + `add` 的 P2002 → 400 语义。

- [ ] **Step 1: 写失败的单测**——`add` 在预检通过后、`announcementAttachment.create` 撞唯一约束时回 400 `ATTACHMENT_ASSET_NOT_ADOPTABLE`，不回裸 500

在 `announcement-attachment.service.spec.ts` 的 `add` describe 里加一条：

```ts
it('预检通过但建行撞唯一约束（并发挂同一文件）：回 400，不透出 500', async () => {
  // 前置与既有「合法挂载」用例相同：fileAsset 是本人上传、公告类目、四个引用计数都为 0
  (prisma.fileAsset.findUnique as jest.Mock).mockResolvedValue(adoptable);
  (prisma.announcementAttachment.create as jest.Mock).mockRejectedValue(
    Object.assign(new Error('Unique constraint failed on the fields: (`fileAssetId`)'), { code: 'P2002' }),
  );
  await expect(service.add('annA', 'asset-1', '', 'op1')).rejects.toMatchObject({
    response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
  });
});
```

- [ ] **Step 2: 跑单测看红**

Run: `cd <wt>/water-erp/apps/api && ./node_modules/.bin/jest announcement-attachment.service.spec.ts -t '撞唯一约束'`
Expected: FAIL——现在 P2002 原样抛出，拿不到 `ATTACHMENT_ASSET_NOT_ADOPTABLE`。

- [ ] **Step 3: 写失败的 e2e**——绕开服务层预检，直插第二行共享挂载，数据库应当拒绝

在 `test/announcement-attachment-public.e2e-spec.ts` 加一条（放在现有挂载闸用例之后，复用 ① 建好的公告与附件）：

```ts
it('②b 数据库层唯一约束：同一文件记录直插第二条挂载被数据库拒绝', async () => {
  const row = await prisma.announcementAttachment.findFirst({ where: { announcementId: annA } });
  await expect(
    prisma.announcementAttachment.create({
      data: { announcementId: annB, fileAssetId: row!.fileAssetId, title: '共享挂载' },
    }),
  ).rejects.toMatchObject({ code: 'P2002' });
});
```

（`prisma` 取 `app.get(PrismaService)`；`annB` 用既有公告或另建一条草稿公告，不发布。）

- [ ] **Step 4: 跑 e2e 看红**（隔离栈，注意迁移此时还没落库——红的原因是「没有唯一索引、直插成功」，不是断言形状）

Run: `bash /tmp/e2e-harness/rebuild.sh`，然后 `WT_API=<wt>/water-erp/apps/api bash /tmp/e2e-harness/ns-wt.sh ./node_modules/.bin/jest --config test/jest-e2e.json --forceExit -t '数据库层唯一约束'`
Expected: FAIL——直插成功、断言 `rejects` 落空。

- [ ] **Step 5: schema 加 `@unique` + 手写迁移 + validate**

`AnnouncementAttachment.fileAssetId` 改为 `fileAssetId String @unique`；迁移 SQL：

```sql
CREATE UNIQUE INDEX "AnnouncementAttachment_fileAssetId_key" ON "AnnouncementAttachment"("fileAssetId");
```

Run: `cd <wt>/water-erp/apps/api && npx prisma validate` 并用 grep 确认 schema 里插入了 `@unique`。
Expected: validate 通过、grep 命中。

- [ ] **Step 6: `add` 捕获 P2002**（auth.service 同款 `e?.code === 'P2002'` 写法，不引 `@prisma/client` 类型）

`announcementAttachment.create` 包进 try/catch：`code === 'P2002'` → `BadRequestException({ error: <与预检同一条文案>, code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' })`；其余原样 re-throw。

- [ ] **Step 7: 单测看绿**

Run: `./node_modules/.bin/jest announcement-attachment.service.spec.ts`
Expected: PASS——全部（含新增）。

- [ ] **Step 8: e2e 库应用本分支迁移后再跑新用例看绿**（rebuild 读主工作区迁移，必须手动补）

```bash
bash /tmp/b1c5-exec/deploy-wt.sh   # 在 worktree 里 prisma migrate deploy 到隔离库（先断言库名），再看 migrate status
```

Run: e2e 那条（Step 4 的命令）
Expected: PASS——直插被数据库拒绝，P2002。

（执行时第一遍绿是手工 psql 补的索引，下一次 rebuild 就会被清掉；全量验证两遍都改用上面的脚本。）

- [ ] **Step 9: 提交**（schema + 迁移 + service + 两份测试）

```bash
git add water-erp/apps/api/prisma/schema.prisma water-erp/apps/api/prisma/migrations/20261130210000_announcement_attachment_fileasset_id_unique/migration.sql water-erp/apps/api/src/announcement/announcement-attachment.service.ts water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts
git commit -m "fix(audit-b1): 第 5 处裁定 3——AnnouncementAttachment.fileAssetId 加唯一约束，add 撞 P2002 转 400 不再裸 500

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: `from-object` 端点下线

**Files:**
- Modify: `water-erp/apps/api/src/announcement/announcement.controller.ts`（删路由与 import）
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.ts`（删 `attachFromObject` 方法、`ALLOWED_SOURCE_PREFIXES` 与其头注释、`readAttachmentBuffer`/`createHash`/`randomUUID` 导入）
- Delete: `water-erp/apps/api/src/announcement/dto/attach-from-object.dto.ts`
- Modify: `water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts`（删 attachFromObject describe 与相关 mock/import）
- Modify: `water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts`（删用例 ⑥，换成「路由已下线 404」用例；⑦⑧ 不改号——执行时裁定）

**Interfaces:**
- Consumes: Task 1 的 service 形态。
- Produces: 路由表里不再有 `POST /announcements/:id/attachments/from-object`；`bidDocumentService.attachFromObject`（招标文件轨）原样保留。

- [ ] **Step 1: 写失败的 e2e**——路由应当不存在

```ts
it('⑥ from-object 已下线：POST 回 404', async () => {
  await request(app.getHttpServer())
    .post(`/api/announcements/${annA}/attachments/from-object`)
    .set('X-Portal', 'web')
    .set('Cookie', staffCookie)
    .send({ objectKey: 'project-management/whatever.pdf' })
    .expect(404);
});
```

> 执行时修订：上面这段对旧代码也会通过——源对象不存在时旧路由回的是 404 `SOURCE_NOT_FOUND`，状态码区分不了。实际用例先把源对象放进对象存储（修复前这条路由回 201），才看得到红。

- [ ] **Step 2: 跑 e2e 看红**

Run: 同 Task 1 Step 4 的命令，`-t 'from-object 已下线'`
Expected: FAIL——现在路由还在，回的不是 404。

- [ ] **Step 3: 删控制器路由与 DTO**

controller 删 `@Post(':id/attachments/from-object')` 方法与 `AttachFromObjectDto` import；删 `dto/attach-from-object.dto.ts` 文件。

- [ ] **Step 4: 删 service 方法与相关符号**

删 `attachFromObject` 方法整段、`ALLOWED_SOURCE_PREFIXES` 常量与其上方的 I-1 头注释；`import { readAttachmentBuffer } …`、`import { createHash, randomUUID } from 'node:crypto'` 两行删掉（`detectMimeByMagic`/`extensionForMime`/`minioClient` 仍被 `stream`/`remove` 用，保留）。**执行时裁定不改这句**：「别的公告」留在注释里，计数也保留（理由见 Review Focus 3）。

- [ ] **Step 5: 删 spec 里的 attachFromObject 块**

`announcement-attachment.service.spec.ts`：删 `AttachFromObjectDto` import、`readAttachmentBuffer` 的 jest.mock 与 import、attachFromObject 的 describe 整段；对照编译红逐个清掉引用。

- [ ] **Step 6: 删 e2e 用例 ⑥、⑧ 里对 from-object 的依赖**

原 ⑥（引用采购文件类型取自内容）删除，换成「路由已下线 404」用例占原 ⑥ 的位置；⑦⑧ 不改号（执行时裁定）；确认没有别的用例调用 `from-object`。

- [ ] **Step 7: 跑相关测试看绿**

Run: `./node_modules/.bin/jest announcement-attachment.service.spec.ts announcement.controller` 与 e2e 的新用例 `-t 'from-object 已下线'`
Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add water-erp/apps/api/src/announcement/announcement.controller.ts water-erp/apps/api/src/announcement/announcement-attachment.service.ts water-erp/apps/api/src/announcement/announcement-attachment.service.spec.ts water-erp/apps/api/test/announcement-attachment-public.e2e-spec.ts
git rm water-erp/apps/api/src/announcement/dto/attach-from-object.dto.ts
git commit -m "fix(audit-b1): 第 5 处裁定 1——from-object 端点下线（前端零调用方，招标文件轨不受影响）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## 全量验证

- `cd <wt>/water-erp/apps/api && ./node_modules/.bin/tsc --noEmit --incremental false` → 0 错
- `./node_modules/.bin/eslint <分支改动的 .ts 文件>`（不带 `--fix`）→ 0 错
- `cd <wt>/water-erp && bash scripts/copy-lint.sh --ci` → 通过
- 全量单测 `./node_modules/.bin/jest` → 全过（基线 389 套件 5513 条 ± 本次增删）
- 全量 e2e 两遍（本地时区 + `TZ=UTC`），每遍前 `bash /tmp/e2e-harness/rebuild.sh` **并把本分支的迁移部署到 `water_erp_e2e`**（`deploy-wt.sh`，Global Constraints 第 5 条）；跑完查隔离库与桶无残留

## 合回与收尾

1. 终审（全新复核者，审 `ac4695aa1..HEAD`）；Critical/Important 进一次修复通道，Minor 记账。
2. 等主工作区干净（或用户另行指示）→ 变基到最新 main → 按上表重跑 → `merge --ff-only`。
3. 合回后主工作区（开发实时库 KingBase）：**先跑上一批计划「上线前只读核对」的 ③，必须为 0**（不为 0 就停下报告，不改迁移去删行）→ `cd water-erp/apps/api && npx prisma migrate status`（应只有这一条待部署；有别的会话的在途迁移就先停下报告）→ `npx prisma migrate deploy && npx prisma generate`。③ 不为 0 时迁移失败、整次 deploy 中止、本迁移记为未成功，重试前先 `npx prisma migrate resolve --rolled-back 20261130210000_announcement_attachment_fileasset_id_unique`。**生产**：发版前同样先跑 ③；B 机上 migrate 先于 recreate api+ai-worker（代码先于迁移上线无害，只是并发窗口里仍可能回 500；迁移先上无害）。
4. 文档：CLAUDE.md 注记改写（合回后在主工作区用脚本改、单独提交——③ 删 from-object 从句、补唯一约束与部署前提、补端点下线一句）；其余活文档在分支上改、随文档提交——审查模板 §5 第 39 条两条裁定销账、上一批计划的部署面与「上线前只读核对」③、2026-07-17 spec §4 加下线注记、2026-11-24 设计稿 §3.5 加后续裁定注记、本计划（含执行记录）。两份定稿快照不改（Review Focus 5）。
5. 开发环境快速验证：`POST …/from-object` 回 404。
6. 清理 worktree 与分支；不推送；更新记忆。

---

## 执行记录（2026-11-30）

**提交**

| 提交 | 内容 |
|------|------|
| `4f1b065ca` | Task 1：`fileAssetId` 加 `@unique`、迁移 `20261130210000_announcement_attachment_fileasset_id_unique`、`add` 捕获 P2002 转 400；单测 +1、e2e +1（②b 直插第二行被数据库拒绝） |
| `1db5fbd4f` | Task 2：删 `from-object` 路由、`AttachFromObjectDto`、`attachFromObject`；单测 −9（from-object 的四个 describe）；e2e 原 ⑥ 换成「路由已下线 404」 |
| `1e932c809` | 终审修复通道：迁移注释写明部署前提；删除挂载的头注释与 e2e ⑥ 标题改准 |
| 文档提交 | 本计划（含本记录）、上一批计划、审查模板、2026-07-17 与 2026-11-24 两份设计稿 |

**红与绿**（都亲眼看到）

- Task 1 单测：实现前 P2002 原样抛出、拿不到 `ATTACHMENT_ASSET_NOT_ADOPTABLE` → 实现后通过（36/36）。
- Task 1 e2e ②b：隔离库没有索引时直插成功 → 迁移部署后 P2002。
- Task 2 e2e ⑥：第一版直接通过（源对象不存在时旧路由也回 404 `SOURCE_NOT_FOUND`，状态码区分不了）→ 改成先把源对象放进存储，旧代码回 201 → 删路由后 404。

**全量闸**（最终树 `1e932c809` 加文档改动，代码与合回内容逐字相同）

- `tsc --noEmit`：0 错；eslint（分支改动的 4 个 `.ts`）：0 错 0 警告；copy-lint `--ci`：通过；`prisma validate`：通过。
- 全量单测：389 套件 5505 条全过（基线 5513：+1 −9）。
- 全量 e2e：28 套件 264 条，本地时区与 `TZ=UTC` 各一遍全过；每遍前 `rebuild.sh` + `deploy-wt.sh`（251 + 1 条迁移，status 干净）。
- `prisma migrate diff`（隔离库 → schema）：33 条语句全是仓库既有的刻意漂移，与 `AnnouncementAttachment` 相关的 0 条。
- 隔离库与桶无残留；合回前开发实时库未被触碰。

**终审**（全新复核者，只读审 `ac4695aa1..1db5fbd4f`）：可合并——Critical 0、Important 1、Minor 3，另有 9 条搁置不判。

- Important「迁移对存量重复行硬失败、前置条件丢失」：已处理（`1e932c809` 与文档）。没有可测的行为变化，靠全量闸证明没改坏东西。
- Minor 两条已处理：`remove` 头注释说过头（写成「共享已不可能」，其实约束没部署的库上仍会有）；e2e ⑥ 标题写了本用例没验证的话。第三条搁置，见下。

**执行中的裁定**

1. e2e ②b 自建文件记录与对象，不复用 ① 的附件——与 ① 解耦、用例顺序无关（直插本来就不经服务层预检）。若错：无。
2. 「路由已下线 404」用例占原 ⑥ 的位置，⑦⑧ 不改号（计划写的是 ⑦→⑥、⑧→⑦）。若错：只是用例编号与计划原文不同。
3. 顺手删掉 service 里原本就没用的 `import { resolve }`（eslint 原有告警）与只有 from-object 用到的 `extensionForMime` 导入。若错：无（tsc/eslint 已验）。
4. `remove` 里「别的公告还引用着」的计数保留——约束还没部署到库里时仍可能出现，且挂载行对文件记录是级联删除。若错：多算一个计数。
5. **两份定稿快照不改**（仓库根 `docs/智慧水发-蜀水云采-ERP报价-附录B-端点归并明细-2026-08.md` 第 43 行、`water-erp/docs/第三方测试交底附件-2026-10-08/01-API接口清单.csv` 第 41 行）——前者是带总数的历史报价快照，后者 README 写明对应代码版本 `f65e82ac…` 并附源码哈希快照，单改一行会破坏快照完整性。两份审计报告（2026-11-23 的全量与 H 组增量）里的条目是当时的发现记录，同样不动。**这是对 Review Focus 第 5 条的偏离，需要用户点头**：第三方测试团队若还在用那份清单，请另行告知，或用该目录里的 `generate-code-inventory.cjs` 重出一版。若错：两份旧快照仍列着已下线的端点。

**搁置的次要项（未修）**

- `upload/file-content-policy.ts` 的 `extensionForMime` 成了死导出（只剩自身 spec 引用）。
- `add` 的 catch 缺「非 P2002 原样抛出」的反例用例。

**终审搁置不判的 9 条，逐条裁定**

| # | 行为 | 裁定 | 若错 |
|---|------|------|------|
| 1 | 公告在 `findUnique` 与 `create` 之间被删 → P2003 → 500 | 既有竞态，维持 | 极窄窗口里用户看到一次 500 |
| 2 | KingBase 把 23505 映射成 P2002 没实测（e2e 是 postgres） | 不在库里做并发实验；合回后在开发库上补测，结果记在「合回与收尾」 | 并发窗口里退回 500，数据无损 |
| 3 | 没按 `e.meta.target` 收窄 P2002 | 维持，与 `auth.service` 同款写法；本表的唯一列只有 `fileAssetId` 与主键 | 主键冲突被报成同一条文案（cuid，实际不会） |
| 4 | 预检与 catch 是同一条文案的两份拷贝 | 维持 | 改文案时漏一处 |
| 5 | 收尾第 3 步只写 `migrate deploy` | 采纳，补 `prisma generate` | — |
| 6 | e2e ⑥ 标题 | 采纳，已改 | — |
| 7 | `remove` 先删挂载行再计数，与并发 `add` 的竞态 | 上一批既有、良性，维持 | 并发时留下一个没人引用的对象，不丢数据 |
| 8 | 设计稿 §3.5 仍写 from-object、收尾第 4 步没列 | 采纳，已加注记 | — |
| 9 | 代码先于迁移部署 | 无害，维持；部署说明写的是 migrate 先于换镜像 | 并发窗口里回 500 |

**合回与收尾（2026-11-30 23:24 合回后，全部做完）**

- **合回 main**：主工作区仍只有用户已裁定不等的那个未提交文件（`project-management/attachment-duplicate-check.spec.ts`），main 仍在分支基点 `ac4695aa1`——守卫复核后 `merge --ff-only`，main → `156bb0ca7`（本处 4 个提交）。那个文件原样未动。
- **开发库迁移**：先跑上一批计划的核对——① 3 行全是 `announcement` 类目、② 0、③ 0；`migrate status` 只有这一条待部署（库里另有两条 2026-10-21 标记为已回滚的旧记录，与本次无关）→ `migrate deploy` 成功（KingBase，252 条，唯一索引已在）→ `prisma generate`（主工作区）。
- **KingBase 上补测搁置项 2**：在一个必然回滚的事务里，对一个已挂载的文件记录直插第二条——被拒，Prisma 报 `P2002`、`meta.target = ["fileAssetId"]`；前后都是 3 行，零写入。生产金仓与开发库不是同一实例，结论按同族引擎类推。
- **开发环境验证**：:4001 在合回后自动重启（23:24:17）。未登录、登录（空闲账号 `Swhi-CGZX-05`，验完登出）两种情况 `POST …/attachments/from-object` 都是 404 `NOT_FOUND`；同一会话取管理端详情 200（1 个附件）。
- **CLAUDE.md 注记**：合回后用脚本改，单独提交 `d61e28ce8`，只含 CLAUDE.md。
- **清理**：worktree 与分支已删。
- **不推送**：本地 main 领先 origin/main 27 个（含本记录这一个提交）、落后 59 个。
- **与远端的关系**：origin/main 上有 59 个本地没有的提交（最晚 11-30 16:18）。只读预演（git 2.34 的旧式 `merge-tree`）显示本地 main 与 origin/main 合并没有文本冲突——只看了文本，没跑合并后的测试。本处动到的 `schema.prisma` 与 `announcement-attachment.service.ts` 远端也改过：前者是三条迁移（`20261130120000`/`130000`/`150000`），不碰 `AnnouncementAttachment` 段，本处迁移的时间戳 `210000` 排在它们之后。
- **留给用户**：① 两份定稿快照仍列着已下线的端点（执行中的裁定 5，等一句话）；② 裁定 2「存量非公告类目挂载怎么处置」仍待定（上一批计划核对 ① 给出数量）；③ 生产发版前核对 ③ 必须为 0，migrate 先于换 API 镜像。
