import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

test('评标延期按钮显隐与后端 AssignedHostGuard 对齐：复用 canHost（不退回纯角色列表）', () => {
  const src = readFileSync(
    new URL('../../components/workspace/evaluation-view.tsx', import.meta.url),
    'utf8',
  );
  const code = stripComments(src);
  assert.ok(
    code.includes('const canApproveExtend = canHost;'),
    'canApproveExtend 须直接复用 canHost（admin 或本项目被指派主持人可见，含被指派的 staff，且不给未指派 leader/bid_host 显示 403 死按钮）',
  );
  assert.ok(
    !code.includes("me?.role === 'leader' || me?.role === 'admin' || me?.role === 'bid_host'"),
    '不得退回遗漏 staff 且忽略指派关系的纯角色判断',
  );
});
