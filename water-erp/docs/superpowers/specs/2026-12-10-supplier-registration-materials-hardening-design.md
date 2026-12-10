# 供应商注册必填材料收紧与企业信用步设计（2026-12-09 ～ 12-10）

## 背景与目标

:3004 供应商正式注册（`/register`）原先大量选填：供应商按最小阻力只传一张营业执照，业绩、资质、
信用类材料大面积缺失，影响数据完整性与后续采购匹配。用户 2026-12-09 ～ 12-10 逐条裁定收紧，
并新增「企业信用」步骤。本文汇总这几条相互关联的裁定与落地口径（同批还动了资质类型词表与下拉，
一并记录）。

## 用户裁定

1. **企业与业务**：国别、所属行政区域、详细地址由选填改**必填**（12-09）。
2. **联系人**：各项信息**全部必填**——性别、邮箱、部门职务不再选填（12-09）。
3. **主体业绩大改**（12-09）：**至少 2 项**，各项信息**全部必填**（业主/客户、合同金额、签订日期、
   业绩描述）；证明材料须含**合同首页、目录页、盖章签字页**三张必传页；**银行汇款凭证 / 发票至少 1 份**。
4. **资质材料**：供应商常只传营业执照——用户在「硬闸 / 软提醒 / 审核端标记」里选了**软提醒，不拦截**（12-10）。
5. **资质类型词表**：原 13 类太少，**扩到 34 类**（点名高新技术企业）；下拉**可搜索**，并**按所选国民经济行业
   把相关类型顶前**；版式为**行尾「推荐」小签**、不用分组头（12-10）。
6. **企业信用步**（12-10）：注册新增一步，**必传**信用中国截图、纳税证明、社保缴纳证明，**必填**社保参保人数；
   另两样**选传**——失信及严重违法查询截图、无重大违法承诺书。「人数」口径 = **社保参保人数**（与社保缴纳证明互为印证）。

## 注册向导（六步）

| 步 | 内容 | 本批变化 |
|---|---|---|
| 1 | 身份与账号 | — |
| 2 | 企业与业务 | 国别/行政区域/详细地址必填 |
| 3 | 联系人 | 六项全必填；须且只能 1 名主要联系人，手机号 = 注册验证手机号 |
| 4 | 资质与履历 | 资质类型可搜索 + 行业推荐；业绩 ≥2 项、全字段必填、三张必传页 + 汇款/发票 |
| 5 | **企业信用** | 新增 |
| 6 | 确认提交 | 总览补「企业信用」段 |

整行全空的联系人/银行/资质/业绩行照旧静默过滤（误点「添加」不阻塞）；填了任意一项则整行按必填校验。

## 数据模型与接口

### 社保参保人数：新列

`Supplier.socialInsuranceHeadcount Int?`（迁移 `20261210100000_supplier_social_insurance_headcount`，
存量与 Excel 导入可空）。走三条写路径：

- **注册**：`RegisterSupplierDto.socialInsuranceHeadcount` 必填（`@IsInt @Min(1)`）。Excel 批量导入用
  `as` 断言直调 service、不走校验管道，不受影响；模板加选填列「社保参保人数」，正整数才入库。
- **退回补正 / 撤回回填**：`CorrectionSubmitDto` 上**可选**（前端必填；DTO 可选防旧壳无值被 400）。
  `buildCorrectionDraft` 带出该字段。
- **入库后变更**（:3004 企业资料 · 基本资料）：进 `SUPPLIER_CHANGE_ALLOWED_FIELDS`；提交与审批两处共用
  `parseHeadcountChangeValue`（正整数字符串 → 整数）。审批应用时转整数落列（同 `establishedDate` 的 Date 转换先例），
  非法即整单回滚（`INVALID_HEADCOUNT`）。原值快照对 Int 列转串（`captureChangeOldValue`），否则审批端原值恒空。

### 信用材料：随资质行落库，不建新表

作为 `SupplierQualification` 行，`type` = 材料名（与「法定代表人身份证」同款轨），每行 `{ type, name: type, fileUrl }`。
API 侧 `type` 是自由字符串（无白名单），入库零后端改动。

- **删除保护**：门户 `deleteQualification` 的必传清单从 `营业执照 / 法定代表人身份证` 扩到含
  `信用中国截图 / 纳税证明 / 社保缴纳证明`（`REQUIRED_QUAL_PROTECTED`）；:3004 资质页同步——必传类型不渲染删除按钮
  （词表取 `CREDIT_REQUIRED_QUAL_TYPES` 单源）。
- **更新必传材料**：与营业执照同口径——联系管理员替换；:3004「添加资质」的候选词表不含信用类型。
- **选传两样**不设删除保护。

### 业绩材料：`proofFiles[].kind`

三张必传页各自独立上传口，入库仍并进 `proofFiles`，`kind` 标记用途：
`contract_first / contract_toc / contract_sign / proof / payment`，三张页的文件名带页别前缀
（如「合同首页·xxx.pdf」）。注册与补正两条提交路共用 `perfProofFilesOf`；补正/撤回回填按 kind 拆回
（`perfRowFromStored`），无 kind 的旧数据归入「其他证明」。

### 注册上传口限流

`POST /upload/registration` 原限每分钟 10 次（按 IP）。必传材料收紧后一次完整注册**最少 14 个文件**
（法人身份证 2 + 营业执照 1 + 两项业绩各 4 + 企业信用三样 3），正常速度的填报人就会在必传项上撞限流——
已提到**每分钟 40 次**（守卫 `registration-upload-throttle.spec.ts` 读路由元数据）。上传仍须凭已验证手机的
会话令牌或有效短信码，限流只是防滥用闸。

## 三端联动

| 面 | 落点 |
|---|---|
| :3004 注册页 | 六步向导；本机草稿收录企业信用步状态（密码除外）；补正/撤回回填拆回信用上传口与人数 |
| :3004 企业资料 | 基本信息展示参保人数；基本资料变更可改（数字输入、提交前正整数校验、不允许置空）；资质页必传材料无删除按钮；添加资质可搜索 + 行业推荐 |
| :3005 注册审批 | 独立「企业信用」节（参保人数 + 材料原件平铺），位于「资质证照」之后「主体业绩」之前——审批展示与注册填报同构；信用材料从「资质证照」节拆出，不再混在资质里 |
| :3005 供应商库详情 | 基本信息带出参保人数；信用材料在「资质材料」tab 按材料卡泛化展示 |
| :3005 审批留痕快照 | 快照明细补「社保参保人数」 |
| :3005 资料变更审批 | 字段中文名走服务端词表（`社保参保人数`），原值/新值对照自动贯通 |

字段类型落在 `@water-erp/shared` 的 `Supplier` 接口（类型单一来源；web 的 `lib/types.ts` 只是转出）。

## 资质类型词表与下拉

`QUAL_TYPE_OPTIONS`（`apps/supplier-portal-next/src/constants/supplier.ts`）单源 34 类，营业执照居首、其他收尾。
行业推荐 `INDUSTRY_QUAL_RECOMMENDATIONS`（按 GB/T 4754 门类配 10 组）→ `recommendedQualTypesForIndustry`
→ 候选构造 `qualTypeSelectOptions(industry, { excludeLicense })`：推荐项顶前标「推荐」、其余按词表原序，
**仅排序不裁剪**。契约：推荐项必须在词表内且顺序与词表一致（用例守）。

## 测试

- API：`credit-step.dto.spec`、`supplier.change-headcount.spec`、`change-request.headcount.spec`、
  `supplier-change-fields.spec`、`change-old-value.util.spec`、`registration-upload-throttle.spec`、
  `correction-diff.util.spec`
- :3004（读源码 + 纯函数）：`register-required-fields`、`register-performance-required`、`register-credit-step`、
  `register-qualification-reminder`、`qualification-type-options`、`register-qual-type-search`、`profile-credit-step`、
  `profile-qual-type-select`
- :3005：`supplier-review-credit`、`supplier-review-perf-display`

## 上线注意

- 部署迁移 `20261210100000_supplier_social_insurance_headcount`（加列、可空，无数据回填）。
- **接口与两个门户须同批部署**，两头都会坏：新门户配旧接口时，注册请求带的 `socialInsuranceHeadcount` 被
  `whitelist` 静默剥掉（人数不入库、不报错）；旧门户配新接口时，人数缺失被必填校验拦下，注册直接 400。
- :3005 审核中心对**存量待审申请**会显示「未提交企业信用材料」——这些申请提交时还没有该步骤，
  是否补正由审核员判断。

## 未裁定 / 已知边界

- **存量供应商**没有参保人数与信用材料，企业资料的变更弹窗里人数为空、没有强制补录提示——
  是否要求存量补录、何时补，未裁定。
- **临时供应商**（邀请码注册）与「转为正式供应商」弹窗不走这六步，未收集信用材料与人数。
- **资料变更通道的业绩**（:3004 企业资料 · 主体业绩）仍是旧口径（一份非汇款证明即可）——
  存量供应商的历史业绩没有三张页结构，强制新口径会把人卡死，未动。
- 后端 DTO 未对国别/行政区域/详细地址、联系人性别/邮箱/部门职务、业绩数量与三张页做硬校验
  （与既有模式一致：前端必填、接口可选）。业绩与信用材料在接口层**仍可不传或少传**。
- 资质软提醒若推不动数据完整性，升级硬闸只需去掉 `submit()` 里「仍要提交」的放行分支。
