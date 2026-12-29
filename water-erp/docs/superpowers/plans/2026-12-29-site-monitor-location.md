# 开标地点与现场监控联动（spec §11）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 仅当项目开标地点为内置监控地址「四川省成都市水发科创中心B栋3楼采购中心」时才可签发/观看现场监控；三处开标地点输入识别相似说法并提示采用规范地址，命中处红色「视频监控」标注。

**Architecture:** `@water-erp/shared` 单源常量+匹配器（模糊只提示、闸只认归一化精确相等）；API 地点闸判定链 = 项目当前轮采购公告 `metadata.openingLocation`（复刻 `resolveOwnAnnouncement` 口径）→ 无公告回退公司默认地点条目 `CompanyPlace.isDefault`；闸接入 view/snapshot（新状态 LOCATION）/签发（403）/项目选择器（monitorable 标记）；:3005 一个共用输入组件覆盖三处输入+两处列表红标，:3007 网格补 LOCATION 文案。

**Tech Stack:** pnpm monorepo；packages/shared（node:test）、apps/api（NestJS 11 + Prisma + jest）、apps/web / apps/bid-portal（Next 16 + React 19 + cgzxui）。

## Global Constraints

- **§11 铁律**：模糊匹配只用于提示采用规范地址，**监控闸只认归一化后精确相等**——相似说法永远不能直接换来监控权限。
- 权威源两级：项目当前轮采购公告 `metadata.openingLocation`（type=BID_NOTICE、status=PUBLISHED、relatedProjectCode 命中项目编号∪PMI 编号、metadata.projectCode 核对——复刻 `apps/api/src/supplier-portal/supplier-portal.service.ts` `resolveOwnAnnouncement` 口径）→ 无公告/字段空回退公司默认条目。
- 内置地址字面量唯一：`四川省成都市水发科创中心B栋3楼采购中心`。
- 零 schema 改动（不建表不加列）。
- 用户可见文案全中文；红色标注用 cgzxui 门户红（`text-[var(--danger)]`——原生元素上可用工具类，手写类上须变体类或 `!` 前缀）；不写机制泄露。
- shared 改后须 `pnpm --filter @water-erp/shared build`（dist 消费）。
- 并行会话共享树：路径限定提交、禁 `git add -A`；提交尾行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 单测不依赖 `.env`；mock 显式。
- 收尾必跑 `pnpm verify`。

---

### Task 1: shared 内置地址与匹配器（TDD）

**Files:**
- Create: `packages/shared/src/monitored-opening-address.ts`
- Test: `packages/shared/src/__tests__/monitored-opening-address.test.ts`
- Modify: `packages/shared/src/index.ts`（加一行 `export * from './monitored-opening-address';`）

**Interfaces:**
- Produces（后续任务与两门户消费）:
  - `MONITORED_OPENING_ADDRESSES: readonly { address: string; badge: string }[]`
  - `normalizeOpeningAddress(value: string | null | undefined): string`
  - `isMonitoredOpeningAddress(value: string | null | undefined): boolean`（归一化后与任一内置地址**精确相等**）
  - `suggestMonitoredOpeningAddress(value: string | null | undefined): string | null`（相似不等 → 建议采用的规范地址原文；不相似/空/已精确匹配 → null）

- [ ] **Step 1: 写失败测试**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MONITORED_OPENING_ADDRESSES,
  normalizeOpeningAddress,
  isMonitoredOpeningAddress,
  suggestMonitoredOpeningAddress,
} from '../monitored-opening-address';

const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;

test('归一化：空白/全角/大小写/座→栋/层→楼/汉字楼层数字/3F', () => {
  assert.equal(normalizeOpeningAddress(' 水发科创中心 B栋3楼 采购中心 '), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心Ｂ座３楼采购中心'), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心B栋三层采购中心'), normalizeOpeningAddress('水发科创中心B栋3楼采购中心'));
  assert.equal(normalizeOpeningAddress('水发科创中心B栋3F'), normalizeOpeningAddress('水发科创中心B栋3楼'));
  assert.equal(normalizeOpeningAddress(null), '');
});

test('精确判定：规范地址与常见等价写法放行，其余拒绝', () => {
  assert.equal(isMonitoredOpeningAddress(CANONICAL), true);
  assert.equal(isMonitoredOpeningAddress('四川省成都市 水发科创中心B座三层 采购中心'), true);
  assert.equal(isMonitoredOpeningAddress('水发科创中心B栋3楼采购中心'), true);
  assert.equal(isMonitoredOpeningAddress('成都市高新区天府大道北段1号'), false);
  assert.equal(isMonitoredOpeningAddress('水发科创中心C栋3楼采购中心'), false); // 楼栋不同=不同地点
  assert.equal(isMonitoredOpeningAddress(''), false);
  assert.equal(isMonitoredOpeningAddress(null), false);
});

test('相似提示：去省市区缀后包含或高相似 → 建议规范地址；已精确匹配/不相似/空 → null', () => {
  assert.equal(suggestMonitoredOpeningAddress('科创中心B栋3楼采购中心'), CANONICAL);
  assert.equal(suggestMonitoredOpeningAddress('成都 科创中心 B栋 3楼 采购中心'), CANONICAL);
  assert.equal(suggestMonitoredOpeningAddress(CANONICAL), null);            // 已精确匹配不再提示
  assert.equal(suggestMonitoredOpeningAddress('天府大道北段1号'), null);
  assert.equal(suggestMonitoredOpeningAddress(''), null);
  assert.equal(suggestMonitoredOpeningAddress(null), null);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd packages/shared && npx tsx --test src/__tests__/monitored-opening-address.test.ts 2>&1 | tail -5
```
（若 shared 的测试惯用命令不同——看 `packages/shared/package.json` 的 test 脚本——用它跑单文件；预期模块找不到。）

- [ ] **Step 3: 实现**

```ts
/* 配备视频监控的开标地点（spec 2026-12-29-site-monitor-design §11，2026-12-29 用户裁定）。
   铁律：模糊匹配只用于「提示采用」，监控闸只认归一化后精确相等——
   相似说法永远不能直接换来监控权限（闸侧消费 isMonitoredOpeningAddress，提示侧消费 suggest…）。 */

export interface MonitoredOpeningAddress {
  /** 规范全称——写入配置/公告的就是这个字面量 */
  address: string;
  /** 展示徽标文案（红色标注用） */
  badge: string;
}

export const MONITORED_OPENING_ADDRESSES: readonly MonitoredOpeningAddress[] = [
  { address: '四川省成都市水发科创中心B栋3楼采购中心', badge: '视频监控' },
];

const CN_DIGITS: Record<string, string> = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };

/** 归一化：去空白、全角→半角、小写、座→栋、层→楼、汉字楼层数字→阿拉伯、数字后缀 F→楼 */
export function normalizeOpeningAddress(value: string | null | undefined): string {
  if (!value) return '';
  let s = value.trim();
  s = s.replace(/[\s　]+/g, '');
  s = s.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.toLowerCase();
  s = s.replace(/[一二三四五六七八九](?=楼|层)/g, (ch) => CN_DIGITS[ch] ?? ch);
  s = s.replace(/座/g, '栋');
  s = s.replace(/层/g, '楼');
  s = s.replace(/(\d)f\b/g, '$1楼');
  return s;
}

/** 闸侧唯一判定：归一化后与任一内置地址精确相等 */
export function isMonitoredOpeningAddress(value: string | null | undefined): boolean {
  const n = normalizeOpeningAddress(value);
  if (!n) return false;
  return MONITORED_OPENING_ADDRESSES.some((m) => normalizeOpeningAddress(m.address) === n);
}

/** 去行政区划缀后的宽松形态（仅提示用）：剔除「四川/省/成都市/市」等片段 */
function looseForm(normalized: string): string {
  return normalized.replace(/四川省|四川|成都市|成都|市|省/g, '');
}

function bigramDice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let overlap = 0;
  let total = 0;
  for (const [k, v] of ga) { total += v; if (gb.has(k)) overlap += Math.min(v, gb.get(k)!); }
  for (const v of gb.values()) total += v;
  return total === 0 ? 0 : (2 * overlap) / total;
}

/** 提示侧：相似（非精确）→ 返回建议采用的规范地址原文；否则 null */
export function suggestMonitoredOpeningAddress(value: string | null | undefined): string | null {
  const n = normalizeOpeningAddress(value);
  if (!n || isMonitoredOpeningAddress(value)) return null;
  const ln = looseForm(n);
  if (ln.length < 4) return null; // 太短不含楼栋/楼层信息，提示只会是噪音
  for (const m of MONITORED_OPENING_ADDRESSES) {
    const lm = looseForm(normalizeOpeningAddress(m.address));
    if (ln.includes(lm) || lm.includes(ln) || bigramDice(ln, lm) >= 0.6) return m.address;
  }
  return null;
}
```

- [ ] **Step 4: 跑测试确认通过 + 构建**

```bash
cd packages/shared && npm test 2>/dev/null || npx tsx --test src/__tests__/*.test.ts
pnpm --filter @water-erp/shared build
```

- [ ] **Step 5: 提交**

```bash
git add packages/shared/src/monitored-opening-address.ts packages/shared/src/__tests__/monitored-opening-address.test.ts packages/shared/src/index.ts
git commit -m "feat(site-monitor): 内置监控开标地址与匹配器——归一化精确判定+相似提示（shared 单源）"
```

---

### Task 2: API 地点判定链（TDD）

**Files:**
- Modify: `apps/api/src/site-monitor/site-monitor.service.ts`
- Test: `apps/api/src/site-monitor/site-monitor.service.spec.ts`（追加 describe）

**Interfaces:**
- Consumes: Task 1 `isMonitoredOpeningAddress`（`@water-erp/shared`）；prisma `announcement` / `companyPlace` / `projectManagementItem` / `bidProject`。
- Produces:
  - `SiteMonitorService.resolveProjectOpeningAddress(project: { projectCode: string; projectManagementItemId: string | null; companyId: string | null }): Promise<string | null>`
  - `SiteMonitorService.isProjectAtMonitoredLocation(projectId: string): Promise<boolean>`（查无项目=false）
  - `SiteMonitorService.monitorableForProjects(projects: Array<{ id; projectCode; projectManagementItemId; companyId }>): Promise<Map<string, boolean>>`（选择器批量判定——一次取全部公告+全部默认条目，内存计算）
  - `ViewStageState` 的 `reason` 联合扩 `'LOCATION'`（本任务只扩类型与 `getViewState` 判定顺序：先阶段后地点——阶段不可看时按阶段口径回，阶段可看才查地点）

- [ ] **Step 1: 写失败测试**（追加到现有 spec；沿用现有 makePrisma 桩风格，扩 `announcement` / `companyPlace` / `projectManagementItem` 桩）

```ts
import { MONITORED_OPENING_ADDRESSES } from '@water-erp/shared';
// —— 追加 describe ——
describe('地点判定链（§11）', () => {
  const CANONICAL = MONITORED_OPENING_ADDRESSES[0].address;
  const PROJ = { projectCode: 'SWHI-TP-1', projectManagementItemId: null as string | null, companyId: 'co1' };

  function makeLocationPrisma(over: Record<string, unknown> = {}) {
    return {
      bidProject: { findUnique: jest.fn() },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      announcement: { findFirst: jest.fn().mockResolvedValue(null) },
      companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      ...over,
    };
  }

  it('公告值优先：PUBLISHED 采购公告 metadata.openingLocation 命中即放行', async () => {
    const prisma = makeLocationPrisma({
      announcement: { findFirst: jest.fn().mockResolvedValue({ metadata: { projectCode: 'SWHI-TP-1', openingLocation: CANONICAL } }) },
      companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
    });
    const svc = new SiteMonitorService(prisma as any);
    expect(await svc.isProjectAtMonitoredLocation('p1')).toBe(true);
    expect(prisma.announcement.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ type: 'BID_NOTICE', status: 'PUBLISHED' }),
    }));
  });

  it('公告值为别处 → 不放行（即使公司默认条目是监控地址）', async () => {
    const prisma = makeLocationPrisma({
      announcement: { findFirst: jest.fn().mockResolvedValue({ metadata: { openingLocation: '成都市高新区天府大道北段1号' } }) },
      companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: CANONICAL }), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) },
    });
    const svc = new SiteMonitorService(prisma as any);
    expect(await svc.isProjectAtMonitoredLocation('p1')).toBe(false);
  });

  it('无公告/字段空 → 回退公司默认条目；无默认条目/无公司 → 不放行', async () => {
    const base = { projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, announcement: { findFirst: jest.fn().mockResolvedValue(null) } };
    const withPlace = makeLocationPrisma({ ...base, companyPlace: { findFirst: jest.fn().mockResolvedValue({ address: ' 水发科创中心B座三层采购中心 ' }), findMany: jest.fn().mockResolvedValue([{ companyId: 'co1', address: CANONICAL }]) }, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) } });
    expect(await new SiteMonitorService(withPlace as any).isProjectAtMonitoredLocation('p1')).toBe(true);
    const noPlace = makeLocationPrisma({ ...base, companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) }, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ }) } });
    expect(await new SiteMonitorService(noPlace as any).isProjectAtMonitoredLocation('p1')).toBe(false);
    const noCompany = makeLocationPrisma({ ...base, bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ, companyId: null }) } });
    expect(await new SiteMonitorService(noCompany as any).isProjectAtMonitoredLocation('p1')).toBe(false);
    const noProject = makeLocationPrisma({ ...base, bidProject: { findUnique: jest.fn().mockResolvedValue(null) } });
    expect(await new SiteMonitorService(noProject as any).isProjectAtMonitoredLocation('nope')).toBe(false);
  });

  it('PMI 编码并入候选且 metadata.projectCode 不符时按该编码重查（复刻 resolveOwnAnnouncement 口径）', async () => {
    const pmCode = { findUnique: jest.fn().mockResolvedValue({ projectCode: 'PMI-1' }) };
    const findFirst = jest.fn()
      .mockResolvedValueOnce({ metadata: { projectCode: 'OTHER', openingLocation: CANONICAL } })   // 首查命中他项目
      .mockResolvedValueOnce({ metadata: { projectCode: 'PMI-1', openingLocation: CANONICAL } });   // 按 PMI 编码重查命中
    const prisma = makeLocationPrisma({
      projectManagementItem: pmCode,
      announcement: { findFirst, findMany: jest.fn().mockResolvedValue([]) },
      companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ ...PROJ, projectManagementItemId: 'pm1' }) },
    });
    expect(await new SiteMonitorService(prisma as any).isProjectAtMonitoredLocation('p1')).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('monitorableForProjects 批量：公告按编码取最新、公司默认条目一次取齐', async () => {
    const prisma = makeLocationPrisma({
      announcement: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([
        { relatedProjectCode: 'A-1', metadata: { projectCode: 'A-1', openingLocation: CANONICAL } },
        { relatedProjectCode: 'B-1', metadata: { projectCode: 'B-1', openingLocation: '别处' } },
      ]) },
      companyPlace: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([{ companyId: 'co2', address: CANONICAL }]) },
      bidProject: { findUnique: jest.fn() },
    });
    const svc = new SiteMonitorService(prisma as any);
    const map = await svc.monitorableForProjects([
      { id: 'a', projectCode: 'A-1', projectManagementItemId: null, companyId: 'co1' },
      { id: 'b', projectCode: 'B-1', projectManagementItemId: null, companyId: 'co2' }, // 公告别处→false（公告值优先）
      { id: 'c', projectCode: 'C-1', projectManagementItemId: null, companyId: 'co2' }, // 无公告→默认条目→true
    ]);
    expect(map.get('a')).toBe(true);
    expect(map.get('b')).toBe(false);
    expect(map.get('c')).toBe(true);
  });

  it('getViewState：阶段可看但地点不符 → reason LOCATION（阶段口径优先不变）', async () => {
    const prisma = makeLocationPrisma({
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p1', projectCode: 'SWHI-TP-1', name: 'x', stage: 'OPENING', projectManagementItemId: null, companyId: 'co1' }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      announcement: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      companyPlace: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    });
    const svc = new SiteMonitorService(prisma as any);
    expect(await svc.getViewState('p1')).toEqual({ ok: false, reason: 'LOCATION' });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- site-monitor.service
```

- [ ] **Step 3: 实现**（site-monitor.service.ts 追加；`getViewState` 的 select 增 `projectManagementItemId/companyId`，阶段可看后追加地点判定；`ViewStageState` reason 联合加 `'LOCATION'`）

```ts
import { isMonitoredOpeningAddress } from '@water-erp/shared';

export type ViewStageState =
  | { ok: true; project: { id: string; projectCode: string; name: string; stage: string } }
  | { ok: false; reason: 'NOT_FOUND' | 'NOT_STARTED' | 'ENDED' | 'LOCATION' }; // LOCATION=§11 地点闸

/** 地点闸判定链（spec §11.3，2026-12-29）：当前轮采购公告 metadata.openingLocation →（无公告/空）公司默认地点条目。
    公告解析复刻 supplier-portal resolveOwnAnnouncement 口径（PUBLISHED 硬过滤 + PMI 编码并候选 + metadata.projectCode 核对重查）。 */
async resolveProjectOpeningAddress(project: {
  projectCode: string; projectManagementItemId: string | null; companyId: string | null;
}): Promise<string | null> {
  const codes = new Set([project.projectCode]);
  if (project.projectManagementItemId) {
    const pm = await this.prisma.projectManagementItem.findUnique({ where: { id: project.projectManagementItemId }, select: { projectCode: true } });
    if (pm?.projectCode) codes.add(pm.projectCode);
  }
  const visibility = { type: 'BID_NOTICE' as const, status: 'PUBLISHED' as const };
  const metaOf = (a: { metadata: unknown } | null): Record<string, unknown> | null =>
    (a?.metadata as Record<string, unknown> | null) ?? null;
  let row = await this.prisma.announcement.findFirst({
    where: { ...visibility, relatedProjectCode: { in: [...codes] } },
    orderBy: { createdAt: 'desc' }, select: { metadata: true },
  });
  if (row && project.projectManagementItemId) {
    const pm = await this.prisma.projectManagementItem.findUnique({ where: { id: project.projectManagementItemId }, select: { projectCode: true } });
    const metaPc = metaOf(row)?.projectCode;
    if (pm?.projectCode && metaPc && metaPc !== pm.projectCode) {
      row = await this.prisma.announcement.findFirst({
        where: { ...visibility, metadata: { path: ['projectCode'], equals: pm.projectCode } },
        orderBy: { createdAt: 'desc' }, select: { metadata: true },
      });
    }
  }
  const fromAnnouncement = metaOf(row)?.openingLocation;
  if (typeof fromAnnouncement === 'string' && fromAnnouncement.trim()) return fromAnnouncement;
  if (!project.companyId) return null;
  const place = await this.prisma.companyPlace.findFirst({ where: { companyId: project.companyId, isDefault: true }, select: { address: true } });
  return place?.address ?? null;
}

async isProjectAtMonitoredLocation(projectId: string): Promise<boolean> {
  const bp = await this.prisma.bidProject.findUnique({
    where: { id: projectId },
    select: { projectCode: true, projectManagementItemId: true, companyId: true },
  });
  if (!bp) return false;
  const address = await this.resolveProjectOpeningAddress(bp);
  return isMonitoredOpeningAddress(address);
}

/** 选择器批量判定（避免逐项目 N+1）：公告一次取齐按编码留最新、公司默认条目一次取齐，内存计算 */
async monitorableForProjects(
  projects: Array<{ id: string; projectCode: string; projectManagementItemId: string | null; companyId: string | null }>,
): Promise<Map<string, boolean>> {
  const codes = new Set<string>();
  const pmIds = new Set<string>();
  for (const p of projects) {
    codes.add(p.projectCode);
    if (p.projectManagementItemId) pmIds.add(p.projectManagementItemId);
  }
  const pmRows = pmIds.size
    ? await this.prisma.projectManagementItem.findMany({ where: { id: { in: [...pmIds] } }, select: { id: true, projectCode: true } })
    : [];
  const pmCodeById = new Map(pmRows.map(r => [r.id, r.projectCode]));
  for (const c of pmCodeById.values()) codes.add(c);

  const announcements = await this.prisma.announcement.findMany({
    where: { type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: { in: [...codes] } },
    orderBy: { createdAt: 'desc' }, select: { relatedProjectCode: true, metadata: true },
  });
  const latestByCode = new Map<string, Record<string, unknown> | null>();
  for (const a of announcements) {
    const code = a.relatedProjectCode;
    if (!latestByCode.has(code)) latestByCode.set(code, (a.metadata as Record<string, unknown> | null) ?? null);
  }
  const companyIds = [...new Set(projects.map(p => p.companyId).filter((c): c is string => !!c))];
  const defaultPlaces = companyIds.length
    ? await this.prisma.companyPlace.findMany({ where: { companyId: { in: companyIds }, isDefault: true }, select: { companyId: true, address: true } })
    : [];
  const defaultByCompany = new Map<string, string>();
  for (const d of defaultPlaces) if (!defaultByCompany.has(d.companyId)) defaultByCompany.set(d.companyId, d.address);

  const result = new Map<string, boolean>();
  for (const p of projects) {
    const pmCode = p.projectManagementItemId ? pmCodeById.get(p.projectManagementItemId) : undefined;
    const meta = latestByCode.get(p.projectCode) ?? (pmCode ? latestByCode.get(pmCode) : undefined) ?? null;
    const fromAnnouncement = meta?.openingLocation;
    const address = typeof fromAnnouncement === 'string' && fromAnnouncement.trim()
      ? fromAnnouncement
      : (p.companyId ? defaultByCompany.get(p.companyId) ?? null : null);
    result.set(p.id, isMonitoredOpeningAddress(address));
  }
  return result;
}
```

`getViewState` 修改（在阶段可看分支后追加）：

```ts
    if (VIEWABLE_STAGES.has(project.stage)) {
      const atMonitoredLocation = await this.isProjectAtMonitoredLocation(projectId);
      if (!atMonitoredLocation) return { ok: false, reason: 'LOCATION' };
      return { ok: true, project };
    }
```

（注意：现 spec 的既有用例桩 prisma 没有 announcement/companyPlace/projectManagementItem——给 makePrisma 桩补默认 `findFirst/findMany → null/[]`，并给既有 OPENING 用例的 bidProject 桩补 `projectManagementItemId/companyId` 且 announcement.findFirst→canonical 或 companyPlace.findFirst→canonical，保持既有用例语义「在监控地点」不变——按最小改动调整既有夹具并在报告注明。）

- [ ] **Step 4: 跑测试确认通过**

```bash
pnpm --filter api test -- site-monitor.service
```

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor.service.ts apps/api/src/site-monitor/site-monitor.service.spec.ts
git commit -m "feat(site-monitor): 地点判定链——公告值优先/公司默认条目回退，阶段闸后接地点闸（LOCATION）"
```

---

### Task 3: 闸接入三端点 + 选择器 monitorable（TDD）

**Files:**
- Modify: `apps/api/src/site-monitor/site-monitor-view.controller.ts`（LOCATION 状态与 409 文案）
- Modify: `apps/api/src/site-monitor/site-monitor-admin.controller.ts`（issueToken 403、projects monitorable）
- Test: 两个控制器既有 spec 各追加用例

**Interfaces:**
- Consumes: Task 2 `getViewState` 新 reason `'LOCATION'`、`isProjectAtMonitoredLocation`、`monitorableForProjects`。
- Produces:
  - view `status` 新值 `'LOCATION'`（前端映射文案「该项目开标地点不在视频监控场所」，cameras 恒空）
  - snapshot 阶段闸消息链后追加：reason LOCATION → 409「该项目开标地点不在视频监控场所」
  - `POST /site-monitor/tokens`：项目地点不符 → 403「该项目开标地点不在视频监控场所，不能签发监督链接」（排在公司隔离之后、issue 之前）
  - `GET /site-monitor/projects` 行增 `monitorable: boolean`（select 增 companyId/projectManagementItemId，返回前批量判定）

- [ ] **Step 1: 写失败测试**（两 spec 追加；控制器单测直调+mock service）

view controller spec 追加：

```ts
it('地点闸：reason LOCATION → status LOCATION 且不吐摄像机；快照 409 中文', async () => {
  svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'LOCATION' });
  const r = await ctrl.getView('TOKEN', undefined, {} as any);
  expect(r).toEqual({ status: 'LOCATION', cameras: [] });
  svc.getViewState.mockResolvedValueOnce({ ok: false, reason: 'LOCATION' });
  await expect(ctrl.getSnapshot('c1', 'TOKEN', undefined, undefined, {} as any, res)).rejects.toThrow('该项目开标地点不在视频监控场所');
});
```

admin controller spec 追加：

```ts
it('签发地点闸：项目不在监控场所 → 403 中文（在公司隔离之后）', async () => {
  prisma.bidProject.findUnique.mockResolvedValueOnce({ id: 'p1', companyId: 'coA' });
  scope.resolveScope.mockReturnValue({ all: false, companyId: 'coA' });       // 隔离通过
  svc.isProjectAtMonitoredLocation.mockResolvedValueOnce(false);
  await expect(ctrl.issueToken({ projectId: 'p1', note: 'x', ttlHours: 1 } as any, staffReq())).rejects.toThrow('该项目开标地点不在视频监控场所，不能签发监督链接');
  expect(tok.issue).not.toHaveBeenCalled();
  svc.isProjectAtMonitoredLocation.mockResolvedValueOnce(true);
  tok.issue.mockResolvedValueOnce({ id: 't1', token: 'k', path: '/x', expiresAt: '2030-01-01T00:00:00.000Z' });
  await expect(ctrl.issueToken({ projectId: 'p1', note: 'x', ttlHours: 1 } as any, staffReq())).resolves.toBeTruthy();
});

it('projects 列表带 monitorable（批量判定、按 id 映射）', async () => {
  prisma.bidProject.findMany.mockResolvedValueOnce([
    { id: 'a', projectCode: 'A', name: '甲', stage: 'OPENING', companyId: 'co1', projectManagementItemId: null },
    { id: 'b', projectCode: 'B', name: '乙', stage: 'OPENING', companyId: null, projectManagementItemId: null },
  ]);
  svc.monitorableForProjects.mockResolvedValueOnce(new Map([['a', true], ['b', false]]));
  const rows = await ctrl.projects(undefined, staffReq());
  expect(rows.map(r => r.monitorable)).toEqual([true, false]);
});
```

（`staffReq()`/`scope` 等替身沿既有 spec 的夹具形态——读现有 spec 顶部对齐命名。）

- [ ] **Step 2: 跑测试确认失败**

```bash
pnpm --filter api test -- site-monitor-view.controller site-monitor-admin.controller
```

- [ ] **Step 3: 实现**

view controller：
- `getView` 状态映射处：`if (!state.ok) { if (state.reason === 'LOCATION') return { status: 'LOCATION' as const, cameras: [] }; return { status: state.reason === 'ENDED' ? 'ENDED' as const : 'NOT_STARTED' as const, cameras: [] }; }`
- `getSnapshot`：`if (!state.ok) throw new ConflictException(state.reason === 'LOCATION' ? '该项目开标地点不在视频监控场所' : state.reason === 'ENDED' ? '开评标已结束，画面已关闭' : '尚未开标，画面未开放');`

admin controller `issueToken`（在 `assertProjectInScope` 之后、`tokens.issue` 之前）：

```ts
if (!(await this.monitor.isProjectAtMonitoredLocation(input.projectId))) {
  throw new ForbiddenException('该项目开标地点不在视频监控场所，不能签发监督链接');
}
```

（实现注：复用隔离段已查过的项目行可少一次查询——`isProjectAtMonitoredLocation` 自查亦可，保持接口简单优先。）

`projects` 端点：select 增 `companyId: true, projectManagementItemId: true`；查完调用 `monitorableForProjects(rows)`，返回行加 `monitorable: map.get(r.id) ?? false`。

- [ ] **Step 4: 跑测试确认通过 + 全套回归**

```bash
pnpm --filter api test -- site-monitor
```

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/site-monitor/site-monitor-view.controller.ts apps/api/src/site-monitor/site-monitor-view.controller.spec.ts apps/api/src/site-monitor/site-monitor-admin.controller.ts apps/api/src/site-monitor/site-monitor-admin.controller.spec.ts
git commit -m "feat(site-monitor): 地点闸接入——观看 LOCATION/签发 403/项目选择器 monitorable 标记"
```

---

### Task 4: e2e 地点闸全链

**Files:**
- Modify: `apps/api/test/site-monitor.e2e-spec.ts`（追加 describe 或并入既有）

**Interfaces:**
- Consumes: Task 2/3 端点行为；fixture 公司/条目/公告。

- [ ] **Step 1: 追加用例**（自建公司+默认条目，afterAll 一并清理；沿用既有守卫式清理）

```ts
describe('地点闸（§11）', () => {
  // 夹具：公司 loc-co（默认条目=规范地址）、项目 loc-p（挂该公司, stage OPENING）、摄像机沿用主 describe 的 cameraId
  it('公司默认条目=监控地址 → 签发/观看放行；条目改别处 → 403 + LOCATION（实时生效）', async () => {
    const company = await prisma.company.create({ data: { name: '地点闸e2e公司' } });
    const place = await prisma.companyPlace.create({ data: { companyId: company.id, address: '四川省成都市水发科创中心B栋3楼采购中心', isDefault: true } });
    const project = await prisma.bidProject.create({ data: { projectCode: `E2E-LOC-${Date.now()}`, name: '地点闸项目', stage: 'OPENING', companyId: company.id, deadline: new Date(Date.now() + 86400000), openTime: new Date(Date.now() - 3600000), procurementMethod: '谈判采购' } });
    const issued = await request(app.getHttpServer()).post('/api/site-monitor/tokens').set('Cookie', staffCookie).set('X-Portal', 'web')
      .send({ projectId: project.id, note: '地点闸', ttlHours: 1 }).expect(201);
    const t = new URLSearchParams(issued.body.path.split('?')[1]).get('t')!;
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect(r => expect(r.body.status).toBe('OK'));
    // 公告值优先：发布一条 openingLocation=别处 的公告 → 实时转 LOCATION
    await prisma.announcement.create({ data: { title: '地点闸公告', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: project.projectCode, content: 'x', metadata: { projectCode: project.projectCode, openingLocation: '成都市高新区天府大道北段1号' } } });
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect(r => expect(r.body.status).toBe('LOCATION'));
    await request(app.getHttpServer()).get(`/api/site-monitor/view/cameras/${cameraId}/snapshot?t=${t}`).expect(409);
    // 公告改回监控地址 → 恢复 OK
    await prisma.announcement.updateMany({ where: { relatedProjectCode: project.projectCode }, data: { metadata: { projectCode: project.projectCode, openingLocation: '四川省成都市水发科创中心B栋3楼采购中心' } } });
    await request(app.getHttpServer()).get(`/api/site-monitor/view?t=${t}`).expect(200).expect(r => expect(r.body.status).toBe('OK'));
    // 条目与公告皆非监控地址 → 签发 403
    await prisma.announcement.deleteMany({ where: { relatedProjectCode: project.projectCode } });
    await prisma.companyPlace.update({ where: { id: place.id }, data: { address: '别处' } });
    await request(app.getHttpServer()).post('/api/site-monitor/tokens').set('Cookie', staffCookie).set('X-Portal', 'web')
      .send({ projectId: project.id, note: '地点闸', ttlHours: 1 }).expect(403);
    // projects 列表 monitorable 标记
    await request(app.getHttpServer()).get('/api/site-monitor/projects').set('Cookie', staffCookie).set('X-Portal', 'web')
      .expect(200).expect(r => { const row = (r.body as any[]).find(p => p.id === project.id); expect(row?.monitorable).toBe(false); });
    // 清理
    await prisma.monitorAccessLog.deleteMany({ where: { tokenId: { in: (await prisma.monitorAccessToken.findMany({ where: { projectId: project.id }, select: { id: true } })).map(x => x.id) } } });
    await prisma.monitorAccessToken.deleteMany({ where: { projectId: project.id } });
    await prisma.bidProject.delete({ where: { id: project.id } });
    await prisma.companyPlace.delete({ where: { id: place.id } });
    await prisma.company.delete({ where: { id: company.id } });
  });
});
```

（公告模型必填列以 schema 为准——缺列按报错补；`staffCookie` 沿既有套件变量——若在新 describe 中不可达，把用例并入主 describe。）

- [ ] **Step 2: 跑 e2e**

```bash
pnpm --filter api test:e2e -- site-monitor
```
预期全绿（既有 + 新用例）；夹具自清。

- [ ] **Step 3: 提交**

```bash
git add apps/api/test/site-monitor.e2e-spec.ts
git commit -m "test(site-monitor): e2e 地点闸全链——公告值优先/公司默认条目回退/实时切换/签发403/monitorable"
```

---

### Task 5: :3005 三处输入组件 + 两处列表红标（cgzxui）

**Files:**
- Create: `apps/web/src/components/opening-location-input.tsx`
- Modify: `apps/web/src/app/(main)/company-info/page.tsx`（地点条目地址输入 + 条目行红标）
- Modify: `apps/web/src/components/tender-write/announcement-dialog.tsx`（openingLocation 字段输入替换，~line 447 isPlaceField 分支）
- Modify: `apps/web/src/components/tender-write/tender-questionnaire.tsx`（field.key === 'openingLocation' 的文本输入替换——先读该组件确认字段渲染分支；若采购文件编写问卷的开标地点输入实际也走 announcement-dialog 同一字段渲染器，则只改一处并在报告注明）
- Modify: `apps/web/src/components/tender-write/company-entry-picker-dialog.tsx`（place 列表行命中红标）

**Interfaces:**
- Consumes: Task 1 `MONITORED_OPENING_ADDRESSES` / `isMonitoredOpeningAddress` / `suggestMonitoredOpeningAddress`（`@water-erp/shared`——**改后先 `pnpm --filter @water-erp/shared build`**）。
- Produces: `OpeningLocationInput({ value, onChange, placeholder?, id?, className? })`——受控文本输入；输入下方：内置地址候选行（规范全称 + 红色「视频监控」）；值精确匹配 → 输入框旁常驻红色「视频监控」徽标；相似不等 → 提示行「检测到相似地址，是否采用规范地址「…」？该地点配备视频监控」+「采用」按钮（写入规范值）；不相似 → 无额外渲染。另导出 `MonitoredAddressBadge({ address })`（命中才渲染红色徽标）供两处列表行用。

**UI 前置：调用 `cgzxui` skill。红线**：红色字样用 `text-[var(--danger)]`（原生元素可直接用；手写类上用变体类/`!` 前缀）；文案全中文、禁机制泄露；不破坏既有表单行为（受控 value/onChange 透传、表单提交不受影响）。

- [ ] **Step 1: 实现组件**（上述行为；内部 `useState` 不需要——纯受控；建议行点击「采用」→ `onChange(规范地址)`）
- [ ] **Step 2: 三处输入替换 + 两处列表红标**（每处：读文件定位 → 替换输入为 `<OpeningLocationInput value={...} onChange={...} .../>`；company-info 条目行与 company-entry-picker-dialog place 行在地址文本旁挂 `<MonitoredAddressBadge address={addr} />`）
- [ ] **Step 3: 检查**

```bash
cd apps/web && npx tsc --noEmit && pnpm --filter web test
cd .. && bash scripts/copy-lint.sh && bash scripts/check-cgzxui-redcards.sh 2>/dev/null || true
```

- [ ] **Step 4: 提交**

```bash
git add apps/web/src/components/opening-location-input.tsx apps/web/src/app/\(main\)/company-info/page.tsx apps/web/src/components/tender-write/announcement-dialog.tsx apps/web/src/components/tender-write/tender-questionnaire.tsx apps/web/src/components/tender-write/company-entry-picker-dialog.tsx
git commit -m "feat(site-monitor): 三处开标地点输入识别提示+规范地址红标注——公司信息/公告/采购文件+条目与选择列表"
```

---

### Task 6: :3007 LOCATION 文案 + :3005 项目下拉红标 + 收尾

**Files:**
- Modify: `apps/bid-portal/src/components/bid/site-camera-grid.tsx`（状态映射加 LOCATION）
- Modify: `apps/web/src/app/(main)/site-monitor/page.tsx`（签发项目下拉行：`monitorable` → 红色「视频监控」标记；类型 `MonitorProjectOption` 加 `monitorable: boolean`，`apps/web/src/lib/api/site-monitor.ts` 同步）
- Modify: `CLAUDE.md`（site-monitor 补记块追加地点联动一句）
- Modify: `docs/superpowers/specs/2026-12-29-site-monitor-design.md`（§11 状态改已实施）

- [ ] **Step 1: :3007 网格状态文案**——STATE 文案映射加 `LOCATION: '该项目开标地点不在视频监控场所'`（沿网格现有状态渲染分支，cameras 恒空态同样展示）。
- [ ] **Step 2: :3005 下拉红标**——签发表单项目选项行（SearchSelect option 渲染处）：`monitorable === true` 时在「编号 · 名称」后加红色「视频监控」字样（`text-[var(--danger)]`）。
- [ ] **Step 3: 检查**：`cd apps/bid-portal && npx tsc --noEmit`；`cd ../web && npx tsc --noEmit`；`bash scripts/copy-lint.sh`。
- [ ] **Step 4: pnpm verify**（全绿；并行会话红则甄别归属）。
- [ ] **Step 5: 文档与提交**：CLAUDE.md site-monitor 补记追加「2026-12-29 §11 地点联动：仅内置监控地址（公告值优先/公司默认条目回退）可签发观看；三处输入识别提示+红标注」；spec §11 标题行加（已实施）。

```bash
git add apps/bid-portal/src/components/bid/site-camera-grid.tsx apps/web/src/app/\(main\)/site-monitor/page.tsx apps/web/src/lib/api/site-monitor.ts CLAUDE.md docs/superpowers/specs/2026-12-29-site-monitor-design.md
git commit -m "feat(site-monitor): §11 收尾——:3007 LOCATION 文案/:3005 下拉监控标记/verify/文档"
```

---

## Self-Review 记录

- **Spec coverage**：§11.1→Task 1；§11.2→Task 5；§11.3（判定链/签发403/观看LOCATION/快照409/诊断口不设闸〔testCamera 不查地点天然成立〕/monitorable）→Task 2/3/6；§11.4→各任务测试+Task 4；§11.5 边界未实现（符合）。
- **Placeholder scan**：Task 5 问卷输入位置带「先读组件确认渲染分支」的指令与备选说明（实现者读文件定夺，非占位——组件代码与行为完整）；其余无占位。
- **Type consistency**：`ViewStageState.reason` 加 `'LOCATION'`（Task 2 定义、Task 3 消费）；`monitorableForProjects` 返回 `Map<string, boolean>`（Task 2 定义、Task 3 消费）；`monitorable` 字段名 Task 3/5(lib 类型)/6 一致；`OpeningLocationInput`/`MonitoredAddressBadge` 导出名 Task 5 内一致。
