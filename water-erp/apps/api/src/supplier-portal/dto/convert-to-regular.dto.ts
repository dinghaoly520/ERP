import { IsString, IsNotEmpty, MaxLength, IsArray, ValidateNested, IsOptional, IsBoolean, ArrayMinSize, ArrayMaxSize, Matches, IsInt } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';
import { Type } from 'class-transformer';

/**
 * 临时供应商转正入参（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：
 * 完整口径 = 正式注册六步去掉「身份与账号」后的全部必填项。这里只做形状校验（类型/数组），
 * 「齐不齐」由 convert-to-regular.util 的校验器逐项点名——DTO 上标必填只会得到一句泛泛的
 * 「该项不能为空」，供应商看不出缺的是哪一项。
 */

class ConvertContactDto {
  @IsString() @IsNotEmpty()
  name: string;

  @IsString() @IsNotEmpty()
  phone: string;

  @IsString() @IsOptional()
  gender?: string;

  @IsString() @IsOptional()
  idCard?: string;

  @IsString() @IsOptional()
  email?: string;

  @EmptyAsUndefined()
  @IsBoolean() @IsOptional()
  isPrimary?: boolean;

  @IsString() @IsOptional()
  position?: string;
}

class ConvertQualificationDto {
  @IsString() @IsNotEmpty()
  type: string;   // 资质类型

  @IsString() @IsNotEmpty()
  name: string;   // 资质名称

  @IsString() @IsOptional()
  fileUrl?: string;

  /** 附加材料 [{name,url}]（法定代表人身份证国徽面等） */
  @IsArray() @IsOptional()
  attachments?: { name?: string; url: string }[];

  @IsString() @IsOptional()
  validFrom?: string;

  @IsString() @IsOptional()
  validTo?: string;
}

class ConvertBankAccountDto {
  @IsString() @IsOptional()
  accountName?: string;

  @IsString() @IsOptional()
  bankName?: string;

  @IsString() @IsOptional()
  bankBranch?: string;

  @IsString() @IsOptional()
  accountNo?: string;

  @EmptyAsUndefined()
  @IsBoolean() @IsOptional()
  isDefault?: boolean;
}

class ConvertPerformanceDto {
  @IsString() @IsOptional()
  projectName?: string;

  @IsString() @IsOptional()
  clientName?: string;

  @IsString() @IsOptional()
  contractAmount?: string;

  @IsString() @IsOptional()
  signDate?: string;

  @IsString() @IsOptional()
  description?: string;

  /** 证明材料 [{name,url,kind}]（kind 与注册入库同构：三张必传页 + proof + payment） */
  @IsArray() @IsOptional()
  proofFiles?: { name: string; url: string; kind?: string }[];
}

export class ConvertToRegularDto {
  /** 载荷版本：当前版本才按完整口径校验；缺省 = 旧弹窗形状（提交一律拒，审批按旧口径放行） */
  @IsInt() @IsOptional()
  schemaVersion?: number;

  @IsString() @IsNotEmpty()
  enterpriseType: string;

  @IsString() @IsNotEmpty() @MaxLength(50)
  legalPerson: string;

  /** B2-4（2026-09-30）：与正式注册同口径——法定代表人身份证号（18 位）+ 扫描件；
   *  此前转正链路不采集，临时转正供应商永久缺这份「注册必传」材料。 */
  @IsString() @IsNotEmpty() @Matches(/^\d{17}[\dXx]$/, { message: '法定代表人身份证号须为 18 位' })
  legalPersonIdCard: string;

  /** 旧形状的单文件扫描件地址；完整口径下正反面在 qualifications 的法定代表人身份证行（主文件 + attachments） */
  @IsString() @IsOptional()
  legalIdFileUrl?: string;

  @IsString() @IsNotEmpty()
  registeredAddress: string;

  @IsString() @IsNotEmpty()
  businessScope: string;

  @IsString() @IsNotEmpty()
  creditCode: string; // 统一社会信用代码（转正时可修正临时注册时的错填）

  // ── 完整口径新增（2026-12-10）：齐不齐由校验器点名 ──
  @EmptyAsUndefined() @IsString() @IsOptional()
  country?: string;

  @EmptyAsUndefined() @IsString() @IsOptional()
  region?: string;

  @EmptyAsUndefined() @IsString() @IsOptional()
  detailedAddress?: string;

  @EmptyAsUndefined() @IsString() @IsOptional()
  industry?: string;

  @EmptyAsUndefined() @IsString() @IsOptional()
  establishedDate?: string;

  /** 数字（不带单位）；入库形态与注册一致（拼「万元」） */
  @EmptyAsUndefined() @IsString() @IsOptional()
  registeredCapital?: string;

  @EmptyAsUndefined() @IsString() @IsOptional() @MaxLength(1000)
  companyProfile?: string;

  @IsString() @IsOptional()
  logoUrl?: string;

  @IsString() @IsOptional()
  legalPersonPhone?: string;

  @IsString() @IsOptional()
  companyEmail?: string;

  @IsString() @IsOptional()
  companyWebsite?: string;

  @IsInt() @IsOptional()
  socialInsuranceHeadcount?: number;

  @IsArray() @ValidateNested({ each: true }) @Type(() => ConvertContactDto)
  contacts: ConvertContactDto[];

  @IsArray() @ValidateNested({ each: true }) @Type(() => ConvertQualificationDto)
  qualifications: ConvertQualificationDto[];

  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => ConvertBankAccountDto)
  bankAccounts?: ConvertBankAccountDto[];

  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => ConvertPerformanceDto)
  performances?: ConvertPerformanceDto[];

  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(20, { each: true })
  tags: string[];
}
