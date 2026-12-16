# 供应商企业简介不少于 50 字（全链同尺）设计

**日期**：2026-12-14（用户裁定）
**背景**：企业简介（`Supplier.companyProfile`，String?，≤1000 字）自 2026-12-04 起注册必填。本次新增 **≥50 字下限**，适用范围经用户裁定为**全链同尺**。

## 口径

- 字数 = **去首尾空白后的字符串长度**（防空格凑数；:3004 向导本就提交 trim 后的值）。
- 上限 1000 不变；「必填」既有行为不变。
- **存量供应商不追溯**（沿 2026-12-10「存量不补」先例）。
- Excel 批量导入不走校验管道，不受影响（`establishedDate` 同款先例，DTO 注释写明）。

## 落点（五处）

1. **注册**：`apps/api/src/supplier/dto/register-supplier.dto.ts` 的 `companyProfile` 在既有 `@IsNotEmpty`/`@Matches(/\S/)`/`@MaxLength(1000)` 上加 **trim 后 ≥50** 的下限校验（错误文案「企业简介不能少于 50 字」）；向导（`registration-wizard.tsx` 第 2 步）校验加 `trim().length < 50` 同文案，textarea 提示/placeholder 写明「不少于 50 字」（既有 x/1000 字数计数保留）。
2. **转正**：`apps/api/src/supplier/convert-to-regular.util.ts` 对 `companyProfile` 在 `requiredText`（非空）之外加同尺长度校验——提交与审批同一把尺自动覆盖。**在审的转正记录照旧可批**——审批对提交于 2026-12-14 裁定前的记录豁免 ≥50（`COMPANY_PROFILE_MIN_EFFECTIVE_FROM`），裁定日后的新记录提交与审批同尺（用户裁定 2026-12-16）；新提交按新尺。
3. **补正**：`apps/api/src/supplier/dto/correction-request.dto.ts` 的 `companyProfile` 从「可选仅限 1000」改为「可选、**提供了就须 trim 后 ≥50**」。
4. **资料变更**：两条提交路由（:3004 门户 `/supplier-portal/change-requests`、直连 `/supplier/:id/change-requests`）对企业简介**新值**卡同尺；:3004 资料变更编辑器（`profile/page.tsx` crForm）同步加前端校验与提示。
5. **:3005 审批端**：不改——提交侧已卡住，审批读面照显原文。

## 常量与文案

- 后端各校验点 inline `50`（上限 1000 的既有形态即后端 inline、前端常量）；前端 `constants/supplier.ts` 增 `COMPANY_PROFILE_MIN = 50`，向导与 profile 页共用。
- 文案统一：「企业简介不能少于 50 字」；向导输入提示「不少于 50 字」。字段名「企业简介」不动（字段叫法以注册向导为准）。

## 测试

- 后端：`register-supplier-required-fields.spec.ts`（49 字拒 / 50 字过 / 空白凑数拒）、`convert-to-regular.util.spec.ts`（短简介 → incomplete）、补正 DTO spec、资料变更提交相关 spec 各补边界。
- 前端：向导第 2 步校验与 profile 页 crForm 校验按既有读源码用例范式补钉（含新文案）。

## 备选（不取）

- 只改前端向导：直连 API 可绕过，违反全链同尺。
- 常量进 `@water-erp/shared`：上限 1000 现状即两端各写一处，照旧。

## 协作注意

注册域有并行线在制改动（注册材料收口/资格条款流）：`registration-wizard.tsx`、`register-supplier.dto.ts` 等文件如带未提交 hunk，提交须 hunk 手术；动手前逐一核对目标文件状态。
