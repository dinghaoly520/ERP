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
import type { AnnouncementDraft, TemplateReplacement } from './tender-write.template';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** 变更/补遗公告「开标时间」节（2026-12-08 用户裁定「无论是否修改都必须添加」）：
 *  模板含 {{开标时间}} 占位符且节序号顺延（四开标时间/五事由/六内容/七公示/八监督），
 *  替换计划两 plan 均产出该目标（值经 formatBidOpeningTime 中文化），渲染后成文。
 *  2026-12-16 终审：第四节前缀按采购方式取词（术语基线第 8 节，与流标公告同手法）——
 *  谈判/询比/竞价「四、开启时间：」、直接采购「四、商谈时间：」、招标两份与未带方式仍是「四、开标时间：」。 */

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

// 第四节前缀按方式取词（2026-12-16 终审，术语基线第 8 节；与流标公告同手法）
describe('变更/补遗公告第四节按方式取词（2026-12-16）', () => {
  type Build = (answers: AnnouncementDraft, opts?: { tenderType?: string }) => TemplateReplacement[];
  const BUILDS: Array<[string, string, Build]> = [
    ['变更', CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE, buildChangeNoticeAnnouncementPlan as Build],
    ['补遗', ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE, buildAddendumAnnouncementPlan as Build],
  ];
  const CASES: Array<[string, string, boolean]> = [
    // [采购方式, 渲染后第四节, 是否切换]
    ['COMPETITIVE_NEGOTIATION', '四、开启时间：2026年5月30日14:00', true],
    ['INQUIRY_PURCHASE', '四、开启时间：2026年5月30日14:00', true],
    ['INTERNAL_BIDDING', '四、开启时间：2026年5月30日14:00', true],
    ['SINGLE_SOURCE', '四、商谈时间：2026年5月30日14:00', true],
    ['PUBLIC_BIDDING', '四、开标时间：2026年5月30日14:00', false],
    ['INVITED_BIDDING', '四、开标时间：2026年5月30日14:00', false],
  ];

  it.each(BUILDS)('%s计划：非招标带一条「四、开标时间：」字面子串替换，未填提示随节名；招标与未带方式不带', (_label, _file, build) => {
    for (const [tenderType, expected, switched] of CASES) {
      const plan = build(DRAFT, { tenderType });
      const fixed = plan.filter((r) => r.targetText === '四、开标时间：');
      const placeholderHit = plan.find((r) => r.targetText === '开标时间')!;
      if (switched) {
        expect(fixed).toHaveLength(1);
        expect(fixed[0]).toMatchObject({ replacementText: expected.slice(0, expected.indexOf('2026')), highlight: false, matchLiteralSubstring: true });
        // 固定前缀替换排在占位符替换之前（与中标公告、流标公告同序）
        expect(plan.indexOf(fixed[0])).toBeLessThan(plan.indexOf(placeholderHit));
      } else {
        expect(fixed).toHaveLength(0);
      }
      // 值不变，仍是模板占位符的中文墙上时间
      expect(placeholderHit.replacementText).toContain('2026年5月30日14:00');
    }
    // 未带方式：与改造前完全一致（不带固定前缀替换）
    expect(build(DRAFT).filter((r) => r.targetText === '四、开标时间：')).toHaveLength(0);
  });

  it.each(BUILDS)('%s模板渲染：谈判/询比/竞价出「开启时间」、直接采购出「商谈时间」，不再出「四、开标时间：」；招标两份仍是「开标时间」', async (_label, file, build) => {
    const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
    const xml = await (await JSZip.loadAsync(buf)).file('word/document.xml')!.async('string');
    for (const [tenderType, expected, switched] of CASES) {
      const text = renderTemplateXml(xml, build(DRAFT, { tenderType })).replace(/<[^>]+>/g, '');
      expect(text).toContain(expected);
      expect(text).toContain('三、澄清或修改轮次：第2轮');
      expect(text).not.toContain('{{开标时间}}'); // 监督块等租户占位符由 applyTenantTokens 另行替换，不在此断言
      if (switched) {
        expect(text).not.toContain('四、开标时间：');
      }
    }
  });

  it('非招标未填开标时间 → 提示「请填写开启时间」；直接采购 → 「请填写商谈时间」（与流标公告同口径）', () => {
    const empty = { ...DRAFT, bidOpeningTime: '', bidOpeningTimeType: '' } as unknown as AnnouncementDraft;
    for (const build of [buildChangeNoticeAnnouncementPlan, buildAddendumAnnouncementPlan]) {
      expect(build(empty, { tenderType: 'COMPETITIVE_NEGOTIATION' }).find((r) => r.targetText === '开标时间')).toMatchObject({ replacementText: '请填写开启时间', highlight: true });
      expect(build(empty, { tenderType: 'SINGLE_SOURCE' }).find((r) => r.targetText === '开标时间')).toMatchObject({ replacementText: '请填写商谈时间', highlight: true });
      expect(build(empty, { tenderType: 'PUBLIC_BIDDING' }).find((r) => r.targetText === '开标时间')).toMatchObject({ replacementText: '请填写开标时间', highlight: true });
    }
  });
});
