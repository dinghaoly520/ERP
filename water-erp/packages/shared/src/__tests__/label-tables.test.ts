// 标签单源锁（2026-12-11）：改这里的标签先改 docs/术语基线-平台口径与法规用语对照表.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PMI_STAGE_LABEL, ROLE_LABEL, PROJECT_MANAGEMENT_STATUS_LABEL, CONTRACT_STATUS_LABEL, STAGE_LABEL,
} from '../constants';

test('项目管理阶段：采购公告公示、直接采购备案表（与 progress.service 同口径）', () => {
  assert.equal(PMI_STAGE_LABEL.PUBLIC_ANNOUNCEMENT, '采购公告公示');
  assert.equal(PMI_STAGE_LABEL.DIRECT_PURCHASE_FILING, '直接采购备案表');
});

test('投标项目阶段：共享包六名（2026-12-11 裁定）', () => {
  assert.deepEqual(STAGE_LABEL, {
    DOWNLOAD: '文件下载', SUBMIT: '加密投递', OPENING: '在线开标',
    EVALUATING: '专家评标', ARCHIVED: '资料归档', ABORTED: '流标',
  });
});

test('角色名：评标专家、开标主持（评标为名）', () => {
  assert.deepEqual(ROLE_LABEL, {
    admin: '管理员', leader: '领导', staff: '员工', bid_host: '开标主持', bid_expert: '评标专家', supplier: '供应商',
  });
});

test('项目管理状态与合同状态：与工作台页面同一套', () => {
  assert.deepEqual(PROJECT_MANAGEMENT_STATUS_LABEL, {
    ACTIVE: '进行中', ARCHIVED: '已归档', RECYCLED: '已移除', TERMINATED: '已终止',
  });
  assert.deepEqual(CONTRACT_STATUS_LABEL, {
    drafting: '草拟', internal_review: '内审中', approved_for_signing: '内审通过·待签署',
    signed: '已签署', performing: '履行中', accepted: '已验收', terminated: '已终止',
  });
});
