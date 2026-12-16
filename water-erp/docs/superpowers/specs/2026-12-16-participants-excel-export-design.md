# 公告「投标情况」Excel 导出设计（:3005 信息发布中心·列表弹窗）

- 日期：2026-12-16
- 状态：已裁定（按钮位置=仅列表弹窗，用户裁定 2026-12-16），待实施
- 实施方式：子代理执行（沿用本功能线既定模式）

## 1. 需求

信息发布中心（/notice）公告列表行「投标情况」弹窗（`ParticipantsModal`）内新增「导出数据」按钮，点击后将弹窗所见的投标情况全部内容（项目概况 + 统计 + 供应商明细）以 Excel（.xlsx）下载。

**裁定**：按钮仅加在列表弹窗（详情页区块不加——两个展示面虽同源，用户指定单处）。

## 2. 设计

### 2.1 导出函数（新 `apps/web/src/lib/participants-export.ts`）

- exceljs 客户端生成（仓库先例 `lib/excel-export.ts` 同款），无后端改动。
- 输入：`ParticipantsResult` + `announcement: { id, title }`（文件名兜底用标题）。
- 单工作表「投标情况」：
  - 顶部概况两行（合并单元格）：`项目：{name}（编号 {projectCode||'—'}）· 阶段 {STAGE_LABEL[stage]??stage} · 截止 {deadline zh-CN 或 '—'}`；`统计：参与 {total} 家 · 已确认参与 {intentConfirmed} 家 · 已下载文件 {downloadCount>0 家数} 家 · 已投递 {submitted} 家`（项目为 null 时概况行只出统计）。
  - 明细表列：序号｜供应商｜业务标签（tags 顿号连接）｜投递状态（已投递/未投递/已撤回）｜下载次数｜最近下载时间｜最近下载 IP｜确认参与时间｜确认参与 IP｜投递时间｜投递 IP｜同 IP 多家（任一操作 IP 命中 `collectSharedIps` 集合出「是」，否则空）。
  - 时间格式与页面一致（`toLocaleString('zh-CN')`）；null/未发生输出空串。
  - 表头样式照 `excel-export.ts` 既有写法（加粗+底色）；同 IP「是」单元格红字。
- 文件名：`投标情况-{projectCode || 公告标题前 30 字}-{yyyyMMdd-HHmm}.xlsx`；下载走 Blob+a（与 excel-export.ts 同款）。

### 2.2 弹窗接线（`notice/page.tsx` `ParticipantsModal`）

- 位置：供应商明细表格上方一行、右对齐「导出数据」按钮（`neu-btn-xs` + Download 图标，导出中禁用防抖）。
- `result` 为 null（加载失败）时按钮禁用；供应商空数组可导出（概况+统计+空表）。
- 权限不变：页面能看即可导。

### 2.3 测试

- `lib/participants-export.test.ts`（node:test）：概况/统计行、列序与表头、行数据映射（null 时间空串、已撤回状态、同 IP 标记）、文件名生成（项目编号缺失回落标题）——用真实 `ParticipantsResult` 夹具断言 worksheet 单元格。
- 读源码绊线：弹窗挂按钮且调用导出函数（去注释用本门户 helpers/strip-comments）。

## 3. 边界

- 不改后端、不改权限、不加服务端留痕（导出是纯前端行为；页面本身已受登录与公告可见性约束）。
- IP 明文随表导出（:3005 内部视图既有口径，页面本就显示）。
