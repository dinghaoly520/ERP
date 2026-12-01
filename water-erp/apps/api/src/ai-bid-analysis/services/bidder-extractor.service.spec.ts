// apps/api/src/ai-bid-analysis/services/bidder-extractor.service.spec.ts
import { BidderExtractorService } from './bidder-extractor.service';
import { LlmService, LlmUsage } from '../../local-ai/llm.service';
import { BIDDER_INFO_PROMPT } from '../prompts/bidder-info.prompt';
import { deterministicSeed } from '../utils';

const USAGE: LlmUsage = {
  promptTokens: 12,
  completionTokens: 3,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: 12,
  model: 'm',
};

/** 每次应答触发一次 onUsage 的桩 */
function stubLLM(result: unknown = { keyInfo: { quotePrice: 100 }, extra: 1 }) {
  const chatJson = jest.fn(
    async (
      _system: string,
      _user: string,
      _temperature: number,
      _signal: unknown,
      _seed?: number,
      options?: { onUsage?: (usage: LlmUsage) => void },
    ) => {
      options?.onUsage?.(USAGE);
      return result;
    },
  );
  return { svc: new BidderExtractorService({ chatJson } as unknown as LlmService), chatJson };
}

describe('BidderExtractorService.extract', () => {
  it('用量回调透传给模型调用：每次应答回调一次', async () => {
    const { svc, chatJson } = stubLLM();
    const onUsage = jest.fn();
    await svc.extract('标书正文', '甲公司', null, 'task-1', { onUsage });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(USAGE);
    expect(typeof chatJson.mock.calls[0][5]?.onUsage).toBe('function');
  });

  it('不传用量回调时照常提取，结果形态不变', async () => {
    const { svc, chatJson } = stubLLM({ keyInfo: { quotePrice: 100 }, extra: 1 });
    const out = await svc.extract('标书正文', '甲公司', null, 'task-1');
    expect(out).toEqual({
      keyInfo: { quotePrice: 100 },
      extractedInfo: { keyInfo: { quotePrice: 100 }, extra: 1 },
    });
    expect(chatJson.mock.calls[0][5]?.onUsage).toBeUndefined();
  });

  it('提示词与种子不变：公司名、正文落位，种子随任务号与公司名确定', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.extract('标书正文', '甲公司', null, 'task-1');
    const [system, prompt, temperature, signal, seed] = chatJson.mock.calls[0];
    expect(system).toBe('你是一个专业的投标文件分析专家，负责从投标文件中提取关键信息。');
    expect(prompt).toBe(
      BIDDER_INFO_PROMPT.replace('{{BIDDER_NAME}}', () => '甲公司').replace('{{BIDDER_TEXT}}', () => '标书正文'),
    );
    expect(temperature).toBe(0);
    expect(signal).toBeUndefined();
    expect(seed).toBe(deterministicSeed('task-1:甲公司:extract'));
  });

  it('标书正文里的 $$、$&、$`、$\' 原样进提示词（不被当成替换模式）', async () => {
    const text = "综合单价 5$$6；符号 $& 与 $` 与 $' 之后结束";
    const { svc, chatJson } = stubLLM();
    await svc.extract(text, '甲公司', null, 'task-1');
    const prompt = chatJson.mock.calls[0][1] as string;
    // 改造前：$$ 被折成一个 $，$& 被换成占位符本身，$` 复制占位符之前的全部说明，$' 复制其后的全部说明
    expect(prompt).toContain(text);
    expect(prompt).not.toContain('{{BIDDER_TEXT}}');
    expect(prompt.match(/输出 JSON 格式：/g)).toHaveLength(1);
  });
});
