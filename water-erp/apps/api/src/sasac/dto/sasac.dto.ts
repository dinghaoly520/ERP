import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

/** 发布入参（2026-11-30 spec §4）：三张表的行；只声明表格列——whitelist 自动剥除 id / archived / steps / isTemporary。
 *  字符串列上限放宽到 4000，指标库长度由完备性检查判定（超长=未完备项，不是 400）；
 *  数值列用 @Allow 放行任意标量（空串=未填写），类型由完备性检查判定。
 *  三表必填、不给默认值（= [] 会让缺键在 transform 后通过 @IsArray，把空表发布出去）：缺键 → 400。 */

const MAX_ROWS = 20_000;

export class SasacProjectRowDto {
  @IsOptional() @IsString() @MaxLength(4000) name?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserName?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) contact?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) category?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) method?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publishForm?: string | null;
  @IsOptional() @Allow() budgetAmount?: string | number | null;
  @IsOptional() @Allow() awardAmount?: string | number | null;
  @IsOptional() @IsString() @MaxLength(4000) procurementDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) awardDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) centralized?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) salePeriodOk?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) salePeriodNote?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publicityPeriodOk?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) publicityPeriodNote?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) wonSupplierName?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) wonSupplierCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) stage?: string | null;
}

export class SasacSupplierRowDto {
  @IsOptional() @IsString() @MaxLength(4000) name?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) creditCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) mainBusiness?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) foundingDate?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) industry?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) profile?: string | null;
  @IsOptional() @Allow() registeredCapital?: string | number | null;
}

export class SasacOrgTreeRowDto {
  @IsOptional() @IsString() @MaxLength(4000) creditCode?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) purchaserId?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) parentId?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) groupId?: string | null;
}

export class SasacPublishDto {
  @IsOptional() @IsString() @MaxLength(64) companyId?: string;

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacProjectRowDto)
  projects!: SasacProjectRowDto[];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacSupplierRowDto)
  suppliers!: SasacSupplierRowDto[];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @ValidateNested({ each: true }) @Type(() => SasacOrgTreeRowDto)
  orgTree!: SasacOrgTreeRowDto[];
}

/** 水利厅三张表（行形状由 sasac-profiles 列定义在服务端归一校验，此处只约束数组与规模） */
export class SasacPublishProfileDto extends SasacPublishDto {
  @IsOptional() @IsString() @MaxLength(16) profile?: string; // SASAC（默认）| SHUILI

  @IsArray() @ArrayMaxSize(MAX_ROWS) @IsOptional()
  shuiliProjects?: object[];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @IsOptional()
  shuiliProcess?: object[];

  @IsArray() @ArrayMaxSize(MAX_ROWS) @IsOptional()
  shuiliSuppliers?: object[];
}

export class SasacPublishConfirmDto extends SasacPublishProfileDto {
  @IsOptional() @IsBoolean() confirmIncomplete?: boolean;
}
