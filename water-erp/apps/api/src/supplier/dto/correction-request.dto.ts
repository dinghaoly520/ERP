import { IsString, IsNotEmpty, Matches, Length, MaxLength, MinLength, IsOptional, IsArray, ValidateNested, ArrayMinSize, ArrayMaxSize, IsEmail, IsDateString, IsUUID, IsInt, Min } from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { RegisterContactDto } from './register-contact.dto';
import { CreateQualificationDto } from './create-qualification.dto';
import { RegisterBankAccountDto } from './register-bank-account.dto';
import { RegisterPerformanceDto } from './register-performance.dto';

export class CorrectionRequestDto {
  @IsString() @IsNotEmpty() @MaxLength(100) name: string;
  @IsString() @IsNotEmpty() @Matches(/^[0-9A-Z]{18}$/) creditCode: string;
}

export class CorrectionVerifyDto extends CorrectionRequestDto {
  @IsString() @IsNotEmpty() @Length(6, 6) code: string;
}

/** 撤销申请发码（2026-11-30）：供应商须填写注册时的手机号（= 主联系人手机号），不符不发码 */
export class WithdrawRequestDto extends CorrectionRequestDto {
  @IsString() @IsNotEmpty() @Matches(/^1[3-9]\d{9}$/, { message: '手机号格式不正确' }) phone: string;
}

export class CorrectionSubmitDto {
  @IsString() @IsNotEmpty() @MaxLength(128) token: string;
  @IsString() @IsNotEmpty() @MaxLength(100) name: string;
  @IsString() @IsNotEmpty() @Matches(/^[0-9A-Z]{18}$/) creditCode: string; // 锁定不可改

  @IsString() @IsNotEmpty() enterpriseType: string;
  @IsString() @IsNotEmpty() @MaxLength(50) legalPerson: string;
  @IsString() @IsNotEmpty() @Matches(/^\d{17}[\dXx]$/) legalPersonIdCard: string;
  @IsString() @IsNotEmpty() registeredAddress: string;
  @IsString() @IsNotEmpty() businessScope: string;

  @IsString() @IsOptional() @MaxLength(255) logoUrl?: string;
  @IsString() @IsOptional() @MaxLength(50) country?: string;
  @IsString() @IsOptional() @MaxLength(100) region?: string;
  @IsString() @IsOptional() @MaxLength(200) detailedAddress?: string;
  @IsString() @IsOptional() @MaxLength(50) registeredCapital?: string;
  @IsString() @IsOptional() @MaxLength(100) industry?: string;
  @IsDateString() @IsOptional() establishedDate?: string;
  /** 企业简介（2026-12-14 全链同尺）：可选，提供了就须 trim 后 ≥50 字、≤1000 字 */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @IsOptional() @MinLength(50, { message: '企业简介不能少于 50 字' }) @MaxLength(1000) companyProfile?: string;
  /** 社保参保人数（2026-12-10 企业信用步；补正由前端必填，DTO 可选防旧壳无值） */
  @IsInt() @Min(1) @IsOptional()
  socialInsuranceHeadcount?: number;
  @IsString() @IsOptional() @Matches(/^1[3-9]\d{9}$/, { message: '法定代表人联系电话须为 11 位手机号' }) legalPersonPhone?: string;
  @IsEmail() @IsOptional() companyEmail?: string;
  @IsString() @IsOptional() @MaxLength(200) companyWebsite?: string;
  @IsString() @IsOptional() @MaxLength(128) companyName?: string;
  @IsOptional() @IsString() @MaxLength(64) companyId?: string;

  @IsArray() @ValidateNested({ each: true }) @Type(() => RegisterContactDto) contacts: RegisterContactDto[];
  @IsArray() @ValidateNested({ each: true }) @Type(() => CreateQualificationDto) qualifications: CreateQualificationDto[];
  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => RegisterBankAccountDto) bankAccounts?: RegisterBankAccountDto[];
  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => RegisterPerformanceDto) performances?: RegisterPerformanceDto[];
  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(20, { each: true }) tags: string[];
}

export class WithdrawSubmitDto {
  @IsString() @IsNotEmpty() @MaxLength(128) token: string;
  @IsString() @IsNotEmpty() @MaxLength(100) name: string;
  @IsString() @IsNotEmpty() @Matches(/^[0-9A-Z]{18}$/) creditCode: string; // 锁定不可改
}
