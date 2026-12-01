import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';

/**
 * 历史数据导入·确认字段回填（2026-11-30 台账「历史数据导入」向导终步）。
 * 仅对 importedAt 标记项目放行（服务端 applyImportFields 闸），内部经
 * updateExtractedInfo(internal:true) 写入——字段集与其保持同构（名单字段在内）。
 * 金额一律「元」；日期字符串 YYYY-MM-DD 由服务端解析。
 */
export class ApplyImportFieldsDto {
  @IsString() @IsOptional() requesterName?: string;
  @IsString() @IsOptional() requesterDepartment?: string;
  @IsString() @IsOptional() procurementCategory?: string;

  @EmptyAsUndefined()
  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  budgetAmount?: number;

  @IsString() @IsOptional() projectReason?: string;
  @IsString() @IsOptional() supplierRequirements?: string;
  @IsString() @IsOptional() initiationDate?: string;
  @IsString() @IsOptional() evaluationMethod?: string;
  @IsString() @IsOptional() expertInfo?: string;
  @IsString() @IsOptional() biddingUnits?: string;
  @IsString() @IsOptional() invitedSuppliers?: string;
  @IsString() @IsOptional() awardedSupplier?: string;

  @EmptyAsUndefined()
  @Type(() => Number)
  @IsNumber()
  @IsOptional()
  contractAmount?: number;

  @IsString() @IsOptional() contractNumber?: string;
  @IsString() @IsOptional() departmentNumber?: string;
  @IsString() @IsOptional() @MaxLength(2000) projectOverview?: string;
  @IsString() @IsOptional() bidOpeningTime?: string;
  @IsString() @IsOptional() @MaxLength(4000) paymentPerformance?: string;
  @IsString() @IsOptional() implementerName?: string;
}
