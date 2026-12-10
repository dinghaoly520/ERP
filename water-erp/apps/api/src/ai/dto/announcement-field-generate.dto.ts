import { IsString, IsNotEmpty, IsOptional, IsObject, MaxLength } from 'class-validator';

/**
 * AI 公告结构化字段生成入参（2026-12-09）：currentValue 空=结合上下文生成、非空=优化润色。
 * 与 ai.service.generateAnnouncementFieldContent 的签名对齐（tender-field-generate 同形）；
 * context 为提示词语料（非信任边界），服务端使用时按处截断。
 */
export class AnnouncementFieldGenerateDto {
  @IsString() @IsNotEmpty() @MaxLength(100)
  fieldKey: string;

  @IsString() @IsNotEmpty() @MaxLength(200)
  fieldLabel: string;

  @IsString() @MaxLength(20000)
  currentValue: string;

  @IsOptional() @IsObject()
  context?: {
    /** 公告标题 */
    title?: string;
    /** 公告类型中文名（如 平台通知） */
    typeLabel?: string;
    /** 公告正文（HTML，服务端剥标签取纯文本节选） */
    content?: string;
    /** 已填写的其他结构化字段（label → value） */
    siblings?: Record<string, string>;
  };
}
