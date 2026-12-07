/**
 * 项目机会详情页的「资质要求」卡删除（2026-12-07 用户裁定「删除提取的资质要求这部分」）。
 * 那张卡出的文字取自公告编写时的资格条件（或建项时从公告带过来的资质长文），与公告正文里的
 * 「资格条件」一节重复——资格要求以公告正文、采购文件为准，不再单独出卡。
 * 同一张卡里原本还带一段「质量要求」：那是采购端建项时填写的项目质量目标（唱标带出），
 * 不是提取来的，不在这次删除之列——保留，只在项目填写了的时候出卡。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { stripComments } from './helpers/strip-comments';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** 去掉注释（共用的那一份）、连续空白并成一个空格——注释里留着旧说法不算数，断言不受缩进影响 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, ' ');

const detail = flatOf(read('../../app/(main)/bids/[id]/page.tsx'));

test('项目详情页不再出「资质要求」卡——不读公告里的资格条件，也不读项目上的资质长文', () => {
  assert.ok(!detail.includes('qualificationConditions'), '不读公告元数据里的资格条件');
  assert.ok(!detail.includes('project.qualification'), '不读项目上的资质要求');
  assert.ok(!detail.includes('<div className="cc-card-hd">资质要求</div>'), '没有「资质要求」卡头');
});

test('项目详情页：「质量要求」保留——项目填写了才出卡，位置在关键信息与公告正文之间', () => {
  assert.ok(
    detail.includes('{project.qualityRequirement && ( <div className="content-card neu-card"> <div className="cc-card-hd">质量要求</div>'),
    '质量要求：项目填写了才出卡，卡头写「质量要求」',
  );
  const keyInfoAt = detail.indexOf('<div className="cc-card-hd">关键信息</div>');
  const qualityAt = detail.indexOf('<div className="cc-card-hd">质量要求</div>');
  const bodyAt = detail.indexOf('<div className="cc-card-hd">公告正文</div>');
  assert.ok(keyInfoAt >= 0 && qualityAt >= 0 && bodyAt >= 0, '三张卡头都在');
  assert.ok(keyInfoAt < qualityAt && qualityAt < bodyAt, '质量要求卡排在关键信息之后、公告正文之前');
});
