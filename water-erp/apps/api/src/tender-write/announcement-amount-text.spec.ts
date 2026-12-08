import { readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  buildInvitedBiddingAnnouncementPlan,
  buildSingleSourceAnnouncementPlan,
  buildWinningBidAnnouncementPlan,
  renderTemplateXml,
  COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE,
  SINGLE_SOURCE_ANNOUNCEMENT_TEMPLATE_FILE,
  WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE,
} from './tender-write.template';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
async function loadTemplateXml(file: string): Promise<string> {
  const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
  const zip = await JSZip.loadAsync(buf);
  return zip.file('word/document.xml')!.async('string');
}

/** 提取 docx XML 的可见文本（run 文本顺序拼接，与既有 spec 的取文口径一致） */
function xmlText(xml: string): string {
  return (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? [])
    .map((t) => t.replace(/<w:t[^>]*>/, '').replace(/<\/w:t>/, ''))
    .join('');
}

/** 金额文字模式（2026-12-02 用户裁定）：公告金额字段支持填文字（如「详见采购文件」）——
 *  预览与导出双端整句直显「最高限价：原文」，不再套「人民币大写整（¥小写）（含税价）」句式。
 *  本 spec 用真实公告模板渲染验证：①计划分支给整段替换项；②渲染后句式外文字（人民币/整（¥/
 *  ）（含税价））不残留；③段落属性与占位符字体（仿宋）保留；④数字模式回归不变。 */
describe('公告金额文字模式 — 计划分支', () => {
  it('采购公告族：小写为文字 → 单条 replaceWholeParagraph 整句「2、最高限价：原文。」', () => {
    const plan = buildInvitedBiddingAnnouncementPlan({
      projectName: '钻机采购',
      maxPriceChinese: '',
      maxPriceNumeric: '详见采购文件',
    } as any);
    const amountEntries = plan.filter((r) => r.targetText.startsWith('最高限价'));
    expect(amountEntries).toHaveLength(1);
    expect(amountEntries[0]).toMatchObject({
      targetText: '最高限价1',
      replacementText: '2、最高限价：详见采购文件。',
      replaceWholeParagraph: true,
    });
  });

  it('直接采购：小写为文字 → 「拟采购货物预算金额：原文。」', () => {
    const plan = buildSingleSourceAnnouncementPlan({
      projectName: '钻机采购',
      maxPriceChinese: '',
      maxPriceNumeric: '面议',
    } as any);
    const amountEntries = plan.filter((r) => r.targetText.startsWith('最高限价'));
    expect(amountEntries).toHaveLength(1);
    expect(amountEntries[0].replacementText).toBe('拟采购货物预算金额：面议。');
    expect(amountEntries[0].replaceWholeParagraph).toBe(true);
  });

  it('中标公告：限价文字 → 「最高限价原文。」；第一名报价文字 → 中标金额整句直显', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      maxPrice: '详见磋商文件',
      bidder1Name: '某供应商',
      bidder1Price: '按合同约定',
    } as any);
    const limit = plan.find((r) => r.targetText === '最高限价1')!;
    expect(limit.replacementText).toBe('最高限价：详见磋商文件。'); // 2026-12-08 补冒号
    expect(limit.replaceWholeParagraph).toBe(true);
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replacementText).toBe('钻机采购的中标单位为某供应商，中标金额为按合同约定。');
    expect(award.replaceWholeParagraph).toBe(true);
    // 文字模式下不再出现占位符式的第二条（小写）——整段已并一句
    expect(plan.find((r) => r.targetText === '最高限价2')).toBeUndefined();
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeUndefined();
  });

  it('数字模式回归：大小写两条占位符替换维持原样', () => {
    const plan = buildInvitedBiddingAnnouncementPlan({
      projectName: '钻机采购',
      maxPriceChinese: '捌拾柒万叁仟元',
      maxPriceNumeric: '873000',
    } as any);
    expect(plan.find((r) => r.targetText === '最高限价1')!.replacementText).toBe('捌拾柒万叁仟元');
    expect(plan.find((r) => r.targetText === '最高限价2')!.replacementText).toBe('873000');
    expect(plan.find((r) => r.targetText === '最高限价1')!.replaceWholeParagraph).toBeUndefined();
  });
});

describe('公告金额文字模式 — 真实模板渲染', () => {
  it('谈判采购公告：文字模式整段直显，句式外文字不残留、段落格式保留', async () => {
    const xml = await loadTemplateXml(COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildInvitedBiddingAnnouncementPlan({
        projectName: '钻机采购',
        maxPriceChinese: '',
        maxPriceNumeric: '详见采购文件',
      } as any),
    );
    const text = xmlText(rendered);
    expect(text).toContain('2、最高限价：详见采购文件。');
    expect(text).not.toContain('（含税价）');
    expect(text).not.toContain('人民币{{');
    // 段落属性（首行缩进）与占位符字体（仿宋）随整段重建保留
    const pIdx = rendered.indexOf('2、最高限价：详见采购文件。');
    const pStart = rendered.lastIndexOf('<w:p ', pIdx);
    const paragraph = rendered.slice(pStart, rendered.indexOf('</w:p>', pIdx) + 6);
    expect(paragraph).toContain('<w:ind ');
    expect(paragraph).toContain('w:eastAsia="仿宋"');
  });

  it('直接采购公告：文字模式「拟采购货物预算金额：面议。」', async () => {
    const xml = await loadTemplateXml(SINGLE_SOURCE_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildSingleSourceAnnouncementPlan({
        projectName: '钻机采购',
        maxPriceChinese: '',
        maxPriceNumeric: '面议',
      } as any),
    );
    const text = xmlText(rendered);
    expect(text).toContain('拟采购货物预算金额：面议。');
    expect(text).not.toContain('（含税价）');
  });

  it('中标公告：限价与中标金额双文字模式整句直显', async () => {
    const xml = await loadTemplateXml(WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildWinningBidAnnouncementPlan({
        projectName: '钻机采购',
        maxPrice: '详见磋商文件',
        bidder1Name: '某供应商',
        bidder1Price: '按合同约定',
      } as any),
    );
    const text = xmlText(rendered);
    expect(text).toContain('最高限价：详见磋商文件。'); // 2026-12-08 补冒号
    expect(text).toContain('钻机采购的中标单位为某供应商，中标金额为按合同约定。');
    expect(text).not.toContain('（含税价）');
  });

  it('数字模式回归：谈判公告渲染出完整大写句式', async () => {
    const xml = await loadTemplateXml(COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildInvitedBiddingAnnouncementPlan({
        projectName: '钻机采购',
        maxPriceChinese: '捌拾柒万叁仟元',
        maxPriceNumeric: '873000',
      } as any),
    );
    expect(xmlText(rendered)).toContain('2、最高限价：人民币捌拾柒万叁仟元整（¥873000）（含税价）。');
  });
});

/** 折扣比例模式（2026-12-08 用户裁定）：第五点公示列二选一——表头换「折扣比例」，
 *  第六点改「中标折扣为×××。」直出（折扣值形如 13%、1%，不做大写包裹，优先于金额
 *  文字模式判定）；报价模式（默认/存量）零变化。 */
describe('中标公告折扣比例模式 — 计划与渲染', () => {
  it('折扣模式：表头替换 + 第六点整句「中标折扣为13%。」+ 不出小写第二条', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidderPriceMode: 'discount',
      bidder1Name: '某供应商',
      bidder1Price: '13%',
    } as any);
    const header = plan.find((r) => r.targetText === '投标人报价（元）')!;
    expect(header.replacementText).toBe('折扣比例');
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replacementText).toBe('钻机采购的中标单位为某供应商，中标折扣为13%。');
    expect(award.replaceWholeParagraph).toBe(true);
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeUndefined();
  });

  it('折扣模式渲染真实模板：表头显示「折扣比例」，第六点无大写包裹/无（含税价）残留', async () => {
    const xml = await loadTemplateXml(WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildWinningBidAnnouncementPlan({
        projectName: '钻机采购',
        bidderPriceMode: 'discount',
        bidder1Name: '某供应商',
        bidder1Price: '1%',
      } as any),
    );
    const text = xmlText(rendered);
    expect(text).toContain('折扣比例');
    expect(text).not.toContain('投标人报价（元）');
    expect(text).toContain('钻机采购的中标单位为某供应商，中标折扣为1%。');
  });

  it('报价模式回归：无表头替换项，第六点维持大小写两条占位符路径', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidder1Name: '某供应商',
      bidder1Price: '873000',
    } as any);
    expect(plan.find((r) => r.targetText === '投标人报价（元）')).toBeUndefined();
    expect(plan.find((r) => r.targetText === '中标金额1')!.replacementText).toContain('捌拾柒万叁仟');
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeDefined();
  });
});

/** 多家中标（2026-12-08 用户裁定，spec 2026-12-08-multi-winner-design）：第六点以中标行
 *  集合（bidderNWinner 勾选，无勾选回退第一名）生成列举句——各家金额/折扣；单家句式不变。 */
describe('中标公告多家中标 — 第六点列举句', () => {
  it('两家勾选中标（数值金额）：整段替换为「中标单位为甲、乙，中标金额分别为…（含税价）。」', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidder1Name: '甲公司', bidder1Price: '873000', bidder1Winner: '1',
      bidder2Name: '乙公司', bidder2Price: '921000', bidder2Winner: '1',
      bidder3Name: '丙公司', bidder3Price: '950000',
    } as any);
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replaceWholeParagraph).toBe(true);
    expect(award.replacementText).toBe(
      '钻机采购的中标单位为甲公司、乙公司，中标金额分别为人民币捌拾柒万叁仟元（¥873000）、人民币玖拾贰万壹仟元（¥921000）（含税价）。',
    );
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeUndefined();
  });

  it('多家折扣模式：各家折扣直出、不做大写包裹', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidderPriceMode: 'discount',
      bidder1Name: '甲公司', bidder1Price: '13%', bidder1Winner: '1',
      bidder2Name: '乙公司', bidder2Price: '1%', bidder2Winner: '1',
    } as any);
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replacementText).toBe('钻机采购的中标单位为甲公司、乙公司，中标折扣分别为13%、1%。');
  });

  it('无勾选回退第一名：单家句式与存量完全一致（大小写两条占位符路径）', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidder1Name: '甲公司', bidder1Price: '873000',
      bidder2Name: '乙公司', bidder2Price: '921000',
    } as any);
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeDefined();
    expect(plan.find((r) => r.targetText === '中标金额1')!.replacementText).toContain('捌拾柒万叁仟');
  });

  it('多家渲染真实模板：列举句整段落位、单家句式外文字不残留', async () => {
    const xml = await loadTemplateXml(WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidder1Name: '甲公司', bidder1Price: '873000', bidder1Winner: '1',
      bidder2Name: '乙公司', bidder2Price: '921000', bidder2Winner: '1',
    } as any));
    const text = xmlText(rendered);
    expect(text).toContain('钻机采购的中标单位为甲公司、乙公司，中标金额分别为人民币捌拾柒万叁仟元（¥873000）、人民币玖拾贰万壹仟元（¥921000）（含税价）。');
    expect(text).not.toContain('{{中标金额');
  });
});
