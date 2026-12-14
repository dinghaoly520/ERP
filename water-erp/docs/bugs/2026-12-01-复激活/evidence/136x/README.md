# 136x · 供应商公司名称变更不同步名册快照（三张脸一起收）

本地派生票（136u 存疑 1 核查升级——改名路径全通、且发现 RSVP 重复行这张新脸）。修复提交：`62e8f590c`。

## 一、根因与修法（三件套）

`BidSupplier` 唯一键仅 `[projectId, supplierName]`（无 supplierId 键），行内名字是邀请/回执时点快照；`approveChange` 的 name 分支此前同步 Supplier.name/normalizedName/User.username，唯独不动名册快照。改名后三张脸：

1. **谈判下载闸 403 误拦**：`assertNegotiationAccess` 按 `[projectId, supplier.name(新)]` 查旧行 miss——名册外语义错误命中名册内的人（详情卡照挂、下载 403）。**修**：闸改 `findFirst({ projectId, supplierId })`，与详情页 member 同键，任何历史残行不再误拦。
2. **RSVP 重复名册行**：确认参加/代接受按 name 键 upsert——供应商改名后（快照旧名 ≠ 名册行新名，或反之）落空造同 supplierId 第二行（参与计数翻倍）。**修**：先 `findFirst({ projectId, supplierId })`，已有行直接跳过（对齐注释「仅保证行存在」语义）；确实无行才建，名字取 `supplier.findUnique(supplierId).name` 现名（不再用邀请快照旧名）。
3. **源头同步**：`approveChange` name 分支事务内 `tx.bidSupplier.updateMany({ where: { supplierId }, data: { supplierName: newName } })`——改名即刷全部快照；此后 bid-document/邀请等「现名 upsert」自然命中同一行，不再分叉。

**不动**：announcement 公告文本键（按公告内容建行、本就无 supplierId 保证）；supplier-portal :3108 投递 create（现行为不变）；不做存量回填（开发库 0 改名史、31 行名册 0 错配）。

## 二、测试（先红后绿，6 条新用例）

| 文件 | 用例 |
|---|---|
| `supplier.approve-change-name-roster-sync.spec.ts`（新） | 审批通过 → 事务内 updateMany 名册快照（where/data 锁形状）；同步只在事务内 |
| `rsvp.service.spec.ts` ＋2 | 名册已有该 supplierId 行（名字新旧不论）→ 跳过 upsert 不造重复行；名册无行 → 用供应商**现名**建行（邀请快照旧名不再上库） |
| `supplier-portal.service.spec.ts` ＋1 改 1 | 名册残行名旧 → 按 supplierId 放行且 `findUnique` 不再被调；未受邀 403 的 mock 键随闸改 findFirst |

修前 6 红正落在三处缺口 → 修后：三文件 288/288、supplier＋supplier-portal 目录 67 套 894 条、**api 全量 474 套 7073/7073**、tsc 0 错、eslint 0 错（12 条存量 warning 不在改动行）。

## 三、UI 实演说明

未做浏览器实演：真实走通须对种子供应商发起企业名称变更并审批通过——**改名会同步 User.username（登录名跟着改），破坏种子账号、影响后续票走查**；三处修复缝均为后端逻辑、由上述红绿用例钉死（改名同步的调用形状、防重跳过分支、闸键切换各有专条）。谈判文件卡的「名册内照挂/名册外无卡」UI 面已在 136u 实演（`evidence/136u/` 两截图），本票闸键收严方向与其一致。

## 四、独立评审（全新上下文子代理，2026-12-14）

**必改 0 / 建议 3 / 存疑 2**。核验：变异 M1/M2/M3 各被 2 例杀死（评审亲测）；`src/supplier src/supplier-portal` 894/894 复跑一致；相邻套件 1472 绿。

处理（提交 `3687c66bf`）：

- **建议1（收口）**：`project-management.service.ts` ensureBidProject 回填（懒建 BP 后按 ACCEPTED 回执建名册行）仍按快照名 upsert、无 supplierId 守卫——改名后重邀产生两条不同名回执时仍会造同 supplierId 两行（票面#2 的第三条路径）。**已修**：补 respond() 同款 findFirst 查重守卫＋用供应商现名建行；新增用例「新旧名两条回执→只建一行」（既有回填用例先红后绿改 mock）。
- **建议3（收口）**：approveChange 名册刷名 updateMany 撞 `[projectId, supplierName]` 唯一键 → P2002 裸 500 滚回整笔审批。**已修**：catch P2002 出可读 409 `ROSTER_NAME_SYNC_COLLISION` 引导人工核对；新增一例（构造 PrismaClientKnownRequestError 断言 409+code）。
- **存疑2（收口）**：syncRosterMembership 守卫零测试覆盖（评审变异 M4 存活）。**已补两例**：名册已有该 supplierId 行→跳过 upsert；名册无行→用供应商现名（不信任回执快照旧名）。
- **建议2（留验收呈报）**：无存量回填——`supplier.service.ts:5035`（inviteSuppliers 现名 upsert）、`announcement/bid-document.service.ts:512`（下载落名册）、`supplier-portal.service.ts:2018`（markNegotiationDownloaded 按名 updateMany）三处仍按名键；闸/RSVP 已按 id 安全，历史残行仅在「生产库曾发生过改名」时才可能继续产重复/丢留痕。开发库实测 0 改名记录、0 重复、0 漂移；**生产上线前建议核对**（见 §五）。
- **存疑1（接受不改）**：同步不限阶段、已归档/流标项目名册行也刷新名——开标记录/评标结果/签字包 PDF 均自带快照列不受影响，仅签字包**重生成**会显新名（同主体新名，评审判可接受；限活动项目反而给 reopenFromAborted 重开留漂移）。

复验：`src/project-management src/supplier` 101 套件 1442 用例全绿；tsc/eslint 0 错（预存 warning 既有）。

### 增量复审（reviewer-136x-r2，对 `3687c66bf`）：必改 0 / 建议 1

核实通过：守卫逻辑成立（回填块仅新建路径执行、created.id 的行只可能来自本循环，findFirst 必然拦住第二条同 supplierId 回执；freshName 回退对已删供应商安全）；P2002 catch 只收窄分支、两出口均 throw 无吞错、事务回滚语义不变；best-effort 语义未变；三个 spec 198/198 绿。

- **建议1（已修）**：catch 收窄分支缺「非 P2002 原样上抛」负向用例（变异 catch-all 转 409 存活）。已补一例（同一 Error 对象 `toBe` 透传断言）并做变异自证：把 `if (instanceof && P2002)` 变异为 `if (true)` 后该例红、还原后 4/4 绿。
- 附带观察（增量前既有语义、不属本票）：同项目两家不同供应商现名完全相同时，upsert 按名键 update 会把行改指后一家——公司名允许重复的既有边界，留备查。
