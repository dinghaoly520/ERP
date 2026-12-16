import { readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  PUBLIC_BIDDING_TEMPLATE_FILE,
  PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE,
  INVITED_BIDDING_TEMPLATE_FILE,
  buildInternalBiddingReplacementPlan,
  buildInvitedBiddingAnnouncementPlan,
  buildCoverProjectCodeReplacements,
  renderTemplateXml,
} from './tender-write.template';
import { buildTenantPlaceholderReplacements } from './tenant-tokens';
import { extractAnnouncementContentHtml } from './announcement-content-html.util';
import type { InternalBiddingAnswers } from './tender-write.types';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** 公开招标两模板（2026-11-20）：克隆自邀请招标版、招标人口吻；占位符集合与邀请招标
 *  完全一致（替换计划引擎零改动复用）——本 spec 锁三件事：占位符全覆盖、口吻改写、
 *  服务分发（PUBLIC_BIDDING 采购公告走公开招标公告模板）。 */

async function loadTemplateXml(file: string): Promise<string> {
  const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
  const zip = await JSZip.loadAsync(buf);
  return zip.file('word/document.xml')!.async('string');
}

/** 剥标签取全文后提取 {{...}}（占位符经 mergeSplitPlaceholders 后均单 run，剥标签足够） */
function extractPlaceholders(xml: string): string[] {
  const text = xml.replace(/<[^>]+>/g, '');
  return [...text.matchAll(/\{\{[^}]{1,60}\}\}/g)].map((m) => m[0]);
}

function templateText(xml: string): string {
  return xml.replace(/<[^>]+>/g, '');
}

/** 邀请招标同款问卷满填夹具（buildInternalBiddingReplacementPlan 消费） */
function internalFixture(): InternalBiddingAnswers {
  return {
    projectName: '公开招标测试项目',
    coverDate: '2026-11',
    projectOverview: '项目概况内容',
    procurementContent: '招标内容',
    maxPrice: '1000元',
    qualificationRequirements: '特定资质要求',
    consortiumForm: '',
    consortiumFormType: 'reject',
    documentPrice: '0元',
    responseSubmissionTime: '2026-11-25',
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
    // 2026-11-24 用户裁定：邀请/公开招标评标方法固定综合评分法、评分标准必填——导出闸门要求有效行
    scoringItems: [
      { id: 'r1', factor: '价格', score: '30', criteria: '报价得分=（评标基准价/评审报价）×30', note: '/' },
      { id: 'r2', factor: '技术', score: '70', criteria: '完全响应得满分', note: '/' },
    ],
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
  } as InternalBiddingAnswers;
}

function announcementFixture(): Record<string, string> {
  return {
    projectName: '公开招标公告测试项目',
    projectOverview: '招标内容概述',
    maxPriceChinese: '壹万元',
    maxPriceNumeric: '10000',
    registrationMethod: '在供应商门户注册后报名',
    // 2026-11-20 模板适配三字段（法定口吻模板替「报名方式及条件」）
    qualificationReviewMethod: '资格后审',
    qualificationConditions: '1.持有有效营业执照或事业单位法人证书；',
    documentAcquisition: '访问供应商门户在招标公告公示期间下载招标文件。',
    announcementStart: '2026年11月20日',
    announcementEnd: '2026年11月27日',
    bidOpeningTime: '2026年12月10日',
    openingLocation: '开标室',
    contactName: '张三',
    contactPhone: '13800000000',
    contactEmail: 'test@example.com',
    signatureDate: '2026年11月20日',
  };
}

describe('公开招标模板（克隆邀请招标·招标人口吻）', () => {
  it('文件模板：邀请招标替换计划+租户替换+封面编号后零占位符残留', async () => {
    const xml = await loadTemplateXml(PUBLIC_BIDDING_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, [
      ...buildInternalBiddingReplacementPlan(internalFixture()),
      ...buildTenantPlaceholderReplacements('四川水发建设有限公司', {
        department: '监督部',
        address: '成都市',
        contact: '李四',
        phone: '13900000000',
      }),
      ...buildCoverProjectCodeReplacements('SW-GK-2026112001'),
    ]);
    expect(extractPlaceholders(rendered)).toEqual([]);
  });

  it('公告模板：邀请招标公告替换计划+租户替换后零占位符残留', async () => {
    const xml = await loadTemplateXml(PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, [
      ...buildInvitedBiddingAnnouncementPlan(announcementFixture()),
      ...buildTenantPlaceholderReplacements('四川水发建设有限公司', {
        department: '监督部',
        address: '成都市',
        contact: '李四',
        phone: '13900000000',
      }),
    ]);
    expect(extractPlaceholders(rendered)).toEqual([]);
  });

  // 2026-11-26 生产实录（SWHI-GK-2026112002）：资格条件层级值 609 字（末行含 ☐接受/☑不接受）
  // 发布正文只剩首行——wrapCheckboxCharsInSymbolFont 旧实现只取 run 首个 <w:t> 重建，
  // 层级替换产生的 <w:t>…</w:t><w:br/><w:t>… 多段结构中首个之后的全部内容被丢弃。
  it('层级文本含 ☐/☑：复选框字体包装不丢首个 <w:t> 之后内容（mammoth 全链断言）', async () => {
    const draft = {
      ...announcementFixture(),
      qualificationConditions: [
        '1.投标人基本资格要求：',
        '1.1 提供有效营业执照或事业单位法人证书；',
        '1.2 未被列入严重违法失信名单；',
        '2.本项目特定资格要求：',
        '2.1 投标人须是具有服装生产和供货能力的制造商；',
        '3.其他：本项目☐接受/☑不接受联合体形式参加投标。',
      ].join('\n'),
    };
    const xml = await loadTemplateXml(PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, buildInvitedBiddingAnnouncementPlan(draft));

    // XML 层：各层级行都在，☐/☑ 已套符号字体
    const text = templateText(rendered);
    expect(text).toContain('1.1 提供有效营业执照');
    expect(text).toContain('1.2 未被列入严重违法失信名单');
    expect(text).toContain('2.1 投标人须是具有服装生产');
    expect(text).toContain('不接受联合体形式参加投标');
    expect(rendered).toContain('Segoe UI Symbol');

    // 提取层（发布正文同链路）：mammoth 提取 HTML 各行齐全
    const srcBuf = readFileSync(path.resolve(PROJECT_ROOT, PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE));
    const zip = await JSZip.loadAsync(srcBuf);
    zip.file('word/document.xml', rendered);
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const html = await extractAnnouncementContentHtml(buffer);
    expect(html).toContain('1.1 提供有效营业执照或事业单位法人证书');
    expect(html).toContain('2.1 投标人须是具有服装生产和供货能力的制造商');
    expect(html).toContain('不接受联合体形式参加投标');
  });

  it('招标人口吻：公告模板已改写（招标公告/公开招标方式/招标人），无邀请招标与采购人残留', async () => {
    const text = templateText(await loadTemplateXml(PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE));
    expect(text).toContain('招标公告');
    expect(text).toContain('采用公开招标方式对');
    expect(text).toContain('进行招标，现公告如下');
    expect(text).toContain('招 标 人');
    expect(text).not.toContain('邀请招标');
    expect(text).not.toMatch(/采\s*购\s*人(?!名称)/);
  });

  it('文件模板口吻：封面「招标文件」、第一章「招标公告」、免责声明公开招标口径', async () => {
    const text = templateText(await loadTemplateXml(PUBLIC_BIDDING_TEMPLATE_FILE));
    expect(text).toContain('招标文件{{采购人名称}}');
    expect(text).toContain('第一章  招标公告');
    expect(text).toContain('采用公开招标方式进行招标');
    expect(text).toContain('本公开招标系招标人基于内部制度开展的采购活动，不属于《中华人民共和国招标投标法》规定的依法必须进行招标的项目');
    expect(text).not.toContain('并非《招标投标法》层面的');
    expect(text).not.toContain('邀请招标');
  });

  // 15.2 密封性检查的处理（2026-12-16 终审）：密封不符合要求的法定处理是招标人拒收
  // （招标投标法实施条例第三十六条），否决投标是评标委员会在评标环节的动作——两份招标文件同句同改
  it.each([
    ['邀请招标', INVITED_BIDDING_TEMPLATE_FILE],
    ['公开招标', PUBLIC_BIDDING_TEMPLATE_FILE],
  ])('%s文件模板 15.2：密封不符合招标文件要求的招标人予以拒收，不再写「按否决投标处理」', async (_label, file) => {
    const text = templateText(await loadTemplateXml(file as string));
    expect(text).toContain('15.2 投标文件密封性检查。由投标人之间交替检查投标文件的密封性。');
    expect(text).toContain('检查合格的，相关人员在《文件密封情况检查表》上签字确认，密封不符合招标文件要求的，招标人予以拒收。');
    expect(text).not.toContain('按否决投标处理');
    expect(text).not.toContain('检查不合格');
  });

  it('服务分发：PUBLIC_BIDDING 采购公告导出走公开招标公告模板（不被 INVITED_NO_PROCUREMENT_NOTICE 拦）', async () => {
    const { TenderWriteService } = await import('./tender-write.service');
    const svc = new TenderWriteService(
      {} as never,
      {} as never,
      { user: { findUnique: async () => null } } as never,
    );
    const r = await svc.exportAnnouncement({
      tenderType: 'PUBLIC_BIDDING',
      category: 'procurement_document',
      draft: announcementFixture(),
      projectCode: 'SW-GK-2026112001',
    } as never);
    expect(r.fileName).toContain('招标公告');
    const text = templateText(
      (await JSZip.loadAsync(r.buffer).then((z) => z.file('word/document.xml')!.async('string'))),
    );
    expect(text).toContain('采用公开招标方式对');
    expect(extractPlaceholders(text)).toEqual([]);
  });

  it('服务分发：PUBLIC_BIDDING 文件导出走公开招标文件模板、名称「招标文件」', async () => {
    const { TenderWriteService } = await import('./tender-write.service');
    const svc = new TenderWriteService(
      {} as never,
      {} as never,
      { user: { findUnique: async () => null } } as never,
    );
    const r = await svc.exportDocument({
      documentType: 'PUBLIC_BIDDING',
      answers: internalFixture() as unknown as Record<string, unknown>,
      projectCode: 'SW-GK-2026112001',
    } as never);
    expect(r.fileName).toContain('招标文件');
    expect(extractPlaceholders(
      templateText(await JSZip.loadAsync(r.buffer).then((z) => z.file('word/document.xml')!.async('string'))),
    )).toEqual([]);
  });
});
