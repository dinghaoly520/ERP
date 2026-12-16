# 全系统表述巡查·批次 0 与批次 1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按术语基线把共享包与各处标签表收成单源，再分十一片并行巡查全系统用户可见表述，改掉平台口径内的不一致。

**Architecture:** 批次 0 先让共享包成为标签的唯一来源（新增 `bidDocumentLabel`、补齐四张标签表），工作台、接口、移动端的同名标签表改为引用；批次 1 的每个巡查片在自己范围内「扫描 → 判定 → 改 → 同步测试 → 验证 → 写明细」，片与片之间不改对方的文件。子代理不提交，主会话逐片验证后提交。

**Tech Stack:** TypeScript、Next.js 16、NestJS 11；测试为 node:test（共享包与各门户）与 jest（接口）；巡查工具是一个只读的 Python 脚本。

**Spec:** `docs/superpowers/specs/2026-12-11-system-terminology-consistency-design.md`
**判定依据:** `docs/术语基线-平台口径与法规用语对照表.md`（下称「基线」）

## Global Constraints

- 判定优先级：历次用户裁定 → 共享包单源标签与按采购方式切换的规则 → 法规用语（只对法定文书，或平台没有既有口径时）→ 多数用法 → 都定不了的不改，进待裁定清单。
- 平台既有功能名、导航名、已裁定的口径不动；基线第 5 节的例外不改。
- 不动：枚举值、错误码、接口字段、路由、代码标识符；对外接口的术语（阳光采购平台、国资监管、水利厅的表名与列名）；docx 占位符名；数据库存量数据；历史 spec、plan、缺陷证据；没触到的代码注释。
- 文书生成文本本批次不动，留给《批次 2 计划》：`apps/api/src/tender-write/tender-write.template.ts` 里生成文书的替换文本、`apps/web/src/components/tender-write/announcement-preview-document.tsx` 与 `tender-preview-document.tsx` 里的文书正文、`apps/api/src/bid/bid-sign-packet.service.ts` 与 `opening-sign.service.ts` 的文书文本、`apps/supplier-portal-next/src/constants/agreement.ts`。
- 「投标方提交的文件」在界面、提示、通知里按采购方式切换：公开招标、邀请招标叫「标书」，其余叫「响应文件」，经 `bidDocumentLabel` 取词；「投标文件」不再在界面出现；拿不到采购方式的通用文本改成不含这个词的说法。「标书」只指供应商投递的文件；「下载标书」这类指采购人文件的写法改成「招标文件」或「采购文件」（`tenderDocumentLabel`）。
- 测试同步改，不为过测试放宽断言。`scripts/copy-lint-baseline.txt` 只减不增。
- 行号仅参考：工作区另有 79 处未提交改动，定位一律用原文片段。
- macOS：`grep` 没有 `-P`，扫描一律用 `scripts/term-sweep.py`。
- 子代理不提交、不改范围外的文件；规范检查只对改过的文件跑，不带自动修复（`apps/api` 的 `lint` 脚本自带 `--fix`，不要整包跑）。
- 每个 `@Roles`、每个错误码都不动；只改引号里的中文。

## 用语与工具

**「用户可见」指**：JSX 文本、`title`/`label`/`placeholder`/`aria-label`/`alt`、空态与校验提示、toast 与确认弹窗、接口异常文案与校验消息、站内通知与短信模板、导出文件的表头、给模型或知识库用的中文说明。`console.`、`logger.` 的日志行不算。

**`scripts/term-sweep.py`**（Task 1 创建）：

```bash
python3 -I scripts/term-sweep.py '<正则>' <目录或文件>... [--tests]
```

列出命中正则、且疑似用户可见的行（跳过注释与日志行；默认跳过测试文件）。判定是近似的，命中的行要逐条回看上下文。

## 文件结构

| 文件 | 职责 |
|---|---|
| `scripts/term-sweep.py` | 新建。巡查用的只读扫描器 |
| `docs/术语巡查台账-2026-12.md` | 新建。总台账：各片状态、待裁定清单、部署事项、遗留 |
| `docs/术语巡查-2026-12/P*.md` | 新建。每片一份明细：已改清单、待裁定、没改的及原因、验证结果 |
| `packages/shared/src/procurement-method-label.ts` | 新增 `bidDocumentLabel` |
| `packages/shared/src/constants.ts` | `PMI_STAGE_LABEL` 改齐；新增 `ROLE_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABEL`、`CONTRACT_STATUS_LABEL` |
| `apps/web/src/lib/{api/bid.ts,role-labels.ts,api/contract.ts,types/project-management.ts,history-export.ts,operation-log-view.ts}` | 标签表改为引用共享包；门户名改齐 |
| `apps/api/src/assistant/tools/labels.ts`、`project-management/pmi-step-analysis-sources.ts`、`logging/labels.ts`、`auth/{port-roles.ts,port-routes.ts}` | 同上 |
| `apps/mobile-portal/src/app/(main)/layout.tsx`、`lib/api/supplier.ts`、`app/(main)/dashboard/page.tsx` | 同上 |
| 8 个门户与 `apps/api/src` 里的中文字符串 | 批次 1 逐片巡查 |

---

## 巡查片通用步骤

Task 6 到 Task 16 每一片都按下面的顺序走。主会话派发时把这一节随任务一并交给执行者。

- **S0 读基线**：通读 `docs/术语基线-平台口径与法规用语对照表.md`，重点是第 2、3、5 节。
- **S1 记基线**：先跑本片的测试命令，把失败的用例名记到明细文件开头。工作区里别人的未提交改动可能本来就有红的，不算自己的。
- **S2 扫描**：对范围目录逐个词族跑 `python3 -I scripts/term-sweep.py '<正则>' <目录…>`，再对测试跑一遍带 `--tests` 的。每条命中判断三件事：是不是用户可见；属于基线哪一行；改、不改、还是进待裁定。
- **S3 必做清单**：按原文片段定位，逐条落地。
- **S4 按方式切换**：拿得到项目采购方式的，用 `bidDocumentLabel` 与 `tenderDocumentLabel`（从 `@water-erp/shared` 引入）；只服务单一方式的页面直接写定词；拿不到方式的改写句子。
- **S5 同步测试**：范围里的测试钉住了旧文案的，同步改。只改术语，不动其他断言。
- **S6 验证**：类型检查、本片测试、对改过的文件跑规范检查；与 S1 的基线对比，不新增失败。范围外文件的报错不归自己，重跑一次仍在就记进明细。
- **S7 写明细**：`docs/术语巡查-2026-12/<片>.md`，四节——「已改清单」（表格：文件｜原文｜改后｜依据）、「待裁定」（位置｜现状｜建议｜为什么没改）、「没改的及原因」、「验证结果」（命令、通过数、失败数、与基线对比）。
- **S8 交回**：不提交。给主会话的摘要不超过 400 字：改了多少处、待裁定几条、验证结果。

**词族清单**（正则按 Python `re` 语法）：

| 族 | 正则 | 对应基线 |
|---|---|---|
| F1 评标与评审 | `评审专家\|评审报告\|评审组长\|评审标准\|评审委员会\|评审组\|评委\|评标小组\|评标专家组\|评审项目\|评审工作\|评审中\|评审时限` | 3.2 |
| F2 获胜方与金额 | `中标单位\|中标供应商\|中标方\|成交人\|拟中标人\|成交供应商\|中标价` | 3.1、3.7 |
| F3 文件 | `标书\|投标文件\|响应文件\|谈判文件` | 2、3.3 |
| F4 截止 | `截标\|递交截止\|提交截止\|报名截止\|投标截止日` | 3.4 |
| F5 主体 | `采购单位\|招标单位\|项目单位\|甲方\|业主\|投标单位\|投标方\|投标供应商\|供应商单位\|采购人代表` | 3.1 |
| F6 动作与状态 | `递交\|参与意向\|确认参与\|投标意向\|撤销申请\|已撤销\|评标启动\|开始评标\|评标延期\|延期开标\|推迟开标` | 3.4 |
| F7 其他过程词 | `答疑\|质疑\|唱标记录\|唱标表\|成交通知书\|中标通知(?![书])\|身份认证\|身份验证` | 3.3、3.4 |
| F8 标签与门户名 | `采购管理端\|公共门户\|开评标端\|已流标\|待开放投标\|在办\|预成交公示\|澄清修改公告\|履行结果公告\|U 盾\|监督员\|公示期限\|发布日期\|公示截止\|资质要求\|口令\|操作记录\|中标价格\|已退回\|已拒绝` | 3.5 至 3.7 |
| F9 自称 | `本平台\|本系统\|平台\|系统` | 3.6（只查同一句里混用） |
| F10 次要 | `\([^)]*[一-龥][^)]*\)`、`轮询\|后端\|自动保存\|留痕` | 4.5（只修明显的） |

---

### Task 1: 巡查工具与台账骨架

**Files:**
- Create: `scripts/term-sweep.py`
- Create: `docs/术语巡查台账-2026-12.md`
- Create: `docs/术语巡查-2026-12/.gitkeep`

**Interfaces:**
- Produces: 命令 `python3 -I scripts/term-sweep.py '<正则>' <目录或文件>... [--tests]`，输出 `路径:行号: 行内容`。

- [ ] **Step 1: 写扫描器**

`scripts/term-sweep.py`：

```python
#!/usr/bin/env python3
"""术语巡查用的行级扫描器（2026-12-11 全系统表述巡查）。

列出源码里命中正则、且疑似用户可见的行：
  - 跳过注释行与块注释内部，跳过 console./logger. 的日志行；
  - 默认跳过测试文件（*.test.*、*.spec.*、__tests__、test/、tests/），加 --tests 连测试一起列；
  - 只看 .ts/.tsx/.js/.jsx/.mjs，不进 node_modules、.next、dist、coverage。

用法：
  python3 -I scripts/term-sweep.py '<正则>' <目录或文件>... [--tests]
正则按 Python re 语法写，中文按字面写。只读，不写任何文件。
「用户可见」是近似判定：命中的行要逐条回看上下文。
"""
import os
import re
import sys

SKIP_DIRS = {'node_modules', '.next', 'dist', 'coverage', '.git'}
TEST_RE = re.compile(r'(\.test\.|\.spec\.|/__tests__/|(^|/)tests?/)')
LOG_RE = re.compile(r'\b(console\.|logger\.|this\.log\.)')


def is_test(path):
    return bool(TEST_RE.search(path))


def walk(target):
    if os.path.isfile(target):
        yield target
        return
    for root, dirs, files in os.walk(target):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if name.endswith(('.ts', '.tsx', '.js', '.jsx', '.mjs')):
                yield os.path.join(root, name)


def main():
    args = sys.argv[1:]
    with_tests = '--tests' in args
    args = [a for a in args if a != '--tests']
    if len(args) < 2:
        print(__doc__)
        sys.exit(2)
    pattern = re.compile(args[0])
    for target in args[1:]:
        for path in walk(target):
            if not with_tests and is_test(path):
                continue
            try:
                with open(path, encoding='utf-8') as fh:
                    lines = fh.read().split('\n')
            except (OSError, UnicodeDecodeError):
                continue
            in_block = False
            for number, line in enumerate(lines, 1):
                stripped = line.strip()
                if in_block:
                    if '*/' in stripped:
                        in_block = False
                    continue
                if stripped.startswith('//') or stripped.startswith('*') or stripped.startswith('/*'):
                    if stripped.startswith('/*') and '*/' not in stripped:
                        in_block = True
                    continue
                if not pattern.search(line) or LOG_RE.search(line):
                    continue
                print(f'{path}:{number}: {stripped[:220]}')


if __name__ == '__main__':
    main()
```

- [ ] **Step 2: 验证扫描器**

工作目录 `water-erp/`。

```bash
python3 -I scripts/term-sweep.py '评审报告' apps/expert-portal/src
python3 -I scripts/term-sweep.py '截标' apps/assistant/src/components
python3 -I scripts/term-sweep.py '评审' apps/expert-portal/src | wc -l
python3 -I scripts/term-sweep.py '评审' apps/expert-portal/src --tests | wc -l
```

预期：第一条里有 `apps/expert-portal/src/components/evaluate/report-step.tsx`；第二条里有 `assistant-home.tsx` 的三行；第四条的行数大于第三条（多出 `__tests__/` 下的测试文件）。注释行（`app/bidding-hall` 里那行 `截标=开标前间隔常量`）不出现在结果里。

- [ ] **Step 3: 写总台账骨架**

`docs/术语巡查台账-2026-12.md`：

```markdown
# 术语巡查台账（2026-12）

依据：[术语基线-平台口径与法规用语对照表](术语基线-平台口径与法规用语对照表.md)、[设计](superpowers/specs/2026-12-11-system-terminology-consistency-design.md)。
各片明细在 `术语巡查-2026-12/`。图例：☐ 未开始 · ◐ 进行中 · ☑ 已完成 · ⚠ 有待裁定。

## 批次 0：共享包与标签单源化

| 任务 | 内容 | 状态 | 提交 |
|---|---|---|---|
| Task 2 | `bidDocumentLabel`、四张标签表 | ☐ | |
| Task 3 | 工作台标签表改引用 | ☐ | |
| Task 4 | 接口标签表改引用 | ☐ | |
| Task 5 | 移动端标签表改引用 | ☐ | |

## 批次 1：十一片并行

| 片 | 范围 | 状态 | 改动处数 | 待裁定 | 提交 |
|---|---|---|---|---|---|
| P1 | 信息门户、大屏 | ☐ | | | |
| P2 | 供应商门户 | ☐ | | | |
| P3 | 工作台甲 | ☐ | | | |
| P4 | 工作台乙 | ☐ | | | |
| P5 | 专家门户 | ☐ | | | |
| P6 | 开评标管理端 | ☐ | | | |
| P7 | 移动端 | ☐ | | | |
| P8 | 水叮当与 AI 文案 | ☐ | | | |
| P9 | 接口甲 | ☐ | | | |
| P10 | 接口乙 | ☐ | | | |
| P11 | 接口丙 | ☐ | | | |

## 待裁定清单

（各片汇总，逐批请用户裁定）

| # | 位置 | 现状 | 建议 | 来源片 |
|---|---|---|---|---|

## 部署事项

## 遗留

## 与原有未提交改动重叠的文件

（这批文件本次也改了，但不并入本次提交，等那批改动提交时一起带走）
```

- [ ] **Step 4: 留存原有未提交改动的清单**

```bash
mkdir -p /tmp/term-sweep && git -C /Users/qihao/ERP2/ERP status --porcelain > /tmp/term-sweep/pre-dirty.txt
```

主会话提交各片时用它比对，重叠的文件不 `git add`。

- [ ] **Step 5: Commit（主会话）**

```bash
git add scripts/term-sweep.py "docs/术语巡查台账-2026-12.md" docs/术语巡查-2026-12/.gitkeep
git commit -m "chore(copy): 术语巡查扫描器与台账骨架（2026-12-11 全系统表述巡查）"
```

---

### Task 2: 共享包——bidDocumentLabel 与标签补齐

**Files:**
- Modify: `packages/shared/src/procurement-method-label.ts`
- Modify: `packages/shared/src/constants.ts`
- Modify: `packages/shared/src/__tests__/procurement-method-label.test.ts`
- Create: `packages/shared/src/__tests__/label-tables.test.ts`

**Interfaces:**
- Produces: `bidDocumentLabel(procurementMethod: string | null | undefined): string`；`ROLE_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABEL`、`CONTRACT_STATUS_LABEL`（都是 `Record<string, string>`）；`PMI_STAGE_LABEL` 多出 `DIRECT_PURCHASE_FILING`，`PUBLIC_ANNOUNCEMENT` 改为「采购公告公示」。

- [ ] **Step 1: 写失败的用例**

在 `packages/shared/src/__tests__/procurement-method-label.test.ts` 的 import 里加上 `bidDocumentLabel`，文件末尾追加：

```ts
test('法定招标方式 → 标书（2026-12-11 裁定：界面按采购方式切换）', () => {
  for (const m of LEGAL_TENDER_METHODS) {
    assert.equal(bidDocumentLabel(m), '标书', m);
  }
});

test('非招标方式 → 响应文件', () => {
  const extra = ['框架协议采购', '询价', '竞争性磋商'];
  for (const m of [...KNOWN_NON_TENDER_METHODS, ...extra]) {
    assert.equal(bidDocumentLabel(m), '响应文件', m);
  }
});

test('未知/缺失值 → 响应文件（与 tenderDocumentLabel 的默认同向）', () => {
  assert.equal(bidDocumentLabel('邀请招标（二次）'), '响应文件');
  assert.equal(bidDocumentLabel(''), '响应文件');
  assert.equal(bidDocumentLabel(null), '响应文件');
  assert.equal(bidDocumentLabel(undefined), '响应文件');
});
```

新建 `packages/shared/src/__tests__/label-tables.test.ts`：

```ts
// 标签单源锁（2026-12-11）：改这里的标签先改 docs/术语基线-平台口径与法规用语对照表.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PMI_STAGE_LABEL, ROLE_LABEL, PROJECT_MANAGEMENT_STATUS_LABEL, CONTRACT_STATUS_LABEL, STAGE_LABEL,
} from '../constants';

test('项目管理阶段：采购公告公示、直接采购备案表（与 progress.service 同口径）', () => {
  assert.equal(PMI_STAGE_LABEL.PUBLIC_ANNOUNCEMENT, '采购公告公示');
  assert.equal(PMI_STAGE_LABEL.DIRECT_PURCHASE_FILING, '直接采购备案表');
});

test('投标项目阶段：共享包六名（2026-12-11 裁定）', () => {
  assert.deepEqual(STAGE_LABEL, {
    DOWNLOAD: '文件下载', SUBMIT: '加密投递', OPENING: '在线开标',
    EVALUATING: '专家评标', ARCHIVED: '资料归档', ABORTED: '流标',
  });
});

test('角色名：评标专家、开标主持（评标为名）', () => {
  assert.deepEqual(ROLE_LABEL, {
    admin: '管理员', leader: '领导', staff: '员工', bid_host: '开标主持', bid_expert: '评标专家', supplier: '供应商',
  });
});

test('项目管理状态与合同状态：与工作台页面同一套', () => {
  assert.deepEqual(PROJECT_MANAGEMENT_STATUS_LABEL, {
    ACTIVE: '进行中', ARCHIVED: '已归档', RECYCLED: '已移除', TERMINATED: '已终止',
  });
  assert.deepEqual(CONTRACT_STATUS_LABEL, {
    drafting: '草拟', internal_review: '内审中', approved_for_signing: '内审通过·待签署',
    signed: '已签署', performing: '履行中', accepted: '已验收', terminated: '已终止',
  });
});
```

- [ ] **Step 2: 跑用例确认失败**

```bash
pnpm --filter @water-erp/shared test
```

预期：新用例失败（`bidDocumentLabel` 未定义、`ROLE_LABEL` 不存在、`PUBLIC_ANNOUNCEMENT` 仍是「公告公示」）。

- [ ] **Step 3: 实现**

`packages/shared/src/procurement-method-label.ts` 末尾追加：

```ts
/** 投标方提交的文件在界面上的称谓（2026-12-11 用户裁定）：法定招标方式→「标书」，
 *  其余（含未知/缺失）→「响应文件」；「投标文件」只留在法定文书正文，不出现在界面。
 *  「标书」只指供应商投递的文件——采购人发出的文件走 tenderDocumentLabel。 */
export function bidDocumentLabel(procurementMethod: string | null | undefined): string {
  return (LEGAL_TENDER_METHODS as readonly string[]).includes(procurementMethod ?? '')
    ? '标书'
    : '响应文件';
}
```

`packages/shared/src/constants.ts` 的 `PMI_STAGE_LABEL` 整段替换，并在它后面新增三张表：

```ts
export const PMI_STAGE_LABEL: Record<string, string> = {
  PROCUREMENT_DEMAND: '采购需求',
  INITIATION: '采购立项',
  TENDER_DOCUMENT: '采购文件',
  SUPPLIER_INVITATION: '供应商邀请',
  PUBLIC_ANNOUNCEMENT: '采购公告公示', // 2026-12-11：与 progress.service 的 STAGE_LABELS 同口径（2026-11-03 裁定）
  EXPERT_SELECTION: '专家抽取',
  BID_EVALUATION: '开标评标',
  AWARD_DECISION: '定标',
  CONTRACT: '合同',
  DIRECT_PURCHASE_FILING: '直接采购备案表',
  ARCHIVED: '已归档',
};

/* ── 角色名（登录角色；日志里的「匿名」另算）——工作台、接口日志、移动端同一套 ── */
export const ROLE_LABEL: Record<string, string> = {
  admin: '管理员',
  leader: '领导',
  staff: '员工',
  bid_host: '开标主持',
  bid_expert: '评标专家',
  supplier: '供应商',
};

/* ── 项目管理项状态（「回收站」是入口的名字，不是状态名） ── */
export const PROJECT_MANAGEMENT_STATUS_LABEL: Record<string, string> = {
  ACTIVE: '进行中',
  ARCHIVED: '已归档',
  RECYCLED: '已移除',
  TERMINATED: '已终止',
};

/* ── 合同状态 ── */
export const CONTRACT_STATUS_LABEL: Record<string, string> = {
  drafting: '草拟',
  internal_review: '内审中',
  approved_for_signing: '内审通过·待签署',
  signed: '已签署',
  performing: '履行中',
  accepted: '已验收',
  terminated: '已终止',
};
```

同文件里 `EXPERT_ROLE` 上方那行注释「评审专家角色」改成「评标专家角色」（触到了才改注释，其余旧注释不动）。

- [ ] **Step 4: 跑用例确认通过，并重建 dist**

```bash
pnpm --filter @water-erp/shared test && pnpm --filter @water-erp/shared build
```

预期：全部通过。

- [ ] **Step 5: 交回主会话提交**

```bash
git add packages/shared/src/procurement-method-label.ts packages/shared/src/constants.ts \
  packages/shared/src/__tests__/procurement-method-label.test.ts packages/shared/src/__tests__/label-tables.test.ts
git commit -m "feat(shared): 新增 bidDocumentLabel，项目管理阶段/角色名/项目管理状态/合同状态四张标签表收进共享包（2026-12-11 用户裁定）"
```

---

### Task 3: 工作台标签表改引用共享包

**Files:**
- Modify: `apps/web/src/lib/api/bid.ts`
- Modify: `apps/web/src/lib/role-labels.ts`
- Modify: `apps/web/src/app/(main)/notifications/page.tsx`（只动 `ROLE_CN`）
- Modify: `apps/web/src/lib/api/contract.ts`（只动 `CONTRACT_STATUS_LABEL`）
- Modify: `apps/web/src/lib/types/project-management.ts`（只动 `PROJECT_MANAGEMENT_STATUS_LABELS`）
- Modify: `apps/web/src/lib/history-export.ts`、`apps/web/src/lib/operation-log-view.ts`（只动门户名）
- Test: `apps/web/src/lib/history-export.test.ts`、`apps/web/src/lib/operation-log-view.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `STAGE_LABEL`、`ROLE_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABEL`、`CONTRACT_STATUS_LABEL`。
- Produces: 导出名不变（`BID_STAGE_LABELS`、`ROLE_LABELS`、`CONTRACT_STATUS_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABELS`），调用方零改动。

- [ ] **Step 1: 记基线**

```bash
pnpm --filter web test 2>&1 | tail -40
```

把失败的用例名记下来。

- [ ] **Step 2: 改测试里钉住的门户名**

`history-export.test.ts` 里的 `彭强 · 员工 · 采购管理端` 改成 `彭强 · 员工 · 采购管理工作台`；`operation-log-view.test.ts` 里的 `"采购管理端"` 改成 `"采购管理工作台"`。

- [ ] **Step 3: 标签表改引用**

`apps/web/src/lib/api/bid.ts`：文件顶部加 `import { STAGE_LABEL } from '@water-erp/shared';`，`BID_STAGE_LABELS` 的字面表整段换成：

```ts
/** 投标项目阶段名——共享包单源（2026-12-11 裁定用共享包六名，原「待开放投标／投标中…」一套废弃） */
export const BID_STAGE_LABELS: Record<BidStage, string> = STAGE_LABEL;
```

`apps/web/src/lib/role-labels.ts` 整个文件换成：

```ts
import type { AuthRole } from '@/lib/api/auth';
import { ROLE_LABEL } from '@water-erp/shared';

/** 角色名——共享包单源，与接口日志里叫同一个名字 */
export const ROLE_LABELS: Record<AuthRole, string> = ROLE_LABEL;
```

`apps/web/src/app/(main)/notifications/page.tsx`：删掉 `const ROLE_CN: Record<string, string> = { … }` 那一行，三处 `ROLE_CN[` 改成 `ROLE_LABELS[`，从 `@/lib/role-labels` 引入 `ROLE_LABELS`。

`apps/web/src/lib/api/contract.ts`：`CONTRACT_STATUS_LABEL` 的字面表换成 `export const CONTRACT_STATUS_LABEL: Record<ContractStatus, string> = SHARED_CONTRACT_STATUS_LABEL;`，import 写成 `import { CONTRACT_STATUS_LABEL as SHARED_CONTRACT_STATUS_LABEL } from '@water-erp/shared';`。

`apps/web/src/lib/types/project-management.ts`：`PROJECT_MANAGEMENT_STATUS_LABELS` 的字面表换成 `export const PROJECT_MANAGEMENT_STATUS_LABELS: Record<ProjectManagementItemStatus, string> = SHARED_PMI_STATUS_LABEL;`，同样用别名引入 `PROJECT_MANAGEMENT_STATUS_LABEL`。

`apps/web/src/lib/history-export.ts` 与 `apps/web/src/lib/operation-log-view.ts` 里的门户名表：`采购管理端` → `采购管理工作台`，`开评标端` → `开评标管理端`。

- [ ] **Step 4: 验证**

```bash
pnpm --filter web exec tsc --noEmit
pnpm --filter web test 2>&1 | tail -40
```

预期：类型检查通过；测试失败数不超过 Step 1 的基线。

- [ ] **Step 5: 把不改的写进台账**

在 `docs/术语巡查台账-2026-12.md` 的「待裁定清单」加一行：工作台侧栏与登录页的品牌行「蜀水云采·采购管理端」（`apps/web/src/components/app-shell.tsx`、`components/login/login-experience.tsx` 两处）是否随门户名改成「采购管理工作台」——建议保留品牌行不动。

- [ ] **Step 6: 交回主会话提交**

```bash
git add apps/web/src/lib/api/bid.ts apps/web/src/lib/role-labels.ts "apps/web/src/app/(main)/notifications/page.tsx" \
  apps/web/src/lib/api/contract.ts apps/web/src/lib/types/project-management.ts apps/web/src/lib/history-export.ts \
  apps/web/src/lib/operation-log-view.ts apps/web/src/lib/history-export.test.ts apps/web/src/lib/operation-log-view.test.ts
```

---

### Task 4: 接口标签表改引用共享包

**Files:**
- Modify: `apps/api/src/assistant/tools/labels.ts`
- Modify: `apps/api/src/project-management/pmi-step-analysis-sources.ts`（只动三张标签表）
- Modify: `apps/api/src/logging/labels.ts`
- Modify: `apps/api/src/auth/port-roles.ts`、`apps/api/src/auth/port-routes.ts`
- Modify: `apps/api/src/assistant/tools/{bid,pmi,global-overview,cockpit}.tool.ts` 里写死的标签与「在办」
- Test: `apps/api/src/assistant/tools/*.spec.ts`、`apps/api/src/assistant/card-gate.spec.ts`、`apps/api/src/auth/port-routes.spec.ts`、`apps/api/src/logging/{log-format.util,app-logger}.spec.ts`
- Create: `apps/api/src/assistant/tools/labels.spec.ts`、`apps/api/src/progress/progress.stage-labels.spec.ts`

**Interfaces:**
- Consumes: Task 2 的全部导出。
- Produces: `labels.ts` 的导出名不变；`keyOfLabel` 认旧叫法。

- [ ] **Step 1: 记基线**

```bash
pnpm --filter api exec jest src/assistant src/logging src/auth/port-routes.spec.ts src/project-management/pmi-step 2>&1 | tail -40
```

- [ ] **Step 2: 写失败的用例**

新建 `apps/api/src/assistant/tools/labels.spec.ts`：

```ts
import { keyOfLabel, ANNOUNCEMENT_TYPE_LABEL, PMI_STATUS_LABEL, STAGE_LABEL, CONTRACT_STATUS_LABEL } from './labels';

describe('助手标签单源（2026-12-11）', () => {
  it('投标阶段与共享包六名一致', () => {
    expect(STAGE_LABEL.ABORTED).toBe('流标');
  });

  it('项目管理状态与合同状态取工作台的标签', () => {
    expect(PMI_STATUS_LABEL.ACTIVE).toBe('进行中');
    expect(PMI_STATUS_LABEL.RECYCLED).toBe('已移除');
    expect(CONTRACT_STATUS_LABEL.drafting).toBe('草拟');
  });

  it('「中标公告」反查落在在用的 WIN_BID_NOTICE，不落到已退役的 PRE_WIN_NOTICE', () => {
    expect(keyOfLabel(ANNOUNCEMENT_TYPE_LABEL, '中标公告')).toBe('WIN_BID_NOTICE');
  });

  it('旧叫法与入口名仍能反查：在办→ACTIVE、回收站→RECYCLED', () => {
    expect(keyOfLabel(PMI_STATUS_LABEL, '在办')).toBe('ACTIVE');
    expect(keyOfLabel(PMI_STATUS_LABEL, '回收站')).toBe('RECYCLED');
  });
});
```

新建 `apps/api/src/progress/progress.stage-labels.spec.ts`：

```ts
import { PMI_STAGE_LABEL } from '@water-erp/shared';
import { STAGE_LABELS } from './progress.service';

describe('项目管理阶段名单源（2026-12-11）', () => {
  it('共享包 PMI_STAGE_LABEL 与 progress.service 的 STAGE_LABELS 同名', () => {
    for (const [key, label] of Object.entries(STAGE_LABELS)) {
      expect(PMI_STAGE_LABEL[key]).toBe(label);
    }
    for (const [key, label] of Object.entries(PMI_STAGE_LABEL)) {
      if (key === 'ARCHIVED') continue; // 已归档是收尾后的展示位，不是流程阶段
      expect(STAGE_LABELS[key as keyof typeof STAGE_LABELS]).toBe(label);
    }
  });
});
```

- [ ] **Step 3: 跑用例确认失败**

```bash
pnpm --filter api exec jest src/assistant/tools/labels.spec.ts src/progress/progress.stage-labels.spec.ts
```

- [ ] **Step 4: 改标签表**

`apps/api/src/assistant/tools/labels.ts`：文件顶部加

```ts
import {
  STAGE_LABEL as SHARED_STAGE_LABEL,
  SUPPLIER_STATUS_LABEL as SHARED_SUPPLIER_STATUS_LABEL,
  ANNOUNCEMENT_TYPE_LABELS,
  NOTIFICATION_LABEL,
  PROJECT_MANAGEMENT_STATUS_LABEL as SHARED_PMI_STATUS_LABEL,
  CONTRACT_STATUS_LABEL as SHARED_CONTRACT_STATUS_LABEL,
} from '@water-erp/shared';
```

把 `PMI_STATUS_LABEL`、`STAGE_LABEL`、`CONTRACT_STATUS_LABEL`、`SUPPLIER_STATUS_LABEL` 四张字面表换成：

```ts
/** PMI 项目状态——共享包单源，与工作台项目卡同一套名字 */
export const PMI_STATUS_LABEL: Record<string, string> = SHARED_PMI_STATUS_LABEL;

/** 投标项目阶段——共享包六名 */
export const STAGE_LABEL: Record<string, string> = SHARED_STAGE_LABEL;

/** 合同状态——共享包单源 */
export const CONTRACT_STATUS_LABEL: Record<string, string> = SHARED_CONTRACT_STATUS_LABEL;

export const SUPPLIER_STATUS_LABEL: Record<string, string> = SHARED_SUPPLIER_STATUS_LABEL;
```

`ANNOUNCEMENT_TYPE_LABEL` 换成：

```ts
/** 公告类型——共享包单源。WIN_BID_NOTICE 排在最前：「中标公告」这个名字它和已退役的
 *  PRE_WIN_NOTICE 共用（2026-09-09 拍板并入），按标签反查时要落在在用的键上。 */
export const ANNOUNCEMENT_TYPE_LABEL: Record<string, string> = {
  WIN_BID_NOTICE: ANNOUNCEMENT_TYPE_LABELS.WIN_BID_NOTICE,
  ...ANNOUNCEMENT_TYPE_LABELS,
};
```

`NOTIFICATION_TYPE_LABEL` 换成 `export const NOTIFICATION_TYPE_LABEL: Record<string, string> = { ...NOTIFICATION_LABEL };`。

`keyOfLabel` 换成：

```ts
/** 旧叫法与入口名 → 现行标签。标签改齐后模型仍可能沿用旧词（状态原叫「在办」，
 *  「回收站」是入口名），反查不到会被当成不过滤，答非所问。 */
const LABEL_SYNONYMS: Record<string, string> = { 在办: '进行中', 回收站: '已移除' };

export function keyOfLabel(map: Record<string, string>, input: string): string | undefined {
  const looked = LABEL_SYNONYMS[input] ?? input;
  if (looked in map) return looked;
  const exact = Object.entries(map).find(([, label]) => label === looked);
  if (exact) return exact[0];
  const partial = Object.entries(map).find(([, label]) => label.includes(looked) || looked.includes(label));
  return partial?.[0];
}
```

`apps/api/src/project-management/pmi-step-analysis-sources.ts`：`BP_STAGE_LABELS`、`ANN_TYPE_LABELS`、`CONTRACT_STATUS_LABELS` 三张字面表换成对共享包的引用（`import { STAGE_LABEL, ANNOUNCEMENT_TYPE_LABELS, CONTRACT_STATUS_LABEL } from '@water-erp/shared';`，`const BP_STAGE_LABELS: Record<string, string> = STAGE_LABEL;`，其余同理），常量名不变。

`apps/api/src/logging/labels.ts`：

```ts
import { ROLE_LABEL } from '@water-erp/shared';

export const ROLE_LABEL_ZH: Record<string, string> = { ...ROLE_LABEL, anonymous: '匿名' };

export const PORTAL_LABEL_ZH: Record<string, string> = {
  web: '采购管理工作台',
  supplier: '供应商门户',
  expert: '专家门户',
  bid: '开评标管理端',
  public: '信息门户',
  assistant: '水叮当助手',
};
```

`apps/api/src/auth/port-roles.ts` 的 `PORT_LABEL`：`采购管理端(:3005)` → `采购管理工作台`，`开评标管理端(:3007)` → `开评标管理端`，`专家门户(:3006)` → `专家门户`，`供应商门户(:3004)` → `供应商门户`，`信息门户(:3002)` → `信息门户`。

`apps/api/src/auth/port-routes.ts` 两句：`该接口仅在采购管理端(:3005)可用` → `该接口仅在采购管理工作台可用`；`该操作仅在开评标管理端(:3007)可用` → `该操作仅在开评标管理端可用`。

- [ ] **Step 5: 改写死的标签与「在办」**

```bash
python3 -I scripts/term-sweep.py '在办|已流标|评审专家' apps/api/src/assistant
```

逐处改：`bid.tool.ts` 的 `已流标` → `流标`；`pmi.tool.ts` 的 `{ label: '在办', … }` → `进行中`；`global-overview.tool.ts` 状态分布行的 `在办` → `进行中`，备注「其中 N 个在办」→「其中 N 个进行中」，`{ item: '评审专家', … }` → `评标专家`；`global-overview.tool.ts` 与 `cockpit.tool.ts` 的卡片标题「采购阶段分布（在办）」→「采购阶段分布（进行中）」；工具参数说明里列举状态取值的文字同步（`pmi.tool.ts` 里「在办/已归档」那句注释也改）。

- [ ] **Step 6: 同步测试并验证**

```bash
pnpm --filter api exec jest src/assistant src/logging src/auth/port-routes.spec.ts src/progress 2>&1 | tail -60
pnpm --filter api exec tsc --noEmit
pnpm --filter api exec eslint src/assistant/tools/labels.ts src/assistant/tools/labels.spec.ts src/progress/progress.stage-labels.spec.ts src/logging/labels.ts src/auth/port-roles.ts src/auth/port-routes.ts
```

钉住旧文案的 spec 同步改：`bid.tool.spec.ts` 的 `已流标`、`global-overview.tool.spec.ts` 与 `card-gate.spec.ts` 的 `在办`、`notification.tool.spec.ts` 的 `专家指派通知`（注册表的标题是「专家指派」）、`announcement.tool.spec.ts` 如果钉了类型行的顺序（`WIN_BID_NOTICE` 现在排在最前）、`port-routes.spec.ts` 两句、`log-format.util.spec.ts` 与 `app-logger.spec.ts` 的 `采购管理端`、`开评标端`。预期：Step 2 的两个新 spec 通过；其余失败数不超过 Step 1 的基线。

- [ ] **Step 7: 交回主会话提交**

```bash
git add apps/api/src/assistant apps/api/src/logging/labels.ts apps/api/src/auth/port-roles.ts apps/api/src/auth/port-routes.ts \
  apps/api/src/auth/port-routes.spec.ts apps/api/src/logging/log-format.util.spec.ts apps/api/src/logging/app-logger.spec.ts \
  apps/api/src/project-management/pmi-step-analysis-sources.ts apps/api/src/progress/progress.stage-labels.spec.ts
git commit -m "refactor(api): 助手与阶段分析的标签表改引用共享包，门户名改齐并去掉端口号（2026-12-11 用户裁定）"
```

---

### Task 5: 移动端标签表改引用共享包

**Files:**
- Modify: `apps/mobile-portal/src/app/(main)/layout.tsx`（只动 `ROLE_LABELS`）
- Modify: `apps/mobile-portal/src/lib/api/supplier.ts`（只动 `SUPPLIER_STATUS_LABELS`）
- Modify: `apps/mobile-portal/src/app/(main)/dashboard/page.tsx`（只动 `PMI_STAGE_LABELS_OF`）

**Interfaces:**
- Consumes: Task 2 的 `ROLE_LABEL`、`SUPPLIER_STATUS_LABEL`、`PMI_STAGE_LABEL`。
- Produces: 导出名与函数名不变。

- [ ] **Step 1: 记基线**

```bash
pnpm --filter mobile-portal test 2>&1 | tail -30
```

- [ ] **Step 2: 改三处**

`layout.tsx`：`const ROLE_LABELS: Record<string, string> = { … }` 换成 `import { ROLE_LABEL } from '@water-erp/shared';` 与 `const ROLE_LABELS: Record<string, string> = ROLE_LABEL;`（注释「角色事实标签」保留）。

`lib/api/supplier.ts`：`SUPPLIER_STATUS_LABELS` 的字面表换成 `export const SUPPLIER_STATUS_LABELS: Record<SupplierStatus, string> = SHARED_SUPPLIER_STATUS_LABEL;`（别名引入共享包的 `SUPPLIER_STATUS_LABEL`）。

`dashboard/page.tsx`：`PMI_STAGE_LABELS_OF` 函数体里的字面表删掉，改成 `return PMI_STAGE_LABEL[key] ?? key;`，引入共享包的 `PMI_STAGE_LABEL`。

- [ ] **Step 3: 验证**

```bash
pnpm --filter mobile-portal exec tsc --noEmit && pnpm --filter mobile-portal test 2>&1 | tail -30
```

预期：类型检查通过；测试失败数不超过基线。

- [ ] **Step 4: 交回主会话提交**

```bash
git add "apps/mobile-portal/src/app/(main)/layout.tsx" apps/mobile-portal/src/lib/api/supplier.ts "apps/mobile-portal/src/app/(main)/dashboard/page.tsx"
git commit -m "refactor(mobile): 角色名、供应商状态、项目管理阶段标签改引用共享包（2026-12-11）"
```

---

### Task 6: P1 信息门户与大屏

按「巡查片通用步骤」执行。

**范围**：`apps/public-portal/src`、`apps/bigscreen/src`。
**明细文件**：`docs/术语巡查-2026-12/P1-信息门户与大屏.md`。
**测试命令**：`pnpm --filter public-portal test`、`pnpm --filter bigscreen test`；类型检查同两个包名。

**必做清单**：

- `apps/public-portal/src/app/procurement-portal/page.tsx`：卡片描述「发布招标公告」（卡片的标题是「采购公告公示」）改成上位词；同页角色列表里的「评审专家」与同一页的「评标专家库」不一致，按基线 3.2 改齐。
- `apps/public-portal/src/app/announcements/[id]/page.tsx`：「如有疑问请联系采购单位」→「采购人」。
- `apps/public-portal/src/lib/announcements.ts`：字段表里的 `递交截止` → `投标截止时间`；大屏如果有同一张字段表，一并改。
- `apps/public-portal/src/app/bidding-hall/page.tsx`：页面文案里的「截标」「投标文件」「标书」按基线改；这个页面拿不到具体项目的采购方式，改成不含单一方式词的说法。

**本片特别规则**：`:3002 流程页九步卡的英文眉题是装饰，不改。公告标题前缀的剥离逻辑（`announcement-title.util`）在接口侧，不动。

**钉文案的测试**：`apps/public-portal/src/lib/*.test.ts`（`refresh-button-wording`、`announcement-prose`、`announcements-addendum-time`、`api-error-message`、`home-announce-block`）。

---

### Task 7: P2 供应商门户

按「巡查片通用步骤」执行。

**范围**：`apps/supplier-portal-next/src`。
**不动**：`src/constants/agreement.ts`（平台协议正文，批次 2）；资料字段的叫法（基线第 5 节，两组 vocabulary 测试守着）；`src/lib/notification-meta.ts` 里按受众另起的标题风格——只改其中的术语（例如把「成交通知书」改「中标通知书」、「中标公示」改「中标公告」），不改它和注册表刻意不同的措辞。
**明细文件**：`docs/术语巡查-2026-12/P2-供应商门户.md`。
**测试命令**：`pnpm --filter supplier-portal-next test`；类型检查同包名。

**必做清单**：

- `src/app/login/page.tsx`：「已撤回：本次申请已撤销」、按钮「撤销申请」与同屏的状态「撤回申请」、「确认撤回」——统一成「撤回」。
- `src/app/(main)/bids/[id]/submit/page.tsx`：「请先确认参与意向，再投递标书」→「请先确认拟参与，再投递…」（后半句按该项目的采购方式取词）；「标书信息」「标书文件」两处核对这个页面服务的是哪种方式。
- `src/app/(main)/bids/[id]/page.tsx`：「评标委员会正在对标书进行综合评审…评标结果公示」（按方式取词）；同页「提交标书」与「投递 / 完结」两种叫法，统一成「投递」；徽标「采购邀请书」与「请按邀请函要求参与本项目」，统一成「采购邀请书」；拟参与按钮的三种叫法只留「拟参与 / 取消参与 / 已确认参与」。
- `src/app/(main)/bids/page.tsx`：「当前没有处于投标期内（下载/递交阶段且未截标）的项目」→「当前没有处于投标期内（文件下载与投递阶段，且未到投标截止时间）的项目」。
- `src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx`：「唱标记录（全部投标人）」→「开标记录（全部投标人）」。
- `src/app/(main)/announcements/page.tsx` 的「预成交公示」→「中标公告」；`announcements/[id]/page.tsx` 的「公示期满不代表截标/开标时间已到」→「…不代表投标截止时间／开标时间已到」。
- `src/app/(main)/award-letters/page.tsx`：页面叫「中标通知书」，默认文件名却是「成交通知书」，改成「中标通知书」。
- `src/components/submitted-bid-summary.tsx`：「投标截止时间已过，标书不能再修改或撤回」按方式取词。
- 全门户的「U 盾」（带空格）→「U盾」。
- `src/app/(main)/bids/[id]/page.tsx` 的「投标方 N 家」→「投标人 N 家」。

**本片特别规则**：这是供应商自己操作的门户，身份叫「供应商」、投标语境叫「投标人」，两种都要保留，按语境选。对外自称用「平台」。

**钉文案的测试**：`src/lib/__tests__/` 下的 `ukey-status-copy`、`bid-copy-trim`、`hall-exchange-wording`、`notification-meta`、`profile-field-vocabulary`、`register-*`、`profile-*`、`performance-proof-files`、`refresh-button-wording`，以及 `src/components/__tests__/`、`src/utils/__tests__/`。改说明句之前先读钉它的测试。

---

### Task 8: P3 工作台甲

按「巡查片通用步骤」执行。

**范围**：`apps/web/src/app/(main)/` 下的 `projects`、`procurements`、`progress`、`dashboard`、`work-arrangements`、`archive`、`profile`、`notifications`、`admin`、`company-info`；`apps/web/src/app/page.tsx`、`apps/web/src/app/login`；`apps/web/src/components/` 下的 `admin`、`home`、`login`、`notification`、`notifications`、`procurements`、`profile`、`progress`、`projects`（`announcement-publish-wizard.tsx`、`sunshine-platform-dialog.tsx` 除外）、`upload`、`work-arrangements`、`workbench`、`detail`，以及 `app-shell.tsx`、`global-search.tsx`、`step-track.tsx`、`idle-timeout.tsx`、`session-watchdog.tsx`、`app-user-actions.tsx`；`apps/web/src/lib/` 里除下面两份清单以外的全部文件（`__tests__/`、`api/` 目录里也是按这个分）。
**不动**：归 P4 与 P8 的文件（清单见 Task 9、Task 13）。要改那些文件时写进明细的「需对方处理」。
**明细文件**：`docs/术语巡查-2026-12/P3-工作台甲.md`。
**测试命令**：`pnpm --filter web test`、`pnpm --filter web exec tsc --noEmit`。P4 同时在同一应用里干活，范围外文件的报错不归自己。

**必做清单**：

- `components/projects/bid-confirm-panel.tsx`：「采购人代表 · 不可接任组长」→「需求方代表 · 不可接任组长」。
- `components/home/dashboard-home.tsx`：「成交金额」旁边的「中标供应商」→「中标人」。
- `app/(main)/notifications/page.tsx`：`BID_PROJECT_TIME_UPDATED: '调整开标/截标时间'` → 「调整开标／投标截止时间」。
- `components/admin/health/operation-log-tab.tsx`：页签叫「操作日志」，里面却写「操作记录」，改成「操作日志」。其他地方的「操作记录」是各业务对象的历史条目，保留。
- `components/projects/announcement-publish-wizard.tsx` 不归本片，但 `components/projects/bid-confirm/` 下如果有「截标」「评审」类文案，按基线改。

**本片特别规则**：`components/procurements/sasac-extract-modal.tsx` 里国资监管与水利厅的指标列名是对外口径，不改；只改内部的分组标题与提示。品牌行「蜀水云采·采购管理端」不改，已在台账待裁定。

---

### Task 9: P4 工作台乙

按「巡查片通用步骤」执行。

**范围**：`apps/web/src/app/(main)/` 下的 `notice`、`supplier`、`expert`、`tender-write`、`tender-review`、`clar-notice`；`apps/web/src/app/notice-view`；`apps/web/src/components/` 下的 `notice`、`supplier`、`expert`、`tender-write`、`tender-review`、`contracts`、`catalog`、`company`、`rules-popover.tsx`，以及 `components/projects/announcement-publish-wizard.tsx`、`components/projects/sunshine-platform-dialog.tsx`；`apps/web/src/lib/` 下——顶层的 `announcement-*`（四个）、`award-stage-attach.test.ts`、`change-content.ts`、`change-fields.ts`、`change-value-summary.ts`（含测试）、`company-name-similarity.ts`（含测试）、`convert-payload-view.ts`、`convert-review-detail.test.ts`、`entry-picker-maintenance.test.ts`、`excel-export.ts`、`expert-*`（四个）、`multi-winner-letters.test.ts`、`notice/`（整个目录）与 `notice-*`（五个）、`qualification-split.ts`（含测试）、`re-extract-shadow-classes.test.ts`、`review-badge.ts`、`score-extract-source-gate.test.ts`、`sunshine-award-result.ts`（含测试）、`sunshine-platform-config.test.ts`、`supplier-*`（六个）、`tender-write/`（整个目录）、`winning-bid-*.test.ts`（两个）；`lib/api/` 下的 `announcement.ts`、`bid-award-letter.test.ts`、`contract.ts`、`expert.ts`、`notification-letter-export.test.ts`、`objection.ts`、`performance.ts`、`review.ts`、`scoring-standard.ts`、`supplier.ts`、`tender-history.ts`、`tender-sample.ts`、`tender-write-import.ts`（含测试）、`tender-write.ts`。
**不动**：`components/tender-write/announcement-preview-document.tsx` 与 `tender-preview-document.tsx` 里的文书正文（批次 2）；资料字段的叫法。
**明细文件**：`docs/术语巡查-2026-12/P4-工作台乙.md`。
**测试命令**：同 Task 8。

**必做清单**：

- `app/(main)/expert/extract/page.tsx`：「业主代表 N/M」与同文件的「需求方代表」不一致，统一成「需求方代表」；toast「评委分工已保存…将写入评标报告委员会名单」→「评标专家分工已保存…将写入评标委员会名单」；「请先在开评标管理端创建」说的是 :3005 自己，改成「请先在采购管理工作台创建」；「账号=姓名，初始口令=身份证号」→「密码」。
- `app/(main)/expert/repository/page.tsx`：「评审专家名录」→「评标专家名录」。
- `app/notice-view/[id]/page.tsx`：`递交截止` → `投标截止时间`；「招标方式」与同页「采购方式」统一成「采购方式」；「预成交供应商」「成交供应商」「中标供应商」「中标价格」→「中标人」「中标金额」。
- `app/(main)/notice/new/page.tsx`：「改变则发布时联动项目开标/截标（10 分钟铁律随动）与原采购公告展示值。」是机制旁白，改成「投标截止时间随开标时间调整」；「发布日期」→「发布时间」。
- `components/projects/announcement-publish-wizard.tsx`：「公示期限（起）」「公示期限（止）」「公示截止」→「公示期」；「发布时间」保留；「标书投递截止」→「投标截止时间」。
- `app/(main)/clar-notice/page.tsx`：标题「澄清说明」与同页「澄清答疑」，统一成「澄清说明」。
- `app/(main)/notice/[id]/page.tsx`：「家已确认意向」→「家已确认拟参与」；「供应商下载采购文件或递交投标后显示于此」→「…或投递后显示于此」；「递交于」→「投递于」。
- `components/tender-write/notification-letter-dialog.tsx`：标签「中标价（元）」与占位「中标金额（元）」不一致，统一成「中标金额」。
- `components/supplier/` 下：「中标供应商」「成交供应商」（界面泛称）→「中标人」。

**本片特别规则**：「中标价格」改成「中标金额」会连带 `lib/winning-bid-keyinfo-label.test.ts`——它跨三个门户读源码。本片先把工作台这一侧改掉并改测试里工作台的部分；另外两个门户的同一标签由 P1、P2 各自改，测试若因对方还没改而红，记进明细的「跨片联动」，不要去改对方的文件。

---

### Task 10: P5 专家门户

按「巡查片通用步骤」执行。

**范围**：`apps/expert-portal/src`。
**明细文件**：`docs/术语巡查-2026-12/P5-专家门户.md`。
**测试命令**：`pnpm --filter expert-portal test`；类型检查同包名。

**必做清单**：

- `components/app-shell.tsx`：导航「评审工作」「评审项目」→「评标工作」「评标项目」。
- `components/evaluate/report-step.tsx`：同一组件里「评审报告」与「评标报告电子签署」，统一成「评标报告」。
- `components/evaluate/documents-step.tsx`：「本项目暂无招标文件」是写死的，改经 `tenderDocumentLabel`；「标书尚未解密」与「未提交可查看的投标文件」按该项目的采购方式取词。
- `app/(app)/page.tsx`：「评审报告已确认…同日下一场评标不受影响」→「评标报告已确认…」。
- `app/(tablet)/tablet/evaluate/[id]/page.tsx`：「评标已截止…继续评审请联系采购管理端延期」→「评标时限已到，需要继续评标请联系主持人延长评标时限」。（计划原句写的是「采购管理工作台」，实施时核实延长评标时限只有开评标管理端能做、由主持人操作，2026-12-14 订正。）
- `app/(app)/projects/page.tsx` 的「评审中」：显示的是投标项目阶段就用共享包的 `STAGE_LABEL`，是自由文案就用「评标」。
- 全门户的「投标单位」→「投标人」。

**本片特别规则**：「身份验证失败，请检查网络后重试」是 2026-12-04 裁定不改的，`app/(tablet)/layout.tsx` 与 `components/app-shell.tsx` 两处都不动。这里「口令」指评标室口令，保留。

**钉文案的测试**：`src/lib/__tests__/` 下的 `assist-fallback-copy`、`refresh-button-wording`、`strip-comments`。

---

### Task 11: P6 开评标管理端

按「巡查片通用步骤」执行。

**范围**：`apps/bid-portal/src`。
**明细文件**：`docs/术语巡查-2026-12/P6-开评标管理端.md`。
**测试命令**：`pnpm --filter bid-portal test`；类型检查同包名。

**必做清单**：

- `components/opening-hall.tsx`：`STAGES_FAILED` 里的 `已流标` → `流标`；「截标 {时间}」→「投标截止时间 {时间}」。
- `components/workspace/dispute-block.tsx`：toast「已流标」→「流标」。
- `app/(dashboard)/bid/archive/page.tsx`：「截标 {日期}」→「投标截止时间 {日期}」。
- `components/workspace/signing-tab.tsx`：「·业主代表」→「·需求方代表」。
- `components/workspace/clarifications-block.tsx`：「澄清（招标人发起）」——评标过程中的澄清由评委或主持人发起，按实际发起方改写，界面上不出现「招标人」。
- `components/workspace/evaluation-view.tsx`：「评标延期审批通过：延长 N 小时」→「评标时限延长 N 小时」。

**本片特别规则**：`components/adjudicate-dialog.tsx` 的「视为撤销」「视为撤回」是 20 号令第三十一条的法定区分，不动。「评委」→「评标专家」或「评标委员会」，按指的是个人还是集体选。

---

### Task 12: P7 移动端

按「巡查片通用步骤」执行。

**范围**：`apps/mobile-portal/src`（标签表已由 Task 5 改完）；`apps/mobile-harmony` 只巡不改，发现写进明细。
**明细文件**：`docs/术语巡查-2026-12/P7-移动端.md`。
**测试命令**：`pnpm --filter mobile-portal test`；类型检查同包名。

**必做清单**：

- `lib/api/announcement.ts`：`调整后递交截止` → `投标截止时间（调整后）`。
- `app/(main)/dashboard/page.tsx`：手写的供应商状态统计句（「已退回 N 家」及其同块的「在库」「待审核」等）与共享包的 `SUPPLIER_STATUS_LABEL` 对齐——「已退回」改「已退回补正」，其余逐个核对。
- `app/(main)/progress` 页的 `STAGE_META`：手写的项目管理阶段词面改引用共享包 `PMI_STAGE_LABEL`（或核对逐字一致后留注释说明单源在共享包）。
- `components/m/supplier-detail-sheet.tsx`：标签「投递」下面的值是「已提交」，改成「已投递」。
- `app/(main)/chat/page.tsx` 与 `analysis`、`ledger`、`progress` 各页：按词族清单过一遍。

**本片特别规则**：这是给董事长与领导用的只读门户，压缩标签里的简写（如「家」「项」）保留，只改术语。

---

### Task 13: P8 水叮当与 AI 文案

按「巡查片通用步骤」执行。

**范围**：`apps/assistant/src`；`apps/api/src/assistant`（标签表已由 Task 4 改完，这里改其余文案）；`apps/api/knowledge-seeds/*.md`；`apps/api/scripts/seed-assistant-kb.ts`；`apps/api/src/ai/` 与 `apps/api/src/ai-bid-analysis/` 里会原样出现在用户可见产出中的中文，以及约束术语口径的提示词；工作台里内嵌的水叮当——`apps/web/src/app/(main)/assistant`、`apps/web/src/components/assistant`、`apps/web/src/components/chat`、`apps/web/src/lib/api/assistant.ts`、`apps/web/src/lib/api/chat.ts`。
**不动**：给模型设定角色的句子（如「你是一名资深招投标评审专家」）；模型输出的 JSON 键名；`ai-bid-analysis` 的报告文书标题结构（批次 2）。
**明细文件**：`docs/术语巡查-2026-12/P8-水叮当与AI文案.md`。
**测试命令**：`pnpm --filter assistant test`、`pnpm --filter api exec jest src/assistant src/ai-bid-analysis/utils/report-copy.spec.ts`；类型检查两个包名。

**必做清单**：

- `apps/assistant/src/components/assistant-home.tsx`：三处「截标」→「投标截止」。
- `apps/api/src/assistant/knowledge/system-knowledge.ts`：投标阶段那句「下载标书→投标→开标→评标→归档」→「文件下载→加密投递→在线开标→专家评标→资料归档」；门户分工一句里的端口号去掉，只留门户名（先查清模型是否靠端口号拼链接——如果拼链接靠代码，就删；否则保留并在明细里写明）；供应商状态、公告状态两句与共享包的标签对一遍。
- `apps/api/knowledge-seeds/*.md` 四篇操作指引：按基线改术语（「标书」「评审专家」「截标」「递交」等），操作步骤本身不动。
- `apps/api/scripts/seed-assistant-kb.ts` 加 `--force`：带这个参数时，库里已有同名文件的先删后传，命令更新后知识库才能生效。改动如下——

  ```ts
  // 用法（apps/api 下）：
  //   npx tsx scripts/seed-assistant-kb.ts            # 默认 admin 种子账号
  //   KB_SEED_USER=x KB_SEED_PASS=y npx tsx scripts/seed-assistant-kb.ts
  //   npx tsx scripts/seed-assistant-kb.ts --force    # 同名文件先删后传（指引改了内容之后用）
  ```
  第 3 步把「现有文件名集合」换成带文件号映射，第 4 步循环开头加删除：

  ```ts
  const FORCE = process.argv.includes('--force');
  // 3) 现有文件：文件名 → 文件号（不带 --force 时按文件名跳过）
  const detailRes = await fetch(`${API}/knowledge/${kb.id}`, { headers: { 'X-Portal': 'web', cookie } });
  const detail = await detailRes.json();
  const existing = new Map<string, string>(
    (detail.files ?? []).map((f: { fileName: string; id: string }) => [f.fileName, f.id]),
  );
  ```
  循环里：

  ```ts
  const existingId = existing.get(name);
  if (existingId && !FORCE) {
    console.log(`跳过（已存在）: ${name}`);
    continue;
  }
  if (existingId) {
    const delRes = await fetch(`${API}/knowledge/${kb.id}/files/${existingId}`, {
      method: 'DELETE', headers: { 'X-Portal': 'web', cookie },
    });
    if (!delRes.ok) {
      console.error(`删除旧文件失败 ${name}（${delRes.status}）`);
      process.exitCode = 1;
      continue;
    }
  }
  ```
- `apps/api/src/ai/mobile-brief.service.ts` 等：今日关注条、邀请函等会直接展示给用户或发给供应商的文字，按基线过一遍（固定语句的邀请通知第三步不动）。

**本片特别规则**：台账「部署事项」里记一条——各环境要让更新后的操作指引生效，在 `apps/api` 下跑 `npx tsx scripts/seed-assistant-kb.ts --force`。

---

### Task 14: P9 接口甲（开评标链路）

按「巡查片通用步骤」执行。

**范围**：`apps/api/src/` 下的 `bid`、`expert`、`opening-hall`、`tender-clarification`、`archive`、`prequal`、`performance`。
**不动**：`bid-sign-packet.service.ts` 与 `opening-sign.service.ts` 里生成文书的文本，归档导出里作文书名的字符串（批次 2）；对外接口的字段。
**明细文件**：`docs/术语巡查-2026-12/P9-接口甲.md`。
**测试命令**：`pnpm --filter api exec jest <改动的 spec 路径>`；`pnpm --filter api exec tsc --noEmit`。

**必做清单**：

- 异常文案里的「评审专家」→「评标专家」：`bid.service.ts` 的「项目未分配已确认的评审专家，无法启动评标」、`expert.service.ts` 的六处「您不是该项目的评审专家」、`committee-composition.util.ts` 的「评审专家（非采购人代表）…」（→「评标专家（非需求方代表）」）。
- `bid.service.ts`：「递补候补为采购人代表，不可接任组长——请先更换评审组长再替换」→ 需求方代表、评标组长；通知正文「您已递补为正选评审专家…接任评审组长…参与评审」→ 评标专家、评标组长、参与评标。
- 门户名与端口：`bid.service.ts`、`bid-evaluation-results.service.ts` 里的「采购管理工作台（:3005）」「开标端(:3007)」→ 去掉端口号、用「采购管理工作台」「开评标管理端」。
- `expert-extraction.service.ts` 的「本项目尚未分配评审专家。」与 `expert-extraction-report-pdf` 的「最终评审专家名单」→ 评标专家。
- 监督日志里写死的角色名：`auth` 模块之外，`bid.service.ts`、`expert.service.ts`、`bid-pairing.service.ts`、`tender-clarification.service.ts`、`bid-expert-verification` 等处 `role: '评审专家'` 改成「评标专家」。改之前先查读侧有没有按这个字符串筛选或比对（`=== '评审专家'`、`role: '评审专家'` 出现在 `where` 或 `filter` 里）——有就让它同时认新旧两个值，存量行是旧写法。`bid.service.ts` 里材料归属的 `ownerRole: '评审专家'` 同样处理。
- 消息里的「投标文件」「标书」：拿得到项目的用 `bidDocumentLabel`，拿不到的改写。

**本片特别规则**：监督日志是法定留痕，只改今后写入的行，不回改存量。

---

### Task 15: P10 接口乙（项目、公告、文件、台账）

按「巡查片通用步骤」执行。

**范围**：`apps/api/src/` 下的 `announcement`、`project-management`（三张标签表已由 Task 4 改完）、`procurement`、`procurements`、`progress`、`tender-write`、`tender-review`、`tender-sample`、`tender-history`、`contract`、`dashboard`、`sasac`、`scheduler`、`workflow`；`apps/api/prisma/scripts/reset-announcements.ts`。
**不动**：`tender-write.template.ts` 里生成文书的替换文本（批次 2）；公告标题前缀的剥离逻辑；阳光推送与国资监管、水利厅对外的字段与名称；直接采购商谈报告里对模板固定文本的替换（「监督人员」等）。
**明细文件**：`docs/术语巡查-2026-12/P10-接口乙.md`。
**测试命令**：同 Task 14。

**必做清单**：

- `apps/api/prisma/scripts/reset-announcements.ts` 里的演示文案：「评审过程」「评审专家按规定完成签到」→ 评标过程、评标专家；「尊敬的平台用户：…ERP招采平台的稳定性…系统将围绕…」同一段里平台与系统混用，统一成「平台」。
- `scheduler` 与 `announcement` 的通知模板、异常文案：按词族清单过一遍（定时发布的固定通知句式不动，只改术语）。
- `project-management` 的异常文案与通知里的「评审专家」「采购单位」「招标单位」「投标文件」。
- `dashboard`：如果「标前／标中／标后」是用户可见的标签，列进待裁定（内部统计口径的叫法）；只是内部键就不动。

---

### Task 16: P11 接口丙（账号、供应商、通知、上传）

按「巡查片通用步骤」执行。

**范围**：`apps/api/src/` 下的 `supplier`、`supplier-portal`、`auth`（`port-roles.ts`、`port-routes.ts` 已由 Task 4 改完，不动）、`notification`、`upload`、`ca`、`verification`、`common`、`logging`（`labels.ts` 除外）、`operation-log`、`knowledge`、`local-ai`、`system-config`、`chat`、`draft`、`metrics`、`search`、`storage`、`user-settings`、`visitor`、`badge`、`alerts`。
**不动**：供应商邀请与专家抽取通知第三步的固定语句（2026-10-27 裁定）；验签失败文案那张「码→话」表里的措辞风格（只改术语）；错误码。
**明细文件**：`docs/术语巡查-2026-12/P11-接口丙.md`。
**测试命令**：同 Task 14。

**必做清单**：

- `auth.controller.ts` 与 `auth.service.ts` 里监督日志的 `role: '评审专家'` →「评标专家」（读侧比对的处理方式同 Task 14）。
- `notification` 各处模板：标题与正文里的「评审专家」「标书」「中标单位」「截标」「评审报告」按基线改。
- `supplier` 与 `supplier-portal` 的异常文案与通知：「中标供应商」「投标方」「递交」等。`convert-to-regular.util.ts` 的「转为正式供应商须提供完整资料」是基线允许的写法，不动。
- `upload` 的权限与错误消息里的「投标文件」：拿得到项目的用 `bidDocumentLabel`，拿不到的改成不含这个词的说法。
- `verification` 的短信正文：只改术语。
- `logging/action-labels.ts` 的中文动作名里如果有「评审项目列表」这类，改成「评标项目列表」（这张表有 spec 钉着全集，改了要同步）。

---

### Task 17: 收口

**Files:**
- Modify: `docs/术语巡查台账-2026-12.md`、`CLAUDE.md`（仓库根）

- [ ] **Step 1: 文案闸**

```bash
bash scripts/copy-lint.selftest.sh && bash scripts/copy-lint.sh --ci
```

有新增命中就改文案；确实该豁免的在同一代码行写 `// copy-lint-allow: 理由`。

- [ ] **Step 2: 全量校验**

```bash
pnpm verify
```

红了先分清是本次改动造成的，还是工作区原有未提交改动造成的；后者记进台账的「遗留」，不替别人修。

- [ ] **Step 3: 台账汇总**

把十一片明细里的「待裁定」并进台账的待裁定清单，填上各片状态、改动处数与提交号；「与原有未提交改动重叠的文件」按 `/tmp/term-sweep/pre-dirty.txt` 比对后列出。

- [ ] **Step 4: CLAUDE.md 加指针**

在 `## 采购口径与命名裁定（2026-11-03）` 一节末尾加一句：

```markdown
- **术语基线（2026-12-11 用户裁定）**：全系统中文表述以 `water-erp/docs/术语基线-平台口径与法规用语对照表.md` 为准——写新文案先查它，改口径先改它再改代码；评标为名、评审为动；界面上获胜方叫「中标人」；投标方提交的文件按采购方式叫「标书／响应文件」（`bidDocumentLabel`，界面不出现「投标文件」）；「标书」只指供应商投递的文件。巡查台账见 `water-erp/docs/术语巡查台账-2026-12.md`。
```

- [ ] **Step 5: Commit（主会话）**

```bash
git add "docs/术语巡查台账-2026-12.md" docs/术语巡查-2026-12 ../CLAUDE.md
git commit -m "docs(copy): 术语巡查批次 0 与批次 1 台账与 CLAUDE.md 指针（2026-12-11）"
```
