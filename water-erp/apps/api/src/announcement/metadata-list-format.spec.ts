import { normalizePastedListText } from './metadata-list-format';
import { projectForPublic } from './public-projection';

describe('normalizePastedListText — 存量 metadata 序号展示归一（与录入侧同算法）', () => {
  it('连排阿拉伯句点序号逐项换行顶格（标点分隔形态）', () => {
    expect(normalizePastedListText('1.持有有效营业执照；2.未被列入严重违法失信名单；3.符合法律规定的其他条件。'))
      .toBe('1.持有有效营业执照；\n2.未被列入严重违法失信名单；\n3.符合法律规定的其他条件。');
  });

  it('PDF 直粘形态：序号紧贴前项文末（无标点分隔）仍续链换行', () => {
    expect(normalizePastedListText('1.具备独立法人资格2.具有安全生产许可证3.近三年无重大违法记录'))
      .toBe('1.具备独立法人资格\n2.具有安全生产许可证\n3.近三年无重大违法记录');
    expect(normalizePastedListText('1、具备独立法人资格2、具有有效营业执照'))
      .toBe('1、具备独立法人资格\n2、具有有效营业执照');
  });

  it('部分已换行部分连排——只补缺的换行，已有换行不翻倍', () => {
    expect(normalizePastedListText('1.具备独立法人资格\n2.具有安全生产许可证 3.近三年无重大违法记录'))
      .toBe('1.具备独立法人资格\n2.具有安全生产许可证\n3.近三年无重大违法记录');
    expect(normalizePastedListText('1.具备\n2.具有\n3.近三年')).toBe('1.具备\n2.具有\n3.近三年');
  });

  it('行首缩进去净（顶格），含全角空格', () => {
    expect(normalizePastedListText('　1.具备独立法人资格\n  2.具有安全生产许可证'))
      .toBe('1.具备独立法人资格\n2.具有安全生产许可证');
  });

  it('小数/条款号/日期不误伤', () => {
    expect(normalizePastedListText('合计1.5万元，工期12个月')).toBe('合计1.5万元，工期12个月');
    expect(normalizePastedListText('详见第3.1条、第3.2条')).toBe('详见第3.1条、第3.2条');
    expect(normalizePastedListText('自2026.12.1起施行')).toBe('自2026.12.1起施行');
  });

  it('正文内编号不拆：附件1./图（一）单例、附件1、2、3 内联枚举、排比顿号', () => {
    expect(normalizePastedListText('详见附件1.及附表说明')).toBe('详见附件1.及附表说明');
    expect(normalizePastedListText('如图（一）所示流程办理')).toBe('如图（一）所示流程办理');
    expect(normalizePastedListText('详见附件1、2、3的说明')).toBe('详见附件1、2、3的说明');
    expect(normalizePastedListText('坚持统一、规范、高效、透明')).toBe('坚持统一、规范、高效、透明');
  });

  it('中文顿号序号（一、二、）成串换行', () => {
    expect(normalizePastedListText('一、总体要求 二、资格条件 三、联系方式'))
      .toBe('一、总体要求\n二、资格条件\n三、联系方式');
  });

  it('（一）（二）紧贴前文也换行（括号形态可为链首）', () => {
    expect(normalizePastedListText('（一）成立应急领导小组（二）明确职责分工'))
      .toBe('（一）成立应急领导小组\n（二）明确职责分工');
  });

  it('圆圈序号紧贴汉字也换行', () => {
    expect(normalizePastedListText('①具备独立法人资格②具有有效营业执照'))
      .toBe('①具备独立法人资格\n②具有有效营业执照');
  });

  it('多级混排：一、…1.…2.…二、…——各级各自成串', () => {
    expect(normalizePastedListText('一、总体要求 1.依法合规 2.分级负责 二、组织机构 1.领导小组'))
      .toBe('一、总体要求\n1.依法合规\n2.分级负责\n二、组织机构\n1.领导小组');
  });

  it('阿拉伯子列表从 1 重起算（跨节）', () => {
    expect(normalizePastedListText('1.具备资质；2.无失信记录；备注说明。1.另附证明'))
      .toBe('1.具备资质；\n2.无失信记录；备注说明。\n1.另附证明');
  });

  it('不成串/乱序/孤例不动', () => {
    expect(normalizePastedListText('2.第二项 5.第五项')).toBe('2.第二项 5.第五项');
    expect(normalizePastedListText('本条第1.款所述')).toBe('本条第1.款所述');
    expect(normalizePastedListText('一、仅有一级标题')).toBe('一、仅有一级标题');
  });

  it('顿号阿拉伯序号与尾括号序号换行（标点分隔）', () => {
    expect(normalizePastedListText('1、具备独立法人资格；2、具有有效营业执照'))
      .toBe('1、具备独立法人资格；\n2、具有有效营业执照');
    expect(normalizePastedListText('报名要求：1）法人证书，2）近三年财报'))
      .toBe('报名要求：\n1）法人证书，\n2）近三年财报');
  });

  it('片段起序（非 1 起）连续递增也整理', () => {
    expect(normalizePastedListText('3.近三年无重大违法记录。4.法律规定的其他条件'))
      .toBe('3.近三年无重大违法记录。\n4.法律规定的其他条件');
  });

  it('粘贴起点即序号不加首换行；CRLF 归一', () => {
    expect(normalizePastedListText('1.第一项')).toBe('1.第一项');
    expect(normalizePastedListText('1.第一项\r\n2.第二项 3.第三项')).toBe('1.第一项\n2.第二项\n3.第三项');
  });

  it('中文大数字序号（十、十一、十二、）', () => {
    expect(normalizePastedListText('十、其他事项 十一、附则 十二、生效'))
      .toBe('十、其他事项\n十一、附则\n十二、生效');
  });
});

describe('公开投影 pickMetadata 接线', () => {
  it('requirements 类长文本经投影归一，非文本值原样', () => {
    const row = {
      id: 'w1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED',
      metadata: {
        requirements: '1.具备独立法人资格2.具有有效营业执照',
        budget: '100',
        winner: { name: '某公司' },
      },
    };
    const live = projectForPublic(row);
    expect(live.metadata.requirements).toBe('1.具备独立法人资格\n2.具有有效营业执照');
    expect(live.metadata.budget).toBe('100');
    expect(live.metadata.winner).toEqual({ name: '某公司' });
  });
});
