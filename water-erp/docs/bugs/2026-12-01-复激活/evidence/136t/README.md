# 136t · 多轮再采／无 PMI 挂载项目的采购邀请书：页面挂了、受邀供应商下载 403

本地派生票（136j 评审存疑 A；票面与方案审查补记见票修队列 136t 行）。修复提交：`2e394427f`。

## 一、根因与修法

- 导出键取**投标项目编号**（`ai/invitation-letter.service.ts:236`，`project.code = bp?.projectCode ?? pmi?.projectCode`）：多轮再采第 2 轮起 BP 编号带 `-Rn` 后缀（`resolveHostedProjectCode`）、另有 BP 无 PMI 挂载形态；BP 不存在时回退 PMI 编号（纯 PMI 键）。
- 页面侧 `resolveAnnouncementCodes` 双编号（BP∪PMI）OR 查询 → 名册内会挂邀请书；下载口 `upload.service.ts` `general/invitation/` 分支原先只按 `projectManagementItem.projectCode = 键里编号` **单路**匹配 → `-Rn` 键与无挂载两类，受邀供应商 403。
- 修法：该分支匹配放宽为 `project: { OR: [{ projectCode: bizCode }, { projectManagementItem: { projectCode: bizCode } }] }`。三形态同覆盖；跨轮访问（round-2 供应商看 round-1 基础码键）修前即经 PMI 路放行、维持；信任面不变——仍要求本人名册行在该编号项目上。理论窄缝=跨表编号撞码（BP 码恰等于他 PMI 码＋有信＋本人恰在其名册三条件叠加，语义仍「该编号项目」），记录在案不改。

## 二、测试（先红后绿）

`upload.service.spec.ts` 邀请书 describe 四条：136j 两条入参断言改 OR 形状、名册外补形状断言；新增 `-Rn` 键（BP 直配路）与无 PMI 挂载键两形（各含放行/403 行为＋形状断言）。修前 4 红（形状断言对单路代码）→ 修后 `upload.service.spec.ts` 101/101、`supplier-portal.service.spec.ts` 237/237、tsc 0 错、eslint 0 错（npx 跑——apps/api 下 `pnpm exec` 会触发依赖状态检查报 ERR_PNPM_WORKSPACE_PKG_NOT_FOUND，已知坑）。

## 三、UI 实演（2026-12-14，开发环境 :3004）

- 中科院成都信息技术股份有限公司（SWHI-TP-2026110201 名册成员；登录前核 webSessionId=null、最近操作为 12-10 登出）打开项目详情：**采购邀请书全文预览渲染成功**，`GET /api/upload/files/cmvyzdki…` → **200 ×2**（watch 重载后的新代码·基础码键经 OR 第二路命中——修前路径回归无伤）。截图：`修后-3004-中科院-邀请书预览200-基础码键回归.png`。
- `-Rn`／无挂载两形开发库无可达真实样本（现存两条邀请书键均为基础码：SWHI-TP-2026110201、DMGY-TP-2026103006 系列），由用例形状断言扛回归；构造多轮再采全链路需 :3005 端到端导出，成本与票值不称，未造数。
- 同页 400（bid-document「下载时间已截止」）为业务回绝，与本票无关。走查只读＋fetch 登出收尾。

## 四、独立评审

全新上下文评审者进行中，结论待补。
