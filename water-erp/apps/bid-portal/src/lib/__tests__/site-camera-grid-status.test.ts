// apps/bid-portal/src/lib/__tests__/site-camera-grid-status.test.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

/**
 * 现场画面网格的观看状态文案（spec §11.3 地点闸，2026-12-29）。
 *
 * 观看接口在「开标地点不在监控场所」时回 `status: 'LOCATION'`（摄像机恒空），网格按状态位取文案——
 * 状态没登记进文案表就会渲染成空行。这里钉：类型与文案表都带 LOCATION、文案与接口/签发 403 同一句、
 * 非 OK 状态一律不出摄像机（cameras 只在 OK 时取）。
 */
const gridPath = resolve(import.meta.dirname, '../../components/bid/site-camera-grid.tsx');
const grid = stripComments(readFileSync(gridPath, 'utf8'));

describe('现场画面网格 — LOCATION 状态文案（§11 地点闸）', () => {
  it('ViewStatus 类型与文案表都登记了 LOCATION', () => {
    assert.match(grid, /type ViewStatus = 'OK' \| 'NOT_STARTED' \| 'ENDED' \| 'INVALID' \| 'LOCATION';/);
    assert.match(grid, /LOCATION: '该项目开标地点不在视频监控场所',/);
  });

  it('文案表按状态位全覆盖（Record<Exclude<ViewStatus, OK>, string>），非 OK 分支按状态取文案', () => {
    assert.match(grid, /const STATUS_COPY: Record<Exclude<ViewStatus, 'OK'>, string> = \{/);
    assert.match(grid, /\{STATUS_COPY\[state\.view\.status\]\}/);
  });

  it('摄像机只在 OK 时取出：其余状态（含 LOCATION）恒空，不漏画面', () => {
    assert.match(grid, /const cameras = view\?\.status === 'OK' \? view\.cameras : NO_CAMERAS;/);
  });
});
