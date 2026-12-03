import { IsString, IsIn, IsNotEmpty, IsArray, ValidateNested, IsOptional, IsBoolean, IsInt, Min, Max } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';
import { Type } from 'class-transformer';

export class ExtractionExpertDto {
  @IsString() @IsNotEmpty()
  userId!: string;

  @IsString() @IsNotEmpty()
  expertName!: string;

  @IsString() @IsNotEmpty()
  major!: string;

  @EmptyAsUndefined()
  @IsOptional() @IsBoolean()
  isLead?: boolean;

  /** 采购人代表标识（部门限定配额抽取的需求方代表；不得担任组长，不计入技术/经济专家 2/3 占比） */
  @EmptyAsUndefined()
  @IsOptional() @IsBoolean()
  isPurchaserRepresentative?: boolean;
}

export class ConfirmExtractionDto {
  @IsString() @IsNotEmpty()
  projectId!: string;

  @EmptyAsUndefined()
  @IsOptional()
  @IsArray() @ValidateNested({ each: true })
  @Type(() => ExtractionExpertDto)
  experts?: ExtractionExpertDto[];

  /** 候补专家列表（也会创建 BidExpert 记录，expertRole=候补） */
  @EmptyAsUndefined()
  @IsOptional() @IsArray() @ValidateNested({ each: true })
  @Type(() => ExtractionExpertDto)
  candidates?: ExtractionExpertDto[];

  /** 追加模式：不清空已有记录，只追加新专家（补选使用）。默认 false 时清空再写入（正选初次使用）。 */
  @EmptyAsUndefined()
  @IsOptional() @IsBoolean()
  append?: boolean;

  /** 公司白名单（2026-09-24）：抽取配置里各配额显式选择的公司（默认本公司，可跨公司）——
   *  确认复核时这些公司的专家放行；未传则回退操作人隔离视野（本公司） */
  @EmptyAsUndefined()
  @IsOptional() @IsArray() @IsString({ each: true })
  companyIds?: string[];

  /** P1-9：抽取模式快照（specialty_match/random/merit_best）——确认时载明，供抽取审计留痕 */
  @EmptyAsUndefined()
  @IsOptional() @IsIn(['specialty_match', 'random', 'merit_best'])
  extractMode?: string;

  /** F8（2026-12-03）：核定委员会席位数（向导抽取配置所选 3/5/7…）——确认时落 BidProject.committeeSeats，
   *  作为服务端不超编闸的权威来源；缺省不落（存量兼容，下次携带即补写） */
  @EmptyAsUndefined()
  @IsOptional() @IsInt() @Min(1) @Max(11)
  totalSeats?: number;

  /** 名额来源标记（2026-12-03）：'RE_EXTRACT'=开标确认页补抽——随本批写入专家行（显示层
   *  只认显式标记，不做「开标后加入」时间推断——主名单重抽的行创建时刻同样晚于开标时间，会全体误标） */
  @EmptyAsUndefined()
  @IsOptional() @IsIn(['RE_EXTRACT'])
  source?: string;
}
