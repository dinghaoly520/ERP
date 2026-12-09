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

/** 中标公告候选行 >3 家（2026-12-08 生产实录：投标单位加到 8 家发布后只有 3 家）：
 *  模板五点表格固定 3 行，>3 家由 adjustWinningBidTableRows 克隆第三行注入——但模板占位符
 *  被拆成多个 run（{{、投标单位3、}} 各自独立），扩行在合并前的原始 XML 上 indexOf 完整
 *  占位符永远找不到、静默跳过（该机制上线以来从未生效）。修复：扩行前先 mergeSplitPlaceholders。 */
describe('中标公告多候选行（>3 家）扩行', () => {
  const loadRaw = async () => {
    const zip = await JSZip.loadAsync(readFileSync(path.resolve(PROJECT_ROOT, WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE)));
    return zip.file('word/document.xml')!.async('string');
  };

  it('修复回归：8 家 → 第五点表格 8 行全渲染（第四~第八名在文、无占位符残留）', async () => {
    const { TenderWriteService } = await import('./tender-write.service');
    const { mergeSplitPlaceholders } = await import('./tender-write.template');
    const draft: Record<string, string> = { projectName: '钻机采购' };
    for (let i = 1; i <= 8; i++) {
      draft[`bidder${i}Name`] = `供应商${i}号`;
      draft[`bidder${i}Price`] = String(1000 * i);
    }
    const svc: any = Object.create(TenderWriteService.prototype);
    // 修复后的调用序：先合并拆分占位符，再扩行（与 tender-write.service 同序）
    const adjusted = svc.adjustWinningBidTableRows(await loadRaw().then((x) => mergeSplitPlaceholders(x)), draft);
    const text = xmlText(renderTemplateXml(adjusted, buildWinningBidAnnouncementPlan(draft as any)));
    for (let i = 1; i <= 8; i++) {
      expect(text).toContain(`供应商${i}号`);
      expect(text).not.toContain(`{{投标单位${i}}}`);
    }
    expect(text).toContain('第四名');
    expect(text).toContain('第八名');
    // 结构完整性（2026-12-08 打不开实录）：克隆行曾因 '</w:tr>'+6 截断成残缺开标签——
    // 文本断言拦不住（w:t 提取不受标签残缺影响），必须查标签配平
    expect((adjusted.match(/<w:tr[ >]/g) || []).length).toBe((adjusted.match(/<\/w:tr>/g) || []).length);
    expect((adjusted.match(/<w:tc>/g) || []).length).toBe((adjusted.match(/<\/w:tc>/g) || []).length);
  });

  it('拆分占位符形态钉死：原始模板 XML 无完整 {{投标单位3}}（回归闸——若模板被重新制作为整 run，此断言可更新）', async () => {
    const raw = await loadRaw();
    expect(raw.includes('{{投标单位3}}')).toBe(false);
  });

  it('≤3 家回归：两家时删空行（无第三名残留）', async () => {
    const { TenderWriteService } = await import('./tender-write.service');
    const { mergeSplitPlaceholders } = await import('./tender-write.template');
    const draft: Record<string, string> = {
      projectName: '钻机采购',
      bidder1Name: '甲公司', bidder1Price: '100',
      bidder2Name: '乙公司', bidder2Price: '200',
    };
    const svc: any = Object.create(TenderWriteService.prototype);
    const adjusted = svc.adjustWinningBidTableRows(await loadRaw().then((x) => mergeSplitPlaceholders(x)), draft);
    const text = xmlText(renderTemplateXml(adjusted, buildWinningBidAnnouncementPlan(draft as any)));
    expect(text).toContain('甲公司');
    expect(text).toContain('乙公司');
    expect(text).not.toContain('第三名');
    expect(text).not.toContain('第四名');
  });
});

/** 综合评分模式（2026-12-08 用户裁定三选一）：公示列显示各家评分（值存 bidderNPrice 键）、
 *  第六点不写金额——单家「×××的中标单位为×××。」、多家顿号列举；表头换「综合评分」。 */
describe('中标公告综合评分模式', () => {
  it('表头替换为「综合评分」+ 第六点单家不写金额', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidderPriceMode: 'score',
      bidder1Name: '某供应商', bidder1Price: '92.5',
    } as any);
    expect(plan.find((r) => r.targetText === '投标人报价（元）')!.replacementText).toBe('综合评分');
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replacementText).toBe('钻机采购的中标单位为某供应商，中标综合得分为92.5。');
    expect(award.replaceWholeParagraph).toBe(true);
    expect(plan.find((r) => r.targetText === '中标金额2')).toBeUndefined();
  });

  it('多家 + 综合评分：顿号列举、不带金额句', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidderPriceMode: 'score',
      bidder1Name: '甲公司', bidder1Price: '92.5', bidder1Winner: '1',
      bidder2Name: '乙公司', bidder2Price: '88.1', bidder2Winner: '1',
    } as any);
    const award = plan.find((r) => r.targetText === '中标金额1')!;
    expect(award.replacementText).toBe('钻机采购的中标单位为甲公司、乙公司，中标综合得分分别为92.5、88.1。');
  });

  it('渲染真实模板：表头显示「综合评分」、第六点无金额外文字残留', async () => {
    const xml = await loadTemplateXml(WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, buildWinningBidAnnouncementPlan({
      projectName: '钻机采购',
      bidderPriceMode: 'score',
      bidder1Name: '某供应商', bidder1Price: '92.5',
    } as any));
    const text = xmlText(rendered);
    expect(text).toContain('综合评分');
    expect(text).not.toContain('投标人报价（元）');
    expect(text).toContain('钻机采购的中标单位为某供应商，中标综合得分为92.5。');
    expect(text).not.toContain('中标金额为人民币'); // 第六点无金额句式（第三点限价的（含税价）与此无关）
  });
});

/** 占位符随公示列模式（2026-12-08 用户裁定）：折扣/评分模式下未填提示随列名——
 *  导出「请填写折扣比例1」「请填写综合评分1」（targetText 仍对模板 {{报价N}}）；预览同口径。 */
describe('公示列未填提示随模式', () => {
  it('折扣模式：第一家未填 → 请填写折扣比例1（高亮）', () => {
    const plan = buildWinningBidAnnouncementPlan({
      projectName: '钻机采购', bidderPriceMode: 'discount',
      bidder1Name: '某供应商',
    } as any);
    const r = plan.find((x) => x.targetText === '报价1')!;
    expect(r.replacementText).toBe('请填写折扣比例1');
    expect(r.highlight).toBe(true);
  });

  it('综合评分模式：第一家未填 → 请填写综合评分1；报价模式回归 → 请填写报价1', () => {
    const score = buildWinningBidAnnouncementPlan({ projectName: 'P', bidderPriceMode: 'score', bidder1Name: '某供应商' } as any);
    expect(score.find((x) => x.targetText === '报价1')!.replacementText).toBe('请填写综合评分1');
    const price = buildWinningBidAnnouncementPlan({ projectName: 'P', bidder1Name: '某供应商' } as any);
    expect(price.find((x) => x.targetText === '报价1')!.replacementText).toBe('请填写报价1');
  });
});
