jest.mock('../ai-bid-analysis/utils/file-processor', () => ({
  processFile: jest.fn().mockImplementation(async (_ocr: unknown, buffer: Buffer) => ({ text: buffer.toString('utf-8') })),
}));

// PMI 附件本地盘读取（resolveTenderAttachment）——单测 mock 真实 fs
jest.mock('node:fs/promises', () => ({
  readFile: jest.fn().mockResolvedValue(Buffer.from('tender-text')),
}));

import { ServiceUnavailableException } from '@nestjs/common';
import { ScorePointExtractorService, filterNoteLikeSuggestions } from './score-point-extractor.service';
import { TenderTextService } from '../local-ai/tender-text.service';

describe('ScorePointExtractorService', () => {
  let service: ScorePointExtractorService;
  const llm = { chatJson: jest.fn() };
  const validator = { retryChatJson: jest.fn() };
  const ocr = {};
  const embedding = { embed: jest.fn() };
  const prisma = {
    bidScoreItem: { findFirst: jest.fn(), findMany: jest.fn() },
    bidProject: { findUnique: jest.fn() },
    attachment: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
    projectManagementStage: { findUnique: jest.fn() },
  };

  /** 源解析链 mock 快捷方式：BP→PMI、03 阶段最新附件、本地盘读到 tender-text */
  function mockAutoSource(text = 'fake-tender') {
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findFirst.mockResolvedValue({
      id: 'att-1',
      fileName: '采购文件.docx',
      objectKey: 'project-management/t.docx',
      extractedText: null,
      projectManagementStageId: 'stage-1',
    });
    (require('node:fs/promises').readFile as jest.Mock).mockResolvedValue(Buffer.from(text));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.attachment.update.mockResolvedValue({});
    // 取文已抽出 TenderTextService（2026-12-07 融合）——真实例 + 同一套 prisma/fs mock
    service = new ScorePointExtractorService(
      llm as any,
      validator as any,
      ocr as any,
      embedding as any,
      prisma as any,
      new TenderTextService(prisma as any, ocr as any),
    );
  });

  it('评分项不存在抛 NOT_FOUND', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue(null);
    await expect(service.extractScorePoints('p1', 'iX')).rejects.toMatchObject({
      response: { code: 'NOT_FOUND' },
    });
  });

  it('PRICE 项不再跳过——与打分类同样走提取（2026-09-26 裁定：03 即配得分要点，采购文件含价格项则提取）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i-price', projectId: 'p1', category: 'PRICE', name: '价格评分', maxScore: 30, points: [] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({ items: [{ name: '报价合理性', fullScore: 30 }] });
    const out = await service.extractScorePoints('p1', 'i-price');
    expect(out.length).toBe(1); // 不再返回 []
    expect(validator.retryChatJson).toHaveBeenCalled();
  });

  it('自动解析：取该轮 03 阶段最新附件（不限类型）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    mockAutoSource('pmi-tender-text');
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    // 03 阶段查询带 round；processFile 收到附件真实文件名
    const where = prisma.attachment.findFirst.mock.calls[0][0].where.projectManagementStage;
    expect(where.stageKey).toBe('TENDER_DOCUMENT');
    expect(where.round).toBe(1);
  });

  it('03 阶段无附件 → 不再抛 TENDER_NOT_READY（2026-12-07 融合裁定：无文件=仅按编写内容/评分项信息生成）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findFirst.mockResolvedValue(null);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    // 无文件且无草稿上下文也照常走生成（提示词走「无文件」段），不再报「采购文件未就绪」
    await expect(service.extractScorePoints('p1', 'i1')).resolves.toEqual([]);
    expect(validator.retryChatJson).toHaveBeenCalled();
  });

  it('显式指定源：读该附件并校验归属本项目 03 步骤', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findUnique.mockResolvedValue({
      id: 'att-official',
      fileName: '采购文件-盖章版.pdf',
      objectKey: 'project-management/official.pdf',
      extractedText: null,
      projectManagementStageId: 'stage-1',
    });
    prisma.projectManagementStage.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', stageKey: 'TENDER_DOCUMENT' });
    (require('node:fs/promises').readFile as jest.Mock).mockResolvedValue(Buffer.from('official-text'));
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1', 'att-official');
    expect(prisma.attachment.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'att-official' } }),
    );
  });

  it('显式指定源不属于本项目 03 步骤 → SOURCE_INVALID', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findUnique.mockResolvedValue({
      id: 'att-x',
      fileName: '别的文件.pdf',
      objectKey: 'project-management/x.pdf',
      extractedText: null,
      projectManagementStageId: 'stage-x',
    });
    prisma.projectManagementStage.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-OTHER', stageKey: 'TENDER_DOCUMENT' });
    await expect(service.extractScorePoints('p1', 'i1', 'att-x'))
      .rejects.toMatchObject({ response: { code: 'SOURCE_INVALID' } });
  });

  it('显式指定源无阶段归属（项目级附件，projectManagementStageId=null）→ SOURCE_INVALID（审查修复：初版静默放行）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findUnique.mockResolvedValue({
      id: 'att-no-stage',
      fileName: '项目级附件.pdf',
      objectKey: 'project-management/no-stage.pdf',
      extractedText: null,
      projectManagementStageId: null,
    });
    await expect(service.extractScorePoints('p1', 'i1', 'att-no-stage'))
      .rejects.toMatchObject({ response: { code: 'SOURCE_INVALID' } });
  });

  it('extractedText 懒缓存直读：不跑 processFile、不写缓存', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findFirst.mockResolvedValue({
      id: 'att-1',
      fileName: '采购文件-盖章扫描件.pdf',
      objectKey: 'project-management/scan.pdf',
      extractedText: '此前 OCR 的全文',
      projectManagementStageId: 'stage-1',
    });
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    const { processFile } = require('../ai-bid-analysis/utils/file-processor');
    expect(processFile).not.toHaveBeenCalled();
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('首次提取后 extractedText 落库懒缓存', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    mockAutoSource('fresh-ocr-text');
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    await Promise.resolve(); // fire-and-forget 落库
    expect(prisma.attachment.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'att-1' }, data: expect.objectContaining({ extractedText: 'fresh-ocr-text' }) }),
    );
  });

  it('返回 LLM 提取的建议数组（不落库）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [{ name: '已有项' }] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({
      items: [
        { name: '施工组织设计', fullScore: 15, evidenceHint: '技术标施工组织章节', objective: true },
      ],
    });
    const r = await service.extractScorePoints('p1', 'i1');
    expect(r).toEqual([{ name: '施工组织设计', fullScore: 15, evidenceHint: '技术标施工组织章节', objective: true }]);
    expect(validator.retryChatJson).toHaveBeenCalledTimes(1);
  });

  it('源文本缓存命中：第二次不重新解析附件', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    await service.extractScorePoints('p1', 'i1');
    expect(prisma.attachment.findFirst).toHaveBeenCalledTimes(1);
  });

  // E2: fullScore 归一化
  it('E2: fullScore 合计超过满分时等比缩放', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    mockAutoSource();
    // embedding 不需要（正则优先命中无章节标题 → 回退截断）
    validator.retryChatJson.mockResolvedValue({
      items: [
        { name: 'A', fullScore: 30, evidenceHint: '', objective: true },
        { name: 'B', fullScore: 30, evidenceHint: '', objective: true },
      ],
    });
    const r = await service.extractScorePoints('p1', 'i1');
    expect(r[0].fullScore).toBe(20);
    expect(r[1].fullScore).toBe(20);
    expect(r[0].adjusted).toBe(true);
    expect(r[1].adjusted).toBe(true);
  });

  it('E2: 合计未超满分时不调整', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({
      items: [{ name: 'A', fullScore: 15, evidenceHint: '', objective: true }],
    });
    const r = await service.extractScorePoints('p1', 'i1');
    expect(r[0].fullScore).toBe(15);
    expect(r[0].adjusted).toBeUndefined();
  });

  // E1: 正则命中章节
  it('E1: 正则命中评标办法章节时返回该章文本', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    const tenderWithChapter = '第一章 总则\n无关内容\n第二章 评标办法\n评分细则测试文本\n包含评分标准内容\n需要足够长才能通过 100 字校验所以多写一些\n'.repeat(3);
    mockAutoSource(tenderWithChapter);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    // 验证 LLM 收到的 prompt 包含章节文本
    const promptArg = validator.retryChatJson.mock.calls[0][2] as string;
    expect(promptArg).toContain('评分细则测试文本');
  });

  it('E1: 正则命中非招标「评审办法和评审标准」章节时直接返回，不退化到 embedding', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'PRICE', name: '价格评分', maxScore: 30, points: [] });
    const nonTenderDoc = [
      '第一章 采购邀请\n无关前置内容',
      '第三章 评审程序和评定成交的标准',
      '8评审办法和评审标准',
      '本项目采用综合评分法或经评审的最低价法，价格分按报价偏离基准价计算。'.repeat(6),
      '六、综合评分法评审标准',
      '价格部分30分；技术部分40分；商务部分30分。'.repeat(5),
      '第四章 采购需求\n设备参数要求',
    ].join('\n');
    mockAutoSource(nonTenderDoc);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    const promptArg = validator.retryChatJson.mock.calls[0][2] as string;
    expect(promptArg).toContain('经评审的最低价法');
    expect(promptArg).toContain('价格部分30分');
    expect(promptArg).not.toContain('无关前置内容');
    expect(promptArg).not.toContain('设备参数要求');
    expect(embedding.embed).not.toHaveBeenCalled();
  });

  it('E1: 仅含「综合评分法评审标准」标题时正则同样命中', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'PRICE', name: '价格评分', maxScore: 30, points: [] });
    const doc = [
      '第一章 采购邀请\n无关前置段落',
      '六、综合评分法评审标准',
      '评审因素包含价格、商务、技术三项指标，满分一百分，详细细则如下：'.repeat(8),
      '第四章 采购需求\n后置无关内容',
    ].join('\n');
    mockAutoSource(doc);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    const promptArg = validator.retryChatJson.mock.calls[0][2] as string;
    expect(promptArg).toContain('评审因素包含价格');
    expect(promptArg).not.toContain('无关前置段落');
    expect(promptArg).not.toContain('后置无关内容');
    expect(embedding.embed).not.toHaveBeenCalled();
  });

  it('E1: 符合性审查正则以「综合评分法评审标准」为止段边界（非招标模板改名兼容）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'RESPONSIVE', name: '响应性评审', maxScore: 0, points: [] });
    const doc = [
      '符合性审查要求',
      '1. 供应商名称与营业执照、公章一致；2. 按要求提供授权委托书；3. 报价未超过最高限价；4. 满足采购文件载明的响应有效期；5. 签字盖章齐全。'.repeat(3),
      '六、综合评分法评审标准',
      '不应被截进符合性审查段的评分细则内容'.repeat(6),
    ].join('\n');
    mockAutoSource(doc);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    const promptArg = validator.retryChatJson.mock.calls[0][2] as string;
    expect(promptArg).toContain('供应商名称与营业执照');
    expect(promptArg).not.toContain('不应被截进符合性审查段');
    expect(embedding.embed).not.toHaveBeenCalled();
  });

  it('E1: 资格审查正则（QUALIFICATION 分支）同样以「综合评分法评审标准」为止段边界', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'QUALIFICATION', name: '资格审查', maxScore: 0, points: [] });
    // 只放「资格审查要求」起段与「综合评分法评审标准」止段（无「符合性审查要求」可拦），
    // 止段若仍只认「评标标准」会一路吞到评分细则
    const doc = [
      '资格审查要求',
      '1. 供应商为企业的应提供有效的营业执照，供应商为事业单位的应提供有效的事业单位法人证书。2. 未被列入严重违法失信名单。3. 按采购文件要求提供授权委托书。'.repeat(3),
      '六、综合评分法评审标准',
      '不应被截进资格审查段的评分细则内容'.repeat(6),
    ].join('\n');
    mockAutoSource(doc);
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1');
    const promptArg = validator.retryChatJson.mock.calls[0][2] as string;
    expect(promptArg).toContain('应提供有效的营业执照');
    expect(promptArg).not.toContain('不应被截进资格审查段');
    expect(embedding.embed).not.toHaveBeenCalled();
  });

  // E5 已撤除（2026-09-26 裁定）：PRICE 同样提取——由上方「PRICE 项不再跳过」用例守门

  // E6: LLM 故障降级,不抛 500
  it('E6: LLM 故障返回空数组不抛异常', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] });
    mockAutoSource();
    validator.retryChatJson.mockRejectedValue(new Error('LLM down'));
    const r = await service.extractScorePoints('p1', 'i1');
    expect(r).toEqual([]);
  });

  // E4: 去重
  it('E4: 与已有得分点名称高度相似时标 duplicate', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [{ name: '施工组织设计' }] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({
      items: [
        { name: '施工组织设计方案', fullScore: 15, evidenceHint: '', objective: true },
        { name: '完全不同的新项', fullScore: 10, evidenceHint: '', objective: true },
      ],
    });
    const r = await service.extractScorePoints('p1', 'i1');
    expect(r[0].duplicate).toBe(true);   // 与已有「施工组织设计」高度相似
    expect(r[1].duplicate).toBeUndefined();
  });

  // ── extractAllScorePoints：一键提取全部评分项 ──

  it('一键提取：含 PRICE 项一并分组返回（E5 撤除，2026-09-26）', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 't1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
      { id: 'pr1', projectId: 'p1', category: 'PRICE', name: '价格评分', maxScore: 30, points: [] },
    ]);
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({
      items: [{ name: '施工组织设计', fullScore: 10, evidenceHint: '', objective: true }],
    });
    const r = await service.extractAllScorePoints('p1');
    expect(r.map((g) => g.itemId)).toEqual(['t1', 'pr1']); // findMany mock 返回序
    expect(r[0]).toMatchObject({ itemName: '技术评分', category: 'TECHNICAL', maxScore: 50 });
    expect(r[0].suggestions).toHaveLength(1);
  });

  it('一键提取：逐项聚合且保留空建议组，源文件只解析一次（缓存）', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 't1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
      { id: 'b1', projectId: 'p1', category: 'BUSINESS', name: '商务评分', maxScore: 20, points: [] },
    ]);
    mockAutoSource();
    validator.retryChatJson
      .mockResolvedValueOnce({ items: [{ name: 'A', fullScore: 10, evidenceHint: '', objective: true }] })
      .mockResolvedValueOnce({ items: [] });
    const r = await service.extractAllScorePoints('p1');
    expect(r).toHaveLength(2);
    expect(r[0].suggestions).toHaveLength(1);
    expect(r[1]).toMatchObject({ itemId: 'b1', suggestions: [] });
    expect(prisma.attachment.findFirst).toHaveBeenCalledTimes(1);
  });

  it('一键提取：指定正式盖章版源——全部项走同一 sourceAttachmentId', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 't1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
    ]);
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findUnique.mockResolvedValue({
      id: 'att-official',
      fileName: '采购文件-盖章版.pdf',
      objectKey: 'project-management/official.pdf',
      extractedText: null,
      projectManagementStageId: 'stage-1',
    });
    prisma.projectManagementStage.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', stageKey: 'TENDER_DOCUMENT' });
    (require('node:fs/promises').readFile as jest.Mock).mockResolvedValue(Buffer.from('official-text'));
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractAllScorePoints('p1', 'att-official');
    // 显式源走 findUnique（不走 findFirst 自动解析）
    expect(prisma.attachment.findFirst).not.toHaveBeenCalled();
    expect(prisma.attachment.findUnique).toHaveBeenCalledTimes(1);
  });

  it('一键提取：采购文件未就绪抛 TENDER_NOT_READY', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 't1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
    ]);
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findFirst.mockResolvedValue(null);
    await expect(service.extractAllScorePoints('p1')).rejects.toMatchObject({
      response: { code: 'TENDER_NOT_READY' },
    });
  });

  it('一键提取：单项 LLM 失败该组为空，不中断整批', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([
      { id: 't1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 50, points: [] },
      { id: 'b1', projectId: 'p1', category: 'BUSINESS', name: '商务评分', maxScore: 20, points: [] },
    ]);
    mockAutoSource();
    validator.retryChatJson
      .mockRejectedValueOnce(new Error('llm down'))
      .mockResolvedValueOnce({ items: [{ name: 'B', fullScore: 5, evidenceHint: '', objective: true }] });
    const r = await service.extractAllScorePoints('p1');
    expect(r[0].suggestions).toEqual([]);
    expect(r[1].suggestions).toHaveLength(1);
  });

  it('一键提取：无评分项返回空数组且不解析采购文件', async () => {
    prisma.bidScoreItem.findMany.mockResolvedValue([]);
    await expect(service.extractAllScorePoints('p1')).resolves.toEqual([]);
    expect(prisma.attachment.findFirst).not.toHaveBeenCalled();
  });

  // ── U5（2026-11-23）：AI 建议过滤零分备注类条目 ──

  it('U5 纯函数：备注/注：/说明 且 fullScore<=0 滤除；有分值或有意义名称保留', () => {
    const pts = [
      { name: '履约经验', fullScore: 10, evidenceHint: '', objective: true },
      { name: '备注', fullScore: 0, evidenceHint: '', objective: true },
      { name: '注：以上分数四舍五入', fullScore: 0, evidenceHint: '', objective: true },
      { name: '备 注', fullScore: 0, evidenceHint: '', objective: true },
      { name: '备注', fullScore: 5, evidenceHint: '', objective: true },
    ];
    const out = filterNoteLikeSuggestions(pts);
    expect(out.map((p) => p.name)).toEqual(['履约经验', '备注']);
  });

  it('U5 集成：extractScorePoints 返回前滤除零分备注类建议（公务用车「备注」混入实测）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i-1', projectId: 'p1', category: 'BUSINESS', name: '商务评分', maxScore: 20, points: [] });
    mockAutoSource();
    validator.retryChatJson.mockResolvedValue({ items: [
      { name: '履约经验', fullScore: 10, evidenceHint: '', objective: true },
      { name: '备注', fullScore: 0, evidenceHint: '', objective: true },
      { name: '注：上述各项评分保留两位小数', fullScore: 0, evidenceHint: '', objective: true },
    ] });
    const out = await service.extractScorePoints('p1', 'i-1');
    expect(out.map((p) => p.name)).toEqual(['履约经验']);
  });

  // ───────── 识别服务故障的出口口径（混排采购文件依赖识别服务，故障不能冒充「文件没文字」） ─────────
  it('识别服务不可用 → 503 说服务故障，不冒充「采购文件未就绪」也不裸 500', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    mockAutoSource('tender-text');
    const { processFile } = require('../ai-bid-analysis/utils/file-processor');
    (processFile as jest.Mock).mockRejectedValueOnce(new ServiceUnavailableException('OCR 服务请求失败（连接被拒）'));
    await expect(service.extractScorePoints('p1', 'i1')).rejects.toMatchObject({
      status: 503,
      response: { code: 'OCR_UNAVAILABLE', error: '文字识别服务暂时不可用，请稍后重试或联系系统维护人员' },
    });
  });

  // ───────── 融合生成（2026-12-07 用户裁定：编写内容为主，有文件则读文件综合生成） ─────────
  it('无文件不报「未就绪」——按编写内容继续生成，草稿上下文进提示词', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    prisma.bidProject.findUnique.mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 });
    prisma.attachment.findFirst.mockResolvedValue(null); // 无 03 附件
    validator.retryChatJson.mockResolvedValue({ items: [{ name: '服务方案', fullScore: 40, evidenceHint: '', objective: false }] });
    const out = await service.extractScorePoints('p1', 'i1', undefined, {
      projectName: '智慧水务平台',
      procurementDemand: '商务要求：三年质保；技术要求：支持国产化部署',
    });
    expect(out.map((p) => p.name)).toEqual(['服务方案']);
    const prompt = validator.retryChatJson.mock.calls[0][2] as string;
    expect(prompt).toContain('智慧水务平台');
    expect(prompt).toContain('支持国产化部署');
    expect(prompt).toContain('如为空则无文件');
  });

  it('有文件时草稿上下文与文件节选同时进提示词（综合生成）', async () => {
    prisma.bidScoreItem.findFirst.mockResolvedValue({ id: 'i1', projectId: 'p1', category: 'TECHNICAL', name: '技术评分', maxScore: 40, points: [] });
    mockAutoSource('文件里的技术要求章节……');
    validator.retryChatJson.mockResolvedValue({ items: [] });
    await service.extractScorePoints('p1', 'i1', undefined, { procurementDemand: '草稿技术要求' });
    const prompt = validator.retryChatJson.mock.calls[0][2] as string;
    expect(prompt).toContain('草稿技术要求');
    expect(prompt).toContain('文件里的技术要求章节');
  });
});
