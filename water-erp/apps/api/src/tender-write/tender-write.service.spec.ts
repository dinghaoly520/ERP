import {
  buildCompetitiveNegotiationReplacementPlan,
  buildInquiryPurchaseReplacementPlan,
  buildInternalBiddingReplacementPlan,
  highlightUnresolvedPlaceholders,
  normalizeCompetitiveNegotiationTemplateXml,
  buildSingleSourceReplacementPlan,
  renderTemplateXml,
} from './tender-write.template';
import type { InternalBiddingAnswers } from './tender-write.types';
import { stripComments } from '../../test/helpers/strip-comments';
import { buildStandardFileName, beijingMinuteStamp } from '@water-erp/shared';
import { TenderWriteService } from './tender-write.service';
import * as fs from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  buildCoverProjectCodeReplacements,
  COMPETITIVE_NEGOTIATION_TEMPLATE_FILE,
  SINGLE_SOURCE_TEMPLATE_FILE,
  INQUIRY_PURCHASE_TEMPLATE_FILE,
  INTERNAL_BIDDING_TEMPLATE_FILE,
  INVITED_BIDDING_TEMPLATE_FILE,
} from './tender-write.template';

describe('tender-write template helpers', () => {
  it('normalizes malformed placeholder closers before rendering', () => {
    const xml = '<w:t>{{封面日期)}}</w:t><w:t>{{付款进程)}}</w:t>';

    expect(normalizeCompetitiveNegotiationTemplateXml(xml)).toContain(
      '{{封面日期}}',
    );
    expect(normalizeCompetitiveNegotiationTemplateXml(xml)).toContain(
      '{{付款进程}}',
    );
  });

  it('colors unresolved placeholders red without removing the placeholder text', () => {
    const xml =
      '<w:r><w:t>{{联系邮箱}}</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{评审标准和方法}}</w:t></w:r>';

    const result = highlightUnresolvedPlaceholders(xml);

    expect(result).toContain('{{联系邮箱}}');
    expect(result).toContain('{{评审标准和方法}}');
    expect(result).toContain('w:color w:val="FF0000"');
  });
});

describe('single-source tender template helpers', () => {
  it('maps single-source answers to fixed template replacement texts', () => {
    expect(
      buildSingleSourceReplacementPlan({
        projectName: '取水口闸门维修服务',
        coverDate: '2026-05-18',
        supplierName: '四川某设备有限公司',
        projectBudget: '',
        projectDuration: '30 日历天',
        documentPrice: '0 元',
        submissionAndNegotiationTime: '2026-05-25 10:00',
        contactName: '李工',
        contactEmail: '',
        contactPhone: '13800000000',
        serviceContent: '负责现场检修、调试与技术交底。',
        procurementContent: '闸门启闭机维修',
        procurementRequirements: '按既有设备标准完成安装调试',
        quotationLetter: '我方愿按采购文件要求提交报价。',
        quotationLetterType: 'text',
      }),
    ).toEqual([
      {
        targetText: '项目名称',
        replacementText: '取水口闸门维修服务',
        highlight: false,
      },
      {
        targetText: '封面时间',
        replacementText: '二〇二六年五月十八日',
        highlight: false,
      },
      {
        targetText: '供应商名称',
        replacementText: '四川某设备有限公司',
        highlight: false,
      },
      {
        targetText: '项目预算价格',
        replacementText: '请填写项目预算价格',
        highlight: true,
      },
      {
        targetText: '项目完成期限',
        replacementText: '30 日历天',
        highlight: false,
      },
      { targetText: '采购文件售价', replacementText: '0 元', highlight: false },
      {
        // 2026-09-09 拍板：原「递交和谈判时间」统一改「开标时间」
        targetText: '开标时间',
        replacementText: '2026-05-25 10:00',
        highlight: false,
      },
      { targetText: '联系人', replacementText: '李工', highlight: false },
      {
        targetText: '联系邮箱',
        replacementText: '请填写联系邮箱',
        highlight: true,
      },
      {
        targetText: '联系电话',
        replacementText: '13800000000',
        highlight: false,
      },
      // 开标地点/联系人地址（占位符化）：留空即空（2026-10-10 用户裁定）
      { targetText: '开标地点', replacementText: '', highlight: false },
      { targetText: '联系人地址', replacementText: '', highlight: false },
      {
        targetText: '服务内容',
        replacementText: '负责现场检修、调试与技术交底。',
        highlight: false,
        shouldDeleteLine: false,
      },
      {
        targetText: '采购内容',
        replacementText: '闸门启闭机维修',
        highlight: false,
        isHierarchicalText: true,
      },
      {
        targetText: '采购要求',
        replacementText: '按既有设备标准完成安装调试',
        highlight: false,
        isHierarchicalText: true,
      },
      {
        targetText: '报价表',
        replacementText: '',
        highlight: false,
        isFormattedText: true,
        formattedTextXml:
          '<w:p><w:pPr><w:spacing w:line="360" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="480"/><w:jc w:val="both"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="仿宋" w:eastAsia="仿宋" w:hAnsi="仿宋" w:cs="仿宋"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">我方愿按采购文件要求提交报价。</w:t></w:r></w:p>',
      },
    ]);
  });

  it('renders red fallback runs for missing single-source values', () => {
    const xml =
      '<w:p><w:r><w:t>{{项目预算价格}}</w:t></w:r></w:p><w:p><w:r><w:t>{{联系邮箱}}</w:t></w:r></w:p>';

    const result = renderTemplateXml(
      xml,
      buildSingleSourceReplacementPlan({
        projectName: '',
        coverDate: '',
        supplierName: '',
        projectBudget: '',
        projectDuration: '',
        documentPrice: '',
        submissionAndNegotiationTime: '',
        contactName: '',
        contactEmail: '',
        contactPhone: '',
        serviceContent: '',
        procurementContent: '',
        procurementRequirements: '',
        quotationLetter: '',
        quotationLetterType: 'text',
      }),
    );

    expect(result).toContain('请填写项目预算价格');
    expect(result).toContain('请填写联系邮箱');
    expect(result).toContain('w:color w:val="FF0000"');
  });

  it('handles placeholders split across multiple XML runs', () => {
    // Simulate Word splitting {{项目名称}} across three runs
    const splitXml = `<w:p><w:r><w:t>{{</w:t></w:r><w:r><w:t>项目名称</w:t></w:r><w:r><w:t>}}</w:t></w:r></w:p>`;

    const result = renderTemplateXml(splitXml, [
      { targetText: '项目名称', replacementText: '测试项目', highlight: false },
    ]);

    expect(result).toContain('测试项目');
    expect(result).not.toContain('{{项目名称}}');
    expect(result).not.toContain('{{');
    expect(result).not.toContain('}}');
  });

  it('handles placeholders whose closing braces are split across XML runs', () => {
    const splitXml = `<w:p><w:r><w:t>16.1.1本项目评标委员会人数应为{{</w:t></w:r><w:r><w:t>评标委员会人数}</w:t></w:r><w:r><w:t>}人（含）以上单数。</w:t></w:r></w:p>`;

    const result = renderTemplateXml(splitXml, [
      { targetText: '评标委员会人数', replacementText: '5', highlight: false },
    ]);

    expect(result).toContain('16.1.1本项目评标委员会人数应为5人（含）以上单数。');
    expect(result).not.toContain('{{评标委员会人数}}');
    expect(result).not.toContain('评标委员会人数}');
  });

  it('maps internal/invited bidding evaluation committee count to template replacement', () => {
    const plan = buildInternalBiddingReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositForm: 'cash',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositOtherRequirementType: 'none',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      evaluationMethod: '综合评分法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      evaluationCommitteeCount: '5',
      businessRequirements: '商务要求',
      technicalRequirements: '技术要求',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
    });

    expect(plan).toContainEqual({
      targetText: '评标委员会人数',
      replacementText: '5',
      highlight: false,
    });
  });

  it('谈判采购评分标准注入（2026-11-24 用户裁定：谈判也固定综合评分法）——scoringItems 产出行注入条目', () => {
    const base = buildCompetitiveNegotiationReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '4',
      quotationLetterType: 'text',
      quotationLetter: '',
    } as any);
    expect(base.find((r) => r.targetText === '综合评分法评审标准')).toBeUndefined();

    const plan = buildCompetitiveNegotiationReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '4',
      quotationLetterType: 'text',
      quotationLetter: '',
      scoringItems: [
        { id: 'r1', factor: '价格', score: '40', criteria: '报价得分=（评审基准价/最后报价）×40', note: '/' },
      ],
    } as any);
    const scoringEntry = plan.find((r) => r.targetText === '综合评分法评审标准');
    expect(scoringEntry).toBeTruthy();
    // 2026-12-01 一体化：旧四列懒迁移后按快照口径渲染——类目前缀 + 得分点圈号行追加在细则后
    expect(scoringEntry?.scoringRows).toEqual([
      { factor: '价格评审·价格', score: '40', criteria: '报价得分=（评审基准价/最后报价）×40\n①价格（满分40）', note: '/' },
    ]);
  });

  it('响应/履约保证金形式多选（2026-11-24 用户裁定）：逗号串多值同时勾选、未选项保持空框', () => {
    const plan = buildInternalBiddingReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'collect',
      responseDepositAmount: '50000',
      responseDepositForm: 'cash,bank_guarantee',
      responseDepositBankInfo: '测试账号',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositOtherRequirementType: 'none',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'collect',
      performanceDepositAmount: '10000',
      performanceDepositForm: 'bank_guarantee,other',
      performanceDepositOtherForm: '担保公司出具',
      evaluationMethod: '综合评分法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      evaluationCommitteeCount: '5',
      businessRequirements: '商务要求',
      technicalRequirements: '技术要求',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
    });
    // 响应保证金：cash + bank_guarantee 同选 → 两行 ☑；账号信息随 cash 在选而出值
    expect(plan).toContainEqual({ targetText: '响应保证金5', replacementText: '☑', highlight: false });
    expect(plan).toContainEqual({ targetText: '响应保证金6', replacementText: '测试账号', highlight: false });
    expect(plan).toContainEqual({ targetText: '响应保证金7', replacementText: '☑', highlight: false });
    expect(plan).toContainEqual({ targetText: '响应保证金8', replacementText: '☐', highlight: false });
    expect(plan).toContainEqual({ targetText: '响应保证金9', replacementText: '☐', highlight: false });
    expect(plan).toContainEqual({ targetText: '响应保证金10', replacementText: '☐', highlight: false });
    // 履约保证金：bank_guarantee + other 同选；其他说明随 other 在选而出值
    expect(plan).toContainEqual({ targetText: '履约保证金4', replacementText: '☐', highlight: false });
    expect(plan).toContainEqual({ targetText: '履约保证金5', replacementText: '☑', highlight: false });
    expect(plan).toContainEqual({ targetText: '履约保证金8', replacementText: '☑', highlight: false });
    expect(plan).toContainEqual({ targetText: '履约保证金9', replacementText: '担保公司出具', highlight: false });
  });

  it('邀请/公开招标评分标准注入（2026-11-24 用户裁定：评标方法固定综合评分法）——scoringItems 产出行注入条目', () => {
    const plan = buildInternalBiddingReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositForm: 'cash',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositOtherRequirementType: 'none',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      evaluationMethod: '综合评分法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      evaluationCommitteeCount: '5',
      businessRequirements: '商务要求',
      technicalRequirements: '技术要求',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
      scoringItems: [
        { id: 'r1', factor: '价格', score: '30', criteria: '报价得分=（评审基准价/评审报价）×30', note: '/' },
        { id: 'r2', factor: '技术', score: '70', criteria: '完全响应得满分', note: '/' },
      ],
    } as any);
    const scoringEntry = plan.find((r) => r.targetText === '综合评分法评审标准');
    expect(scoringEntry).toBeTruthy();
    // 2026-12-01 一体化：旧四列懒迁移后按快照口径渲染——类目前缀 + 得分点圈号行追加在细则后
    expect(scoringEntry?.scoringRows).toEqual([
      { factor: '价格评审·价格', score: '30', criteria: '报价得分=（评审基准价/评审报价）×30\n①价格（满分30）', note: '/' },
      { factor: '技术评审·技术', score: '70', criteria: '完全响应得满分\n①技术（满分70）', note: '/' },
    ]);
  });

  it('does not merge placeholders split within a single run', () => {
    const splitXml = `<w:p><w:r><w:t>{{</w:t><w:t>项目名称</w:t><w:t>}}</w:t></w:r></w:p>`;

    const result = renderTemplateXml(splitXml, [
      { targetText: '项目名称', replacementText: '合并测试', highlight: false },
    ]);

    expect(result).toBe(splitXml);
  });


  it('adds the fixed submission requirements heading when the field is enabled', () => {
    const plan = buildCompetitiveNegotiationReplacementPlan({
      projectName: '',
      coverDate: '',
      projectOverview: '',
      procurementContent: '',
      maxPrice: '',
      submissionRequirements: '提交纸质成果 3 套。',
      submissionRequirementsType: 'have',
      qualificationRequirements: '',
      responseDeadline: '',
      responseDeadlineType: '',
      contactName: '',
      contactPhone: '',
      contactEmail: '',
      contractSubcontracting: '',
      contractSubcontractingType: '',
      siteSurvey: '',
      siteSurveyType: '',
      businessRequirements: '',
      technicalRequirements: '',
      quotationLetter: '',
      quotationLetterType: 'text',
    });

    expect(plan.find((item) => item.targetText === '提交成果要求')).toMatchObject({
      replacementText: '5.提交成果要求：提交纸质成果 3 套。',
      highlight: false,
      shouldDeleteLine: false,
    });
  });

  it('does not duplicate the fixed submission requirements heading', () => {
    const plan = buildCompetitiveNegotiationReplacementPlan({
      projectName: '',
      coverDate: '',
      projectOverview: '',
      procurementContent: '',
      maxPrice: '',
      submissionRequirements: '5.提交成果要求：提交纸质成果 3 套。',
      submissionRequirementsType: 'have',
      qualificationRequirements: '',
      responseDeadline: '',
      responseDeadlineType: '',
      contactName: '',
      contactPhone: '',
      contactEmail: '',
      contractSubcontracting: '',
      contractSubcontractingType: '',
      siteSurvey: '',
      siteSurveyType: '',
      businessRequirements: '',
      technicalRequirements: '',
      quotationLetter: '',
      quotationLetterType: 'text',
    });

    expect(plan.find((item) => item.targetText === '提交成果要求')?.replacementText).toBe(
      '5.提交成果要求：提交纸质成果 3 套。',
    );
  });

  it('formats project overview with the same paragraph rendering as requirement fields', () => {
    const result = renderTemplateXml(
      '<w:p><w:r><w:t>{{项目概况和采购内容}}</w:t></w:r></w:p>',
      buildCompetitiveNegotiationReplacementPlan({
        projectName: '',
        coverDate: '',
        projectOverview: '第一段\n第二段',
        procurementContent: '',
        maxPrice: '',
        submissionRequirements: '',
        submissionRequirementsType: '',
        qualificationRequirements: '',
        responseDeadline: '',
        responseDeadlineType: '',
        contactName: '',
        contactPhone: '',
        contactEmail: '',
        contractSubcontracting: '',
        contractSubcontractingType: '',
        siteSurvey: '',
        siteSurveyType: '',
        businessRequirements: '',
        technicalRequirements: '',
        quotationLetter: '',
        quotationLetterType: 'text',
      }),
    );

    expect(result).toContain('第一段');
    expect(result).toContain('第二段');
    // Hierarchical text joins multiple lines with <w:br/> inside the
    // original placeholder paragraph (preserving the template's own pPr).
    expect(result).toContain('<w:br/>');
  });

  it('leaves stray closing braces untouched when no {{...}} placeholder matches', () => {
    // `项目名称}}` has no opening `{{`, so it is not a valid placeholder
    // and the renderer must leave it as plain text (no substitution).
    const malformedXml = `<w:p><w:r><w:t>项目名称：项目名称}}</w:t></w:r></w:p>`;

    const result = renderTemplateXml(malformedXml, [
      { targetText: '项目名称', replacementText: '测试项目', highlight: false },
    ]);

    expect(result).toBe(malformedXml);
  });

  it('replaces placeholders split before numeric suffix without removing following text', () => {
    const splitXml = `<w:p><w:r><w:t>{{响应保证金</w:t></w:r><w:r><w:t>1</w:t></w:r><w:r><w:t>}}不收取</w:t></w:r></w:p>`;

    const result = renderTemplateXml(splitXml, [
      { targetText: '响应保证金1', replacementText: '☑', highlight: false },
    ]);

    expect(result).toContain('☑');
    expect(result).toContain('不收取');
    expect(result).not.toContain('{{响应保证金');
  });

  it('keeps internal bidding long text fields as text replacements', () => {
    const plan = buildInternalBiddingReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '1000元',
      qualificationRequirements: '特定资质要求',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositForm: 'cash',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositOtherRequirementType: 'none',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      evaluationMethod: '综合评分法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      businessRequirements: '商务要求',
      technicalRequirements: '技术要求',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
    });

    for (const targetText of [
      '项目概况和采购内容',
      '特定资质要求',
      '商务要求',
      '技术要求',
    ]) {
      const replacement = plan.find((item) => item.targetText === targetText);
      expect(replacement?.replacementText).toBe(targetText === '项目概况和采购内容' ? '项目概况内容' : targetText);
      expect(replacement?.isFormattedText).toBeUndefined();
      expect(replacement?.formattedTextXml).toBeUndefined();
    }
  });

  it('保证金不适用分支渲染 /：账号信息非现金、其他形式非「其他」；其他要求值非空用值否则 /（2026-10-29）', () => {
    const baseAnswers: InternalBiddingAnswers = {
      projectName: '测试项目',
      coverDate: '2026-06-02',
      projectOverview: '',
      procurementContent: '',
      maxPrice: '1000元',
      qualificationRequirements: '',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-06-04',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'collect',
      responseDepositAmount: '50000',
      // 形式=银行保函：账号信息/其他形式说明均为不适用分支（值存在也须被 / 覆盖）
      responseDepositForm: 'bank_guarantee',
      responseDepositBankInfo: '某银行某账号',
      responseDepositOtherForm: '应当被斜杠覆盖',
      responseDepositOtherRequirement: '',
      // type 已死字段（前端选择器已删）：即使存量草稿残留 'have'，空值仍应出 /
      responseDepositOtherRequirementType: 'have',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'collect',
      performanceDepositAmount: '50000',
      performanceDepositForm: 'bank_guarantee',
      performanceDepositOtherForm: '',
      evaluationMethod: '综合评分法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      businessRequirements: '',
      technicalRequirements: '',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
    };
    const plan = buildInternalBiddingReplacementPlan(baseAnswers);
    const by = (target: string) =>
      plan.find((item) => item.targetText === target)?.replacementText;
    expect(by('响应保证金6')).toBe('/');
    expect(by('响应保证金11')).toBe('/');
    expect(by('响应保证金12')).toBe('/');

    // 其他要求有值 → 原文透传
    const withRequirement = buildInternalBiddingReplacementPlan({
      ...baseAnswers,
      responseDepositOtherRequirement: '保证金须在到账后 3 个工作日内确认',
    });
    expect(
      withRequirement.find((item) => item.targetText === '响应保证金12')
        ?.replacementText,
    ).toBe('保证金须在到账后 3 个工作日内确认');
  });

  it('removes internal bidding comprehensive scoring table for lowest price evaluation', () => {
    const xml = `<w:body><w:p><w:r><w:t>六、 综合评分法评标标准</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>评分标准</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>第四章 采购需求</w:t></w:r></w:p></w:body>`;

    const result = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({
        projectName: '测试项目',
        coverDate: '2026-06-02',
        projectOverview: '项目概况内容',
        procurementContent: '采购内容',
        maxPrice: '1000元',
        qualificationRequirements: '特定资质要求',
        consortiumForm: '',
        consortiumFormType: 'reject',
        documentPrice: '0元',
        responseSubmissionTime: '2026-06-04',
        contactName: '张三',
        contactPhone: '13800000000',
        contactEmail: 'test@example.com',
        responseDepositType: 'none',
        responseDepositAmount: '',
        responseDepositForm: 'cash',
        responseDepositBankInfo: '',
        responseDepositOtherForm: '',
        responseDepositOtherRequirement: '',
        responseDepositOtherRequirementType: 'none',
        responseDepositNonRefundType: 'none',
        responseDepositNonRefundContent: '',
        performanceDepositType: 'none',
        performanceDepositAmount: '',
        performanceDepositForm: 'cash',
        performanceDepositOtherForm: '',
        evaluationMethod: '最低评标价法',
        contractSubcontracting: '',
        contractSubcontractingType: 'none',
        siteSurvey: '',
        siteSurveyType: 'none',
        copyCount: '1',
        businessRequirements: '商务要求',
        technicalRequirements: '技术要求',
        submissionRequirements: '',
        submissionRequirementsType: 'none',
        quotationLetterType: 'text',
        quotationLetter: '',
      }),
    );

    expect(result).not.toContain('六、 综合评分法评标标准');
    expect(result).not.toContain('评分标准');
    expect(result).toContain('第四章 采购需求');
  });

  it('keeps content before the comprehensive scoring table when deleting it', () => {
    const xml = `<w:body><w:p><w:r><w:t>第五章 评审办法前置内容</w:t></w:r></w:p><w:p><w:r><w:t>六、 综合评分法评标标准</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>评分标准</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>第四章 采购需求</w:t></w:r></w:p></w:body>`;

    const result = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({
        projectName: '测试项目',
        coverDate: '2026-06-02',
        projectOverview: '项目概况内容',
        procurementContent: '采购内容',
        maxPrice: '1000元',
        qualificationRequirements: '特定资质要求',
        consortiumForm: '',
        consortiumFormType: 'reject',
        documentPrice: '0元',
        responseSubmissionTime: '2026-06-04',
        contactName: '张三',
        contactPhone: '13800000000',
        contactEmail: 'test@example.com',
        responseDepositType: 'none',
        responseDepositAmount: '',
        responseDepositForm: 'cash',
        responseDepositBankInfo: '',
        responseDepositOtherForm: '',
        responseDepositOtherRequirement: '',
        responseDepositOtherRequirementType: 'none',
        responseDepositNonRefundType: 'none',
        responseDepositNonRefundContent: '',
        performanceDepositType: 'none',
        performanceDepositAmount: '',
        performanceDepositForm: 'cash',
        performanceDepositOtherForm: '',
        evaluationMethod: '最低评标价法',
        contractSubcontracting: '',
        contractSubcontractingType: 'none',
        siteSurvey: '',
        siteSurveyType: 'none',
        copyCount: '1',
        businessRequirements: '商务要求',
        technicalRequirements: '技术要求',
        submissionRequirements: '',
        submissionRequirementsType: 'none',
        quotationLetterType: 'text',
        quotationLetter: '',
      }),
    );

    expect(result).toContain('第五章 评审办法前置内容');
    expect(result).not.toContain('六、 综合评分法评标标准');
    expect(result).not.toContain('评分标准');
    expect(result).toContain('第四章 采购需求');
  });

  it('keeps the scoring heading paragraph structurally valid when it has paragraph properties', () => {
    const xml = `<w:body><w:p><w:r><w:t>第五章 评审办法前置内容</w:t></w:r></w:p><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>六、 综合评分法评标标准</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>评分标准</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>第四章 采购需求</w:t></w:r></w:p><w:p><w:r><w:t>第四章后续内容</w:t></w:r></w:p></w:body>`;

    const result = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({
        projectName: '测试项目',
        coverDate: '2026-06-02',
        projectOverview: '项目概况内容',
        procurementContent: '采购内容',
        maxPrice: '1000元',
        qualificationRequirements: '特定资质要求',
        consortiumForm: '',
        consortiumFormType: 'reject',
        documentPrice: '0元',
        responseSubmissionTime: '2026-06-04',
        contactName: '张三',
        contactPhone: '13800000000',
        contactEmail: 'test@example.com',
        responseDepositType: 'none',
        responseDepositAmount: '',
        responseDepositForm: 'cash',
        responseDepositBankInfo: '',
        responseDepositOtherForm: '',
        responseDepositOtherRequirement: '',
        responseDepositOtherRequirementType: 'none',
        responseDepositNonRefundType: 'none',
        responseDepositNonRefundContent: '',
        performanceDepositType: 'none',
        performanceDepositAmount: '',
        performanceDepositForm: 'cash',
        performanceDepositOtherForm: '',
        evaluationMethod: '最低评标价法',
        contractSubcontracting: '',
        contractSubcontractingType: 'none',
        siteSurvey: '',
        siteSurveyType: 'none',
        copyCount: '1',
        businessRequirements: '商务要求',
        technicalRequirements: '技术要求',
        submissionRequirements: '',
        submissionRequirementsType: 'none',
        quotationLetterType: 'text',
        quotationLetter: '',
      }),
    );

    expect(result).toContain('第五章 评审办法前置内容');
    expect(result).toContain('第四章 采购需求');
    expect(result).toContain('第四章后续内容');
    expect(result).not.toContain('<w:p><w:p>');
    expect(result).not.toContain('<w:p><w:pPr');
  });

  it('keeps internal bidding comprehensive scoring table for comprehensive evaluation', () => {
    const xml = `<w:body><w:p><w:r><w:t>六、 综合评分法评标标准</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>评分标准</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>第四章 采购需求</w:t></w:r></w:p></w:body>`;

    const result = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({
        projectName: '测试项目',
        coverDate: '2026-06-02',
        projectOverview: '项目概况内容',
        procurementContent: '采购内容',
        maxPrice: '1000元',
        qualificationRequirements: '特定资质要求',
        consortiumForm: '',
        consortiumFormType: 'reject',
        documentPrice: '0元',
        responseSubmissionTime: '2026-06-04',
        contactName: '张三',
        contactPhone: '13800000000',
        contactEmail: 'test@example.com',
        responseDepositType: 'none',
        responseDepositAmount: '',
        responseDepositForm: 'cash',
        responseDepositBankInfo: '',
        responseDepositOtherForm: '',
        responseDepositOtherRequirement: '',
        responseDepositOtherRequirementType: 'none',
        responseDepositNonRefundType: 'none',
        responseDepositNonRefundContent: '',
        performanceDepositType: 'none',
        performanceDepositAmount: '',
        performanceDepositForm: 'cash',
        performanceDepositOtherForm: '',
        evaluationMethod: '综合评分法',
        contractSubcontracting: '',
        contractSubcontractingType: 'none',
        siteSurvey: '',
        siteSurveyType: 'none',
        copyCount: '1',
        businessRequirements: '商务要求',
        technicalRequirements: '技术要求',
        submissionRequirements: '',
        submissionRequirementsType: 'none',
        quotationLetterType: 'text',
        quotationLetter: '',
      }),
    );

    expect(result).toContain('六、 综合评分法评标标准');
    expect(result).toContain('评分标准');
    expect(result).toContain('第四章 采购需求');
  });

  it('removes comprehensive scoring table when heading uses 评审标准 (JJ-01 C-class compatibility)', () => {
    const xml = `<w:body><w:p><w:r><w:t>六、</w:t></w:r><w:r><w:t>综合评分法评审标准</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>评分标准</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>第四章 采购需求</w:t></w:r></w:p></w:body>`;

    const result = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({
        projectName: '测试项目',
        coverDate: '2026-06-02',
        projectOverview: '项目概况内容',
        procurementContent: '采购内容',
        maxPrice: '1000元',
        qualificationRequirements: '特定资质要求',
        consortiumForm: '',
        consortiumFormType: 'reject',
        documentPrice: '0元',
        responseSubmissionTime: '2026-06-04',
        contactName: '张三',
        contactPhone: '13800000000',
        contactEmail: 'test@example.com',
        responseDepositType: 'none',
        responseDepositAmount: '',
        responseDepositForm: 'cash',
        responseDepositBankInfo: '',
        responseDepositOtherForm: '',
        responseDepositOtherRequirement: '',
        responseDepositOtherRequirementType: 'none',
        responseDepositNonRefundType: 'none',
        responseDepositNonRefundContent: '',
        performanceDepositType: 'none',
        performanceDepositAmount: '',
        performanceDepositForm: 'cash',
        performanceDepositOtherForm: '',
        evaluationMethod: '最低评标价法',
        contractSubcontracting: '',
        contractSubcontractingType: 'none',
        siteSurvey: '',
        siteSurveyType: 'none',
        copyCount: '1',
        businessRequirements: '商务要求',
        technicalRequirements: '技术要求',
        submissionRequirements: '',
        submissionRequirementsType: 'none',
        quotationLetterType: 'text',
        quotationLetter: '',
      }),
    );

    expect(result).not.toContain('综合评分法评审标准');
    expect(result).not.toContain('<w:tbl>');
    expect(result).toContain('第四章 采购需求');
  });

  it('real template: removes comprehensive scoring heading & table on 竞价采购文件模板 for lowest price evaluation', async () => {
    const projectRoot = path.resolve(__dirname, '..', '..');
    const tplPath = path.resolve(projectRoot, INTERNAL_BIDDING_TEMPLATE_FILE);
    const zip = await JSZip.loadAsync(fs.readFileSync(tplPath));
    const xml = await zip.file('word/document.xml')!.async('string');

    const baseAnswers: InternalBiddingAnswers = {
      projectName: '真实模板删表测试项目',
      coverDate: '2026-12',
      projectOverview: '项目概况内容',
      procurementContent: '采购内容',
      maxPrice: '100000元',
      qualificationRequirements: '特定资格要求',
      consortiumForm: '',
      consortiumFormType: 'reject',
      documentPrice: '0元',
      responseSubmissionTime: '2026-12-25',
      contactName: '张三',
      contactPhone: '13800000000',
      contactEmail: 'test@example.com',
      responseDepositType: 'none',
      responseDepositAmount: '',
      responseDepositForm: 'cash',
      responseDepositBankInfo: '',
      responseDepositOtherForm: '',
      responseDepositOtherRequirement: '',
      responseDepositOtherRequirementType: 'none',
      responseDepositNonRefundType: 'none',
      responseDepositNonRefundContent: '',
      performanceDepositType: 'none',
      performanceDepositAmount: '',
      performanceDepositForm: 'cash',
      performanceDepositOtherForm: '',
      evaluationMethod: '最低评标价法',
      contractSubcontracting: '',
      contractSubcontractingType: 'none',
      siteSurvey: '',
      siteSurveyType: 'none',
      copyCount: '1',
      businessRequirements: '商务要求',
      technicalRequirements: '技术要求',
      submissionRequirements: '',
      submissionRequirementsType: 'none',
      quotationLetterType: 'text',
      quotationLetter: '',
    };

    const origTables = (xml.match(/<w:tbl\b/g) ?? []).length;
    const lowestXml = renderTemplateXml(xml, buildInternalBiddingReplacementPlan(baseAnswers));
    const lowestText = lowestXml.replace(/<[^>]+>/g, '');
    const lowestTables = (lowestXml.match(/<w:tbl\b/g) ?? []).length;

    expect(lowestText).not.toMatch(/六、\s*综合评分法评[审标]标准/);
    expect(lowestTables).toBe(origTables - 1);
    expect(lowestText).toContain('第四章');

    const compXml = renderTemplateXml(
      xml,
      buildInternalBiddingReplacementPlan({ ...baseAnswers, evaluationMethod: '综合评分法' }),
    );
    const compText = compXml.replace(/<[^>]+>/g, '');
    expect(compText).toMatch(/六、\s*综合评分法评[审标]标准/);
    expect((compXml.match(/<w:tbl\b/g) ?? []).length).toBe(origTables);
  });

  it('generates Word table from table data', () => {
    const result = buildSingleSourceReplacementPlan({
      projectName: '测试项目',
      coverDate: '2026-05-22',
      supplierName: '供应商A',
      projectBudget: '100000',
      projectDuration: '30天',
      documentPrice: '0元',
      submissionAndNegotiationTime: '2026-05-25 10:00',
      contactName: '张三',
      contactEmail: 'test@example.com',
      contactPhone: '13800000000',
      serviceContent: '服务内容',
      procurementContent: '采购内容',
      procurementRequirements: '采购要求',
      quotationLetterType: 'table',
      quotationLetter: '',
      quotationLetterTable: {
        rows: 2,
        cols: 2,
        cells: [
          [
            { content: '设备名称', rowSpan: 1, colSpan: 1, align: 'center' },
            {
              content: 'VWP型振弦式渗压计',
              rowSpan: 1,
              colSpan: 1,
              align: 'center',
            },
          ],
          [
            { content: '规格型号', rowSpan: 1, colSpan: 1, align: 'left' },
            { content: 'VWP-3型', rowSpan: 1, colSpan: 1, align: 'left' },
          ],
        ],
      },
    });

    const quotationReplacement = result.find((r) => r.targetText === '报价表');
    expect(quotationReplacement?.isTable).toBe(true);
    expect(quotationReplacement?.tableXml).toContain('<w:tbl>');
    expect(quotationReplacement?.tableXml).toContain('设备名称');
    expect(quotationReplacement?.tableXml).toContain('VWP型振弦式渗压计');
  });
});

describe('导出文件命名（系统导出版+分钟级时间，2026-11-12）', () => {
  it('dateSuffix 覆盖日期槽位，tag 拼入类型之后', () => {
    expect(
      buildStandardFileName({
        code: 'SWHI-TP-2026111201',
        name: '便携式钻机采购',
        docType: '谈判采购文件',
        tag: '系统导出版',
        dateSuffix: '202611121530',
      }),
    ).toBe('SWHI-TP-2026111201-便携式钻机采购-谈判采购文件-系统导出版-202611121530.docx');
  });

  // 文件类型名按术语基线第 3.3 节（2026-12-16 终审）：邀请招标→「邀请招标文件」、谈判→「谈判采购文件」；
  // 其余四种不变。新名字仍命中 isTenderMainFile 的「招标文件／采购文件」。
  it('resolveDownloadFileName：邀请招标出「邀请招标文件」、谈判出「谈判采购文件」，旧名不得残留', () => {
    const svc = new TenderWriteService({} as any, {} as any, {} as any);
    const resolve = (documentType: string) =>
      (svc as any).resolveDownloadFileName(documentType, '便携式钻机采购', 'SWHI-TP-2026111201') as string;

    const invited = resolve('INVITED_BIDDING');
    expect(invited).toContain('-邀请招标文件-系统导出版-');
    expect(invited).not.toContain('邀请招标采购文件');

    const negotiation = resolve('COMPETITIVE_NEGOTIATION');
    expect(negotiation).toContain('-谈判采购文件-系统导出版-');
    expect(negotiation).not.toContain('-谈判文件-');

    expect(resolve('PUBLIC_BIDDING')).toContain('-招标文件-系统导出版-');
    expect(resolve('INQUIRY_PURCHASE')).toContain('-询比采购文件-系统导出版-');
    expect(resolve('INTERNAL_BIDDING')).toContain('-竞价采购文件-系统导出版-');
    expect(resolve('SINGLE_SOURCE')).toContain('-直接采购文件-系统导出版-');
  });

  it('beijingMinuteStamp 输出北京时间分钟级 YYYYMMDDHHmm（UTC 输入 +8h）', () => {
    expect(beijingMinuteStamp(new Date('2026-11-12T07:30:59Z'))).toBe('202611121530');
  });
});

describe('封面项目编号（2026-11-12 用户裁定：项目名称下方裸编号，无标签）', () => {
  const TEMPLATES = [
    ['谈判', COMPETITIVE_NEGOTIATION_TEMPLATE_FILE],
    ['直接采购', SINGLE_SOURCE_TEMPLATE_FILE],
    ['询比', INQUIRY_PURCHASE_TEMPLATE_FILE],
    ['竞价', INTERNAL_BIDDING_TEMPLATE_FILE],
    ['邀请招标', INVITED_BIDDING_TEMPLATE_FILE],
  ] as const;

  it.each(TEMPLATES)('%s 模板封面含 {{项目编号}}，位于 {{项目名称}} 之后、采购人行之前', async (_label, file) => {
    const buf = fs.readFileSync(path.resolve(__dirname, '..', '..', file));
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    const text = xml.replace(/<[^>]+>/g, '');
    const iName = text.indexOf('{{项目名称}}');
    const iCode = text.indexOf('{{项目编号}}');
    const iOwner = text.indexOf('{{采购人名称}}');
    expect(iName).toBeGreaterThanOrEqual(0);
    expect(iCode).toBeGreaterThan(iName);
    expect(iCode).toBeLessThan(iOwner);
    expect(text).not.toContain('项目编号：'); // 无标签裁定
  });

  it('buildCoverProjectCodeReplacements：有编号填值、无编号空串防红残留', () => {
    expect(buildCoverProjectCodeReplacements('SWHI-TP-2026111201')).toEqual([
      { targetText: '项目编号', replacementText: 'SWHI-TP-2026111201', highlight: false },
    ]);
    expect(buildCoverProjectCodeReplacements(undefined)).toEqual([
      { targetText: '项目编号', replacementText: '', highlight: false },
    ]);
    expect(buildCoverProjectCodeReplacements('  ')).toEqual([
      { targetText: '项目编号', replacementText: '', highlight: false },
    ]);
  });
});

/** 采购文件时间／地点两行的未填提示按方式出词（2026-12-16，协调订正）：
 *  谈判、询比、竞价模板的时间行已改「开启时间：{{开标时间}}」，直接采购改「商谈时间：」，
 *  招标两份仍是「开标时间／开标地点」——占位符名一律不动，只有「请填写××」随节名。
 *  注意：各计划开头的 applyTimeFallbacks 会把空时间兜底成具体日期（今天+8 工作日 14:00），
 *  所以正常导出永远走不到「请填写开标/开启/商谈时间」——这段提示是防御分支（兜底值被下游
 *  清掉、或直调计划时才出现）。因此 label 本身用读源码守，填值路径用真实模板渲染守。 */
describe('采购文件时间／地点行未填提示按方式出词', () => {
  const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
  const TEMPLATE_SRC = path.resolve(__dirname, 'tender-write.template.ts'); // 与本 spec 同目录
  const xmlText = (xml: string) => xml.replace(/<[^>]+>/g, '');
  async function loadTemplateXml(file: string): Promise<string> {
    const buf = fs.readFileSync(path.resolve(PROJECT_ROOT, file));
    const zip = await JSZip.loadAsync(buf);
    return zip.file('word/document.xml')!.async('string');
  }
  const hit = (plan: Array<{ targetText: string }>, target: string) =>
    plan.find((r) => r.targetText === target) as { targetText: string; replacementText: string; highlight: boolean } | undefined;

  it('读源码：四处 buildReplacement 的 label 随各自模板节名（开标时间→开启时间／商谈时间；开标地点→开启地点／商谈地点）', () => {
    const src = stripComments(fs.readFileSync(TEMPLATE_SRC, 'utf8'));
    const fn = (name: string) => {
      const s = src.indexOf(`export function ${name}(`);
      expect(s).toBeGreaterThanOrEqual(0);
      // 止于下一个顶层声明（export function / function / const）
      const rest = src.slice(s + 1);
      const m = rest.search(/\n(?:export function |function |const )[A-Za-z_]/);
      return m >= 0 ? src.slice(s, s + 1 + m) : src.slice(s);
    };
    // 谈判／询比：各自计划里写死「开启时间」「开启地点」
    for (const name of ['buildCompetitiveNegotiationReplacementPlan', 'buildInquiryPurchaseReplacementPlan']) {
      const body = fn(name);
      expect(body).toContain("...buildReplacement('开启时间',");
      expect(body).toContain("...buildReplacement('开启地点',");
      expect(body).not.toContain("...buildReplacement('开标时间',");
      expect(body).not.toContain("...buildReplacement('开标地点',");
    }
    // 直接采购：写死「商谈时间」「商谈地点」
    const direct = fn('buildSingleSourceReplacementPlan');
    expect(direct).toContain("'商谈时间',");
    expect(direct).toContain("...buildReplacement('商谈地点',");
    expect(direct).not.toContain("...buildReplacement('开标时间',");
    expect(direct).not.toContain("...buildReplacement('开标地点',");
    // 竞价／招标共用：经 opts.tenderType 取词，仅 INTERNAL_BIDDING 走「开启」
    const shared = fn('buildInternalBiddingReplacementPlan');
    expect(shared).toContain("const isOpening = opts.tenderType === 'INTERNAL_BIDDING';");
    expect(shared).toContain("const openTimeLabel = isOpening ? '开启时间' : '开标时间';");
    expect(shared).toContain("const openPlaceLabel = isOpening ? '开启地点' : '开标地点';");
    expect(shared).toContain('...buildReplacement(openTimeLabel,');
    expect(shared).toContain('...buildReplacement(openPlaceLabel,');
    expect(shared).not.toContain("...buildReplacement('开标时间',");
  });

  it('直调计划：时间空值被兜底成具体日期（highlight 关），不再是「请填写」——兜底先于提示', () => {
    const neg = buildCompetitiveNegotiationReplacementPlan({ projectName: 'x', responseDeadline: '', bidOpeningPlace: '' } as any);
    expect(hit(neg, '开标时间')).toMatchObject({ highlight: false });
    expect(hit(neg, '开标时间')!.replacementText).toMatch(/^\d{4}年\d{2}月\d{2}日\d{2}:\d{2}$/);
    // 地点 allowEmpty：空串出空串
    expect(hit(neg, '开标地点')).toMatchObject({ replacementText: '', highlight: false });
  });

  // 真实模板渲染按模板拆成轻用例（2026-12-16 校验修复）：一份采购文件模板 1.5～2 MB，解压 + 渲染
  // 空载约 2 秒/份；原先一条用例连渲三份，机器负载一高就冲破 jest 默认 20 秒超时（干净检出上跑
  // verify-ci-local 实录）。每条只渲一份，并显式给 120 秒——慢机器上稳过，不靠默认值。
  const REAL_TEMPLATE_TIMEOUT_MS = 120_000;
  const filled = { projectName: 'x', responseSubmissionTime: '2026年12月20日9时30分', bidOpeningPlace: '1号开标室' } as any;

  it('真实模板渲染：询比填值后落「开启时间：」，地点行仍是「地　　点：」', async () => {
    const inquiryXml = await loadTemplateXml(INQUIRY_PURCHASE_TEMPLATE_FILE);
    const inquiryText = xmlText(renderTemplateXml(inquiryXml, buildInquiryPurchaseReplacementPlan(filled)));
    expect(inquiryText).toContain('开启时间：2026年12月20日9时30分。');
    expect(inquiryText).toContain('地        点：1号开标室。');
    expect(inquiryText).not.toContain('开标时间：');
  }, REAL_TEMPLATE_TIMEOUT_MS);

  it('真实模板渲染：竞价填值后落「开启时间：」，不出「开标时间：」', async () => {
    const internalXml = await loadTemplateXml(INTERNAL_BIDDING_TEMPLATE_FILE);
    const internalText = xmlText(renderTemplateXml(internalXml, buildInternalBiddingReplacementPlan(filled, { tenderType: 'INTERNAL_BIDDING' })));
    expect(internalText).toContain('开启时间：2026年12月20日9时30分。');
    expect(internalText).not.toContain('开标时间：');
  }, REAL_TEMPLATE_TIMEOUT_MS);

  it('真实模板渲染：邀请招标填值后仍「开标时间：」，不出「开启时间：」', async () => {
    const invitedXml = await loadTemplateXml(INVITED_BIDDING_TEMPLATE_FILE);
    const invitedText = xmlText(renderTemplateXml(invitedXml, buildInternalBiddingReplacementPlan(filled, { tenderType: 'INVITED_BIDDING' })));
    expect(invitedText).toContain('开标时间：2026年12月20日9时30分。');
    expect(invitedText).not.toContain('开启时间：');
  }, REAL_TEMPLATE_TIMEOUT_MS);

  it('真实模板渲染：直接采购填值后落「商谈时间：」「递交和商谈地点：」，前附表两格同词', async () => {
    const directXml = await loadTemplateXml(SINGLE_SOURCE_TEMPLATE_FILE);
    const directText = xmlText(
      renderTemplateXml(
        directXml,
        buildSingleSourceReplacementPlan({ projectName: 'x', submissionAndNegotiationTime: '2026年12月20日9时30分', bidOpeningPlace: '3号商谈室' } as any),
      ),
    );
    expect(directText).toContain('1．商谈时间：2026年12月20日9时30分。');
    expect(directText).toContain('2．递交和商谈地点： 3号商谈室。');
    expect(directText).toContain('商谈时间2026年12月20日9时30分');
    expect(directText).not.toContain('开标时间');
    expect(directText).not.toContain('递交截止及商谈时间');
  }, REAL_TEMPLATE_TIMEOUT_MS);
});
