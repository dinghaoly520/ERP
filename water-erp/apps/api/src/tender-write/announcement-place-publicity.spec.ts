import { readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  buildFailedBidAnnouncementPlan,
  buildWinningBidAnnouncementPlan,
  renderTemplateXml,
  FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE,
  WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE,
} from './tender-write.template';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
async function loadTemplateXml(file: string): Promise<string> {
  const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
  const zip = await JSZip.loadAsync(buf);
  return zip.file('word/document.xml')!.async('string');
}

const xmlText = (xml: string) => xml.replace(/<[^>]+>/g, '');

/** 流标/中标公告——开标地点占位符化 + 公示期限区间正文（2026-12-04 用户裁定：
 *  两个模板的固定串地址「…B座3楼采购中心」改为 {{开标地点}} 表单值；公示期限不再
 *  硬编码，正文取起止区间「X 至 Y（N日）」，与预览端同口径）。真实模板渲染回归：
 *  流标模板的地址被 Word 拆进多个 run，占位符化与渲染均须跨 run 命中。 */
describe('流标/中标公告 — 开标地点占位符与公示期限区间', () => {
  const base = {
    projectName: '钻机采购',
    projectBriefDescription: '采购便携式钻机 2 台',
    bidOpeningTime: '2026-12-01T09:30',
    bidOpeningTimeType: '',
    openingLocation: '成都市高新区天府大道北段1号2楼',
    announcementStart: '2026-12-04',
    announcementEnd: '2026-12-07',
  } as any;

  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s：开标地点取表单值，固定串地址不残留', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build(base));
    const text = xmlText(rendered);
    expect(text).toContain('开标地点：成都市高新区天府大道北段1号2楼');
    expect(text).not.toContain('B座3楼采购中心');
    expect(text).not.toContain('{{开标地点}}');
  });

  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s：公示期限取起止区间「X 至 Y（N日）」，不再硬编码', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build(base));
    const text = xmlText(rendered);
    expect(text).toContain('2026年12月4日 至 2026年12月7日（3日）');
    expect(text).not.toContain('（3天）');
    expect(text).not.toContain('{{公示期限}}');
  });

  it('中标公告：起止未填兜底法定 3 日；开标地点未填导出「请填写」高亮', async () => {
    const xml = await loadTemplateXml(WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(
      xml,
      buildWinningBidAnnouncementPlan({ projectName: '钻机采购' } as any),
    );
    const text = xmlText(rendered);
    expect(text).toContain('公示期：3日');
    expect(text).toContain('请填写开标地点');
  });

  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s（非招标方式）：输出开启时间与开启地点', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build(base, { tenderType: 'COMPETITIVE_NEGOTIATION' }));
    const text = xmlText(rendered);
    expect(text).toContain('开启时间：');
    expect(text).toContain('开启地点：成都市高新区天府大道北段1号2楼');
    expect(text).not.toContain('开标地点：');
  });

  // 直接采购与谈判采购区隔（2026-12-16，术语基线第 8 节「商谈小组」「递交截止及商谈时间」）：
  // 单模板共用的中标、流标公告对 SINGLE_SOURCE 出「商谈时间／商谈地点」，不出「开启」
  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s（直接采购）：输出商谈时间与商谈地点，不出「开启」', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build(base, { tenderType: 'SINGLE_SOURCE' }));
    const text = xmlText(rendered);
    expect(text).toContain('商谈时间：2026年12月1日09:30');
    expect(text).toContain('商谈地点：成都市高新区天府大道北段1号2楼');
    expect(text).not.toContain('开启时间');
    expect(text).not.toContain('开启地点');
    expect(text).not.toContain('开标时间：');
    expect(text).not.toContain('开标地点：');
  });

  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s（直接采购）：时间地点未填 → 提示随「商谈时间／商谈地点」', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build({ projectName: '钻机采购' } as any, { tenderType: 'SINGLE_SOURCE' }));
    const text = xmlText(rendered);
    expect(text).toContain('商谈时间：请填写商谈时间');
    expect(text).toContain('商谈地点：请填写商谈地点');
    expect(text).not.toContain('请填写开标时间');
    expect(text).not.toContain('请填写开标地点');
    expect(text).not.toContain('请填写开启时间');
    expect(text).not.toContain('请填写开启地点');
  });

  it.each([
    ['中标公告', WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildWinningBidAnnouncementPlan],
    ['流标公告', FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE, buildFailedBidAnnouncementPlan],
  ] as const)('%s（非招标方式）：时间地点未填 → 提示随「开启时间／开启地点」', async (_label, file, build) => {
    const xml = await loadTemplateXml(file);
    const rendered = renderTemplateXml(xml, build({ projectName: '钻机采购' } as any, { tenderType: 'COMPETITIVE_NEGOTIATION' }));
    const text = xmlText(rendered);
    expect(text).toContain('开启时间：请填写开启时间');
    expect(text).toContain('开启地点：请填写开启地点');
    expect(text).not.toContain('请填写开标时间');
    expect(text).not.toContain('请填写开标地点');
  });

  it('流标公告模板口径：标题流标公告、正文四「项目终止（重新采购）原因」、五「公示期」', async () => {
    const xml = await loadTemplateXml(FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE);
    const rendered = renderTemplateXml(xml, buildFailedBidAnnouncementPlan({ projectName: '钻机采购' } as any));
    const text = xmlText(rendered);
    expect(text).toContain('钻机采购流标公告');
    expect(text).not.toContain('流标公示');
    expect(text).toContain('四、项目终止（重新采购）原因');
    expect(text).toContain('请填写项目终止（重新采购）原因');
    expect(text).toContain('五、公示期：3日');
  });
});
