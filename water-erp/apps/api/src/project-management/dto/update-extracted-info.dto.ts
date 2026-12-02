import { IsOptional, IsString, IsNumber } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';

export class UpdateExtractedInfoDto {
  // 注：DTO 故意不含 internal 标志——ValidationPipe(whitelist) 会剥掉 HTTP 传入的 internal，
  // 人工 PATCH 永远过不了服务层的 CHANGE_ONLY 闸（2026-11-11 变更体系）；internal 仅存在于
  // 服务层方法签名的直调链路（变更服务等内部写入）。

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  initiationDate?: string;

  @IsOptional()
  @IsString()
  evaluationMethod?: string;

  @IsOptional()
  @IsString()
  expertInfo?: string;

  @IsOptional()
  @IsString()
  biddingUnits?: string;

  @IsOptional()
  @IsString()
  awardedSupplier?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsNumber()
  contractAmount?: number;

  // B1（GB/T 43711 7.2.1.2 采购方案要素）
  @IsOptional()
  @IsString()
  implementerName?: string;

  @IsOptional()
  @IsString()
  contractPricingType?: string;

  @IsOptional()
  @IsString()
  sectionPlan?: string;

  @IsOptional()
  @IsString()
  activitySchedule?: string;

  @IsOptional()
  @IsString()
  riskMeasures?: string;

  @IsOptional()
  @IsString()
  demandProject?: string;

  @IsOptional()
  @IsString()
  demandContractNumber?: string;

  @IsOptional()
  @IsString()
  contractNumber?: string;

  @IsOptional()
  @IsString()
  departmentNumber?: string;

  // ── 新增：分步骤展示字段 ──
  @IsOptional()
  @IsString()
  projectOverview?: string;

  @IsOptional()
  @IsString()
  bidOpeningTime?: string;

  @IsOptional()
  @IsString()
  invitedSuppliers?: string;

  @IsOptional()
  @IsString()
  paymentPerformance?: string;

  // ── 新增：项目基本信息可编辑字段 ──
  @IsOptional()
  @IsString()
  requesterName?: string;

  @IsOptional()
  @IsString()
  requesterDepartment?: string;

  @IsOptional()
  @IsString()
  procurementMethod?: string;

  @IsOptional()
  @IsString()
  procurementCategory?: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsNumber()
  budgetAmount?: number;

  /** 预算金额文字形态（2026-12-02 用户裁定）：填文字时原文落本列、budgetAmount 置 0 */
  @IsOptional()
  @IsString()
  budgetAmountText?: string;

  // ── 新增：申请立项事由 / 对供方的主要要求（可手动编辑）──
  @IsOptional()
  @IsString()
  projectReason?: string;

  @IsOptional()
  @IsString()
  supplierRequirements?: string;
}
