import { IsIn, IsOptional, IsString } from 'class-validator';

export class ScoringStandardGenerateDto {
  @IsIn(['INQUIRY_PURCHASE', 'INVITED_BIDDING', 'PUBLIC_BIDDING', 'COMPETITIVE_NEGOTIATION'])
  documentType: string;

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
