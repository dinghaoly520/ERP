# P4b / P7b · 供应商相关术语巡查明细（工作台供应商文件与移动端供应商详情弹层）

- **范围**：P4b——`apps/web/src/app/(main)/supplier/`（四个页面）、`apps/web/src/components/supplier/`、`apps/web/src/components/projects/supplier-extract-modal.tsx`、`apps/web/src/lib/supplier-*.ts`、`apps/web/src/lib/excel-export.ts`、`apps/web/src/lib/change-value-summary.ts`（含测试）、`apps/web/src/lib/convert-review-detail.test.ts`；P7b——`apps/mobile-portal/src/components/m/supplier-detail-sheet.tsx`。路径均相对 `water-erp/`。
- **判定依据**：《术语基线-平台口径与法规用语对照表》（2026-12-14 更新版，下称「基线」）；task-9、task-12 任务书；P4 明细「需对方处理」第 5–7 条；终审统一修 #9 交接（供应商域 23 处半角省略号）；《裁定落地》明细「需对方处理」里点名的三处工作台供应商文件。
- **经过**：2026-12-14 首次开工只做到读件、记基线与扫描，被用量上限打断，**没有落过任何改动**。2026-12-16 续做，先只读核对——范围内 18 个带未提交改动的文件与两天前是同一批、同一组增删行数，暂存区为空，差异里没有本片任何目标词，确认没有需要接着做的半成品；HEAD 已前进到 `154063dcb`（P2 干净部分、「企业简介不少于 50 字」已提交），重记基线后从头做。第一轮交回后主会话采纳了 P7b 的建议，同日追加做落地（共享包加投递状态标签表、两个出字面引用、范围外一行）。
- **基线（S1，12-16 09:26）**：`pnpm --filter web test` 515 项——通过 506、失败 5、跳过 4；`pnpm --filter mobile-portal test` 35 项全过；`pnpm --filter @water-erp/shared test` 90 项全过（追加落地前记）。5 条红的来历见第四节。
- **改动合计**：16 个源码与测试文件（另新建本明细），第一轮 46 行、追加一轮 24 行；除共享包新增的一张标签表、一行 import、两行行内豁免注释和一份新建的用例之外，全部是字符串字面量与 JSX 文本里的替换；没有动逻辑、没有改任何字段名。**不提交**。其中 7 个文件带另一会话的在制改动，不并入本次提交；另 9 个是干净文件（含一份新建的用例），可正常提交（判法见下一节）。
- **待裁定** 3 条（主会话已记进台账，先不动）。

## 在制改动避让

动手前（2026-12-16 09:25）对范围内 38 个文件逐个看 `stat -f '%Sm'`：最近一次写入都在 2026-12-11 11:08 之前（最晚的一批是对方 12-11 10:59–11:08 写的），距今四天以上，**没有 30 分钟内仍在写的文件，无需跳过**。追加一轮要动的五个文件在动手前（09:47）又看了一遍：只有工作台评价弹窗是 09:35 我自己写过的，其余都是四天以上。

带对方在制改动（`git status` 为 `M`）的 18 个文件：`app/(main)/supplier/` 下 `[id]/page.tsx`、`dashboard/page.tsx`、`repository/page.tsx`、`selection/page.tsx`；`components/projects/supplier-extract-modal.tsx`；`components/supplier/` 下 `approval-change-history.tsx`、`compare-panel.tsx`、`registration-material-sections.tsx`、`review-center-modal.tsx`；`lib/` 下 `change-value-summary.ts`、`change-value-summary.test.ts`、`convert-review-detail.test.ts`、`excel-export.ts`、`supplier-field-vocabulary.test.ts`、`supplier-review-credit.test.ts`、`supplier-review-perf-display.test.ts`、`supplier-selection-headcount.test.ts`；以及移动端 `supplier-detail-sheet.tsx`。

对方改的是资料字段叫法（「公司体制类型→企业类型」「法人姓名→法定代表人」「主体业绩→项目业绩」等），全在资料字段行上。本片动手前先 `git diff` 把对方的改动行找出来，自己的行一律避开。**本片动了其中 7 个**：

| 文件 | 对方在制改动行 | 本片改动行 | 最近距离 |
|---|---|---|---|
| `app/(main)/supplier/[id]/page.tsx` | 587–588、673–674、682–683、698、750–753、760、806、815 | 1171、1173、1225、1243、1278、1332、1343–1344、1359、1390、1396、1416、1421、1437 | 356 行 |
| `app/(main)/supplier/repository/page.tsx` | 307、310、640 | 717、721、735、739 | 77 行 |
| `app/(main)/supplier/selection/page.tsx` | 211、1535、2189、3889–3892、3907、3910 | 53、60、1024、1582、1877、1986、2552、3327、3489、4019、4045、4205 | 47 行 |
| `components/projects/supplier-extract-modal.tsx` | 77 | 81、100 | 4 行——相邻的两个列表项，中间 78–80 三行未动 |
| `components/supplier/approval-change-history.tsx` | 261–270、278、331、334 | 120、124 | 137 行 |
| `components/supplier/review-center-modal.tsx` | 800–801 | 753、757 | 43 行 |
| `apps/mobile-portal/src/components/m/supplier-detail-sheet.tsx`（追加一轮） | 26、186、200、251、266（本片在第 5 行加 import 后整体后移一行） | 5（新增一行 import）、322（原 321，只改显示） | 22 行 |

另外 11 个在制文件本片没碰（`dashboard/page.tsx`、`compare-panel.tsx`、`registration-material-sections.tsx`、`lib/change-value-summary.ts`、`lib/excel-export.ts`、`supplier-field-vocabulary.test.ts`、`supplier-review-credit.test.ts`、`supplier-review-perf-display.test.ts`、`supplier-selection-headcount.test.ts`、`change-value-summary.test.ts`、`convert-review-detail.test.ts`）——逐族扫描没有要改的术语，或只有对方的字段叫法。

避让做法：

1. 第一轮**只改字符串字面量与 JSX 文本**，不加 import、不动逻辑。选取页现有的共享包 import 里没有 `tenderDocumentLabel`，需要它的那一行因此没改（待裁定第 3 条）。
2. **字段名一个没改**。两组 vocabulary 测试守着的叫法是对方那条线的在制工作。本片唯一碰到「字段」的是选取页业绩里的「业主」，改成对方已经定下的同一叫法「客户」（对方测试里 CANONICAL 有 `>客户：{p.clientName}`、GONE 有 `>业主：`）。
3. **动手前留了快照**：第一轮把范围内 38 个文件、追加一轮把要动的 5 个文件原样复制到 `/tmp/term-sweep/p4b-before/`、`p4b-before2/`，收尾逐文件比对——差异只有本片的行，对方的在制行一行未动；字符串替换没有碰到任何展开运算符。
4. 移动端弹层动手前后各留了一份 `git diff`：对方的 10 行增删（5 个 hunk）逐字未动，本片只多一行 import、改一行显示。
5. 「带在制改动／干净」按「动手前的文件内容与 HEAD 版本是否相同」判定，不是凭印象。

## 一、已改清单

### 1. 供应商回执口径（2026-12-14 裁定：「婉拒」「无法参加」不再使用）

供应商门户回执页（`125d15709`）和共享包通知标签 `供应商连续拒绝预警` 已先行改成「确认参加／拒绝参加」；工作台这几个文件是《裁定落地》点名留给本片的。

| 文件 | 原文 | 改后 | 依据 |
|---|---|---|---|
| `app/(main)/supplier/[id]/page.tsx`（在制） | 「连续婉拒预警（N 次）」 | 「连续拒绝预警（N 次）」 | 2026-12-14 裁定；与专家详情页同一句（P4、裁定落地已改）、与共享包通知标签一致 |
| 同上 | 「（阈值 3 次，含婉拒/超时弃权/代婉拒）」 | 「（阈值 3 次，含拒绝/超时弃权/代拒绝）」 | 同上，逐词对应裁定落地对专家详情页的改法 |
| 同上 | 回执状态映射 3 处「无法参加」（逐条回执的状态徽章、代变更行的「（原…）」、轨迹里的状态流转） | 「拒绝参加」 | 同上；与供应商门户回执页的状态「已拒绝参加」、按钮「拒绝参加」一致 |
| `app/(main)/supplier/selection/page.tsx`（在制） | 「无法参加」3 处（代变更行的「（原…）」、回执轨迹的状态映射、代回应弹窗的目标状态） | 「拒绝参加」 | 同上 |
| `components/projects/supplier-extract-modal.tsx`（在制） | 「供应商点击链接即可确认参加或无法参加」 | 「供应商点击链接即可确认参加或拒绝参加」 | 同上 |
| `components/projects/bid-confirm-panel.tsx`（干净；范围外，主会话追加） | 供应商表「回执情况」列的状态「无法参加」 | 「拒绝」——同一行的体例是「参加」「未回执」两字，这里是行内三目不是映射表 | 基线 3.4（邀请状态统一「拒绝」）；《裁定落地》原本写「留待 P2/P4b 核定」 |

### 2. 角色名（基线 3.5：管理员、领导、员工；界面不写 leader／staff／admin）

| 文件 | 原文 | 改后 | 依据 |
|---|---|---|---|
| `app/(main)/supplier/[id]/page.tsx`（在制） | 「系统已同步通知 leader 与 staff。」 | 「系统已同步通知领导与员工。」 | 基线 3.5；P4「需对方处理」第 5 条，专家详情页同一句已改 |
| 同上 | 「复审（leader）」「终审（admin）」 | 「复审（领导）」「终审（管理员）」 | 基线 3.5 |
| `components/supplier/review-center-modal.tsx`、`approval-change-history.tsx`（均在制，两处镜像） | 悬浮提示「归属公司无在编 leader，平台 admin 代复审」 | 「归属公司无在编领导，平台管理员代复审」 | 基线 3.5；与同文件已有的「由您（同公司的领导）代为初审」「平台管理员代为审批」一致 |
| 同上 | 「归属公司无在编 staff，同公司 leader 代初审」「归属公司无在编办公账号，平台 admin 代初审」 | 「归属公司无在编员工，同公司领导代初审」「归属公司无在编办公账号，平台管理员代初审」 | 同上 |

两处「代复审」行各加了一条行内 `copy-lint-allow`（徽标是两个字的紧凑标签，完整说明放悬浮提示）。这两行原来就在文案巡检基线里，本片改了行上的文字，基线的旧登记对不上、被当成新增；基线只减不增，所以照闸的指引在行内写豁免并附理由，基线文件没动。

### 3. 拟参与（基线 3.4：只留「拟参与／取消参与／已确认参与」）

| 文件 | 原文 | 改后 | 依据 |
|---|---|---|---|
| `app/(main)/supplier/selection/page.tsx`（在制） | 步骤说明 2 处「跟踪候选供应商确认参与意向」 | 「跟踪候选供应商确认参加」 | 基线 3.4（不再使用「确认参与意向」）；P4「需对方处理」第 6 条。取「确认参加」而不是 P4 建议的「确认参与」：这一页是邀请回执流程，回执动作词是「确认参加」、本页状态徽章是「已确认参加」，与供应商门户回执页一致；「已确认参与」是公开项目拟参与的状态名（P3、P4 用在公告参与统计上），两个流程两个动词 |
| `components/supplier/participation-tab.tsx`（干净） | 轨道标签「公开意向」 | 「拟参与」 | 基线 3.4（不再使用「投标意向」一类的「意向」） |
| 同上 | 「参与意向记录」「暂无公开项目参与意向」 | 「拟参与记录」「暂无公开项目拟参与记录」 | 同上 |
| 同上 | 「确认于 {时间}」 | 「确认参与于 {时间}」 | 与 P4 对公告参与统计同一份数据的改法（「意向确认于」→「确认参与于」）一致 |

### 4. 主体词（基线 3.1）

| 文件 | 原文 | 改后 | 依据 |
|---|---|---|---|
| `app/(main)/supplier/selection/page.tsx`（在制） | 送给模型的项目上下文键「投标单位」 | 「参与的供应商」 | 基线 3.1（不再使用「投标单位」）；这个字段全库的标签就是「参与的供应商」（台账页、历史导入向导、接口的提取提示） |
| 同上 | 供应商档案业绩里 2 处「业主：」「· 业主」 | 「客户：」「· 客户」 | 基线 3.1（不再使用「业主」）；与对方在制的同一字段叫法「客户名称」「客户」对齐 |

### 5. 门户名与文件通称（基线 3.6、第 2 节）

| 文件 | 原文 | 改后 | 依据 |
|---|---|---|---|
| `app/(main)/supplier/selection/page.tsx`（在制） | toast「谈判配置已下发，供应商可在供应商端查看」 | 「…可在供应商门户查看」 | 基线 3.6 门户规范名 |
| `components/projects/supplier-extract-modal.tsx`（在制） | 「采购端实时查看回执看板」 | 「采购管理工作台可实时查看回执看板」 | 同上 |
| `components/supplier/supplier-evaluation-dialog.tsx`（干净） | 维度提示「资质材料、投标文件的完整与规范程度」 | 「资质材料、投递文件的完整与规范程度」 | 基线 3.3（界面不再出现「投标文件」）、第 2 节通称——评价弹窗是供应商级的，拿不到采购方式 |

### 6. 半角省略号「...」→「…」（基线 §6；终审统一修 #9 交接的 23 处）

| 文件 | 处数 | 内容 |
|---|---|---|
| `app/(main)/supplier/[id]/page.tsx`（在制） | 10 | 「终审意见（可选）」「同意缘由（…必填，后级据此复核）」「退回补正原因（供供应商修改）」「不通过原因」四个占位，「处理中」3 处，「请填写拒绝原因」「请填写原因」两个占位，「保存中」 |
| `app/(main)/supplier/repository/page.tsx`（在制） | 4 | 「处理中」2 处，「请填写原因」占位 2 处 |
| `app/(main)/supplier/selection/page.tsx`（在制） | 3 | 搜索框占位「搜索供应商名称、标签或经营范围」3 处 |
| `components/projects/supplier-extract-modal.tsx`（在制） | 1 | 「加载供应商邀请配置」 |
| `components/supplier/supplier-evaluation-dialog.tsx`（干净） | 2 | 「提交中」2 处 |
| `components/supplier/selection-history-dialog.tsx`、`supplier-audit-log-modal.tsx`、`timeline.tsx`（均干净） | 各 1 | 「正在加载历史记录」「加载中」「加载生命周期」 |

用一个小脚本把范围内每个 `...` 按「前面是不是 `(` `[` `,` `=` `:` `{`」分成展开运算符与文案两类，文案类共 24 处，其中 1 处是代码注释（选取页 L324「0/1/2...=第N轮」）不改，其余 23 处与交接的数一致；改后复扫只剩那条注释。移动端弹层里的 `...` 只有展开运算符。

### 7. 投递状态出字（P7b 必做；2026-12-16 主会话采纳建议后追加）

必做项「投递」下面的值「已提交」是接口原样透出的库里的值（来历见第三节）。做法：**库里的值不动，界面经共享包的标签表出字，判断仍比原值。**

| 文件 | 原文／现状 | 改后 | 依据 |
|---|---|---|---|
| `packages/shared/src/constants.ts`（干净） | 没有这张表 | 新增 `BID_SUBMIT_STATUS_LABEL`，紧跟 `DECRYPT_LABEL`：`待提交→未投递`、`已提交→已投递`、`已撤回→已撤回`；注释写明键是库里的原值、只用于显示、判断别拿标签去比 | 基线 3.4（递交→投递）、3.5（共享包是标签单源） |
| `packages/shared/src/__tests__/label-tables.test.ts`（干净） | — | 新增一条用例，`deepEqual` 整表钉死 | 主会话要求；`index.ts` 的 `export *` 自动带出，没改 `index.ts` |
| `apps/web/src/components/supplier/supplier-evaluation-dialog.tsx`（干净） | 「关联项目」下拉里 `{p.submitStatus}` 原样透出库值 | `{BID_SUBMIT_STATUS_LABEL[p.submitStatus] ?? p.submitStatus}`；现有 import 里加这一个名字 | 同上 |
| `apps/mobile-portal/src/components/m/supplier-detail-sheet.tsx`（在制） | 「投递」下面的值 `{b.submitStatus \|\| "—"}` | `{BID_SUBMIT_STATUS_LABEL[b.submitStatus] \|\| b.submitStatus \|\| "—"}`；新增一行 import；判色的 `b.submitStatus === "已提交"` 不动 | 任务必做 |
| `apps/web/src/lib/bid-submit-status-label.test.ts`（新建） | — | 读源码守着两个出字面：出字走标签表并回落原值；移动端判色仍比原值「已提交」、不得拿标签「已投递」去比、不得再原样透出 | **本片自加，简报没要求**。照 `winning-bid-keyinfo-label.test.ts` 跨门户读源码的现成写法；对动手前快照里的旧版本实测同一组断言不成立 |

## 二、待裁定

| # | 位置 | 现状 | 建议 | 为什么没改 |
|---|---|---|---|---|
| 1 | `app/(main)/supplier/selection/page.tsx` 里供应商回执「已拒绝」的状态名：状态徽章「已放弃」（L1850、L3511、L4183、L4201）、统计句「N 家放弃」（L1771、L3070）、「N 已放弃」（L3108、L3760） | 动作词本片已统一成「拒绝参加」，同一页的状态名仍是「已放弃」；供应商门户回执页同一状态显示「已拒绝参加」 | 统一成「已拒绝参加」或「已拒绝」，与供应商门户一致 | 不在「婉拒／无法参加」的交接清单里；而且「已拒绝」在接口里含**超时未回执被自动弃权**的行（页面上另有「超时自动弃权」标注），叫「已拒绝」对这部分并不准确。要不要区分，请业务定；改了要动 9 处 |
| 2 | 「工作人员代回应」「工作人员代变更」（选取页 L1883–1884、L1949、L1971、L1983、L1985、L4180；详情页 L1252、L1276、L1285）与 `components/supplier/timeline.tsx:61` 的「经办人」 | 同一个角色两种叫法；接口通知正文也写「工作人员」 | 要统一的话，工作台两页、时间线组件、接口通知同批改成「经办人」 | 基线 3.5 不再使用的是角色名单里的「工作人员」；这里是泛指内部经办人的普通名词，代回应的可能是管理员或领导，改成「员工」反而不准。单改工作台会和接口通知分叉 |
| 3 | `app/(main)/supplier/selection/page.tsx:1135` 送给模型的分节标题「--- 采购文件阶段（招标文件/采购公告）---」 | 跨方式的项目都用这一句；括号里并列该阶段可能出现的文件，对非招标项目没有「招标文件」 | 经 `tenderDocumentLabel(project.procurementMethod)` 取词（招标→「招标文件」，其余→「采购文件」），或改成不含方式词的写法 | 「招标文件」在招标方式下是正确叫法，这里是并列列举、不算误用，影响也只是给模型的上下文；选取页带对方在制改动，现有 import 没有这个函数。低优先，由主会话定 |

## 三、没改的及原因

### 投递状态：前端已出字，接口侧一处交接

- **取值核实**：`BidSupplier.submitStatus` 是 text 列，schema 默认值「待提交」。产品代码只写三个值——建行默认「待提交」（`bid.service.ts:806` 及两个演示脚本）、投递成功写「已提交」（`supplier-portal.service.ts:3096、3106`）、撤回写「已撤回」（`:4116`）；其余全是 `where` 里的读取。迁移与回填脚本没有写过别的值。开发库现有 3 行，全是「待提交」。
- **第四个字符串只在 e2e 夹具里**：`apps/api/test/bid-v3.e2e-spec.ts:139、320、489` 和 `bid.e2e-spec.ts:222` 由用例直接插库 `submitStatus: '未递交'`，不走产品代码；单测 mock 里还有 `submitted`、`ok`、`未提交`（纯内存对象）。**没有登记进标签表**——那是一张产品值的表，把夹具字符串登记进去等于认可它；两个出字面对没登记的值回落原值，不会出错。建议 P11b 把这四处夹具改成「待提交」：它们在所有比较里等价（都不等于「已提交」、不等于「已撤回」），行为不变。
- **接口侧同一处已由并行的 P11b 实施者改齐**：`apps/api/src/supplier/supplier.service.ts` 原来把「已提交」手工映射成第三个说法「已投标」，09:51 已在工作区改成引用 `BID_SUBMIT_STATUS_LABEL`（L5 引入、L4302 出字，「待提交」不带后缀的判断仍比原值），并补了一条 spec（`supplier.timeline-actor.spec.ts`）。未提交。本片没碰接口文件。
- **因此共享包这次改动是接口那次改动的前提**：接口的工作区从 `@water-erp/shared` 引入这个新导出，共享包的 `constants.ts` 必须不晚于它一起落，各环境先 `pnpm --filter @water-erp/shared build`，否则接口编译不过。
- **接口侧仍原样出字的两处（不在本片范围，提请主会话分派）**：`apps/api/src/bid/bid.service.ts:6173–6174` 的 CSV 导出——「投标人名单」的表头写「提交状态」、值是原值（待提交／已提交／已撤回），应改表头「投递状态」并经这张表出字；`apps/api/src/ai/supplier-portrait-analysis.service.ts:133` 给画像模型的「投标状态」也是原值。
- **部署提醒**：共享包改了，拉取后先 `pnpm --filter @water-erp/shared build`，否则两个门户编译不过（新导出不在旧 dist 里）；台账「部署事项」已有同款提醒。`listEvaluationProjects`（`supplier.service.ts:3621–3661`）原样透出库值不用改，前端自己出字。
- **基线文档**：§3.5「枚举与标签」可以补一行「投递状态｜未投递、已投递、已撤回｜共享包 `BID_SUBMIT_STATUS_LABEL`（键＝库里的原值）」。改口径先改表是约定，这张表是新登记；本片没改基线文档，请主会话补。

### 需对方处理

**接口（P11b）——另一会话正在并行做。本片第一轮收尾时（12-16 09:44）只读复核工作区：回执口径的接口侧已经改齐，尚未提交。**

- 已对齐：`apps/api/src/supplier/supplier.service.ts:4255`（`rsvpStatusCn`）「无法参加」→「拒绝参加」；`rsvp.service.ts:604–605` 连拒预警通知的标题「供应商连续拒绝预警」、正文「含拒绝/超时弃权/代拒绝」；`:637`「确认参加 → 拒绝参加」；`participation-report-pdf.service.ts:225` 的同一映射（写的是「已拒绝」）。`rsvp.service.spec.ts` 的断言同步了。
- 所以工作台这几处与接口现在的用词逐字一致，不会出现通知与页面对不上。`rsvp.service.ts` 里剩下的「婉拒」都在代码注释（L525、L535、L571–572、L582、L681），不对用户显示。
- 接口侧仍然开着的：上面说的四处 e2e 夹具，以及 CSV 导出、画像提示词两处原值出字（见上一小节）。`supplier.service.ts` 的「已投标」已由 P11b 实施者改成引用共享包标签表。

**主会话：**

- `scripts/copy-lint-baseline.txt` 有 2 条登记已失效（两处「代复审」行，本片改了行上的文字并加了行内豁免），可以 `bash scripts/copy-lint.sh --prune-baseline`。本片没动基线文件。
- 总台账里 P4b、P7b 两行仍是「押后」，状态待更新。
- 基线 §3.5 补一行（见上）。

### 本片内没改的

- **资料字段的叫法**：全部不动（对方在制，两组 vocabulary 测试守着）。
- **P4 交接第 7 条、任务书必做第 10 条（`components/supplier/` 下的「中标供应商」「成交供应商」→「中标人」）**：本片用扫描器和普通 grep 各查一遍，范围内零命中；`git log -S` 查这些目录的历史，也从没出现过「中标供应商」。这一条在本范围没有落点。工作台里剩下的「成交供应商」在公告字段表（非招标三类公告，2026-12-14 裁定 #14 维持）、国资监管指标名、合同与直接采购备案表等处，不属本片。
- **评价弹窗的维度名和半角括号「资料完整性(20%)」等 5 个**：前后端按字符串匹配的契约——接口 `supplier-evaluation-analysis.service.ts:162、227、243` 原样返回这个名字，前端靠 `dm.label === d.dimension` 对上才自动填分，另有两处 `replace(/\(\d+%\)/, '')` 靠这对括号去掉权重。一个字都不能动。
- **「工作人员代回应」等**：见待裁定第 2 条。
- **「已放弃」，以及同页并存的「待确认」与「待回执」**：「已放弃」见待裁定第 1 条；「待确认／待回执」是同一页原有的两种叫法（统计句用前者，轨迹和代回应弹窗用后者），不在词族里，可随手统一成「待回执」，本片没动。
- **2026-10-27 固定语句**（选取页 L1250、L1292、L1312 的「确认是否参加本次采购邀请，若超时则视为自动放弃」）：基线第 5 节明列不改。
- **「留痕」各处、「智能推荐成功后自动保存选取历史」**：对用户的可追溯承诺和结果告知，不是刷新节拍一类实现机制叙述，与 P4 的处理一致。
- **「资质要求」**（选取页 L990、L1129、L2188、L4122）：指企业资质证书条件，基线 3.7「资质」照旧。
- **「撤销」**（详情页 L264、L266 的「4 秒内可撤销」「撤销」）：审批操作的短时间内撤销，不是申请类撤回。
- **「已退回」**（`approval-change-history.tsx:42`）：资料变更审批的状态名，不是供应商入库状态（与 P2 对变更记录的处理一致）。
- **「参评项目」**（评价弹窗 L156、L160、L163；移动端弹层 L337「暂无参评项目」）：不在词族里，指供应商参与过的项目，与 P7 保留的口径一致。
- **移动端弹层其余文案与字段名**：逐族扫过没有别的命中；字段名是对方的在制改动，没动。
- **代码注释里的旧词**（选取页 L324 的「0/1/2...」、L958 的「截标」、L1954 的「采购端」；详情页 L1305 的「供应商端」；`lib/change-value-summary.ts` 头注释的「管理端（:3005）」；移动端弹层头注释的「管理端」；`bid-confirm-panel.tsx` 里 L275、L521、L587、L884–885、L1041 的「婉拒」）：注释不对用户显示，没动。
- **`lib/` 下各文件**（`supplier-action-labels.ts`、`supplier-confirm-threshold.ts`、`excel-export.ts`、`change-value-summary.ts`、`convert-review-detail.test.ts` 及四份测试）：逐族扫描没有要改的术语；里面只有对方的字段叫法改动。`excel-export.ts` 的列头是对方刚统一的字段名，没动。
- **共享包 `packages/shared/src/types.ts`**：工作区里有别人的未提交改动，没碰。

### 顺带发现（不是术语，没动，提请主会话知悉）

- `components/projects/supplier-extract-modal.tsx:78`「多维能力评分」那句里的「出勤/质量/廉洁三方面评分、评分偏离度与当前负荷」是**专家评价**的维度，不是供应商选取的评分项——选取页自己的规则第 3 条（L2190）没有这几项，疑似从专家抽取的规则说明里抄过来的残留。
- 同弹窗 L79「AI 服务不可用时自动降级为规则关键词匹配」带实现口吻（2026-11-23 裁定：界面文案不叙述实现机制）。

## 四、验证结果

| 检查项 | 命令 | 结果 | 与基线对比 |
|---|---|---|---|
| 共享包构建 | `pnpm --filter @water-erp/shared build` | 通过，dist 带出新表 | 追加一轮的前置步骤 |
| 共享包单测 | `pnpm --filter @water-erp/shared test` | 91 项全过 | 基线 90；多的一条是本片新增的整表钉死用例 |
| 工作台全量单测 | `pnpm --filter web test` | 525 项：通过 519、失败 2、跳过 4 | **没有新增失败**。失败的 2 条是 `src/lib/supplier-field-vocabulary.test.ts:132`、`src/lib/supplier-review-credit.test.ts:43`，断言内容（「detail：应有「>法定代表人信息</」」「必传提示文案」）与基线逐字相同，是另一会话在制改动自带的。515→525 的 10 条：8 条来自另一会话新增的 `announcement-legal-wording.test.ts`，2 条是本片新建的 `bid-submit-status-label.test.ts` |
| 读源码的几份相关测试单跑（第一轮后） | `pnpm --filter web exec tsx --test`（`supplier-field-vocabulary`、`supplier-review-credit`、`supplier-review-perf-display`、`convert-review-detail`、`supplier-selection-headcount`、`refresh-button-wording` 六份） | 32 项：通过 30、失败 2 | 失败的同上两条；字段叫法与按钮叫法的绊线没有被本片触动 |
| 移动驾驶舱单测 | `pnpm --filter mobile-portal test` | 35 项全过 | 与基线相同 |
| 类型检查 | `pnpm --filter @water-erp/shared exec tsc --noEmit`、`pnpm --filter web exec tsc --noEmit`、`pnpm --filter mobile-portal exec tsc --noEmit` | 都是 0 错误 | 通过 |
| 规范检查（不带修复） | `pnpm --filter mobile-portal exec eslint src/components/m/supplier-detail-sheet.tsx`；`pnpm --filter web exec eslint <本片改的工作台文件>` | 移动端 0 错 0 警告——单独成行的 import 没有触发重复引入的规则；工作台 0 错误，警告都是存量的（`no-explicit-any`、`react-hooks/*`、未用变量），两轮改到的工作台文件都按行号核过，**落在改动行上的 0 条** | 通过。共享包没有配 eslint（`package.json` 里没有 lint 脚本），只跑了类型检查 |
| 文案巡检闸 | `bash scripts/copy-lint.sh <本片改的文件>` | 通过 | 两处「代复审」行加了行内豁免；`copy-lint-baseline.txt` 零改动 |
| 手写类颜色闸 | `node scripts/check-hand-class-color.mjs --ci` | 没有新增（基线内存量 24 处） | 本片没有改任何类名 |
| 新用例不是空转 | 拿动手前快照里的旧版本套同一组断言 | 两个出字面都不成立（旧版本仍在原样透出 `{b.submitStatus \|\| "—"}`）；新版本成立 | — |
| 与动手前快照比对 | 逐文件 `diff`（`/tmp/term-sweep/p4b-before/`、`p4b-before2/`） | 第一轮 11 个文件 46 行、追加一轮 5 个文件 24 行；移动端弹层对方的 10 行增删逐字未动 | — |
| 复扫 | 省略号分类脚本、`python3 -I scripts/term-sweep.py` 按词族 | 省略号只剩 1 处代码注释；回执口径、角色名、拟参与、主体词、门户名、「投标文件」各族零命中 | 清零 |

**关于基线里的另外 3 条红**：09:26 记基线时还有 `src/lib/__tests__/addendum-opening-time.test.ts:104`、`src/lib/winning-bid-discount-mode.test.ts:21、:52` 三条失败。它们是另一个会话当时正在改公告编写那一块留下的半截状态（`announcement-dialog.tsx`、`announcement-preview-document.tsx` 和这两份测试的写入时间都是 09:25–09:26），随后自行转绿，并带来一份新测试 `announcement-legal-wording.test.ts`。与本片无关，本片没有碰那些文件。

没有跑的：红牌样式闸（本片没有改样式与类名）。

## 改动文件清单（未提交）

路径相对仓库根以 `water-erp/` 开头的清单在 `/tmp/term-sweep/p4b-files.txt`（全部 17 个）；可正常提交的子集在 `p4b-files-clean.txt`，带对方在制改动的在 `p4b-files-inflight.txt`。

**带对方在制改动，不并入本次提交（7 个）：**

1. `apps/web/src/app/(main)/supplier/[id]/page.tsx`
2. `apps/web/src/app/(main)/supplier/repository/page.tsx`
3. `apps/web/src/app/(main)/supplier/selection/page.tsx`
4. `apps/web/src/components/projects/supplier-extract-modal.tsx`
5. `apps/web/src/components/supplier/approval-change-history.tsx`
6. `apps/web/src/components/supplier/review-center-modal.tsx`
7. `apps/mobile-portal/src/components/m/supplier-detail-sheet.tsx`

**干净文件，可正常提交（9 个＋明细）：**

8. `apps/web/src/components/supplier/participation-tab.tsx`
9. `apps/web/src/components/supplier/supplier-evaluation-dialog.tsx`
10. `apps/web/src/components/supplier/selection-history-dialog.tsx`
11. `apps/web/src/components/supplier/supplier-audit-log-modal.tsx`
12. `apps/web/src/components/supplier/timeline.tsx`
13. `apps/web/src/components/projects/bid-confirm-panel.tsx`
14. `apps/web/src/lib/bid-submit-status-label.test.ts`（新建）
15. `packages/shared/src/constants.ts`
16. `packages/shared/src/__tests__/label-tables.test.ts`

另：本明细 `docs/术语巡查-2026-12/P4b-P7b-供应商相关.md`（新建）。
