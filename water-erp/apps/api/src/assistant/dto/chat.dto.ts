import { IsString, IsOptional, IsObject, Length } from 'class-validator';

export class ChatDto {
  @IsOptional()
  @IsString()
  conversationId?: string;

  @IsString()
  /* 消息长度上限（2026-12-16 审计）：公开端点此前无界——超长文本直进 DB Text 列
   * 与 LLM 上下文，单请求可被恶意推高成本；4000 字对粘贴条款/起草场景仍宽裕 */
  @Length(1, 4000, { message: '消息长度须在 1-4000 字之间' })
  message: string;

  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}
