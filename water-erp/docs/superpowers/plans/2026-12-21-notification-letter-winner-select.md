# 通知书中标人选择化＋批量连发＋公告优先带入 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通知书弹窗的「中标人名称」改为常驻下拉（定标 winner 集合）、发布步批量逐家连发（失败续发）、自动填入公告优先。

**Architecture:** 纯前端（`apps/web`）：一个清单合并纯函数（`mergeDeliveryState`）＋弹窗内 `loadWinnerOptions`（公告优先回退链）＋字段 select 化（删 chip 块）＋ `handlePublish` 重构为逐家函数循环。后端零改动。

**Tech Stack:** React 19 组件 `notification-letter-dialog.tsx`、node:test（纯函数行为测试＋读源码绊线，引用 `apps/web/src/lib/__tests__/helpers/strip-comments.ts`）。

**Spec:** `docs/superpowers/specs/2026-12-21-notification-letter-winner-select-design.md`

## Global Constraints

- 仅改 `apps/web`；后端接口、`AwardLetterDelivery` 模型、docx 模板、开标确认面板 `PublicityBanner` 零改动。
- 维持 2026-12-08 裁定：**每家一份、抬头金额各自**；`draft.winnerName` 仍承载当前编制家（单值），不拼多家人名。
- tender-write 域下拉用**原生 select**（禁瓷片化裁定）。
- 无 winner 集合（独立编制入口无项目/无评标结果）时字段**回退现有文本输入**、无批量清单，发布行为维持现行。
- 独立编制入口终点动作=导出落盘（2026-10-23 裁定）不变。
- 文案全中文；提示走 `userFacingMessage`。
- 读源码测试一律引用 `apps/web/src/lib/__tests__/helpers/strip-comments.ts`。
- 并行会话规则：`git add`/`git commit` 带明确路径，提交后核 `git show --stat HEAD`；禁 `git add -A`。
- 工作目录 `/Users/qihao/ERP2/ERP/water-erp`；单测在 `apps/web` 下 `npx tsx --test <文件>`。

---

### Task 1: 批量清单纯函数 `mergeDeliveryState`

**Files:**
- Create: `apps/web/src/lib/notification-letter-batch.ts`
- Test: `apps/web/src/lib/notification-letter-batch.test.ts`

**Interfaces:**
- Produces（Task 4 消费）：
  - `type BatchRowStatus = 'undelivered' | 'delivered' | 'signed'`
  - `interface WinnerOptionRow { supplierId: string; supplierName: string; bidPrice?: string | null }`
  - `mergeDeliveryState(winners: WinnerOptionRow[], deliveries: Array<{ supplierName: string; deliveredAt?: string | null; signedAt?: string | null }>): Array<WinnerOptionRow & { status: BatchRowStatus; checked: boolean; disabled: boolean }>`

- [ ] **Step 1: 写失败测试**

创建 `apps/web/src/lib/notification-letter-batch.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { mergeDeliveryState, type WinnerOptionRow } from "./notification-letter-batch";

/** 通知书批量连发清单（spec 2026-12-21-notification-letter-winner-select-design §3）：
 *  送达/签收状态与默认勾选规则的单一实现。 */
const W = (id: string, name: string): WinnerOptionRow => ({ supplierId: id, supplierName: name });

test("无送达记录 → 全部未发、默认全勾", () => {
  const rows = mergeDeliveryState([W("a", "甲公司"), W("b", "乙公司")], []);
  assert.deepEqual(rows.map(r => [r.status, r.checked, r.disabled]),
    [["undelivered", true, false], ["undelivered", true, false]]);
});

test("已签收 → 置灰不可选；已发未签收 → 默认不勾可手勾", () => {
  const rows = mergeDeliveryState(
    [W("a", "甲公司"), W("b", "乙公司"), W("c", "丙公司")],
    [
      { supplierName: "甲公司", deliveredAt: "2026-12-01T00:00:00Z", signedAt: "2026-12-02T00:00:00Z" },
      { supplierName: "乙公司", deliveredAt: "2026-12-01T00:00:00Z", signedAt: null },
    ],
  );
  assert.deepEqual(rows.map(r => [r.status, r.checked, r.disabled]), [
    ["signed", false, true],
    ["delivered", false, false],
    ["undelivered", true, false],
  ]);
});

test("按名称 trim 匹配；对不上的送达记录忽略", () => {
  const rows = mergeDeliveryState([W("a", " 甲公司 ")],
    [{ supplierName: "甲公司", deliveredAt: "x", signedAt: null }, { supplierName: "别家", deliveredAt: "x", signedAt: null }]);
  assert.equal(rows[0].status, "delivered");
});

test("空 winner 集合 → 空清单", () => {
  assert.deepEqual(mergeDeliveryState([], [{ supplierName: "甲", deliveredAt: "x", signedAt: null }]), []);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-batch.test.ts
```
Expected: FAIL——`Cannot find module ... notification-letter-batch`。

- [ ] **Step 3: 最小实现**

创建 `apps/web/src/lib/notification-letter-batch.ts`：

```ts
/** 通知书批量连发清单（2026-12-21，spec 2026-12-21-notification-letter-winner-select-design）：
 *  winner 集合 × 送达/签收记录 的合并与默认勾选规则——已签收置灰不可选（后端
 *  AWARD_LETTER_ALREADY_SIGNED 硬闸）、已发未签收默认不勾（手勾=重发换文件）、未发默认全勾。
 *  AwardLetterStatus 无 supplierId，按 supplierName trim 全等匹配。 */
export type BatchRowStatus = 'undelivered' | 'delivered' | 'signed';

export interface WinnerOptionRow {
  supplierId: string;
  supplierName: string;
  bidPrice?: string | null;
}

export interface DeliveryLike {
  supplierName: string;
  deliveredAt?: string | null;
  signedAt?: string | null;
}

export function mergeDeliveryState(
  winners: WinnerOptionRow[],
  deliveries: DeliveryLike[],
): Array<WinnerOptionRow & { status: BatchRowStatus; checked: boolean; disabled: boolean }> {
  const byName = new Map<string, DeliveryLike>();
  for (const d of deliveries) {
    const key = (d.supplierName ?? '').trim();
    if (key) byName.set(key, d);
  }
  return winners.map((w) => {
    const d = byName.get(w.supplierName.trim());
    const status: BatchRowStatus = !d ? 'undelivered' : d.signedAt ? 'signed' : 'delivered';
    return {
      ...w,
      status,
      checked: status === 'undelivered',
      disabled: status === 'signed',
    };
  });
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-batch.test.ts
```
Expected: PASS（4 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/lib/notification-letter-batch.ts apps/web/src/lib/notification-letter-batch.test.ts
git commit -m "feat(notice): 通知书批量连发清单纯函数 mergeDeliveryState（签收置灰/已发不勾/未发全勾）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/lib/notification-letter-batch.ts apps/web/src/lib/notification-letter-batch.test.ts
git show --stat HEAD
```

---

### Task 2: 公告优先 `loadWinnerOptions`（winnerOptions/自动填入改造）

**Files:**
- Modify: `apps/web/src/components/tender-write/notification-letter-dialog.tsx`（`winnerOptions` effect 约 198-214 行、`handleAutoFill` 约 226-265 行）
- Test: Create `apps/web/src/lib/notification-letter-winner-select.test.ts`

**Interfaces:**
- Consumes: 既有 `getPublicityStatus`/`getBidProjectDetail`（已在 `@/lib/api/bid` import）。
- Produces（组件内）：`loadWinnerOptions(bpId: string): Promise<{ rows: Array<{ supplierId: string; supplierName: string; bidPrice?: string | null }>; source: 'notice' | 'evaluation' }>`（Task 3/4 的选择器与清单数据源）。

- [ ] **Step 1: 写失败测试**

创建 `apps/web/src/lib/notification-letter-winner-select.test.ts`：

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 通知书中标人选择化＋批量连发＋公告优先带入（spec 2026-12-21-notification-letter-winner-select-design）
 *  的读源码绊线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/tender-write/notification-letter-dialog.tsx");

test("公告优先链：loadWinnerOptions 先 getPublicityStatus（winners），回退评标结果 filter(winner)", () => {
  assert.ok(dialog.includes("const loadWinnerOptions = async"), "函数存在");
  assert.ok(/loadWinnerOptions[\s\S]{0,600}getPublicityStatus/.test(dialog), "先读公示状态（公告公示口径 winners）");
  assert.ok(/loadWinnerOptions[\s\S]{0,1200}evaluationResults[\s\S]{0,200}filter\(\(r\) => r\.winner\)/.test(dialog), "回退评标结果 winner 过滤");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: FAIL（函数不存在）。

- [ ] **Step 3: 实现**

`notification-letter-dialog.tsx`：

① 在 `winnerOptions` state 声明（约 :197）之后新增：

```ts
  /** 公告优先（2026-12-21，spec §4）：公示载体已发布且带 winners → 公告公示口径的中标人全集；
   *  否则回退评标结果 filter(winner)（现行口径）。选择器与批量清单共用。 */
  const loadWinnerOptions = async (bpId: string): Promise<{
    rows: Array<{ supplierId: string; supplierName: string; bidPrice?: string | null }>;
    source: 'notice' | 'evaluation';
  }> => {
    try {
      const st = await getPublicityStatus(bpId);
      if (st.hasPublicity && st.winners && st.winners.length > 0) {
        return {
          rows: st.winners.map((w) => ({ supplierId: w.supplierId, supplierName: w.supplierName, bidPrice: w.bidPrice != null ? String(w.bidPrice) : null })),
          source: 'notice',
        };
      }
    } catch {
      /* 公示状态读不到 → 回退评标结果 */
    }
    const detail = await getBidProjectDetail(bpId);
    const rows = (detail.evaluationResults ?? [])
      .filter((r) => r.winner)
      .sort((a, b) => a.rank - b.rank)
      .map((r) => ({ supplierId: r.supplierId, supplierName: r.supplierName, bidPrice: r.bidPrice }));
    return { rows, source: 'evaluation' };
  };
```

② 现有 `winnerOptions` useEffect（`getPmBidProject(...).then((bp) => getBidProjectDetail(bp.id)).then(...)` 整段）改为：

```ts
  useEffect(() => {
    if (!isOpen || !project?.id) { setWinnerOptions([]); return; }
    let alive = true;
    const p = project as ProjectManagementItem;
    getPmBidProject(project.id, p.currentRound ?? 1)
      .then((bp) => loadWinnerOptions(bp.id))
      .then(({ rows }) => { if (alive) setWinnerOptions(rows); })
      .catch(() => { if (alive) setWinnerOptions([]); });
    return () => { alive = false; };
  }, [isOpen, project]);
```

③ `handleAutoFill` 的 winner 取数段（`const bp = await getPmBidProject(...)` 起到 `const price = ...` 行）替换为：

```ts
      const bp = await getPmBidProject(project.id, p.currentRound ?? 1);
      // 公告优先带入（2026-12-21）：公示载体已发布按其 winners，否则评标结果；默认选中集合首位
      const { rows: winnerRows, source } = await loadWinnerOptions(bp.id);
      const winner = winnerRows[0];
      const price = winner?.bidPrice ?? (p.contractAmount != null ? String(p.contractAmount) : '');
```

（下游 `setDraft` 里 `winnerName: winner?.supplierName || p.awardedSupplier || prev.winnerName || ''` 维持不变——无 winner 时回退项目字段，不再拿非 winner 第一名顶替。）④ 同函数 `setFileName('已按项目数据与评标结果自动填入')` 改为：

```ts
      setFileName(source === 'notice'
        ? `已按项目数据与中标公告自动填入（中标人 ${winnerRows.length} 家，默认选中第一家）`
        : '已按项目数据与评标结果自动填入');
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git commit -m "feat(notice): 通知书 winner 集合改公告优先带入（getPublicityStatus.winners，回退评标结果）

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git show --stat HEAD
```

---

### Task 3: 「中标人名称」字段选择化＋删 chip 块

**Files:**
- Modify: `apps/web/src/components/tender-write/notification-letter-dialog.tsx`（`fields` 约 :466、select 渲染约 :830、chip 块约 :745）
- Test: 追加 `apps/web/src/lib/notification-letter-winner-select.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `winnerOptions`；既有 `pickWinner`（名称选中回填金额＋大写）。

- [ ] **Step 1: 追加失败测试**

在 `notification-letter-winner-select.test.ts` 末尾追加：

```ts
test("字段选择化：winnerName 随 winnerOptions 出 select（原生）、选中联动金额；无集合回退文本；chip 块已删", () => {
  assert.ok(/const fields = useMemo/.test(dialog), "fields 改为 useMemo（随 winnerOptions 计算）");
  assert.ok(/winnerOptions\.length > 0\s*\?\s*\{\s*key: "winnerName"[\s\S]{0,200}type: "select"/.test(dialog), "有集合时 winnerName 为 select");
  assert.ok(dialog.includes('placeholder: "中标人名称"'), "无集合回退文本输入（placeholder 仍在）");
  assert.ok(/field\.key === "winnerName"[\s\S]{0,300}pickWinner/.test(dialog), "选中联动 pickWinner 回填金额");
  assert.ok(!dialog.includes("多家并列中标（{winnerOptions.length} 家）"), "旧 chip 块锚点已删");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: 新用例 FAIL。

- [ ] **Step 3: 实现**

① `const fields = [`（约 :466）改为 `useMemo`，`winnerName` 行按集合切换类型：

```ts
  const fields = useMemo(() => [
    { key: "category" as const, label: "类别", type: "select" as const, options: CATEGORY_OPTIONS },
    { key: "project" as const, label: "项目", type: "combo" as const },
    { key: "procurementMethod" as const, label: "采购方式", type: "select" as const, options: PROCUREMENT_METHOD_OPTIONS },
    { key: "projectName" as const, label: "项目名称", placeholder: "项目名称" },
    // 选择化（2026-12-21，spec §2）：有 winner 集合时为原生 select（单家也显示、选中回填金额）；
    // 无集合（独立编制入口/无评标结果）回退文本输入
    winnerOptions.length > 0
      ? { key: "winnerName" as const, label: "中标人名称", type: "select" as const, options: winnerOptions.map((w) => w.supplierName) }
      : { key: "winnerName" as const, label: "中标人名称", placeholder: "中标人名称" },
    { key: "department" as const, label: "需求部门", placeholder: "需求部门" },
    // ……（其余字段原样保留：controlPrice/winnerPrice/winnerPriceChinese/contactName/contactPhone/contactEmail/signatureDate）
  ], [winnerOptions]);
```

（注意文件顶部已 import `useMemo` 则复用，没有则加进 React import。）

② select 渲染处（约 :830 `{field.type === "select" ? (` 的 `<select ... onChange={...}>`）——`onChange` 换为统一处理函数，对 `winnerName` 联动 `pickWinner`：

```tsx
                            <select
                              value={draft[field.key]}
                              onChange={(e) => {
                                handleFieldChange(field.key, e.target.value);
                                if (field.key === "winnerName") {
                                  const w = winnerOptions.find((o) => o.supplierName === e.target.value);
                                  if (w) pickWinner(w);
                                }
                              }}
```

（其余 select 属性与外观类名原样保留。）

③ 删除 chip 块：搜 `多家并列中标（{winnerOptions.length} 家）——选择当前编制的中标人` 所在的整个 `{winnerOptions.length >= 2 && ( ... )}` 块（约 :745-767）。

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: PASS（2 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git commit -m "feat(notice): 通知书「中标人名称」常驻原生下拉（定标 winner 集合、选中回填金额），删 ≥2 家 chip 块

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git show --stat HEAD
```

---

### Task 4: 批量连发（清单 UI＋handlePublish 逐家循环）

**Files:**
- Modify: `apps/web/src/components/tender-write/notification-letter-dialog.tsx`（`@/lib/api/bid` import :35、发布步 JSX 约 :663-727、`handlePublish` 约 :279-330、底部按钮约 :516）
- Test: 追加 `apps/web/src/lib/notification-letter-winner-select.test.ts`

**Interfaces:**
- Consumes: Task 1 `mergeDeliveryState`/`WinnerOptionRow`（`@/lib/notification-letter-batch`）、Task 2 `loadWinnerOptions`/`winnerOptions`、既有 `getAwardLetterStatus`（`@/lib/api/bid`，需加 import）。

- [ ] **Step 1: 追加失败测试**

在 `notification-letter-winner-select.test.ts` 末尾追加：

```ts
test("批量连发：清单状态规则接入 mergeDeliveryState；逐家循环失败续发＋结束汇总；已签收不可选", () => {
  assert.ok(dialog.includes("mergeDeliveryState"), "接入清单合并纯函数");
  assert.ok(dialog.includes("getAwardLetterStatus"), "拉取送达/签收记录");
  assert.ok(/deliverOne[\s\S]{0,800}exportNotificationLetter/.test(dialog), "逐家函数含生成 docx");
  assert.ok(/for \(const .+ of .*\) \{[\s\S]{0,600}try \{[\s\S]{0,600}deliverOne/.test(dialog), "循环逐家、每家独立 try");
  assert.ok(dialog.includes("失败续发"), "失败继续下一家的注释/语义存在");
  assert.ok(/成功 \$\{.*\} 家/.test(dialog), "结束汇总（成功 N 家）");
  assert.ok(dialog.includes("已签收，不可重发"), "已签收行置灰说明");
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: 新用例 FAIL。

- [ ] **Step 3: 实现**

① import 行（:35）扩为：

```ts
import { getBidProjectDetail, getPublicityStatus, deliverAwardLetter, getAwardLetterStatus, type PublicityStatus } from "@/lib/api/bid";
import { mergeDeliveryState, type WinnerOptionRow } from "@/lib/notification-letter-batch";
```

② 新增 state 与拉取 effect（放在 `publicity` 相关 state 旁）：

```ts
  // 批量连发（2026-12-21，spec §3）：送达/签收记录 + 逐家勾选（默认规则见 mergeDeliveryState）
  const [deliveries, setDeliveries] = useState<Array<{ supplierName: string; deliveredAt: string | null; signedAt: string | null }>>([]);
  const [batchChecks, setBatchChecks] = useState<Record<string, boolean>>({});
  const [batchRows, setBatchRows] = useState<Array<WinnerOptionRow & { status: 'undelivered' | 'delivered' | 'signed'; checked: boolean; disabled: boolean }>>([]);

  useEffect(() => {
    if (step !== 'publish' || !project?.id || winnerOptions.length === 0) { setBatchRows([]); setBatchChecks({}); return; }
    let alive = true;
    const p = project as ProjectManagementItem;
    getPmBidProject(project.id, p.currentRound ?? 1)
      .then((bp) => getAwardLetterStatus(bp.id))
      .then((rows) => {
        if (!alive) return;
        setDeliveries(rows);
        const merged = mergeDeliveryState(winnerOptions, rows);
        setBatchRows(merged);
        setBatchChecks(Object.fromEntries(merged.map((r) => [r.supplierId, r.checked])));
      })
      .catch(() => { if (alive) { setBatchRows(mergeDeliveryState(winnerOptions, [])); setBatchChecks(Object.fromEntries(mergeDeliveryState(winnerOptions, []).map((r) => [r.supplierId, r.checked]))); } });
    return () => { alive = false; };
  }, [step, project, winnerOptions]);
```

③ 发布步 JSX：在公示期状态卡（`公示载体` 区块所在卡片）之后、`{publishError && (` 之前插入清单卡：

```tsx
              {/* 逐家发出清单（2026-12-21，spec §3）：每家一份、金额各自；已签收置灰、已发默认不勾（手勾=重发）、未发默认全勾 */}
              {winnerOptions.length > 0 && (
                <div className="rounded-[16px] px-5 py-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                  <div className="flex items-center gap-2">
                    <Users size={15} className="text-[color:var(--accent)]" />
                    <span className="text-xs font-bold text-[color:var(--muted-foreground)] uppercase tracking-[0.1em]">逐家发出（{winnerOptions.length} 家中标人）</span>
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {batchRows.map((r) => (
                      <label key={r.supplierId} className={`flex items-center gap-2 rounded-[10px] px-3 py-2 text-sm ${r.disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                        <input
                          type="checkbox"
                          className="neu-checkbox"
                          checked={batchChecks[r.supplierId] ?? false}
                          disabled={r.disabled || publishing}
                          onChange={(e) => setBatchChecks((prev) => ({ ...prev, [r.supplierId]: e.target.checked }))}
                        />
                        <span className="flex-1 text-[color:var(--foreground)]">{r.supplierName}</span>
                        {r.bidPrice != null && <span className="text-xs text-[color:var(--muted-foreground)]">¥{Number(r.bidPrice).toLocaleString('zh-CN')}</span>}
                        <span className="text-[11px] text-[color:var(--muted-foreground)]">
                          {r.status === 'signed' ? '已签收，不可重发' : r.status === 'delivered' ? '已发未签收（勾选=重发换文件）' : '未发'}
                        </span>
                      </label>
                    ))}
                    {batchRows.length === 0 && <div className="text-xs text-[color:var(--muted-foreground)]">正在读取送达状态…</div>}
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">勾选多家将逐家生成并定向发出（每家一份、抬头与金额各自）；某家失败会继续下一家，结束后汇总。</p>
                </div>
              )}
```

（`Users` 图标加进 lucide-react import。）

④ `handlePublish` 重构——现行主体（`const bp = await getPmBidProject(...)` 至台账导出段）改为：无集合路径维持原逻辑；有集合路径走 `deliverOne` 循环。在 `handlePublish` 定义前新增：

```ts
  /** 逐家发出（2026-12-21，spec §3）：克隆当前草稿、覆盖该家中标人三字段（金额取集合该家价），
   *  生成 docx → 上传 → 定向发出 → 回传定标附件（非阻塞）。 */
  const deliverOne = async (w: WinnerOptionRow, bpId: string): Promise<void> => {
    const perDraft = {
      ...draft,
      winnerName: w.supplierName,
      ...(w.bidPrice != null ? { winnerPrice: String(w.bidPrice), winnerPriceChinese: numberToChineseAmount(String(w.bidPrice)) } : {}),
    };
    const docxResult = await exportNotificationLetter(perDraft, { pmiProjectId: project?.id || undefined });
    const file = new File([docxResult.blob], docxResult.fileName, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const asset = await uploadFile(file, 'contract_document', {
      onProgress: (l, t) => setDocxUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
    });
    await deliverAwardLetter(bpId, {
      winnerName: w.supplierName,
      winnerSupplierId: w.supplierId,
      letterAssetId: asset.id,
      content: {
        winnerName: w.supplierName,
        ...(w.bidPrice != null ? { winnerPrice: `¥${Number(w.bidPrice).toLocaleString('zh-CN')}` } : {}),
      },
    });
    try {
      await uploadProjectStageAttachment((project as ProjectManagementItem).id, 'AWARD_DECISION', file, (project as ProjectManagementItem).currentRound ?? 1);
    } catch {
      /* 回传失败不阻断（门户发出已成事实） */
    }
  };
```

`handlePublish` 内、`const bp = await getPmBidProject(project.id, p.currentRound ?? 1);` 与 `const detail = await getBidProjectDetail(bp.id);` 之后插入批量分支（原单家校验/发布链仅在无集合时走）：

```ts
      // 批量连发（2026-12-21）：有 winner 集合走清单循环；无集合维持原单家链（含手输名校验）
      if (winnerOptions.length > 0) {
        const targets = batchRows.filter((r) => batchChecks[r.supplierId] && !r.disabled);
        if (targets.length === 0) {
          throw new Error(batchRows.some((r) => !r.disabled) ? '请至少勾选一家中标人' : '全部中标人已签收，不可重发');
        }
        const failures: Array<{ name: string; reason: string }> = [];
        for (const t of targets) {
          try {
            await deliverOne(t, bp.id);
          } catch (e) {
            // 失败续发：该家记原因，继续下一家（已成功的不回滚）
            failures.push({ name: t.supplierName, reason: userFacingMessage(e, '发出失败') });
          }
        }
        if (failures.length > 0) {
          throw new Error(`成功 ${targets.length - failures.length} 家，失败 ${failures.length} 家：${failures.map((f) => `${f.name}（${f.reason}）`).join('；')}——失败家可重试`);
        }
        try { await exportNotificationLedger(draft); } catch {}
        onPublished?.();
        onClose();
        return;
      }
      const detail = await getBidProjectDetail(bp.id);
      // ……（以下为原无集合单家链，原样保留）
```

（注意：原 `const detail = ...` 行上移到批量分支之前共用——`getPmBidProject` 拿 `bp`，批量分支用 `bp.id`；`detail` 仅无集合路径需要，故放在批量分支 return 之后。）

- [ ] **Step 4: 跑测试确认通过**

```bash
cd apps/web && npx tsx --test src/lib/notification-letter-winner-select.test.ts
```
Expected: PASS（3 tests）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git commit -m "feat(notice): 通知书发布步批量连发——逐家清单（签收置灰/已发不勾/未发全勾）、循环失败续发、结束汇总

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- apps/web/src/components/tender-write/notification-letter-dialog.tsx apps/web/src/lib/notification-letter-winner-select.test.ts
git show --stat HEAD
```

---

### Task 5: 收尾验证

**Files:** 无新改动（验证；发现问题回对应任务修）。

- [ ] **Step 1: 类型检查**

```bash
cd apps/web && npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 2: 本门户全量测试**

```bash
cd apps/web && npm test
```
Expected: 全绿（含既有 `winning-notice-import.test.ts`、`bid-award-letter.test.ts` 等同读相关文件的绊线）。

- [ ] **Step 3: lint＋文案闸**

```bash
pnpm --filter web lint
bash scripts/copy-lint.sh
```
Expected: 0 errors；文案闸通过。

- [ ] **Step 4: 人工验收路径（用户复核）**

1. 多家中标且公告已发布的项目 → 定标 → 中标通知书 → 自动填入：提示「已按项目数据与中标公告自动填入（中标人 N 家…）」，「中标人名称」为下拉、切换各家金额随动；
2. 发布配置步：清单列各家（未发全勾、已发不勾、已签收置灰）→ 勾多家确认 → 逐家发出、失败家继续、结束汇总；供应商门户各家各收一份；
3. 单家项目：下拉仅一项默认选中，发布行为同现行；
4. 独立编制入口：字段回退文本输入、导出落盘正常。

- [ ] **Step 5: 若有修复则按文件提交**

```bash
git add <修复的具体文件>
git commit -m "fix(notice): 通知书中标人选择化收尾修复

Co-Authored-By: Claude Code <noreply@anthropic.com>" -- <修复的具体文件>
```
