// apps/api/src/ai-bid-analysis/queues/tender.processor.spec.ts
// 招标环节处理器：分块提取 / 单发开关、token 闸、用量记账、失败原因与阶段、aiProvenance
import { Test } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { LlmHttpError, LlmService, LlmUsage } from '../../local-ai/llm.service';
import { OcrService } from '../../local-ai/ocr.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION,
  TENDER_REQUIREMENTS_PROMPT_VERSION,
} from '../prompts/tender-requirements.prompt';
import { PlaintextFetcherService } from '../services/plaintext-fetcher.service';
import { ScoreCriteriaInfererService } from '../services/score-criteria-inferer.service';
import { TenderExtractorService } from '../services/tender-extractor.service';
import { ContextOverflowError } from '../utils/token-budget';
import { QUEUE_NAMES } from './queue.module';
import { TenderProcessor } from './tender.processor';
import { processFile } from '../utils/file-processor';

jest.mock('../utils/file-processor', () => ({ processFile: jest.fn() }));

const TOO_LARGE = '文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析';
const FALLBACK = 'AI 分析未完成，请重新分析；持续失败请联系系统维护人员';

const threeEach = () => ({
  qualificationRequirements: [1, 2, 3].map((i) => ({ id: `q${i}`, content: `资格条款${i}`, sourcePage: 1 })),
  technicalRequirements: [1, 2, 3].map((i) => ({ id: `t${i}`, content: `技术条款${i}`, sourcePage: 1 })),
  commercialRequirements: [1, 2, 3].map((i) => ({ id: `c${i}`, content: `商务条款${i}`, sourcePage: 1 })),
});

const onUsageTwice = (onUsage?: (u: LlmUsage) => void) => {
  onUsage?.({ promptTokens: 10, completionTokens: 2, promptCacheHitTokens: 0, promptCacheMissTokens: 10, model: 'deepseek-v4-flash' });
  onUsage?.({ promptTokens: 5, completionTokens: 1, promptCacheHitTokens: 0, promptCacheMissTokens: 5, model: 'deepseek-v4-flash' });
};

async function build(taskOverrides: Record<string, unknown> = {}) {
  const task = {
    id: 'task-1',
    projectId: 'project-1',
    tenderText: '正文',
    tenderPages: [
      { page: 1, text: '甲' },
      { page: 2, text: '乙' },
    ],
    requirements: null,
    llmUsage: null,
    failureReason: null,
    scoringCriteriaSnapshot: null,
    // 任务行联查项目（取采购方式定阶段名的称谓）；默认给法定招标方式，上面的断言照旧是「招标文件／招标条款」
    project: { procurementMethod: '邀请招标' },
    ...taskOverrides,
  };
  const prisma = {
    aiBidAnalysisTask: { findUnique: jest.fn().mockResolvedValue(task), update: jest.fn().mockResolvedValue({}) },
    bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
    bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
    aiBidderResult: { findMany: jest.fn().mockResolvedValue([{ id: 'br-1' }, { id: 'br-2' }]) },
  };
  const extractor = { extractChunked: jest.fn(), extract: jest.fn() };
  extractor.extractChunked.mockImplementation(async (_pages: unknown, _taskId: unknown, onUsage?: (u: LlmUsage) => void) => {
    onUsageTwice(onUsage);
    return { requirements: threeEach(), pages: 2, chunks: 1, duplicatesRemoved: 0, exactDuplicates: 0, containedMerged: 0 };
  });
  extractor.extract.mockImplementation(async (_text: unknown, _taskId: unknown, onUsage?: (u: LlmUsage) => void) => {
    onUsageTwice(onUsage);
    return threeEach();
  });
  const llm = { getModel: jest.fn().mockReturnValue('deepseek-v4-flash'), chatJson: jest.fn() };
  const infer = { infer: jest.fn().mockResolvedValue({ items: [] }) };
  const fetcher = { fetchTenderPlaintext: jest.fn() };
  const bidderQueue = { add: jest.fn().mockResolvedValue({ id: 'job' }), remove: jest.fn().mockResolvedValue(undefined) };
  const module = await Test.createTestingModule({
    providers: [
      TenderProcessor,
      { provide: PrismaService, useValue: prisma },
      { provide: OcrService, useValue: {} },
      { provide: TenderExtractorService, useValue: extractor },
      { provide: ScoreCriteriaInfererService, useValue: infer },
      { provide: LlmService, useValue: llm },
      { provide: PlaintextFetcherService, useValue: fetcher },
      { provide: getQueueToken(QUEUE_NAMES.BIDDER_PROCESSING), useValue: bidderQueue },
    ],
  }).compile();
  const processor = module.get(TenderProcessor);
  const job = { data: { taskId: 'task-1' } } as unknown as Job;
  return { processor, job, prisma, extractor, llm, infer, fetcher, bidderQueue };
}

type PrismaStub = { aiBidAnalysisTask: { update: jest.Mock } };
type UpdateCall = { where: { id: string }; data: Record<string, unknown> };
const calls = (prisma: PrismaStub): UpdateCall[] => prisma.aiBidAnalysisTask.update.mock.calls.map(([c]) => c);
const savedData = (prisma: PrismaStub) => calls(prisma).find((c) => c.data.status === 'ANALYZING')?.data;
const failedData = (prisma: PrismaStub) => calls(prisma).find((c) => c.data.status === 'FAILED')?.data;
const must = (data: Record<string, unknown> | undefined, what: string): Record<string, unknown> => {
  if (!data) throw new Error(`没有找到「${what}」那次保存`);
  return data;
};
/** 保存结果（状态改为 ANALYZING）那次写入的数据 */
const saved = (prisma: PrismaStub) => must(savedData(prisma), '保存结果');
/** 标记失败那次写入的数据 */
const failed = (prisma: PrismaStub) => must(failedData(prisma), '标记失败');

describe('TenderProcessor', () => {
  const ENV_KEY = 'AI_TENDER_EXTRACT_CHUNK_PAGES';
  let savedEnv: string | undefined;
  beforeEach(() => {
    savedEnv = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
    (processFile as jest.Mock).mockReset();
  });

  describe('提取走哪条路', () => {
    it('有页且开关默认 → 走 extractChunked，llmUsage.tenderExtraction 落库', async () => {
      const { processor, job, prisma, extractor, bidderQueue } = await build();
      await expect(processor.process(job)).resolves.toEqual({ success: true, taskId: 'task-1' });
      expect(extractor.extractChunked).toHaveBeenCalledTimes(1);
      // 参数只有三个：页、任务号、用量回调（中间没有别的位置参数）
      expect(extractor.extractChunked.mock.calls[0]).toHaveLength(3);
      expect(extractor.extractChunked.mock.calls[0].slice(0, 2)).toEqual([
        [
          { page: 1, text: '甲' },
          { page: 2, text: '乙' },
        ],
        'task-1',
      ]);
      expect(typeof extractor.extractChunked.mock.calls[0][2]).toBe('function');
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(saved(prisma).llmUsage).toEqual({
        tenderExtraction: {
          promptTokens: 15,
          completionTokens: 3,
          promptCacheHitTokens: 0,
          promptCacheMissTokens: 15,
          calls: 2,
          model: 'deepseek-v4-flash',
        },
      });
      expect((saved(prisma).requirements as { technicalRequirements: unknown[] }).technicalRequirements).toHaveLength(3);
      // 入队投标前先移除同号旧任务（防静默去重）
      expect(bidderQueue.remove).toHaveBeenCalledTimes(2);
      expect(bidderQueue.add).toHaveBeenCalledTimes(2);
    });

    it('开关=0 → 走旧单发 extract，仍落 llmUsage', async () => {
      process.env[ENV_KEY] = '0';
      const { processor, job, prisma, extractor } = await build();
      await processor.process(job);
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(extractor.extract).toHaveBeenCalledTimes(1);
      expect(extractor.extract.mock.calls[0][0]).toBe('【第1页】\n甲\n\n【第2页】\n乙');
      expect(typeof extractor.extract.mock.calls[0][2]).toBe('function');
      expect((saved(prisma).llmUsage as Record<string, { calls: number }>).tenderExtraction.calls).toBe(2);
    });

    it.each(['abc', '-1', '0.0', ''])('开关取值 %j（非有限数或不大于 0）→ 视为关闭，走单发', async (value) => {
      process.env[ENV_KEY] = value;
      const { processor, job, extractor } = await build();
      await processor.process(job);
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(extractor.extract).toHaveBeenCalledTimes(1);
    });

    it('开关是任何正数 → 走分块', async () => {
      process.env[ENV_KEY] = '40';
      const { processor, job, extractor } = await build();
      await processor.process(job);
      expect(extractor.extractChunked).toHaveBeenCalledTimes(1);
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    it('没有页数组、只有文本 → 先过闸再单发', async () => {
      const { processor, job, extractor } = await build({ tenderPages: null, tenderText: '只有文本' });
      await processor.process(job);
      expect(extractor.extract).toHaveBeenCalledTimes(1);
      expect(extractor.extract.mock.calls[0][0]).toBe('只有文本');
    });

    it('存的页数组是改造前的一整页伪页 → 仍走分块（由切片兜住）', async () => {
      const whole = [{ page: 1, text: '字'.repeat(100_000) }];
      const { processor, job, extractor } = await build({ tenderPages: whole });
      await processor.process(job);
      expect(extractor.extractChunked.mock.calls[0][0]).toEqual(whole);
    });
  });

  describe('aiProvenance', () => {
    it('跑了提取 → 保存时写入 aiProvenance（模型、时间、分块提示词版本）', async () => {
      const before = Date.now();
      const { processor, job, prisma } = await build();
      await processor.process(job);
      const provenance = saved(prisma).aiProvenance as { model: string; ranAt: string; promptVersions: Record<string, string> };
      expect(provenance.model).toBe('deepseek-v4-flash');
      expect(typeof provenance.ranAt).toBe('string');
      expect(Date.parse(provenance.ranAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(provenance.ranAt)).toBeLessThanOrEqual(Date.now());
      expect(provenance.promptVersions).toEqual({ tenderRequirements: TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION });
    });

    it('开关=0 → aiProvenance 记单发提示词版本', async () => {
      process.env[ENV_KEY] = '0';
      const { processor, job, prisma } = await build();
      await processor.process(job);
      const provenance = saved(prisma).aiProvenance as { promptVersions: Record<string, string> };
      expect(provenance.promptVersions.tenderRequirements).toBe(TENDER_REQUIREMENTS_PROMPT_VERSION);
      expect(TENDER_REQUIREMENTS_PROMPT_VERSION).not.toBe(TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION);
    });

    it('未跑提取（任务已有 requirements）→ 保存时不碰 aiProvenance，也不记用量', async () => {
      const { processor, job, prisma, extractor } = await build({ requirements: threeEach(), aiProvenance: { model: '当初的模型' } });
      await processor.process(job);
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(saved(prisma)).not.toHaveProperty('aiProvenance');
      expect(saved(prisma)).not.toHaveProperty('llmUsage');
    });

    it('两轨均未就绪（取不到文件）→ 不跑提取、不写 aiProvenance，照常入队投标', async () => {
      const { processor, job, prisma, extractor, fetcher, bidderQueue } = await build({ tenderText: null, tenderPages: null });
      fetcher.fetchTenderPlaintext.mockResolvedValue(null);
      await processor.process(job);
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(saved(prisma)).not.toHaveProperty('aiProvenance');
      expect(saved(prisma)).not.toHaveProperty('requirements');
      expect(bidderQueue.add).toHaveBeenCalledTimes(2);
    });
  });

  describe('失败原因与阶段', () => {
    it('无页文本超闸 → FAILED + 原因含「过大」，不调模型、不入队投标', async () => {
      const { processor, job, prisma, extractor, llm, bidderQueue } = await build({ tenderPages: null, tenderText: '字'.repeat(2_000_000) });
      await expect(processor.process(job)).rejects.toBeInstanceOf(ContextOverflowError);
      expect(failed(prisma).failureReason).toBe(`提取招标条款未完成：${TOO_LARGE}`);
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(llm.chatJson).not.toHaveBeenCalled();
      expect(bidderQueue.add).not.toHaveBeenCalled();
      expect(failed(prisma)).not.toHaveProperty('llmUsage');
    });

    it('读取招标文件时识别服务出错 → 原因带「读取招标文件」、不出现英文', async () => {
      const { processor, job, prisma, extractor, fetcher } = await build({ tenderText: null, tenderPages: null });
      fetcher.fetchTenderPlaintext.mockResolvedValue({ buffer: Buffer.from('pdf'), fileName: 'tender.pdf' });
      (processFile as jest.Mock).mockRejectedValue(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failed(prisma).failureReason).toBe('读取招标文件未完成：服务器内部错误，请稍后重试或联系管理员');
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    /* ── 2026-12-16 术语终审：阶段名按项目的采购方式取词，非招标项目不出现「招标文件」「招标条款」 ── */
    it('任务行联查项目的采购方式', async () => {
      const { processor, job, prisma } = await build();
      await processor.process(job);
      expect(prisma.aiBidAnalysisTask.findUnique).toHaveBeenCalledWith({
        where: { id: 'task-1' },
        include: { project: { select: { procurementMethod: true } } },
      });
    });

    it('非招标项目（谈判采购）：读取阶段说「采购文件」', async () => {
      const { processor, job, prisma, extractor, fetcher } = await build({ project: { procurementMethod: '谈判采购' }, tenderText: null, tenderPages: null });
      fetcher.fetchTenderPlaintext.mockResolvedValue({ buffer: Buffer.from('pdf'), fileName: 'tender.pdf' });
      (processFile as jest.Mock).mockRejectedValueOnce(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failed(prisma).failureReason).toBe('读取采购文件未完成：服务器内部错误，请稍后重试或联系管理员');
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    it('非招标项目（谈判采购）：提取阶段说「采购条款」', async () => {
      const { processor, job, prisma, extractor } = await build({ project: { procurementMethod: '谈判采购' } });
      extractor.extractChunked.mockRejectedValueOnce(new LlmHttpError(429, 'x'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failed(prisma).failureReason).toBe('提取采购条款未完成：AI 分析服务繁忙，请稍后重试');
    });

    it('项目在而采购方式为空 → 按共享包默认说「采购文件」', async () => {
      const { processor, job, prisma, extractor } = await build({ project: { procurementMethod: null } });
      extractor.extractChunked.mockRejectedValueOnce(new LlmHttpError(429, 'x'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failed(prisma).failureReason).toBe('提取采购条款未完成：AI 分析服务繁忙，请稍后重试');
    });

    it('任务行上拿不到项目（联查为空）：读取阶段不带称谓', async () => {
      const { processor, job, prisma, extractor, fetcher } = await build({ project: null, tenderText: null, tenderPages: null });
      fetcher.fetchTenderPlaintext.mockResolvedValue({ buffer: Buffer.from('pdf'), fileName: 'tender.pdf' });
      (processFile as jest.Mock).mockRejectedValueOnce(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failed(prisma).failureReason).toBe('读取项目文件未完成：服务器内部错误，请稍后重试或联系管理员');
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    it('任务行上拿不到项目（联查为空）：提取阶段不带称谓', async () => {
      const { processor, job, prisma, extractor } = await build({ project: null });
      extractor.extractChunked.mockRejectedValueOnce(new LlmHttpError(429, 'x'));
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failed(prisma).failureReason).toBe('提取文件条款未完成：AI 分析服务繁忙，请稍后重试');
    });

    it('任务行本身读不到：还没拿到项目就出错，阶段名不带称谓、英文报错换成兜底', async () => {
      const { processor, job, prisma } = await build();
      prisma.aiBidAnalysisTask.findUnique.mockResolvedValue(null);
      await expect(processor.process(job)).rejects.toThrow('Task task-1 not found');
      expect(failed(prisma).failureReason).toBe(`读取项目文件未完成：${FALLBACK}`);
    });

    it('提取抛错（模型繁忙）→ FAILED、原因带阶段，已花的用量一并落库', async () => {
      const { processor, job, prisma, extractor } = await build({ llmUsage: { otherStage: { calls: 9 } } });
      extractor.extractChunked.mockImplementation(async (_p: unknown, _t: unknown, onUsage?: (u: LlmUsage) => void) => {
        onUsage?.({ promptTokens: 7, completionTokens: 1, promptCacheHitTokens: 0, promptCacheMissTokens: 7, model: 'deepseek-v4-flash' });
        throw new LlmHttpError(429, 'x');
      });
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failed(prisma).failureReason).toBe('提取招标条款未完成：AI 分析服务繁忙，请稍后重试');
      // 行上其它阶段的用量保留，本阶段的旧用量换成这次实际花掉的
      expect(failed(prisma).llmUsage).toEqual({
        otherStage: { calls: 9 },
        tenderExtraction: { promptTokens: 7, completionTokens: 1, promptCacheHitTokens: 0, promptCacheMissTokens: 7, calls: 1, model: 'deepseek-v4-flash' },
      });
      expect(savedData(prisma)).toBeUndefined();
    });

    it('提取抛错且一次调用都没发出去 → 不写 llmUsage', async () => {
      const { processor, job, prisma, extractor } = await build();
      extractor.extractChunked.mockRejectedValue(new Error('boom'));
      await expect(processor.process(job)).rejects.toThrow('boom');
      expect(failed(prisma).failureReason).toBe(`提取招标条款未完成：${FALLBACK}`);
      expect(failed(prisma)).not.toHaveProperty('llmUsage');
    });

    it('失败时沿用行上已有的其它阶段用量', async () => {
      const existing = { otherStage: { calls: 9 }, tenderExtraction: { calls: 99 } };
      const { processor, job, prisma, extractor } = await build({ llmUsage: existing });
      extractor.extractChunked.mockImplementation(async () => {
        throw new LlmHttpError(500, 'x');
      });
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      // 这次一次调用都没发出去：不写 llmUsage，行上的旧值原样留着
      expect(failed(prisma)).not.toHaveProperty('llmUsage');
      expect(existing.tenderExtraction).toEqual({ calls: 99 });
    });

    it('成功保存时覆盖本阶段的旧用量、保留其它阶段', async () => {
      const { processor, job, prisma } = await build({ llmUsage: { otherStage: { calls: 9 }, tenderExtraction: { calls: 99 } } });
      await processor.process(job);
      const usage = saved(prisma).llmUsage as Record<string, { calls: number }>;
      expect(usage.otherStage).toEqual({ calls: 9 });
      expect(usage.tenderExtraction.calls).toBe(2);
    });

    it('400 最大上下文 → failureReason 含「过大」', async () => {
      const { processor, job, prisma, extractor } = await build();
      extractor.extractChunked.mockRejectedValue(
        new LlmHttpError(400, '{"error":{"message":"This model\'s maximum context length is 1048576 tokens."}}'),
      );
      await expect(processor.process(job)).rejects.toBeInstanceOf(LlmHttpError);
      expect(failed(prisma).failureReason).toBe(`提取招标条款未完成：${TOO_LARGE}`);
    });

    it('保存结果时出错 → 阶段记为「保存并启动逐家分析」', async () => {
      const { processor, job, prisma } = await build();
      prisma.aiBidAnalysisTask.update
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValue({});
      await expect(processor.process(job)).rejects.toThrow('db down');
      expect(failed(prisma).failureReason).toBe(`保存并启动逐家分析未完成：${FALLBACK}`);
    });

    it('重试进入 TENDER_PROCESSING 时清空旧 failureReason', async () => {
      const { processor, job, prisma } = await build({ failureReason: '旧原因' });
      await processor.process(job);
      expect(calls(prisma)[0].data).toEqual({ status: 'TENDER_PROCESSING', failureReason: null });
    });
  });

  describe('提取之后的处理', () => {
    it('提取之后不再调用 AI 审查过滤', async () => {
      const { processor, job, prisma, llm } = await build();
      await processor.process(job);
      expect(llm.chatJson).not.toHaveBeenCalled();
      const savedRequirements = saved(prisma).requirements as Record<string, unknown[]>;
      expect([
        savedRequirements.qualificationRequirements.length,
        savedRequirements.technicalRequirements.length,
        savedRequirements.commercialRequirements.length,
      ]).toEqual([3, 3, 3]);
    });

    // 澄清答疑不并入条款提取（2026-12-02 去掉）：澄清是评委对某一家投标文件的提问，不是对所有供应商的采购要求
    const repliedClarification = { question: '工期？', reply: '365天', supplierName: '甲公司' };

    it('有已回复的澄清答疑：分块时不读澄清表，提取只拿到采购文件的页', async () => {
      const { processor, job, prisma, extractor } = await build();
      prisma.bidClarification.findMany.mockResolvedValue([repliedClarification]);
      await processor.process(job);
      expect(prisma.bidClarification.findMany).not.toHaveBeenCalled();
      expect(extractor.extractChunked.mock.calls[0]).toHaveLength(3);
      expect(extractor.extractChunked.mock.calls[0][1]).toBe('task-1');
      expect(typeof extractor.extractChunked.mock.calls[0][2]).toBe('function');
    });

    it('有已回复的澄清答疑：单发时只送采购文件正文，不拼澄清', async () => {
      process.env[ENV_KEY] = '0';
      const { processor, job, prisma, extractor } = await build();
      prisma.bidClarification.findMany.mockResolvedValue([repliedClarification]);
      await processor.process(job);
      expect(prisma.bidClarification.findMany).not.toHaveBeenCalled();
      expect(extractor.extract.mock.calls[0][0]).toBe('【第1页】\n甲\n\n【第2页】\n乙');
    });

    it('条款页码仍按原文逐页搜索确定', async () => {
      const { processor, job, prisma, extractor } = await build({
        tenderPages: Array.from({ length: 5 }, (_, i) => ({ page: i + 1, text: `第${i + 1}页的正文：${'填充'.repeat(30)}${i === 3 ? '隧洞衬砌混凝土强度等级不得低于C30' : ''}` })),
      });
      extractor.extractChunked.mockImplementation(async () => ({
        requirements: { ...threeEach(), technicalRequirements: [{ id: 't1', content: '隧洞衬砌混凝土强度等级不得低于C30', sourcePage: 99 }] },
        pages: 5,
        chunks: 1,
        duplicatesRemoved: 0,
        exactDuplicates: 0,
        containedMerged: 0,
      }));
      await processor.process(job);
      expect((saved(prisma).requirements as { technicalRequirements: Array<{ sourcePage: number }> }).technicalRequirements[0].sourcePage).toBe(4);
    });

    it('评分细则推断照旧进行（不入用量、不改）', async () => {
      const { processor, job, prisma, infer } = await build();
      await processor.process(job);
      expect(infer.infer).toHaveBeenCalledTimes(1);
      expect(saved(prisma).scoringCriteriaSnapshot).toEqual({ items: [] });
      expect(Object.keys(saved(prisma).llmUsage as object)).toEqual(['tenderExtraction']);
    });
  });

  describe('重新分析（任务数据带 rerun）：采购文件重新识别一遍，条款不重提', () => {
    const rerunJob = { data: { taskId: 'task-1', rerun: true } } as unknown as Job;
    const STORED_PAGES = [{ page: 1, text: '旧的一页' }];
    const FRESH_PAGES = [
      { page: 1, text: '旧的一页' },
      { page: 2, text: '新认出的一页', engine: 'local', remediation: 'local_multipass', attention: true },
    ];
    const FRESH_TEXT = '旧的一页\n\n新认出的一页';
    /** 上线前建的任务：正文与条款都在，页上没有逐页来源 */
    const legacyTask = {
      tenderText: '旧的一页',
      tenderPages: STORED_PAGES,
      requirements: threeEach(),
      scoringCriteriaSnapshot: { items: [] },
    };
    const freshFile = (fetcher: { fetchTenderPlaintext: jest.Mock }) =>
      fetcher.fetchTenderPlaintext.mockResolvedValue({ buffer: Buffer.from('pdf'), fileName: 'tender.pdf' });

    it('重新识别采购文件：新的正文与逐页来源（含提醒标记）落库', async () => {
      const { processor, prisma, fetcher } = await build(legacyTask);
      freshFile(fetcher);
      (processFile as jest.Mock).mockResolvedValue({ text: FRESH_TEXT, pages: FRESH_PAGES, pageCount: 2 });
      await expect(processor.process(rerunJob)).resolves.toEqual({ success: true, taskId: 'task-1' });
      expect(fetcher.fetchTenderPlaintext).toHaveBeenCalledWith('project-1');
      expect(processFile).toHaveBeenCalledTimes(1);
      expect(processFile).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Buffer),
        'tender.pdf',
        1_000_000,
        { source: 'AI 辅助评标·采购文件', docName: 'tender.pdf' },
      );
      expect(saved(prisma).tenderText).toBe(FRESH_TEXT);
      expect(saved(prisma).tenderPages).toEqual(FRESH_PAGES);
    });

    it('条款不重提：不调模型、不记用量、不碰 aiProvenance，照常入队投标', async () => {
      const { processor, prisma, extractor, llm, fetcher, bidderQueue } = await build(legacyTask);
      freshFile(fetcher);
      (processFile as jest.Mock).mockResolvedValue({ text: FRESH_TEXT, pages: FRESH_PAGES, pageCount: 2 });
      await processor.process(rerunJob);
      expect(extractor.extractChunked).not.toHaveBeenCalled();
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(llm.chatJson).not.toHaveBeenCalled();
      expect(saved(prisma).requirements).toEqual(threeEach());
      expect(saved(prisma)).not.toHaveProperty('aiProvenance');
      expect(saved(prisma)).not.toHaveProperty('llmUsage');
      expect(bidderQueue.add).toHaveBeenCalledTimes(2);
    });

    it('不是重新分析（任务数据不带 rerun）→ 沿用已存的正文，不重新识别', async () => {
      const { processor, job, prisma, fetcher } = await build({ ...legacyTask, requirements: null });
      await processor.process(job);
      expect(fetcher.fetchTenderPlaintext).not.toHaveBeenCalled();
      expect(processFile).not.toHaveBeenCalled();
      expect(saved(prisma).tenderText).toBe('旧的一页');
      expect(saved(prisma).tenderPages).toEqual(STORED_PAGES);
    });

    it('取不到采购文件 → 沿用已存的正文，分析照常进行', async () => {
      const { processor, prisma, fetcher, bidderQueue } = await build(legacyTask);
      fetcher.fetchTenderPlaintext.mockResolvedValue(null);
      await expect(processor.process(rerunJob)).resolves.toEqual({ success: true, taskId: 'task-1' });
      expect(saved(prisma).tenderText).toBe('旧的一页');
      expect(saved(prisma).tenderPages).toEqual(STORED_PAGES);
      expect(bidderQueue.add).toHaveBeenCalledTimes(2);
    });

    it('重新识别出错（识别服务不可用）→ 不算分析失败：沿用已存的正文继续', async () => {
      // 逐页来源只是提示；已经有一份正文时，不为补它把整轮分析打失败
      const { processor, prisma, fetcher, bidderQueue } = await build(legacyTask);
      freshFile(fetcher);
      (processFile as jest.Mock).mockRejectedValue(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(rerunJob)).resolves.toEqual({ success: true, taskId: 'task-1' });
      expect(calls(prisma).some((c) => c.data.status === 'FAILED')).toBe(false);
      expect(saved(prisma).tenderText).toBe('旧的一页');
      expect(saved(prisma).tenderPages).toEqual(STORED_PAGES);
      expect(bidderQueue.add).toHaveBeenCalledTimes(2);
    });

    it('重新识别认不出字（空正文）→ 不拿空的覆盖已存的正文', async () => {
      const { processor, prisma, fetcher } = await build(legacyTask);
      freshFile(fetcher);
      (processFile as jest.Mock).mockResolvedValue({ text: '', pages: [{ page: 1, text: '' }], pageCount: 1 });
      await processor.process(rerunJob);
      expect(saved(prisma).tenderText).toBe('旧的一页');
      expect(saved(prisma).tenderPages).toEqual(STORED_PAGES);
    });

    it('当初没取到文件的任务（没有正文）：重新分析时取到了 → 照常提取条款', async () => {
      const { processor, prisma, extractor, fetcher } = await build({
        tenderText: null,
        tenderPages: null,
        requirements: null,
        scoringCriteriaSnapshot: null,
      });
      freshFile(fetcher);
      (processFile as jest.Mock).mockResolvedValue({ text: FRESH_TEXT, pages: FRESH_PAGES, pageCount: 2 });
      await processor.process(rerunJob);
      expect(extractor.extractChunked).toHaveBeenCalledTimes(1);
      expect(saved(prisma).tenderText).toBe(FRESH_TEXT);
      expect(saved(prisma).tenderPages).toEqual(FRESH_PAGES);
      expect(saved(prisma).requirements).toEqual(threeEach());
    });

    it('当初没取到文件的任务：重新识别出错 → 照旧按「读取招标文件」阶段记失败', async () => {
      const { processor, prisma, fetcher } = await build({
        tenderText: null,
        tenderPages: null,
        requirements: null,
        scoringCriteriaSnapshot: null,
      });
      freshFile(fetcher);
      (processFile as jest.Mock).mockRejectedValue(new ServiceUnavailableException('OCR request failed: 500'));
      await expect(processor.process(rerunJob)).rejects.toThrow();
      expect(String(failed(prisma).failureReason)).toContain('读取招标文件');
    });
  });

  describe('BullMQ worker 锁时长配置', () => {
    it('TenderProcessor 配置 lockDuration >= 600000ms（避免大文件 OCR/提取期间 30s 默认锁超时重投）', () => {
      const workerMeta = Reflect.getMetadata('bullmq:worker_metadata', TenderProcessor) as
        | { lockDuration?: number }
        | undefined;
      expect(workerMeta?.lockDuration).toBeGreaterThanOrEqual(600_000);
    });
  });
});
