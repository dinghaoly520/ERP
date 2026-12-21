# 生产每日备份的站内告警与接口停机 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 生产每日备份失败、没按时跑、没跑完时给管理员发站内待办（成功后自动办结）；接口收到停机信号后自己收尾退出；修掉上一份手册末尾评审留下的 12 条次要项。

**Architecture:** 备份脚本每跑一次写一个结果文件（系统盘），接口新增一个定时服务每 5 分钟读一次、按「状态＋内容」只报一次；两个通知类型登记进共享包注册表，只建站内信、不走外部渠道。接口入口在创建应用之前装上停机处理（关服务→退出，8 秒硬时限）。生产操作写进上一份手册的 Task 8，命令块在开发机上用假的 docker 试过。

**Tech Stack:** NestJS 11（`@nestjs/schedule` 的 `@Cron`）、Prisma、bash、awk、Docker Compose（生产 v2.24.7）。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md`
上一份手册（本计划要往里加 Task 8、改过时句子）：`water-erp/docs/superpowers/plans/2026-12-16-prod-data-disks-minio-migration.md`，下文叫「手册」。

## Global Constraints

- 告警只走站内：新加的发法只建站内信，不经过邮件、短信、电话渠道（用户 12-18 裁定）。
- 不做：收 9000/9001、改 MinIO root 口令、异地备份、短信告警、健康页加备份卡片、分析进程的停机。
- 判定口径：`OK` 结束不超过 **26 小时**＝办结；`RUNNING` 开始不超过 **6 小时**＝不动；`FAILED`、`RUNNING` 超 6 小时、文件读不懂＝报「数据备份失败」；`OK`/`FAILED` 结束超 26 小时＝报「数据备份没有按时运行」。只有 `OK` 才办结。
- 检查间隔 **每 5 分钟**（`*/5 * * * *`，`timeZone: 'Asia/Shanghai'`），启动 **30 秒**后查第一次。
- 停机：只接 `SIGTERM`、`SIGINT`；宽限 **8000 毫秒**；关完退出码 0，超时或出错退出码 1；关闭的过程中再来的信号不理。
- 结果文件：宿主机 `/var/lib/water-erp-backup/last-run`，容器里 `/backup-status/last-run`（只读挂载 `/var/lib/water-erp-backup:/backup-status:ro`）；环境变量 `BACKUP_STATUS_FILE`（不设＝容器里的缺省路径，设成空串＝关闭）。格式与各键见设计第四节；时刻是世界时 `YYYY-MM-DDTHH:MM:SSZ`。
- 通知类型码 `BACKUP_FAILED`（红）、`BACKUP_OVERDUE`（橙）；标签「数据备份失败」「数据备份没有按时运行」；不带链接；收件人＝在用的管理员角色账号。
- 给用户贴的命令：每一行显示宽度不超过 80 列；每一块自带路径和变量；先核对再改；能在开发机上试的都用假的 docker 试过再交出去（PATH 上排第一的 `docker`、`docker-compose` 必须是假的，先核对再跑）。
- 不打印任何凭据的值；打印编排或 env 的内容、差异时整行滤掉匹配 `DATABASE_URL|DIRECT_URL|PASSWORD|SECRET|_KEY|TOKEN` 的行；真的 `env.backend` 不拷进 `/tmp`（夹具用空文件或 CI 同款）。
- 自测、块测试一律不碰真 docker；真 docker 冒烟只用一次性的容器和镜像，名字和标签先确认不存在，用完删掉。
- `git add` 只写明确的文件路径；不推送；改 `CLAUDE.md` 走 Bash；提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 命令一律用绝对路径或开头的 `cd`；接口的单测与类型检查在 `apps/api` 下跑它自己的 `node_modules/.bin/jest`、`node_modules/.bin/tsc`。
- 单测里读 `process.env` 的，用例自己把变量钉住（文件顶上删掉、结束时还原）。

## Review Focus

1. 停机时有一个迟迟不结束的请求（大文件上传、长轮询）：关服务等不到 → Task 1 用例「超过时限还没关完」钉住退出码 1；真进程冒烟钉正常路径的耗时与退出码。
2. 结果文件写到一半被读到（改名不是原子的、写一半断电）→ Task 4 用例「半截文件」钉住：报「读不出来」、不抛错。
3. 进程时区不是北京时间（CI 是 UTC）：告警里的时刻和 26 小时、6 小时的判断 → Task 4 用例按绝对时间和显式时区出字；整套验证在 `TZ=UTC` 下跑。
4. 一个在用的管理员都没有，或者发到一半出错：不能留下「旧的办结了、新的没发出去」→ Task 5 用例「发送出错」钉住先发后办结的次序与重试。
5. 生产编排的现状有三种（旧说明两行／新说明三行／已经加过挂载行），上一份手册 Task 4 步骤 7 的可选块做过没做过 → Task 8 的块测试三种夹具各跑一遍，重复跑结果不变。

---

### Task 1: 接口停机

**Files:**
- Create: `apps/api/src/common/graceful-shutdown.ts`
- Test: `apps/api/src/common/graceful-shutdown.spec.ts`
- Modify: `apps/api/src/main.ts`（顶部装处理；`bootstrap` 里给 `currentApp` 赋值）
- Modify: `backend/README.md`「五、要点与注意」里「停接口要等满 10 秒」那一条

**Interfaces:**
- Produces:
  - `SHUTDOWN_GRACE_MS = 8000`、`SHUTDOWN_SIGNALS: readonly NodeJS.Signals[]`（`SIGTERM`、`SIGINT`）
  - `createShutdownHandler(deps: { close: () => Promise<void>; logger: { log(m: string): void; warn(m: string): void; error(m: string): void }; graceMs?: number; exit?: (code: number) => void; setTimer?: (fn: () => void, ms: number) => () => void }): (signal: string) => void`
  - `installGracefulShutdown(target: { on(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown }, handler: (signal: string) => void, signals?: readonly NodeJS.Signals[]): void`

- [ ] **Step 1: 写失败的用例**（`graceful-shutdown.spec.ts`，依赖全部用假的：`close`、`exit`、`setTimer`、日志各一个记录调用的替身）

  - `收到第一个信号：关服务，关完以 0 退出`（`close` 一次、`exit(0)` 一次、第一行日志里有 `SIGTERM`）
  - `关的过程中再来信号不理`（`close` 挂着不结束，连叫两次处理：`close` 一次，结束后 `exit(0)` 一次）
  - `超过时限还没关完：以 1 退出，之后关完了也不再退`（`setTimer` 记下回调，先触发它：`exit(1)` 一次、有一行警告；再让 `close` 结束：`exit` 仍只调过一次）
  - `关的时候出错：记一行错误，以 1 退出`
  - `应用还没建出来就收到信号：直接以 0 退出`（`close` 立刻结束）
  - `缺省时限是 8 秒`（不给 `graceMs` 时 `setTimer` 收到 8000）
  - `installGracefulShutdown：两个信号各登记一次，用的是同一个处理`
  - `main.ts 在创建应用之前就装上停机处理，关的是当前应用`（读 `src/main.ts`，经 `test/helpers/strip-comments` 去注释：`installGracefulShutdown(` 的位置早于 `NestFactory.create(`；有 `currentApp = app`；没有 `process.on('SIG`、没有 `enableShutdownHooks`）

- [ ] **Step 2: 跑，确认是红的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/common/graceful-shutdown`
Expected: 用例因 `graceful-shutdown` 模块不存在而失败；读源码那条因 `main.ts` 里没有 `installGracefulShutdown` 而失败。

- [ ] **Step 3: 实现**

  `graceful-shutdown.ts`：处理函数只认第一个信号；开一个时限（`setTimer`，关完或退出前取消）；`await close()`；成功 `exit(0)`，抛错 `logger.error` 后 `exit(1)`，时限到了 `logger.warn` 后 `exit(1)`。日志三句写死：
  - 开始：`收到 ${signal}，接口开始停止`
  - 超时：`停止超过 ${graceMs} 毫秒还没完成，直接退出`
  - 完成：`接口已停止（用时 ${毫秒} 毫秒）`
  - 出错：`接口停止时出错：${消息}`

  `main.ts`：在两个全局异常处理之后加模块级 `let currentApp: INestApplication | null = null;` 与 `installGracefulShutdown(process, createShutdownHandler({ close: async () => { await currentApp?.close(); }, logger: new Logger('Shutdown') }));`；`bootstrap` 里 `NestFactory.create` 之后加 `currentApp = app;`。不用 Nest 自带的 `enableShutdownHooks`（收尾完把信号原样再发一次，1 号进程没人接，退不出来；也没有超时兜底）。

- [ ] **Step 4: 跑，确认是绿的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/common/graceful-shutdown && node_modules/.bin/tsc --noEmit -p tsconfig.json`
Expected: 8 条全过；类型检查没有输出。

- [ ] **Step 5: 真进程冒烟**（一次性脚本 `apps/api/scripts/probe-shutdown.ts`，跑完删、不提交）

  脚本：建一个空模块的 Nest 应用、听一个临时端口、装上本处理（`close` 关这个应用），打一行 `就绪` 后挂着。环境变量 `PROBE_HANG=1` 时 `close` 永不结束、`graceMs` 给 1500。
  驱动（bash）：后台起脚本 → 等到 `就绪` → 发 `SIGTERM` → 等退出。
Expected: 两次都在 3 秒内退出；第一次退出码 0、输出有「开始停止」和「已停止」两行；第二次退出码 1、有「直接退出」那行。删掉脚本后 `git status --porcelain` 为空。

- [ ] **Step 6: README**

  `backend/README.md` 里「`docker-compose stop api` 要等满 10 秒……`Exited (137)`，属现状，不是卡住」改成：带本次改动的接口镜像起，停接口几秒内自己退出（`Exited (0)`；超过 8 秒没关完是 `Exited (1)`）；更早的镜像是 `Exited (137)`。

- [ ] **Step 7: Commit**

`feat(api): 接口接停机信号——关服务后退出，8 秒没关完直接退（生产 stop 不再被强杀）`

---

### Task 2: 登记两个通知类型

**Files:**
- Modify: `packages/shared/src/notification-registry.ts`（`SYSTEM_SPECS` 加两条）
- Modify: `apps/api/src/notification/notification-resolution-coverage.spec.ts`（`HOOK_EXIT` 加两个码；加一条用例）

**Interfaces:**
- Produces: 注册表里的 `BACKUP_FAILED`、`BACKUP_OVERDUE`（`domain: 'system'`、`icon: 'DatabaseBackup'`、`actionable: true`、`audiences: [{ kind: 'ROLE', roles: ['admin'] }]`、`channels: IN_APP`、红／橙）。Task 5 的服务按这两个码发。

- [ ] **Step 1: 写失败的用例**

  覆盖率闸里：`HOOK_EXIT` 加 `'BACKUP_FAILED', 'BACKUP_OVERDUE'`，注释写明调用点（`backup-status-monitor.service.ts`：恢复时按类型办结、报新的之前办结旧的；创建与办结都不带链接）。加一条 `备份告警的两个类型：只走站内、进待办、收件人是管理员`（两条的 `channels` 是 `['in_app']`、`actionable` 为真、收件人那条、标签分别是「数据备份失败」「数据备份没有按时运行」）。

- [ ] **Step 2: 跑，确认是红的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/notification/notification-resolution-coverage`
Expected: 「消解清单自身不漂移」与新加的那条失败（注册表里还没有这两个码）。

- [ ] **Step 3: 实现**

  注册表 `SYSTEM_SPECS` 里、`SYSTEM` 那条前面加两条，行尾注释写明产生点与「只建站内信、恢复后由定时检查办结」。

- [ ] **Step 4: 跑，确认是绿的，并重建共享包**

Run: `cd water-erp && pnpm --filter @water-erp/shared build && cd apps/api && TZ=UTC node_modules/.bin/jest src/notification`
Expected: 覆盖率闸全过；通知目录其余用例不受影响。
Run: `cd water-erp && TZ=UTC pnpm --filter @water-erp/shared test && pnpm --filter supplier-portal-next test`
Expected: 共享包与供应商门户的测试全过（供应商门户有读注册表的用例）。

- [ ] **Step 5: Commit**

`feat(shared): 登记两个备份告警通知类型（数据备份失败、没有按时运行）`

---

### Task 3: 只建站内信的发法、按类型办结

**Files:**
- Modify: `apps/api/src/notification/notification.service.ts`
- Test: `apps/api/src/notification/notification.service.spec.ts`

**Interfaces:**
- Produces:
  - `NotificationService.sendInAppToRole(role: string, dto: Omit<CreateNotificationDto, 'userId'>): Promise<Notification[]>`——给该角色在用的每个用户建一条站内信（实时推送、记一条站内投递日志），不查联系方式、不调邮件／短信／电话渠道；类型没登记照 `assertRegisteredType` 的现行做法。
  - `NotificationService.resolveAllOfType(type: string, createdBefore?: Date)`——`updateMany`：`{ type, resolvedAt: null }`，带了 `createdBefore` 再加 `createdAt: { lt }`。
  - `NotificationService.countOpenOfType(type: string): Promise<number>`——这个类型没办结的条数（`count`：`{ type, resolvedAt: null }`）。

- [ ] **Step 1: 写失败的用例**（沿用该文件现成的假 `prisma` 与三个假渠道）

  - `sendInAppToRole 只建站内信：邮件、短信、电话都不调，也不查联系方式`（假库里两个在用用户：`notification.create` 两次、数据里没有链接；三个渠道的 `send` 与 `user.findUnique` 都没被调；站内投递日志两条 `sent`）
  - `sendInAppToRole 只发给该角色在用的用户`（`user.findMany` 的条件是 `{ role, isActive: true }`）
  - `resolveAllOfType 办结这个类型全部没办结的，不看链接`
  - `resolveAllOfType 带时间界：只办结这之前建的`
  - `countOpenOfType 数的是这个类型没办结的`

- [ ] **Step 2: 跑，确认是红的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/notification/notification.service.spec`
Expected: 5 条都是「不是函数」。

- [ ] **Step 3: 实现**（两段都挨着 `sendToRole`、`resolveActionable` 放；头注写明 2026-12-18 用户裁定「只做站内通知」与用途）

- [ ] **Step 4: 跑，确认是绿的**

Run: 同 Step 2。
Expected: 全过。

- [ ] **Step 5: Commit**

`feat(api): 通知加「只建站内信」的发法与按类型办结（备份告警用）`

---

### Task 4: 结果文件的判读（纯函数）

**Files:**
- Create: `apps/api/src/scheduler/backup-status.ts`
- Test: `apps/api/src/scheduler/backup-status.spec.ts`

**Interfaces:**
- Produces:
  - 常量 `BACKUP_STATUS_FILE_ENV = 'BACKUP_STATUS_FILE'`、`DEFAULT_BACKUP_STATUS_FILE = '/backup-status/last-run'`、`BACKUP_OK_MAX_AGE_MS`（26 小时）、`BACKUP_RUNNING_MAX_AGE_MS`（6 小时）、`BACKUP_ALERT_TYPES = ['BACKUP_FAILED', 'BACKUP_OVERDUE'] as const`
  - `assessBackupStatus(text: string | null, nowMs: number): { key: string; verdict: BackupVerdict } | null`——没有文件回 `null`；`verdict` 是 `{ action: 'clear' }`、`{ action: 'ignore' }` 或 `{ action: 'alert'; type; title; content }`；`key` 是「动作｜内容」：`ok｜<结束时刻>`、`running｜<开始时刻>`、`failed｜<开始时刻>｜<原因>`、`stuck｜<开始时刻>`、`unreadable｜<正文摘要>`、`overdue｜<结束时刻>`
  - `formatBackupTime(ms: number): string`——`12月18日 04:10`，按北京时间，不看进程时区

- [ ] **Step 1: 写失败的用例**（固定「现在」＝`2026-12-18T02:00:00Z`，即北京时间 10:00）

  正文写死（时刻代入后逐字相等）：
  - 失败：`12月18日 04:10 的每日数据备份没有成功：备份盘 /data-bak 没挂上。请系统维护人员处理；之后的备份成功后，这条待办会自动办结。`（原因里没记时写「没有记下原因」）
  - 没跑完：`12月18日 04:10 开始的每日数据备份到现在还没有结束。请系统维护人员查看；之后的备份成功后，这条待办会自动办结。`
  - 读不出来：`读不出每日数据备份的结果，请系统维护人员查看服务器上的备份脚本；之后的备份成功后，这条待办会自动办结。`
  - 没按时跑：`最近一次每日数据备份是 12月17日 04:10，之后超过一天没有新的备份。请系统维护人员检查服务器上的备份定时任务；备份恢复后，这条待办会自动办结。`

  用例：
  - `没有结果文件：回空`
  - `成功且不到 26 小时：办结`
  - `成功但超过 26 小时：报没有按时运行`
  - `失败：报失败，带时刻和原因`
  - `失败之后超过 26 小时没有新的备份：报没有按时运行`
  - `正在跑、不到 6 小时：不动`
  - `正在跑、超过 6 小时：报失败（没跑完）`
  - `读不出来：状态不认识、开始时间不是时间、半截文件都报「读不出来」，不抛错`
  - `键：同一份内容两次相同；成功和失败之间、两次不同的失败之间不同`
  - `带回车、多出不认识的键、原因里有换行：都读得出来`
  - `时刻按北京时间出字：不看进程时区`
  - `正好 26 小时算按时，超过一毫秒才算超`（6 小时同理）

- [ ] **Step 2: 跑，确认是红的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/scheduler/backup-status`
Expected: 模块不存在，整套失败。

- [ ] **Step 3: 实现**（解析只认 `VERSION`、`STATUS`、`STARTED_AT`、`FINISHED_AT`、`REASON`；时刻用 `Date.parse`，`NaN` 即读不出来；读不出来的键带正文摘要——`sha256` 前 16 位；出字用 `Intl.DateTimeFormat`，`timeZone: 'Asia/Shanghai'`）

- [ ] **Step 4: 跑，确认是绿的（两种时区各跑一遍）**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/scheduler/backup-status && TZ=Asia/Shanghai node_modules/.bin/jest src/scheduler/backup-status`
Expected: 两种时区下 11 条都过。

- [ ] **Step 5: Commit**

`feat(api): 备份结果文件的判读——办结、不动、报失败、报没按时运行`

---

### Task 5: 定时检查服务

**Files:**
- Create: `apps/api/src/scheduler/backup-status-monitor.service.ts`
- Test: `apps/api/src/scheduler/backup-status-monitor.service.spec.ts`
- Modify: `apps/api/src/scheduler/scheduler.module.ts`（登记）、`apps/api/.env.example`（`BACKUP_STATUS_FILE`）

**Interfaces:**
- Consumes: Task 3 的 `sendInAppToRole`、`resolveAllOfType`、`countOpenOfType`；Task 4 的 `assessBackupStatus`、`BACKUP_*` 常量。
- Produces:
  - `BackupStatusMonitorService`（`@Injectable`，实现 `OnModuleInit`）：`onModuleInit()`；`@Cron('*/5 * * * *', { timeZone: 'Asia/Shanghai' }) cronCheck(): Promise<void>`；`checkOnce(now: Date = new Date()): Promise<'off' | 'no-file' | 'none' | 'clear' | 'alert'>`；受保护方法 `readStatusFile(): Promise<string | null>`（文件不存在回 `null`，用例替换它）。
  - `.env.example` 里注释掉的 `# BACKUP_STATUS_FILE=` 与两行说明（不设＝`/backup-status/last-run`，文件不存在时这部分不工作；设成空串关闭）。

- [ ] **Step 1: 写失败的用例**（`Test.createTestingModule` 起真服务，`NotificationService` 给一个记录调用的替身：`sendInAppToRole`、`resolveAllOfType`；`readStatusFile` 用 `jest.spyOn(service as any, 'readStatusFile')` 替换；文件顶上 `beforeAll` 删 `BACKUP_STATUS_FILE`、`afterAll` 还原）

  - `关着（环境变量是空串）：不读文件、什么都不发`
  - `没有结果文件：什么都不发、不办结、不打日志`
  - `失败的结果文件：给管理员发一条「数据备份失败」，不带链接`（`sendInAppToRole('admin', { type, title, content, link: null })`）
  - `同一份内容再查一次：不重发、不办结`
  - `成功：把两种类型没办结的办结`
  - `报新的之前先办结旧的：先发、后办结，只办结这次发送之前建的`（按调用先后；`resolveAllOfType` 两种类型各一次、第二个参数是不晚于发送时刻的 `Date`）
  - `发送出错：不办结旧的，记一行错误，下一次照样重发`
  - `新一轮开始跑：不动——不办结、不发`
  - `第一次读到结果文件：记一行「开始盯」的日志，之后不再记`
  - `上一次检查还没结束：这一次直接跳过`
  - `定时任务每次调的是 checkOnce；里面出错不会变成没人接的拒绝`
  - `成功的那一轮：库里没有没办结的告警就不去办结`（两种类型的 `countOpenOfType` 都回 0 → `resolveAllOfType` 不被调）
  - `成功的那一轮：有没办结的才办结`（回 1 和 0 → 只对回 1 的那个类型调 `resolveAllOfType`）

- [ ] **Step 2: 跑，确认是红的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/scheduler/backup-status-monitor`
Expected: 模块不存在，整套失败。

- [ ] **Step 3: 实现**

  流程：环境变量是空串 → `off`；读文件，没有 → `no-file`（顺手忘掉上次的键）；判读；键没变 → `none`；变了才动作——`clear` 先用 `countOpenOfType` 数两种类型（有没办结的才 `resolveAllOfType`），`alert` 先 `sendInAppToRole('admin', …)`（发出去之前记下时刻）再对两种类型各调一次 `resolveAllOfType(type, 那个时刻)`，`ignore` 只记键。动作成功后才把键记下来。日志：第一次读到文件 `备份告警：开始盯每日备份的结果（读 <路径>）`；发告警 `备份告警：<标题>｜<正文>`（`warn`）；办结 `备份告警：备份已恢复，办结 N 条`；出错 `备份告警：这一轮检查出错：<消息>`（`error`）。

- [ ] **Step 4: 跑，确认是绿的**

Run: `cd apps/api && TZ=UTC node_modules/.bin/jest src/scheduler && node_modules/.bin/tsc --noEmit -p tsconfig.json`
Expected: 全过；类型检查没有输出。

- [ ] **Step 5: Commit**

`feat(api): 每日备份结果的定时检查——失败、没按时跑、没跑完给管理员发站内待办，恢复后自动办结`

---

### Task 6: 备份脚本

**Files:**
- Modify: `water-erp/backend/backup-databak.sh`、`water-erp/backend/backup-databak.selftest.sh`

**Interfaces:**
- Produces（脚本）: 环境变量 `STATUS_DIR`（缺省 `/var/lib/water-erp-backup`），结果文件 `$STATUS_DIR/last-run`，格式见设计第四节；参数 `--test-alert`；附件与私钥目录改 `cp -a`；干跑不建锁文件、不写结果文件、不写日志。
- 后面的任务靠它: Task 8 的生产块核对脚本与自测的指纹（这一步定了指纹以后不再改这两个文件；Task 9 里要动自测的缺口一并在这里补）。

- [ ] **Step 1: 自测先加用例、先红**

  `new_case` 加 `STATUS="$C/status"`；`run_backup`、`run_as_cron` 多传 `STATUS_DIR="$STATUS"`。用例 7 里那条 `cp -au` 的期望改成 `cp -a`。新增：
  - `20 成功一轮写了结果文件`：`VERSION=1`、`STATUS=OK`、开始与结束都是世界时到秒、`MINIO_OBJECTS=2`、`ATTACHMENT_FILES=1`、有 `SECONDS=`、没有 `REASON=`、目录里只有这一个文件（没有临时文件）
  - `21 失败一轮写了失败和原因`（备份盘没挂上）：`STATUS=FAILED`、`REASON=` 与输出里那句相同、有结束时刻
  - `22 干跑什么都不落盘`：结果文件不在、锁文件不在、日志不在
  - `23 测试告警`：不调 docker、备份盘不建东西、退出码 0、`STATUS=FAILED` 且原因写明是人工测试；锁被占着时拒绝（退出码 1）、结果文件不变
  - `24 日志文件写不进：照常备份`：退出码 0、屏幕上那句写明日志写不进、结果文件是 `OK`
  - `25 拷了一半的文件下一轮补全`：把备份里的一个附件清空、修改时间保持成源文件的，再跑一轮，两个文件逐字节相同
  - `26 建不了镜像目录不说成镜像出错`（备份盘上的 `water-erp` 是个普通文件）：退出码 1、输出有「备份失败｜建不了备份盘上的镜像目录」、没有「MinIO 镜像出错」、没调 docker
  - `27 结果文件写不进去不影响备份`（`STATUS_DIR` 指到一个普通文件上）：退出码 0、输出有「结果文件没写成」
  评审点名的 4 个缺口并进已有用例：用例 3 加 `--rm`、加「MinIO 镜像｜备份盘上 2 个文件」、加「部署配置的副本保留修改时间」（源文件改成过去的时间再跑）；用例 11 跑两轮、日志里两轮都在（`>>` 不是 `>`）。

Run: `cd water-erp && /usr/bin/mkdir -p /tmp/ba-stub && printf '#!/bin/sh\nexit 97\n' | tee /tmp/ba-stub/docker /tmp/ba-stub/docker-compose >/dev/null && chmod +x /tmp/ba-stub/docker /tmp/ba-stub/docker-compose && PATH=/tmp/ba-stub:$PATH bash backend/backup-databak.selftest.sh 2>&1 | tail -n 25`
Expected: 新加的断言是红的（脚本还没改），最后一行 `自测通过：N 项，失败 M 项`（M 大于 0）；用例 0 核对的是假 docker。

- [ ] **Step 2: 改脚本**

  - 变量 `STATUS_DIR`；`STARTED_AT`（参数解析通过后取 `date -u '+%Y-%m-%dT%H:%M:%SZ'`）。
  - `write_status <状态> [原因]`：干跑或 `STARTED_AT` 为空时不动；先 `mkdir -p`；写 `$STATUS_DIR/.last-run.tmp.$$` 再 `mv -f`；任何一步出错只 `log "结果文件没写成…"`。命令组最后放一个 `:`，别让「没有原因」那一行让整组的退出码变成非 0。
  - `die` 里先写 `FAILED` 再退出。
  - `main`：参数解析完写 `RUNNING`；日志文件先用 `:` 追加试一下，写不进就明说一句、照常往下（不再静默）；**真跑才**开锁文件（干跑跳过）；`--test-alert` 抢到锁后写 `FAILED`（原因 `测试告警：人工触发，不是真的备份失败`）、打两行说明、退出码 0。
  - `backup_minio` 里 `mkdir -p` 失败回 2；`main` 按退出码分别说「建不了备份盘上的镜像目录 …」与「MinIO 镜像出错」。
  - `copy_tree` 的 `cp -au` 改 `cp -a`，头注同步。
  - 末尾 `OK` 带三个数。
  - 文件头的用法、约定两条同步（`--test-alert`；「失败除了记日志，还写结果文件给接口发站内通知」；干跑的措辞）。

- [ ] **Step 3: 跑，确认是绿的**

Run: 同 Step 1（去掉 `| tail` 看全量）。
Expected: `自测通过：N 项，失败 0 项`（N 不小于 100＋新增）。

- [ ] **Step 4: 变异核对**（计划工作区里的一次性脚本，不提交：每条改坏脚本一处、跑自测、要求自测变红；原版必须是绿的）

  至少这些：`>>` 改 `>`；去掉 `--rm`；`cp -p` 改 `cp`；`cp -a` 改回 `cp -au`；`die` 里不写结果；不写 `RUNNING`；成功不写 `OK`；干跑去掉「跳过状态与锁」那一段；`--test-alert` 改成照常跑备份；去掉「MinIO 镜像｜…个文件」那行日志；`mkdir -p` 失败回 0；结果文件直接写、不经临时文件；写结果失败时 `exit 1`。
Expected: 每一条都被自测抓到（自测退出码非 0），逐条记下数字；原版绿。

- [ ] **Step 5: Commit**

`feat(backend): 备份脚本写结果文件（供接口发站内告警）、加测试告警；每轮整份重拷附件与私钥、干跑不落盘`

---

### Task 7: 编排与旧块回归

**Files:**
- Modify: `water-erp/backend/docker-compose.backend-run.yml`（接口服务 `volumes` 末尾加两行说明与挂载行；附件挂载那行说明的日期 `2026-12-16` 改 `2026-12-17`）

**Interfaces:**
- Produces: 接口服务里多出
  ```
        # 每日备份的结果文件（backup-databak.sh 写 /var/lib/water-erp-backup/last-run）：
        # 接口每 5 分钟读一次，失败或没按时跑就给管理员发站内通知；只读挂载
        - /var/lib/water-erp-backup:/backup-status:ro
  ```
  Task 8 的生产块按同样的三行往生产编排里加，加完两边这段逐字相同。

- [ ] **Step 1: 改仓库版编排**（紧接 `- /data/water-erp/api-uploads:/app/apps/api/uploads` 之后）

- [ ] **Step 2: 核对**

Run: `cd water-erp && python3 -c "import yaml,sys; d=yaml.safe_load(open('backend/docker-compose.backend-run.yml')); v=d['services']['api']['volumes']; print([x for x in v if 'backup-status' in x])" && /usr/bin/grep -c "water-erp-be-minio-data" backend/docker-compose.backend-run.yml`
Expected: 打印 `['/var/lib/water-erp-backup:/backup-status:ro']`；后一个数是 4。

- [ ] **Step 3: 手册 Task 7（删旧数据卷）的块用新夹具重跑**

  把上一份计划工作区里的块测试脚本取出来（归档 `/tmp/fr1-runbook-harness-20261217.tgz`，或还在的 `.superpowers/sdd/2026-12-16-prod-data-disks-minio-migration/` 里的 `fr1-t7-test.py`），在计划工作区里对本分支的手册重跑：夹具的编排用本分支的仓库版（新措辞三行＋新挂载行）与桌面拷贝的接口、MinIO 两段（旧措辞两行）各做一份。
Expected: 两种夹具下 Task 7 各步的块都通过，结论数字与上次一致；测试脚本留在计划工作区。

- [ ] **Step 4: Commit**

`feat(backend): 编排给接口挂上备份结果文件目录（只读），附件挂载说明的日期改对`

---

### Task 8: 手册加 Task 8（生产操作块）

**Files:**
- Modify: 手册 `docs/superpowers/plans/2026-12-16-prod-data-disks-minio-migration.md`（在 `## 执行记录` 之前插入 `### Task 8: 备份失败站内告警与接口停机（发版前后做；用户执行）`）
- 计划工作区（不提交）：`t8-edit.awk`（改编排的那段）、`t8-blocks-test.py`、`t8-blocks-mut.py`
- 桌面拷贝 `/home/asus/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml` 这一轮**不改**（生产上改完以后再同步，见本计划末尾）；只拿它算「改完应当是指纹多少」——经管道算，不落文件、不打印内容

**Interfaces:**
- Consumes: Task 5、Task 6 的行为与指纹；Task 7 的三行。
- Produces: 手册 Task 8 的步骤与块——
  1. 换备份脚本（核对脚本、自测两份指纹与权限 → 在生产跑自测 → 干跑一次 → 真跑一次 → 看结果文件）
  2. 改生产编排（先建 `/var/lib/water-erp-backup`；逐行核对现状；备份原文件；用 `t8-edit.awk` 生成新文件；看差异；`docker-compose -f <新文件> config -q`；换上去；打印新指纹。不动容器）
  3. 发版（不写命令：按平时的发版流程，接口镜像与门户包一起）
  4. 发版后核对（容器里读得到结果文件、启动日志有「备份告警：开始盯」）
  5. 测试告警（`--test-alert` → 5 分钟内管理员有待办 → 真跑一轮 → 5 分钟内自动办结）
  6. 可选：停一次接口看退出码，再起回来（会中断十几秒）
  步骤 2 的块对三种现状都对：旧说明两行、新说明三行、已经加过挂载行（后一种只补缺的，重复跑结果不变）。改完以后生产编排与桌面拷贝逐字相同（指纹相等）。

- [ ] **Step 1: 写 `t8-edit.awk` 与三个块，块每行不超过 80 列**

- [ ] **Step 2: 块测试（假 docker、假 docker-compose 在 PATH 最前，先核对）**

  `t8-blocks-test.py`：临时目录里照生产的样子摆一套（部署目录、带两段的编排——凭据行换成占位、空的 `.env.backend`、数据盘与备份盘目录、假 docker 记录调用），把块里的生产路径换到临时目录后逐块执行，核对输出、文件、调用序列；三种现状各跑一遍，步骤 2 的块连跑两遍。
Expected: 全过；PATH 上排第一的 `docker`、`docker-compose` 是假的（脚本开头自己核对并打印）。

- [ ] **Step 3: 变异核对**（`t8-blocks-mut.py`：改坏块里一处——去掉备份原文件、去掉语法检查、把「已加过就不再加」去掉、核对行数改成不核对——块测试要变红）
Expected: 每条都抓到；原版绿。

- [ ] **Step 4: 算期望指纹，写进手册**（不落文件、不打印凭据）

Run: `awk -f <工作区>/t8-edit.awk "/home/asus/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml" | sha256sum; sha256sum backend/backup-databak.sh backend/backup-databak.selftest.sh`
Expected: 生产编排现在的内容与桌面拷贝相同时，改完就是这个指纹——写进手册 Task 8 步骤 2 的核对行（对不上时块只做了那三处改动，要查差异，不硬换）；脚本与自测的两个指纹写进步骤 1。

- [ ] **Step 5: 宽度与语法自检**

Run: 用工作区里的 `plan-width.py`（上一份计划工作区有）核手册：新增的命令行显示宽度都不超过 80 列；手册里所有 bash 块 `bash -n` 通过。
Expected: 超宽的只有原先登记的 12 行（Task 1、6）。

- [ ] **Step 6: Commit**

`docs(backend): 数据盘迁移手册加 Task 8——备份失败站内告警与接口停机的生产操作步骤`

---

### Task 9: 12 条次要项里剩下的

**Files:**
- Modify: 手册（Task 1 步骤 2、4 的期望；Task 1 `copy_tree` 那句；Task 1 环境变量表；Task 2 步骤 2 的说明；Task 4 步骤 2 的块；Task 5 加定时那一块；Task 5 干跑的措辞；Review Focus 第 9 条；执行记录末尾的「还没做的」与「评审员搁下没下结论的」相关行）
- Modify: `scripts/release/release.selftest.sh`（文件头说法；`backend/.dockerignore` 不存在时判失败）
- Modify: `docs/ops/pmi-attachment-volume-mount-runbook.md`（文件头加作废说明）

**Interfaces:** 无（文档与自测）。

- [ ] **Step 1: 发布脚本自测的两处**（先红后绿）

  把 `backend/.dockerignore` 临时改名 → 跑自测，期望多一条失败「backend/.dockerignore 不存在」；改回来。然后改 `release.selftest.sh`：`if [ -f … ]` 的那一段补 `else fail "backend/.dockerignore 不存在——setup_backend.sh 第 1 步要拷它"`；文件头第二句改成写实：有三句只读的 docker 查询（`docker compose version`、`docker info`、`docker compose config -q`），PATH 上是假的 docker 时那一项跳过。
Run: `cd water-erp && PATH=/tmp/ba-stub:$PATH bash scripts/release/release.selftest.sh 2>&1 | tail -n 3`
Expected: `231 项` 左右全过（数目以实际为准，记进账本）；docker 是假的。

- [ ] **Step 2: 手册里的过时句子与块**

  - Task 1 步骤 2、4 的期望不写死数字（「最后一行 `自测通过：… 项，失败 0 项`」，当时的数字在执行记录里）。
  - Task 1 接口说明里 `copy_tree` 那句：源不存在时带「必须」的停、不带的跳过。
  - Task 1 环境变量表补 `DOCKER_BIN_DIR`、`STATUS_DIR`。
  - Task 2 步骤 2 的说明：「定时那一行不用写 PATH，脚本自己补」。
  - Task 4 步骤 2 的块：项目名不是 `develop-back` 时真的停下（整块放进子 shell，后面的核对不再执行）；用块测试试一遍「项目名不对」的夹具。
  - Task 5 加定时那一块：`crontab -l` 读不出来（不是「no crontab」那种）就停、不动原有的定时任务；用块测试试「有别的定时任务」「没有定时任务」「读不出来」三种夹具。
  - Task 5 干跑的措辞：不落盘、不建锁文件、不写结果文件、不写日志。
  - Review Focus 第 9 条：前提改准（仓库根 `.gitignore` 已经排除了附件目录，出包预检本来不会把没提交的附件算进去；发布脚本那一行是保险）。
  - 手册 Task 5 步骤 1 的两个指纹旁注一句：那是 12-17 装的那一版，现行版本见 Task 8 步骤 1。
  - 执行记录末尾：次要项清单逐条写上处理结果（第 2 条实测过、不改代码；其余已改）。
Run: 上一份工作区的 `fr1-t5-step4-test.py`、Task 4 步骤 2 的块测试脚本对新块重跑；`plan-width.py`、`bash -n`。
Expected: 块测试全过；宽度与语法同 Task 8 Step 5。

- [ ] **Step 3: 旧附件挂卷手册加作废说明**（文件头引用块：生产自 2026-12-17 起附件目录挂在 `/data/water-erp/api-uploads`，做法以数据盘迁移手册为准；本文只作历史记录）

- [ ] **Step 4: Commit**

`docs(backend): 数据盘迁移手册——末尾评审留下的次要项改掉（过时的句子、两处命令块、期望里的数字）`
`fix(release): 发布脚本自测——backend/.dockerignore 不存在时判失败，文件头说法写准`

---

### Task 10: 文档收口与整套验证

**Files:**
- Modify: `backend/README.md`（脚本说明：结果文件、`--test-alert`、`cp -a`；编排多的那一行）
- Modify: `CLAUDE.md`（仓库根；走 Bash）：「生产存储布局」那一条里——备份那句改成「失败除记日志外还写结果文件，接口每 5 分钟读一次，失败、超 26 小时没跑、超 6 小时没跑完都给管理员发站内待办（2026-12-18；接口镜像与门户包都带上这个版本以后才生效）」；「只增不删」后补「`config/` 里编排与 env 两个文件每轮覆盖」；「`stop` 之后接口是 `Exited (137)`」那句改成新旧两种镜像的说法
- Modify: `docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md`（末尾加一行指向新设计）
- Modify: 本计划末尾加「执行记录」

- [ ] **Step 1: 改上面几处文档**

- [ ] **Step 2: 整套验证**

Run: `cd water-erp && PATH=/tmp/ba-stub:$PATH TZ=UTC pnpm verify > /tmp/ba-verify.log 2>&1; echo $?; tail -n 5 /tmp/ba-verify.log`
Expected: 退出码 0；30 个 ✓、0 个 ✗（数目以实际为准）；API 全量单测、共享包与 8 个门户的测试全过。
Run: `PATH=/tmp/ba-stub:$PATH bash backend/backup-databak.selftest.sh | tail -n 1; PATH=/tmp/ba-stub:$PATH bash scripts/release/release.selftest.sh | tail -n 1`
Expected: 两个自测都是失败 0 项；`/tmp/ba-stub` 里的假 docker 排在 PATH 最前。

- [ ] **Step 3: Commit**

`docs(backend): 备份告警与接口停机——README、CLAUDE.md、原设计文档的指向与执行记录`

---

## 末尾

全部做完以后：整分支评审（新的评审者）→ 要紧的修掉、次要的列给用户 → 合回本地 main 要等用户发话；不推送。合回以后再刷新桌面那份快照（脚本、自测、手册、说明）并更新记忆。生产编排按手册 Task 8 步骤 2 改完、指纹对上以后，桌面拷贝的编排才跟着改（同一段 awk）。

## 执行记录（2026-12-21；Native 执行，本会话自己做，末尾一次整分支评审）

十个任务都做完。分支 `backup-alert-graceful-shutdown`，从本地 main（`9485a05c0`）分出来；没合并、没推送。

| 任务 | 提交 | 验证 |
| --- | --- | --- |
| 1 接口接停机信号 | `b0a425859` | `src/common`、`src/logging` 的单测与类型检查过；一次性进程真发信号的冒烟 20 项全过 |
| 2 登记两个通知类型 | `9b30cd573` | 共享包 95、供应商门户 831、工作台 638（4 条跳过，与基线相同）、开评标管理端 113，全过 |
| 3 只建站内信的发法、按类型办结 | `941503279` | 通知目录 6 套件全过；两条变异都被抓到 |
| 4 结果文件的判读 | `3a3eacfd3` | 16 条用例，UTC 与 Asia/Shanghai 各 16/16 |
| 5 定时检查与发送 | `fef04e082` | scheduler 目录 139 条全过 |
| 6 备份脚本写结果文件、测试告警、每轮整份重拷 | `1bb4e1099`、`3b7376be2` | 自测先红（134 过 35 败）后绿，187 项；变异 21 条全部抓到 |
| 7 仓库编排给接口挂结果文件目录 | `6816f0425` | 手册 Task 7 的回归 78 项全过 |
| 8 手册里加生产的操作步骤 | `6f6faa99c` | 块试跑 94 项全过；变异 38 条全部抓到 |
| 9 上一轮末尾评审留下的次要项 | `e33891b7e`、`9a2695709` | 两个新块试跑 22 项全过、变异 20 条抓到 18；发布脚本自测 231 项、变异 18 条抓到 17 |
| 10 文档收口与整套验证 | 见本提交 | `pnpm verify`（`TZ=UTC`，与 CI 的 validate job 等价）30 个 ✓、0 个 ✗；备份自测 187 项、发布脚本自测 231 项，失败都是 0 |

执行时定下来的、计划里没写或写得不一样的地方：

1. 告警不带链接写成「不传 `link`」，不是传 `null`——`CreateNotificationDto` 的 `link` 只收字符串，不传落库就是空。
2. 读结果文件出错（不是不存在）不抛：回一段占位文字，交给判读按「读不出来」报一次。每 5 分钟抛一次错只会刷日志，报不出告警。
3. 结果文件里的时刻比现在还晚（机器时钟对不上）不算超时、也不算没跑完——不拿时钟问题去报备份故障；时钟真的慢了的时候漏报一次，等下一次检查。
4. `--test-alert` 碰上锁被占着时什么都不写、退出码 1（不盖掉正在跑的那一轮的结果）；与 `--dry-run` 一起给时只列出命令。
5. 结果文件写不成只记一句、不改退出码——告警这一环的毛病不能把一次成功的备份判成失败。
6. 结果文件对本机所有用户可读（目录 755、文件 644，不看 umask）：接口容器里的进程不是 root，只能这样读；内容只有状态、时刻、三个数和一句原因。搭手册 Task 8 的块测试时发现的——原先跟着 umask 走，umask 077 下写出来是 700／600，接口读不到，报出来的是「读不出结果」。
7. 手册 Task 8 步骤 2 不另建 `/var/lib/water-erp-backup`（步骤 1 真跑那一趟脚本自己会建）；步骤 2 末尾的两个指纹只给步骤 7 同步桌面拷贝时对账用，不挡这一步。
8. 手册里收件人写明「每个在用的管理员账号，含手机端那两个用手机号登录的董事长账号；领导账号不在其列」——代码只发给 admin。
9. Task 9：过时的「定时那一行自带 PATH」那句在手册 Task 2 步骤 1 的期望里（评审记成了步骤 2）；Task 5 步骤 4 末尾「这套备份没有告警」那句也一并改了；加定时那一块装好以后印出全部定时任务（原来只印备份那一行）。
10. Task 10：文档里写「接口镜像与门户包同一次发版带上——只换接口的话门户里显示成「其他通知」」，比计划里「都带上这个版本以后才生效」说得准：接口单独换也能发告警，只是门户认不得这两个类型。

没做的、留给用户定的：

- 发布脚本自测里「两份逐字相同」那条判断没有反向用例（12-17 加的，这次没动）：把它改成只比前 5 行，自测照样全过。
- 备份脚本的变异核对里仍有 4 条等价（去掉 `pipefail`、取 env 不锚定行首、容器里不做 `mc alias rm`、末行的「耗时」写死）。
- 生产上的 Task 8 没做（发版前后做）；Task 7 步骤 1 最早 12-24。

## 末尾评审（2026-12-21）

全新上下文的评审者把整个分支看了一遍（`9485a05c0`..`dc2077529`，14 个提交、24 个文件）：严重 0、要紧 3、次要 16，结论「修完能合」。代码侧没有要改的；三条要紧都在数据盘迁移手册的 Task 8 里，已经改掉：

| 要紧 | 哪里不对 | 怎么改的 |
|---|---|---|
| 1 哪里看得到 | 手册与设计说告警在开评标管理端（:3007）的铃铛里也有。那里只放开开评标相关的通知（2026-11-23 用户裁定），两个新类型是系统域，看不到。核这一条时又核出一处：手机端驾驶舱自 11-19 起没有通知铃铛，那里也看不到 | 手册步骤 3、步骤 5 与设计第五、八、十二节照实改——这条待办只在采购管理工作台（:3005）里看得到；两个用手机号登录的董事长账号名下有这条，手机端没处看 |
| 2 步骤 5 的期望 | 写着「办结 1 条」「只有「办结」一个按钮」。代码印的是办结的条数（等于收到告警的在用管理员账号数），处理窗里是「关闭」和「标记已办」。块试跑里假日志写死了「办结 1 条」，自己对自己 | 手册与设计改准；试跑脚本里假日志改成跟着夹具里的管理员账号数生成 |
| 3 先后依赖 | 先做 Task 7 步骤 1②（删旧卷那几行）再做 Task 8 步骤 2，块停在「MinIO 回退的说明不是预期的写法」，后面一行都不列。另有三处期望在 Task 8 做完以后过时（接口挂载的行数、Task 4 步骤 10 与 10b 的 `diff`） | 步骤 2 的块认「编排里一处都没有旧数据卷」这种现状，只改附件挂载那一处——两步先后无所谓；三处期望各补一句 |

核对（改完以后在开发机上，全程用假的 docker、docker-compose）：块试跑 112 项全过（原 94 项）。新加的 18 项里 15 项对着没改的手册跑过、按预期变红（6 项是步骤 2 那一块的行为，9 项是读手册与设计的文字）；「手册里不再说手机端驾驶舱的待办里也有」那 1 项是手册改完以后才加的，没见过红；另 2 项（夹具本身、只删了一半的反向情形）本来就过。变异核对 41 条全部抓到（原 38 条，加的 3 条守着新认的那种现状）。手册另两处块试跑 22 项、Task 7 回归 78 项、61 个块的语法、两个自测（187 项、231 项）都过；超 80 列的仍是登记过的 12 行。代码没动。

留给用户定的（从评审里带出来的）：

- 开评标管理端（:3007）要不要也看得到备份告警。现在是看不到，维持 11-23 的裁定；要的话另开一票（改服务端的收窄和门户的过滤）。
- 两个用手机号登录的董事长账号名下有这条通知，但手机端驾驶舱没有通知铃铛，实际上看不到。看得到的是用账号密码登录采购管理工作台的管理员。
- 备份脚本与自测的四处次要项要不要趁生产还没换新脚本一起改（`--test-alert` 写不成时仍说「已写」、自测没钉住 `DOCKER_BIN_DIR`、先写 `RUNNING` 再抢锁、改名后才放开权限）。现在改指纹最便宜；改完手册步骤 1 的两个指纹跟着换。
