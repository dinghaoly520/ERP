import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SUNSHINE_CATEGORY_INTERFACE,
  validateSunshineConfig,
  type SunshinePublishConfig,
} from '../components/projects/sunshine-platform-dialog';

const fullConfig = (over: Partial<SunshinePublishConfig> = {}): SunshinePublishConfig => ({
  planCode: 'P-1', planName: '计划', projectCode: 'P-1', projectName: '项目', proctype: 24, type: 11,
  tenderAmount: 120, centralized: 1, handUserName: '张三', handOrganizationName: '采购中心',
  contacts: '张三', phone: '13800000000', email: 'a@b.c',
  organizationCode: 'ORG1', organizationName: '集团', organizationUnique: 'U1', parentOrganization: '根',
  standardQuota: 400, publicQuota: 200, procuringentity: 'PE1', packageName: '标包',
  publishTime: '2026-12-07T10:00', deadline: '2026-12-14T10:00', annrequire: 1, annreason: '',
  startTime: '2026-12-07T10:00', endTime: '2026-12-10T10:00', issueUserName: '张三', content: '',
  candidates: [{ packageName: '标包', packageUnique: 'P-1', supplierName: '甲公司', ranking: 1, companyUnique: 'SUP1', bidAmount: 118 }],
  publicityChangeRound: null,
  ...over,
});

test('每个公告类型各对应自己的接口：采购公告 SCM0002 / 中标公示 SCM0004 / 流标公告 SCM0006 / 变更与补遗 SCM0003', () => {
  assert.equal(SUNSHINE_CATEGORY_INTERFACE.procurement_document.code, 'SCM0002');
  assert.equal(SUNSHINE_CATEGORY_INTERFACE.winning_bid.code, 'SCM0004');
  assert.equal(SUNSHINE_CATEGORY_INTERFACE.failed_bid.code, 'SCM0006');
  assert.equal(SUNSHINE_CATEGORY_INTERFACE.change_notice.code, 'SCM0003');
  assert.equal(SUNSHINE_CATEGORY_INTERFACE.addendum.code, 'SCM0003');
});

test('中标公示：勾了「中标候选人变更」而轮次不是正整数 → 点名轮次；未勾或轮次合法不拦；旧缓存没这个键按未勾', () => {
  assert.deepEqual(validateSunshineConfig(fullConfig({ publicityChangeRound: 0 }), 'winning_bid'), ['候选人变更轮次（正整数）']);
  assert.deepEqual(validateSunshineConfig(fullConfig({ publicityChangeRound: 1.5 }), 'winning_bid'), ['候选人变更轮次（正整数）']);
  assert.deepEqual(validateSunshineConfig(fullConfig({ publicityChangeRound: 2 }), 'winning_bid'), []);
  assert.deepEqual(validateSunshineConfig(fullConfig(), 'winning_bid'), []);
  const legacy = fullConfig() as Partial<SunshinePublishConfig>;
  delete legacy.publicityChangeRound;
  assert.deepEqual(validateSunshineConfig(legacy as SunshinePublishConfig, 'winning_bid'), []);
});

test('发布弹窗：五个接口各有自己的配置区块——变更公告只出 SCM0003 段、不再渲染用不上的 SCM0001 表单；中标公示带变更集合', () => {
  const src = readFileSync(new URL('../components/projects/sunshine-platform-dialog.tsx', import.meta.url), 'utf8');
  for (const tag of ['tag="SCM0001"', 'tag="SCM0002"', 'tag="SCM0004"', 'tag="SCM0006"', 'tag="SCM0003"']) {
    assert.ok(src.includes(tag), `缺 ${tag} 区块`);
  }
  assert.match(src, /招标基础信息不在本次推送范围内/);
  assert.match(src, /本次发布为中标候选人变更/);
  assert.match(src, /推送后标段阶段/);
  // 流标公告（2026-12-07 用户裁定）：区块按系统叫法命名、阶段落 -1 流标，不落 -2 终止招标
  assert.match(src, /title="流标公告信息" tag="SCM0006"/);
  assert.match(src, /failed_bid: '-1-流标'/);
  assert.match(src, /category === 'winning_bid' \? 9 : -1,/);
  // 公示内容填了用填的：预览与后端同口径（此前后端恒取公告正文）
  assert.match(src, /content: config\.content\.trim\(\) \|\| '（公示内容，随公告正文）'/);
});
