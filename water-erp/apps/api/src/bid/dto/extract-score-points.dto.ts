import { IsOptional, IsString } from 'class-validator';

/** AI 生成得分点建议的入参（2026-12-07 用户裁定融合：编写内容为主、有文件则读文件综合生成）：
 *  - sourceAttachmentId 提取源（2026-09-26 双入口分流）：
 *    不传 = 自动解析该轮「采购文件」步骤最新附件；无文件 = 仅按编写内容生成（合法输入态）；
 *    显式传 = 指定附件直读——完成向导传正式盖章版指针（校验须归属本项目 03 步骤）；
 *  - projectName/procurementDemand：编写中的草稿上下文（编写域传入；项目详情面板不传） */
export class ExtractScorePointsDto {
  @IsString()
  @IsOptional()
  sourceAttachmentId?: string;

  @IsString()
  @IsOptional()
  projectName?: string;

  @IsString()
  @IsOptional()
  procurementDemand?: string;
}
