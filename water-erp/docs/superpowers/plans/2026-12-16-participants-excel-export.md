# 投标情况 Excel 导出 实施计划（单任务）

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development 或 executing-plans。

**Goal:** :3005 信息发布中心「投标情况」列表弹窗加「导出数据」按钮，exceljs 客户端导出全量内容。

**Architecture:** 纯前端——新 `lib/participants-export.ts`（exceljs 生成+下载，照 `lib/excel-export.ts` 先例）+ `notice/page.tsx` 弹窗接线；无后端改动。spec：`docs/superpowers/specs/2026-12-16-participants-excel-export-design.md`。

## Global Constraints

- 禁 `git add -A`；只 add 本任务文件；提交结尾 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 文案中文；按钮 `neu-btn-xs`（颜色用变体/既有类，不写颜色工具类）。
- 测试：node:test（`cd apps/web && npx tsx --test <file>`）；读源码去注释用本门户 `helpers/strip-comments`；`npx tsc --noEmit`；`bash scripts/copy-lint.sh`。

---

### Task 1: 导出函数 + 弹窗按钮

**Files:**
- Create: `apps/web/src/lib/participants-export.ts`
- Test: `apps/web/src/lib/participants-export.test.ts`、`apps/web/src/lib/__tests__/participants-export-wiring.test.ts`（路径照本门户既有测试位置惯例）
- Modify: `apps/web/src/app/(main)/notice/page.tsx`（仅 ParticipantsModal 内）

**Interfaces:**
- Consumes: `getParticipants` 的 `ParticipantsResult`/`Participant`（`lib/api/announcement.ts` L255-280）；`collectSharedIps`（`lib/participant-shared-ip.ts`）；`STAGE_LABEL`（`@water-erp/shared`）；exceljs。
- Produces: `exportParticipantsToExcel(result: ParticipantsResult, announcement: { id: string; title: string }): string`（返回文件名，内部完成下载——照 excel-export.ts 的 Blob+anchor 先例，异常上抛由调用方 toast）。

- [ ] **Step 1: 写失败测试**（`participants-export.test.ts`，node:test，真实 exceljs 跑）：

```ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildParticipantsWorkbook, participantsExportFilename } from './participants-export';
import type { ParticipantsResult } from './api/announcement';

const fixture: ParticipantsResult = {
  project: { name: '某水库除险加固', projectCode: 'SWHI-TP-202601', stage: 'SUBMIT', deadline: '2026-01-15T10:00:00+08:00' },
  suppliers: [
    { supplierName: '甲公司', tags: ['水利施工', '一级'], downloadCount: 3, submitted: true, withdrawn: false,
      lastDownloadAt: '2026-01-02T09:00:00+08:00', lastDownloadIp: '1.1.1.1',
      intentConfirmedAt: '2026-01-01T09:00:00+08:00', confirmedIp: '1.1.1.1',
      submittedAt: '2026-01-14T16:00:00+08:00', submittedIp: '1.1.1.1' },
    { supplierName: '乙公司', downloadCount: 0, submitted: false, withdrawn: true },
    { supplierName: '丙公司', tags: [], downloadCount: 1, submitted: false, withdrawn: false,
      lastDownloadAt: '2026-01-03T09:00:00+08:00', lastDownloadIp: '2.2.2.2' },
  ],
  stats: { total: 3, submitted: 1, intentConfirmed: 1 },
  hasBidDocument: true,
};

test('概况/统计行 + 列序 + 行映射 + 同 IP 标记', async () => {
  const wb = buildParticipantsWorkbook(fixture, { id: 'a1', title: '某水库除险加固采购公告' });
  const ws = wb.worksheets[0];
  assert.equal(ws.name, '投标情况');
  assert.match(ws.getRow(1).getCell(1).text, /某水库除险加固/);
  assert.match(ws.getRow(1).getCell(1).text, /SWHI-TP-202601/);
  assert.match(ws.getRow(2).getCell(1).text, /参与 3 家/);
  const header = ws.getRow(4).values as string[];
  assert.deepEqual(header.slice(1), ['序号', '供应商', '业务标签', '投递状态', '下载次数', '最近下载时间', '最近下载 IP', '确认参与时间', '确认参与 IP', '投递时间', '投递 IP', '同 IP 多家']);
  assert.equal(ws.getRow(5).getCell(2).value, '甲公司');
  assert.equal(ws.getRow(5).getCell(4).value, '已投递');
  assert.equal(ws.getRow(5).getCell(12).value, '是'); // 1.1.1.1 仅甲公司用 → 不共享？——夹具里 1.1.1.1 三处均为甲公司，非共享；改夹具：乙公司 confirmedIp 也用 1.1.1.1 才构成共享
  assert.equal(ws.getRow(6).getCell(4).value, '已撤回');
  assert.equal(ws.getRow(6).getCell(6).value, '');
  assert.equal(ws.getRow(7).getCell(3).value, '');
  assert.equal(ws.getRow(7).getCell(12).value, ''); // 2.2.2.2 仅丙公司
});
```
（注：上面第 5 行「同 IP=是」的断言自相矛盾——**实施时把乙公司夹具加 `confirmedIp: '1.1.1.1'`**，使 1.1.1.1 被 ≥2 家共用，则甲、乙两行「同 IP 多家」均为「是」、丙为空。以修正后的断言为准。）

```ts
test('文件名：项目编号优先，缺失回落标题前 30 字 + 时间戳', () => {
  assert.match(participantsExportFilename(fixture, { id: 'a1', title: 'T' }), /^投标情况-SWHI-TP-202601-\d{8}-\d{4}\.xlsx$/);
  const noProj = { ...fixture, project: null };
  assert.match(participantsExportFilename(noProj, { id: 'a1', title: '某某公告标题' }), /^投标情况-某某公告标题-\d{8}-\d{4}\.xlsx$/);
});
```

- [ ] **Step 2: 跑红** — `npx tsx --test src/lib/participants-export.test.ts` FAIL（模块不存在）。

- [ ] **Step 3: 实现** `participants-export.ts`：导出 `buildParticipantsWorkbook`（纯构建，返回 Workbook——便于测试不触发下载）与 `participantsExportFilename`；`exportParticipantsToExcel` 组合二者并走 Blob+anchor 下载（照 `excel-export.ts` L112-116：`await wb.xlsx.writeBuffer()` → Blob → `URL.createObjectURL` → `a.download=文件名; a.click(); revoke`）。概况行合并 A:L；表头加粗+底色照既有写法；「同 IP 多家」=该行的 lastDownloadIp/confirmedIp/submittedIp 任一 ∈ `collectSharedIps(suppliers)` → 「是」（红字），否则空；时间 `new Date(x).toLocaleString('zh-CN')`，null/undefined 出空串；`stats` 中「已下载文件 N 家」= suppliers 里 downloadCount>0 计数；项目 null 时概况行只写统计。

- [ ] **Step 4: 跑绿**。

- [ ] **Step 5: 弹窗接线**（`notice/page.tsx` ParticipantsModal）：供应商明细表 `<table>` 上方加一行右对齐按钮：

```tsx
<div className="mb-2 flex justify-end">
  <button
    type="button"
    className="neu-btn-xs"
    disabled={!result}
    onClick={() => {
      try {
        const name = exportParticipantsToExcel(result!, { id: announcement.id, title: announcement.title });
        toast.success(`已导出：${name}`);
      } catch (err) {
        toast.error(userFacingMessage(err, '导出失败，请重试'));
      }
    }}
  >
    <Download size={13} /> 导出数据
  </button>
</div>
```
（`Download` 从 lucide-react 引；`userFacingMessage` 用本页既有 import；`announcement.title` 为列表项字段——先读 ParticipantsModal 的 props 确认字段名。）

- [ ] **Step 6: 接线绊线测试**（读源码，strip-comments）：notice/page.tsx 含 `exportParticipantsToExcel(`、按钮文案「导出数据」、`disabled={!result}`。

- [ ] **Step 7: 全套验证** — `npx tsc --noEmit` + 新测试 + copy-lint；Commit：

```bash
git add apps/web/src/lib/participants-export.ts apps/web/src/lib/participants-export.test.ts apps/web/src/lib/__tests__/participants-export-wiring.test.ts "apps/web/src/app/(main)/notice/page.tsx"
git commit -m "feat(notice): 投标情况弹窗导出数据按钮——exceljs 全量导出（2026-12-16 裁定：仅列表弹窗）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```
