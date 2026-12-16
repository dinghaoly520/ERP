import * as JSZip from 'jszip';
import { InvitationLetterService } from './invitation-letter.service';

/**
 * 定向邀请文书名按采购方式取（2026-12-16 终审，术语基线第 3.3 节「定向邀请」；招标投标法第十七条）：
 * 招标项目（邀请招标）叫「投标邀请书」，其余方式仍是「采购邀请书」。导出端只拿到项目编号——
 * 先按 BidProject 编号查采购方式，查不到回 PMI 编号；都没有按「采购邀请书」。
 * 标题与导出文件名同一处出词。
 */
describe('InvitationLetterService.exportDocx — 文书名按采购方式取', () => {
  function build(method: { bidProject?: string | null; pmi?: string | null }) {
    const prisma = {
      bidProject: {
        findFirst: jest.fn().mockResolvedValue(method.bidProject == null ? null : { procurementMethod: method.bidProject }),
      },
      projectManagementItem: {
        findFirst: jest.fn().mockResolvedValue(method.pmi == null ? null : { procurementMethod: method.pmi }),
      },
      fileAsset: { create: jest.fn().mockResolvedValue({ id: 'fa-1', key: 'general/invitation/x/1.docx' }) },
    };
    const storage = { upload: jest.fn().mockResolvedValue(undefined) };
    const svc = new InvitationLetterService(prisma as any, storage as any, {} as any);
    return { svc, prisma, storage };
  }

  const input = {
    paragraphs: ['四川省水利发展集团有限公司采购中心现就「钻机采购」以邀请招标方式组织招标，现邀请贵单位参加投标。'],
    project: { name: '钻机采购', code: 'SWHI-YQ-2026121601' },
    uploaderId: 'u-1',
  };

  async function documentText(buffer: Buffer): Promise<string> {
    const xml = await (await JSZip.loadAsync(buffer)).file('word/document.xml')!.async('string');
    return xml.replace(/<[^>]+>/g, '');
  }

  it('邀请招标（BidProject 编号命中）：标题与文件名均「投标邀请书」，不再查 PMI', async () => {
    const { svc, prisma, storage } = build({ bidProject: '邀请招标' });
    const result = await svc.exportDocx(input);
    const text = await documentText((storage.upload as jest.Mock).mock.calls[0][1] as Buffer);
    expect(text.startsWith('投标邀请书编号：SWHI-YQ-2026121601')).toBe(true);
    expect(text).not.toContain('采购邀请书');
    expect(result.originalName).toContain('-投标邀请书-');
    expect(prisma.projectManagementItem.findFirst).not.toHaveBeenCalled();
  });

  it('谈判、直接采购等非招标方式：标题与文件名仍「采购邀请书」', async () => {
    for (const method of ['谈判采购', '直接采购']) {
      const { svc, storage } = build({ bidProject: method });
      const result = await svc.exportDocx(input);
      const text = await documentText((storage.upload as jest.Mock).mock.calls[0][1] as Buffer);
      expect(text.startsWith('采购邀请书编号：SWHI-YQ-2026121601')).toBe(true);
      expect(text).not.toContain('投标邀请书');
      expect(result.originalName).toContain('-采购邀请书-');
    }
  });

  it('BidProject 尚未懒建（按编号查不到）：回 PMI 编号取采购方式', async () => {
    const { svc, prisma } = build({ pmi: '邀请招标' });
    const result = await svc.exportDocx(input);
    expect(result.originalName).toContain('-投标邀请书-');
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith({ where: { projectCode: 'SWHI-YQ-2026121601' }, select: { procurementMethod: true } });
    expect(prisma.projectManagementItem.findFirst).toHaveBeenCalledWith({ where: { projectCode: 'SWHI-YQ-2026121601' }, select: { procurementMethod: true } });
  });

  it('两处都查不到（或采购方式为空）：按「采购邀请书」', async () => {
    const { svc } = build({});
    const result = await svc.exportDocx(input);
    expect(result.originalName).toContain('-采购邀请书-');
  });
});

/**
 * 正文口吻随采购方式（2026-12-16 裁定）：邀请招标是招标文书——提示词的文书名、称谓表与保底稿都用招标人口吻
 * （招标人／投标人／招标文件／投标文件、开标时间）；其余方式维持采购口吻。文书名与导出端同出共享包。
 */
describe('InvitationLetterService.generate — 提示词与保底稿按采购方式取口吻', () => {
  function build(method: string) {
    const prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', name: '钻机采购', projectCode: 'SWHI-YQ-1', procurementMethod: method, qualification: '具备勘察资质', contact: '张工 028-12345678' }) },
      projectManagementItem: { findFirst: jest.fn().mockResolvedValue({ title: '钻机采购', projectCode: 'SWHI-YQ-1', requesterDepartment: '采购中心' }) },
    };
    const chatJson = jest.fn().mockRejectedValue(new Error('模型不可用'));
    const svc = new InvitationLetterService(prisma as any, {} as any, { chatJson } as any);
    return { svc, chatJson };
  }

  it('邀请招标：提示词写《投标邀请书》并点明招标人称谓；保底稿通篇招标口吻', async () => {
    const { svc, chatJson } = build('邀请招标');
    const r = await svc.generate('bp1', {});
    const prompt = chatJson.mock.calls[0][1] as string;
    expect(prompt).toContain('起草一份《投标邀请书》的正文');
    expect(prompt).toContain('对发出方称「招标人」');
    expect(prompt).toContain('"招标人": "采购中心"');
    expect(r.source).toBe('fallback');
    const text = r.paragraphs.join('\n');
    expect(text).toContain('以邀请招标方式组织招标，招标人为');
    expect(text).toContain('参加本次招标活动的投标人应当具备下列资格条件');
    expect(text).toContain('投标文件请于');
    expect(text).toContain('提交投标文件截止时间即开标时间');
    expect(text).toContain('向招标人提出异议（联系人及电话见招标文件）');
    for (const w of ['采购人', '供应商', '采购文件', '响应文件', '开启时间', '采购公告']) expect(text).not.toContain(w);
  });

  it('谈判采购：提示词与保底稿维持采购口吻', async () => {
    const { svc, chatJson } = build('谈判采购');
    const r = await svc.generate('bp1', {});
    const prompt = chatJson.mock.calls[0][1] as string;
    expect(prompt).toContain('起草一份《采购邀请书》的正文');
    const text = r.paragraphs.join('\n');
    expect(text).toContain('以谈判采购方式组织采购，采购人为');
    expect(text).toContain('响应文件请于');
    expect(text).toContain('提交响应文件截止时间即开启时间');
    for (const w of ['招标人', '投标人', '招标文件', '投标文件', '开标时间']) expect(text).not.toContain(w);
  });
});
