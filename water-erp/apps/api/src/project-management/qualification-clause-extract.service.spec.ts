import { QualificationClauseExtractService } from './qualification-clause-extract.service';
import { QUALIFICATION_CLAUSE_PROMPT_VERSION } from './prompts/qualification-clauses.prompt';

function mkSvc(textResult: any, llmReply: any) {
  const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue(textResult) };
  const llm: any = { chatJson: jest.fn().mockResolvedValue(llmReply), getModel: jest.fn().mockReturnValue('test-model') };
  return { svc: new QualificationClauseExtractService(tenderText, llm), tenderText, llm };
}

const TEXT = '第一章 投标邀请\n一、投标人资格要求\n1、具有独立法人资格。\n2、具有水利水电工程施工总承包二级及以上资质，并在有效期内。\n二、评分办法…';

describe('QualificationClauseExtractService', () => {
  it('无 03 文件 → status no_source', async () => {
    const { svc } = mkSvc({ text: null, fileName: null, attachmentId: null }, null);
    expect(await svc.extract('pmi1')).toEqual({ status: 'no_source' });
  });

  it('AI 返回 none → status not_found（禁止空 items 伪装）', async () => {
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { none: true });
    expect(await svc.extract('pmi1', 'a1')).toEqual({ status: 'not_found' });
  });

  it('空 items／无效模型结构 → 抛错走失败路径（仅显式 none:true 才归 not_found）', async () => {
    const emptyItems = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { items: [] });
    await expect(emptyItems.svc.extract('pmi1', 'a1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED', error: '未能从采购文件提取出资格条件，请重试' },
    });

    const blankOnly = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { items: [{ content: '   ' }, null] });
    await expect(blankOnly.svc.extract('pmi1', 'a1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED' },
    });

    const wrongShape = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { wrongKey: 1 });
    await expect(wrongShape.svc.extract('pmi1', 'a1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED' },
    });
  });

  it('正文含 $& / $$ / $` 等正则替换特殊串时原样传入提示词（不触发替换展开）', async () => {
    const tricky = '一、投标人资格要求\n1、注册资本不少于 $& 万元，代码 $$1、$`2、$\'3。';
    const { svc, llm } = mkSvc({ text: tricky, fileName: 't.docx', attachmentId: 'a1' }, {
      items: [{ content: '注册资本不少于 $& 万元，代码 $$1、$`2、$\'3。', sourceExcerpt: '…', sourcePage: 1 }],
    });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('ok');
    const userPrompt = llm.chatJson.mock.calls[0][1] as string;
    expect(userPrompt).toContain(tricky);
    expect(userPrompt).not.toContain('{{TENDER_TEXT}}');
  });

  it('正常提取：逐字条目 verified=true（归一子串核对），provenance 带模型与提示词版本', async () => {
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, {
      items: [
        { content: '具有独立法人资格。', sourceExcerpt: '一、投标人资格要求 1、具有独立法人资格。', sourcePage: 1 },
        { content: '具有水利水电工程施工总承包二级及以上资质，并在有效期内。', sourceExcerpt: '2、具有水利水电工程施工总承包二级及以上资质…', sourcePage: 1 },
        { content: '这条是模型编造的，不在原文。', sourceExcerpt: 'x', sourcePage: 9 },
      ],
    });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('ok');
    expect(r.sourceAttachmentId).toBe('a1');
    expect(r.clauses).toHaveLength(3);
    expect(r.clauses![0].verified).toBe(true);
    expect(r.clauses![2].verified).toBe(false); // 原文核对不过 → 标黄警示（不丢弃不拦）
    expect(r.provenance).toMatchObject({ model: 'test-model', promptVersion: QUALIFICATION_CLAUSE_PROMPT_VERSION });
  });

  it('归一化容忍空白与全半角标点差异', async () => {
    const text2 = '1、具有水利水电工程施工总承包二级及以上资质，并在有效期内。  ';
    const { svc } = mkSvc({ text: text2, fileName: 't.docx', attachmentId: 'a1' }, {
      items: [{ content: '具有水利水电工程施工总承包二级及以上资质，并在有效期内。', sourceExcerpt: '…', sourcePage: 1 }],
    });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.clauses![0].verified).toBe(true);
  });

  it('条数超 100 截断；空 content 过滤', async () => {
    const items = Array.from({ length: 105 }, (_, i) => ({ content: `条件${i}原文。`, sourceExcerpt: 'x', sourcePage: 1 }));
    items[3].content = '   ';
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { items });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.clauses!.length).toBeLessThanOrEqual(100);
    expect(r.clauses!.every((c) => c.content.trim().length > 0)).toBe(true);
  });

  it('超 token 窗 → 分块路径：逐块调用并按归一化内容去重合并', async () => {
    // 触发分块须超 MAX_INPUT_TOKENS（≈1,028,096 token）：中文密度 0.68 → 需 >1,511,906 字
    const huge = '第一章 投标邀请\n' + Array.from({ length: 1_600_000 }, () => '资').join('') + '\n1、具有独立法人资格。';
    const chatJson = jest.fn().mockResolvedValue({ items: [{ content: '具有独立法人资格。', sourceExcerpt: '…', sourcePage: 1 }] });
    const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue({ text: huge, fileName: 't.pdf', attachmentId: 'a1' }) };
    const llm: any = { chatJson, getModel: () => 'm' };
    const svc = new QualificationClauseExtractService(tenderText, llm);
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('ok');
    expect(chatJson.mock.calls.length).toBeGreaterThan(1);
    expect(r.clauses).toHaveLength(1); // 各块重复提取同一条 → 去重
  });

  it('分块路径：全部块显式返回 none:true → not_found；任一块回空 items（非 none）且无有效条目 → 抛错', async () => {
    const huge = '第一章 投标邀请\n' + Array.from({ length: 1_600_000 }, () => '资').join('');
    const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue({ text: huge, fileName: 't.pdf', attachmentId: 'a1' }) };

    const allNone = new QualificationClauseExtractService(tenderText, {
      chatJson: jest.fn().mockResolvedValue({ none: true }),
      getModel: () => 'm',
    } as any);
    await expect(allNone.extract('pmi1', 'a1')).resolves.toEqual({ status: 'not_found' });

    const partialEmpty = new QualificationClauseExtractService(tenderText, {
      chatJson: jest.fn().mockResolvedValueOnce({ none: true }).mockResolvedValue({ items: [] }),
      getModel: () => 'm',
    } as any);
    await expect(partialEmpty.extract('pmi1', 'a1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED' },
    });
  });

  it('LLM 抛错 → 异常上抛（PmiPending 失败路径）', async () => {
    const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }) };
    const llm: any = { chatJson: jest.fn().mockRejectedValue(new Error('boom')), getModel: () => 'm' };
    await expect(new QualificationClauseExtractService(tenderText, llm).extract('pmi1', 'a1')).rejects.toThrow('boom');
  });

  it('显式指针传给 TenderTextService；文件在但文本为空 → 抛错走失败路径（可重试）', async () => {
    const { svc, tenderText } = mkSvc({ text: '', fileName: 't.docx', attachmentId: 'a1' }, null);
    await expect(svc.extract('pmi1', 'a1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED', error: '未能读取采购文件正文内容，请重试' },
    });
    expect(tenderText.getTenderTextByPmiItem).toHaveBeenCalledWith('pmi1', 'a1');
  });
});
