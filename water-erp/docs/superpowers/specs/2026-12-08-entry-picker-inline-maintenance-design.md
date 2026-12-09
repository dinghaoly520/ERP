# 条目选择器内嵌维护（leader/admin）设计

日期：2026-12-08 · 用户裁定（「若是 leader 账号，则在该窗口中增加添加/删除等操作，与公司信息管理同步保持一致」）

## 需求

:3005 采购文件编写（及共用同组件的公告编写/中标通知书/商谈报告）中，点击「联系人/开标地点/监督举报」弹出的条目选择器，有维护权的账号可在弹窗内直接新增/删除条目——与公司信息管理同一数据源，天然同步。

## 口径

- **角色**：`leader` + `admin`（与后端条目写权限 `@Roles('leader','admin')`、公司信息管理页一致）；staff/bid_host 只读维持。
- **操作集**：新增（成功即自动选中回填）+ 删除（行内二次确认——useConfirm 弹层 z-700 会被选择器 z-9999 盖住，故用行内确认态）+ **编辑**（2026-12-08 用户中途裁定「在此处也可以进行编辑」：行尾铅笔入口、表单区预填现值、保存后仅刷新列表不自动选中）；设默认仍归公司信息管理页。
- **数据同步**：走既有 `create*/delete*` API（内部 `invalidateCompanyInfoCache()`），列表重拉 `getCompanyInfoOnce()`；公司信息管理与其他编写弹窗下次打开即最新。
- 删除默认条目：后端不转移默认（与公司信息管理页行为一致）。

## 改动面

纯前端两组件，零后端改动：

- `PurchaserPickerDialog`（采购人）：新增表单=姓名*、电话、邮箱、地址。
- `CompanyEntryPickerDialog`（place=地址*；supervision=监督人*、部门、地址、电话）。

条目行容器由 `<button>` 改 `div[role=button]`（内嵌删除按钮嵌套 button 不合法），删除按钮 stopPropagation。

## 测试

web 源码阅读用例 `entry-picker-maintenance.test.ts`：两组件的 API 接线（create/delete + fetchCurrentUser + userFacingMessage）、角色闸（leader/admin）、添加成功自动选中、行内删除确认、列表刷新（getCompanyInfoOnce 重拉）。
