# 公告发布单位 admin 可选「/」（平台级公告）设计

日期：2026-12-08 · 用户裁定（三项口径均用户拍板）

## 需求

:3005 信息发布中心新建公告（`/notice/new`，可手工创建的类型=政策法规/平台通知），admin 账号的「发布单位」可选 **「/」= 对所有公司都适用**（平台级公告，companyId=null）。

## 口径（用户拍板）

1. **选项集**：「/」+ 全部公司（admin 可代任意公司发布，与 admin 各页公司选择器能力对齐）。
2. **管理端可见性**：平台级公告 :3005 非 admin 列表/详情可见（现状只有 :3004/:3002 全员可见）。写操作仍仅 admin。
3. **展示**：发布单位为空的公告，各展示面显示「/」。

## 设计

### 表单（仅 /notice/new；项目向导发布的公告归属=项目公司，不受影响）

- admin：发布单位从只读输入变**原生 `<select>`**（notice 域裁定：编写模块下拉保持原生）。选项：「/（适用所有公司）」置顶 + `GET /companies` 全部公司，默认登录人公司。
- 非 admin：维持只读展示登录人公司。
- 载荷互斥两字段：`platformWide: true`（选「/」）/ `publisherCompanyId: <id>`（选具体公司且≠登录人公司时不传则走 stampFor）。

### 后端 create

- `CreateAnnouncementDto` + `platformWide?: boolean` / `publisherCompanyId?: string`。
- controller 仅 admin 尊重：`platformWide` → companyStamp 空（落 null）；`publisherCompanyId` → 公司不存在 400 `PUBLISHER_COMPANY_NOT_FOUND`，存在则按其 stamp；非 admin 传了忽略（防伪造，与公司选择器传参忽略先例一致）；都不传 → `stampFor(登录人)` 现状。
- update 不重写归属（现状）：发布单位仅新建时确定。

### 可见性与访问

- 列表/统计（list/stats/companyCounts）：非 admin 公司过滤放宽为「本公司 ∪ 平台级(null)」；admin 切换单公司视图不含平台级；未归属账号（`__no_company__` 哨兵）维持永假不放宽。
- `assertAnnouncementScope(id, user, platformReadable?)`：5 个 GET 端点（:id、attachments、bid-document、history、participants）传 true 放行 null；写端点默认拦（非 admin 对「/」公告只读）。

### 展示「/」

- :3005 `/notice/[id]` 详情、:3002 详情、:3002 列表卡×2、:3002 首页焦点位：companyName 为空 → 显示「/」。
- :3002 发布单位筛选下拉不动（「/」公告归入「全部单位」）；:3004 供应商端无发布单位行，不动。

### 测试

- API jest：纯函数三分支（announcementCompanyWhere / mayAccessAnnouncement / resolveCreateCompanyStamp）+ controller assertAnnouncementScope mock 行为 + 读源码钉「5 个 GET 传 true、写端点不传」。
- web 源码阅读用例：admin 才渲染 select、「/」选项、载荷字段、四端「/」兜底。

## 边界

- dev 库无 companyId=null 存量公告，无历史包袱；null 唯一新来源即「/」公告。
