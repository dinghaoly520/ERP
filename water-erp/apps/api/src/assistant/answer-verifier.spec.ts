import { verifyAnswer, stripSentences, dequoteTerms } from './answer-verifier';

const CORPUS =
  '系统按开标时间前 10 分钟计算投递截止。在库供应商 510.0 个。节资率 18.1%。' +
  '路径：项目管理 › 「公告制作与发布」 › 下一步。采购项目共 1 个。';

describe('verifyAnswer 数字溯源（2026-12-29 五层约束 L3）', () => {
  it('答文数字全部有源（含尾零/单位/百分号归一）→ 无违例', () => {
    const r = verifyAnswer('系统按开标时间前10分钟计算截止，在库供应商510个，节资率18.1%。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });

  it('无源数字 → 含该数字的句子进违例清单', () => {
    const r = verifyAnswer('共办结了999个归档项目。系统按开标时间前10分钟计算。', CORPUS);
    expect(r.unsourcedNumberSentences).toHaveLength(1);
    expect(r.unsourcedNumberSentences[0]).toContain('999');
  });

  it('语料里的 510.0 与答文 510 视为同值（尾零归一）', () => {
    const r = verifyAnswer('供应商有510家。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });

  it('语料 18.1% 与答文 18.1 视为同值（百分号只是文本）', () => {
    const r = verifyAnswer('节资率达到18.1。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });

  it('中文数字「三家」类不查（2026-11-25 教训不回归）', () => {
    const r = verifyAnswer('邀请招标须不少于三家已接受邀请。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });

  it('空答文不炸', () => {
    const r = verifyAnswer('', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
    expect(r.ungroundedQuoteTerms).toEqual([]);
  });
});

describe('verifyAnswer 引号溯源', () => {
  it('「」词元有源→放过；无源→进清单（≥2字才查）', () => {
    const r = verifyAnswer('点「公告制作与发布」，再点「不存在的神秘菜单」。', CORPUS);
    expect(r.ungroundedQuoteTerms).toEqual(['不存在的神秘菜单']);
  });

  it('单字「」不查（如「是」）', () => {
    const r = verifyAnswer('回答「是」即可。', CORPUS);
    expect(r.ungroundedQuoteTerms).toEqual([]);
  });
});

describe('确定性处置', () => {
  it('stripSentences 剔除违例句保留其余（含句读保形）', () => {
    const out = stripSentences('第一句。共999个。第三句！', ['共999个。']);
    expect(out).toBe('第一句。第三句！');
  });

  it('stripSentences 后归并连续空行', () => {
    const out = stripSentences('甲。\n\n\n乙。', ['甲。']);
    expect(out).toBe('乙。');
  });

  it('dequoteTerms 去引号', () => {
    expect(dequoteTerms('点「神秘菜单」操作', ['神秘菜单'])).toBe('点神秘菜单操作');
  });
});
