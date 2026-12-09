# 第 4 处：专家库的破坏性动作与留痕 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 清空名单只对从没上过项目的专家生效；读旧快照的「从种子导入」下线；批量画像按项目归属把门、明文电话逐人判并留痕；录入与导入必须带身份证号、不再有默认口令；交付一个只出计数的存量口令核对脚本。

**Architecture:** 五项各自独立，不改表、不加迁移。清空名单把挡闸查询从「绑定了开标/评标中项目」换成「有任一未婉拒的工作位」，判定仍留在 `clearExpertRoster` 里。批量画像沿用同族路由现成的 `ProjectCompanyScopeGuard`（读请求体里的 `projectId`），逐人判定与留痕写在 `ExpertExtractionService.candidateProfiles`。身份证号的格式规则收成一个纯函数，录入（DTO 与 `createExpert`）和 CSV 导入共用。存量核对是只读脚本。

**Tech Stack:** NestJS 11、Prisma、class-validator / class-transformer、bcryptjs（`hashSync`、`compareSync`）、jest（ts-jest；e2e 用 supertest）、工作台 node:test（`tsx --test`）。

**Spec:** `docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` 的 3.4 节（封 M3-1 一条 P0；M1-1、M4-1、M5-2 三条 P1；M4-3 一条 P2）。通用做法见该文件第 2 节，部署核对与随批脚本见第 5 节，文档同步见第 6 节。漏洞原文在 `docs/审查报告-其余门户与模块漏洞审计-2026-11-23.md` 第二节 M3-1 与第三节 M 域。

## Global Constraints

- **对照的代码**：本地 main `99228a183`（2026-12-08），行号按它。开工时本地 main 须已含 `91c46a07b`（分支 `fix/ci-red-suites`，修掉远端五套红）——那五套里有一套正是 `expert-admin.e2e-spec.ts`，不含它基线就是红的；还没合就先停下问用户。
- **范围**：`apps/api/src/expert/`（`expert-admin.service.ts`、`expert-admin.controller.ts`、`expert-extraction.service.ts`、`dto/create-expert.dto.ts`、一个新建的纯函数文件）、`apps/api/test/` 新增一份 e2e、`apps/api/scripts/` 新增一个脚本、工作台四处（专家库页、抽取页、两个录入与导入组件、`lib/api/expert.ts`、`proxy.ts`）、两份文档（`CLAUDE.md`、`water-erp/ACCOUNTS.md`）。不动表结构、不动 `packages/`、不动别的门户。
- **清空名单**：勾选集里只要有任一「未婉拒」的工作位（`BidExpert.invitationStatus != 'declined'`），不论项目阶段（含已归档、流标、尚未开标），整单拒绝——409，业务码 `EXPERT_HAS_REVIEW_HISTORY`，文案点名前 3 人（多于 3 人加「等」）并指引改用退库。确认词「清空」、勾选集校验、审计断链、`ReviewTask` 清理、整体回滚都不变。业务码 `EXPERT_IN_LIVE_EVALUATION` 不再出现。
- **退库的走法**（写文案要用）：2026-11-16 两态裁定，在库 → 停用 → 退库单向；在库直退回 400「只有已停用专家可以退库（请先停用）」。所以指引写「先停用、再退库」。
- **种子导入**：路由、服务方法、`apps/web/src/proxy.ts` 白名单项删除，不留回 400 的墓碑（请求回 404）。
- **批量画像**：请求体 `{ projectId, userIds }`。`projectId` 缺失 400 `PROJECT_ID_REQUIRED`；项目不存在 404；项目归属过 `ProjectCompanyScopeGuard`。逐人判定：在本项目工作位名单内，或属操作人公司视野（admin 不限）——明文电话并写一条 `SensitiveAccessLog`（`entity='ExpertProfile'`、`field='phone'`、`actorUserId`=操作人、`ip`=请求地址）；其余人五项指标照常返回、电话掩码（前 3 后 4）、不留痕。一次最多 30 人不变。
- **身份证号**：必填；格式 `^(\d{15}|\d{17}[\dXx])$`（去首尾空格后判）；**不做校验位**（设计点名留给实施，默认不做）。口令链 `dto.password || idNumber`，不再有 `expert@2026`。CSV 导入缺证号或格式不对的行进结果清单（状态「跳过」、写明原因）、不入库。专家口令等于身份证号是有意设计，不动。
- **存量核对脚本**：只读（只有 `findMany`），只输出计数，不输出姓名、账号、证号、口令哈希。
- **测试命令**（不经 pnpm；不在 `apps/api` 目录里跑 `pnpm exec`、`pnpm test`）：
  - API 单测：`cd <工作区>/water-erp/apps/api && ./node_modules/.bin/jest <pattern>`。
  - 新导出还没实现时跑 RED：在上面的命令上加 `--transform '{"^.+\\.ts$":["ts-jest",{"isolatedModules":true}]}' --reporters=default`——否则 ts-jest 的类型诊断会让整套用例「failed to run」，看不到断言失败。
  - API 类型：`./node_modules/.bin/tsc --noEmit --incremental false`（在 `apps/api` 下）。
  - 工作台类型与单测：`cd <工作区>/water-erp/apps/web && ./node_modules/.bin/tsc --noEmit --incremental false`、`./node_modules/.bin/tsx --test "src/**/*.test.ts"`（只跑一个文件就把引号里的内容换成那个路径）。
  - e2e：在私有栈上跑（私有库、私有 Redis、私有桶），命令 `node --env-file=.env node_modules/jest/bin/jest.js --config test/jest-e2e.json --forceExit test/<文件>`；只跑一段加 `-t <用例名>`。做法见记忆 `local-e2e-isolated-harness-seed-gotchas.md`；**任何迁移之前先断言环境里的库地址含 `water_erp_e2e`**。
- **夹具里不用真实个人信息**：e2e 的专家姓名带 `e2e-rg-` 前缀，手机号用 `139000000xx`，证号用 `990000` 开头的 18 位（省份码不存在，不会是真实证号）。
- **e2e 清理顺序**：先删工作位行，再删账号与项目，不指望级联。迁移里有 `BidExpert_userId_fkey`、`BidExpert_projectId_fkey` 两条级联外键（Postgres 上有效），但开发库是金仓、服务注释里写着「`projectId` 是松列无关系」；一旦留下悬空的工作位行，`listExperts` 会抛「Inconsistent query result」、拖红全量回归（`expert-admin.e2e-spec.ts` 开头有它的教训）。「只有 declined 工作位 → 工作位行随账号一起没了」那条 e2e 依赖私有库（Postgres）上的账号外键级联——生产库上这层外键在不在，没查，不影响挡闸本身（挡闸不靠外键）。
- **报错文案**只写中文、不带内部术语与字段名。
- **主工作区有别的会话在干活**：不在主工作区动手；只在 `.worktrees/audit-b1-04`（分支 `fix/audit-b1-04-expert-roster`）里做。依赖用符号链接接进来，不跑安装命令、不跑 `prisma generate`（本处不改表，主工作区的客户端本来就是对得上的）。
- **提交**：只 `git add` 本任务列出的文件，禁 `git add -A` / `git add .`；不 push；提交前 `git branch --show-current` 与 `git status --short` 确认分支正确、没卷入他人改动；提交信息前缀 `fix(audit-b1):`（测试 `test(audit-b1):`、文档 `docs(audit-b1):` / `docs(claude-md):`），末尾 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- **CLAUDE.md** 只能用脚本改（仓库的守卫会拦 Edit 与 Write），并单独提交。
- **合回本地 main、推送**都是另起的动作：做完先报告，等用户说了再做。

## 与设计的出入（请确认）

设计 3.4 节的文字与下面几处不完全一样。默认照本计划做，不同意哪一条直接说。

| # | 设计写的 | 本计划 | 为什么 |
|---|---|---|---|
| 1 | 批量画像的 `projectId`「过项目归属断言（3.7 的函数）」 | 挂同族路由现成的 `ProjectCompanyScopeGuard`（`extract`、`extract/analysis`、`extract/confirm` 2026-12-07 起都挂它）；3.7 的 `assertBidProjectScope` 不在本处新建 | 第 7 处还没做，那个函数不存在；同事 12-07 已按用户裁定（例外仅 admin、主持人不豁免）落了这把守卫，同族路由用两套口径反而分叉。第 7 处出计划时再定两者怎么并 |
| 2 | 清空名单「前端弹窗说明与成功提示同步」 | 另加一枚「上过项目」徽标（看工作位里有没有未婉拒的行，不看阶段）；勾选框不禁用 | 库列表接口本来就带工作位数据，零接口改动；不加的话管理员只能提交后才知道谁挡了。后端仍是唯一裁判——弹窗名单是打开时的快照 |
| 3 | 成功提示同步 | 去掉「（评审记录已保留）」 | 能被清空的只有没上过项目的专家，留着这句反而让人以为上过项目的也能清 |
| 4 | 「CSV 导入缺证号的行进错误清单、不入库」 | 只拦「新建账号」这一步；已在库账号的「重导修复归属」不受影响；缺证号的行不参与归属预解析 | 「不入库」说的是建号。必跳过的行不该把单位名带进「指定归属」面板（现有规则，`importCsv` 里「只收有效行」） |
| 5 | 第 5 节「随批交付的脚本全部 dry-run 默认」 | 核对脚本只读，不设 dry-run 开关 | 没有可执行的动作。生产跑法沿用 `sync-sasac-companies.ts` 的先例（见文末「部署」） |
| 6 | 第 6 节：CLAUDE.md 删「`import-from-seed` 同读该名单」 | `water-erp/ACCOUNTS.md:45` 同一句一并改 | 同一句的副本，留着还是错的（它读的是 `User.json`/`ExpertProfile.json` 旧快照，不是名单） |
| 7 | 验收「本公司项目带名单外专家——该人电话为掩码且无留痕」 | e2e 断言两种：名单外·**本公司**的专家是明文并留痕；名单外·**他公司**的才是掩码、无留痕 | 设计正文的规则是「名单内，或属操作人公司视野」给明文——验收那一行的「名单外专家」只能读作「名单外且不在本公司」。两种都断言，哪一种读错了都会红 |
| 8 | 批量画像的掩码是「给需求方代表留的退路」 | 照做；走查时专门看这一幕 | 外部单位的临时需求方代表，确认抽取前重进抽取页，电话会是掩码。设计已接受；若觉得不合用要加「本人建的临时账号」例外，属于设计变更，另行裁定 |

## Review Focus

1. **勾选集里混着上过项目的和没上过项目的**——整单拒绝，一个都不删。→ Task 2 的「混选」用例、Task 1 的「两人混选」e2e。
2. **流标、已归档、尚未开标的项目都算「上过项目」**——判定不看阶段，实现里不该再去查项目。→ Task 2 的五种阶段参数化用例（断言不查项目表）。
3. **一个请求里名单内、本公司名单外、他公司三种人混着**——逐人判，不是整批一个口径；给掩码的那个其余指标不缺。→ Task 5 的「三种人混在一个请求里」用例、Task 1 的 e2e。
4. **合法证号不被误拦**——首尾带空格、末位小写 x、15 位旧证号都要能录。→ Task 6 的纯函数用例与「带空格的 18 位」e2e。
5. **整表没有身份证号列**——每一行都进结果清单、原因写明缺什么；不建公司、不建账号。→ Task 6 的「整表缺证号」「缺证号的行不参与归属预解析」用例、Task 1 的 e2e。

---

### Task 0: 隔离工作区与基线（只在开工时做一次）

**Files:** 不改任何受跟踪文件（只多出 `.worktrees/audit-b1-04` 这个工作区，加上本计划文件）。

- [ ] **Step 1: 前提核对**

```bash
cd /home/asus/桌面/ERP
git log --oneline -n 1 main
git merge-base --is-ancestor 91c46a07b main && echo "main 含五套红的修复" || echo "main 不含——停下问"
git status --porcelain --untracked-files=no
```

Expected: 第二条输出「含」；最后一条没有输出（别的会话没有未提交的已跟踪改动）。未跟踪的文件是别的会话的，不碰。

- [ ] **Step 2: 建工作区、接依赖、写私有环境文件**

```bash
git worktree add .worktrees/audit-b1-04 -b fix/audit-b1-04-expert-roster main
WT=/home/asus/桌面/ERP/.worktrees/audit-b1-04
for d in water-erp/node_modules water-erp/apps/api/node_modules water-erp/apps/web/node_modules; do
  ln -s /home/asus/桌面/ERP/$d "$WT/$d"
done
git -C "$WT" rev-parse --short=9 HEAD
git -C "$WT" status --short
```

Expected: 倒数第二条输出一个提交号——这是基点，记下来。`status --short` 只列出三个未跟踪的 `node_modules` 链接。

然后把私有环境写成**真实文件** `$WT/water-erp/apps/api/.env`（权限 0600；逐键从 `/tmp/e2e-harness/env.e2e` 取，库名换成 `water_erp_e2e_<小写后缀>`、Redis 换私有端口、`MINIO_BUCKET` 换私有桶名、密钥目录指到 `/tmp` 下自建的目录；不打印任何值）。

- [ ] **Step 3: 基线自检——动手前存量是绿的**

在 `$WT/water-erp/apps/api` 下跑 `./node_modules/.bin/jest src/expert/expert-admin.clear-roster.spec.ts src/expert/expert-admin.import-csv.spec.ts src/expert/expert-admin.service.spec.ts` 与 `./node_modules/.bin/tsc --noEmit --incremental false`；在 `$WT/water-erp/apps/web` 下跑类型检查与全量单测。

Expected: 全过。不过就先查清是环境问题还是存量问题，不带病往下做。

- [ ] **Step 4: 把本计划提交进分支**

```bash
cp water-erp/docs/superpowers/plans/2026-12-08-audit-batch1-04-expert-roster-destructive-actions.md "$WT/water-erp/docs/superpowers/plans/"
git -C "$WT" add water-erp/docs/superpowers/plans/2026-12-08-audit-batch1-04-expert-roster-destructive-actions.md
git -C "$WT" commit   # docs(audit-b1): 第 4 处实施计划（2026-12-08）
```

---

### Task 1: 端到端用例先行

五项的 e2e 一次写好，先在基线上跑一遍看它红，后面每个任务实现完各跑自己那一段。文件在 Task 6 末尾整份转绿后才提交——中间每个提交都保持绿的。

**Files:**
- Create: `water-erp/apps/api/test/expert-roster-guard.e2e-spec.ts`

**Interfaces:**
- Produces（给后面各任务用）：五段 describe 的名字——`种子导入已下线`、`清空名单`、`批量画像`、`录入必须带身份证号`、`CSV 导入缺证号行不入库`；`-t` 按名字单跑。

- [ ] **Step 1: 起私有栈**

按 CI 的次序：建私有库 → `prisma migrate status`（空库应报有未应用的迁移，负对照）→ `prisma migrate deploy` → `status` 干净 → 灌种子。迁移之前先断言环境里的库名是 `water_erp_e2e_<后缀>`。

- [ ] **Step 2: 写 e2e 文件**

夹具（`beforeAll` 建，`afterAll` 与 `beforeAll` 开头用同一个清理函数按前缀清）：

| 夹具 | 怎么来 |
|---|---|
| 公司甲、公司乙 | `prisma.company.create({ data: { name: 'E2E-RG-甲公司' } })`、`…乙公司` |
| 管理员、员工甲、员工乙 | `prisma.user.create`：账号 `e2e-rg-admin`（role `admin`，无公司）、`e2e-rg-staff-a`（role `staff`，公司甲）、`e2e-rg-staff-b`（公司乙）；`isActive: true`、`passwordHash: hashSync('abc123', 10)` |
| 项目甲 | `prisma.bidProject.create`：`projectCode: 'E2E-RG-A-<时间戳>'`、`name: 'E2E清空名单测试项目'`、`procurementMethod: '公开招标'`、`openTime`/`deadline` 取未来时刻、公司甲 |
| 已归档项目 | 同上，另带 `stage: 'ARCHIVED'`，公司甲 |
| 专家 | 经接口建（管理员登录后 `POST /api/expert-admin`），这样电话与证号按真实链路密封 |

辅助函数（签名）：

```ts
function loginAs(app, username, password, portal): Promise<string[]>            // 与别的套件同款
function post(app, cookie, path, body)                                          // 带 Cookie 与 X-Portal: web
async function mkExpert(app, adminCookie, displayName, companyId, phone, idNumber): Promise<{ id: string }>
async function bindExpert(projectId, userId, expertName, invitationStatus): Promise<void>   // prisma.bidExpert.create，major '水利工程'
async function clearRoster(app, adminCookie, userIds: string[])                 // POST /api/expert-admin/clear-expert-roster { confirm: '清空', userIds }
async function purgeFixtures(prisma)   // 顺序：工作位行 → sensitiveAccessLog（按 actorUserId）→ auditLog（按 userId）→ 账号（username 以前缀开头）→ 项目（projectCode 以前缀开头）→ 公司
```

用例（名字与断言）：

**`种子导入已下线`**
- `管理员调 import-from-seed → 404，专家账号数不变`：`POST /api/expert-admin/import-from-seed` 状态 404；调用前后 `prisma.user.count({ where: { role: 'bid_expert' } })` 相等。

**`清空名单`**
- `已归档项目上的 confirmed 工作位 → 409，专家与工作位都还在`：建专家甲、绑到已归档项目（`confirmed`）→ 409，`body.code === 'EXPERT_HAS_REVIEW_HISTORY'`，`body.error` 含专家姓名与「退库」；`prisma.user.findUnique` 仍在，`prisma.bidExpert.count({ where: { userId } })` 为 1。
- `两人混选（一人上过已归档项目）→ 409，两人都还在`。
- `只有 declined 工作位 → 清空成功，工作位行随账号一起没了`：`clearedExperts === 1`；账号查不到；`bidExpert.count` 为 0。

**`批量画像`**
- `他公司员工 → 403`：员工乙调 `POST /api/expert-admin/extract/profiles`，body `{ projectId: 项目甲, userIds: [名单内专家] }` → 403，`body.code === 'COMPANY_SCOPE_FORBIDDEN'`。
- `本公司员工一次要三种人 → 逐人判`：名单内专家（绑项目甲、`confirmed`）、本公司名单外专家（公司甲）、他公司专家（公司乙）。前两人 `phone` 等于录入时的明文；第三人 `phone` 匹配 `/^139\*{4}\d{4}$/` 且末 4 位对得上；三人的 `specialty`、`pastProjects`、`matchScore` 都在。`prisma.sensitiveAccessLog.findMany({ where: { entity: 'ExpertProfile', field: 'phone', actorUserId: 员工甲 } })` 恰两行，`targetId` 是前两人，`ip` 非空。
- `不带 projectId → 400`（`PROJECT_ID_REQUIRED`）；`projectId 不存在 → 404`。

**`录入必须带身份证号`**
- `不带键、带 null、纯空格 → 都是 400，账号没建`（三种各发一次；`prisma.user.count({ where: { username: 'e2e-rg-无证号' } })` 为 0）。
- `格式不对 → 400`：`'12345'`、`'abcdefghabcdefghab'`。
- `证号首尾带空格 → 201，口令等于身份证号`：`compareSync('99000019900101001X', user.passwordHash)` 为真，专家档案里的证号拆封后等于去掉空格的值。

**`CSV 导入缺证号行不入库`**
- 管理员调 `POST /api/expert-admin/import-csv`，三行：缺证号、证号 `'12345'`、证号合法 → `imported === 1`、`skipped === 2`；前两行 `状态 === '跳过'`，原因分别是「缺少身份证号」与含「身份证号格式不正确」；`E2E…缺证号` 与 `…格式错` 两个账号查不到；合法那行建了号，口令与证号比对通过。
- `整表没有身份证号列 → 全部跳过，不建公司也不建账号`：两行带单位名（不在主数据、也不在集团名单里的名字）、都不带证号 → `imported === 0`、`body.needMapping` 不存在、两个账号查不到。

- [ ] **Step 3: 在基线上跑，确认它红**

```bash
cd "$WT/water-erp/apps/api"
node --env-file=.env node_modules/jest/bin/jest.js --config test/jest-e2e.json --forceExit test/expert-roster-guard.e2e-spec.ts
```

Expected: 五段都红，而且红在断言上——种子导入不是 404；清空名单返回 2xx；画像他公司员工拿到 200 与明文、留痕 0 条；不带证号 201；CSV `imported` 是 2。把实际结果抄进文末「执行记录」。

> 基线上 `import-from-seed` 会真的把 `User.json` 里的旧专家导进**私有库**（这正是要下线的原因）。私有库是一次性的，不影响开发库与生产；最后的全量轮从空库重来。

---

### Task 2: 清空名单挡闸（接口）

**Files:**
- Modify: `water-erp/apps/api/src/expert/expert-admin.service.ts:3645-3705`（`clearExpertRoster` 与它头上的注释）
- Modify: `water-erp/apps/api/src/expert/expert-admin.controller.ts:386-391`（方法注释与 Swagger 摘要）
- Test: `water-erp/apps/api/src/expert/expert-admin.clear-roster.spec.ts`

**Interfaces:**
- Produces: `clearExpertRoster` 的错误契约——409 `{ error, code: 'EXPERT_HAS_REVIEW_HISTORY' }`，`error` 形如「勾选的专家中有 2 人上过项目（专家一、专家二），清空会连同他们的评审记录一起删掉。上过项目的专家请在专家列表里先停用、再退库，或取消勾选这些专家」。Task 3 的页面文案与它对齐。

- [ ] **Step 1: 改单测，先红**

`EXPERTS` 补 `displayName`（专家一…专家五，前两个沿用现有行）；`prisma.bidExpert.findMany` 改成按 `where` 过滤的桩（认 `userId.in` 与 `invitationStatus.not`）；加两张可改的表 `BINDINGS`、`PROJECTS`，`bidProject.findMany` 按 `id.in` 过滤。原「绑定开标/评标中项目 → 409」与「declined 绑定不挡清空」两条的断言并进下面前两条，期望不放松。

```ts
it.each(['ARCHIVED', 'ABORTED', 'DOWNLOAD', 'OPENING', 'EVALUATING'])(
  '有 %s 项目上的 confirmed 工作位 → 409 EXPERT_HAS_REVIEW_HISTORY，不看项目阶段', …);
// BINDINGS=[{ e1, p1, confirmed }]；rejects ConflictException；getResponse() 的 code 与文案（含「专家一」「退库」）；
// prisma.bidProject.findMany 与 prisma.$transaction 都没被调用

it('只有 declined 绑定 → 放行；删账号的语句带上该专家（工作位行随账号级联删）', …);
// BINDINGS=[{ e1, p1, declined }]、PROJECTS=[{ p1, 在评项目, EVALUATING }]；clearedExperts===1；
// tx.user.deleteMany 收到 { where: { id: { in: ['e1'] } } }；挡闸查询的 where.invitationStatus 等于 { not: 'declined' }

it('混选：一人上过项目 → 整单拒绝，没上过项目的那一个也不删', …);
// BINDINGS=[{ e2, p1, confirmed }]；清 ['e1','e2'] → 409，文案含「专家二」不含「专家一」；$transaction 没被调用

it('点名最多 3 人：4 人上过项目 → 列前 3 人并带「等」，人数写 4', …);
// 文案匹配 /有 4 人上过项目（专家一、专家二、专家三 等）/，不含「专家五」
```

Run: `./node_modules/.bin/jest src/expert/expert-admin.clear-roster.spec.ts`
Expected: 红——已归档与流标两种放行了，业务码还是旧码。

- [ ] **Step 2: 实现**

`clearExpertRoster` 里：`targets` 的 `select` 加 `displayName`；挡闸只留一条查询——`bidExpert.findMany({ where: { userId: { in: ids }, invitationStatus: { not: 'declined' } }, select: { userId: true } })`；命中即抛 409（文案见 Interfaces：人数 = 命中人数，姓名取勾选顺序的前 3 个，多于 3 个加「 等」）；删掉按项目阶段再查一次的 `bidProject.findMany`。方法头注释里「评审记录全部保留」一段改写成：只对没上过项目的专家生效，上过项目的被挡闸拒、走退库——删号会级联删掉工作位与评分链。控制器的注释与 Swagger 摘要去掉「生产禁用」「在评挡闸」，写明「上过项目的专家会被拒绝，改用退库」。

- [ ] **Step 3: 单测转绿、类型检查、e2e 那一段转绿**

Run: 上面的 jest 命令；`./node_modules/.bin/tsc --noEmit --incremental false`；e2e 加 `-t 清空名单`。
Expected: 单测全过（含原有的确认词、未勾选、非法目标、生产可用、正常清空顺序五条）；e2e 三条全绿。

- [ ] **Step 4: 变异自查**

把实现里的挡闸改回「查到绑定后再按 `stage in ['OPENING','EVALUATING']` 过滤」→ 参数化用例的 `ARCHIVED`、`ABORTED`、`DOWNLOAD` 三个必须红。改回去。

- [ ] **Step 5: Commit**

```bash
git -C "$WT" add water-erp/apps/api/src/expert/expert-admin.service.ts water-erp/apps/api/src/expert/expert-admin.controller.ts water-erp/apps/api/src/expert/expert-admin.clear-roster.spec.ts
git -C "$WT" commit   # fix(audit-b1): 清空名单——有未婉拒的工作位即整单拒绝，不论项目阶段（M3-1）
```

---

### Task 3: 清空名单弹窗与提示（页面）

**Files:**
- Modify: `water-erp/apps/web/src/app/(main)/expert/repository/page.tsx:37-38`（旁边加一个判定函数）、`:78`、`:120`、`:156`、`:561`、`:744-766`、`:804-813`
- Modify: `water-erp/apps/web/src/lib/api/expert.ts:643-644`（注释）
- Create: `water-erp/apps/web/src/lib/expert-roster-audit.test.ts`（本处的页面读源码用例都放这一个文件，后面的任务往里追加）

**Interfaces:**
- Consumes: Task 2 的错误契约。
- Produces: 页面文案（Task 8 走查按它核对）——

| 位置 | 改后 |
|---|---|
| 弹窗说明（747） | 勾选要删除的专家——只删名单与随账号档案 |
| 弹窗正文（765-766） | 删除勾选专家的名单与账号档案（含证书、履职评价、站内通知），审计留痕保留。**上过项目的专家不能在这里清空**——清空会连同他们的评审记录一起删掉。这类专家请在专家列表里先停用、再「退库」。 |
| 徽标（813 旁） | 名单行里工作位含未婉拒的行、且不是在评中的，标「上过项目」（配色用 `var(--warning)`，样式照「在评中」那枚） |
| 成功提示（156） | 已清空专家名单 N 名 |

- [ ] **Step 1: 写读源码用例，先红**

```ts
const page = stripComments(read('../app/(main)/expert/repository/page.tsx'));
test('清空名单弹窗：说明与提示跟后端挡闸一致（2026-12-08 审计第 4 处）', () => {
  assert.doesNotMatch(page, /评审记录已保留/);
  assert.doesNotMatch(page, /参与开标\/评标中项目的专家会被后端拒绝/);
  assert.match(page, /上过项目的专家不能在这里清空/);
  assert.match(page, /先停用、再「退库」/);
  assert.match(page, /toast\.success\(`已清空专家名单 \$\{[\w.]+\} 名`\)/);
  // 「上过项目」的判定：有任一未婉拒的工作位，不看阶段
  assert.match(page, /const everBoundOf = \([^)]*\) => rows\.some\(\s*\w+ => \w+\.invitationStatus !== 'declined'\s*\)/);
  assert.ok(page.match(/everBoundOf\(/g)?.length >= 2);   // 定义之外还有调用
  // 指引走得通：同一页上有「退库」按钮
  assert.match(page, />退库<\/button>/);
});
```

Run: `./node_modules/.bin/tsx --test src/lib/expert-roster-audit.test.ts`（在 `apps/web` 下）
Expected: 红——旧文案还在、判定函数不存在。

- [ ] **Step 2: 实现**

在 `activeInFlightOf` 旁边加 `const everBoundOf = (rows: { invitationStatus: string }[]) => rows.some(b => b.invitationStatus !== 'declined');`（注释写明与清空名单挡闸同口径）；弹窗名单行 `const bound = everBoundOf(e.bidExperts ?? [])`，`live` 照旧，徽标按上表；四处文案照上表；三处注释里的「在评挡闸/拦截」改成「上过项目挡闸」。只改文字与一个徽标，不动样式类体系（cgzxui：徽标是文字级元素，不加阴影）。

- [ ] **Step 3: 转绿、类型检查、变异自查、文案闸**

Run: 上面的测试命令；`./node_modules/.bin/tsc --noEmit --incremental false`；`cd "$WT/water-erp" && bash scripts/copy-lint.sh --ci`；`bash scripts/check-cgzxui-redcards.sh --ci`。
Expected: 全过。变异：把成功提示改回带「（评审记录已保留）」、或把 `everBoundOf` 里换成按阶段过滤 → 用例红。改回去。

- [ ] **Step 4: Commit**

```bash
git -C "$WT" add "water-erp/apps/web/src/app/(main)/expert/repository/page.tsx" water-erp/apps/web/src/lib/api/expert.ts water-erp/apps/web/src/lib/expert-roster-audit.test.ts
git -C "$WT" commit   # fix(audit-b1): 清空名单弹窗——说明、徽标与提示跟新挡闸一致
```

---

### Task 4: 种子导入下线

**Files:**
- Modify: `water-erp/apps/api/src/expert/expert-admin.controller.ts:527-532`（删）
- Modify: `water-erp/apps/api/src/expert/expert-admin.service.ts:3-4`（`readFileSync`、`join` 两个引入，删）、`:925-1004`（`importFromSeed`，删）、`:195`、`:740`（两处注释里的「种子导入」字样）
- Modify: `water-erp/apps/api/src/expert/dto/create-expert.dto.ts:7`（注释）
- Modify: `water-erp/apps/web/src/proxy.ts:45`（半句注释）、`:52`（白名单项）
- Create: `water-erp/apps/api/src/expert/expert-admin.seed-import-retired.spec.ts`
- Test: Task 1 的 e2e「种子导入已下线」；Task 3 的页面用例文件追加一条

- [ ] **Step 1: 写路由绊线，先红**

照 `supplier-portal/dual-v2-reupload-retired.spec.ts` 的写法（读 Nest 路由元数据，带阳性对照）：`listRoutes(ExpertAdminController)` 里有 `POST import-csv`、`POST clear-expert-roster`、`POST extract/profiles`（对照），没有 `POST import-from-seed`；`ExpertAdminService.prototype` 上有 `importCsv`（对照），没有 `importFromSeed`；服务源码去注释后不含 `import-from-seed`、`readFileSync(`。页面用例文件追加：`proxy.ts` 去注释后不含 `import-from-seed`。

Run: 两边的单测命令。
Expected: 红——路由、方法、白名单项都还在。

- [ ] **Step 2: 删**

路由处理方法、服务方法、两个不再使用的引入、`proxy.ts` 的白名单项与那半句注释、注释里的「种子导入」字样。`join` 在这个文件里只剩数组方法上的调用，`node:path` 的引入整个删掉。

- [ ] **Step 3: 转绿、类型检查、残留扫描**

Run: 两边的单测；API 与工作台的类型检查；`/usr/bin/grep -rn "import-from-seed\|importFromSeed" "$WT/water-erp/apps" "$WT/water-erp/packages" --include=*.ts --include=*.tsx`。
Expected: 全过；残留扫描只剩 Task 1 的 e2e 文件与绊线（它们是故意写这个名字的）。

- [ ] **Step 4: e2e 那一段转绿，提交**

Run: e2e 加 `-t 种子导入已下线`。Expected: 1 passed。

```bash
git -C "$WT" add water-erp/apps/api/src/expert/expert-admin.controller.ts water-erp/apps/api/src/expert/expert-admin.service.ts water-erp/apps/api/src/expert/dto/create-expert.dto.ts water-erp/apps/api/src/expert/expert-admin.seed-import-retired.spec.ts water-erp/apps/web/src/proxy.ts water-erp/apps/web/src/lib/expert-roster-audit.test.ts
git -C "$WT" commit   # fix(audit-b1): 种子导入下线——读旧快照、无审计的入口删除（M1-1）
```

---

### Task 5: 批量画像按项目与公司给明文

**Files:**
- Modify: `water-erp/apps/api/src/expert/expert-extraction.service.ts:889-959`（`candidateProfiles` 与注释；引入 `maskPhone`、`logSensitiveAccess`、`scopeCompanyIds`）
- Modify: `water-erp/apps/api/src/expert/expert-admin.controller.ts:180-187`
- Modify: `water-erp/apps/web/src/lib/api/expert.ts:206-209`
- Modify: `water-erp/apps/web/src/app/(main)/expert/extract/page.tsx:1566-1586`
- Create: `water-erp/apps/api/src/expert/expert-extraction.profiles.spec.ts`
- Test: Task 1 的 e2e「批量画像」；Task 3 的页面用例文件追加一条

**Interfaces:**
- Produces: `candidateProfiles(projectId: string, userIds: string[], operator?: AuthenticatedUser, ip?: string, portalSource?: string): Promise<{ items: … }>`——`items` 的形状不变（`phone` 多数情况下是明文或掩码串）。控制器：`this.extractionService.candidateProfiles(body.projectId, userIds, req.user, req.ip, portalSourceOf(req))`。页面：`fetchExtractionProfiles(projectId: string, userIds: string[])`。

- [ ] **Step 1: 写单测，先红**

用 `Test.createTestingModule` 直构 `ExpertExtractionService`（`PrismaService` 给桩，其余四个依赖与 `CompanyScopeService` 给空对象；`resolveScope` 按用例给返回值）。`bidExpert.findMany` 的桩按 `where.projectId` 分两路：带它的是名单查询，不带的是在评负荷查询。

```ts
it('项目不存在 → 404', …);
it('名单内专家 → 明文电话，写一条留痕（ExpertProfile / phone / 操作人 / 请求地址）', …);
it('名单外、本公司 → 明文，写一条留痕', …);
it('名单外、他公司 → 掩码（前 3 后 4 对得上明文）、不留痕，其余指标照常有值', …);
it('三种人混在一个请求里 → 逐人判：两条明文两条留痕，一条掩码', …);
it('没有公司的操作人看没有公司的专家 → 掩码', …);              // resolveScope 回 { all: false, companyIds: ['__no_company__'] }
it('管理员（全部公司）→ 名单外、他公司也是明文并留痕', …);
it('30 人上限与去重不变：31 个去重后 30 个入参，查询只带 30 个', …);
it('userIds 为空 → { items: [] }，不查库', …);
```

Run: `./node_modules/.bin/jest src/expert/expert-extraction.profiles.spec.ts`（新签名未实现，加 RED 的 `--transform` 参数）
Expected: 红。

- [ ] **Step 2: 实现服务与控制器**

`candidateProfiles`：`ids` 为空照旧直接返回；查项目（`bidProject.findUnique`，只取 `id`），没有抛 `NotFoundException('项目不存在')`；取本项目名单 `bidExpert.findMany({ where: { projectId, userId: { in: ids } }, select: { userId: true } })`；`resolveScope(operator, undefined, portalSource)`；专家查询补取 `companyId`；逐人 `能看明文 = 在本项目名单内 || 视野是全部 || (有归属公司 且 在视野的公司集里)`；明文的调 `logSensitiveAccess(this.prisma, operator, 'ExpertProfile', u.id, 'phone', ip)`，其余 `maskPhone(openPiiForMask(…))`。方法注释里「电话为明文出口」一段改成新口径。

控制器：`@Body() body: { projectId?: string; userIds?: string[] }`；`projectId` 去空格后为空抛 400 `{ error: '缺少项目', code: 'PROJECT_ID_REQUIRED' }`（与同文件 `extract/analysis` 的写法一致）；挂 `@UseGuards(ProjectCompanyScopeGuard)`；`userIds` 的过滤与截断 30 不变；Swagger 摘要补「电话按项目名单与公司视野给明文或掩码，明文留痕」。

- [ ] **Step 3: 改页面**

`fetchExtractionProfiles(projectId: string, userIds: string[])`，请求体 `{ projectId, userIds }`。抽取页那段 effect：没有项目（`!pid`）不发请求；调用改成 `fetchExtractionProfiles(pid, needIds)`；依赖数组加 `pid`。页面用例文件追加：

```ts
test('批量画像：请求带上项目，调用处传的是当前项目（2026-12-08 审计第 4 处）', () => {
  const api = stripComments(read('api/expert.ts'));
  assert.match(api, /export function fetchExtractionProfiles\(projectId: string, userIds: string\[\]\)/);
  assert.match(api, /'\/expert-admin\/extract\/profiles', \{ projectId, userIds \}/);
  const page = stripComments(read('../app/(main)/expert/extract/page.tsx'));
  const calls = [...page.matchAll(/fetchExtractionProfiles\(([^)]*)\)/g)];
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].replace(/\s+/g, ''), 'pid,needIds');
  const effect = page.slice(page.indexOf('const profileFetchedKeyRef'), page.indexOf('alternativeExperts, pid]'));
  assert.match(effect, /!pid/);      // 没有项目时不发请求
});
```

- [ ] **Step 4: 转绿、类型检查、e2e 那一段转绿、变异自查**

Run: 两边的单测与类型检查；e2e 加 `-t 批量画像`。
Expected: 全绿。变异：把「其余人给掩码」改回一律明文 → 「他公司」与「三种人」两条红、e2e 那条红；把调用处的 `pid` 去掉 → 页面用例红。改回去。

- [ ] **Step 5: Commit**

```bash
git -C "$WT" add water-erp/apps/api/src/expert/expert-extraction.service.ts water-erp/apps/api/src/expert/expert-admin.controller.ts water-erp/apps/api/src/expert/expert-extraction.profiles.spec.ts water-erp/apps/web/src/lib/api/expert.ts "water-erp/apps/web/src/app/(main)/expert/extract/page.tsx" water-erp/apps/web/src/lib/expert-roster-audit.test.ts
git -C "$WT" commit   # fix(audit-b1): 批量画像——按项目归属把门，明文电话逐人判并留痕（M4-1、M4-3）
```

---

### Task 6: 录入与导入必须带身份证号

**Files:**
- Create: `water-erp/apps/api/src/expert/expert-id-number.util.ts`、`expert-id-number.util.spec.ts`
- Modify: `water-erp/apps/api/src/expert/dto/create-expert.dto.ts:15`、`:28-29`
- Modify: `water-erp/apps/api/src/expert/expert-admin.service.ts:640-706`（`createExpert` 开头与口令一行）、`:2631`、`:2759-2785`（`importCsv`）、`:2769`（注释）
- Modify: `water-erp/apps/api/src/expert/expert-admin.service.spec.ts:734-736`（基础 `dto` 补 `idNumber`）并追加用例
- Modify: `water-erp/apps/api/src/expert/expert-admin.import-csv.spec.ts`（追加三条）
- Modify: `water-erp/apps/api/test/expert-admin.e2e-spec.ts:201-205`（管理员录入的请求体补 `idNumber`）
- Modify: `water-erp/apps/web/src/components/expert/expert-entry-dialog.tsx:208`、`expert-csv-actions.tsx:401`、`:408`
- Test: Task 1 的 e2e「录入必须带身份证号」「CSV 导入缺证号行不入库」；Task 3 的页面用例文件追加一条

**Interfaces:**
- Produces: `expert-id-number.util.ts` 导出 `EXPERT_ID_NUMBER_RE = /^(\d{15}|\d{17}[\dXx])$/` 与 `normalizeExpertIdNumber(raw: string | null | undefined): string | null`（去首尾空格；合规回去掉空格的值，否则 `null`）。错误契约：400 `ID_NUMBER_REQUIRED`「请填写身份证号」、400 `ID_NUMBER_INVALID`「身份证号格式不正确，应为 15 位数字或 18 位（末位可为 X）」；CSV 结果行原因「缺少身份证号」与同上那句格式提示。

- [ ] **Step 1: 写单测，先红**

纯函数用例：18 位（末位数字、大写 X、小写 X）、15 位、首尾带空格 → 回去掉空格的值；17 位、含别的字母、空串、纯空格、`null`、全角数字 → `null`。

`expert-admin.service.spec.ts`：基础 `dto` 加 `idNumber: '99000019900101001X'`，追加——

```ts
it('缺身份证号 → 400 ID_NUMBER_REQUIRED，一次库都不查', …);           // findFirst / findUnique 都没被调用
it('证号格式不对 → 400 ID_NUMBER_INVALID', …);
it('不带 password → 口令等于身份证号（比对通过），档案里的证号是密文', …);   // compareSync；isSealedFieldSm
it('15 位旧证号 → 放行', …);
it('源码里不再有默认口令常量（服务与 DTO，去注释后）', …);             // 不含 expert@2026
```

`expert-admin.import-csv.spec.ts` 追加——缺证号的行「跳过：缺少身份证号」且没建号；格式不对的行跳过、原因含「身份证号格式不正确」；带未命中单位名的缺证号行不触发 `needMapping`（镜像现有「缺姓名/专业的无效行不参与归属预解析」那条）。

Run: 三个 spec。Expected: 红。

- [ ] **Step 2: 实现**

DTO：`idNumber` 改必填——`@Transform`（字符串去首尾空格）、`@IsString()`、`@IsNotEmpty({ message: '请填写身份证号' })`、`@Matches(EXPERT_ID_NUMBER_RE, { message: … })`；两处注释同步。`createExpert` 开头（任何查库之前）调 `normalizeExpertIdNumber`，`null` 时按「空」与「不空但格式不对」分别抛两个 400；口令一行改 `hashSync(dto.password?.trim() || idNumber, 10)`；档案写 `sealPii(idNumber)`。`importCsv`：归属预解析的「有效行」加「证号合规」；行循环里执业资格检查之后加证号检查（缺或不对 → 跳过并写原因），把 `idNumber` 传给 `createExpert`。e2e 的管理员录入请求体补一个 `990000` 开头的证号。

- [ ] **Step 3: 页面提示**

录入弹窗 208 行去掉括号那半句；导入组件两处必填说明加上身份证号。页面用例文件追加：两个组件去注释后都不含「默认口令」，导入组件含「姓名、专业领域、身份证号必填」与「必填姓名/专业领域/身份证号」。

- [ ] **Step 4: 转绿、类型检查、e2e 转绿、变异自查**

Run: 三个 spec 与两边类型检查；e2e 加 `-t 身份证号` 与 `-t CSV`。
Expected: 全绿。变异：把口令一行改回带回退的写法 → 「源码里不再有默认口令常量」红；去掉 CSV 的证号检查 → 两条红、e2e 那条红。改回去。

- [ ] **Step 5: 整份 e2e 转绿后提交两笔**

Run: Task 1 的 e2e 文件整份（五段）。Expected: 全绿。

```bash
git -C "$WT" add water-erp/apps/api/src/expert/expert-id-number.util.ts water-erp/apps/api/src/expert/expert-id-number.util.spec.ts \
  water-erp/apps/api/src/expert/dto/create-expert.dto.ts water-erp/apps/api/src/expert/expert-admin.service.ts \
  water-erp/apps/api/src/expert/expert-admin.service.spec.ts water-erp/apps/api/src/expert/expert-admin.import-csv.spec.ts \
  water-erp/apps/api/test/expert-admin.e2e-spec.ts \
  water-erp/apps/web/src/components/expert/expert-entry-dialog.tsx water-erp/apps/web/src/components/expert/expert-csv-actions.tsx \
  water-erp/apps/web/src/lib/expert-roster-audit.test.ts
git -C "$WT" commit   # fix(audit-b1): 录入与导入专家必须带身份证号，口令链不再有默认口令（M5-2）
git -C "$WT" add water-erp/apps/api/test/expert-roster-guard.e2e-spec.ts
git -C "$WT" commit   # test(audit-b1): 第 4 处端到端用例（五项）
```

---

### Task 7: 存量口令核对脚本

**Files:**
- Create: `water-erp/apps/api/scripts/check-expert-default-password.ts`
- Create: `water-erp/apps/api/scripts/check-expert-default-password.spec.ts`

**Interfaces:**
- Produces: `countLegacyDefaultPasswords(rows: Array<{ passwordHash: string | null }>): { accounts: number; legacyDefault: number; noPassword: number }`（入参只有口令哈希——拿不到姓名与账号，想输出也输出不了）；`main()` 只做一次 `user.findMany({ where: { OR: [{ role: 'bid_expert' }, { isTempExpert: true }] }, select: { passwordHash: true } })`，打印三个数。主流程挂在文件末尾的 `if (require.main === module)` 里（与 `backfill-opening-handover.ts` 同款）——单测引入这个文件时不连库；模块顶层不建 `PrismaClient`，连接串只从进程环境读（生产由 compose 的 `env_file` 给，开发机用命令行的 `--env-file` 给）。

- [ ] **Step 1: 写单测，先红**

两个 `hashSync('expert@2026', 10)`、一个别的口令、一个 `null` → `{ accounts: 4, legacyDefault: 2, noPassword: 1 }`；源码绊线两条（脚本去注释后）：没有对 `prisma.user`、`prisma.expertProfile` 的 `create`/`update`/`delete`/`upsert` 调用；`select` 里只取 `passwordHash`（查询语句里不出现 `displayName`、`username`），打印语句的实参里只有那三个计数。

Run: `./node_modules/.bin/jest check-expert-default-password`（在 `apps/api` 下；`scripts/` 是 jest 的补充根）。
Expected: 红——文件不存在。

- [ ] **Step 2: 实现并转绿**

Run: 同上。Expected: 全过。

- [ ] **Step 3: 在开发库上跑一遍（只出计数）**

工作区里的 `.env` 是私有栈的，这里显式指到主工作区开发环境的那一份——只在这个进程里读，不打印：

```bash
cd "$WT/water-erp/apps/api" && node --env-file=/home/asus/桌面/ERP/water-erp/apps/api/.env ./node_modules/tsx/dist/cli.mjs scripts/check-expert-default-password.ts
```

Expected: 三行计数。抄进文末「执行记录」。脚本只读，不改任何行。（审查报告 2026-11-23 在开发库上离线比过一次：180 名启用专家里旧默认口令 0 名——这次的数应当还是 0；不是 0 就如实报，不去改。）

- [ ] **Step 4: Commit**

```bash
git -C "$WT" add water-erp/apps/api/scripts/check-expert-default-password.ts water-erp/apps/api/scripts/check-expert-default-password.spec.ts
git -C "$WT" commit   # fix(audit-b1): 存量核对——专家账号里口令仍是旧默认口令的有多少（只读、只出计数）
```

---

### Task 8: 整体验证、文档同步、页面走查

**Files:**
- Modify: `water-erp/ACCOUNTS.md:45`
- Modify: `CLAUDE.md:254`（用脚本改，单独提交）
- Modify: 本计划文末追加「执行记录」

- [ ] **Step 1: 全量验证（两个时区各一轮）**

在 `apps/api` 下：`TZ=UTC` 与 `TZ=Asia/Shanghai` 各跑一遍全量单测（`./node_modules/.bin/jest`，从结果汇总行读套数与条数）；类型检查；改动过的接口文件过一遍 eslint（`./node_modules/.bin/eslint <文件> -f json`）。
在 `apps/web` 下：类型检查与全量单测。
在 `water-erp` 下：`bash scripts/copy-lint.sh --ci`、`bash scripts/check-cgzxui-redcards.sh --ci`、`node scripts/check-hand-class-color.mjs --ci`。
全量 e2e：两个时区各从空库起一轮（迁移 → 状态干净 → 构建 → 启动冒烟 `/api/docs` 200 → 灌种子 → 全量 e2e → 默认拒绝抽查）；私有库上库名守卫那套照旧带 `CI=true` 单跑。

Expected: 单测、类型、三道闸全过；e2e 31 套全绿（原 30 套加本处的 1 套）。

- [ ] **Step 2: 文档**

`ACCOUNTS.md:45` 删「；`POST /expert-admin/import-from-seed` 同读该名单（走 PENDING 待审核）」。`CLAUDE.md:254` 同一句删掉，并在那一段后面加一段（要点）：清空名单只对没上过项目的专家生效、挡闸口径与业务码、`import-from-seed` 已删、`extract/profiles` 的请求体与明文规则、录入与导入证号必填与口令链、核对脚本的跑法。CLAUDE.md 那一行很长，用脚本按起止标记替换，先干跑再落盘（记忆 `parallel-wip-isolated-worktree` 里有做法）。

```bash
git -C "$WT" add water-erp/ACCOUNTS.md
git -C "$WT" commit   # docs(audit-b1): 账号说明——种子导入入口已下线
git -C "$WT" add CLAUDE.md
git -C "$WT" commit   # docs(claude-md): 专家库破坏性动作与留痕（审计第 4 处）
```

- [ ] **Step 3: 报告并等用户定合回**

把两个时区的数字、e2e 结果、开发库核对脚本的三行计数、本计划的「与设计的出入」逐条回给用户。**合回本地 main 与推送都等用户说了再做**（合回前重看 main 的头与 `git status`，别的会话可能往前走了）。

- [ ] **Step 4: 页面走查（合回本地 main 之后，在开发环境的 :3005 上）**

无头浏览器驱动按记忆 `headless-chrome-hydration-dead.md` 的配方（地址用 localhost、带 `--no-proxy-server`）。三幕：

1. 专家库 → 清空专家列表：弹窗说明与正文是新文案；列表里上过项目的人有「上过项目」徽标、在评的人仍是「在评中」。只看不点确认。
2. 抽取向导重进（含需求方代表）：打开一个已确认抽取的项目的抽取页，看画像请求的请求体带 `projectId`；名单内专家电话是明文；外部单位的临时需求方代表电话是掩码（注：确认抽取后代表进了项目名单，按设计名单内给明文，掩码那一幕在确认抽取之前；见「执行中与计划的出入」第 13 条）。**不点「通知」。**
3. 录入专家弹窗与导入弹窗：提示里没有「默认口令」，必填说明带身份证号。

登录用的账号选当前没有在线会话的，走查完登出。库里没有「已确认抽取的项目」时先问用户要不要造临时数据，不默认造。

- [ ] **Step 5: 收尾**

私有桶、私有库、私有 Redis、私有 `.env`、`/tmp` 下自建的目录与脚手架按清单删；核对主工作区依赖目录的指纹没变、共用的 `water_erp_e2e` 库与 `water-erp-redis-e2e` 没被动过；工作区等用户定了合回之后再摘。

---

## 部署

- **接口与 :3005 同批部署**（第 4 处改了接口契约）。先接口后门户可以，反过来不行：新门户的清空弹窗写着「上过项目的不能清空」，旧接口却会放行。旧门户配新接口时，画像请求不带 `projectId` 回 400，抽取页重进电话显示「—」，流程不断。
- 不带迁移，不用重建 OCR 镜像，不涉及 ai-bid worker 的队列。
- **生产部署后跑一次核对**（在后端机的 compose 目录）：

```bash
docker-compose -f docker-compose.backend-run.yml run --rm api npx tsx scripts/check-expert-default-password.ts
```

只出三个计数。旧默认口令的账号数不为 0 时怎么处置（通知改密、还是停用后退库）由用户定，本计划不做自动改密。

## 不在本计划内

- 两份定稿快照（仓库根报价附录 B、第三方测试交底附件的接口清单）里仍列着 `import-from-seed`，不改。
- `User.json`/`ExpertProfile.json` 里那 187 名旧专家的个人信息：下线后除了灌种子时的「装载再清空」，不再有任何代码读它们。要不要从快照里拿掉，另议。
- 审查报告第七节的文档漂移清单销账——整批末尾统一做。
- 3.7 的 `assertBidProjectScope`——第 7 处出计划时定，届时要定它和 `ProjectCompanyScopeGuard`（有主持人例外 / 没有）怎么并。
- 审查模板第 5 节新增裁定（整批的文档同步项）。

## 执行记录

**执行方式与现场（2026-12-08）**：本会话内逐任务执行（executing-plans），隔离工作区 `.worktrees/audit-b1-04`、分支 `fix/audit-b1-04-expert-roster`、基点 `91c46a07b`（本地 main 当时的头）。端到端全部在私有栈上跑（私有库、私有 Redis、私有桶、接口 :4097），不碰共用的隔离库与开发库；唯一的例外是核对脚本在开发库上只读跑了一次（见下）。

**提交**（按先后；分支变基过多次，基点见文末「同步与变基（2026-12-09）」，编号以 `git log main..fix/audit-b1-04-expert-roster` 为准）：计划 → 清空名单挡闸 → 清空名单弹窗 → 种子导入下线 → 批量画像 → 身份证号必填 → 端到端用例 → 核对脚本 → 账号说明 → CLAUDE.md → 执行记录 → 执行记录更正 → 终审后的两个修复 → 终审后的文档更正 → 走查修「上过项目」徽标对比度 → 走查结论与变基后整体验证 → 同步、私有栈隔离缺陷更正与重验（仅文档）。

**基线看红（任务 1）**：新端到端文件 13 条在基线上全红（`TZ=UTC`）。

| 段 | 条数 | 基线上的表现 |
|---|---|---|
| 种子导入已下线 | 1 | 回 400 不是 404。从源码目录跑时按 `__dirname` 找不到名单文件，没有真的导入——计划写的「会真的把旧专家导进私有库」没有发生，不影响这条红在「不是 404」上 |
| 清空名单 | 3 | 「已归档项目上的 confirmed 工作位」「两人混选」两条回 201，上过项目的人连同工作位一起被清掉；「只有 declined」那条状态对，但 `clearedExperts` 回的是 `{ count: 1 }`，不是数字 |
| 批量画像 | 4 | 全回 201：他公司员工没被挡、电话都是明文、缺 `projectId` 不报错、项目不存在不报 404 |
| 身份证号 | 3 | 没带证号（不带键、null、纯空格）与格式不对都回 201、账号照建；证号带空格那条红在档案里存的是带空格的证号（口令按去掉空格的算，两边对不上） |
| CSV | 2 | 一条 `imported` 是 3（缺证号、格式不对的行照样建号），另一条回了 `needMapping` |

**先红后绿（任务 2–7）**

- 任务 2：单测的桩改成按 Prisma 真实返回回 `{ count }` 之后 10 红 3 过（三种终态与 DOWNLOAD 放行、OPENING/EVALUATING 还是旧业务码、三处计数回的是对象），实现后 13 条全过；端到端 `-t 清空名单` 3 条过。
- 任务 3：工作台新用例第一版红在旧文案「评审记录已保留」还在，实现后转绿。
- 任务 4：接口三条绊线全红（路由在、方法在、源码里有名字与读文件），工作台那条红在白名单项还在；删掉后转绿。
- 任务 5：接口新用例 12 条全红（旧实现把 `projectId` 当成名单），工作台 1 条红（封装还是旧签名）；实现后接口 12 条两个时区全过、工作台 3 条过、端到端「批量画像」4 条过。
- 任务 6：纯函数那一套整份跑不起来（模块不存在）；服务用例 4 红、CSV 用例 3 红。其中「证号首尾带空格」暴露了一个存量毛病——档案存的是带空格的证号、口令按去掉空格的算，两边对不上，已一并修。DTO 用例是补的：把旧 DTO 换回去跑 8 红 3 绿，换回新 DTO 11 条全过。既有专家管理端到端用例在补请求体之前 2 红（录入回 400），补上证号后 9 条全过。
- 任务 7：整份跑不起来（文件不存在，与计划预期一致）；`main` 那条行为用例因此没能在实现之前逐条看到红，改由变异自查补证。

**变异自查**（每个变异体只改一件事、能编译；除下面注明的三个经 HTTP 等价的以外，全部被抓住）：任务 2 一个（挡闸改回按项目阶段过滤，7 条红）；任务 3 三个；任务 5 二十个（接口 11、端到端 4、工作台 5）；任务 6 二十三个（单测 15 全部抓住；端到端 5 个里 2 个抓住，另 3 个经 HTTP 等价——服务入口不查、DTO 不校验，两道闸各自单独都拦得住，口令按没去空格的算——入口处 DTO 已去空格，靠单测守住；工作台 3 个全部抓住）；任务 7 九个。

**整体验证（任务 8，第一次：变基前的树，代码到核对脚本为止，之后只有文档提交。变基到本地 main 之后的整套验证见「终审」一节末尾）**

| 项 | `TZ=UTC` | `TZ=Asia/Shanghai` |
|---|---|---|
| 接口全量单测 | 447 套 6603 条全过 | 447 套 6603 条全过 |
| 接口类型检查 | 无输出 | 无输出 |
| 工作台类型检查 | 无输出 | 无输出 |
| 工作台全量单测 | 413 条：过 409、跳过 4、失败 0 | 同左 |
| 红牌闸 | 0 处硬性违规 | 同左 |
| 文案巡检闸（先自测再查） | 过 | 同左 |
| 手写类颜色闸（先自测再查） | 没有新增（基线内存量 24 处） | 同左 |
| 全量 e2e 整轮（空库 → 迁移 267 条 → 状态干净 → 构建 → 启动冒烟 `/api/docs` 200 → 灌种子 → 全量 e2e） | 31 套里 30 套 304 条过 | 同左 |
| 库名守卫那套带 `CI=true` 单跑 | 过 | 过 |
| 默认拒绝抽查 | 通过 | 通过 |

整轮里唯一不过的是 `announcement-tender-source-key.e2e-spec.ts`：它只肯在名字正好是 `water_erp_e2e` 的库上跑（会真实发布公告），私有库名不同，按设计在启动应用之前就中止——与本处无关，带 `CI=true` 单跑通过。接口 eslint 用与 CI 相同的那条命令（`src/**/*.ts` 与 `test/**/*.ts`）：错误 0；警告 197 条（`src` 192、`test` 5），逐条对过位置，没有一条落在本分支新增的行上，本处新增的八个文件 0 警告。

⚠ 这张表与下面「变基后的整体验证」那张表里的端到端两行，是在私有栈隔离有缺陷的接线上跑的（端到端进程里带进了开发环境文件里的键，见文末「私有栈隔离缺陷」）；其余各项不受影响。端到端以文末重验那张表为准。

**存量口令核对（开发库，只读）**：

```
专家账号（含临时需求方代表）：180 个
其中口令仍是旧默认口令：0 个
其中没有口令：0 个
```

用时 8 秒，与审查报告当时的离线比对一致——开发库没有需要处置的账号。生产部署后照「部署」一节再跑一次。

**执行中与计划的出入（都记在执行台账里，带判错的代价）**

1. `clearedExperts` 等三个计数：基线上原样吐 Prisma 的 `{ count }`，工作台成功提示会显示成 `[object Object]`——存量缺陷。服务里取 `.count` 后再对外，单测的桩改成按真实返回回（任务 1 裁定、任务 2 落实）。
2. 工作台「`everBoundOf` 调用处」的断言从「至少 2 处」改成「至少 1 处」——计划给的正则把定义那一行也数进去，而定义写的是 `everBoundOf = (`，一处调用只数到 1（任务 3）。
3. 控制器里没留「已下线」的注释——残留扫描的期望是只剩端到端用例与绊线，注释里写这个路径名也会被扫到；来龙去脉在提交说明与绊线文件头里（任务 4，不算裁定）。
4. 批量画像（任务 5）：① 视野按操作人本人公司解析，不设门户来源参数——那个来源头调用方能自报，明文电话不该成为第一个被它放宽的个人信息；② 没有操作人一律掩码、不留痕；③ 只对确实给出了电话的人写留痕；④ 抽取页补拉的去重键里带项目。
5. 身份证号（任务 6）：① DTO 上用一个自定义校验器，没填与格式不对各只出一句——经 HTTP 报出来的错误码因此是通用的 `VALIDATION_ERROR`，计划写的 `ID_NUMBER_REQUIRED`／`ID_NUMBER_INVALID` 由服务层给不经 DTO 的调用方；② 多交 `dto/create-expert.dto.spec.ts` 与工作台 `createExpert` 参数类型里 `idNumber` 改必填；③ CSV 的证号检查放在账号查重之后、执业资格检查之后，重导修复归属的行不受影响；④ 导入组件底部说明多一句「缺证号或格式不对的行不入库，可在结果里看到原因。」
6. 核对脚本（任务 7）：① 连接作为 `main` 的缺省参数、只在主流程里建，单测能传桩按行为验；② 报错原文里若带连接串，口令那一段先打掉。
7. 文档（任务 8）：`CLAUDE.md` 第 68 行除了去掉种子导入，还把 CSV 导入的归属口径写明（「录入自操作人快照、CSV 导入按表格归属」）——原句把三种来源写成同一个口径，其中 CSV 的本来就不对。

**终审之后追加的出入**：

8. 批量画像的请求体从内联类型换成带装饰器的 `ExtractionProfilesDto`（计划写的是内联类型 `{ projectId?: string; userIds?: string[] }`）——终审实证内联类型全局校验管道不校验（终审严重项；属任务 5 的出入）。
9. 改了 `ProjectCompanyScopeGuard`（不在计划的文件清单里，是同事 12-07 加的共享守卫）：带了项目编号但不是文本一律 400，不看角色；null 与空串照旧放行——根因在守卫而不只在这一条路由，同族的 `extract/analysis` 是同一个写法，随守卫一并关掉。挂这把守卫的只有专家管理与监督推送两个控制器，扫过没有谁合法地传非文本。判错的代价：今后若有路由在正文或查询串里合法地传非文本的项目编号，会被 400 挡住。
10. 清空名单的拒绝文案与弹窗说明各补半句「正在参加开评标的专家请等项目结束（或流标）后再办理」——计划的全局约束把文案写死了，照原文做出来对在评的专家是危险指引（停用即 `isActive=false`，AuthGuard 对停用账号每个请求回 401）。
11. `CLAUDE.md` 那一段原写「全库不再有默认口令」说过头了，改成「录入与 CSV 导入不再有默认口令」，并写明种子与名单导入脚本对缺证号的条目仍回退（任务 6 的出入；`ACCOUNTS.md` 第 36 行同一口径）。
12. 审计条目 M4-3（候选池、邀请跟进、抽取 PDF 三处明文电话出口补留痕）**这条分支没有做**：设计 3.4 的标题写着本处封它，五条设计里没有对应的一条，留痕的载体也没定（`SensitiveAccessLog` 没有项目列，计划写明不动表）。批量画像那个提交的标题原先带着「M4-3」，说得不准——终审后已更正为只带 M4-1。是补一份实施计划还是从本处摘掉另立票，等用户定。
13. 计划走查第 2 条写「已确认抽取的项目上，外部单位的临时需求方代表电话是掩码」，与实现和设计对不上——确认抽取后代表进了项目名单，按设计「名单内给明文」；掩码那一幕在确认抽取之前（外部单位临时代表尚未进名单、且不在候选池里，补拉画像回掩码）。走查按真实流转验证了确认前（掩码）与确认后（明文）两种状态，并覆盖了三条重进入口。
14. 「上过项目」徽标文字颜色改为工作台里已有的压深写法 `text-[color-mix(in_oklch,var(--warning)_70%,black)]`（原 `text-[var(--warning)]` 压在 12% 同色底上走查实测对比度仅 1.86:1，修改后 4.55:1；计划只写「警示色」）。

**走查结论（合回前 · 私有栈开发模式，工作台 :3815 + 接口 :4097，无头 Chrome，不点「通知」；私有库复核：3 条名单行均 pending、0 条生成回执令牌）**：

- **第 1 幕（清空专家列表弹窗）**：弹窗说明与正文为新文案（含「正在参加开评标的专家请等项目结束（或流标）后再办理」）；上过项目的专家显「上过项目」徽标（修前对比度 1.86:1，压深后 4.55:1），在评中专家仍显「在评中」（2.92:1，存量未动）；点击取消正常关闭，无写请求、无报错。
- **第 2 幕（抽取向导全流程：录入外部临时需求方代表 → 随机抽取 2 名 → 组建专家组 → 离开 → 重进）**：
  - 确认抽取前（抽完即刻及离开重进）：补拉画像请求体含 `projectId`（当前项目）与 `userIds`（仅临时代表），返回电话为掩码 `139****0007` 且指标齐全；列表里代表掩码、2 名专家明文。
  - 确认抽取后（同浏览器带本地快照）：候选池已含全员，不再发画像请求，列表全员明文；用确认前的旧快照重进发 1 次画像请求，返回代表明文（已进名单）。
  - 项目列表进抽取弹窗（无本地快照、无服务端草稿）：从在线名单恢复到「确认通知」步，发 1 次画像请求（`projectId` 正确、3 个 `userIds`），全员明文；`SensitiveAccessLog` 条数与明文返回次数完全一致（代表 3 次、2 名专家各 2 次）。
  - 独立抽取页（无本地快照的新浏览器）：落在第 1 步、未恢复、不发画像请求。
- **第 3 幕（录入专家弹窗 / 导入模板预览 / 人工录入弹窗）**：均无「默认口令」字样，必填说明均带身份证号；仅查看未提交。
- **走查附带发现的 3 处存量问题（只报告、不修）**：① 独立抽取页在无本地快照的新浏览器打开已确认项目时停在第 1 步，离开时会把空状态覆盖写回账号级服务端草稿；② 从深链接 `/projects?projectId=<PMI id>` 打开抽取弹窗时停在第 1 步、未恢复已确认专家组（开发模式 5/5 复现，向导拿 PMI id 查了 4 次名单返回空、拿正确 id 查了 1 次返回 3 人仍停在第 1 步，未测生产构建）；③ `POST /project-management` 不带 `procurementOrganizationForm` 时报 500 `PRISMA_VALIDATION`（页面表单恒带）。
- **合回后**：按计划 Step 4 在开发环境的 :3005 上再走一遍（用户 12-09 定：管理员账号走第 1、3 幕，见文末「合回与开发环境走查」）。

**终审（2026-12-08，全新评审者看整条分支，评审包 `91c46a07b..3dcf74274`，只读）**：结论「修完可以」。评审者自己跑了接口 12 套 270 条、工作台 5 份 38 条、两边类型检查，另用进程内探针实证了第一行；端到端与四道闸取自本记录。

| 评审定的级 | 问题 | 处理 |
|---|---|---|
| 严重 | 批量画像的公司闸能用单元素数组绕过：守卫对不是文本的项目编号放行、处理器再强转；同族 `extract/analysis`（同事 12-07 带进来的）同样 | 已修——守卫对非文本一律 400、请求体换成带校验的 DTO。进程内用例 12 条（先红 8 条：五种编号形式、三种名单形式都是 201）、守卫用例追加 13 条（先红 11 条）、端到端加 1 条（先红：201）；变异自查 8 个全部被断言抓住（数组又放行→守卫 5 条红；管理员免过类型关→1 红；空串也拒绝→1 红；不看查询串→6 红；处理器换回内联类型→名单那 3 条红；缺项目不报业务码→1 红） |
| 重要 | M4-3 没被关掉，设计标题与提交说明写着关了 | 不在本分支做，等用户定（见上面第 12 条）；文档已更正 |
| 重要 | `CLAUDE.md` 写「全库不再有默认口令」，种子与名单导入脚本里回退还在、`ACCOUNTS.md` 第 36 行还写着回退 | 已改说明（见上面第 11 条） |
| 重要 | 「先停用、再退库」对在评的专家是危险指引 | 已修——两处文案各补半句；接口单测、工作台用例、端到端各一条断言，先红后绿（见上面第 10 条） |
| 重要 | 页面走查排在合回之后 | 合回前先在私有栈上走一遍（见「走查结论」）；合回后开发环境那一遍照计划再做 |
| 次要 8 条 | 空串电话也写留痕；画像的用户查询不限角色；挡闸查询与删除事务之间有竞态窗口；一条存量单测红得不对（文件头注释还写着旧口径）；CSV 行失败原因直接取 `e.message`；证号末位小写 x 原样入库；清空弹窗全选后几乎必然 409；录入专家的请求体里身份证号（等于初始口令）按默认口径明文进操作日志 | 没动，逐条报给用户定 |

评审者「放下没判的」19 行逐条裁定过，记在执行台账里；其中三条要报给用户：`bid_host` 能调批量画像与整个抽取族（设计 3.4 没采纳「bid_host 不放行」）、候选池接口回明文电话不留痕（用户 2026-10-12 裁定的出口，并入 M4-3 的归属）、`extract/leader` 等三条路由的内联类型请求体（不越权，该换成 DTO）。

**变基后的整体验证（基点 `7ac0fbf6a`，HEAD `3cd6028cb`，含终审修复与徽标对比度修复）**

| 项 | `TZ=UTC` | `TZ=Asia/Shanghai` |
|---|---|---|
| 接口全量单测 | 453 套 6712 条全过 | 453 套 6712 条全过 |
| 接口类型检查 | 无输出 | 无输出 |
| 接口 eslint（与 CI 同一条命令） | 错误 0，存量警告 197（103 文件） | 同左 |
| 工作台类型检查 | 无输出 | 无输出 |
| 工作台全量单测 | 439 条：过 435、跳过 4、失败 0 | 同左 |
| 红牌闸 | 0 处硬性违规 | 同左 |
| 文案巡检闸（先自测再查） | 过 | 同左 |
| 手写类颜色闸（先自测再查） | 没有新增（基线内存量 24 处） | 同左 |
| 全量 e2e 整轮（空库 → 迁移 268 条 → 状态干净 → 构建 → 启动冒烟 `/api/docs` 200 → 灌种子 → 全量 e2e） | 31 套里 30 套 309 条过（用时 193s） | 31 套里 30 套 309 条过（用时 172s） |
| 库名守卫那套带 `CI=true` 单跑 | 1 套 1 条过 | 1 套 1 条过 |
| 默认拒绝抽查 | 通过 | 通过 |

**同步与变基（2026-12-09）**

- 用户定「现在做合回前的几步；变基前先同步」。同步：本地 main（`aa5a910b2`）与远端（`0523e07bb`）分叉，在临时工作区里出合并提交 `ef36503a9`（两边零文件交集，逐文件核对一致）后守卫快进主检出；当时在忙的两个会话都回过「可以动」，别人未提交的文件路径与内容前后比对原样。
- 之后 main 又进了几次，分支跟着变基：到 `ef36503a9`（第四次）、到 `db6306970`（第五次）、到 `60243651e`（第六次，另一会话同步远端 9 个提交的合并提交）、到 `8e2d1c4dd`（第七次）。每次核对三样：19 个提交补丁号逐个相同、30 个文件集合相同、除 `CLAUDE.md` 外逐字相同（`CLAUDE.md` 核对我方增删行不变、main 新增的行都在）。这些增量与本处的文件最多只交在 `CLAUDE.md`。

**私有栈隔离缺陷（更正 12-08 两轮整套验证里的端到端）**

- 缺陷：隔离工作区的 `apps/api/node_modules` 原是指向主工作区的软链，端到端进程加载的 Prisma 客户端因此落在主工作区的依赖目录里。客户端里记着环境文件的相对路径、按自己的真实位置解析，读到的是主工作区的开发环境文件，不是隔离工作区的私有环境文件；它按键补进进程环境，私有文件里没有的键都被补了进来。昨天的自报只核了第一行（库名），第二行「模型密钥：在」当时按「和 CI 一样带了密钥」放过了，闸没有拦。
- 影响：12-08 的两轮整套验证（各两个时区，共四轮全量端到端）的端到端进程带着开发环境的键。没有连过开发库（库名守卫一直在），没有写入任何共享库或共享存储。带进来的键实际走到的地方：①模型密钥——走模型接口的端到端用例（移动驾驶舱 5 条、招投标文档审查 26 条里的相关项）用真实密钥调了外部模型服务（付费，用户早已允许；但不是 CI 那条「没配密钥」的路径）；②证书网关的应用标识与密钥、证书登录与绑定开关——`auth-ca`／`bid-v3`／`ca-migration`／`ca-v3-migration` 里走验签的用例，向开发环境文件里那个**测试网关**发过真实验签请求（测试证书，网关会拒）；③向量开关指向开发向量库——招投标文档审查的语义检索读过开发向量库（只读；启动时的建扩展建表是 IF NOT EXISTS；没有端到端用例碰知识库接口）；④行为开关（评分期间匿名、回执有效期、限流阈值、投标备份）取的是开发环境的值，不是 CI 的缺省值。没有发生的：短信（通知轨在开发环境配置下是桩）、阳光与平台推送（开发环境文件里没配）、识别与嵌入（地址被私有文件盖成关着的端口）；字段加密主密钥取的开发值，只影响私有库里的密文。
- 修复：`apps/api/node_modules` 与 `packages/*/node_modules` 换成隔离工作区内的真目录副本（软链原样保留相对目标，全部解析在隔离工作区内，与主工作区共用 inode 的真文件 0 个），Prisma 客户端改读隔离工作区的私有环境文件。自报改为把关三样——库名、开发环境文件里有而进程里不该出现的键按名字数 0 个、客户端的真实位置在隔离工作区内；负对照成立（塞一个假开发键 → 报 1 个、退出 1）；冒烟日志另查「连开发向量库」「真发短信」两种迹象。隔离工作区的 `packages/*/dist` 与主检出是同一批文件（硬链；本处不改共享包，两边内容相同），接口构建产物与 `node_modules` 里的真文件各是各的。
- 另一处更正：12-08 报的「私有桶已清」不实——清理命令带条件、当时没有核实，桶里还留着 124 个对象 204 MB。12-09 核实后清空并删桶，接口起来时重建的是空桶。

**重验（私有栈隔离修好之后；基点 `8e2d1c4dd`，HEAD `194dfe3d6`，之后只有文档提交；此前在 `db6306970`、`60243651e` 两个基点上各整跑过一遍，接口单测分别是 6768、6776 条全过，其余各项相同）**

| 项 | `TZ=UTC` | `TZ=Asia/Shanghai` |
|---|---|---|
| 接口全量单测 | 456 套 6781 条全过 | 456 套 6781 条全过 |
| 接口类型检查 | 无输出 | 无输出 |
| 接口 eslint（与 CI 同一条命令） | 错误 0，存量警告 197（103 文件） | 同左 |
| 工作台类型检查 | 无输出 | 无输出 |
| 工作台全量单测 | 462 条：过 458、跳过 4、失败 0 | 同左 |
| 红牌闸 | 0 处硬性违规 | 同左 |
| 文案巡检闸（先自测再查） | 过 | 同左 |
| 手写类颜色闸（先自测再查） | 没有新增（基线内存量 24 处） | 同左 |
| 自报（库名、不该有的键 0 个、客户端在隔离工作区内） | 干净 | 干净 |
| 全量 e2e 整轮（空库 → 迁移 → 状态干净 → 构建 → 启动冒烟 `/api/docs` 200 → 灌种子 → 全量 e2e） | 31 套里 30 套 309 条过 | 31 套里 30 套 309 条过 |
| 库名守卫那套带 `CI=true` 单跑 | 1 套 1 条过 | 1 套 1 条过 |
| 默认拒绝抽查 | 通过 | 通过 |

整轮里唯一不过的仍是 `announcement-tender-source-key.e2e-spec.ts`（库名守卫按设计中止），与本处无关。

**合回与开发环境走查（2026-12-09，已完成）**

- 发版出完之后（用户 14:21「发版出完了，合回」）合回：本地 main 从 `8e2d1c4dd` 快进到 `b59d99046`（20 个提交、30 个文件）。动手前 main 的头没有再动（＝分支基点，不用再变基）；主检出里那份未跟踪的旧计划文件（内容＝分支首个提交的版本）核过逐字相同后删掉；另一位会话的两个未提交文件与 95 个未跟踪文件前后指纹不变。没有 install、generate、migrate（本处没有迁移与依赖变化），**没有推送**。开发环境：`:4001` 的 watch 14:24:29 重启完，`/api/docs` 200、健康检查正常；不带登录态探测——已下线的种子导入入口回 404，清空名单与批量画像两个入口回 401，说明跑的是合入后的代码。
- 开发环境走查（用户定：管理员账号走第 1、3 幕，只看不改；除登录、登出外的写请求一律在浏览器侧拦下；动手前只读核过管理员账号近 30 分钟没有操作）：
  - 第 1 幕（清空专家列表弹窗）：说明与正文是新文案（含「正在参加开评标的专家请等项目结束（或流标）后再办理」），两句旧文案都不在；名单 180 人，「上过项目」徽标 6 人、「在评中」3 人；画布合成与截图取像素两种量法都是「上过项目」4.55:1、「在评中」2.92:1，与私有栈一致；点取消关闭，没有写请求。
  - 第 3 幕（录入专家弹窗、里面的导入区与模板预览面板）：没有「默认口令」字样；身份证号标了必填，说明是「必填姓名/专业领域/身份证号——登录账号=姓名、初始口令=身份证号自动生成。缺证号或格式不对的行不入库，可在结果里看到原因」，预览面板是「姓名、专业领域、身份证号必填；登录账号为姓名，初始口令为身份证号，导入后自动生成」；页面上没有带「种子」的按钮。只看不提交。
  - 第 2 幕（抽取向导重进）按用户定不在开发环境做，以私有栈那一遍与端到端为准。
  - 留下的痕迹只有 4 次登录、3 次登出的审计条目（最后一遍脚本在收尾前出错退出，那一次没走登出接口——浏览器是无头的临时档案，随进程销毁）；专家账号仍是 180 个且都在库；没有新增查看电话的留痕。
  - 走查脚本有两处假设不对，不是产品问题：第三幕去找页面上带「导入」的按钮（导入区在录入弹窗里面，页面上没有这个按钮）；第一遍读名单读早了（名单是打开后逐页拉全的），等拉全后重读。页内按计算样式量对比度的那一段对半透明底色算不对，以画布合成与截图取像素为准。
- 收尾：私有桶（186 个对象 307 MB）、私有库、私有 Redis 容器、隔离工作区里的私有环境文件已删并逐项核实；共用的隔离库、Redis 容器与两个桶没有动。隔离工作区与分支已摘除（工作区干净、分支已并入 main 才摘；主检出四个共享包的产物前后指纹相同）。
