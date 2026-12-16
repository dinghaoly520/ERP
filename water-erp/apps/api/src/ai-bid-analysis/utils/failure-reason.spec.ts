// apps/api/src/ai-bid-analysis/utils/failure-reason.spec.ts
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { LlmHttpError, LlmServiceError, LlmTruncationError } from '../../local-ai/llm.service';
import { ContextOverflowError } from './token-budget';
import { failureReasonFor, reportFailureReasonFor } from './failure-reason';
import { tenderIntegrityFailure, tenderStages } from './tender-document-wording';

describe('failureReasonFor', () => {
  const TOO_LARGE = '文档过大，超出 AI 模型单次处理上限，本次未做 AI 分析';
  const FALLBACK = 'AI 分析未完成，请重新分析；持续失败请联系系统维护人员';

  it('闸门拦下 → 过大', () => {
    expect(failureReasonFor(new ContextOverflowError())).toBe(TOO_LARGE);
  });
  it('400 且报文说明超长 → 过大', () => {
    expect(failureReasonFor(new LlmHttpError(400, `{"error":{"message":"This model's maximum context length is 1048576 tokens."}}`))).toBe(TOO_LARGE);
  });
  it('402 → 账户余额不足（不是「稍后重试」）', () => {
    expect(failureReasonFor(new LlmHttpError(402, '{"error":{"message":"Insufficient Balance"}}'))).toBe('AI 分析服务账户余额不足，请联系系统维护人员');
  });
  it.each([400, 401, 403, 404])('HTTP %i（其余）→ 请求未被接受', (s) => {
    expect(failureReasonFor(new LlmHttpError(s, 'x'))).toBe('AI 分析请求未被接受，请联系系统维护人员');
  });
  it.each([429, 500, 503])('HTTP %i → 繁忙', (s) => {
    expect(failureReasonFor(new LlmHttpError(s, 'x'))).toBe('AI 分析服务繁忙，请稍后重试');
  });
  it('输出截断 → 结果不完整', () => {
    expect(failureReasonFor(new LlmTruncationError('LLM 输出被 max_tokens 截断'))).toBe('AI 分析结果未能完整生成，请重新分析');
  });
  it('未配置 → 尚未配置', () => {
    expect(failureReasonFor(new LlmServiceError('DeepSeek LLM not configured. Set DEEPSEEK_API_KEY in .env', 'not_configured'))).toBe('AI 分析服务尚未配置，请联系系统维护人员');
  });
  it('超时、网络、解析失败这类 → 暂不可用（带术语的原消息不外露）', () => {
    expect(failureReasonFor(new LlmServiceError('LLM 返回内容无法解析为 JSON 格式，请重试或检查模型配置'))).toBe('AI 分析服务暂不可用，请稍后重试');
  });
  it('识别服务的英文报错 → 出口同款中文', () => {
    expect(failureReasonFor(new ServiceUnavailableException('OCR request failed: 500 down'))).toBe('服务器内部错误，请稍后重试或联系管理员');
  });
  it('业务异常取自己的中文说明', () => {
    expect(failureReasonFor(new BadRequestException('文件不存在'))).toBe('文件不存在');
  });
  it('带中文的普通异常保留，英文普通异常给兜底', () => {
    expect([failureReasonFor(new Error('文件损坏，无法读取')), failureReasonFor(new Error('EISDIR'))]).toEqual(['文件损坏，无法读取', FALLBACK]);
  });
  it('带阶段时写成「〈阶段〉未完成：〈原因〉」', () => {
    expect(failureReasonFor(new LlmHttpError(429, 'x'), '读取招标文件')).toBe('读取招标文件未完成：AI 分析服务繁忙，请稍后重试');
  });
  it('原因超过 200 字截断', () => {
    expect(failureReasonFor(new Error('因'.repeat(300))).length).toBe(200);
  });

  // ── 边界 ──
  it('不是异常的输入（null、英文串）→ 兜底', () => {
    expect(failureReasonFor(null)).toBe(FALLBACK);
    expect(failureReasonFor('ECONNRESET')).toBe(FALLBACK);
    expect(failureReasonFor(undefined)).toBe(FALLBACK);
  });
  it('带阶段的兜底也是「〈阶段〉未完成：〈原因〉」', () => {
    expect(failureReasonFor(new Error('EISDIR'), '保存分析结果')).toBe(`保存分析结果未完成：${FALLBACK}`);
  });
  it('条款提取的阶段名随项目的采购方式：招标项目说「招标」，非招标项目与拿不到项目都不说「招标」', () => {
    const tender = tenderStages({ procurementMethod: '邀请招标' });
    const deal = tenderStages({ procurementMethod: '谈判采购' });
    const noProject = tenderStages(null);
    expect(failureReasonFor(new LlmHttpError(429, 'x'), tender.read)).toBe('读取招标文件未完成：AI 分析服务繁忙，请稍后重试');
    expect(failureReasonFor(new LlmHttpError(429, 'x'), tender.extract)).toBe('提取招标条款未完成：AI 分析服务繁忙，请稍后重试');
    expect(failureReasonFor(new LlmHttpError(429, 'x'), deal.read)).toBe('读取采购文件未完成：AI 分析服务繁忙，请稍后重试');
    expect(failureReasonFor(new LlmHttpError(429, 'x'), deal.extract)).toBe('提取采购条款未完成：AI 分析服务繁忙，请稍后重试');
    expect(failureReasonFor(new LlmHttpError(429, 'x'), noProject.read)).toBe('读取项目文件未完成：AI 分析服务繁忙，请稍后重试');
    expect(failureReasonFor(new LlmHttpError(429, 'x'), noProject.extract)).toBe('提取文件条款未完成：AI 分析服务繁忙，请稍后重试');
    // 完整性校验失败的报错带中文说明，原样进原因
    expect(failureReasonFor(tenderIntegrityFailure({ procurementMethod: '询比采购' }), deal.read))
      .toBe('读取采购文件未完成：采购文件完整性校验失败：SHA-256 不匹配');
    for (const text of [deal.read, deal.extract, noProject.read, noProject.extract]) expect(text).not.toContain('招标');
  });
  it('截断的是原因本身：200 字之后才加阶段前缀', () => {
    const withStage = failureReasonFor(new Error('因'.repeat(300)), '提取招标条款');
    expect(withStage.startsWith('提取招标条款未完成：')).toBe(true);
    expect(withStage.length).toBe('提取招标条款未完成：'.length + 200);
  });
  it('402 优先于「繁忙」「未被接受」；网关类 5xx 也算繁忙', () => {
    expect(failureReasonFor(new LlmHttpError(402, 'maximum context length'))).toBe('AI 分析服务账户余额不足，请联系系统维护人员');
    for (const s of [500, 502, 503, 504]) {
      expect(failureReasonFor(new LlmHttpError(s, 'x'))).toBe('AI 分析服务繁忙，请稍后重试');
    }
  });
  it('400 里「超长」的说明不分大小写', () => {
    expect(failureReasonFor(new LlmHttpError(400, 'This model maximum CONTEXT length exceeded'))).toBe(TOO_LARGE);
  });
  it('模型服务各类错误都轮不到兜底文案', () => {
    expect(failureReasonFor(new LlmServiceError('DeepSeek LLM request timed out after 180000ms'))).toBe('AI 分析服务暂不可用，请稍后重试');
    expect(failureReasonFor(new LlmServiceError('AI 服务返回空内容，请稍后重试'))).toBe('AI 分析服务暂不可用，请稍后重试');
    expect(failureReasonFor(new LlmServiceError('LLM 返回内容为空，无法解析为 JSON'))).toBe('AI 分析服务暂不可用，请稍后重试');
  });
  it('按类别归类而不是只认子类：基类实例带 kind=truncated 也算结果不完整', () => {
    expect(failureReasonFor(new LlmServiceError('x', 'truncated'))).toBe('AI 分析结果未能完整生成，请重新分析');
  });
});

// ── 2026-12-02：兜底文案可以按调用处换（收尾生成报告出错——那一步不调模型，「AI 分析未完成」说的是另一回事） ──
describe('failureReasonFor — 兜底文案按调用处换', () => {
  it('传了兜底文案：英文普通异常用它；带阶段时照旧写成「〈阶段〉未完成：〈原因〉」', () => {
    const REPORT_FALLBACK = '系统出错，请重新分析；持续失败请联系系统维护人员';
    expect(failureReasonFor(new Error('ECONNREFUSED'), undefined, REPORT_FALLBACK)).toBe(REPORT_FALLBACK);
    expect(failureReasonFor(new Error('ECONNREFUSED'), '分析报告生成', REPORT_FALLBACK)).toBe(`分析报告生成未完成：${REPORT_FALLBACK}`);
    expect(failureReasonFor(null, undefined, REPORT_FALLBACK)).toBe(REPORT_FALLBACK);
  });

  it('传了兜底文案也不改变其余归类：中文说明保留，模型服务的错误仍按类型归类', () => {
    const REPORT_FALLBACK = '系统出错，请重新分析；持续失败请联系系统维护人员';
    expect(failureReasonFor(new Error('报告数据不完整'), '分析报告生成', REPORT_FALLBACK)).toBe('分析报告生成未完成：报告数据不完整');
    expect(failureReasonFor(new LlmServiceError('LLM 请求超时'), '分析报告生成', REPORT_FALLBACK)).toBe('分析报告生成未完成：AI 分析服务暂不可用，请稍后重试');
    // 不传（或传空）时与原来一样
    expect(failureReasonFor(new Error('EISDIR'))).toBe('AI 分析未完成，请重新分析；持续失败请联系系统维护人员');
    expect(failureReasonFor(new Error('EISDIR'), undefined, undefined)).toBe('AI 分析未完成，请重新分析；持续失败请联系系统维护人员');
  });
});

// ── 2026-12-03：报告那一步的原因收成一个函数——分析进程收尾与「重新生成报告」接口共用同一句阶段名与兜底 ──
describe('reportFailureReasonFor — 分析报告没生成的原因', () => {
  const FALLBACK = '系统出错，请稍后重试；持续失败请联系系统维护人员';

  it('带阶段、用报告那一步的兜底：英文普通异常、中文说明、不是异常的输入', () => {
    expect(reportFailureReasonFor(new Error('ECONNREFUSED'))).toBe(`分析报告生成未完成：${FALLBACK}`);
    expect(reportFailureReasonFor(new Error('报告数据不完整'))).toBe('分析报告生成未完成：报告数据不完整');
    expect(reportFailureReasonFor(null)).toBe(`分析报告生成未完成：${FALLBACK}`);
  });

  it('模型服务的错误仍按类型归类，不带术语的原消息', () => {
    expect(reportFailureReasonFor(new LlmServiceError('LLM 请求超时'))).toBe('分析报告生成未完成：AI 分析服务暂不可用，请稍后重试');
    expect(reportFailureReasonFor(new LlmHttpError(402, 'Insufficient Balance'))).toBe('分析报告生成未完成：AI 分析服务账户余额不足，请联系系统维护人员');
  });

  it('与调用方自己传阶段和兜底的结果逐字相同——两个调用方不会写出两种原因', () => {
    for (const e of [new Error('x'), new Error('报告数据不完整'), null, 'EISDIR']) {
      expect(reportFailureReasonFor(e)).toBe(failureReasonFor(e, '分析报告生成', FALLBACK));
    }
  });
});
