# 企业简介 ≥50 字（全链同尺）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 供应商企业简介在注册/转正/补正/资料变更四条链路上统一「trim 后 ≥50 字、≤1000 字」，存量不追溯。

**Architecture:** 注册与补正走 DTO 装饰器（`@Transform` trim + `@MinLength(50)`）；转正走 `validateConvertToRegularPayload` 既有长度检查旁加下限；资料变更在两路由共用的 `createChangeRequest` 咽喉调一个小尺函数；:3004 向导与资料变更编辑器加前端校验与提示。

**Tech Stack:** NestJS 11 + class-validator/class-transformer（jest 单测）、Next.js 16（node:test 读源码用例）。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-14-company-profile-min-50-design.md`。

## Global Constraints

- 字数 = **去首尾空白后的长度**；上限 1000 既有不变；「必填」既有行为不变（2026-12-04）。
- **存量供应商不追溯**；Excel 批量导入不走校验管道、不受影响（`establishedDate` 先例）。
- 错误文案统一「企业简介不能少于 50 字」「企业简介不能超过 1000 字」；字段名「企业简介」不动。
- **并行会话在制改动（关键）**：本计划全部 7 个目标源文件 + 多数目标 spec 都带并行线未提交 hunk（注册域是对方主战场）。禁 `git add -A` / `git add .` / `git stash`；每个文件提交前走「git diff → 只留自有 hunk → git apply --cached」手术；`registration-wizard.tsx` 的校验块与对方新增行**相邻**，用 `-U0` 拆分法（见 Task 2 Step 5）。动手前逐一 `git status --short -- <file>` 复核；发现对方 hunk 已蔓延到目标行 ±3 行内且拆不开 → 报 BLOCKED。
- 共用加长夹具串（下称 LONG，54 字）：`主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。`
- 提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；命令在 `water-erp/` 下执行。

---

### Task 1: 后端四道闸 + 新测试 + 既有夹具加长（TDD）

**Files:**
- Create: `apps/api/src/supplier/company-profile-rule.util.ts`
- Create: `apps/api/src/supplier/company-profile-min-length.spec.ts`
- Modify: `apps/api/src/supplier/dto/register-supplier.dto.ts`（companyProfile 块 ~60-62）
- Modify: `apps/api/src/supplier/dto/correction-request.dto.ts`（:40）
- Modify: `apps/api/src/supplier/convert-to-regular.util.ts`（:118-120）
- Modify: `apps/api/src/supplier/supplier.service.ts`（createChangeRequest，performances 块后 ~3021）
- Modify（夹具加长）: `register-supplier-required-fields.spec.ts`（:21,:56）、`convert-to-regular.util.spec.ts`（:26）、`supplier.approve-convert-full.spec.ts`（:31,:106）、`convert-request.full-data.spec.ts`（:27）、`credit-step.dto.spec.ts`（registerPayload/correctionPayload 内全部 companyProfile 短串）、`apps/api/test/supplier.e2e-spec.ts`（:135,:196,:396,:503）

**Interfaces:**
- Produces: `assertCompanyProfileAcceptable(value: string): void`（`company-profile-rule.util.ts`，超出范围抛 `BadRequestException` code `COMPANY_PROFILE_TOO_SHORT`/`COMPANY_PROFILE_TOO_LONG`）；前端 `COMPANY_PROFILE_MIN = 50`（Task 2）。

- [ ] **Step 1: 写失败测试（新建两个文件）**

`apps/api/src/supplier/company-profile-rule.util.ts` 先建（测试要 import）：

```ts
import { BadRequestException } from '@nestjs/common';

/** 企业简介长度尺（2026-12-14 用户裁定「全链同尺」）：trim 后 ≥50、≤1000。
 *  注册/补正走 DTO 装饰器、转正走 convert-to-regular.util 的 inline 检查、
 *  资料变更走本函数——两条提交路由共用的 createChangeRequest 咽喉调用。 */
export const COMPANY_PROFILE_MIN = 50;
export const COMPANY_PROFILE_MAX = 1000;

export function assertCompanyProfileAcceptable(value: string): void {
  const v = value.trim();
  if (v.length < COMPANY_PROFILE_MIN) {
    throw new BadRequestException({ error: `企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`, code: 'COMPANY_PROFILE_TOO_SHORT' });
  }
  if (v.length > COMPANY_PROFILE_MAX) {
    throw new BadRequestException({ error: `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`, code: 'COMPANY_PROFILE_TOO_LONG' });
  }
}
```

`apps/api/src/supplier/company-profile-min-length.spec.ts`（转正 base 从 `convert-to-regular.util.spec.ts` 的 `fullPayload()` 原样拷来再换 companyProfile——不 import 对方 spec；补正 base 按 `correction-request.dto.ts` 的必填字段补齐）：

```ts
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisterSupplierDto } from './dto/register-supplier.dto';
import { CorrectionRequestDto } from './dto/correction-request.dto';
import { CONVERT_PAYLOAD_VERSION, validateConvertToRegularPayload } from './convert-to-regular.util';
import { assertCompanyProfileAcceptable } from './company-profile-rule.util';
import { stripComments } from '../../test/helpers/strip-comments';

/** 企业简介 ≥50 字（2026-12-14 全链同尺）：注册/补正/转正三处尺 + 资料变更咽喉。
 *  计长一律 trim 后；DTO 用 plainToInstance 走真转换管道——@Transform 的 trim 才会执行
 *  （register-supplier-required-fields.spec 的 Object.assign 直构不吃 Transform，那是既有口径）。 */
const LONG = '主营水利工程施工，持有水利水电工程施工总承包资质，业务覆盖河道整治、灌区配套与市政供排水工程，具备大型项目施工管理经验。';

describe('企业简介 ≥50 字（全链同尺，2026-12-14）', () => {
  describe('注册 RegisterSupplierDto', () => {
    const base: Record<string, unknown> = {
      name: '测试公司', creditCode: '91510000MA62K5XX0X', username: '91510000MA62K5XX0X',
      displayName: '张三', password: 'Test1234',
      registrationPhone: '13800138000', registrationCode: '123456',
      enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
      registeredAddress: '成都市', businessScope: '水利工程',
      establishedDate: '2016-05-01', companyProfile: LONG,
      socialInsuranceHeadcount: 25,
      contacts: [], qualifications: [], tags: ['物资供应'],
    };
    const errorsOf = (body: Record<string, unknown>) => validateSync(plainToInstance(RegisterSupplierDto, body));

    it('trim 后 50 字 → 通过', () => {
      expect(errorsOf({ ...base, companyProfile: `  ${'简'.repeat(50)}  ` })).toHaveLength(0);
    });
    it('49 字 → 拒绝且文案为「企业简介不能少于 50 字」', () => {
      const errs = errorsOf({ ...base, companyProfile: '简'.repeat(49) });
      expect(errs.some((e) => JSON.stringify(e.constraints).includes('企业简介不能少于 50 字'))).toBe(true);
    });
    it('空白凑数（49 字 + 首尾空格）→ trim 后不足 → 拒绝', () => {
      expect(errorsOf({ ...base, companyProfile: `   ${'简'.repeat(49)}   ` }).length).toBeGreaterThan(0);
    });
  });

  describe('补正 CorrectionRequestDto', () => {
    const base: Record<string, unknown> = {
      token: 'corr-token', name: '测试供应商有限公司', creditCode: '91510100MA6C8XY37A',
      enterpriseType: '有限责任公司', legalPerson: '张三', legalPersonIdCard: '510104199001011234',
      registeredAddress: '成都市高新区', businessScope: '水利工程施工',
    };
    const errorsOf = (body: Record<string, unknown>) => validateSync(plainToInstance(CorrectionRequestDto, body));

    it('不带企业简介 → 通过（可选口径不变）', () => {
      expect(errorsOf(base)).toHaveLength(0);
    });
    it('提供了 49 字 → 拒绝；50 字 → 通过', () => {
      expect(errorsOf({ ...base, companyProfile: '简'.repeat(49) }).length).toBeGreaterThan(0);
      expect(errorsOf({ ...base, companyProfile: '简'.repeat(50) })).toHaveLength(0);
    });
  });

  describe('转正 validateConvertToRegularPayload', () => {
    /** 从 convert-to-regular.util.spec.ts 的 fullPayload() 原样拷贝全部字段（schemaVersion/
     *  企业与业务/联系人/资质/业绩/银行账户……）成独立的 Record<string, unknown>，
     *  仅 companyProfile 用 LONG；拷贝时逐字段核对，不 import 对方 spec */
    const fullPayload = (): Record<string, unknown> => ({
      // …（拷贝字段）…
      companyProfile: LONG,
    });

    it('49 字 → 抛 incomplete「企业简介不能少于 50 字」', () => {
      expect(() => validateConvertToRegularPayload({ ...fullPayload(), companyProfile: '简'.repeat(49) } as any)).toThrow('企业简介不能少于 50 字');
    });
    it('50 字 → 通过（企业简介不再抛 incomplete）', () => {
      expect(() => validateConvertToRegularPayload({ ...fullPayload(), companyProfile: '简'.repeat(50) } as any)).not.toThrow();
    });
  });

  describe('资料变更尺 assertCompanyProfileAcceptable', () => {
    const codeOf = (fn: () => void): string | undefined => {
      try { fn(); return undefined; } catch (e: any) { return e?.response?.code; }
    };
    it('49 字 → TOO_SHORT；50 字 → 通过；1001 字 → TOO_LONG；空白凑数 → TOO_SHORT', () => {
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(49)))).toBe('COMPANY_PROFILE_TOO_SHORT');
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(50)))).toBeUndefined();
      expect(codeOf(() => assertCompanyProfileAcceptable('简'.repeat(1001)))).toBe('COMPANY_PROFILE_TOO_LONG');
      expect(codeOf(() => assertCompanyProfileAcceptable(`   ${'简'.repeat(49)}   `))).toBe('COMPANY_PROFILE_TOO_SHORT');
    });
  });

  describe('变更咽喉接线（读源码）', () => {
    it("createChangeRequest 对 companyProfile 字段调用尺函数", () => {
      const src = stripComments(readFileSync(new URL('./supplier.service.ts', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
      expect(src).toContain("if (dto.fieldName === 'companyProfile') assertCompanyProfileAcceptable(dto.newValue);");
    });
  });
});
```

（转正 base 的展开字段拷贝后若 50 字仍因其它必填抛错，按报错补齐字段——目标是「仅企业简介长度」这一变量。）

- [ ] **Step 2: 跑新测试确认红**

Run: `pnpm --filter api test -- company-profile-min-length`
Expected: FAIL——注册/补正 49 字仍通过、转正 49 字不抛、咽喉接线断言不在。

- [ ] **Step 3: 实现四道闸**

① `register-supplier.dto.ts` —— companyProfile 块替换为（`Transform` 从 class-transformer、`MinLength` 并入 class-validator 既有 import 行）：

```ts
  /** 企业简介（trim 后 ≥50 字、≤1000 字）。必填（2026-12-04），下限 2026-12-14「全链同尺」裁定；
   *  Excel 批量导入直调 service 不走校验管道，不受影响（establishedDate 同款先例） */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @IsNotEmpty({ message: '企业简介不能为空' }) @Matches(/\S/, { message: '企业简介不能为空' })
  @MinLength(50, { message: '企业简介不能少于 50 字' }) @MaxLength(1000)
  companyProfile: string;
```

② `correction-request.dto.ts` :40 替换为：

```ts
  /** 企业简介（2026-12-14 全链同尺）：可选，提供了就须 trim 后 ≥50 字、≤1000 字 */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @IsOptional() @MinLength(50, { message: '企业简介不能少于 50 字' }) @MaxLength(1000) companyProfile?: string;
```

③ `convert-to-regular.util.ts` :118-120 在两行长度检查之间插一行：

```ts
  const profile = requiredText(payload, 'companyProfile', '企业简介');
  if (profile.length < 50) throw incomplete('企业简介不能少于 50 字');
  if (profile.length > 1000) throw incomplete('企业简介不能超过 1000 字');
```

④ 变更咽喉——**两份独立实现各插一行**（评审修正：门户路由走 `SupplierPortalService.createChangeRequest`（~:1283-1337），与 `SupplierService.createChangeRequest`（~:2988）互不共用；spec §4 落点4 要求两条路由同尺）。两处均在各自 performances 闸块后、`captureChangeOldValue` 之前插：

```ts
    // 企业简介（2026-12-14 全链同尺）：新值提交即卡 trim 后 ≥50/≤1000——变更不能把简介改短到下限以下或清空
    if (dto.fieldName === 'companyProfile') assertCompanyProfileAcceptable(dto.newValue);
```

（两个文件 import 区各加 `import { assertCompanyProfileAcceptable } from '../supplier/company-profile-rule.util';`〔门户侧路径按实际相对位置〕；读源码绊线对两份源码各断言一次。）

- [ ] **Step 4: 既有夹具加长（同串替换，防既有用例被新尺打破）**

把下列各处的 companyProfile 短串换成 LONG（或 e2e 专用串）；**只换载荷值，不动断言结构**：

| 文件:行 | 旧值 → 新值 |
|---|---|
| `dto/register-supplier-required-fields.spec.ts:21,:56` | `'主营水利工程施工。'` → LONG |
| `convert-to-regular.util.spec.ts:26`（fullPayload 基底） | `'主营水利工程施工。'` → LONG |
| `supplier.approve-convert-full.spec.ts:31,:106` | `'主营水利工程施工。'` → LONG |
| `supplier-portal/convert-request.full-data.spec.ts:27` | `'主营水利工程施工。'` → LONG |
| `credit-step.dto.spec.ts` registerPayload（:22）与同文件 correctionPayload 里的 companyProfile | 短串 → LONG |
| `test/supplier.e2e-spec.ts:135,:196,:396` | `'E2E 测试企业简介。'` → `'E2E 测试企业简介：主营水利水电工程施工，具备大型项目施工管理经验，业务覆盖河道整治与市政供排水工程。'` |
| `test/supplier.e2e-spec.ts:503` | `'已补正'` → 同上一行的 e2e 专用串 |

**明确不动**（已核过，非过管道）：`supplier.correction.spec.ts:47`（Prisma 行 mock）、`supplier.import-excel.spec.ts`（导入不走管道且断言原值）、`procurements.sasac-extract.spec.ts`（只读）、`correction-diff.util.spec.ts`/`supplier-correction-diff.spec.ts`（null 快照）、`supplier-change-fields.spec.ts`（词表）、e2e :417（删键负例）。

- [ ] **Step 5: 跑受影响面确认绿**

Run: `pnpm --filter api test -- "company-profile-min-length|register-supplier-required|convert-to-regular|approve-convert-full|convert-request.full-data|credit-step|correction"`
Expected: 全绿（含既有套件在新夹具下）。再跑 `cd apps/api && npx tsc --noEmit`（并行线文件若红，按文件归因、不碰）。

- [ ] **Step 6: 提交（逐文件手术）**

对每个被改文件：`git diff -- <file> > /tmp/<file>.patch` → 编辑只留自有 hunk（对方 hunk = correction/registration/qualification/clause/credit 相关）→ `git apply --cached /tmp/<file>.patch`；**新建的两个文件直接 `git add`**。全部暂存后 `git diff --cached --stat` 核对清单（11 个文件、无并行线内容）再提交：

```bash
git commit -m "feat(supplier): 企业简介不少于50字全链同尺——注册/补正DTO+转正util+变更咽喉四道闸（spec 2026-12-14）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 前端——常量、向导校验与提示、资料变更校验（TDD）

**Files:**
- Modify: `apps/supplier-portal-next/src/constants/supplier.ts`（COMPANY_PROFILE_MAX 后 ~:42）
- Modify: `apps/supplier-portal-next/src/components/registration/registration-wizard.tsx`（import :37、校验 :801-802、placeholder :1504）
- Modify: `apps/supplier-portal-next/src/app/(main)/profile/page.tsx`（import :55、crSubmit :476 后）
- Create: `apps/supplier-portal-next/src/lib/__tests__/company-profile-min.test.ts`

**Interfaces:**
- Consumes: Task 1 已落地的后端口径（前端只做前置校验与提示，最终以后端为准）。
- Produces: `COMPANY_PROFILE_MIN = 50`（`@/constants/supplier`）。

- [ ] **Step 1: 写失败测试（新建读源码用例）**

```ts
/**
 * 企业简介 ≥50 字（2026-12-14 全链同尺）：向导第 2 步校验 + placeholder 提示 +
 * 资料变更提交前置校验 + 常量。弹窗与页面带路由跑不了行为测试，照本目录读源码范式断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const constants = flatOf(read("../../constants/supplier.ts"));
const wizard = flatOf(read("../../components/registration/registration-wizard.tsx"));
const profile = flatOf(read("../../app/(main)/profile/page.tsx"));

test("常量：COMPANY_PROFILE_MIN = 50，紧邻上限常量", () => {
  assert.ok(constants.includes("export const COMPANY_PROFILE_MIN = 50"));
});

test("向导：非空校验后加 ≥50 下限（在 ≤1000 上限之前）、trim 计长", () => {
  assert.ok(wizard.includes(
    'if (!basic.companyProfile.trim()) e.companyProfile = "请输入企业简介"; else if (basic.companyProfile.trim().length < COMPANY_PROFILE_MIN) e.companyProfile = `企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`; else if (basic.companyProfile.length > COMPANY_PROFILE_MAX) e.companyProfile = `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`;',
  ), "校验顺序：非空 → ≥50 → ≤1000");
  assert.ok(wizard.includes("COMPANY_PROFILE_MIN"), "向导引入常量");
});

test("向导：placeholder 写明「不少于 50 字」", () => {
  assert.ok(wizard.includes("简介企业基本情况、主营业务、生产能力、资质荣誉等（不少于 50 字，1000 字以内）"));
});

test("资料变更：提交前对企业简介新值前置校验", () => {
  assert.ok(profile.includes(
    'if (crFieldChanged.includes("companyProfile") && crForm.companyProfile.trim().length < COMPANY_PROFILE_MIN) { toast.warning(`企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`); return; }',
  ), "crSubmit 在改了企业简介时先卡下限");
  assert.ok(profile.includes("COMPANY_PROFILE_MIN"), "profile 页引入常量");
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/company-profile-min.test.ts`
Expected: FAIL（常量/校验/提示都还不存在）。

- [ ] **Step 3: 实现**

① `constants/supplier.ts`（`COMPANY_PROFILE_MAX = 1000` 之后）：

```ts
/** 企业简介字数下限（2026-12-14 全链同尺：注册/转正/补正/变更同一把尺，后端同限） */
export const COMPANY_PROFILE_MIN = 50
```

② `registration-wizard.tsx`：
- import 行（:37）加 `COMPANY_PROFILE_MIN`；
- 校验（:801-802）改为三段：

```ts
      if (!basic.companyProfile.trim()) e.companyProfile = "请输入企业简介";
      else if (basic.companyProfile.trim().length < COMPANY_PROFILE_MIN) e.companyProfile = `企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`;
      else if (basic.companyProfile.length > COMPANY_PROFILE_MAX) e.companyProfile = `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`;
```

- placeholder（:1504）：`简介企业基本情况、主营业务、生产能力、资质荣誉等（不少于 50 字，1000 字以内）`

③ `profile/page.tsx`：
- import（:55）加 `COMPANY_PROFILE_MIN`；
- `crSubmit` 的 `if (crMode === "basic") {` 分支内插（**评审修正：勿放在模式分叉之前**——`crFieldChanged` 跨页签存活，基本页签残留的短简介编辑会拦下银行/业绩提交；与 socialInsuranceHeadcount/creditCode 前置校验同处）：

```ts
    if (crFieldChanged.includes("companyProfile") && crForm.companyProfile.trim().length < COMPANY_PROFILE_MIN) {
      toast.warning(`企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`); return;
    }
```

- [ ] **Step 4: 跑测试确认绿 + 全门户回归**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/company-profile-min.test.ts` → PASS；
再 `pnpm --filter supplier-portal-next test` → 全绿（若 `registration-wizard-convert.test.ts` 等既有用例因种子值变红，按报错核对是否本改动所致：只允许因企业简介长度产生的红，将其种子值加长后绿）。

- [ ] **Step 5: 提交（wizard 用 -U0 拆分法）**

`constants/supplier.ts` 与 `profile/page.tsx` 用标准手术（diff → 留自有 hunk → apply --cached）。
**`registration-wizard.tsx` 相邻 hunk 拆法**：`git diff -U0 -- apps/supplier-portal-next/src/components/registration/registration-wizard.tsx > /tmp/wiz.patch` → 编辑：只保留你的三组 +/- 行（import 行改写、else-if 插入、placeholder 改写），删掉并行线全部纯新增组；hunk 头行号保持 git 给的 HEAD 基准不动 → `git apply --cached --unidiff-zero /tmp/wiz.patch`。应用失败则按 `git show HEAD:<file>` 的上下文手工重写这三个 hunk 再应用；再失败报 BLOCKED。
新测试文件直接 `git add`。核对暂存后提交：

```bash
git commit -m "feat(supplier-portal-next): 企业简介不少于50字——向导校验与提示+资料变更前置校验（spec 2026-12-14）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 收尾——verify、CLAUDE.md、记忆

**Files:**
- Verify: `pnpm verify`
- Modify: `CLAUDE.md`（供应商门户注册段「必填口径」句内）
- Modify（仓外记忆）: `~/.claude/projects/-Users-qihao-ERP2-ERP/memory/supplier-registration-materials-ruling.md`

- [ ] **Step 1: `pnpm verify` 并按文件归因**（本功能文件零红为达标；并行线在制文件的红记录不碰——上次已知 4 条属其改名中途）

- [ ] **Step 2: CLAUDE.md 补一句**（supplier-portal 注册段，「必填口径：」句中「国别/行政区域/详细地址、联系人六项全必填」之后）：

```
企业简介 trim 后不少于 50 字（2026-12-14 全链同尺——转正/补正（提供了就卡）/资料变更新值同限，存量不追溯）；
```

（CLAUDE.md 若带并行线未提交 hunk 同样手术提交；干净则直接 add。）

- [ ] **Step 3: 记忆更新**：在 `supplier-registration-materials-ruling.md` 末尾追加一段——2026-12-14 裁定：企业简介 ≥50 字全链同尺（注册 DTO @Transform+MinLength、转正 util、补正可选但提供了就卡、变更咽喉 `assertCompanyProfileAcceptable`、前端常量 COMPANY_PROFILE_MIN）；存量不补；Excel 导入不受影响；提交号待填。

- [ ] **Step 4: 汇报**：提交清单、verify 归因结论、并行线状态。

---

## Self-Review 记录

- **Spec 覆盖**：五落点（注册/转正/补正/变更/:3005 不改）→ Task 1 四道闸 + Task 2 前端；常量与文案 → Task 1/2；测试 → 新 spec + 夹具加长 + 前端读源码；CLAUDE.md/记忆 → Task 3。存量不追溯、Excel 不受影响为「不改」项，已在 Global Constraints 与夹具「明确不动」表钉住。
- **占位符扫描**：转正 fullPayload 拷贝处给了明确来源与逐字段核对指令（拷贝是防并行冲突的刻意选择，非 TBD）；其余代码完整。
- **类型一致性**：`assertCompanyProfileAcceptable(value: string): void` 与 service 调用/读源码断言逐字一致；前端 `COMPANY_PROFILE_MIN` 与测试断言逐字一致；测试断言的代码串与 Step 3 实现代码逐字一致（含全角标点）。
