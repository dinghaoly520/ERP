import { Prisma } from '@prisma/client';
import { buildProjectSummaryPrompt } from './project-summary-prompt';

/** 简报提示词装配（Task 10 修复轮一 I-1）：数字自检的 token 源必须是这次调用 user 段里真实渲染的事实行。
 *  提示词正文的锚点逐字取自抽函数之前 generateProjectSummary 的输出（搬迁不改提示词）。 */
describe('buildProjectSummaryPrompt：简报提示词与数字自检 token 源同一次装配', () => {
  const BASE = {
    title: '2026年度办公家具采购（第二批）',
    requesterName: '某甲',
    requesterDepartment: '采购中心',
    procurementMethod: '询比采购',
    procurementCategory: '货物',
    currentStage: 'PUBLIC_ANNOUNCEMENT',
    projectReason: '改善办公环境，首批120个工位',
    supplierRequirements: '按期交付，质保3年',
  };
  const FILES = [
    { stageKey: 'PUBLIC_ANNOUNCEMENT', fileName: '采购公告.pdf', contentSummary: '公告文件摘要，2026年8月8日发布，公示期5个工作日。' },
    { stageKey: 'BID_EVALUATION', fileName: '评审表.pdf', contentSummary: '5家投标，3名专家。' },
  ];
  const inProgress = (project: Record<string, unknown> = {}) =>
    ({ project: { ...BASE, ...project }, fileAnalysisResults: FILES, isCompleted: false });
  const archived = (project: Record<string, unknown> = {}) =>
    ({ project: { ...BASE, currentStage: 'CONTRACT', ...project }, fileAnalysisResults: FILES, isCompleted: true });
  /** 金额行（以「元」结尾的事实行）——文字预算项目的 0 不得出现在这里 */
  const amountRows = (factStrings: string[]) => factStrings.filter((s) => s.endsWith(' 元'));

  describe('token 源：只收模型这次看得到的事实行', () => {
    it('在办简报：申请事由与供应商要求进 token 源', () => {
      const { factStrings } = buildProjectSummaryPrompt(inProgress());
      expect(factStrings).toEqual([BASE.projectReason, BASE.supplierRequirements]);
    });

    it('在办简报：预算、合同金额、中标人、专家、投标人给了也不进 token 源——提示词里没有归档信息段，模型看不到', () => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(inProgress({
        budgetAmount: new Prisma.Decimal('1234000'),
        contractAmount: new Prisma.Decimal('1200000'),
        awardedSupplier: '示例家具公司',
        expertInfo: '专家三名',
        biddingUnits: '甲公司',
      }));
      expect(userPrompt).not.toContain('归档信息');
      expect(userPrompt).not.toContain('1,234,000');
      expect(userPrompt).not.toContain('示例家具公司');
      expect(factStrings).toEqual([BASE.projectReason, BASE.supplierRequirements]);
    });

    it('归档简报：归档信息五行进 token 源', () => {
      const { factStrings } = buildProjectSummaryPrompt(archived({
        awardedSupplier: '示例家具公司',
        contractAmount: 1200000,
        budgetAmount: 880000.5,
        expertInfo: '专家三名',
        biddingUnits: '甲公司、乙公司',
      }));
      expect(factStrings).toEqual([
        BASE.projectReason,
        BASE.supplierRequirements,
        '示例家具公司',
        '1,200,000 元',
        '880,000.5 元',
        '专家三名',
        '甲公司、乙公司',
      ]);
    });

    it('归档简报：Decimal 形态的金额（refreshProjectAnalysis 调用处不预转 Number）照常进 token 源', () => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(archived({
        contractAmount: new Prisma.Decimal('1234000.50'),
        budgetAmount: new Prisma.Decimal('880000'),
      }));
      expect(amountRows(factStrings)).toEqual(['1,234,000.5 元', '880,000 元']);
      expect(userPrompt).toContain('- 合同金额：1,234,000.5 元');
      expect(userPrompt).toContain('- 预算金额：880,000 元');
    });

    it.each([
      ['数字 0', 0],
      ['Decimal 0', new Prisma.Decimal('0')],
      ['null', null],
      ['undefined', undefined],
    ])('金额 %s：渲染「暂缺」、不进 token 源（文字预算项目的 budgetAmount 落库为 0）', (_label, value) => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(archived({ budgetAmount: value, contractAmount: value }));
      expect(userPrompt).toContain('- 预算金额：暂缺');
      expect(userPrompt).toContain('- 合同金额：暂缺');
      expect(userPrompt).not.toMatch(/：0 元/);
      expect(amountRows(factStrings)).toEqual([]);
    });

    it.each([
      ['申请事由', 'projectReason', 0],
      ['供应商要求', 'supplierRequirements', 1],
    ])('%s按提示词同款截到 300 字：第 300 字之后的数字既不渲染也不进 token 源', (_label, field, index) => {
      const long = `${'甲'.repeat(296)}1234${'乙'.repeat(50)}5678`;
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(inProgress({ [field]: long }));
      expect(factStrings[index]).toBe(`${'甲'.repeat(296)}1234`);
      expect(factStrings[index]).toHaveLength(300);
      expect(userPrompt).not.toContain('5678');
      expect(factStrings.join(' ')).not.toContain('5678');
    });

    it('标题里的年份与序号不进 token 源（提示词不要求复述标题），标题照常渲染', () => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(inProgress({ title: '2026年度办公家具采购（第二批）' }));
      expect(factStrings).not.toContain(BASE.title);
      expect(userPrompt).toContain(`- 项目名称：${BASE.title}`);
    });

    it('文件分析结果渲染进 user 段、不进 token 源（简报是全部文件分析的压缩产物，不承诺逐数保留）', () => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt(inProgress());
      expect(userPrompt).toContain('公告文件摘要，2026年8月8日发布，公示期5个工作日。');
      expect(userPrompt).toContain('5家投标，3名专家。');
      expect(factStrings.some((s) => s.includes('公告文件摘要') || s.includes('家投标'))).toBe(false);
    });

    it('同源：token 源的每一行都逐字出现在 user 段里（模型看不到的数字进不了源）', () => {
      const contexts = [
        inProgress(),
        inProgress({ projectReason: '', supplierRequirements: '' }),
        archived({ awardedSupplier: '示例家具公司', contractAmount: 1234000, budgetAmount: 0 }),
        archived(),
        { project: undefined, fileAnalysisResults: undefined, isCompleted: undefined },
        { title: '顶层项目', method: '公开招标', category: '工程', budget: '12万元', stageCount: 9, completedStages: 4, project: {} },
      ];
      for (const context of contexts) {
        const { factStrings, userPrompt } = buildProjectSummaryPrompt(context);
        for (const line of factStrings) {
          expect(userPrompt).toContain(`：${line}`);
        }
      }
    });
  });

  describe('factCheckNote（数字自检重试的「须保留数字」清单）', () => {
    it('不传不渲染', () => {
      const { userPrompt } = buildProjectSummaryPrompt(inProgress());
      expect(userPrompt).not.toContain('须保留');
      expect(userPrompt.endsWith('请生成项目简报。')).toBe(true);
    });

    it('传了渲染在「请生成项目简报。」之前，且不进 token 源', () => {
      const { factStrings, userPrompt } = buildProjectSummaryPrompt({
        ...inProgress(),
        factCheckNote: '摘要须保留以下原文数字：120、3',
      });
      expect(userPrompt).toContain('\n摘要须保留以下原文数字：120、3\n\n请生成项目简报。');
      expect(factStrings).toEqual([BASE.projectReason, BASE.supplierRequirements]);
    });

    it.each([['空串', ''], ['纯空白', '  \n '], ['非字符串', 123]])('%s 视同不传——user 段与不传逐字相同', (_label, value) => {
      const { userPrompt } = buildProjectSummaryPrompt({ ...inProgress(), factCheckNote: value as string });
      expect(userPrompt).not.toContain('须保留');
      expect(userPrompt).toBe(buildProjectSummaryPrompt(inProgress()).userPrompt);
    });
  });

  describe('提示词正文（搬迁不改提示词：锚点逐字取自抽函数之前的输出）', () => {
    it('归档简报的 user 段全文', () => {
      const { userPrompt } = buildProjectSummaryPrompt(archived({
        awardedSupplier: '示例家具公司',
        contractAmount: 1234000,
        budgetAmount: 880000.5,
        expertInfo: '专家三名',
        biddingUnits: '甲公司、乙公司',
      }));
      expect(userPrompt).toBe(
        '项目信息：\n' +
        '- 项目名称：2026年度办公家具采购（第二批）\n' +
        '- 申请人：某甲\n' +
        '- 申请部门：采购中心\n' +
        '- 采购方式：询比采购\n' +
        '- 采购类别：货物\n' +
        '- 当前状态：已归档完成\n' +
        '- 申请事由：改善办公环境，首批120个工位\n' +
        '- 供应商要求：按期交付，质保3年\n' +
        '\n' +
        '归档信息：\n' +
        '- 中标人：示例家具公司\n' +
        '- 合同金额：1,234,000 元\n' +
        '- 预算金额：880,000.5 元\n' +
        '- 专家信息：专家三名\n' +
        '- 投标人：甲公司、乙公司\n' +
        '\n' +
        '已上传文件的分析结果：\n' +
        '【采购公告公示阶段 - 采购公告.pdf】\n' +
        '公告文件摘要，2026年8月8日发布，公示期5个工作日。\n' +
        '\n' +
        '【开标评标阶段 - 评审表.pdf】\n' +
        '5家投标，3名专家。\n' +
        '\n' +
        '请生成项目简报。',
      );
    });

    it('在办简报的 user 段全文（无归档信息段）', () => {
      const { userPrompt } = buildProjectSummaryPrompt(inProgress());
      expect(userPrompt).toBe(
        '项目信息：\n' +
        '- 项目名称：2026年度办公家具采购（第二批）\n' +
        '- 申请人：某甲\n' +
        '- 申请部门：采购中心\n' +
        '- 采购方式：询比采购\n' +
        '- 采购类别：货物\n' +
        '- 当前状态：采购公告公示\n' +
        '- 申请事由：改善办公环境，首批120个工位\n' +
        '- 供应商要求：按期交付，质保3年\n' +
        '\n' +
        '已上传文件的分析结果：\n' +
        '【采购公告公示阶段 - 采购公告.pdf】\n' +
        '公告文件摘要，2026年8月8日发布，公示期5个工作日。\n' +
        '\n' +
        '【开标评标阶段 - 评审表.pdf】\n' +
        '5家投标，3名专家。\n' +
        '\n' +
        '请生成项目简报。',
      );
    });

    it('system 段：不传 extraRules 以第 5 条约束结尾；传了另起一行接在尾部', () => {
      const tail = '5. 归档简报结束语必须体现归档完成状态，如"至此，本项目采购流程已完整归档，各项材料齐备可查"';
      expect(buildProjectSummaryPrompt(inProgress()).systemPrompt.trimEnd().endsWith(tail)).toBe(true);
      expect(buildProjectSummaryPrompt(inProgress(), '额外规则段。').systemPrompt.trimEnd().endsWith(`${tail}\n额外规则段。`)).toBe(true);
    });

    it('兜底句两种形状保持原样：回空与抛错各一句', () => {
      const done = archived({ budgetAmount: 880000.5 });
      expect(buildProjectSummaryPrompt(done).fallbackOnEmpty)
        .toBe('采购中心发起「2026年度办公家具采购（第二批）」（询比采购），预算880000.5。项目已完成归档。');
      expect(buildProjectSummaryPrompt(done).fallbackOnError)
        .toBe('采购中心发起「2026年度办公家具采购（第二批）」（询比采购），预算880000.5。项目已完成归档。');
      expect(buildProjectSummaryPrompt(inProgress()).fallbackOnEmpty)
        .toBe('采购中心发起「2026年度办公家具采购（第二批）」（询比采购），预算未知。0/0阶段完成。');
      expect(buildProjectSummaryPrompt(inProgress()).fallbackOnError)
        .toBe('采购中心发起「2026年度办公家具采购（第二批）」（询比采购），预算未知。0/0阶段完成，当前处于采购公告公示阶段。');
    });

    it('顶层标量照旧进提示词与兜底句（title/method/category/budget/stageCount/completedStages）', () => {
      const input = buildProjectSummaryPrompt({
        title: '顶层项目', method: '公开招标', category: '工程', budget: '12万元', stageCount: 9, completedStages: 4, project: {},
      });
      expect(input.userPrompt).toContain('- 项目名称：顶层项目\n');
      expect(input.userPrompt).toContain('- 采购方式：公开招标\n');
      expect(input.userPrompt).toContain('- 采购类别：工程\n');
      expect(input.fallbackOnEmpty).toBe('未知发起「顶层项目」（公开招标），预算12万元。4/9阶段完成。');
      expect(input.fallbackOnError).toBe('未知发起「顶层项目」（公开招标），预算12万元。4/9阶段完成，当前处于未知阶段。');
    });
  });
});
