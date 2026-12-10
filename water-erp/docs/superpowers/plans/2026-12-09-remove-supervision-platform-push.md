# 删除「监督推送」「上级平台推送」两卡片及其前后端代码/配置 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 从 :3005 开标确认面板移除「监督推送」（A-153，评标报告→省公共服务平台）与「上级平台推送」（对接专项 Phase 1，383 号文十类→省平台五通道）两张卡片，并整链删除其前端组件/API 库、后端模块、数据库表、env 与运维文档配置。

**Architecture:** 两个特性均为自包含模块（后端 `supervision-push/`、`platform-push/` 无跨模块服务消费方；前端各一个 Block 组件 + 一个 lib/api 文件，唯一消费方是 `bid-confirm-panel.tsx`），可整目录删除。数据库侧删 `SupervisionPushLog`/`PlatformPushLog` 两表与 `SystemConfig` 的 `supervision_push_config` 行（手写迁移，金仓三步配方）。`BidSupervisionLog`（监督时间线）、阳光采购 SCM 推送、国资 SASAC 报送是**另外的特性，不动**。

**Tech Stack:** Next.js 16 + React 19（apps/web）、NestJS 11 + Prisma（apps/api）、金仓 PG 模式（开发库 :54321）。

**Spec:** 用户口述需求（2026-12-09）：「把"监督推送"卡片和"上级平台推送"卡片以及代码/配置删除」。无独立 spec 文档，本计划即 spec。

## Global Constraints

- **不删的东西**：`BidSupervisionLog`/监督时间线（`supervisionLogs`、`supervision:log` WS 事件）、阳光采购 SCM（`SunshinePushService`）、国资 SASAC（`/api/sasac/*`）——名字相近但互不相干。
- **历史文档不改**：`docs/superpowers/specs/2026-08-28-p0-clarification-reply-supervision-push-design.md`、`docs/第三方测试交底-…-2026-10-08-代码核验版.md` 等带日期的定稿/交底快照按历史记录保留；只改活文档（db-backup.md、crypto-key-rotation-runbook.md、dual-envelope-production-checklist.md、CLAUDE.md、.env）。
- **CLAUDE.md 只能用 Bash 改**（ARS 守卫拦 Edit/Write，记忆 `edit-claudemd-via-bash`）。
- **schema 改动的提交内必须附迁移**，提交前 `cd apps/api && npx prisma validate`（并行协作规则 6）；金仓上不用 `migrate dev`，走手写迁移三步（记忆 `kingbase-live-db`）：`prisma db execute --schema prisma/schema.prisma --file <迁移.sql>` → `prisma migrate resolve --applied <name>` → `prisma generate`，验证 `migrate status`。
- **迁移 SQL 必须金仓(PG12 内核)与 CI PG16 双兼容、幂等**：`DROP TABLE IF EXISTS` + `DELETE`（天然幂等）。
- 文案闸（copy-lint）与颜色闸基线已核对**零涉及**这两个特性文件，无需动基线。
- git：只 `git add` 本计划列明的文件路径（禁 `-A`）；主检出当前无他人未提交 tracked 改动，开工前复核一次 `git status`。
- 每个 Task 收尾跑该 Task 的验证命令；全部完成后跑 `pnpm verify`（CI 镜像，TZ=UTC）+ API boot smoke。

## Review Focus

1. **面板残引编译红**：删文件后 `bid-confirm-panel.tsx` 仍 import `SupervisionPushBlock`/`PlatformPushBlock`/残留 `isAdminUser`——Task 1 的 tsc 步骤兜住；同时别多删 `fetchCurrentUser`（中标公告发布人弹窗仍在用，行 ~1711）。
2. **启动崩溃（单测绿≠能启动）**：`app.module.ts` 残留已删模块的 import → boot 崩——Task 2 加隔离端口 boot smoke（记忆配方：`:4099` 起 → `/api/docs` 200 → 杀）。
3. **旧轮绊线计数漂移**：`bid-past-round.util.spec.ts` GUARDED 清单 12→11、豁免注释删 platform-push dispatch 条目；CLAUDE.md 同步「接入 12 处」→ 11 处——Task 2/5 各有对应步骤。
4. **上传白名单多删**：下载授权白名单里 `clarification_reply`/`expert_signin_photo` 与被删类目相邻，只删三个推送类目行——Task 3 跑 upload 全部 spec。
5. **迁移半落状态**：金仓 `db execute` 不带 `--schema` 会假成功（记忆实录）——Task 4 步骤里命令带全参并以 `migrate status` + ksql 查表不存在收尾。

---

### Task 1: 前端——面板摘除两卡片并删除组件/API 库文件

**Files:**
- Modify: `apps/web/src/components/projects/bid-confirm-panel.tsx`
- Delete: `apps/web/src/components/projects/bid-confirm/supervision-push-block.tsx`
- Delete: `apps/web/src/components/projects/bid-confirm/platform-push-block.tsx`
- Delete: `apps/web/src/lib/api/supervision.ts`
- Delete: `apps/web/src/lib/api/platform-push.ts`
- Modify: `apps/web/src/lib/past-round-bid-confirm-readonly.test.ts`
- Modify: `apps/web/src/app/(main)/tender-write/page.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces: 面板不再渲染两卡片；`@/lib/api/supervision`、`@/lib/api/platform-push` 模块消失（全库已核无其他消费方）。

- [ ] **Step 1: 更新两个读源码守卫测试（先改测试，锁定删除后的形态）**

  `apps/web/src/lib/past-round-bid-confirm-readonly.test.ts`：
  - 删除 `const platformPush = read("../components/projects/bid-confirm/platform-push-block.tsx");` 一行及其后三条 `assert.ok(platformPush.includes(...))`（组选/行选勾选禁用，约 141-143 行）；
  - 在读 `bid-confirm-panel.tsx` 源码的既有断言区加一条：面板源码不再包含 `SupervisionPushBlock`、`PlatformPushBlock`、`监督推送`、`上级平台推送` 四个字样（`assert.ok(!panel.includes(...))` 形态）。

  `apps/web/src/app/(main)/tender-write/page.test.ts`：
  - 整段删除 `test("CR-08: 平台推送缺件提示消费后端 label…", …)`（读 platform-push-block.tsx / platform-push.ts 源码的那条，约 112-126 行）。

- [ ] **Step 2: 跑这两个测试确认按预期失败（面板还没改）**

  Run: `cd apps/web && npx tsx --test src/lib/past-round-bid-confirm-readonly.test.ts "src/app/(main)/tender-write/page.test.ts"`
  Expected: past-round 测试红（新增的「不再包含」断言命中现存引用）；CR-08 已删故无输出。

- [ ] **Step 3: 改 `bid-confirm-panel.tsx`**

  五处：
  1. 删 import：`import { SupervisionPushBlock } from './bid-confirm/supervision-push-block';` 与 `import { PlatformPushBlock } from './bid-confirm/platform-push-block';`（约 77-78 行）。
  2. 删 state 与注释：`/** A-153 监督推送：当前用户是否 admin … */ const [isAdminUser, setIsAdminUser] = useState(false);`（约 128-129 行）。
  3. 删 A-153 的 `useEffect`（`if (!isOpen) return; … fetchCurrentUser().then((u) => … setIsAdminUser …)`，约 405-415 行整段）。**保留**约 1711 行另一个 `fetchCurrentUser()` effect（中标公告发布人 operatorName 用途）与第 71 行 import。
  4. 删两行 JSX 及其注释（约 1336-1339 行）：`{/* A-153：监督推送… */} {!isDirectProc && <SupervisionPushBlock … />}` 与 `{/* 对接专项 Phase 1：上级平台推送… */} {!isDirectProc && <PlatformPushBlock … />}`。
  5. 改 `isDirectProc` 注释（约 590-592 行）：「隐藏唱标字段配置/档案清单对标/监督时间线/监督推送/上级平台推送五块」→「隐藏唱标字段配置/档案清单对标/监督时间线三块」，后半句「直采无唱标字段与公告档案对标诉求，监督链走线下」保留。

- [ ] **Step 4: 删除四个文件**

  ```bash
  git rm apps/web/src/components/projects/bid-confirm/supervision-push-block.tsx \
         apps/web/src/components/projects/bid-confirm/platform-push-block.tsx \
         apps/web/src/lib/api/supervision.ts \
         apps/web/src/lib/api/platform-push.ts
  ```

- [ ] **Step 5: 验证**

  Run: `cd apps/web && npx tsc --noEmit && npx tsx --test "src/**/*.test.ts"`
  Expected: tsc 零错；全部门户测试绿（含 Step 1 改过的两个文件）。

- [ ] **Step 6: Commit**

  ```bash
  git add apps/web/src/components/projects/bid-confirm-panel.tsx \
          apps/web/src/lib/past-round-bid-confirm-readonly.test.ts \
          "apps/web/src/app/(main)/tender-write/page.test.ts"
  git commit -m "refactor(web): 开标确认面板摘除监督推送与上级平台推送卡片，删除组件与 API 库"
  ```

---

### Task 2: 后端——删除 supervision-push / platform-push 两模块及外围引用

**Files:**
- Delete: `apps/api/src/supervision-push/`（整目录 8 文件：controller/service/module/dto/platform-signing.service/payload + 2 个 spec）
- Delete: `apps/api/src/platform-push/`（整目录 13 文件：controller/service/module/dto/payload/push-channel.interface + service spec + channels/×6）
- Delete: `apps/api/test/supervision-push.e2e-spec.ts`、`apps/api/test/platform-push.e2e-spec.ts`
- Modify: `apps/api/src/app.module.ts`
- Modify: `apps/api/src/company/project-company-scope.guard.ts`（仅注释）
- Modify: `apps/api/src/logging/action-labels.ts` + `apps/api/src/logging/action-labels.spec.ts`
- Modify: `apps/api/src/common/filters/exception-copy.spec.ts`
- Modify: `apps/api/src/bid/bid-past-round.util.spec.ts`

**Interfaces:**
- Consumes: 无（已核：`PlatformPushService`/`SupervisionPushService`/`PlatformSigningService` 在两模块目录之外零引用）。
- Produces: `/api/supervision-push/*` 与 `/api/platform-push/*` 路由消失；`SUPERVISION_PUSH_URL`/`SUPERVISION_KEYSTORE_DIR` 不再被读取。

- [ ] **Step 1: 先改四个守卫/标签文件（测试先行）**

  1. `bid-past-round.util.spec.ts`：GUARDED 清单删 `['../supervision-push/supervision-push.service.ts', 'push'],`（12→11 条）；顶部注释块「显式豁免」段删「platform-push dispatch（条目是公告/合同域，383 号文法定报送，旧轮流标公告仍可报）；」，保留 swap-expert 与 bond-return/bond-ledger 两条。
  2. `logging/action-labels.ts`：删 `'platform-push': '平台推送',`、`'supervision-push': '监督推送',`（模块名映射）与 `'GET /api/platform-push/pending': '待推送清单',`（路由纠偏表）三行。
  3. `logging/action-labels.spec.ts`：删第 ~100 行 `'GET /api/platform-push/pending',` 断言项（看上下文数组里删除对应元素）。
  4. `common/filters/exception-copy.spec.ts`：删 `INTERNAL_COPY` 黑名单数组里 `{ re: /platform-push\/export/, why: '接口路径——说「离线导出」' },` 一行——**语义注意**：该数组是「内部黑话进文案即报红」的匹配表，删条目属清理、不会先红（模块删后正则自然匹配不到）。

- [ ] **Step 2: 跑这些 spec 确认红绿方向符合预期**

  Run: `cd apps/api && npx jest src/bid/bid-past-round.util.spec.ts src/logging/action-labels.spec.ts src/common/filters/exception-copy.spec.ts`
  Expected: **红**＝旧轮绊线（GUARDED 引用已删文件路径，读文件 ENOENT）与 action-labels（`Object.keys(ACTION_LABEL_OVERRIDES)` 精确全列表断言，期望项已删而源码键还在）；**恒绿**＝exception-copy（黑名单清理，见上）。

- [ ] **Step 3: 删目录与 e2e、摘 app.module**

  ```bash
  git rm -r apps/api/src/supervision-push apps/api/src/platform-push
  git rm apps/api/test/supervision-push.e2e-spec.ts apps/api/test/platform-push.e2e-spec.ts
  ```
  `app.module.ts`：删第 14-15 行 `import { SupervisionPushModule … }`、`import { PlatformPushModule … }` 及 `imports` 数组里的 `SupervisionPushModule`、`PlatformPushModule` 两项（约 87-88 行；全库已核仅此一处引用）。
  `project-company-scope.guard.ts` 第 13 行注释：「expert-admin 抽取向导 / 监督推送 / 平台推送等经办面」→「expert-admin 抽取向导等经办面」。

- [ ] **Step 4: 验证——单测 + tsc + lint + boot smoke**

  Run: `cd apps/api && npx tsc -p tsconfig.json --noEmit && npx jest src/bid/bid-past-round.util.spec.ts src/logging/action-labels.spec.ts src/common/filters/exception-copy.spec.ts && pnpm lint`
  Expected: 全绿。
  Boot smoke（隔离端口，防「单测绿≠能启动」）：
  ```bash
  cd apps/api && PORT=4099 node dist/main.js & sleep 25 && curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4099/api/docs && kill %1
  ```
  （先 `npx tsx`/`nest build` 不可取——:4001 在跑时禁止重写 dev dist，记忆 `wrong-cwd-tsc-poisons-api-dist`；用 `git stash` 不可行时改在 `/tmp` 拷贝工作区跑。预期输出 `200`。）
  若 boot smoke 环境不便搭，最低要求：`npx tsx scripts/list-uncovered-routes.ts` 不报新未覆盖路由 + 全量单测绿，并把 boot 验证挪到 Task 6 的 verify 之后补做。

- [ ] **Step 5: 全量单测**

  Run: `cd apps/api && pnpm test`
  Expected: 全绿（两模块自带 spec 已随目录删除，不再计入）。

- [ ] **Step 6: Commit**

  ```bash
  git add apps/api/src/app.module.ts apps/api/src/company/project-company-scope.guard.ts \
          apps/api/src/logging/action-labels.ts apps/api/src/logging/action-labels.spec.ts \
          apps/api/src/common/filters/exception-copy.spec.ts apps/api/src/bid/bid-past-round.util.spec.ts
  git commit -m "refactor(api): 删除 supervision-push 与 platform-push 模块（卡片下线，路由/标签/绊线同步收口）"
  ```

---

### Task 3: 上传类目与下载授权收口

**Files:**
- Modify: `apps/api/src/upload/upload-categories.ts`
- Modify: `apps/api/src/upload/upload.service.ts`
- Modify: `apps/api/src/upload/upload-categories.spec.ts`

**Interfaces:**
- Consumes: 无。
- Produces: `supervision_push_packet`/`supervision_push_voucher`/`platform_push_package` 不再是合法/受保护类目；存量 FileAsset 行保留在库（访问回落通用兜底：内部四角色 admin/bid_host/leader/staff 可下载，与删除前白名单同集、暴露面未变；终审更正 2026-12-09——原文误写「上传者本人+admin」）。

- [ ] **Step 1: 改 `upload-categories.spec.ts`（清理性更新——对未注册类目 `isUploadCategoryAllowedForRole` 本就恒 false，删数组元素不会先红）**

  第 ~11 行 `for (const category of ['bid_sign_packet', 'supervision_push_packet', …])` 数组删 `'supervision_push_packet',`（不再覆盖已下线类目；其余证据类目断言保留）。

- [ ] **Step 2: 改两个源文件**

  `upload-categories.ts`：`UPLOAD_CATEGORIES`（`Set<string>` 全量类目注册表）删 `'supervision_push_packet',`、`'supervision_push_voucher',` 两行（约 43-44 行）；密封排除口径注释里「EVIDENCE_PROTECTED_CATEGORIES + supervision_push_* + clarification_reply…」删「supervision_push_* +」（约 58 行）。
  `upload.service.ts`：`EVIDENCE_PROTECTED_CATEGORIES` 数组删 `'supervision_push_packet',`、`'supervision_push_voucher',`（约 51-52 行）；下载授权白名单（约 425-433 行）删 `asset.category === 'supervision_push_packet' ||`、`asset.category === 'supervision_push_voucher' ||`、`asset.category === 'platform_push_package'` 三行及「A-153：监督推送信封/凭证——管理角色可见」「对接专项 Phase 2 K3：上级平台推送离线文件包」两条注释——**保留** `clarification_reply`、`expert_signin_photo` 条目与其注释，多条件 `if` 收尾改回合法布尔式。

- [ ] **Step 3: 验证**

  Run: `cd apps/api && npx jest src/upload && npx tsc -p tsconfig.json --noEmit`
  Expected: upload 全部 spec 绿、tsc 零错。

- [ ] **Step 4: Commit**

  ```bash
  git add apps/api/src/upload/upload-categories.ts apps/api/src/upload/upload.service.ts apps/api/src/upload/upload-categories.spec.ts
  git commit -m "refactor(api): 上传类目与下载授权摘除监督/平台推送三类目（特性下线）"
  ```

---

### Task 4: 数据模型删除 + 手写迁移（金仓三步）

**Files:**
- Modify: `apps/api/prisma/schema.prisma`
- Create: `apps/api/prisma/migrations/20261209160000_drop_supervision_platform_push_logs/migration.sql`

**Interfaces:**
- Consumes: Task 2（模块已删，无运行时写这两表）。
- Produces: `SupervisionPushLog`/`PlatformPushLog` 模型与表消失；`SystemConfig` 中 `supervision_push_config` 行清除。`BidProject.supervisionPushLogs` 关系字段一并删（schema ~484 行）。

- [ ] **Step 1: schema 删模型**

  删 `model SupervisionPushLog { … }`（~3712-3730）、`model PlatformPushLog { … }`（~3734-3760，含前面两行 doc 注释）与 `BidProject` 里 `supervisionPushLogs SupervisionPushLog[]` 一行。`PlatformPushLog` 的 partial index（迁移 20260909000001）随 DROP TABLE 消失，无需单独处理。

- [ ] **Step 2: 写迁移 SQL（幂等、金仓/PG 双兼容、平铺语句）**

  ```sql
  -- 删除监督推送/上级平台推送两特性（2026-12-09 卡片下线）：日志表与配置行
  DROP TABLE IF EXISTS "SupervisionPushLog";
  DROP TABLE IF EXISTS "PlatformPushLog";
  DELETE FROM "SystemConfig" WHERE key = 'supervision_push_config';
  ```

- [ ] **Step 3: 金仓三步落库（命令全参，勿省 --schema）**

  ```bash
  cd apps/api
  npx prisma validate
  npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261209160000_drop_supervision_platform_push_logs/migration.sql
  npx prisma migrate resolve --applied 20261209160000_drop_supervision_platform_push_logs
  npx prisma generate
  npx prisma migrate status
  ```
  Expected: validate 通过；status `up to date` 无 drift。
  复核（只读）：
  ```bash
  docker exec kingbase-pg-kingbase-1 /home/kingbase/install/kingbase/bin/ksql -U system -d water_erp -c "SELECT count(*) FROM information_schema.tables WHERE table_name IN ('SupervisionPushLog','PlatformPushLog'); SELECT count(*) FROM \"SystemConfig\" WHERE key='supervision_push_config';"
  ```
  Expected: `0` 与 `0`。

- [ ] **Step 4: 验证 API 编译与单测（client 重生成后）**

  Run: `cd apps/api && npx tsc -p tsconfig.json --noEmit && pnpm test`
  Expected: 全绿（已核 seed 与业务代码零引用两模型）。

- [ ] **Step 5: Commit（schema+迁移同一提交）**

  ```bash
  git add apps/api/prisma/schema.prisma apps/api/prisma/migrations/20261209160000_drop_supervision_platform_push_logs/migration.sql
  git commit -m "refactor(api): 删除 SupervisionPushLog/PlatformPushLog 模型并落迁移（含 supervision_push_config 配置行清理）"
  ```

---

### Task 5: env 与活文档收口（含 CLAUDE.md，走 Bash）

**Files:**
- Modify: `apps/api/.env`
- Modify: `docs/db-backup.md`、`docs/crypto-key-rotation-runbook.md`、`docs/dual-envelope-production-checklist.md`（均相对 `water-erp/`）
- Modify: `/home/asus/桌面/ERP/CLAUDE.md`（**只能 Bash 改**）

**Interfaces:**
- Consumes: Task 1-4 的既成事实。
- Produces: 运维面不再出现两特性的配置与备份要求。

- [ ] **Step 1: `.env` 删两行注释配置**

  删 `#SUPERVISION_PUSH_URL=…` 与 `#SUPERVISION_KEYSTORE_DIR=…`（~117-118 行；均本就注释态，代码已不读）。

- [ ] **Step 2: 三个活文档**

  - `docs/db-backup.md`（~44 行）：整段删除「`apps/api/.data/supervision/platform-signing.json` 是平台 SM2 签名私钥…」段落。
  - `docs/crypto-key-rotation-runbook.md`：表格删 `SUPERVISION_KEYSTORE_DIR` 行（~15）；§5 标题与正文改为仅 `ADMIN_KEYSTORE_DIR`（~52）。
  - `docs/dual-envelope-production-checklist.md`（~8 行）：删「**.data/supervision/ 必须纳入备份**…」整条。

- [ ] **Step 3: CLAUDE.md（Bash + 精确替换）**

  四处：
  1. 旧轮只读段（~433）：「sunshine push/supervision push/**reopenFromAborted**」删 `/supervision push`；「接入 12 处」→「接入 11 处」；「显式豁免：swap-expert…、platform-push dispatch（公告/合同域法定报送）、bond-return/bond-ledger…」删 platform-push dispatch 条目；「（含档案清单对标卡批量登记、唱标字段卡工具行——…、平台推送清单勾选禁用）」删「、平台推送清单勾选禁用」。
  2. 双信封清单段（~494）：删「**.data/supervision/ 必须纳入备份**…」整行。
  3. SASAC 段（~618）：「与阳光采购 SCM 推送、platform-push（省公共资源交易平台）、supervision-push（监督平台）互不相干」→「与阳光采购 SCM 推送互不相干（监督推送/上级平台推送两特性已于 2026-12-09 下线删除）」。
  4. 段末追加一句下线记录（沿用该文件惯例）：「**监督推送（A-153）与上级平台推送（platform-push）已于 2026-12-09 整链删除**（前端卡片/组件/API 库、后端两模块、SupervisionPushLog/PlatformPushLog 两表与 supervision_push_config 配置行、SUPERVISION_* env 与备份要求；FileAsset 存量行保留落默认下载规则）。」
  执行方式：`python3` 按「唯一旧串→新串」逐处替换，改前备份 `CLAUDE.md.bak-20261209`（验证后删）。

- [ ] **Step 4: 验证文档无残引**

  Run: `cd water-erp && /usr/bin/grep -rn "SUPERVISION_\|supervision-push\|platform-push" docs/db-backup.md docs/crypto-key-rotation-runbook.md docs/dual-envelope-production-checklist.md apps/api/.env; /usr/bin/grep -c "supervision-push\|platform-push" /home/asus/桌面/ERP/CLAUDE.md`
  Expected: 活文档/env 零命中；CLAUDE.md 仅剩 Step 3.4 的下线记录句与 ~484 行历史叙事（带日期的既往事录，保留）。

- [ ] **Step 5: Commit**

  ```bash
  git add apps/api/.env docs/db-backup.md docs/crypto-key-rotation-runbook.md docs/dual-envelope-production-checklist.md
  git commit -m "chore(docs): 运维文档与 env 摘除监督推送/上级平台推送配置（特性下线收口）"
  ```
  CLAUDE.md 在 `/home/asus/桌面/ERP`（仓库根同一 git 仓库）：
  ```bash
  git -C /home/asus/桌面/ERP add CLAUDE.md && git -C /home/asus/桌面/ERP commit -m "docs(claude): 记录监督推送/上级平台推送下线（2026-12-09）"
  ```

---

### Task 6: 全量验证 + 面板走查 + 收尾

**Files:** 无新改动（本 Task 只验证与收尾）。

**Interfaces:**
- Consumes: Task 1-5 全部。
- Produces: 验证记录；残留物处置说明。

- [ ] **Step 1: `pnpm verify`（CI 镜像，TZ=UTC）**

  Run: `cd water-erp && pnpm verify`
  Expected: 全绿（shared 三包+client build → prisma generate/validate → api tsc/lint → 8 门户 tsc → cgzxui/copy-lint/hand-class-color 闸 → api 全量单测 → shared+8 门户 node:test）。

- [ ] **Step 2: dev 链上浏览器走查（用 2026-12-09 夹具项目 SWHI-YQ-2026120901）**

  `pnpm dev:kill && pnpm dev`（schema 变更后整体换茬），:3005 用 `Swhi-CGZX-05` 登录 → 项目管理 → 打开该项目 → 开标确认面板：
  - 两卡片不再渲染、其余区块（供应商投标状态/专家确认/评分标准/监督时间线/开标进度）正常；
  - 直接采购项目（库里 `SW-ZJ-2026111001`）面板正常渲染（isDirectProc 注释改动的行为面——原本就隐藏两卡片，现无回归）；
  - 控制台零新增报错。

- [ ] **Step 3: 残留物盘点与说明（不自动删）**

  - `apps/api/.data/supervision/`（平台签名私钥运行时目录，gitignored）：留给用户决定是否手工清理；
  - 存量 `FileAsset` 行（类目 supervision_push_*/platform_push_package）与 MinIO 对象：保留，访问回落通用兜底（内部四角色可下载，与删除前同集；FILE_PROTECTED 删除保护同步失去）；
  - 生产部署提示：api 镜像重建 + `migrate deploy` 将在生产 DROP 两表（推送台账数据不可恢复）——**需用户知情确认后执行**。

- [ ] **Step 4: 汇报**

  汇总各 Task 验证输出、迁移落库证据（Task 4 Step 3 复核输出）、走查截图要点；提醒未推送提交数（不主动 push）。

---

## 执行前确认（用户已裁定，2026-12-09）

1. **同意随迁移删表**：`SupervisionPushLog`/`PlatformPushLog` 两表 + `supervision_push_config` 配置行随迁移删除（生产 `migrate deploy` 后推送台账不可恢复，用户知情同意）。
2. **保留残留物**：`.data/supervision/` 私钥目录与存量 FileAsset/MinIO 对象不动（访问回落通用兜底：内部四角色可下载、与删除前白名单同集——终审更正，原句误写「上传者+admin」；如需收窄为仅上传者+admin 另立票）。
3. **范围即两张卡片相关**：阳光采购 SCM、国资 SASAC、监督时间线（BidSupervisionLog/`supervision:log` WS）不在范围。

## 复核记录（2026-12-09 二审，按实际代码）

- 面板五处改动点行号与内容逐一核对（77-78/128-129/405-415/1336-1339/590-592；1711 行 `fetchCurrentUser` 系中标公告发布人用途，保留）。
- `past-round-bid-confirm-readonly.test.ts` 已 `read` 面板源码（`bidConfirm`，L21）——新增「不再包含」断言有落点；platformPush 三断言在 L141-143。
- `action-labels.spec.ts` 为 `Object.keys(ACTION_LABEL_OVERRIDES)` **精确全列表**断言——先删期望项必红 ✓。
- `exception-copy.spec.ts` `INTERNAL_COPY` 为黑名单正则表——删条目属清理不先红（计划已按此修正预期）。
- `upload-categories.spec.ts` 对未注册类目角色断言恒 false——删数组元素属清理不先红（已修正）。
- app.module 引用在 14-15/87-88，全库无其他模块 import 两 Module。
- 三个上传类目在 api src 的引用**穷尽**为计划所列 4 文件 9 处；`SUPERVISION_` 前缀在模块外仅 `SUPERVISION_CONTACT_REQUIRED`（监督人联系人，无关）与 `BID_EVENT.SUPERVISION_LOG`（监督时间线，保留）。
- 顶层活文档命中只有 dual-envelope-production-checklist / db-backup / crypto-key-rotation-runbook 三份；其余命中均为带日期的历史设计/审计/修复记录，按约定保留。
- CI workflow、jest 配置、e2e 清单、五个其他门户、packages/*、release 脚本：零引用。
