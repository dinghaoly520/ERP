# :3002 首页公告区「速览加密度」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 首页公告区一屏可见量 4→12 条级；每条带公司色标（页内零撞色）；大卡缩至 1/3 宽。

**Architecture:** 纯 :3002 前端：新增 `lib/company-color.ts`（canon 序分配 16 色板）；`home-client.tsx` 网格比例反转＋侧列滚动全量；`lib/announcements.ts` 与客户端补拉 pageSize 5→10。

**Tech Stack:** Next.js 16 App Router + React 19；`@water-erp/shared` 的 `sortByCompanyName`；node:test（public-portal 测试栈）。

**Spec:** `docs/superpowers/specs/2026-12-21-public-portal-home-announcements-density-design.md`

## Global Constraints

- 色板 16 色 oklch **逐字复制** `apps/web/src/components/company/company-tag.tsx` 的 `COMPANY_PALETTE`（跨门户视觉一致）。
- 公司色=**页内 canon 序分配**（`sortByCompanyName` 去重排序→依序取色板）；禁硬编码公司映射、禁名称哈希（spec §2 反目标）。
- 类型 tab/计数、大卡轮播、titleOnly 灰态、「全部公告 →」链接行为不变。
- 用户可见文案中文；无 emoji。
- 测试命令：`pnpm --filter public-portal test`（在 `water-erp/` 下）；读源码用例引用 `src/lib/__tests__/helpers/strip-comments.ts`（本门户既有份）。
- 提交带明确路径（并行会话约定）；每任务一提交。

---

### Task 1: `lib/company-color.ts` 公司色模块（TDD）

**Files:**
- Create: `apps/public-portal/src/lib/company-color.ts`
- Test: `apps/public-portal/src/lib/__tests__/company-color.test.ts`

**Interfaces:**
- Produces（Task 2 消费）:
  ```ts
  /** 页内公司色映射：names 去重 → sortByCompanyName（canon 序）→ 依序循环取 16 色板。
   *  同一集合恒同色；公司数 ≤16 时页内零撞色。null/undefined/空串剔除。 */
  export function buildCompanyColorMap(names: Array<string | null | undefined>): Map<string, string>
  ```

- [ ] **Step 1: 写失败测试**（`company-color.test.ts`）

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCompanyColorMap, COMPANY_PALETTE } from '../company-color';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('canon 序分配：集团第一、设计第二，色板依序；同集合两次构建结果一致', () => {
  const names = ['四川水发建设有限公司', '四川省水利发展集团有限公司', '四川水发勘测设计研究有限公司'];
  const m = buildCompanyColorMap(names);
  assert.equal([...m.keys()][0], '四川省水利发展集团有限公司');
  assert.equal([...m.keys()][1], '四川水发勘测设计研究有限公司');
  assert.equal(m.get('四川省水利发展集团有限公司'), COMPANY_PALETTE[0]);
  assert.equal(m.get('四川水发勘测设计研究有限公司'), COMPANY_PALETTE[1]);
  assert.deepEqual(buildCompanyColorMap([...names].reverse()), m); // 确定性：输入序无关
});

test('页内零撞色：≤16 家互异；>16 循环色板', () => {
  const names = Array.from({ length: 16 }, (_, i) => `公司${i}号`);
  const colors = [...buildCompanyColorMap(names).values()];
  assert.equal(new Set(colors).size, 16);
  const more = Array.from({ length: 18 }, (_, i) => `公司${i}号`);
  assert.equal(buildCompanyColorMap(more).get('公司0号'), buildCompanyColorMap(more).get('公司16号')); // 循环
});

test('空名/null/undefined 剔除；空集返回空 Map', () => {
  assert.equal(buildCompanyColorMap([null, undefined, '', '  ', '甲公司']).size, 1);
  assert.equal(buildCompanyColorMap([]).size, 0);
});

test('色板与 :3005 company-tag 逐字一致（16 色 oklch）', () => {
  const web = readFileSync(join(__dirname, '../../../../web/src/components/company/company-tag.tsx'), 'utf8');
  const m = web.match(/COMPANY_PALETTE = \[([\s\S]*?)\] as const/);
  assert.ok(m, ':3005 色板源码缺失');
  const webColors = [...m[1].matchAll(/"(oklch\([^"]+\))"/g)].map(x => x[1]);
  assert.deepEqual(COMPANY_PALETTE, webColors);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter public-portal test -- company-color`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**（`company-color.ts`）

```ts
import { sortByCompanyName } from '@water-erp/shared';

/** 16 色工业协调色板（oklch 等明度/等彩度带）——与 :3005 company-tag.tsx 逐字一致
 *  （测试钉住防漂移）。按序消费，公司数>16 循环复用。 */
export const COMPANY_PALETTE = [
  'oklch(0.47 0.12 262)', // 0  藏蓝
  'oklch(0.60 0.15 30)',  // 1  珊瑚
  'oklch(0.58 0.11 195)', // 2  青碧
  'oklch(0.70 0.12 75)',  // 3  琥珀
  'oklch(0.58 0.11 150)', // 4  松绿
  'oklch(0.55 0.13 305)', // 5  靛紫
  'oklch(0.55 0.11 225)', // 6  钢蓝
  'oklch(0.58 0.14 335)', // 7  玫红
  'oklch(0.68 0.11 115)', // 8  橄榄
  'oklch(0.52 0.13 285)', // 9  靛
  'oklch(0.60 0.11 175)', // 10 苔青
  'oklch(0.72 0.12 85)',  // 11 沙金
  'oklch(0.44 0.11 240)', // 12 石墨蓝
  'oklch(0.70 0.13 55)',  // 13 芥末
  'oklch(0.65 0.10 165)', // 14 青瓷
  'oklch(0.50 0.12 355)', // 15 酒红
] as const;

/** 页内公司色映射（2026-12-21 首页公告区色标）：names 去重 → canon 序
 *  （sortByCompanyName：集团第一、设计第二、其余随后，与 /announcements 公司下拉同款）
 *  → 依序循环取色板。同一集合恒同色、页内零撞色（≤16 家）。不依赖内部端点（/api/companies
 *  匿名不可达），也不硬编码注册序（跨环境漂移，spec §2 反目标）。 */
export function buildCompanyColorMap(names: Array<string | null | undefined>): Map<string, string> {
  const distinct = [...new Set(names.map(n => (n ?? '').trim()).filter(Boolean))];
  const sorted = sortByCompanyName(distinct, c => c);
  return new Map(sorted.map((name, i) => [name, COMPANY_PALETTE[i % COMPANY_PALETTE.length]]));
}
```

  （若 `sortByCompanyName` 泛型签名不同——以 `apps/public-portal/src/app/announcements/page.tsx:102` 的用法为准对齐。）

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter public-portal test -- company-color`
Expected: PASS（4 条）

- [ ] **Step 5: 提交**

```bash
cd /Users/qihao/ERP2/ERP && git add water-erp/apps/public-portal/src/lib/company-color.ts water-erp/apps/public-portal/src/lib/__tests__/company-color.test.ts && git commit -m "feat(public-portal): 公司色标模块——canon 序分配 16 色板（页内零撞色、与 :3005 逐字同源）"
```

---

### Task 2: 首页公告区布局重构＋读源码用例

**Files:**
- Modify: `apps/public-portal/src/app/home-client.tsx`（公告区 ~386-520、客户端补拉 ~69、色标行模板）
- Modify: `apps/public-portal/src/app/globals.css`（announce-side-list 滚动容器）
- Test: `apps/public-portal/src/lib/__tests__/home-announce-density.test.ts`（新建，读源码）

**Interfaces:**
- Consumes: Task 1 `buildCompanyColorMap`。
- 既有：`fetchPublicAnnouncements({ type, pageSize })`。

- [ ] **Step 1: 写失败测试**（`home-announce-density.test.ts`，读源码断言）

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from './helpers/strip-comments';

const __dirname = dirname(fileURLToPath(import.meta.url));
const home = stripComments(readFileSync(join(__dirname, '../../app/home-client.tsx'), 'utf8'), { keepLines: true });
const lib = stripComments(readFileSync(join(__dirname, '../announcements.ts'), 'utf8'), { keepLines: true });

test('取数密度：服务端预取与客户端补拉 pageSize 均为 10（原 5）', () => {
  assert.ok(lib.includes('pageSize=10') || lib.includes('pageSize: 10'), '服务端预取须 10');
  assert.match(home, /pageSize:\s*10/);
  assert.ok(!home.match(/pageSize:\s*5\b/), '客户端不得残留 5');
});

test('侧列不再 slice(0,3)：渲染除 featured 外全量', () => {
  assert.ok(!home.includes('.slice(0, 3)'));
});

test('布局反转：大卡 col-span-1、侧列 col-span-2', () => {
  assert.match(home, /announce-featured lg:col-span-1/);
  assert.match(home, /announce-side lg:col-span-2/);
  assert.ok(!home.includes('announce-featured lg:col-span-2'));
});

test('公司色标：行内消费 buildCompanyColorMap', () => {
  assert.match(home, /buildCompanyColorMap/);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter public-portal test -- home-announce-density`
Expected: FAIL（pageSize 5 / slice(0,3) / col-span 旧值）

- [ ] **Step 3: 实现**

  3a. `home-client.tsx` 客户端补拉（~69 行）：`pageSize: 5` → `pageSize: 10`。
  3b. `lib/announcements.ts` `fetchAnnouncementsServer`：`pageSize=5` → `pageSize=10`。
  3c. 公告区组件顶部构建色映射（`announceData` 定义后）：
  ```tsx
  const companyColorMap = useMemo(
    () => buildCompanyColorMap(announceData.flatMap(t => t.items.map(i => i.companyName))),
    [announceData]);
  ```
  3d. 布局：主网格与空态/骨架/错误三分支网格中，`announce-featured lg:col-span-2` → `lg:col-span-1`；`<div className="announce-side">` → `<div className="announce-side lg:col-span-2">`（空态对应两栏同步 1/3+2/3）。
  3e. 大卡内容精简：摘要 `slice(0, 320)` → `slice(0, 120)`；meta 行只留「发布单位」（前置 6px 色点 span，样式见 3h），删「项目编号/截止」两段（1/3 宽放不下；详情页仍可见）。
  3f. 侧列渲染：`.filter((_, i) => i !== featuredIndex).slice(0, 3)` → `.filter((_, i) => i !== featuredIndex)`；列表容器加滚动类。
  3g. 侧列行（正常/壳两支）：公司名前置色点——
  ```tsx
  {item.companyName && (
    <span className="announce-company">
      <span className="announce-company-dot" style={{ backgroundColor: companyColorMap.get(item.companyName) ?? 'oklch(0.62 0.02 258)' }} />
      <span className="truncate">{item.companyName}</span>
    </span>
  )}
  ```
  （壳行同款，色点照给、整行灰态不变。）
  3h. `globals.css` announce 区追加：
  ```css
  .announce-side-list-scroll { max-height: 560px; overflow-y: auto; padding-right: 4px; }
  .announce-side-list-scroll::-webkit-scrollbar { width: 6px; }
  .announce-side-list-scroll::-webkit-scrollbar-thumb { background: oklch(0.7 0.03 258 / 0.35); border-radius: 3px; }
  .announce-company { display: inline-flex; align-items: center; gap: 4px; min-width: 0; font-size: 11px; font-weight: 600; color: #3d4a60; }
  .announce-company-dot { width: 6px; height: 6px; border-radius: 999px; flex: none; }
  ```

- [ ] **Step 4: 跑全部 public-portal 测试确认通过（含既有 home-announce-block 回归）**

Run: `pnpm --filter public-portal test`
Expected: PASS

- [ ] **Step 5: tsc**

Run: `cd apps/public-portal && npx tsc --noEmit`
Expected: 0 错误

- [ ] **Step 6: 提交**

```bash
cd /Users/qihao/ERP2/ERP && git add water-erp/apps/public-portal/src/app/home-client.tsx water-erp/apps/public-portal/src/app/globals.css water-erp/apps/public-portal/src/lib/announcements.ts water-erp/apps/public-portal/src/lib/__tests__/home-announce-density.test.ts && git commit -m "feat(public-portal): 首页公告区速览加密度——大卡缩 1/3、侧列 2/3 滚动全量、公司色标、pageSize 10"
```

---

### Task 3: 收尾验证

- [ ] **Step 1: 全量 verify（或至少 public-portal test + tsc + copy-lint 五闸中的公共门户相关项）**

Run: `pnpm --filter public-portal test && cd apps/public-portal && npx tsc --noEmit`
Expected: 全绿。

- [ ] **Step 2: 汇报**：改动文件、测试数字、视觉验证方法（打开 :3002 首页看公告区：一屏 12 条级、公司色点、大卡 1/3；切类型 tab 与「全部公告」页联动不变）。

## Self-Review 结论

- Spec 覆盖：§3.1 布局（Task 2 3d-3f）、§3.2 色标（Task 1+2 3g/3h）、§3.3 pageSize（Task 2 3a/3b）、§3.4 测试（两任务用例齐）——无缺口。
- 占位符：无。
- 类型一致性：`buildCompanyColorMap(names: Array<string | null | undefined>): Map<string, string>` 两任务一致；`COMPANY_PALETTE` 导出名测试与实现一致。
