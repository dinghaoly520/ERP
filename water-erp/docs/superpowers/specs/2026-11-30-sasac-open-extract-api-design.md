# 国资监管数据提取 ·「发送监管平台」（发布快照 + 对方随时提取接口）— 设计

**日期**：2026-11-30
**状态**：已批准（用户裁定：目标=另一套国资监管数据平台；拉取模式——我们提供接口、对方随时提取；只发送弹窗表格中的信息；发布前由用户确认信息是否完备；弹窗不写解释性文字；接口地址 `https://ssyc.scsfjt.com`）

## 1. 结论

- 入口：:3005 采购台账「国资监管数据对接」弹窗（按钮名 2026-12-01 由「国资监管数据生成」改）工具栏，「导出 Excel」右侧新增主按钮「发送监管平台」。
- 发布 = 把弹窗当前三张表（含人工补录）存为一个版本；对方通过固定接口随时提取最新版本。
- 对外只新增三个只读端点，签名鉴权；其余端点均为登录态 admin。

## 2. 流程

1. 点「发送监管平台」→ 前端把当前表格提交完备性检查 `POST /sasac/publish/check`。
2. 未完备 0 项 → 确认窗「所有信息已完备」+「发布」；有未完备项 → 顶部「未完备 N 项」+ 明细（分区 · 行名 · 指标名 · 原因，最多显示 200 行）+「返回」「确认发布」。
3. `POST /sasac/publish`：服务端复检；有未完备项且未带 `confirmIncomplete=true` → 400 `SASAC_INCOMPLETE`。通过则落快照，版本号 = 同范围上一版 +1。
4. 成功态显示：版本号、发布时间、接口地址、凭证、提取记录。
5. 提取弹窗 tab 栏右侧显示「已发布 vN · MM-DD HH:mm」。

## 3. 数据模型

```prisma
/// 国资监管数据发布快照（2026-11-30）：发布=弹窗当前三张表整版落库，对外接口恒返回最新版本
model SasacPublishedSnapshot {
  id              String   @id @default(cuid())
  scopeKey        String // 发布范围：'ALL'=全部公司，否则 companyId
  version         Int // 范围内自增
  projects        Json // 采购项目行（§5.2）
  suppliers       Json // 供应商行
  orgTree         Json // 组织结构树行（本次恒 []）
  incompleteCount Int // 发布时未完备项数（确认发布时 >0）
  publishedById   String?
  publishedByName String? // 操作人显示名快照
  publishedAt     DateTime @default(now())

  @@unique([scopeKey, version])
  @@index([publishedAt])
  @@map("sasac_published_snapshots")
}

/// 对外提取接口凭证：AppSecret 密文落库（sealPii），仅生成时明文返回一次
model SasacOpenCredential {
  id           String    @id @default(cuid())
  appKey       String    @unique // 24 位随机 hex
  appSecretEnc String // sm1: 密文
  createdAt    DateTime  @default(now())
  createdBy    String?
  lastUsedAt   DateTime?

  @@map("sasac_open_credentials")
}

/// 对外提取访问日志：每次请求（含鉴权失败）一条，保留 180 天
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

- 迁移 `20261130120000_sasac_open_extract`：三张 `CREATE TABLE` + 唯一约束 + 索引。
- 版本分配：事务内取同范围 `max(version)+1`；唯一冲突（P2002）重试一次。
- 访问日志清理：`@Cron('30 4 * * *')` 删除 180 天前的行。

## 4. 管理端（登录态，`@Roles('admin')`）

| 方法 路径 | 入 | 出 |
|---|---|---|
| `POST /api/sasac/publish/check` | `{ companyId?: string, projects: Row[], suppliers: Row[], orgTree: Row[] }` | `{ incompleteCount, incomplete: Array<{ table, rowName, field, label, reason }>（最多 500 条，总数以 incompleteCount 为准）, counts: { projects, suppliers, orgTree } }` |
| `POST /api/sasac/publish` | 同上 + `confirmIncomplete?: boolean` | `{ version, publishedAt, incompleteCount }` |
| `GET /api/sasac/publish/latest?companyId=` | — | `{ version, publishedAt, publishedByName, incompleteCount, counts } \| null` |
| `GET /api/sasac/config` | — | `{ baseUrl }` |
| `GET /api/sasac/credential` | — | `{ appKey, createdAt, lastUsedAt } \| null` |
| `POST /api/sasac/credential` | — | `{ appKey, appSecret }`（生成或重置，旧钥立即失效） |
| `GET /api/sasac/access-logs?limit=20` | — | `Array<{ at, ip, method, path, version, rowCount, statusCode, durationMs }>`（新→旧） |

- 行校验：三个数组各 ≤ 20000 行；键白名单见 §5.2，未知键剥除；值 `string | number | null`。
- 入库前剥除非表格字段：`id`、`archived`、`steps`、`isTemporary`。
- `companyId` 缺省 = 全部公司（`scopeKey='ALL'`）。
- `baseUrl` = env `SASAC_OPEN_BASE_URL`，未设为 `/api/sasac/open/v1`。
- 访问日志：鉴权失败由守卫落（statusCode 401/403），成功由控制器落（带 version / rowCount / durationMs）。
- `publishedAt` 输出 ISO 8601 带 `+08:00`。

## 5. 对外接口（无登录，签名鉴权）

### 5.1 路径与鉴权

基址：`https://ssyc.scsfjt.com/api/sasac/open/v1`（部署前提见 §9）。全部 GET、UTF-8 JSON。

| 路径 | 出 |
|---|---|
| `/extract?companyId=` | 最新版本 `{ version, publishedAt, projects, suppliers, orgTree }`；从未发布 → 404 `SASAC_NOT_PUBLISHED` |
| `/versions?companyId=` | `{ versions: [{ version, publishedAt, counts: { projects, suppliers, orgTree } }] }`，新→旧；水利厅接口的 `counts` 键为 `{ shuiliProjects, shuiliProcess, shuiliSuppliers }`（落列映射 基础信息→projectCount、过程信息→orgTreeCount、采购供应商→supplierCount，对外不露国资委键名；管理端 `latest`/`publish/versions` 同口径，2026-12-04） |
| `/versions/:version?companyId=` | 同 `/extract`；无此版本 → 404 `SASAC_VERSION_NOT_FOUND` |

`companyId` 省略 = 全部公司范围。

请求头：

- `X-App-Key`：AppKey
- `X-Timestamp`：毫秒时间戳；与服务端时差超过 5 分钟 → 401
- `X-Sign`：`hex(HMAC-SHA256(AppSecret, "METHOD\n路径\n时间戳"))`，小写；路径含全局前缀、不含查询串（如 `/api/sasac/open/v1/extract`）

错误：鉴权失败统一 401 `{ statusCode:401, code:'SASAC_AUTH_FAILED', error:'签名校验失败' }`；IP 白名单未命中 403 `SASAC_IP_FORBIDDEN`；限流 60 次/分钟（429）。可选 IP 白名单：env `SASAC_OPEN_IP_ALLOWLIST`（逗号分隔，空=不启用）。

每次请求写一条访问日志并更新 `lastUsedAt`。

### 5.2 行字段（= 弹窗表格列）

采购项目（19 列）：

| key | 列名 | 规则 |
|---|---|---|
| name | 采购项目名称 | C512 |
| purchaserName | 采购单位名称 | C512 |
| purchaserCode | 统一身份代码 | C255（表格列，不在指标库 29 项内） |
| contact | 采购联系人 | C255 |
| category | 采购类别 | C64 |
| method | 采购方式 | C64 |
| publishForm | 发布形式 | C64 |
| budgetAmount | 采购预算金额（元） | N |
| awardAmount | 采购中标（成交）金额（元） | N |
| procurementDate | 采购日期（采购公告日期） | D |
| awardDate | 中标日期 | D |
| centralized | 是否集中采购 | C522 |
| salePeriodOk | 文件发售期是否满足要求 | C522 |
| salePeriodNote | 发售期不满足要求详情 | C522 |
| publicityPeriodOk | 候选人公示期是否满足要求 | C522 |
| publicityPeriodNote | 公示期不满足要求详情 | C522 |
| wonSupplierName | 中标供应商名称 | C255 |
| wonSupplierCode | 中标供应商代码（统一社会信用代码） | C255 |
| stage | 采购实施阶段名称 | C255 |

供应商（7 列）：`name` 供应商名 C255 · `creditCode` 供应商统一信用代码 C255 · `mainBusiness` 主营业务 C255 · `foundingDate` 成立日期 D · `industry` 所属行业 C255 · `profile` 企业简介 C255 · `registeredCapital` 注册资金（万元）N。

组织结构树（4 列）：`creditCode` 单位统一社会信用代码 C255 · `purchaserId` 采购单位ID C255 · `parentId` 上级单位ID C255 · `groupId` 所属集团ID C255。本次恒为空数组。

C=字符数上限；N=有限数且 ≥ 0；D=`yyyy-MM-dd`。

### 5.3 完备性规则（服务端单一实现 `sasac-completeness.util.ts`）

- 字符串：trim 后非空，长度 ≤ 上限。
- 数值：有限数且 ≥ 0。
- 日期：匹配 `/^\d{4}-\d{2}-\d{2}$/`。
- `reason`：`empty`（未填写）| `type`（格式不符）| `length`（超长）。
- 条目 `{ table: 'projects'|'suppliers'|'orgTree', rowName, field, label, reason }`；`rowName` 取行首列值（项目名 / 供应商名 / 单位代码）。

## 6. 前端（:3005）

- `sasac-extract-modal.tsx`：工具栏加主按钮「发送监管平台」（lucide `Send`），打开 `SasacPublishDialog`，传入 `companyId`（`'all'` → 不传）与当前 `projects` / `suppliers` / `orgTree`（恒 `[]`）。弹窗打开时取 `GET /sasac/publish/latest`，有则 tab 栏右侧显示「已发布 vN · MM-DD HH:mm」。
- 新组件 `sasac-publish-dialog.tsx`（共享 Modal，size `lg`，icon `Send`）四态：
  1. 检查中。
  2. 确认：「采购项目 N 条 · 供应商 M 条」；未完备 0 → 「所有信息已完备」；否则「未完备 N 项」+ 明细表（分区 / 行 / 指标 / 原因：未填写 · 格式不符 · 超长，最多 200 行）。按钮「返回」「发布」（有未完备项时为「确认发布」）。
  3. 发布中。
  4. 已发布：「vN · 发布时间」；接口地址 + 复制；凭证区（无凭证 →「生成凭证」；有 → AppKey + 复制 +「重置」；生成/重置后 AppSecret 明文显示一次 + 复制）；「提取记录」最近 20 条（时间 / IP / 版本 / 行数 / 结果）。
- 复制走 `copyToClipboard`，按真实结果 toast（sonner）。弹窗内不写解释性文字。
- 纯函数放 `lib/sasac-publish.ts`：`formatIncompleteReason(reason)`（未填写 / 格式不符 / 超长）、`formatPublishedChip(iso)`（`已发布 v3 · 11-30 14:02`）、`TABLE_LABEL`（projects→采购项目、suppliers→供应商、orgTree→采购组织结构树）。
- 接口客户端 `lib/api/sasac.ts`：`checkPublish` / `publish` / `latestPublish` / `getSasacConfig` / `getCredential` / `createCredential` / `getAccessLogs`。

## 7. 后端结构

新模块 `apps/api/src/sasac/`，注册到 `app.module.ts`：

- `sasac.module.ts`：imports `PrismaModule`；providers `SasacService`、`SasacOpenAuthGuard`；controllers 两个。
- `sasac-publish.controller.ts`：`@Controller('sasac')`（§4）。
- `sasac-open.controller.ts`：`@Controller('sasac/open/v1')`，`@Public()` + `@UseGuards(SasacOpenAuthGuard)` + `@Throttle({ default: { limit: 60, ttl: 60_000 } })`（§5），处理后写访问日志。
- `sasac-open-auth.guard.ts`：读三头 → appKey 查凭证 → `openPii` 解密 → 时间窗 → HMAC `timingSafeEqual` → IP 白名单。
- `sasac.service.ts`：check / publish / latest / credential / accessLogs / getSnapshot / listVersions / 清理 cron。
- `sasac-completeness.util.ts`：字段定义（key / label / kind / limit）+ `checkCompleteness()` + `stripInternalFields()`。
- `dto/sasac.dto.ts`。

## 8. 测试

- 单测：
  - `sasac-completeness.util.spec.ts`：空 / 类型 / 超长 / 日期 / 三张表 / 剥内部字段。
  - `sasac-open-auth.guard.spec.ts`：合法签名放行；签名错、缺头、时间窗外、未知 appKey → 401 `SASAC_AUTH_FAILED`；IP 白名单 → 403。
  - `sasac.service.spec.ts`：未完备且无确认 → 400 `SASAC_INCOMPLETE`；确认后落库、版本 +1；ALL 与公司范围互不影响；凭证生成 / 重置（库中密文、响应含明文）；latest。
- e2e `test/sasac-open.e2e-spec.ts`：admin 登录 → 发布 → 无签名 401 → 带签名 200 且行数与发布一致 → 未发布范围 404。
- web：`lib/sasac-publish.test.ts`（node:test）——未完备明细格式化、发布时间显示（纯函数）。

## 9. 部署与配置

- env：`SASAC_OPEN_BASE_URL=https://ssyc.scsfjt.com/api/sasac/open/v1`；`SASAC_OPEN_IP_ALLOWLIST=`（可选）。
- 前提：`https://ssyc.scsfjt.com/api/*` 须反代到 API。上线验证 `curl -i https://ssyc.scsfjt.com/api/sasac/open/v1/extract`，期望 401 `SASAC_AUTH_FAILED`；若返回门户 404，改用 `https://api-ssyc.scsfjt.com/api/sasac/open/v1`，并同步 env 与接口说明。
- 操作日志：已由代码默认排除 GET `/api/sasac/open/`（`operation-log.filter.ts` 的 `DEFAULT_EXCLUDE_PATHS`，GET-only），无需再设 `OPERATION_LOG_EXCLUDE`（外部拉取不入操作日志，访问日志表已留痕）。
- 交付对方的《国资监管数据提取接口说明 V1.0》（`docs/国资监管数据提取接口说明-V1.0.md`）：路径、鉴权、字段表、示例、错误码。

## 10. 不做

实时接口；定时自动发布；组织结构树写入；增量拉取；多凭证管理界面（表结构支持，界面只维护一套）。

## 11. 执行期修订（2026-11-30）

实施与终审期间对本文的补充与偏离，以实现为准（原文章节保留不重写）：

- **§3 补充——行数统计列**：`SasacPublishedSnapshot` 增 `projectCount / supplierCount / orgTreeCount`（`Int @default(0)`，迁移 `20261130150000_sasac_snapshot_counts` 回填存量行）。`publish()` 写入；`latest()` / `listVersions()` 只 `select` 元信息列（含三列计数）不再加载三张表的 JSON，只有 `getSnapshot()` 读整行载荷。
- **§7——`stripInternalFields()` 未单独实现**：由更严的 `sanitizeRow()` 白名单替代（只保留 §5.2 表格列，`id / archived / steps / isTemporary` 与一切未知键天然剥除）。
- **§4 / §5.2——空白单元格发布为 `null`**：`sanitizeRow()` 对字符串 trim 后入库，纯空白视为未填写 → `null`（与接口说明「未填写的单元格为 null」一致）；完备性判定针对去除首尾空白后的值（与实际发布值一致——空白仍判 `empty`，长度上限按 trim 后字符数计）。
- **§5.1——`/versions/:version` 路径参数正则 `/^[1-9]\d{0,8}$/`**：无前导零、1–9 位；越界 / `01` / `1.0` / `1e3` 等一律 404 `SASAC_VERSION_NOT_FOUND`（不查库，仍落 404 访问日志）。
- **§4——DTO 三表必填**：`projects / suppliers / orgTree` 无默认值，缺键 → 400（`@IsArray`），不会被兜成空表发布出去；`confirmIncomplete` 走 `SasacPublishConfirmDto` 子类。
- **§6——发布窗细节以实现为准**：已有凭证时按钮文案「重置凭证」；提取记录表增「路径」列（时间 / IP / 路径 / 版本 / 行数 / 结果）；凭证生成中弹窗禁止关闭（ESC / 遮罩 / 关闭钮 / 完成均锁住——AppSecret 明文只出现一次）；无凭证时不渲染 AppKey 行。
- **§9——`OPERATION_LOG_EXCLUDE` 建议追加 `/api/sasac/open/`**：已改为代码默认（`DEFAULT_EXCLUDE_PATHS` 增 GET-only 前缀 `/api/sasac/open/`），无需再配 env。
- **§3——操作人显示名**：JWT 载荷不含 name，`publish()` 按 `sub` 查库取 `displayName` 落 `publishedByName`（查不到 / 查询失败回退用户名）。
- **§5.1——凭证密文不可解**（密钥轮换缺 `FIELD_ENC_SECRET_OLD` / 密文损坏）：守卫按凭证不可用处理 → 401 `SASAC_AUTH_FAILED` 并落访问日志，不向外泄 500；服务端 `error` 日志提示检查密钥配置。
- **访问日志字段截断**：`appKey` 截 64 字符、`path` 截 256 字符后入库（二者均由请求方控制）。
- **§4 / §6——发布窗按指标汇总提示（2026-12-01 用户裁定「直接提示哪些信息还需要完善，而不是再把表格呈现一遍」）**：`POST /sasac/publish/check` 响应改为 `{ incompleteCount, affectedRows: { projects, suppliers, orgTree }, summary: Array<{ table, field, label, count, reasons: Array<{ reason, count }> }>, counts }`（服务端对全部未完备项汇总，不逐行、不截断；顺序=表序 → 条数降序）；发布窗确认态显示「未完备 N 项 / 涉及采购项目 X 条 · 供应商 Y 条」+ 表（分区 / 需要完善的信息 / 未完备=原因分计「未填写 170 条 · 格式不符 3 条」），不再列逐行明细。

## 12. 界面重设计：一个按钮、一个弹窗（2026-12-01 用户裁定：方案 A 拆分 → 同日再裁定合并）

用户反馈原已发布态「把发布结果、对接配置、访问日志混在一起，日志是原始形态，不适合用户使用」。拆为两个界面：

- **发布窗**（`sasac-publish-dialog.tsx`）：检查 → 确认（§11 按指标汇总）→ 已发布，只报结果：`✓ 已发布 vN`、发布时间、`采购项目 X 条 · 供应商 Y 条`，按钮「监管平台对接」「完成」。不再承载接口地址 / 凭证 / 提取记录。
- **合并（2026-12-01 二次裁定「两个合并到一个按钮」；同日三次裁定改页签为步骤；同日四次裁定重排按钮）**：工具栏只留「导出 Excel」「发送监管平台」两个按钮，状态条与「监管平台对接」按钮均取消；「发送监管平台」弹窗为**步骤流**（标题栏右侧 `● 发布数据 → ○ 对接信息` 步骤指示，公告向导同款图标语汇）——步骤①「发布数据」（顶部一行「最近发布 时间 · 方式」，打开即检查，按指标汇总提示 → 发布 →「已发布」+ 时间）。**界面不显示版本号（2026-12-01 用户裁定「进行全局统一」）**：版本随归档/每日自动发布单调递增、数字累积过大，最近发布 / 最近提取 / 发布记录 / 提取记录 / 已发布提示一律按时间标识，不出现 vN；`version` 只作后端主键与对外接口字段（对方接口响应、`/versions/:version` 不变）。→ 步骤②「对接信息」（首次进入才加载，之后保持挂载——切步骤不丢只显示一次的 AppSecret；`SasacIntegrationPanel`，凭证生成中锁住弹窗关闭）。**footer 每状态单主按钮（四次裁定「确认发布和流程格格不入」）**：检查中=「关闭」；确认态=「返回」+「发布/确认发布」（未完备时按钮名即确认——2026-11-30 完备性确认裁定的载体；确认态不放「下一步」，发布是步骤①唯一推进）；已发布=「完成」（软）+「下一步 · 对接信息」（主，发布后的自然去向；水利厅另有「导出 Excel」软钮）；步骤②=「上一步 / 完成」。发布成功与重新打开经 `refreshKey` 让面板重拉版本/提取统计（不重置一次性 AppSecret）。对接信息步骤自上而下：
  1. 概览：`最近发布 2026-12-01 18:24 · 手动发布`（无 → 尚未发布）、`最近提取 12-01 14:20 · 687 行`（无 → 尚无）、`累计提取 成功 N 次 · 被拒绝 M 次 · 未取到 K 次`（K=0 不显示）。数据源 `GET /api/sasac/access-stats?profile=` → `{ successCount(200), rejectedCount(401/403), missedCount(404), lastSuccess: { at, version, rowCount, ip } | null }`。
  2. 对接信息：接口地址（按口径 `SASAC_OPEN_BASE_URL` / `…/shuili/v1`，复制）；访问凭证——未生成 →「生成访问凭证」，已生成 → AppKey（复制）+「重置凭证」+ 生成时间，生成/重置后 AppSecret 明文显示一次；「复制对接信息」一键复制文本块（标题 / 接口地址 / AppKey / AppSecret（仅本次会话生成过才有）/ 鉴权方式 / 文档名），供直接发给对方；**「阅读接口文档 / 下载接口文档」按钮**（2026-12-01 用户裁定）——`GET /api/sasac/interface-doc`（admin）读 `docs/国资监管数据提取接口说明-V1.0.md` 原文返回 `{ filename, markdown }`；阅读=嵌套 Modal react-markdown 渲染（表格按 neu-table 渲染，不用聊天窗的表格转文本降级）、下载=Blob 按服务端文件名另存；文件路径可用 `SASAC_INTERFACE_DOC_PATH` 覆盖（设了即为权威，读不到 404 不回落），缺失 404；未设时按候选找：cwd 上溯 `../../docs/`（dev）→ `/app/docs/`（生产镜像 `backend/Dockerfile.api` `COPY docs/国资监管数据提取接口说明-V1.0.md /app/docs/` 打入——**不重打镜像则按钮恒 404**，2026-12-04 生产实录；文档更新后同样须重建镜像）。
  3. 提取记录：只逐条列成功提取（时间 / 结果 / 内容 / 行数，`access-logs?status=success&limit=20&profile=`）；「被拒绝的访问 N 次」合并一行，展开后显示 时间 / 来源 IP / 路径 / 结果（`status=rejected&limit=50&profile=`）。**行数语义收口（2026-12-01 用户质询「行数怎么是 1 2」）**：`rowCount` 只对取数接口（`/extract`、`/versions/:version`）记录三张表行数合计；`/versions` 版本清单调用不记 `rowCount`（版本个数不是数据行——曾混记致「行数 1」被读成只取到一行），前端按 path 尾缀区分「内容」列=版本列表 / 提取数据，版本列表行数显示「—」。**文案收口（2026-12-01 用户「调用 unslop 优化，尤其解释性内容」）**：汇总表头改「表 / 指标 / 未完备」；组织结构树占位只留「待接入」（删「指标：…。确认后在此生成」句）；指标表弹窗副题只留来源文件名；「复制对接信息」缺 AppSecret 时不写该行、复制后 toast 告知经办人「已复制，未含 AppSecret」；补录保存失败与自动发布失败通知一律走 `userFacingMessage` / `userFacingReason`（原始报错只进日志）；后端异常文案不带句号。
- **接口补充**：`GET /api/sasac/access-stats`（admin）；`GET /api/sasac/access-logs?status=success|rejected|missed`（admin，`status` 非法值按全部处理）；访问日志 `ip` 入库前与读取时去掉 IPv4 映射前缀（`::ffff:1.2.3.4 → 1.2.3.4`）。
- 弹窗内仍不写解释性文字（仅标签、计数、按钮）。

## 13. 补录值持久化 + 自动发布（2026-12-01 用户裁定「可以自动推送吗…每归档一个项目则自动推送一次」「改写的值必须保存而不是舍弃」）

拉取模式不变（对方随时来取）；「推送」在本节指自动发布新版本。

- **补录值持久化**：提取弹窗里改写的单元格按行保存到 `sasac_row_overrides`（`table` ∈ projects/suppliers、`rowKey`=提取行 id、`values`={字段: 值}），`PUT /api/sasac/overrides/:table/:rowKey`（admin）按行合并；空串/null = 撤销该格补录（回到系统值），整行无剩余补录即删行；只接受表内列的字符串/数值（trim）。`ProcurementsService.sasacExtract` 提取时经 `applyRowOverrides` 合并——手动发布、归档自动发布、每日定时发布同源。前端改写即存（同一行 600ms 合并一次；关闭弹窗时冲刷未落盘改动；失败 toast），底栏「已补录 N 条」。
- **自动发布**：`SasacService.autoPublish(trigger, detail)` = 全量提取（已含补录值）→ 发布全部公司范围新版本，`confirmIncomplete=true`（未完备照常发布，裁定 A），操作人 `系统`，版本落 `trigger`（ARCHIVE / SCHEDULED）与 `triggerDetail`（归档项目名）。永不抛出：失败 `error` 日志 + 站内通知全体 admin（`SASAC_AUTO_PUBLISH_FAILED`，链接 `/procurements`）；成功不打扰。**2026-12-02 起两口径一致**（§15）：一次触发全量提取只跑一次，国资委、水利厅顺序各发一版，返回 `Record<SasacProfile, 结果 | null>`。
  - 归档触发：`ProjectManagementService.completeProject` 归档事务提交后 fire-and-forget 调用（`@Optional()` 注入 `SasacService`，不阻塞归档响应）。
  - 定时兜底：`@Cron('0 2 * * *', { timeZone: 'Asia/Shanghai' })` 每日 02:00。
- **快照补充列**：`trigger`（默认 MANUAL）、`triggerDetail`；迁移 `20261201100000_sasac_overrides_auto_publish`。
- **界面**：发布窗「最近发布」行带发布方式（手动发布 / 归档自动发布 · 项目归档：xxx / 每日定时发布）；对接信息步骤增「发布记录」（时间 / 方式 / 发布人 / 未完备，最近 10 版，`GET /api/sasac/publish/versions`；**不显示版本号**——2026-12-01 用户裁定「不要用版本 vx 来表示，这样会累积很大的数字」：版本随归档/每日自动发布单调递增，记录以时间为标识，`version` 只作主键与对外接口字段）。手动发布入口保留。

### 13.1 稳健性加固（2026-12-01，用户「确保稳健」）

- **补录值按列类型校验**（`saveOverride`）：数值列=有限非负数（数字串转数值）、日期列=`YYYY-MM-DD`、字符串列 ≤ 1000 字符；不合规 400 `SASAC_INVALID_VALUE`，不落库——补录值会随自动发布发出去，脏值不能进快照。
- **无变化不重复发版**：`prepare()` 计算三张表内容指纹（sanitizeRow 键序固定 → sha256 确定性），快照落 `contentHash`（迁移 `20261201110000_sasac_snapshot_content_hash`）。`autoPublish` 带 `skipUnchanged`：指纹与范围内最新版本相同 → 不建新版（返回 `skipped=true`）；手动发布恒发。归档不改表格内容、每日定时空转时不再堆同内容版本。存量快照无指纹 → 首次自动发布照发，之后生效。
- **空库不发**：库内无项目且无供应商 → 自动发布跳过（warn 日志），不向对方发空数据。
- **自动发布串行化**：进程内 promise 链排队——归档与定时撞车、短时间连续归档多个项目时依次执行，不并发跑多次全量提取；版本号唯一冲突仍由 `publish()` 的 P2002 单次重试兜底。多实例部署下每日定时会在每个实例各触发一次（与仓库既有 cron 同特性，无分布式锁）。
- **重新提取前冲刷补录**：弹窗 600ms 防抖窗内未落盘的改动，点「重新提取」前立刻写完并等待返回，避免提取回旧值、用户刚改的内容看着像丢了；关闭弹窗时同样冲刷（不等待）。
- 通知类型 `SASAC_AUTO_PUBLISH_FAILED` 在消解覆盖守护中按 PERSONAL 出口声明（管理员去采购台账手动发布或排障，本人办结即收口）。

## 14. 双口径：国资委 / 水利厅（2026-12-01 用户裁定「按照现在的格式，做成两个部分，分别满足各自要求的字段内容和格式」）

「国资监管数据对接」弹窗顶部切换 **国资委 ｜ 水利厅**，两边的检查 / 补录即存 / 发布 / 发布记录机制共用，表格与格式各自独立。

### 14.1 水利厅口径（《水利厅_采购指标指标采集说明_2026-11-25》+ 指标维度表）

- 三张表（都挂在 27 位采购项目编号下）：采购项目基础信息 15 项 / 采购项目过程信息 15 项 / 采购供应商 10 项。列定义单一实现 `sasac-profiles.ts`（前端镜像 `lib/sasac-publish.ts` `SHUILI_TABLE_DEFS`，改一处须同步）。
- **行内存中文值，代码转换只在导出/发布时**（`toExportValue`）：类别 M01–M03、方式 M01–M06、发布形式 M01/M02、阶段 1–10/-1/-2；「是否」类按设置切 **Y/N（默认，维度代码表）或 是/否（说明文字）**——对方两处不一致，设置项可切。
- **必填按阶段**（过程信息 `RequiredRule`）：采购日期 阶段 3–10/-1/-2；文件发售期是否满足 6–10；候选人公示期是否满足、中标日期、中标/投标供应商代码、合同编码 10；中标金额 8–10；详情类在「否」时必填（说明文字写「为"是"时必填」，按常理实现，口径待对方确认）。
- 数据来源：在国资委提取结果之上重组（`SasacShuiliExtractService.extract`）——27 位编号 = 集团编码后 10 位 + 采购单位代码后 10 位 + 类别代码 + 4 位流水（按登记顺序分配、稳定不复用，表 `sasac_shuili_project_codes`）；阶段 = 第一个未完成步骤（归档→招标完成、终止→终止招标、流标→流标）；阶段产生时间 = 上一完成步骤时间；是否未闭环按采集说明的工作日规则自动判定；采购人联系电话取联系人（创建人/需求人）账号手机号（§16，2026-12-04 B 口径）；投标供应商 = 最新轮唱标记录 / 投递报价 / 轮次参与名单（金额取唱标记录→解密报价，统一万元），直接采购等无投标记录的至少挂中标供应商、金额留空待补录；数据日期 = 当月最后一天。
- 存量归一：台账 `续约` / `直接委托` → 直接采购；采购类别列存量多为方式名——按项目名推断 工程 / 服务，货物不猜（判格式不符待补录）。
- 设置（`sasac_profile_settings` 单行 default）：所属集团名称 / 编码（默认四川省水利发展集团有限公司 / 91510000MA68PD9A66，取自 2026-08-31 全级次企业名单；编码按统一社会信用代码理解，27 位编号取后 10 位）。
- **对外接口两个口径各自独立（2026-12-01 用户裁定「水利厅的和国资委的应该做成不同的接口，不能混用」，推翻早前「同一套接口 + ?profile= 查询参数」设计）**：国资委 `GET /api/sasac/open/v1/*`，水利厅 `GET /api/sasac/open/shuili/v1/*`（extract / versions / versions/{version} 三端点同构）；控制器抽象基类 `SasacOpenRoutes` + 两个显式构造子类（Nest DI 需显式 constructor，缺则 500）；guard 以 `profileOfPath(/\/sasac\/open\/shuili(\/|$)/)` 判口径。**凭证按口径各一套**（`(profile, appKey)` 唯一，一方的钥匙打不开另一方，e2e 有断言）；访问日志带 `profile` 分口径统计；`GET /sasac/config` 返回 `{ baseUrl, shuiliBaseUrl }`；管理端 credential / access-logs / access-stats 带 `?profile=`。水利厅响应 `{ version, publishedAt, shuiliProjects, shuiliProcess, shuiliSuppliers }` 代码化报送值，版本序列独立。水利厅实际以接口还是模板报送仍待对方确认，导出 Excel（sheet=资源名称、表头=指标名称、代码已转换）保留。水利厅设置（集团名称 / 编码 / 是否格式）不设工具栏按钮（用户裁定删除），并入「对接信息」步骤。迁移 `20261201140000_sasac_profile_split_open`（credential 唯一键改复合、日志加 profile+索引）。

### 14.2 接口与数据

- `GET /api/sasac/extract?profile=SASAC|SHUILI&companyId=`（admin；取代 `/procurements/sasac-extract`）；`POST /sasac/publish/check`、`POST /sasac/publish` 的 body 带 `profile` 与 `shuiliProjects/shuiliProcess/shuiliSuppliers`；`GET /sasac/publish/latest|versions?profile=`；`GET/PUT /sasac/profile/settings`；`PUT /sasac/overrides/:table/:rowKey` 的表名含水利厅三张表。
- 快照增 `profile`（默认 SASAC）与 `payload Json?`；唯一键改 `(profile, scopeKey, version)`；迁移 `20261201120000_sasac_profile_shuili`、`20261201130000_sasac_snapshot_payload`。对外拉取接口分口径两套（见 14.1 末条）；自动发布（归档 / 定时）原只针对 SASAC，2026-12-02 改为两口径一致（见 §15）。
- 补录校验扩展到 code（须可映射的中文值）/ yesno（须 是/否）列。

## 15. 发布范围收口：弹窗固定全部公司（2026-12-02 用户裁定「一起改」）

- **生产实录**：台账页公司选择器选着某家公司时点「发送监管平台 → 发布」，版本落成公司范围（`scopeKey=公司`）；对接信息顶部「最近发布」按同一范围查、有值，而对方不带 `?companyId=` 的缺省拉取与「发布记录」只看「全部公司」范围——`/versions` 回 `{"versions":[]}`、`/extract` 404 `SASAC_NOT_PUBLISHED`，界面与对外接口对不上。
- **裁定**：国资委与水利厅两口径的提取弹窗**数据范围固定全部公司**，不再跟随台账页公司选择器——与归档/每日自动发布、对接信息「发布记录」、对方缺省拉取四处同口径，手动发布从此不再产生公司范围版本。`SasacExtractModal` / `SasacPublishDialog` / `SasacIntegrationPanel` 去掉 `companyId` 属性（`fetchSasacExtract(undefined, profile)`、`fetchSasacLatest(undefined, profile)`），台账页挂载处不再传 `companyId`。
- **接口层不变**：`GET /api/sasac/extract|publish/latest|publish/versions?companyId=` 与对外 `?companyId=` 参数照旧可用（§9 口径：缺省全部公司、不合并各公司范围），`SasacPublishScope.companyId?` 保留在客户端类型里；只是界面不再设置它。存量公司范围版本不迁移、不出现在「发布记录」里，对方带 `?companyId=` 仍能取到。
- **自动发布两口径一致（同日裁定「归档、每日定时也需要针对水利厅，除内容和接口不同，其他保持一致」，推翻 14.2「自动发布只针对 SASAC」）**：`autoPublish` 一次触发里全量提取只跑一次（水利厅在国资委提取结果之上重组），按 `SASAC → SHUILI` 顺序各发布全部公司范围新版本，各自 `skipUnchanged`（内容指纹按口径独立）、各自落 `trigger/triggerDetail`、操作人「系统」；返回 `Record<SasacProfile, { version, incompleteCount, skipped } | null>`。空库两口径都不发；水利厅三张表皆空只跳过水利厅。一口径落库失败不拖累另一口径——提取阶段失败两口径同因，合并一条通知（标题「国资监管自动发布失败（国资委、水利厅）」）；单口径失败只通知该口径（标题带口径名）。串行化不变（一次触发的两口径在同一链节内顺序完成）。
- 生产环境变量（`.env.example` 117–122 行已列）：`SASAC_OPEN_BASE_URL=https://ssyc.scsfjt.com/api/sasac/open/v1`（未设则发布窗显示相对路径 `/api/sasac/open/v1`，2026-12-02 生产实录）；`SASAC_OPEN_IP_ALLOWLIST`、`SASAC_INTERFACE_DOC_PATH` 可选。同源 `/api/` 的 404 到外网会被边缘层换成 HTML 页（接口 JSON 错误体到不了对方），已提请网络组关闭 `/api/` 的自定义错误页。

## 16. 水利厅「采购人联系电话」改取联系人账号手机号（2026-12-04 用户裁定 B 口径）

- **问题**：该列原先按采购单位名称取公司信息管理维护值（`Company.purchaserPhone`）——但那是 2026-10-10 条目化前的旧公司级列，页面已不再维护（类型标 `@deprecated`），全库 66 家公司恒空；联系人（创建人/需求人）账号上的手机号提取又从不读。用户核对「采购中心领导 02 已有电话号码」而列恒空，即此断链。
- **裁定**：两个接法（A=公司默认采购人条目电话；B=联系人账号手机号）中用户选 **B**——联系电话跟随「采购联系人」同一人：联系人=创建人 → 取其 `User.phone`（国密密文，提取时解封）；无创建人（联系人=关联 PMI 需求提出人姓名）→ 按姓名回查账号手机号（重名取先有号码的）。
- **实现**：基础提取（`ProcurementsService.sasacExtract`）两处 `createdBy` select 补 `phone`，行上新增 `contactPhone`；水利厅重组（`sasac-shuili.extract.ts`）`purchaserPhone = row.contactPhone`，删去公司查询。解封失败留空 + warn（不阻断提取——`autoPublish` 每日 02:00 无人值守）；加密铺开前的存量明文直通。弹窗补录（`sasac_row_overrides` 的 `purchaserPhone` 格）仍可覆盖系统值。
