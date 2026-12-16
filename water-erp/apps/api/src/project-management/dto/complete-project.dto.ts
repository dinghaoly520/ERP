import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';

export class CompleteProjectDto {
  @IsBoolean()
  confirmedCompleted!: boolean;

  @EmptyAsUndefined()
  @IsBoolean()
  @IsOptional()
  allowIncomplete?: boolean; // 跳过阶段完成校验——仅历史导入项目（importedAt）放行（2026-12-11 裁定），流标请走终止/流标端点

  /** 采购日期直传（YYYY-MM-DD，历史数据导入专用）：导入项目无公告/邀请节点可推导，
   * 不传则台账轮次空日期置顶；仅 importedAt 标记项目生效，常规归档仍走节点推导。 */
  @EmptyAsUndefined()
  @IsString()
  @IsOptional()
  procurementDate?: string;
}
