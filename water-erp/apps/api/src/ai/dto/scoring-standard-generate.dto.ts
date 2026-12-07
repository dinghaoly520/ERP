import { IsIn, IsOptional, IsString } from 'class-validator';

export class ScoringStandardGenerateDto {
  /** 融合生成（2026-12-07 用户裁定）：documentType 与 projectId 二选一——给了 projectId
   *  时可缺省 documentType，由 BP 采购方式推导；给了 sourceAttachmentId 时读该采购文件
   *  与编写内容综合生成（无文件仅按编写内容）。 */
  @IsIn(['INQUIRY_PURCHASE', 'INVITED_BIDDING', 'PUBLIC_BIDDING', 'COMPETITIVE_NEGOTIATION'])
  @IsOptional()
  documentType?: string;

  @IsString()
  @IsOptional()
  projectId?: string;

  @IsString()
  @IsOptional()
  sourceAttachmentId?: string;

  @IsString()
  @IsOptional()
  projectName?: string;

  @IsString()
  @IsOptional()
  procurementMethod?: string;

  /** 采购需求文本（商务/技术要求）——弹窗场景从 PMI 章节取、全局台从草稿取 */
  @IsString()
  @IsOptional()
  procurementDemand?: string;
}
