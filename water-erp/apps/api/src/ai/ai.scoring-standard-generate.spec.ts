import { BadRequestException } from '@nestjs/common';
import { AiService } from './ai.service';

describe('AiService.generateScoringStandard', () => {
  const llm = { chatJson: jest.fn() };
  const service = new AiService(
    {} as any, {} as any, llm as any, {} as any, {} as any, {} as any,
  );

  beforeEach(() => jest.clearAllMocks());

  const good = {
    items: [
      { category: 'TECHNICAL', name: '技术方案', maxScore: 50, scoringCriteria: '完全响应满分', points: [{ name: '施工组织', fullScore: 50 }] },
      { category: 'PRICE', name: '价格部分', maxScore: 50, scoringCriteria: '价格分=（评审基准价/评审报价）×50', points: [{ name: '价格分', fullScore: 50 }] },
    ],
  };

  it('首次即合规 → 直接返回快照', async () => {
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', projectName: '测试', procurementDemand: '技术要求：国产化' });
    expect(snap.items).toHaveLength(2);
    expect(llm.chatJson).toHaveBeenCalledTimes(1);
  });

  it('Σ≠100 → 携问题重试修正后返回', async () => {
    llm.chatJson.mockResolvedValueOnce({ items: [{ category: 'TECHNICAL', name: '技术', maxScore: 90, points: [{ name: 'a', fullScore: 90 }] }] });
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', procurementDemand: '技术要求' });
    expect(snap.items).toHaveLength(2);
    expect(llm.chatJson).toHaveBeenCalledTimes(2);
    // 重试 prompt 必须带上首轮问题清单（修正引导）
    expect(String(llm.chatJson.mock.calls[1][1])).toContain('90');
  });

  it('三次均不合规 → 400 SCORING_AI_INVALID（不静默吞）', async () => {
    llm.chatJson.mockResolvedValue({ junk: true });
    await expect(
      service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', procurementDemand: '技术要求' }),
    ).rejects.toMatchObject({ response: { code: 'SCORING_AI_INVALID' } });
    expect(llm.chatJson).toHaveBeenCalledTimes(3);
  });

  it('不可解析输出同样计入重试', async () => {
    llm.chatJson.mockResolvedValueOnce('纯文本不是 JSON');
    llm.chatJson.mockResolvedValueOnce(good);
    await expect(service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', procurementDemand: '技术要求' })).resolves.toBeDefined();
  });

  it('chatJson 抛错计入重试预算：首次 reject、再次合规 → 成功且恰好调 2 次，错误不外泄', async () => {
    llm.chatJson.mockRejectedValueOnce(new Error('LLM_TIMEOUT'));
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', procurementDemand: '技术要求' });
    expect(snap.items).toHaveLength(2);
    expect(llm.chatJson).toHaveBeenCalledTimes(2);
    // 抛错与形状不合规同语义：第二轮 prompt 携带首轮问题清单
    expect(String(llm.chatJson.mock.calls[1][1])).toContain('AI 返回内容无法解析为评分标准结构');
  });

  it('三次全 reject → 原样重抛第三次的异常实例，不包装成 SCORING_AI_INVALID', async () => {
    const third = new Error('LLM_TIMEOUT_3');
    llm.chatJson.mockRejectedValueOnce(new Error('LLM_TIMEOUT_1'));
    llm.chatJson.mockRejectedValueOnce(new Error('LLM_TIMEOUT_2'));
    llm.chatJson.mockRejectedValueOnce(third);
    await expect(service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', procurementDemand: '技术要求' })).rejects.toBe(third);
    expect(third).not.toBeInstanceOf(BadRequestException);
    expect(llm.chatJson).toHaveBeenCalledTimes(3);
  });

  it('documentType 非评分必填类型 → 400', async () => {
    await expect(
      service.generateScoringStandard({ documentType: 'SINGLE_SOURCE' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(llm.chatJson).not.toHaveBeenCalled();
  });

  // ───────── 融合生成（2026-12-07 用户裁定：编写内容为主，有文件则读文件综合生成） ─────────
  it('无编写内容也无采购文件 → 400 SCORING_NO_BASIS', async () => {
    await expect(
      service.generateScoringStandard({ documentType: 'INQUIRY_PURCHASE', projectName: '仅有名字不算依据' }),
    ).rejects.toMatchObject({ response: { code: 'SCORING_NO_BASIS' } });
    expect(llm.chatJson).not.toHaveBeenCalled();
  });

  it('带采购文件时：文件节选进提示词、无 demand 也不拒（文件即依据）', async () => {
    llm.chatJson.mockResolvedValueOnce(good);
    const snap = await service.generateScoringStandard(
      { documentType: 'INQUIRY_PURCHASE', projectName: '测试' },
      '第三章 评标办法：技术 50 分……',
    );
    expect(snap.items).toHaveLength(2);
    const userPrompt = String(llm.chatJson.mock.calls[0][1]);
    expect(userPrompt).toContain('采购文件内容（节选）');
    expect(userPrompt).toContain('第三章 评标办法');
  });

  it('文件节选超长截断到 12000 字', async () => {
    llm.chatJson.mockResolvedValueOnce(good);
    await service.generateScoringStandard(
      { documentType: 'INQUIRY_PURCHASE', procurementDemand: '要求' },
      'x'.repeat(20000),
    );
    expect(String(llm.chatJson.mock.calls[0][1])).not.toContain('x'.repeat(12001));
  });
});
