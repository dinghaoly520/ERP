# 136m 验收证据 · 服务端投递入口关闭旧方式（dual-v2）仅接受 dual-v3

> 票：`票修队列.md` 里 `136m` 那一行（S3）。2026-12-04 用户答复「5处理完前4条再做 136m」「暂不推送」后实施。
> 提交：`a2dc1f606`（主修复与单测）、`13f66a1ad`（第一轮评审补强，补回 `#101` 两条 `submitBidV3` 回归用例与 M3/M4 缺口）。提交号跟着本地 `main` 变基换过两次：基于 `887d53924` 时是 `0a9aeb7dc`、`75a8f2047`，最初是 `77158fd55`、`001fc917f`——归档的评审报告、部分前序日志和下面第三至六节里记的是这两代旧号，三代对照见第八节；代码文件每次变基前后 blob 逐字节相同。
> **2026-12-07 续**：存量补传退役见第九节（提交 `1a3925597`）。
> **2026-12-07 验收**：用户验收通过，状态「已验收待关单」（队列行同步；禅道关单由人在禅道操作）。
> **2026-12-08 用户确认**：生产部署后的三项核对（已删路由回 404、能力接口只列 `dual-v3`、真实 U盾投递走通）已核对完毕。

## 一、这张票是什么

- 现象：`SupplierPortalService.submitBid` 在 `BID_DUAL_ENVELOPE` 不为 `false` 时仍接受 `envelope.version='dual-v2'` 的投递并落 `envelopeVersion='dual-v2'` 的行；`GET /api/ca/capabilities` 的兼容字段 `allowedEnvelopeVersions` 仍列 `['dual-v2', 'dual-v3']`。
- 实际使用状态：前端自 2026-10-13（`040df9a8`）起已无 `dual-v2` 投递产出方；开发库实测（2026-12-04 复核）`SupplierBidSubmission` 为 `dual-v2` **0 行**、`dual-v3` **15 行**（submitted）、空版本 **3 行**（更早旧轨，submitted）。
- 额外安全理由：`dual-v2` 投递分支依赖 `findActiveUnexpiredCert`（只查 `SupplierCert.expiresAt`，而 CA 绑定行从不写该列，无法对过期 CA 证书拦截）。关闭 `dual-v2` 投递入口后，所有新投递强制走 `submitBidV3` 与 `CaVerificationService` 服务端统一验签。

## 二、改了什么

1. **`water-erp/apps/api/src/supplier-portal/supplier-portal.service.ts`**
   - `submitBid` 保留全部前置闸门（重复提交 `ALREADY_SUBMITTED`、黑名单 `SUPPLIER_BLACKLISTED`、临时供应商过期 `TEMPORARY_EXPIRED`、公开项目参与意向 `assertBidIntentConfirmed`、`normalizeBidFileAssets`、`assertCanSubmitBid`、`assertBidFileAssetsOwnedByUser`）与 `dual-v3` 分派（`operationId && signatureFormat === 'scca-pkcs7-base64' && signP7` → `submitBidV3`）。
   - 删除已废弃的 `BID_DUAL_ENVELOPE` 环境变量判断、整个 `dual-v2` 投递分支与不可达的旧轨 KMS 分支；所有非 `dual-v3` 提交统一抛出：
     `400 BadRequestException({ error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递', code: 'LEGACY_TRACK_CLOSED' })`
     - 文案不含内部代号 `dual-v2`、环境变量名或已过时的「平台代解密」措辞（通过 `exception-copy.spec.ts` 与 `copy-lint`）。
     - 错误码保持 `LEGACY_TRACK_CLOSED`，与既有 3 份 e2e（`bid.e2e-spec.ts:212`、`sealed-bid-backup.e2e-spec.ts:106`、`supplier.e2e-spec.ts:1112`）完全兼容。
   - `pickBidSubmissionFields`（现仅由 `saveBidDraft` 调用）移除 `envelope` 与 `envelopeVersion` 两键；`saveBidDraft` 删除冗余且改写入参的 `data.envelope = undefined`。
   - 清理无剩余调用方的 `BID_FILE_MUST_BE_PDF_MSG`、`encryptBuffer`、`wrapKey` 与未使用的 `project` 解构。
   - **明确保留**：读端 `dual-v2` 解密（`bid-decrypt.service.ts`、`opening-package`、`decrypt-upload`、`DUAL_ROLE_FIELDS`/`DUAL_ROLE_ASSET_KEY`）、`resolveEnvelopeVersion`、唱标单位换算（`opening-amount-unit.util.ts`）、归档/下载/备份核验，以及存量开标期补传 `reuploadDualEnvelope`（仅对 `OPENING` 阶段且 `submission.envelopeVersion === 'dual-v2'` 的既有行开放，无法新建行；**2026-12-07 已退役**，见第九节）。
2. **`water-erp/apps/api/src/ca/ca-binding.controller.ts`**
   - `PLATFORM_ENVELOPE_VERSIONS` 由 `['dual-v2', 'dual-v3']` 收口为 `['dual-v3']`（三条返回路径统一）。
   - 保持对 2026-12-02 之前旧提交页的兼容（旧页面判 `allowedEnvelopeVersions.includes('dual-v3')` 仍为 `true`，不会退回「通道尚未开放」误报）。
3. **测试文件**
   - `water-erp/apps/api/src/ca/ca-binding.controller.spec.ts`：锁死 6 种主体状态与 `CA_SUPPLIER_V3_ENABLED='false'` 均只返回 `['dual-v3']` 且不含 `'dual-v2'`，保留旧提交页判法验证。
   - `water-erp/apps/api/src/supplier-portal/supplier-portal.service.spec.ts`：替换为 `dual-v2` 拒收套件——合法完备 `dual-v2` 信封拒收（零落库/备份/证书/对象存储副作用）、`BID_DUAL_ENVELOPE='true'|'false'` 均无效、伪造版本、已有 `draft`/`withdrawn` 行重投拒收、部分 `dual-v3` 字段不进 `submitBidV3`、完整 `dual-v3` 正常分派及四道前置闸门阻断、`saveBidDraft` 新建/更新不落信封且不改写入参、源码死符号绊线（用共用 `test/helpers/strip-comments`）。
   - `water-erp/apps/api/src/ca/ca-v3-submit.spec.ts`：按第一轮评审意见补回 `#101` 两条 `submitBidV3` 回执号回归用例（空回执号补生 `TB-` 并传给 `persistBackup`；已有回执号不覆写且备份沿用原号）。

## 三、TDD 红绿记录

- **先红（`tdd-red.log`）**：先改测试、不动生产代码，跑 `ca-binding.controller.spec.ts` 与 `supplier-portal.service.spec.ts`——**9 / 9 项新增/更新断言按预期失败**（能力接口仍回 `['dual-v2', 'dual-v3']` ×3；合法 `dual-v2` 被放行 ×2；旧文案不符 ×1；部分 v3+合法 `dual-v2` 被放行 ×1；`saveBidDraft` 仍带 `envelope` 键 ×1；源码绊线命中 `BID_DUAL_ENVELOPE` ×1），其余 224 项绿。
- **后绿（`tdd-green-targeted.log` / `green-after-review.log`）**：实现后 9/9 套件 390/390 全过；评审补强后定向 5 套件 256/256 全过；编译产物 `dist/` 校验 `BID_DUAL_ENVELOPE` / `BID_FILE_MUST_BE_PDF_MSG` 0 命中且 Nest DI `design:paramtypes` 全数正常。

## 四、独立评审（两轮）

评审报告原话见 `评审报告-第一轮.md`、`评审报告-第二轮.md`（评审者 `review-136m`，全新上下文、只读工作区）。

- **第一轮（`77158fd55`）**：产品代码未发现正确性、绕过或文案缺陷；指出 **1 条 Important**——删除 `dual-v2` 单测块时误删了仍在 `submitBidV3` 生效的 `#101` 回执号两条回归用例（变异体 M1/M2），以及 3 条用例缺口（M3 v3 前置闸门阻断、M4 `draft`/`withdrawn` 重投拒收、`expectNoSubmitSideEffects` 漏断 `fileAsset.update`/`minioClient.getObject`）和 `saveBidDraft` 冗余 `data.envelope = undefined`。
  - 动手前先在隔离镜像复现全部 4 个评审变异体（`评审变异体-改前复现.log`）：`R_M1`、`R_M2`、`R_M3`、`R_M4` 均 `rc=0 fails=0`（确实存活）。随后在 `75a8f2047`（变基前 `001fc917f`）全部补齐。
- **第二轮（复审增量 `001fc917f`）**：Critical / Important 0 条，小问题 0 条，结论 **可以合入**。

## 五、变异自查（31 个，镜像 `/tmp` 不动工作区）

脚本归档于 `脚本/mutate.py`，结果归档于 `变异自查-31个.txt`（覆盖原 24 个 + 第一轮评审 4 类缺口及 3 项新增断言）：

- **30 / 30 故障变异体全部杀死**（0 套件报错，每条均列出预期失败的精确用例名）；
- **1 / 1 对照组通过**（`M23_control_comment_only`：仅在注释里写 `BID_DUAL_ENVELOPE` 等符号，经 `stripComments` 过滤后保持绿，证明无误报）；
- 总计 **31 / 31，0 不符**。

## 六、整套验证（2026-12-04 变基到 `887d53924` 后的代码点 `75a8f2047`，即现在的 `13f66a1ad`；2026-12-07 再次变基后的复验见第八节）

在隔离工作区跑完整 28 步（等价 CI `validate` 作业，汇总见 `整套验证汇总.txt`）：**27 / 28 通过**。

- `prisma-validate`：PASS
- 9 端 `tsc --noEmit`（`api`、`web`、`bid-portal`、`expert-portal`、`supplier-portal-next`、`public-portal`、`assistant`、`bigscreen`、`mobile-portal`）：全部 PASS
- `api-eslint`：PASS（变更文件 0 error、0 新增 warning）
- `redcards`（`check-cgzxui-redcards.sh --ci`）：0 处 PASS
- `copy-lint-selftest` & `copy-lint`、`hand-color-selftest` & `hand-color`：全部 PASS
- `api-jest-utc`：**434 / 434 套件、6291 / 6291 用例全过**（`api-jest-utc-汇总.txt`）
- `api-jest-local`：**434 / 434 套件、6291 / 6291 用例全过**（`api-jest-local-汇总.txt`）
- 包用例：`@water-erp/shared` 82/82、`supplier-portal-next` 587/587、`expert-portal` 151/151、`bid-portal` 83/83、`public-portal` 62/62、`mobile-portal` 33/33、`bigscreen` 15/15、`assistant` 2/2 全部 PASS
- `api-build`：PASS
- **唯一失败（与本票无关）**：`pkgtest-web` 381 项里 376 过 / 4 存量跳过 / **1 失败**——既有 `strip-comments.test.ts:242` 绊线抓到同事 `36c5ac208` 的 `apps/web/src/lib/expert-trail-chinese.test.ts` 自带去注释（`工作台用例失败摘录.txt`），未替同事改、待用户定。
- **未实演项**：本次纯后端接口拒收与能力字段收口，未做浏览器 UI 实演；未在本地隔离库跑完整 e2e 套件（已静态核对 `bid.e2e-spec.ts:212`、`sealed-bid-backup.e2e-spec.ts:106`、`supplier.e2e-spec.ts:1112`、`bid-v3.e2e-spec.ts` 均与 `LEGACY_TRACK_CLOSED` 及 `dual-v3` 契约一致）。

## 七、上线前只读存量核对 SQL 与待定事项

### 生产库只读核对 SQL（部署前执行，确认无在途 `dual-v2` 投递行）

```sql
-- 1. 全表按信封版本与状态统计
SELECT COALESCE(s."envelopeVersion", '(null)') AS version, s."status", COUNT(*)::int AS cnt
FROM "SupplierBidSubmission" s
GROUP BY s."envelopeVersion", s."status"
ORDER BY version, s."status";

-- 2. 若存在 dual-v2 行，按项目阶段核对是否有未开标/开标中在途行
SELECT COALESCE(s."envelopeVersion", '(null)') AS version, p."stage"::text AS stage, s."status", COUNT(*)::int AS cnt
FROM "SupplierBidSubmission" s
JOIN "BidProject" p ON p."id" = s."projectId"
WHERE s."envelopeVersion" = 'dual-v2'
GROUP BY s."envelopeVersion", p."stage", s."status"
ORDER BY stage, s."status";
```

开发库 2026-12-04 实跑上述 SQL 结果：
- 全表：`dual-v3` `submitted` 15 行、`(null)` `submitted` 3 行；
- `dual-v2` 按阶段：**0 行（空）**。

### 留待用户裁定的两项与已知边界

1. **存量开标期补传 `reuploadDualEnvelope`（`POST /api/supplier-portal/bid-submissions/:projectId/reupload-dual`）及 `findActiveUnexpiredCert`**：本票暂留（该端点仅放行 `OPENING` 阶段且 `submission.envelopeVersion === 'dual-v2'` 的既有提交，无法新建行）。待在生产库确认上表查询 #2 为 0 行后，决定是否另立票一并退役。
   → **2026-12-07 裁定**：用户答复「确认没有，退役」，已按本票续做删除，见第九节。
2. **是否需要服务端「紧急停止供应商投递」开关**：原 `CA_SUPPLIER_V3_ENABLED` 已在 `136k` 删除、原 `BID_DUAL_ENVELOPE` 已在本票删除；若业务有应急停投需求，应在服务端 `submitBid` 与补传入口单独设计明确开关。
   → **2026-12-07 裁定**：用户答复「暂时不用」，不做。
3. **已知边界（有意未动）**：`SubmitBidDto` 保留可选 `envelope`/`signature`/`fileHash`、`SaveBidDraftDto` 保留 `clientDeks`（维持既有 `bid-submission.dto.spec.ts` 与 `supplier.e2e-spec.ts`）；`pickBidSubmissionFields` 仍保留 `fileHash`/`signature` 键（HTTP 入口已由 `SaveBidDraftDto` whitelist 剥离）。

## 八、2026-12-07 二次变基与合回本地 `main`

12-04 做完的两条分支（136n「接口收一份+六门户一致」、136m）当时因为主检出里有别的会话的在途改动，没有合回。2026-12-07 用户让检查会话产出，看过检查结果后答复「现在做」：变基到当前本地 `main`、重跑整套验证、快进合入本地 `main`。**仍然没有推送。**

### 提交号对照

按补丁指纹逐个核对，代码提交三代一一对应、作者时间保留：

| 最初 | 变基到 `887d53924` 后（12-04） | 变基到 `4ccc1fb29` 后（12-07） | 提交 |
|---|---|---|---|
| `2889270e9` | `6d3699de5` | `c1a6b5be9` | test(api): 接口里读源码的测试统一用一份去注释 |
| `221fb31e7` | `ea49ae54e` | `c53ea85e5` | test(portals): 守住六个门户的 `helpers/strip-comments.ts` 代码体一致 |
| `095a492eb` | `8dc8c7551` | `4e16bf49b` | test(api): 补 JSDoc 内嵌注释用例并去掉冗余空 SyntaxList 判枝 |
| `f52b311b5` | `ea671e2ae` | `3d90c31bf` | test(api): 两条全量巡检只解析一遍源码 |
| `2f5476bfb` | `71a25a180` | `e90850e32` | test(api): 去注释保留全部行终止符，绊线红的时候写明该怎么做 |
| `9d308b95e` | `82a4c582b` | `922c9812c` | test(portals): 六门户副本不一致改按内容分组来报 |
| `f78ba651b` | `27e8bec48` | `fecb1dc66` | test(strip-comments): 跨门户段的起点只许出现一次 |
| — | `0ea4cab56` | `a81f5a18f` | docs(136n): 证据、队列行与 CLAUDE.md 同步 |
| `77158fd55` | `0a9aeb7dc` | `a2dc1f606` | fix(136m): 服务端投递入口关闭 dual-v2 仅接受 dual-v3 |
| `001fc917f` | `75a8f2047` | `13f66a1ad` | test(136m): 补回 submitBidV3 的 #101 回执号回归用例 |
| — | `8ddcaf5c7` | `fbf4edeba` | docs(136m): 证据、队列行与 CLAUDE.md 同步 |

上面第三至六节和 `整套验证汇总.txt` 里记的 `0a9aeb7dc`、`75a8f2047` 是第二代号，归档的评审报告里记的 `77158fd55`、`001fc917f` 是最初一代；两个文档提交每变基一次换一次号。

### 变基核对

- 分支 `fix/136m-close-dual-v2`（线性带着 136n 的 8 个提交）从 `887d53924` 变基到 `4ccc1fb29`，没有冲突——本地 `main` 新进的 6 个提交动的是 136h 的用例与证据、发布脚本、两份 `.dockerignore` 和 `票修队列` 第 24 行，与这两条分支只在 `票修队列.md` 同文件、不同行。
- 改动文件 46 个：与变基前是同一集合，增删改状态相同；`票修队列.md` 以外的补丁逐字节相同；17 个代码与 `CLAUDE.md` 文件 blob 逐字节相同。`票修队列.md` 第 24 行取 `main` 的（136h），第 28、30 行取分支的（136m、136n）。
- 本地 `main` 新进的提交没动 `packages/*/src`、`apps/api/src`、锁文件、schema 与迁移——不用重装依赖，也没有数据库迁移要跑。

### 共享包产物

四个共享包在隔离工作区里按各包的构建脚本重建，另建一份到临时目录逐文件比对，四包零差异。`@water-erp/ukey` 的产物里有两份 10 月留下的旧文件（`scca-transport.spec.js` 与它的 `.d.ts`——spec 后来被排除出构建，干净构建里没有），已从工作区产物里去掉；主检出的产物没有动。

### 整套验证（树 `fbf4edeba`）

在隔离工作区跑完整 28 步（汇总见 `整套验证汇总-1207.txt`）：**27 / 28 通过**。

- `prisma-validate`、9 端 `tsc --noEmit`：全部通过
- `api-eslint`：0 错误；197 条警告与 12-04 那一轮逐条相同（存量）
- `redcards`：通过（0 处）；`copy-lint` 与自测（42 项）、`hand-color` 与自测（18 项）：全部通过
- `api-jest-utc` / `api-jest-local`：**434 / 434 套件、6291 / 6291 用例全过**（`api-jest-utc-汇总-1207.txt`、`api-jest-local-汇总-1207.txt`）
- 本票直接相关的 7 个套件单独逐项跑：**7 / 7 套件、282 / 282 用例**（`本票套件逐项-1207.txt`）——136m 拒收 9 条、能力接口两个分组各 5 条、第一轮评审补回的 #101 两条、接口去注释 8 条
- 包用例全过：`@water-erp/shared` 82/82、`supplier-portal-next` 588/588（比 12-04 多 1 条，是本地 `main` 新进的 136h 用例）、`expert-portal` 151/151、`bid-portal` 83/83、`public-portal` 62/62、`mobile-portal` 33/33、`bigscreen` 15/15、`assistant` 2/2；六个门户的两条跨门户一致用例都过
- `api-build`：通过
- **唯一失败（与本票无关，同 12-04）**：`pkgtest-web` 381 项里 376 过 / 4 存量跳过 / 1 失败——工作台 `strip-comments.test.ts:242` 的绊线抓到同事 `36c5ac208` 的 `apps/web/src/lib/expert-trail-chinese.test.ts` 自带一份去注释（`工作台用例失败摘录-1207.txt`）。那份文件与 `main` 逐字节相同，没有替同事改，谁来改仍待用户定。

### 没有做的

- 没有推送。
- 没有跑 e2e，也没有做浏览器实演（同 12-04：改动内容与 12-04 逐字节相同，只换了基点）。

## 九、2026-12-07 存量补传退役（用户「确认没有，退役」）

第七节留给用户定的两项，用户 2026-12-07 答复：「2.确认没有，退役」「3暂时不用」。这一节记退役这一段：提交 `1a3925597`（主删除）与 `a4efeae37`（独立评审跟进）。同批还有两件用户点头的顺手修改，记在本节末尾：同事的工作台用例文件（「1.本会话顺手修改」）与同事的一条 e2e（「e2e那条也顺手修」）。本节写的时候这些改动只在本地，没有推送；推送与远端 CI 的结果不记在仓库里。

### 改了什么

- **路由**：`POST /api/supplier-portal/bid-submissions/:projectId/reupload-dual`（控制器方法 `reuploadDual`）整个删除，不留回 400 的墓碑——八个门户、e2e、脚本、CI 里没有任何调用方，也没有按变量拼路径能拼出它的写法；请求现在回 404（Nest 认不到这条路由，守卫不执行；响应体经全局异常过滤器，是 `{ statusCode: 404, … }`）。控制器里只给它用的 `FileInterceptor`、`UploadedFile` 两个引入一并去掉；`decrypt-upload` 上「与 reupload-dual 使用相同的请求频率限制」那句注释改写。
- **服务层** `supplier-portal.service.ts`：删 `reuploadDualEnvelope`（207 行）、只给它用的时点闸 `findActiveUnexpiredCert`、它的文档注释（原先游离在 `submitBidV3` 上方）、不再用到的 `canonicalEnvelopeHash` 引入。
- **服务端原语** `common/crypto/dual-envelope.service.ts`：删 `verifySignature` 与 `assertEnvelopeIntact`——关掉旧投递入口（136m）之后，补传是它们最后的生产调用方；连带删掉不再需要的构造注入 `SignatureService`、常量 `INCOMPLETE` 与两个引入。这个类现在只服务开标读端：旧方式存量记录的 `decryptOuterFile` / `verifyFieldsCommit`、新版的 `unwrapOuterDekV3` / `decryptOuterStreamV3`。
- **四个 bid 用例**（`bid-handover` / `bid-decrypt.service` / `bid-export-archive` / `bid.service`）里 `DualEnvelopeService` 的桩去掉这两个方法名；`bid-decrypt.service.ts` 一条注释改指 `decrypt-upload` 的 `DUAL_ROLE_ASSET_KEY`。
- **评审跟进**（`a4efeae37`）：`decryptOuterOne` 是旧方式的解外层路径，里面四处注释还把「补传」当恢复路径，改述为现状（恢复只剩改库、重占与回滚的条件更新只是「值变了就不动」、读密文 `sealedPath` 优先是为存量记录）；新版路径 `decryptOuterOneV3` 里同款注释说的补传还在，没动。`bid-decrypt` 用例里两处 `SignatureService` 提供者与引入用不上了，去掉；两处夹具注释改述为「带 `sealedPath` 的存量记录」。退役用例的阳性对照去掉 `decryptOuterFileV3`（没有生产调用方）。读逻辑一行没动。
- **没动**：新版补传（`reupload-v3` / `reupload-context`、`reuploadBidV3` / `getReuploadContext`）、开标读端对旧方式存量记录的解密（主持端 `decrypt-outer`、供应商 `opening-package` / `decrypt-upload`、`resolveEnvelopeVersion`、`DUAL_ROLE_FIELDS` / `DUAL_ROLE_ASSET_KEY`）、递交入口对旧方式的拒收（`LEGACY_TRACK_CLOSED`）、绑定证书的时点闸（`BIND_CERT_EXPIRED`）。
- **删掉的 16 条单测**（被测代码已不存在）：`supplier-portal.service.spec.ts` 里 `reupload-dual` 分组 8 条与 `findActiveUnexpiredCert` 1 条；`dual-envelope.service.spec.ts` 里 `verifySignature` 4 条、`assertEnvelopeIntact` 3 条，以及只有后者在用的同步版断言助手。删前对过：它们顺带碰到的 `@water-erp/ukey` 原语（`canonicalEnvelopeHash` / `verifyEnvelopeMsg` / `signEnvelopeMsg`）在 `ukey-canonical.spec.ts` / `ukey-sm.spec.ts` / `ukey-mock.spec.ts` 另有覆盖；「补传后重置解外层标记」（T12）的契约只存在于被删的方法里。

### 为什么是整个删除，而不是留一个墓碑

留一个回 400 的墓碑，用处是给还会调用它的旧客户端一句看得懂的提示。这条通道没有调用方，生产也没有旧方式的投递行，所以直接删，请求回 404。本仓库下线路由的先例（公告的 `from-object`）也是整体删除、没有留墓碑。

### TDD 红绿（`退役-TDD红绿-1207.txt`）

新增 `supplier-portal/dual-v2-reupload-retired.spec.ts` 4 条 + `supplier.e2e-spec.ts` 1 条，先写后删：

- 删除前 5 条全红：路由表里有 `POST bid-submissions/:projectId/reupload-dual`；原型上有 `reuploadDualEnvelope`、`verifySignature`；源码绊线列出 7 处命中；e2e 回 400（没带文件，`NO_FILE`）。
- 删除后全绿；相关的 10 个套件 805 项全过。

### 变异自查（`退役-变异自查-1207.txt`，6 个）

把删掉的东西放回去一个、或让阳性对照失效，新用例都要红；只在注释里提到已退役的名字不该红。6 个结果与期望一致，每个变异跑完文件与变异前逐字节相同。放回一个 `findActiveUnexpiredCert`、放回一个 `assertEnvelopeIntact` 时，各自卡在第二条描述符断言上，不是被别的断言连带弄红。

### 独立评审（`退役-评审报告-1207.md`）

没有「必须修」。一条「应该修」是 CLAUDE.md 三处与本 README 第七节没同步——文档提交排在最终验证之后，本来就是计划内的一步，已随本节的文档提交改掉。五条小项逐条核实：主持端解外层（旧方式路径）四处注释还把补传当恢复路径、`bid-decrypt` 用例里两处 `SignatureService` 提供者与一行注释用不上了、退役用例的阳性对照把没有生产调用方的 `decryptOuterFileV3` 写成「在用」——这三条成立，已改（见上面「评审跟进」）；ukey 两个导出只剩用例在用、两列失去最后一个非空写入方、控制器一句 12-04 起就不准的注释——不动，记在下面「没有做的」。评审另做了一轮自己的变异（换回基点四个文件、加墓碑路由、加桩方法、名字只写进注释或写进字符串、改 `reupload-v3` 的名字），结论与上面的变异自查一致；也实证了「有效会话下回 400 的墓碑必被 e2e 抓住、抛 404 的墓碑由单测第 1 条抓住」。评审指出 e2e 应用带全局异常过滤器（本会话原以为没有），结论不受影响，措辞已改。

### 整套验证与 e2e

在隔离工作区、代码点 `a4efeae37`（其后的文档提交不改代码）上跑完整 28 步（汇总见 `退役-整套验证汇总-1207.txt`）：**28 / 28 通过**。

- `prisma-validate`、9 端 `tsc --noEmit`：全部通过
- `api-eslint`：0 错误；197 条警告与上一轮（第八节，树 `fbf4edeba`）去掉行号后逐条相同——唯一的行号变化是 `bid-decrypt.service.spec.ts` 里 `wrapKey` 那条上移一行（少了一行引入）
- `redcards`：通过（0 处）；`copy-lint` 与自测、`hand-color` 与自测（基线 24 处、无新增）：全部通过
- `api-jest-utc` / `api-jest-local`：**435 / 435 套件、6279 / 6279 用例全过**——比第八节多 1 个套件（退役用例）、少 12 条用例（删 16 条、增 4 条）
- 包用例全过：`@water-erp/shared` 82、`supplier-portal-next` 593（多出的 5 条是本地 `main` 新进的 136i 用例）、工作台 381（377 过、4 跳过、0 失败——第八节那条绊线随本批恢复绿）、`expert-portal` 151、`bid-portal` 83、`public-portal` 62、`mobile-portal` 33、`bigscreen` 15、`assistant` 2
- `api-build`：通过
- 启动冒烟（镜像 CI e2e 作业的 Boot smoke，另把 ai-worker 进程也起了一下）：接口 `/api/docs`、`/api/health` 都 200，worker 起后 12 秒存活
- 全量 e2e（`退役-e2e全量-1207.txt`）：**29 / 29 套件、284 / 284 项**，本机时区与 UTC 各一遍、每遍前重灌隔离库，全过——第八节「没有跑 e2e」的那一笔补上，P2-4 那条也绿了

### 同批顺手改的同事用例文件（用户「1.本会话顺手修改」）

`apps/web/src/lib/expert-trail-chinese.test.ts`（同事 12-04 新增）自带一份去注释，触发工作台 `strip-comments.test.ts` 的绊线。改为引用工作台共用的 `src/lib/__tests__/helpers/strip-comments.ts`，提交 `d742d1b84`。两份的三步替换逐字相同——工作台 `src` 下 444 个文件逐个比对输出零差异（`工作台同事文件-差分与用例-1207.txt`）；用例断言一行没动，原来那句「块注释里若写着动作值，不算页面真的配了标签」的用意留在引入行的注释里。改后工作台 381 项：377 过、4 跳过、0 失败。

### 同批顺手修的同事 e2e（用户「e2e那条也顺手修」）

`apps/api/test/expert-room-window.e2e-spec.ts` 的 P2-4 自同事 12-04 的提交起是红的，远端 CI 的 e2e 作业与本地全量 e2e 都卡在这一条。原因：`swapExpertRole` 里新加的「替换换出者不可再被换入」排在窗口复查之前，而用例第二步正是拿「刚被换出的专家」反向递补来测窗口闸——请求先被 `ALTERNATE_SWAPPED_OUT` 拦下，`EXPERT_WINDOW_CONFLICT` 那条断言从此走不到；收尾没执行，窗口开着漏到后面的用例（后面几条恰好不受影响）。

改法只动这一个用例、标题不变，提交 `f8124ba3c`：无窗候补放行那一半不变；反向递补那一下改成断言新口径（顺带给这条口径补了一个接口层的回归，此前只有单测）；窗口闸改在用例内自建的项目上测（被递补的专家没被换出过）；自建的两行专家记录、重开窗口都放进 try/finally，断言不过也收尾。实现代码没改。

证据 `e2e-P2-4-修复-1207.txt`：改前红（期望 `EXPERT_WINDOW_CONFLICT`、实得 `ALTERNATE_SWAPPED_OUT`），改后整套 17 条全过；变异自查三个（去掉「换出者」闸 → 红在新加的那条断言；去掉窗口闸 → 红在窗口断言，两次都实得 201；只换两道闸的先后 → 仍绿），在另一份导出副本上做、没动工作区。

### 没有做的

- 没做服务端「紧急停止投递」开关（用户「3暂时不用」）。
- `packages/ukey` 里旧方式的客户端加密与签名函数没动——共享包的导出，另有用例。其中 `canonicalEnvelopeHash`、`verifyEnvelopeMsg` 自这次删除起只剩用例在用（评审小项）。
- `SupplierBidSubmission.fileHash` / `signedAt` 两列失去了最后一个写非空值的通道（评审小项）——清列要迁移，不塞进本票。
- `getReuploadContext` / `reuploadBidV3` 对旧方式行的拒收文案仍是「该供应商未使用新版双信封加密投递，请走对应补传通道」——对旧方式行已经没有「对应通道」；界面到不了（补传卡只对 dual-v3 投递挂载），没动。
- 两份定稿快照（仓库根报价附录 B、第三方测试交底附件的接口清单）仍列着 `reupload-dual` 端点，与 `from-object` 的情况同样处理：定稿不改。
- 存量、没在本票里动的：`bid.service.ts` 注入了 `DualEnvelopeService` 却没用；`DualEnvelopeService.decryptOuterFileV3`（新版整读版剥外层）没有生产调用方；`bid-decrypt.service.ts` 的一批没用到的引入；控制器 `submitBid` 上方那句从 12-04 起就不准确的注释。
