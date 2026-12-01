import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyFileStage, isJunkPath } from './stage-classify';
import { PROCUREMENT_METHOD_STAGES } from '../types/project-management';

const stagesOf = (method: keyof typeof PROCUREMENT_METHOD_STAGES) =>
  PROCUREMENT_METHOD_STAGES[method].map((s) => s.key);

test('公告类先于文件类命中——「招标公告」归公告阶段而非招标文件', () => {
  const stages = stagesOf('公开招标');
  assert.equal(classifyFileStage('公告/招标公告.pdf', stages), 'PUBLIC_ANNOUNCEMENT');
  assert.equal(classifyFileStage('3-招标文件/招标文件定稿.docx', stages), 'TENDER_DOCUMENT');
});

test('中标/成交/合同按尾段优先级归位', () => {
  const stages = stagesOf('询比采购');
  assert.equal(classifyFileStage('定标/中标通知书.pdf', stages), 'AWARD_DECISION');
  assert.equal(classifyFileStage('成交公告.pdf', stages), 'PUBLIC_ANNOUNCEMENT');
  assert.equal(classifyFileStage('合同/采购合同扫描件.pdf', stages), 'CONTRACT');
  assert.equal(classifyFileStage('合同台账.xlsx', stages), 'CONTRACT');
});

test('评标材料归开标评标，专家名册归专家选取', () => {
  const stages = stagesOf('邀请招标');
  assert.equal(classifyFileStage('开标评标/开标记录表.xlsx', stages), 'BID_EVALUATION');
  assert.equal(classifyFileStage('唱标单.pdf', stages), 'BID_EVALUATION');
  assert.equal(classifyFileStage('评分汇总表.xlsx', stages), 'BID_EVALUATION');
  assert.equal(classifyFileStage('专家抽取/评审专家确认表.pdf', stages), 'EXPERT_SELECTION');
});

test('需求/立项按词区分', () => {
  const stages = stagesOf('谈判采购');
  assert.equal(classifyFileStage('01-采购需求/技术需求书.docx', stages), 'PROCUREMENT_DEMAND');
  assert.equal(classifyFileStage('02-立项/立项审批表.pdf', stages), 'INITIATION');
  assert.equal(classifyFileStage('请示批复扫描件.pdf', stages), 'INITIATION');
});

test('直接采购备案表仅直接采购方式命中', () => {
  assert.equal(classifyFileStage('直接采购备案表.pdf', stagesOf('直接采购')), 'DIRECT_PURCHASE_FILING');
  assert.equal(classifyFileStage('直接采购备案表.pdf', stagesOf('谈判采购')), null);
});

test('方式缺该阶段时落到待归集（如邀请招标无公告公示）', () => {
  assert.equal(classifyFileStage('公告/招标公告.pdf', stagesOf('邀请招标')), null);
  assert.equal(classifyFileStage('邀请函盖章版.pdf', stagesOf('直接采购')), 'SUPPLIER_INVITATION');
});

test('无关键词命中返回 null 进待归集', () => {
  assert.equal(classifyFileStage('照片/IMG_20351101_001.jpg', stagesOf('竞价采购')), null);
  assert.equal(classifyFileStage('杂项说明.docx', stagesOf('竞价采购')), null);
});

test('隐藏文件与系统垃圾被过滤', () => {
  assert.equal(isJunkPath('项目归档/.DS_Store'), true);
  assert.equal(isJunkPath('__MACOSX/合同/._采购合同.pdf'), true);
  assert.equal(isJunkPath('合同/~$采购合同.docx'), true);
  assert.equal(isJunkPath('合同/Thumbs.db'), true);
  assert.equal(isJunkPath('合同/desktop.ini'), true);
  assert.equal(isJunkPath('.hidden/需求书.docx'), true);
  assert.equal(isJunkPath('01-需求/技术需求书.docx'), false);
});
