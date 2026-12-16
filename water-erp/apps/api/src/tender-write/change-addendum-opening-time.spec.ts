import { readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE,
  ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE,
  buildChangeNoticeAnnouncementPlan,
  buildAddendumAnnouncementPlan,
  renderTemplateXml,
} from './tender-write.template';
import type { AnnouncementDraft } from './tender-write.template';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** 变更/补遗公告「开标时间」节（2026-12-08 用户裁定「无论是否修改都必须添加」）：
 *  模板含 {{开标时间}} 占位符且节序号顺延（四开标时间/五事由/六内容/七公示/八监督），
 *  替换计划两 plan 均产出该目标（值经 formatBidOpeningTime 中文化），渲染后成文。 */

const DRAFT: AnnouncementDraft = {
  projectName: '测试项目',
  projectCode: 'SW-TP-1',
  changeRound: '2',
  bidOpeningTime: '2026-05-30T14:00',
  bidOpeningTimeType: 'datetime',
  changeReason: '事由',
  changeContent: '内容',
  announcementStart: '2026-12-08T09:00',
  announcementEnd: '2026-12-10T09:00',
  signatureDate: '2026-12-08',
} as unknown as AnnouncementDraft;

async function loadTemplateText(file: string): Promise<string> {
  const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml')!.async('string');
  return xml.replace(/<[^>]+>/g, '');
}

describe('变更/补遗公告开标时间节（2026-12-08）', () => {
  it.each([
    ['变更', CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE],
    ['补遗', ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE],
  ])('%s模板：恰一个 {{开标时间}} 占位符，节序号四→八顺延，正文用「澄清或修改」与「公示期」', async (_label, file) => {
    const text = await loadTemplateText(file as string);
    expect(text.match(/\{\{开标时间\}\}/g)?.length ?? 0).toBe(1);
    expect(text).toContain('三、澄清或修改轮次：第{{变更轮次}}轮');
    expect(text).toContain('四、开标时间：{{开标时间}}');
    expect(text).toContain('五、澄清或修改事由：{{变更理由}}');
    expect(text).toContain('六、澄清或修改内容：');
    expect(text).toContain('七、公示期：{{公示期限}}');
    expect(text).toContain('八、监督举报');
    // 旧编号与旧正文词不得残留
    expect(text).not.toMatch(/四、(变更理由|补遗事由|澄清或修改事由)/);
    expect(text).not.toContain('公示期限：');
  });

  it('两替换计划都产出开标时间目标（datetime-local → 中文墙上时间）', () => {
    for (const plan of [buildChangeNoticeAnnouncementPlan(DRAFT), buildAddendumAnnouncementPlan(DRAFT)]) {
      const hit = plan.find((r) => r.targetText === '开标时间');
      expect(hit?.replacementText).toContain('2026年5月30日');
    }
  });

  it('未填开标时间 → 「请填写开标时间」高亮提示（与流标公告同口径）', () => {
    const plan = buildAddendumAnnouncementPlan({ ...DRAFT, bidOpeningTime: '', bidOpeningTimeType: '' } as unknown as AnnouncementDraft);
    const hit = plan.find((r) => r.targetText === '开标时间');
    expect(hit?.replacementText).toBe('请填写开标时间');
    expect(hit?.highlight).toBe(true);
  });

  it('渲染集成：占位符被计划值替换，正文含「四、开标时间：2026年5月30日14:00」', async () => {
    const buf = readFileSync(path.resolve(PROJECT_ROOT, ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE));
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    const rendered = renderTemplateXml(xml, buildAddendumAnnouncementPlan(DRAFT));
    const text = rendered.replace(/<[^>]+>/g, '');
    expect(text).toContain('四、开标时间：2026年5月30日14:00');
    expect(text).not.toContain('{{开标时间}}');
  });
});
