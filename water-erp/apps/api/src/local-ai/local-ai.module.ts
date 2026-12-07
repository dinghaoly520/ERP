import { Global, Module } from '@nestjs/common';
import { LlmOutputValidator } from './llm-output-validator';
import { LlmService } from './llm.service';
import { OcrService } from './ocr.service';
import { EmbeddingService } from './embedding.service';
import { VllmMonitorService } from './vllm-monitor.service';
import { TenderTextService } from './tender-text.service';

/**
 * LocalAiModule — LLM + OCR + Embedding 服务
 *
 * v4.1+ 合并方案：从 procurement 项目迁入 EmbeddingService（知识库 RAG 需要）
 */
@Global()
@Module({
  providers: [LlmService, LlmOutputValidator, OcrService, EmbeddingService, VllmMonitorService, TenderTextService],
  exports: [LlmService, LlmOutputValidator, OcrService, EmbeddingService, VllmMonitorService, TenderTextService],
})
export class LocalAiModule {}
