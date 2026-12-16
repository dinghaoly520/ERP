import { IsOptional, IsString } from 'class-validator';

/** AI 提取资格条件条款的请求体（2026-12-11 资格条款流）：sourceAttachmentId 为空=兜底取当前轮
 *  「采购文件」步骤最新附件；给定则直读该附件（服务侧校验归属本项目 03 步骤，越权 400）。 */
export class ExtractQualificationClausesDto {
  @IsString()
  @IsOptional()
  sourceAttachmentId?: string;
}
