# 通知书入口两轨改造 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 入口步两卡（系统录入＝原自动填入／文件递送＝新页）、删除审批表 PDF 提取轨、工具栏独立入口下线。

**Architecture:** 纯前端：弹窗单文件主改（新 deliver 步＋删提取链）＋ lib 孤儿函数删除＋工具栏两按钮下线。复用已落地件：`winnerOptions`/`refreshBatch`/`mergeDeliveryState`/`validateAwardLetterFile`/`uploadFile`/`uploadProjectStageAttachment`/`deliverAwardLetter`。后端零改动。

**Tech Stack:** React 19（notification-letter-dialog.tsx）、node:test 读源码绊线（`apps/web/src/lib/__tests__/helpers/strip-comments.ts`）。

**Spec:** `docs/superpowers/specs/2026-12-21-notification-letter-delivery-modes-design.md`

## Global Constraints

- 仅改 `apps/web`；后端零改动（`/tender-write/extract-notification-data` 端点留置）。
- 系统录入轨（`handleAutoFill`/下拉/批量连发/锁金额/金额缺失跳过）行为不动；`PublicityBanner` 不动。
- 每家一份；文件递送不经编辑/预览步、无 docx 生成、无台账导出。
- 文件校验与开标确认面板同口径：`validateAwardLetterFile`（PDF/Word、≤20MiB）。
- 已签收置灰不可再发；已发未签收＝再传新文件重发（后端清回执语义）。
- 文案全中文；错误走 `userFacingMessage`。
- git add/commit 带显式路径；提交后核 `git show --stat HEAD`。
- 工作目录 `/Users/qihao/ERP2/ERP/water-erp`；测试 `cd apps/web && npx tsx --test <文件>`。
- 既有绊线必须保持绿：`notification-letter-winner-select.test.ts`、`multi-winner-letters.test.ts`、`notification-letter-batch.test.ts`、`api/notification-letter-export.test.ts`（其中 export 绊线数 3 处 `exportNotificationLetter` 调用——文件递送轨**不新增**该调用，计数不变）。

---

### Task 1: 弹窗两轨改造＋删审批表轨＋lib 孤儿函数

**Files:**
- Modify: `apps/web/src/components/tender-write/notification-letter-dialog.tsx`
- Modify: `apps/web/src/lib/api/announcement.ts`（删 `extractNotificationData` 函数，:581 起）
- Test: Create `apps/web/src/lib/notification-letter-delivery-modes.test.ts`

**Interfaces:**
- Consumes: 既有 `winnerOptions`、`refreshBatch(bpId)`、`batchRows`（type 含 status/checked/disabled）、`publicity`、`uploadFile`、`getPmBidProject`、`deliverAwardLetter`、`uploadProjectStageAttachment`、`formatWinnerPriceContent`（弹窗内既有）；新 import：`validateAwardLetterFile`（`@/lib/api/bid`）。
- Produces: Step 联合类型新增 `"deliver"`；新 state `deliverBusyId`/`deliverErrors`；新函数 `deliverFile(row, e)`。

- [ ] **Step 1: 写失败测试**

创建 `apps/web/src/lib/notification-letter-delivery-modes.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 通知书入口两轨改造（spec 2026-12-21-notification-letter-delivery-modes-design）：
 *  系统录入＋文件递送两卡、审批表提取轨清零、文件递送页逐家上传定向发出、工具栏独立入口下线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/tender-write/notification-letter-dialog.tsx");
const announcementApi = read("./api/announcement.ts");
const tenderWritePage = read("../app/(main)/tender-write/page.tsx");

test("入口步两卡：系统录入（副行用户口述句）＋文件递送", () => {
  assert.ok(dialog.includes("系统录入"), "系统录入卡");
  assert.ok(dialog.includes("按项目数据与评标结果（第一中标候选人）直接生成，无需上传文件"), "系统录入副行文案");
  assert.ok(dialog.includes("文件递送"), "文件递送卡");
});

test("审批表提取轨清零", () => {
  assert.ok(!dialog.includes("上传定标审批表"), "旧卡标题已删");
  assert.ok(!dialog.includes("正在识别定标审批表"), "旧 loading 文案已删");
  assert.ok(!dialog.includes("extractNotificationData"), "弹窗不再调提取");
  assert.ok(!dialog.includes("aiIdentifyField"), "逐字段 AI 识别（依赖提取文本）已删");
  assert.ok(!announcementApi.includes("extractNotificationData"), "lib 孤儿函数已删");
});

test("文件递送页：公示状态＋逐家行＋「校验→FileAsset→挂定标步骤→定向发出」链＋已签收置灰", () => {
  assert.ok(dialog.includes('step === "deliver"'), "deliver 步分支");
  assert.ok(/type Step = "upload" \| "edit" \| "publish" \| "deliver";/.test(dialog), "Step 类型含 deliver");
  assert.ok(dialog.includes("validateAwardLetterFile"), "文件校验前置");
  assert.ok(dialog.includes("uploadFile(file, 'contract_document')"), "登记发出用 FileAsset");
  assert.ok(/uploadProjectStageAttachment\(p\.id, 'AWARD_DECISION'/.test(dialog), "挂定标步骤附件");
  assert.ok(/deliverAwardLetter\(bp\.id,[\s\S]{0,300}letterAssetId: asset\.id/.test(dialog), "定向发出带文件");
  assert.ok(/disabled=\{r\.disabled\}/.test(dialog), "已签收行置灰");
});

test("工具栏独立入口下线：tender-write 页不再有公告/通知书两枚按钮与挂载", () => {
  assert.ok(!tenderWritePage.includes("NotificationHubDialog"), "通知书 hub 挂载已删");
  assert.ok(!tenderWritePage.includes("setShowNotificationDialog"), "通知书按钮已删");
  assert.ok(!tenderWritePage.includes("setShowAnnouncementDialog"), "公告按钮已删");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-delivery-modes.test.ts
```
Expected: FAIL（4 用例中前三红——现状无系统录入/文件递送/deliver，提取链仍在；第 4 条「工具栏下线」属 Task 2 范围，本任务先跳过该条红——**执行注**：把第 4 个 test 块先注释掉加 `// Task 2 启用`，Task 2 再放开）。

- [ ] **Step 3: 实现（弹窗）**

按锚点逐处落：

① `type Step = "upload" | "edit" | "publish";`（:98）→ `type Step = "upload" | "edit" | "publish" | "deliver";`

② 删状态与引用：`extracting`(:158)、`fileInputRef`(:162)、`aiLoading`(:186)、`aiCandidates`(:187)、`storedExtractedText`(:188)；import 里删 `extractNotificationData`(:28) 与 `FieldCandidate`(:38，保留 ProjectManagementItem)；删 `handleFileSelected` 整函数(:527 起) 与含 `aiIdentifyField` 的逐字段识别 handler(:584 起一带，连同其 import)；编辑步渲染里的 AI 按钮块(:972 起，`storedExtractedText &&` 条件那段)与候选块(:1087 起)；底部隐藏 `<input ref={fileInputRef} …extractNotificationData 链>(:1159-1163)。旧文案 :288「请改用上传审批表或手动填写」→「请改用系统录入」，:590 附近「AI 识别失败…」随 handler 删除。

③ 入口步两卡（:767 起 `step === "upload"` 分支）：卡 1 标题「自动填入」→「系统录入」（副行原文不动，已是口述句）；卡 2 整块（`模式2：上传定标审批表` 注释起至该 `</button>`）替换为：

```tsx
              {/* ── 模式2：文件递送（2026-12-21，spec 2026-12-21-notification-letter-delivery-modes-design）：
                  线下现成文书上传后按中标人逐家定向发出 ── */}
              <button
                type="button"
                onClick={() => { setDeliverErrors({}); setStep("deliver"); }}
                disabled={autoFilling || !project?.id}
                className="group flex flex-col items-center gap-3 rounded-[16px] border-2 border-dashed border-[oklch(0.55_0.05_258_/_0.18)] bg-[oklch(0.985_0.005_258)] px-6 py-9 text-center transition-all duration-300 hover:bg-[oklch(0.975_0.008_258)] disabled:opacity-50"
                style={{ boxShadow: "inset 2px 2px 6px oklch(0.55 0.03 258 / 0.1), inset -2px -2px 6px oklch(1 0 0 / 0.7)" }}
              >
                <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-[12px] text-[color:var(--accent)]">
                  <Upload size={20} />
                </div>
                <div>
                  <div className="text-sm font-semibold text-[color:var(--foreground)]">文件递送</div>
                  <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">上传线下制作的中标通知书文件，按中标人逐家定向发出至其供应商门户</div>
                </div>
              </button>
```

④ 新 state（放 `batchRows` 一带）：

```ts
  // 文件递送（2026-12-21 两轨改造）：逐家行级忙碌与报错
  const [deliverBusyId, setDeliverBusyId] = useState<string | null>(null);
  const [deliverErrors, setDeliverErrors] = useState<Record<string, string | null>>({});
```

⑤ 新函数 `deliverFile`（放 `deliverOne` 之后，类型用 `batchRows` 的行类型——`typeof batchRows[number]`）：

```ts
  /** 文件递送（2026-12-21，spec §3）：行内「选文件→校验→登记 FileAsset→挂定标步骤→定向发出→刷新行」。
   *  每家一份、逐家独立；已签收行入口置灰不可达。 */
  const deliverFile = async (w: typeof batchRows[number], e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = '';
    if (!file) return;
    const validationError = validateAwardLetterFile(file);
    if (validationError) {
      setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: validationError }));
      return;
    }
    if (!project?.id) return;
    const p = project as ProjectManagementItem;
    setDeliverBusyId(w.supplierId);
    setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: null }));
    try {
      const bp = await getPmBidProject(p.id, p.currentRound ?? 1);
      const asset = await uploadFile(file, 'contract_document');
      try {
        await uploadProjectStageAttachment(p.id, 'AWARD_DECISION', file, p.currentRound ?? 1);
      } catch {
        /* 挂定标步骤失败不阻断发出（门户发出为主；可手动补挂） */
      }
      await deliverAwardLetter(bp.id, {
        winnerName: w.supplierName,
        winnerSupplierId: w.supplierId,
        letterAssetId: asset.id,
        content: {
          winnerName: w.supplierName,
          ...(w.bidPrice != null ? { winnerPrice: formatWinnerPriceContent(String(w.bidPrice)) } : {}),
        },
      });
      await refreshBatch(bp.id);
    } catch (err) {
      setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: userFacingMessage(err, '发出失败，请重试') }));
    } finally {
      setDeliverBusyId(null);
    }
  };
```

⑥ effect 放宽：批量清单 effect(:317) 与公示 effect(:333) 的 `step !== 'publish'` → `step !== 'publish' && step !== 'deliver'`（两处）。

⑦ Modal 标题(:666)加 deliver 分支：`step === "deliver" ? "中标通知书 · 文件递送" : step === "upload" ? …`。

⑧ body 三元链在 `step === "upload"` 分支**之前**插入 deliver 分支：

```tsx
        {step === "deliver" ? (
          <div className="flex flex-col items-center justify-center py-6">
            <div className="w-full max-w-lg space-y-4">
              {/* 公示期状态（发出仍受后端 PUBLICITY_NOT_ENDED 硬闸，此处先行亮出避免死点） */}
              <div className="rounded-[16px] px-5 py-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                <div className="flex items-center gap-2">
                  <Clock size={15} className="text-[color:var(--warning)]" />
                  <span className="text-xs font-bold text-[color:var(--muted-foreground)] uppercase tracking-[0.1em]">公示期状态</span>
                </div>
                <div className="mt-2 text-sm">
                  {publicity?.canIssueAward
                    ? <span className="font-semibold text-[color:var(--success)]">公示期已满，可发出中标通知书</span>
                    : publicity?.hasPublicity
                      ? <span className="text-[color:var(--warning)]">中标候选人公示期未满（截止 {publicity.publicityEnd ? new Date(publicity.publicityEnd).toLocaleString('zh-CN') : '—'}），期满后方可发出</span>
                      : <span className="text-[color:var(--warning)]">{project?.id ? '尚未发布中标公告，发布并公示期满后方可发出中标通知书' : '未关联项目，无法查询公示状态'}</span>}
                </div>
              </div>
              {/* 逐家中标人行：每家一份；已签收置灰、已发未签收可重发覆盖 */}
              {batchRows.map((r) => (
                <div key={r.supplierId} className={`rounded-[16px] px-5 py-4 ${r.disabled ? 'opacity-55' : ''}`} style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="flex-1 text-sm font-semibold text-[color:var(--foreground)]">{r.supplierName}</span>
                    {r.bidPrice != null && <span className="text-xs text-[color:var(--muted-foreground)]">¥{Number(r.bidPrice).toLocaleString('zh-CN')}</span>}
                    <span className="text-[11px] text-[color:var(--muted-foreground)]">
                      {r.status === 'signed' ? '已签收，不可重发' : r.status === 'delivered' ? '已发未签收（再传文件＝重发覆盖）' : '未发'}
                    </span>
                    <label className={r.disabled ? 'pointer-events-none' : ''}>
                      <input
                        type="file"
                        className="hidden"
                        accept=".pdf,.doc,.docx"
                        disabled={r.disabled || deliverBusyId !== null}
                        onChange={(e) => void deliverFile(r, e)}
                      />
                      <span className={`tender-btn text-xs px-3 py-1.5 ${(r.disabled || deliverBusyId !== null) ? 'cursor-not-allowed opacity-60' : ''}`}>
                        {deliverBusyId === r.supplierId ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                        {deliverBusyId === r.supplierId ? '发出中…' : '选择文件并发出'}
                      </span>
                    </label>
                  </div>
                  {deliverErrors[r.supplierId] && (
                    <div className="mt-2 text-xs text-[color:var(--danger)]">{deliverErrors[r.supplierId]}</div>
                  )}
                </div>
              ))}
              {batchRows.length === 0 && (
                <div className="py-4 text-center text-xs text-[color:var(--muted-foreground)]">
                  {winnerOptions.length === 0 && project?.id ? '缺少定标记录（中标人），请先在开评标管理端生成评标结果' : '正在读取中标人与送达状态…'}
                </div>
              )}
            </div>
          </div>
        ) : step === "upload" ? (
```

⑨ footer 三元链加 deliver 分支（publish 之前）：

```tsx
          step === "deliver" ? (
            <>
              <button
                type="button"
                onClick={() => { setStep("upload"); setDeliverErrors({}); }}
                className="neu-btn-soft"
              >
                ← 返回选择方式
              </button>
            </>
          ) : step === "publish" ? (
```

（deliver 无主按钮——动作在行内；loading 中 label 的 input 已 disabled。）

⑩ `formatWinnerPriceContent` 若为组件内私有函数则直接可见；若不在（上一轮修的），搜到后复用，勿重复定义。

- [ ] **Step 4: 实现（lib 孤儿函数）**

`apps/web/src/lib/api/announcement.ts`：删除 `extractNotificationData` 整函数（:581 起至函数结束；删前 grep 全库确认仅弹窗消费——本计划已核，测试文件除外）。全库若有 `.test.` 文件引用它，一并更新（已核：无）。

- [ ] **Step 5: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-delivery-modes.test.ts src/lib/notification-letter-winner-select.test.ts src/lib/multi-winner-letters.test.ts src/lib/notification-letter-batch.test.ts src/lib/api/notification-letter-export.test.ts
npx tsc --noEmit
npx eslint src/components/tender-write/notification-letter-dialog.tsx src/lib/api/announcement.ts
```
Expected: delivery-modes 3 用例绿（第 4 条仍注释）；既有 5 份全绿；tsc 0；eslint 0 errors（警告数不多于改前）。

- [ ] **Step 6: 提交**

```bash
git add apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/api/announcement.ts apps/web/src/lib/notification-letter-delivery-modes.test.ts
git commit -m "feat(notice): 通知书入口两轨——系统录入＋文件递送（逐家上传挂步骤定向发出），删审批表提取轨

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/api/announcement.ts apps/web/src/lib/notification-letter-delivery-modes.test.ts
git show --stat HEAD
```

---

### Task 2: 工具栏独立入口下线

**Files:**
- Modify: `apps/web/src/app/(main)/tender-write/page.tsx`（两按钮 :657-663、两 state :172-173、两挂载 :745-761、imports :26-27、`Megaphone`/`Mail` 图标 import 若无他用一并删）
- Test: 放开 `notification-letter-delivery-modes.test.ts` 第 4 个 test 块的注释

- [ ] **Step 1: 放开第 4 个测试块（去注释），跑确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-delivery-modes.test.ts
```
Expected: 第 4 条 FAIL（按钮仍在）。

- [ ] **Step 2: 实现**

删除：① 两枚按钮（`<Megaphone …>公告` 与 `<Mail …>通知书` 的两个 `<button>`）；② `showAnnouncementDialog`/`showNotificationDialog` state；③ `:745-761` 两处 `{show…Dialog && …}` 挂载块；④ imports：`AnnouncementDialog`/`NotificationHubDialog` 两行；⑤ `Megaphone`/`Mail` 若删除后无引用则从 lucide import 移除。**不动**该页其他按钮与逻辑。

- [ ] **Step 3: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-delivery-modes.test.ts
npx tsc --noEmit
```
Expected: 4/4 绿；tsc 0。

- [ ] **Step 4: 提交**

```bash
git add "apps/web/src/app/(main)/tender-write/page.tsx" apps/web/src/lib/notification-letter-delivery-modes.test.ts
git commit -m "feat(notice): 采购文件编写工具栏下线公告/通知书独立入口（正路=项目04步/定标步骤）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- "apps/web/src/app/(main)/tender-write/page.tsx" apps/web/src/lib/notification-letter-delivery-modes.test.ts
git show --stat HEAD
```

---

### Task 3: 收尾验证

- [ ] **Step 1:**

```bash
cd apps/web && npm test
npx tsc --noEmit && cd .. && pnpm --filter web lint && bash scripts/copy-lint.sh
```
Expected: 全量 0 失败（既有 651＋新增 delivery-modes 4）；tsc/lint/copy-lint 通过。

- [ ] **Step 2: 人工验收（用户复核）**

1. 定标步骤 → 中标通知书：两卡；「系统录入」行为同原自动填入（下拉/批量/锁金额）；
2. 「文件递送」：公示状态行＋逐家行（状态对）；选 PDF → 该家门户收到、定标步骤出现附件、行变「已发未签收」；再传＝重发；已签收置灰；
3. 工具栏「采购文件编写」无「公告」「通知书」按钮；项目 04 步公告向导正常。

- [ ] **Step 3: 若有修复按文件提交（同前例 pathspec）**
