import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OPENING_FIELD_LOCKED_STAGES,
  PAST_ROUND_READONLY_MESSAGE,
  STAGE_LOCKED_MESSAGE,
  resolveOpeningFieldLock,
} from './opening-field-lock';

const SUBMITTED = (n: number) => `已有 ${n} 家供应商提交投标，唱标字段配置已锁定`;
const VIEWER = '当前为只读视图——唱标字段配置仅供查看。';

test('可编辑：进行中且无人提交 → 不锁、无横幅', () => {
  assert.deepEqual(resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 0 }), { editLocked: false, banner: null });
  assert.deepEqual(resolveOpeningFieldLock({ stage: 'DOWNLOAD' }), { editLocked: false, banner: null });
});

test('首位供应商提交后锁定：横幅写明已提交家数', () => {
  assert.deepEqual(resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 1 }), { editLocked: true, banner: SUBMITTED(1) });
  assert.deepEqual(resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 3 }), { editLocked: true, banner: SUBMITTED(3) });
});

test('开标后锁定：OPENING / EVALUATING / ARCHIVED 一律按开标口径出字（不再看已提交家数）', () => {
  for (const stage of ['OPENING', 'EVALUATING', 'ARCHIVED'] as const) {
    assert.deepEqual(resolveOpeningFieldLock({ stage, submittedBidCount: 0 }), { editLocked: true, banner: STAGE_LOCKED_MESSAGE }, `${stage} · 0 家`);
    assert.deepEqual(resolveOpeningFieldLock({ stage, submittedBidCount: 3 }), { editLocked: true, banner: STAGE_LOCKED_MESSAGE }, `${stage} · 3 家`);
  }
});

test('旧轮只读回看（不带查看者提示）：沿用历史轮次文案，不看阶段与已提交家数', () => {
  for (const [stage, n] of [['ABORTED', 0], ['ABORTED', 2], ['ARCHIVED', 2]] as const) {
    assert.deepEqual(
      resolveOpeningFieldLock({ stage, submittedBidCount: n, readOnly: true }),
      { editLocked: true, banner: PAST_ROUND_READONLY_MESSAGE },
      `${stage} · ${n} 家`,
    );
  }
  assert.equal(PAST_ROUND_READONLY_MESSAGE, '历史轮次只读——唱标字段配置仅供查看。');
});

test('非创建人查看尚未锁定的项目：提示当前为只读视图', () => {
  assert.deepEqual(
    resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 0, readOnly: true, readOnlyMessage: VIEWER }),
    { editLocked: true, banner: VIEWER },
  );
});

test('非创建人查看已锁定的项目：项目级锁定原因优先于「只读视图」', () => {
  assert.deepEqual(
    resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 3, readOnly: true, readOnlyMessage: VIEWER }),
    { editLocked: true, banner: SUBMITTED(3) },
  );
  assert.deepEqual(
    resolveOpeningFieldLock({ stage: 'OPENING', submittedBidCount: 3, readOnly: true, readOnlyMessage: VIEWER }),
    { editLocked: true, banner: STAGE_LOCKED_MESSAGE },
  );
});

test('查看者提示为空串时按旧轮只读处理，不出现空白横幅', () => {
  assert.deepEqual(
    resolveOpeningFieldLock({ stage: 'SUBMIT', submittedBidCount: 0, readOnly: true, readOnlyMessage: '' }),
    { editLocked: true, banner: PAST_ROUND_READONLY_MESSAGE },
  );
});

test('锁定阶段与后端 OPENING_FIELDS_LOCKED 口径一致', () => {
  assert.deepEqual([...OPENING_FIELD_LOCKED_STAGES], ['OPENING', 'EVALUATING', 'ARCHIVED']);
  assert.equal(STAGE_LOCKED_MESSAGE, '开标已开始，唱标字段配置已锁定（《招标投标法》开标程序确定性）');
});
