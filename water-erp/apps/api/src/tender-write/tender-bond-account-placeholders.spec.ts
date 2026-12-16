import { readFileSync } from 'fs';
import * as path from 'path';
import * as JSZip from 'jszip';
import {
  buildInquiryPurchaseReplacementPlan,
  buildInternalBiddingReplacementPlan,
  renderTemplateXml,
  INQUIRY_PURCHASE_TEMPLATE_FILE,
  INTERNAL_BIDDING_TEMPLATE_FILE,
  INVITED_BIDDING_TEMPLATE_FILE,
  PUBLIC_BIDDING_TEMPLATE_FILE,
} from './tender-write.template';

/**
 * 履约保证金开户行／账号与联系方式的占位符化（2026-12-16 用户裁定「模板硬编码联系方式」）：
 * 此前四份采购文件把集团采购中心的银行账户写死、邀请／公开招标两份把联系电话与邮箱写死——八公司共用一份模板，
 * 七家发出去的都是集团的账户。现在这两处走占位符：开户行／账号由问卷两字段填（现金形式才填，留空即空），
 * 联系方式复用既有 {{联系电话}}／{{联系邮箱}}。本 spec 读真实模板验证：占位符在、写死值不在、填与不填两种渲染结果。
 */
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
async function loadTemplateXml(file: string): Promise<string> {
  const buf = readFileSync(path.resolve(PROJECT_ROOT, file));
  const zip = await JSZip.loadAsync(buf);
  return zip.file('word/document.xml')!.async('string');
}
function xmlText(xml: string): string {
  return (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? [])
    .map((t) => t.replace(/<w:t[^>]*>/, '').replace(/<\/w:t>/, ''))
    .join('');
}

const HARD_CODED = ['19950388615', 'swdgidr_cgzx@126.com', '1239 6998 4685', '中国银行股份有限公司四川省分行'];
const FILLED = {
  performanceDepositBankName: '中国银行股份有限公司成都分行',
  performanceDepositAccountNo: '1234 5678 9012',
  contactPhone: '028-12345678',
  contactEmail: 'cgzx@example.com',
};

describe('采购文件模板：履约保证金账户与联系方式不再写死', () => {
  const cases: Array<{ label: string; file: string; plan: (a: any) => any[]; tender: boolean }> = [
    { label: '邀请招标', file: INVITED_BIDDING_TEMPLATE_FILE, plan: buildInternalBiddingReplacementPlan, tender: true },
    { label: '公开招标', file: PUBLIC_BIDDING_TEMPLATE_FILE, plan: buildInternalBiddingReplacementPlan, tender: true },
    { label: '询比采购', file: INQUIRY_PURCHASE_TEMPLATE_FILE, plan: buildInquiryPurchaseReplacementPlan, tender: false },
    { label: '竞价采购', file: INTERNAL_BIDDING_TEMPLATE_FILE, plan: buildInternalBiddingReplacementPlan, tender: false },
  ];

  for (const c of cases) {
    it(`${c.label}：模板里是占位符，写死的账户与联系方式不再出现`, async () => {
      const text = xmlText(await loadTemplateXml(c.file));
      expect(text).toContain('开户银行');
      expect(text).toContain('{{履约保证金开户银行}}');
      expect(text).toContain('账号：{{履约保证金账号}}');
      if (c.tender) {
        expect(text).toContain('联系电话：{{联系电话}}');
        expect(text).toContain('电子邮箱：{{联系邮箱}}');
      }
      for (const v of HARD_CODED) expect(text).not.toContain(v);
    });

    it(`${c.label}：填了就落到前附表对应行；没填时两行为空、不留花括号也不出「请填写」`, async () => {
      const xml = await loadTemplateXml(c.file);
      const filled = xmlText(renderTemplateXml(xml, c.plan({ ...FILLED })));
      expect(filled).toContain('开户银行');
      expect(filled).toContain(FILLED.performanceDepositBankName);
      expect(filled).toContain(`账号：${FILLED.performanceDepositAccountNo}`);
      expect(filled).not.toContain('{{履约保证金开户银行}}');
      expect(filled).not.toContain('{{履约保证金账号}}');
      if (c.tender) {
        expect(filled).toContain(`联系电话：${FILLED.contactPhone}`);
        expect(filled).toContain(`电子邮箱：${FILLED.contactEmail}`);
      }
      const blank = xmlText(renderTemplateXml(xml, c.plan({ performanceDepositBankName: '', performanceDepositAccountNo: '' })));
      expect(blank).not.toContain('{{履约保证金开户银行}}');
      expect(blank).not.toContain('{{履约保证金账号}}');
      expect(blank).not.toContain('请填写履约保证金开户银行');
      expect(blank).not.toContain('请填写履约保证金账号');
      expect(blank).toMatch(/开户银行[:：]\s*账号：\s*。/);
    });
  }
});

/**
 * 招标文件的「询问」节改「疑问」（2026-12-16 裁定）：政采体系的「询问」不属招标体系——九部委标准招标文件用
 * 「疑问」（投标人）＋「澄清」（招标人）＋「异议」。只动邀请／公开招标两份；非招标文件沿用采购系词。
 */
describe('招标文件模板：「询问」节改「疑问」', () => {
  it.each([
    ['邀请招标', INVITED_BIDDING_TEMPLATE_FILE],
    ['公开招标', PUBLIC_BIDDING_TEMPLATE_FILE],
  ])('%s：前附表 20.1.1 与 21 节都是「疑问」，全文不再出现「询问」', async (_label, file) => {
    const text = xmlText(await loadTemplateXml(file));
    expect(text).toContain('疑问的送达形式： 邮箱方式 。');
    expect(text).toContain('接受疑问和异议的联系方式：');
    expect(text).toContain('21 疑问与异议');
    expect(text).toContain('21.1 疑问');
    expect(text).toContain('21.1.1 投标人对招标文件有疑问的，可按《投标人须知前附表》载明的形式向招标人提出，招标人应予以澄清。');
    expect(text).toContain('21.1.2 招标人对投标人提出的疑问，在1日内作出澄清，但澄清的内容不得涉及商业秘密。');
    expect(text).toContain('21.3 接收疑问和异议的联系部门、联系电话和通讯地址见《投标人须知前附表》。');
    expect(text).not.toContain('询问');
  });

  it('非招标文件沿用采购系词「询问」，不受影响', async () => {
    expect(xmlText(await loadTemplateXml(INQUIRY_PURCHASE_TEMPLATE_FILE))).toContain('接受询问和异议的联系方式：');
  });
});
