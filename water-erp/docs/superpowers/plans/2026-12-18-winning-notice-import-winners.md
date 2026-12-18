# 中标公告直接引入定标结果 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 中标公告自动带入定标 winner 集合（向导预填即勾中标行）、接活「从评标结果带入」按钮、发布前软提醒比对勾选与定标一致性。

**Architecture:** 纯前端（仅 `apps/web`）：一个差异比对纯函数 + 向导 `importPromise` 补写勾选 + `BidderEditor` 补渲染已有死 prop + `handlePublish` 前置软提醒（复用向导现成 `confirmDialog`）。后端零改动。

**Tech Stack:** Next.js 16 + React 19（`apps/web`）、node:test 读源码绊线（本门户测试惯例）、`confirmDialog`（`@/components/catalog/confirm-dialog`）。

**Spec:** `docs/superpowers/specs/2026-12-18-winning-notice-import-winners-design.md`

## Global Constraints

- 仅改 `apps/web`；后端接口、数据模型、共享包零改动；无迁移、无部署顺序约束。
- 不改：第六点生成逻辑（勾选集合+无勾选回退第一名）、`WINNER_LOCKED`、`handleImportFromEvaluation` 的既有实现。
- 缓存恢复保护不动：向导导入的写入必须在 `if (!fd.bidder1Name?.trim())` 闸内（已手动填过投标单位则不覆盖）。
- 文案全中文（术语基线）、「带入」措辞与既有 toast 一致；不引入英文界面词。
- 读源码测试一律引用 `apps/web/src/lib/__tests__/helpers/strip-comments.ts`（本门户单一份，勿自写去注释）。
- 并行会话规则：`git add`/`git commit` 一律带明确文件路径（pathspec），提交后核 `git show --stat HEAD` 文件数；禁 `git add -A`。
- 工作目录：`/Users/qihao/ERP2/ERP/water-erp`；单测命令在 `apps/web` 下跑 `npx tsx --test <文件>`。

---

### Task 1: 差异比对纯函数 `diffWinnerMarks`

**Files:**
- Create: `apps/web/src/lib/winning-notice-winner-match.ts`
- Test: `apps/web/src/lib/winning-notice-winner-match.test.ts`

**Interfaces:**
- Produces: `diffWinnerMarks(checkedNames: string[], definitiveNames: string[]): { ok: boolean; onlyInNotice: string[]; onlyInDefinitive: string[] }`（Task 4 的软提醒消费）。

- [ ] **Step 1: 写失败测试**

创建 `apps/web/src/lib/winning-notice-winner-match.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { diffWinnerMarks } from "./winning-notice-winner-match";

/** 中标公告发布软提醒的比对纯函数（spec 2026-12-18-winning-notice-import-winners）。 */
test("双侧一致 → ok（顺序无关）", () => {
  const r = diffWinnerMarks(["甲公司", "乙公司"], ["乙公司", "甲公司"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.onlyInNotice, []);
  assert.deepEqual(r.onlyInDefinitive, []);
});

test("trim 与空串过滤后才比对", () => {
  const r = diffWinnerMarks(["  甲公司 ", "", "  "], ["甲公司"]);
  assert.equal(r.ok, true);
});

test("仅公告多勾 → onlyInNotice", () => {
  const r = diffWinnerMarks(["甲公司", "丙公司"], ["甲公司"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.onlyInNotice, ["丙公司"]);
  assert.deepEqual(r.onlyInDefinitive, []);
});

test("仅定标有（公告未勾选，回退第一名语义）→ onlyInDefinitive", () => {
  const r = diffWinnerMarks([], ["甲公司", "乙公司"]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.onlyInNotice, []);
  assert.deepEqual(r.onlyInDefinitive, ["甲公司", "乙公司"]);
});

test("重复名去重", () => {
  const r = diffWinnerMarks(["甲公司", "甲公司"], ["甲公司"]);
  assert.equal(r.ok, true);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-winner-match.test.ts
```
Expected: FAIL——`Cannot find module ... winning-notice-winner-match`。

- [ ] **Step 3: 最小实现**

创建 `apps/web/src/lib/winning-notice-winner-match.ts`：

```ts
/** 中标公告发布软提醒（2026-12-18，spec 2026-12-18-winning-notice-import-winners）：
 *  公告勾选中标行 vs 定标事实 winner 集合 的差异比对。trim、去空、去重后按集合全等比对
 *  （不做模糊/包含）——联合体全称等如实填写情形对不上时由软提醒放行，不在此做归一。 */
export function diffWinnerMarks(
  checkedNames: string[],
  definitiveNames: string[],
): { ok: boolean; onlyInNotice: string[]; onlyInDefinitive: string[] } {
  const norm = (list: string[]) => [
    ...new Set(list.map((n) => (n ?? "").trim()).filter(Boolean)),
  ];
  const checked = norm(checkedNames);
  const definitive = norm(definitiveNames);
  const onlyInNotice = checked.filter((n) => !definitive.includes(n));
  const onlyInDefinitive = definitive.filter((n) => !checked.includes(n));
  return {
    ok: onlyInNotice.length === 0 && onlyInDefinitive.length === 0,
    onlyInNotice,
    onlyInDefinitive,
  };
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-winner-match.test.ts
```
Expected: PASS（5 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/lib/winning-notice-winner-match.ts apps/web/src/lib/winning-notice-winner-match.test.ts
git commit -m "feat(notice): 中标公告一致性比对纯函数 diffWinnerMarks（发布软提醒前置）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/lib/winning-notice-winner-match.ts apps/web/src/lib/winning-notice-winner-match.test.ts
git show --stat HEAD
```

---

### Task 2: 向导「导入评标结果」自动勾中标行（过滤废标、按名次）

**Files:**
- Modify: `apps/web/src/components/projects/announcement-publish-wizard.tsx`（winning_bid `importPromise` 的 setDraft 内，搜 `// 已手动填过投标单位则不覆盖（缓存恢复场景）`）
- Test: Create `apps/web/src/lib/winning-notice-import.test.ts`

**Interfaces:**
- Consumes: 无（既有 `getPmBidProject`/`getBidProjectDetail` 已在该文件 import）。
- Produces: 读源码测试文件（Task 3/4 往里追加用例）。

- [ ] **Step 1: 写失败测试**

创建 `apps/web/src/lib/winning-notice-import.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 中标公告直接引入定标结果（spec 2026-12-18-winning-notice-import-winners）：
 *  向导自动勾中标行 + 带入按钮 + 发布软提醒 的读源码绊线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const wizard = read("../components/projects/announcement-publish-wizard.tsx");
const dialog = read("../components/tender-write/announcement-dialog.tsx");

test("向导导入评标结果：过滤废标、按名次排序、定标 winner 行自动勾「中标」，且在「已填不覆盖」闸内", () => {
  assert.ok(wizard.includes("if (!fd.bidder1Name?.trim()) {"), "缓存恢复闸仍在");
  assert.ok(wizard.includes("next[`bidder${i + 1}Winner`] = r.winner ? '1' : '';"), "winner 行自动勾选中");
  assert.ok(wizard.includes(".filter((r) => !r.disqualified)"), "过滤废标行");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: FAIL——winner 写入/废标过滤断言不成立（`AssertionError`）。

- [ ] **Step 3: 实现**

在 `announcement-publish-wizard.tsx` 的 `importPromise` 内（winning_bid 分支，setDraft 回调里），把这段：

```ts
            // 已手动填过投标单位则不覆盖（缓存恢复场景）
            if (!fd.bidder1Name?.trim()) {
              results.forEach((r, i) => {
                next[`bidder${i + 1}Name`] = r.supplierName;
                if (r.bidPrice != null) next[`bidder${i + 1}Price`] = String(r.bidPrice);
              });
              next.bidderCount = String(results.length);
            }
```

替换为：

```ts
            // 已手动填过投标单位则不覆盖（缓存恢复场景）
            if (!fd.bidder1Name?.trim()) {
              // 2026-12-18（spec 2026-12-18-winning-notice-import-winners）：对齐「从评标结果带入」
              // 口径——过滤废标行、按名次排序；定标事实 winner 行自动勾「中标」（第六点不再恒回退第一名）
              const rows = results
                .filter((r) => !r.disqualified)
                .sort((a, b) => a.rank - b.rank);
              if (rows.length > 0) {
                rows.forEach((r, i) => {
                  next[`bidder${i + 1}Name`] = r.supplierName;
                  if (r.bidPrice != null) next[`bidder${i + 1}Price`] = String(r.bidPrice);
                  next[`bidder${i + 1}Winner`] = r.winner ? '1' : '';
                });
                next.bidderCount = String(rows.length);
              }
            }
```

（全废标的极端情形 `rows.length === 0` 时整块跳过，保留既有预填不动。）

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/projects/announcement-publish-wizard.tsx apps/web/src/lib/winning-notice-import.test.ts
git commit -m "feat(notice): 中标公告向导导入评标结果时自动勾选定标 winner 行（过滤废标、按名次）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/projects/announcement-publish-wizard.tsx apps/web/src/lib/winning-notice-import.test.ts
git show --stat HEAD
```

---

### Task 3: 接活「从评标结果带入」按钮

**Files:**
- Modify: `apps/web/src/components/tender-write/announcement-dialog.tsx`（`BidderEditor` 头部操作行；lucide import 行）
- Test: 追加 `apps/web/src/lib/winning-notice-import.test.ts`

**Interfaces:**
- Consumes: `BidderEditor` 已有 props `onImportWinners?: () => void; importingWinners?: boolean;`（调用点 1757 行已传 `handleImportFromEvaluation`）——本任务只补渲染，`handleImportFromEvaluation` 零改动。

- [ ] **Step 1: 追加失败测试**

在 `winning-notice-import.test.ts` 末尾追加：

```ts
test("BidderEditor 渲染「从评标结果带入」按钮（防死代码复发）", () => {
  assert.ok(dialog.includes("onClick={onImportWinners}"), "按钮接上 handler");
  assert.ok(dialog.includes("从评标结果带入"), "按钮文案在源码中");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: 新用例 FAIL（`onClick={onImportWinners}` 不存在——按钮从未渲染）。

- [ ] **Step 3: 实现**

`announcement-dialog.tsx` 两处：

① 第 7 行 lucide import 加入 `ListChecks`：

```ts
import { FileDown, FileSearch, ListChecks, Plus, Trash2, ScrollText, FileCheck, Ban, Sparkles, Loader2, Trophy } from "lucide-react";
```

② `BidderEditor` 头部操作行，「从审批表导入」按钮与「添加」按钮之间插入：

```tsx
          <button
            type="button"
            onClick={onImportWinners}
            disabled={importingWinners}
            className="tender-btn text-xs px-3 py-1.5 disabled:cursor-not-allowed"
          >
            <ListChecks size={12} />
            {importingWinners ? "带入中…" : "从评标结果带入"}
          </button>
```

③ 空态提示（搜 `暂无投标人，点击`）改为：

```tsx
            暂无投标人，点击「从审批表导入」「从评标结果带入」或「添加」
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: PASS（2 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/tender-write/announcement-dialog.tsx apps/web/src/lib/winning-notice-import.test.ts
git commit -m "feat(notice): BidderEditor 接上「从评标结果带入」按钮——激活 2026-12-08 落地即死的 handleImportFromEvaluation

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/tender-write/announcement-dialog.tsx apps/web/src/lib/winning-notice-import.test.ts
git show --stat HEAD
```

---

### Task 4: 发布软提醒（handlePublish 前置 diffWinnerMarks 比对）

**Files:**
- Modify: `apps/web/src/components/projects/announcement-publish-wizard.tsx`（`handlePublish` 内，插在锚点 `// A3（GB/T 43711 7.2.2.5）：即时发布前做公告要素预检` 注释之前；文件顶部补 import）
- Test: 追加 `apps/web/src/lib/winning-notice-import.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `diffWinnerMarks`；既有 `confirmDialog`/`getPmBidProject`/`getBidProjectDetail`（均已在文件内可用或已 import）。

- [ ] **Step 1: 追加失败测试**

在 `winning-notice-import.test.ts` 末尾追加：

```ts
test("handlePublish：中标公告发布前 diffWinnerMarks 软提醒（不拦截，联合体可继续）", () => {
  assert.ok(wizard.includes("if (category === 'winning_bid' && project?.id) {"), "软提醒只对中标公告+有项目");
  assert.ok(wizard.includes("diffWinnerMarks(checked, definitive)"), "接上比对纯函数");
  assert.ok(wizard.includes("中标人与定标结果不一致提醒"), "确认弹窗标题");
  assert.ok(wizard.includes("若为联合体全称等如实填写情形，可继续发布"), "联合体附注");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: 新用例 FAIL。

- [ ] **Step 3: 实现**

`announcement-publish-wizard.tsx` 两处：

① 文件顶部 import 区（`getBidProjectDetail` 那行附近）加：

```ts
import { diffWinnerMarks } from '@/lib/winning-notice-winner-match';
```

② `handlePublish` 内、锚点注释 `// A3（GB/T 43711 7.2.2.5）：即时发布前做公告要素预检` 之前插入：

```ts
      // 中标公告发布软提醒（2026-12-18，spec 2026-12-18-winning-notice-import-winners）：
      // 勾选中标行与定标事实 winner 集合不一致时确认一次，不拦截——联合体全称等如实填写
      // 情形可继续；拉取失败/无关联项目/无评标结果跳过提醒，不阻塞发布。
      if (category === 'winning_bid' && project?.id) {
        try {
          const bp = await getPmBidProject(project.id, project.currentRound ?? 1);
          const detail = await getBidProjectDetail(bp.id);
          const definitive = ((detail.evaluationResults ?? []) as Array<{
            supplierName: string; rank: number; winner?: boolean;
          }>)
            .filter((r) => r.winner)
            .sort((a, b) => a.rank - b.rank)
            .map((r) => r.supplierName);
          if (definitive.length > 0) {
            const fd = draft as Record<string, string>;
            const count = parseInt(fd.bidderCount || '0', 10);
            const limit = count > 0 ? count : 3;
            const checked: string[] = [];
            for (let i = 1; i <= limit; i++) {
              if (fd[`bidder${i}Winner`] === '1') checked.push(fd[`bidder${i}Name`] ?? '');
            }
            const diff = diffWinnerMarks(checked, definitive);
            if (!diff.ok) {
              const lines: string[] = [];
              if (checked.length === 0) lines.push('未勾选中标行——第六点将按第一名生成。');
              if (diff.onlyInNotice.length > 0) lines.push(`公告勾选但定标结果中没有：${diff.onlyInNotice.join('、')}`);
              if (diff.onlyInDefinitive.length > 0) lines.push(`定标结果中有但公告未勾选：${diff.onlyInDefinitive.join('、')}`);
              const okWinner = await confirmDialog({
                title: '中标人与定标结果不一致提醒',
                message: `${lines.join('\n')}\n\n若为联合体全称等如实填写情形，可继续发布。确认仍要发布？`,
                confirmText: '仍要发布',
                cancelText: '返回修改',
                danger: true,
              });
              if (!okWinner) return;
            }
          }
        } catch {
          /* 定标结果拉取失败不阻断发布 */
        }
      }
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/winning-notice-import.test.ts
```
Expected: PASS（3 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/projects/announcement-publish-wizard.tsx apps/web/src/lib/winning-notice-import.test.ts
git commit -m "feat(notice): 中标公告发布前软提醒——勾选中标行与定标集合不一致时确认放行（联合体可继续）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/projects/announcement-publish-wizard.tsx apps/web/src/lib/winning-notice-import.test.ts
git show --stat HEAD
```

---

### Task 5: 收尾验证（tsc + lint + 全量相关测试）

**Files:**
- 无新改动（只验证；发现类型/红线问题回对应任务修）

- [ ] **Step 1: 类型检查**

```bash
cd apps/web && npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 2: 本门户全量测试**

```bash
cd apps/web && npm test
```
（= `tsx --test "src/**/*.test.ts"`）Expected: 全绿——特别确认既有 `award-stage-attach.test.ts`（同读向导源码）未受影响。

- [ ] **Step 3: lint**

```bash
pnpm --filter web lint
```
Expected: 通过（无新增告警/错误）。

- [ ] **Step 4: 人工验收路径（开发链在跑时，用户复核）**

1. 有评标结果的项目 → 项目管理定标步骤「文件制作」→ 中标公告：清掉向导缓存后全新打开，候选行带「中标」勾选（定标几家勾几家，废标行不出现）；
2. 编辑页点「从评标结果带入」→ 整表刷新 + toast「已带入 N 家候选（中标 M 家）」；
3. 手动增删勾选致与定标不一致 → 「确认发布」弹软提醒列差异，「仍要发布」可继续；
4. 中途关向导再开（缓存恢复）→ 勾选保持上次状态、不被自动带入覆盖。

- [ ] **Step 5: 若有修复则按文件提交**

```bash
git add <修复的具体文件>
git commit -m "fix(notice): 中标公告引入定标结果——收尾验证修复

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- <修复的具体文件>
```
