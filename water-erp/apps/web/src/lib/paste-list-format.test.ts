import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizePastedListText } from './paste-list-format';

test('连排阿拉伯句点序号逐项换行顶格（标点分隔形态）', () => {
  assert.equal(
    normalizePastedListText('1.持有有效营业执照；2.未被列入严重违法失信名单；3.符合法律规定的其他条件。'),
    '1.持有有效营业执照；\n2.未被列入严重违法失信名单；\n3.符合法律规定的其他条件。',
  );
});

test('PDF 直粘形态：序号紧贴前项文末（无标点分隔）仍续链换行', () => {
  assert.equal(
    normalizePastedListText('1.具备独立法人资格2.具有安全生产许可证3.近三年无重大违法记录'),
    '1.具备独立法人资格\n2.具有安全生产许可证\n3.近三年无重大违法记录',
  );
  assert.equal(
    normalizePastedListText('1、具备独立法人资格2、具有有效营业执照'),
    '1、具备独立法人资格\n2、具有有效营业执照',
  );
});

test('部分已换行部分连排——只补缺的换行，已有换行不翻倍', () => {
  assert.equal(
    normalizePastedListText('1.具备独立法人资格\n2.具有安全生产许可证 3.近三年无重大违法记录'),
    '1.具备独立法人资格\n2.具有安全生产许可证\n3.近三年无重大违法记录',
  );
  assert.equal(normalizePastedListText('1.具备\n2.具有\n3.近三年'), '1.具备\n2.具有\n3.近三年');
});

test('行首缩进去净（顶格），含全角空格', () => {
  assert.equal(
    normalizePastedListText('　1.具备独立法人资格\n  2.具有安全生产许可证'),
    '1.具备独立法人资格\n2.具有安全生产许可证',
  );
});

test('小数/条款号/日期不误伤', () => {
  assert.equal(normalizePastedListText('合计1.5万元，工期12个月'), '合计1.5万元，工期12个月');
  assert.equal(normalizePastedListText('详见第3.1条、第3.2条'), '详见第3.1条、第3.2条');
  assert.equal(normalizePastedListText('自2026.12.1起施行'), '自2026.12.1起施行');
});

test('正文内编号不拆：附件1./图（一）单例、附件1、2、3 内联枚举、排比顿号', () => {
  assert.equal(normalizePastedListText('详见附件1.及附表说明'), '详见附件1.及附表说明');
  assert.equal(normalizePastedListText('如图（一）所示流程办理'), '如图（一）所示流程办理');
  assert.equal(normalizePastedListText('详见附件1、2、3的说明'), '详见附件1、2、3的说明');
  assert.equal(normalizePastedListText('坚持统一、规范、高效、透明'), '坚持统一、规范、高效、透明');
});

test('中文顿号序号（一、二、）成串换行', () => {
  assert.equal(
    normalizePastedListText('一、总体要求 二、资格条件 三、联系方式'),
    '一、总体要求\n二、资格条件\n三、联系方式',
  );
});

test('（一）（二）紧贴前文也换行（括号形态可为链首）', () => {
  assert.equal(
    normalizePastedListText('（一）成立应急领导小组（二）明确职责分工'),
    '（一）成立应急领导小组\n（二）明确职责分工',
  );
});

test('圆圈序号紧贴汉字也换行（形态唯一无混淆面）', () => {
  assert.equal(
    normalizePastedListText('①具备独立法人资格②具有有效营业执照'),
    '①具备独立法人资格\n②具有有效营业执照',
  );
});

test('多级混排：一、…1.…2.…二、…——各级各自成串', () => {
  assert.equal(
    normalizePastedListText('一、总体要求 1.依法合规 2.分级负责 二、组织机构 1.领导小组'),
    '一、总体要求\n1.依法合规\n2.分级负责\n二、组织机构\n1.领导小组',
  );
});

test('阿拉伯子列表从 1 重起算（跨节）', () => {
  assert.equal(
    normalizePastedListText('1.具备资质；2.无失信记录；备注说明。1.另附证明'),
    '1.具备资质；\n2.无失信记录；备注说明。\n1.另附证明',
  );
});

test('不成串/乱序/孤例不动', () => {
  assert.equal(normalizePastedListText('2.第二项 5.第五项'), '2.第二项 5.第五项');
  assert.equal(normalizePastedListText('本条第1.款所述'), '本条第1.款所述');
  assert.equal(normalizePastedListText('一、仅有一级标题'), '一、仅有一级标题');
});

test('顿号阿拉伯序号与尾括号序号换行（标点分隔）', () => {
  assert.equal(
    normalizePastedListText('1、具备独立法人资格；2、具有有效营业执照'),
    '1、具备独立法人资格；\n2、具有有效营业执照',
  );
  assert.equal(
    normalizePastedListText('报名要求：1）法人证书，2）近三年财报'),
    '报名要求：\n1）法人证书，\n2）近三年财报',
  );
});

test('片段起序（非 1 起）连续递增也整理', () => {
  assert.equal(
    normalizePastedListText('3.近三年无重大违法记录。4.法律规定的其他条件'),
    '3.近三年无重大违法记录。\n4.法律规定的其他条件',
  );
});

test('粘贴起点即序号不加首换行；CRLF 归一', () => {
  assert.equal(normalizePastedListText('1.第一项'), '1.第一项');
  assert.equal(
    normalizePastedListText('1.第一项\r\n2.第二项 3.第三项'),
    '1.第一项\n2.第二项\n3.第三项',
  );
});

test('中文大数字序号（十、十一、十二、）', () => {
  assert.equal(
    normalizePastedListText('十、其他事项 十一、附则 十二、生效'),
    '十、其他事项\n十一、附则\n十二、生效',
  );
});
