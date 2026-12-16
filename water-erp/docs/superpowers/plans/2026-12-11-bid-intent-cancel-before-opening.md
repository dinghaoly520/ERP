# 拟参与取消窗口改为「开标前 24 小时」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 供应商门户「拟参与」的取消窗口从「确认后 24 小时内」改为「开标前 24 小时前随时可取消」（距开标不足 24 小时起不可取消），同步修改说明与提示。

**Architecture:** 服务端单一事实源 `SupplierPortalService.intentStateOf`/`intentCancelBlocker` 改窗口口径（取消截止 = `openTime − 24h`，未排开标可取消），读端/写端点/前端按钮判定全部沿用既有单源结构不改接线；前端仅改 `intentButtonState` 的窗口判定与弹窗文案。

**Tech Stack:** NestJS 11 + Prisma（jest 单测）、Next.js 16 + React 19（node:test 读源码/行为用例）。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-12-supplier-bid-intent-design.md` §16（2026-12-11 修订）。

## Global Constraints

- **并行会话协作约定（CLAUDE.md 2026-08-26）**：禁 `git add -A` / `git add .` / `git stash`；只提交本计划明确列出的文件。`apps/api/src/supplier-portal/supplier-portal.service.ts` 工作区里有并行线（供应商注册材料收口线）的未提交 hunk（约 1246 / 4604-4814 行），**提交该文件必须走「git diff 摘自有 hunk → git apply --cached」手术**，勿整文件 `git add`。
- 确认侧闸门不动：可确认至投标截止（意向是投递前置，开标前最后 24 小时内仍须能确认）；`confirmBidIntent` 幂等不刷新 `confirmedAt` 的行为保留。
- 边界口径：`now >= openTime − 24h` 即不可取消（恰满即不可）；前端 `deadlineMs > nowMs` 才算窗口内，两端一致。
- 提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 所有命令在 `water-erp/` 仓库目录下执行。

---

### Task 1: 服务端——取消截止改为 openTime − 24 小时（TDD）

**Files:**
- Modify: `apps/api/src/supplier-portal/supplier-portal.service.ts`（常量 ~172 行；`intentCancelBlocker`/`intentStateOf` ~2048-2068 行；`confirmBidIntent`/`cancelBidIntent` 的 select 与注释 ~2083-2148 行）
- Test: `apps/api/src/supplier-portal/supplier-portal.service.spec.ts`（列表富化 ~1195-1224；详情三态 ~1227-1257；确认响应 ~2968-2982；cancelBidIntent describe ~2985-3053；mock 注释 ~147）

**Interfaces:**
- Produces（后续任务与前端依赖的既有形状，字段名不变）：`intentStateOf` 返回的 `{ intentConfirmable, intentCancellable, intentCancelDeadline }`，其中 `intentCancelDeadline` 语义改为 `openTime − 24h`（ISO 串；未排开标或未确认为 null）。
- 新常量 `INTENT_CANCEL_BEFORE_OPENING_MS = 24 * 60 * 60 * 1000`（替换 `INTENT_CANCEL_WINDOW_MS`，后者删除）。

- [ ] **Step 1: 改单测到新口径（先红）**

改 `supplier-portal.service.spec.ts` 五处：

①（~147 行 mock 注释）：

```ts
      // 取消意向（2026-12-11：开标前 24 小时前可取消）走 deleteMany——删行即恢复未确认
```

② 列表富化用例（~1195-1213）：三行 mock 的 `openTime` 从 `future`（+1 小时，新口径下距开标不足 24 小时=不可取消，用例会红）改为独立常量：

```ts
      const future = new Date(Date.now() + 3600_000);
      const openAt = new Date(Date.now() + 48 * 3600_000); // 48 小时后开标：距开标超 24 小时 → 可取消
```

三行 mock 项目里 `openTime: future` → `openTime: openAt`；断言与注释改：

```ts
      const confirmedAt = new Date(Date.now() - 3600_000); // 一小时前确认
      prisma.supplierBidIntent.findMany.mockResolvedValue([{ projectId: 'p-open', confirmedAt }]);
      const r = await service.listBidProjects(1, 20, {}, 's1');
      const open: any = r.items.find((i: any) => i.id === 'p-open');
      const invited: any = r.items.find((i: any) => i.id === 'p-invited');
      expect(open.intentApplicable).toBe(true);
      expect(open.myIntent).toBe(true);
      expect(open.intentConfirmable).toBe(false); // 已确认→不可再确认
      // 2026-12-11：距开标超 24 小时且未投递 → 可取消，取消截止=开标时间−24 小时（与确认时刻无关）
      expect(open.intentCancellable).toBe(true);
      expect(open.intentCancelDeadline).toBe(new Date(openAt.getTime() - 86400_000).toISOString());
```

（后续 `invited`/`nego`/`intentKeys` 断言不动。）

③ 详情三态用例（~1227-1243）：mock 项目补 `openTime`（10 小时后开标=距开标不足 24 小时）：

```ts
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        openTime: new Date(Date.now() + 10 * 3600_000),
        isExtractionOnly: false, clarifications: [],
      });
```

断言与注释改：

```ts
      // 2026-12-11：距开标不足 24 小时 → 不可取消；取消截止时刻照常给出（=开标时间−24 小时）
      expect(r.intentCancellable).toBe(false);
      expect(r.intentCancelDeadline).toBe(new Date(new Date(Date.now() + 10 * 3600_000).getTime() - 86400_000).toISOString());
```

（毫秒差会让两端 `Date.now()` 不严格相等——把 openTime 提为局部常量再引用：

```ts
      const openAt = new Date(Date.now() + 10 * 3600_000);
      // mock 里 openTime: openAt；断言 new Date(openAt.getTime() - 86400_000).toISOString()
```

）

④ 「详情：窗口内确认且未投递」用例（~1245-1257）：mock 项目补 `openTime: new Date(Date.now() + 48 * 3600_000)`，并补未排开标可取消断言：

```ts
      const openAt = new Date(Date.now() + 48 * 3600_000);
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        openTime: openAt,
        isExtractionOnly: false, clarifications: [],
      });
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      prisma.supplierBidIntent.findUnique.mockResolvedValue({ confirmedAt: new Date(Date.now() - 600_000) });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancelDeadline).toBe(new Date(openAt.getTime() - 86400_000).toISOString());
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1' }); // 已投递（未撤回）的标书
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(false);
      // 未排开标（openTime 空，2026-12-11 裁定可取消）
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p-open', companyId: 'co-mine', projectCode: 'BID-1', projectManagementItemId: null,
        name: '公开项目', stage: 'SUBMIT', deadline: new Date(Date.now() + 3600_000),
        isExtractionOnly: false, clarifications: [],
      });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancellable).toBe(true);
      expect((await service.getBidProject('p-open', 'sup-1') as any).intentCancelDeadline).toBeNull();
```

⑤ 确认响应用例（~2968-2982）：`baseProject`（~2865 行）补 `openTime: new Date(Date.now() + 48 * 3600_000)`（注释：48 小时后开标——距开标超 24 小时，确认即可取消）；用例改名与断言：

```ts
    it('确认响应带取消窗口（2026-12-11）：未投递 → intentCancellable=true，intentCancelDeadline=开标时间−24 小时', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      const confirmedAt = new Date(Date.now() - 60_000);
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt });
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      const r = await service.confirmBidIntent('s1', 'p1');
      expect(r).toMatchObject({ confirmed: true, intentConfirmable: false, intentCancellable: true });
      expect(r.intentCancelDeadline).toBe(new Date((baseProject.openTime as Date).getTime() - 86400_000).toISOString());
      // 存量已投递者补确认：标书在，不能取消
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1' });
      expect((await service.confirmBidIntent('s1', 'p1')).intentCancellable).toBe(false);
    });
```

⑥ cancelBidIntent describe（~2985-3053）整组替换为：

```ts
  describe('cancelBidIntent（2026-12-11：开标前 24 小时前可取消，窗口与确认时刻无关）', () => {
    const live = {
      id: 'p1', companyId: 'c1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400_000),
      openTime: new Date(Date.now() + 48 * 3600_000), isExtractionOnly: false, // 48 小时后开标：距开标超 24 小时 → 可取消
    };

    function mockIntent(confirmedAt: Date | null, project: Partial<typeof live> = live) { // Partial：未排开标用例要传去掉 openTime 的对象
      prisma.bidProject.findUnique.mockResolvedValue(project);
      prisma.supplierBidIntent.findUnique.mockResolvedValue(confirmedAt ? { confirmedAt } : null);
      prisma.supplierBidSubmission.findFirst.mockResolvedValue(null);
      prisma.supplierBidIntent.deleteMany.mockResolvedValue({ count: 1 });
    }

    it('距开标超 24 小时、未投递：删除意向行，回到未确认态（截标前可重新确认）——确认多久了无关', async () => {
      mockIntent(new Date('2026-11-01T00:00:00Z')); // 40 天前确认：窗口只看开标时间（2026-12-11）
      const r = await service.cancelBidIntent('s1', 'p1');
      expect(prisma.supplierBidIntent.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1', supplierId: 's1' } });
      expect(r).toMatchObject({ cancelled: true, intentConfirmable: true, intentCancellable: false, intentCancelDeadline: null });
    });

    it('未排开标（openTime 空）→ 照样可取消（2026-12-11 裁定）', async () => {
      const { openTime: _omit, ...noOpen } = live;
      mockIntent(new Date('2026-11-01T00:00:00Z'), noOpen);
      await expect(service.cancelBidIntent('s1', 'p1')).resolves.toMatchObject({ cancelled: true });
      expect(prisma.supplierBidIntent.deleteMany).toHaveBeenCalled();
    });

    it('距开标不足 24 小时 → 409 INTENT_CANCEL_WINDOW_CLOSED，不删行', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, openTime: new Date(Date.now() + 10 * 3600_000) });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('恰满开标前 24 小时 → 已不可取消（边界含）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, openTime: new Date(Date.now() + 24 * 3600_000) });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('已开标 → 409 INTENT_CANCEL_STAGE_CLOSED（距开标再远也不可取消：开标后承诺进入履约计数）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), { ...live, stage: 'OPENING' });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_STAGE_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('已投递标书 → 409 INTENT_CANCEL_SUBMITTED，不删行（先撤回标书再取消）', async () => {
      mockIntent(new Date(Date.now() - 3600_000));
      prisma.supplierBidSubmission.findFirst.mockResolvedValue({ id: 'sub-1' });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_SUBMITTED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('无意向 → 幂等成功（不抛、不删行），返回未确认态', async () => {
      mockIntent(null);
      await expect(service.cancelBidIntent('s1', 'p1')).resolves.toMatchObject({
        cancelled: true, intentConfirmable: true, intentCancellable: false, intentCancelDeadline: null,
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('截标已过且距开标不足 24 小时 → 409（旧口径「截标后 24 小时内仍可取消」作废）', async () => {
      mockIntent(new Date(Date.now() - 3600_000), {
        ...live, deadline: new Date(Date.now() - 60_000), openTime: new Date(Date.now() + 10 * 3600_000),
      });
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'INTENT_CANCEL_WINDOW_CLOSED' },
      });
      expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    });

    it('项目不存在 → 404 NOT_FOUND', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(null);
      await expect(service.cancelBidIntent('s1', 'p1')).rejects.toMatchObject({
        response: { code: 'NOT_FOUND' },
      });
    });
  });
```

- [ ] **Step 2: 跑单测确认红**

Run: `pnpm --filter api test -- supplier-portal.service.spec`
Expected: FAIL——`intentCancelDeadline`/`intentCancellable` 断言与 409 用例按新口径不匹配（实现还是旧的 confirmedAt+24h）。

- [ ] **Step 3: 改服务实现**

改 `supplier-portal.service.ts` 四处（改前先确认该文件并行线 hunk 仍在 1246/4604-4814 区域、与下列位置不重叠）：

① 常量（~172 行）：

```ts
export const INTENT_CANCEL_BEFORE_OPENING_MS = 24 * 60 * 60 * 1000;
```

（替换 `export const INTENT_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;`）

② blocker 与派生态（~2048-2068 行整段替换）：

```ts
  /** 意向不可取消的原因（2026-12-11 起按「开标前 24 小时」口径；列表/详情 intentCancellable 与取消端点闸门同源）：
   *  已开标（DOWNLOAD/SUBMIT 之外）——开标后承诺进入履约计数；距开标不足 24 小时（恰满即不可）。
   *  未排开标（openTime 为空）不卡窗口——2026-12-11 裁定可取消。 */
  private intentCancelBlocker(project: { stage: string; openTime?: Date | null }): { code: string; error: string } | null {
    if (!['DOWNLOAD', 'SUBMIT'].includes(project.stage)) {
      return { code: 'INTENT_CANCEL_STAGE_CLOSED', error: '项目已开标，参与意向不能取消' };
    }
    if (project.openTime && Date.now() >= project.openTime.getTime() - INTENT_CANCEL_BEFORE_OPENING_MS) {
      return { code: 'INTENT_CANCEL_WINDOW_CLOSED', error: '距开标时间不足 24 小时，参与意向不能取消' };
    }
    return null;
  }

  /** 意向派生态（2026-11-12 / 2026-12-09 / 2026-12-11）：可确认 / 可取消 / 取消截止时刻——确认与取消两个端点的返回、
   *  列表与详情的读端都取这一份，前端只照着显示、不自己推。已投递（未撤回）标书的不可取消。
   *  取消截止 = 开标时间 − 24 小时（与确认时刻无关）；未排开标 → null（此时可取消）。 */
  private intentStateOf(project: { stage: string; deadline: Date | null; openTime?: Date | null }, confirmedAt: Date | null, hasSubmitted: boolean) {
    return {
      intentConfirmable: this.computeIntentConfirmable(project, confirmedAt !== null),
      intentCancellable: confirmedAt !== null && !hasSubmitted && this.intentCancelBlocker(project) === null,
      intentCancelDeadline: confirmedAt && project.openTime
        ? new Date(project.openTime.getTime() - INTENT_CANCEL_BEFORE_OPENING_MS).toISOString()
        : null,
    };
  }
```

③ `confirmBidIntent`：select 补 `openTime: true`；两处注释改：

```ts
      select: { id: true, companyId: true, stage: true, deadline: true, openTime: true, isExtractionOnly: true },
```

```ts
  /** 确认参与意向（2026-11-12）：公开项目、幂等（重复确认保留首次时间——履约计数以首次确认为准）。
   *  开标前 24 小时前可取消（2026-12-11，见 cancelBidIntent）；返回里带取消窗口供前端就地改按钮。 */
```

```ts
      update: {}, // 幂等：重复确认不刷新 confirmedAt（取消窗口看开标时间、与确认时刻无关——2026-12-11）
```

④ `cancelBidIntent`：select 补 `openTime: true`；**调用点改单参**（blocker 签名去掉了 `confirmedAt`，旧调用 TS 编译红）；方法注释改：

```ts
    const blocker = this.intentCancelBlocker(project);
```

```ts
      select: { id: true, stage: true, deadline: true, openTime: true, isExtractionOnly: true },
```

```ts
  /** 取消参与意向（2026-12-09 允许取消、2026-12-11 窗口改为开标前 24 小时）：距开标超 24 小时、项目仍在投标期、未投递标书。
   *  删除意向行——不另设撤回态：全部读端都以「有意向行」为已确认，删行即回到未确认，无需逐处过滤。
   *  未排开标（openTime 空）可取消；取消后可在截标前重新确认。无意向时幂等成功（并发双击兜底）。 */
```

- [ ] **Step 4: 跑单测确认绿**

Run: `pnpm --filter api test -- supplier-portal.service.spec`
Expected: PASS（全套，含未动的其它用例）。

- [ ] **Step 5: 提交（hunk 手术——该文件有并行线未提交改动）**

```bash
# 1) 生成含并行线+自有改动的完整 diff
git diff -- apps/api/src/supplier-portal/supplier-portal.service.ts > /tmp/service-all.patch
# 2) 编辑 /tmp/service-all.patch：删掉并行线的 hunk（头为 @@ -1246,@@ -4604,@@ -4630,@@ -4697,@@ -4813 附近、
#    内容涉及 correction/registration 的），只留自有 hunk（常量 ~172、blocker/intentStateOf/端点 ~2048-2148）
# 3) 只把自有 hunk 应用进暂存区（spec 测试文件无并行线改动，整文件 add）
git apply --cached /tmp/service-all.patch
git add apps/api/src/supplier-portal/supplier-portal.service.spec.ts
# 4) 核对暂存内容：hunk 只应在 ~172 与 ~2048-2148 区域
git diff --cached -- apps/api/src/supplier-portal/supplier-portal.service.ts | grep '^@@'
# 5) 提交
git commit -m "feat(supplier-portal): 拟参与取消窗口改为开标前24小时——openTime−24h 截止，未排开标可取消（spec §16，2026-12-11）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

（若 `git apply --cached` 因上下文不匹配失败——并行线改动蔓延到了自有 hunk 附近——改用 `git diff` 手工拼只含自有改动的 patch 再应用；不许整文件 add、不许 stash。）

---

### Task 2: 前端——按钮形态判定与文案（TDD）

**Files:**
- Modify: `apps/supplier-portal-next/src/lib/bid-intent-button.ts`（全文 27 行，判定函数）
- Modify: `apps/supplier-portal-next/src/components/bid-intent-dialog.tsx`（注释与确认弹窗第三句 ~54、~59-60、~82 行）
- Modify: `apps/supplier-portal-next/src/lib/api/bid.ts`（三处注释 ~23、~52、~55 行）
- Modify: `apps/supplier-portal-next/src/app/(main)/bids/page.tsx`（三处注释 ~94、~345、~421 行）
- Modify: `apps/supplier-portal-next/src/app/(main)/bids/[id]/page.tsx`（四处注释 ~195、~210、~545、~1088 行）
- Test: `apps/supplier-portal-next/src/lib/__tests__/bid-intent-button.test.ts`
- Test: `apps/supplier-portal-next/src/lib/__tests__/bid-intent-cancel-wiring.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `intentCancelDeadline`（= `openTime − 24h`，未排开标为 null）。
- Produces: `intentButtonState(s, nowMs)` 签名不变；`deadline` 为 null/undefined 且 `intentCancellable` → `"cancel"`。

- [ ] **Step 1: 改两个测试到新口径（先红）**

`bid-intent-button.test.ts`——头注释与「截止缺失」用例替换：

```ts
/**
 * 意向按钮的形态判定（2026-12-11：开标前 24 小时前可取消，窗口只看开标时间）——项目机会列表行与详情操作条共用。
 * 「可取消」由两样一起定：服务端读的时候判定可取消（未开标、未投递、距开标超 24 小时），
 * 且取消截止时刻还没到（页面开着跨过截止时刻的，按时刻再判一次）。
 * 截止时刻为 null = 未排开标（2026-12-11 裁定可取消）——凭服务端可取消标记放行，闸门必放行；
 * 解析不出来的非 ISO 串仍按不可取消处理（不给点了会被拒的按钮）。
 */
```

```ts
test("未排开标（截止时刻 null）且可取消 → 取消参与；读不出/解析不了（非 ISO 串）→ 已确认参与", () => {
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: null }), NOW), "cancel");
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: undefined }), NOW), "cancel");
  assert.equal(intentButtonState(confirmed({ intentCancelDeadline: "待定" }), NOW), "confirmed");
});
```

（替换原「取消截止时刻缺失或读不出 → 已确认参与（不凭「可取消」标记放行）」一例；其余用例不动。）

`bid-intent-cancel-wiring.test.ts`——头注释第 3-4 行、`WINDOW_NOTE` 常量与对应断言消息：

```ts
 * - 确认弹窗加一句营业范围警示，并把「开标前 24 小时前可随时取消」写进提示；
 * - 开标前 24 小时前，项目机会列表行与详情操作条的按钮换成「取消参与」，点了先弹确认再取消。
```

```ts
const WINDOW_NOTE = '<p className="sp-intent-note">开标前 24 小时前可随时取消参与意向，此后不可取消；确认参与意向后方可投递标书。</p>';
```

```ts
  assert.ok(dialog.includes(WINDOW_NOTE), "提示里写明开标前 24 小时前可随时取消");
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/bid-intent-button.test.ts src/lib/__tests__/bid-intent-cancel-wiring.test.ts`
Expected: FAIL（按钮 null 不放行 / WINDOW_NOTE 旧句不在）。

- [ ] **Step 3: 改实现与文案**

① `bid-intent-button.ts` 头注释与判定（整文件替换性修改，函数签名不动）：

```ts
/**
 * 意向按钮的形态（项目机会列表行与详情操作条共用）。
 *
 * 2026-12-11 起开标前 24 小时前可随时取消（窗口只看开标时间、与确认时刻无关）：
 * 确认了且未到取消截止 →「取消参与」，出了窗口 →「已确认参与」。
 * 「可取消」由两样一起定——服务端读的时候判定可取消（未开标、未投递、距开标超 24 小时），
 * 且取消截止时刻还没到（页面开着跨过截止时刻的，按时刻再判一次）。截止时刻为 null
 * = 未排开标（2026-12-11 裁定可取消）——凭服务端标记放行，闸门必放行，不存在点了会被拒的按钮；
 * 非 ISO 串解析成 NaN 的仍按不可取消处理。
 */
```

```ts
  const deadlineMs = s.intentCancelDeadline ? new Date(s.intentCancelDeadline).getTime() : null;
  const withinWindow = deadlineMs === null || deadlineMs > nowMs;
  return s.intentCancellable && withinWindow ? "cancel" : "confirmed";
```

② `bid-intent-dialog.tsx`：
- 第三句（~54 行）：

```tsx
      <p className="sp-intent-note">开标前 24 小时前可随时取消参与意向，此后不可取消；确认参与意向后方可投递标书。</p>
```

- 取消弹窗头注释（~59-60 行）：

```ts
/** 取消参与意向弹窗（2026-12-09 允许取消、2026-12-11 窗口改为开标前 24 小时）。说清取消后的去向——
 *  截标时间前可以重新确认，已截标就不能了。成功后 toast + onCancelled（带服务端返回的意向状态）。 */
```

- catch 注释（~82 行）：

```ts
      /* API 层已全局错误 toast（距开标不足 24 小时 / 已开标 / 已投递标书等） */
```

③ `lib/api/bid.ts` 三处注释：

```ts
/** 意向的派生状态（服务端单一事实源）：能否确认 / 能否取消 / 取消截止时刻（开标时间 − 24 小时，2026-12-11；未排开标为 null） */
```

```ts
  /** 确认参与意向（2026-11-12）：公开项目投递前置；幂等。开标前 24 小时前可取消（2026-12-11），返回里带取消窗口 */
```

```ts
  /** 取消参与意向（2026-12-11）：开标前 24 小时前、项目仍未开标、未投递标书；返回取消后的状态（能否重新确认） */
```

④ 页面注释（仅注释，逻辑不动）——`bids/page.tsx`：

```ts
  // 拟参与 / 取消参与 弹窗的目标行（2026-11-12 确认、2026-12-11 起开标前 24 小时前可取消）：
```

```ts
                        // 拟参与 / 取消参与（开标前 24 小时前）/ 已确认参与——与详情操作条同一判定
```

```ts
          // 确认后：按钮换成「取消参与」，取消截止时刻取接口返回（开标时间 − 24 小时）
```

`bids/[id]/page.tsx`：

```ts
  // ── 拟参与意向（2026-11-12 履约闭环）：未确认前不可投递；开标前 24 小时前可取消（2026-12-11）──
```

```ts
  // 按钮：拟参与 / 取消参与（开标前 24 小时前、未开标、未投递）/ 已确认参与；过了取消截止时刻由 30 秒重算翻回
```

```tsx
                      /* 开标前 24 小时前可取消（2026-12-11）；常规样式——不及「拟参与」那样强调 */
```

```tsx
      {/* 取消参与意向弹窗（2026-12-11）：开标前 24 小时前可取消 */}
```

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter supplier-portal-next exec tsx --test src/lib/__tests__/bid-intent-button.test.ts src/lib/__tests__/bid-intent-cancel-wiring.test.ts`
Expected: PASS。

再跑全门户测试（防其它读源码用例被注释/文案改动波及）：
Run: `pnpm --filter supplier-portal-next test`
Expected: PASS（全量）。

- [ ] **Step 5: 提交**

```bash
git add apps/supplier-portal-next/src/lib/bid-intent-button.ts \
        apps/supplier-portal-next/src/components/bid-intent-dialog.tsx \
        apps/supplier-portal-next/src/lib/api/bid.ts \
        "apps/supplier-portal-next/src/app/(main)/bids/page.tsx" \
        "apps/supplier-portal-next/src/app/(main)/bids/[id]/page.tsx" \
        apps/supplier-portal-next/src/lib/__tests__/bid-intent-button.test.ts \
        apps/supplier-portal-next/src/lib/__tests__/bid-intent-cancel-wiring.test.ts
git commit -m "feat(supplier-portal-next): 拟参与取消窗口改开标前24小时——按钮null截止放行+弹窗与注释文案（spec §16）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

（提交前 `git status --short` 核对这七个文件之外不混入并行线文件。）

---

### Task 3: e2e 用例更新

**Files:**
- Modify: `apps/api/test/supplier.e2e-spec.ts`（夹具 ~1061 行；意向取消用例 ~1127-1171 行）

**Interfaces:**
- Consumes: Task 1 的服务端口径（`intentCancelDeadline = openTime − 24h`；openTime 改到 now+10h 触发 409）。

- [ ] **Step 1: 改夹具与用例**

夹具（~1061 行）——openTime 挪出边界（原 +24h 恰压在新截止点上=不可取消）：

```ts
          openTime: new Date(Date.now() + 48 * 3600_000), deadline: new Date(Date.now() + 49 * 3600_000),
```

用例（~1127-1171 行）替换为：

```ts
    it('开标前 24 小时前可取消：取消→投递回意向闸→重新确认；距开标不足 24 小时/已开标 → 409（2026-12-11）', async () => {
      const projectId = await createOpenProject();
      const submitBody = { bidPrice: '100', hostDecryptAuthorized: true };
      const post = (path: string) =>
        request(app.getHttpServer()).post(`/api/supplier-portal/bid-projects/${projectId}/${path}`)
          .set('Cookie', intentCookie).set('X-Portal', 'supplier');
      const submit = () =>
        request(app.getHttpServer()).post(`/api/supplier-portal/bid-submissions/${projectId}/submit`)
          .set('Cookie', intentCookie).set('X-Portal', 'supplier').send(submitBody);
      const proj = await prisma.bidProject.findUnique({ where: { id: projectId }, select: { openTime: true } });

      // 1) 确认 → 返回取消窗口（开标时间 − 24 小时）
      const confirm = await post('confirm-intent').expect(201);
      expect(confirm.body.intentCancellable).toBe(true);
      expect(confirm.body.intentCancelDeadline).toBe(new Date(proj!.openTime!.getTime() - 86400_000).toISOString());

      // 2) 窗口内取消 → 意向行删除；投递回到意向闸
      const cancel = await post('cancel-intent').expect(201);
      expect(cancel.body).toMatchObject({ cancelled: true, intentConfirmable: true, intentCancellable: false });
      expect(await prisma.supplierBidIntent.count({ where: { projectId } })).toBe(0);
      expect((await submit().expect(400)).body.code).toBe('INTENT_REQUIRED');

      // 3) 重新确认（新行新确认时刻；取消窗口只看开标时间）；重复取消幂等 201
      const reconfirm = await post('confirm-intent').expect(201);
      expect(new Date(reconfirm.body.confirmedAt).getTime()).toBeGreaterThanOrEqual(new Date(confirm.body.confirmedAt).getTime());
      await post('cancel-intent').expect(201);
      await post('cancel-intent').expect(201);
      expect(await prisma.supplierBidIntent.count({ where: { projectId } })).toBe(0);

      // 4) 距开标不足 24 小时 → 409 INTENT_CANCEL_WINDOW_CLOSED，意向行保留
      await post('confirm-intent').expect(201);
      await prisma.bidProject.update({
        where: { id: projectId },
        data: { openTime: new Date(Date.now() + 10 * 3600_000) },
      });
      const late = await post('cancel-intent').expect(409);
      expect(late.body.code).toBe('INTENT_CANCEL_WINDOW_CLOSED');
      expect(await prisma.supplierBidIntent.count({ where: { projectId } })).toBe(1);

      // 5) 已开标 → 409 INTENT_CANCEL_STAGE_CLOSED（窗口未满也不可取消）
      await prisma.bidProject.update({ where: { id: projectId }, data: { openTime: new Date(Date.now() + 48 * 3600_000) } });
      await prisma.bidProject.update({ where: { id: projectId }, data: { stage: 'OPENING' } });
      const opened = await post('cancel-intent').expect(409);
      expect(opened.body.code).toBe('INTENT_CANCEL_STAGE_CLOSED');
      expect(await prisma.supplierBidIntent.count({ where: { projectId } })).toBe(1);
    });
```

- [ ] **Step 2: 跑 e2e（破坏性 seed——先与用户确认可重灌开发库）**

Run: `pnpm --filter api test:e2e -- supplier`
Expected: supplier 套件 PASS（含改写的意向取消用例）。

注意：e2e 会清库重灌 seed（`db:seed` 破坏性）。用户正在看 dev 数据时先征得同意；不便跑时跳过本步、依赖 CI e2e 闸，并向用户说明。

- [ ] **Step 3: 提交**

```bash
git add apps/api/test/supplier.e2e-spec.ts
git commit -m "test(supplier-e2e): 意向取消用例改开标前24小时口径——夹具openTime挪出边界、409步改openTime（spec §16）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 收尾验证与记忆更新

**Files:**
- Verify: 全仓（`pnpm verify`）
- Modify（仓外记忆）: `~/.claude/projects/-Users-qihao-ERP2-ERP/memory/bid-intent-cancel-ruling.md`

- [ ] **Step 1: 全量本地验证闸**

Run: `pnpm verify`（`scripts/verify-ci-local.sh`：shared/client build → prisma → api tsc/lint → 8 门户 tsc → 五闸 → api 全量单测 → shared+8 门户 node:test，全程 TZ=UTC）
Expected: 全绿。红则修复后再收尾（时区敏感用例尤其注意——本改动的时间断言全用 `Date.now()` 相对值，不受 TZ 影响）。

- [ ] **Step 2: 更新记忆 `bid-intent-cancel-ruling.md`**

在文末追加（并改 description 行的日期摘要）：

```markdown
2026-12-11 用户裁定（推翻 2026-12-09 的「确认后 24 小时内」）：取消窗口改为**开标前 24 小时前随时可取消**——截止=开标时间−24 小时（恰满即不可），窗口与确认时刻无关。未排开标（openTime 空）→ 可取消（只受未开标/未投递约束）；前端按钮判定在截止为 null 时凭服务端标记放行（不再「读不出不放行」）。旧两条未裁定边界随之消解：截标后不可取消（10 分钟规则下距开标必不足 24h）；重新确认无「重计」问题。确认侧不动（可确认至投标截止，最后 24 小时内确认即处于不可取消窗口）。错误码不变、文案改「距开标时间不足 24 小时，参与意向不能取消」。spec §16；两处旧边界（How to apply 第 3 条）整体作废。
```

- [ ] **Step 3: 汇报**

向用户汇报：三个提交号、e2e 是否跑了（或说明留给 CI）、`pnpm verify` 结果、并行线文件未受扰动（`git status` 里其改动仍在工作区）。

---

## Self-Review 记录

- **Spec 覆盖**：§16.1 口径（截止/边界/未排开标/幂等保留/确认侧不动）→ Task 1；§16.2 服务端+前端+文案 → Task 1/2；§16.3 三层测试 → Task 1/2/3；记忆更新 → Task 4。无缺口。
- **占位符扫描**：无 TBD/TODO；所有代码步骤给了完整代码。
- **类型一致性**：`intentCancelBlocker(project: { stage; openTime? })` 与调用点（`intentStateOf` 内传整个 project 对象）匹配；`openTime?: Date | null` 兼容 mock 里缺字段的旧对象（undefined 视同 null）；前端 `deadlineMs: number | null` 判定与测试断言一致。
