import { IsDateString, IsString, IsNotEmpty, IsEmail, IsOptional, ValidateNested, IsArray, ArrayMinSize, ArrayMaxSize, Matches, MaxLength, MinLength, Length, IsUUID, IsInt, Min } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';
import { Type, Transform } from 'class-transformer';
import { PASSWORD_PATTERN, PASSWORD_POLICY_MESSAGE } from '../../common/validators/password-strength';
import { RegisterContactDto } from './register-contact.dto';
import { CreateQualificationDto } from './create-qualification.dto';
import { RegisterBankAccountDto } from './register-bank-account.dto';
import { RegisterPerformanceDto } from './register-performance.dto';

export class RegisterSupplierDto {
  @IsString() @IsNotEmpty() @MaxLength(100)
  name: string;

  @IsString() @IsNotEmpty() @Matches(/^[0-9A-Z]{18}$/)
  creditCode: string;

  @IsString() @IsNotEmpty()
  enterpriseType: string;

  @IsString() @IsNotEmpty() @MaxLength(50)
  legalPerson: string;

  @IsString() @IsNotEmpty() @Matches(/^\d{17}[\dXx]$/, { message: '法定代表人身份证号须为 18 位' })
  legalPersonIdCard: string;

  @IsString() @IsNotEmpty()
  registeredAddress: string;

  @IsString() @IsNotEmpty()
  businessScope: string;

  // ── 注册 2.0：基本信息扩展 ──
  @IsString() @IsOptional() @MaxLength(255)
  logoUrl?: string;

  /** 机构代码 = 统一社会信用代码（同义字段，冗余存储）。登录用户名强制取 creditCode，此字段可不传 */
  @IsString() @IsOptional() @MaxLength(20)
  organizationCode?: string;

  @IsString() @IsOptional() @MaxLength(50)
  country?: string;

  @IsString() @IsOptional() @MaxLength(100)
  region?: string;

  @IsString() @IsOptional() @MaxLength(200)
  detailedAddress?: string;

  @IsString() @IsOptional() @MaxLength(50)
  registeredCapital?: string;

  @IsString() @IsOptional() @MaxLength(100)
  industry?: string;

  /** 企业注册成立日期（营业执照登记日期，ISO 日期字符串）。必填（2026-12-04 用户裁定）——
   *  前端向导步骤 1 原已必填，此处把 API 契约对齐；Excel 批量导入直调 service 不走校验管道，不受影响 */
  @IsDateString()
  establishedDate: string;

  /** 企业简介（trim 后 ≥50 字、≤1000 字）。必填（2026-12-04），下限 2026-12-14「全链同尺」裁定；
   *  Excel 批量导入直调 service 不走校验管道，不受影响（establishedDate 同款先例） */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @IsNotEmpty({ message: '企业简介不能为空' }) @Matches(/\S/, { message: '企业简介不能为空' })
  @MinLength(50, { message: '企业简介不能少于 50 字' }) @MaxLength(1000)
  companyProfile: string;

  /** 社保参保人数（2026-12-10 注册第 5 步企业信用必填，正整数）。必填——Excel 批量导入用
   *  as 断言直调 service 不走校验管道不受影响；service 侧 ?? null 兜底（导入无此列存空） */
  @IsInt()
  @Min(1)
  socialInsuranceHeadcount: number;

  @EmptyAsUndefined()
  @IsString() @IsOptional() @Matches(/^1[3-9]\d{9}$/, { message: '法人联系电话须为 11 位手机号' })
  legalPersonPhone?: string;

  @EmptyAsUndefined()
  @IsEmail() @IsOptional()
  companyEmail?: string;

  @IsString() @IsOptional() @MaxLength(200)
  companyWebsite?: string;

  @IsString() @IsOptional() @MaxLength(50)
  username?: string; // 已废弃：登录用户名强制取 organizationCode，此字段仅向后兼容保留

  @IsString() @IsNotEmpty() @MaxLength(50)
  displayName: string;

  @IsString() @IsNotEmpty() @Matches(PASSWORD_PATTERN, { message: PASSWORD_POLICY_MESSAGE })
  password: string;

  @EmptyAsUndefined()
  @IsEmail() @IsOptional()
  email?: string;

  @IsArray() @ValidateNested({ each: true }) @Type(() => RegisterContactDto)
  contacts: RegisterContactDto[];

  /** P1-13：注册手机验证——主联系人手机号（须与短信验证码目标一致） */
  @IsString() @IsNotEmpty() @Matches(/^1\d{10}$/)
  registrationPhone: string;

  /** 归属公司名称（62 家名单选择；companyId 未命中/缺省时按此名称自动建档——resolveSupplierCompany） */
  @IsOptional() @IsString() @MaxLength(128)
  companyName?: string;
  /** 归属公司主数据 id：可选（2026-10-14 修复）。注册页 62 家名单多数不在既有主数据，
   *  前端 find 不到 id 传 undefined——此前 @IsNotEmpty 必填导致这类选择 400「归属公司为必选项」
   *  （用户实测临时注册提交报错的根因）。归属解析与建档兜底在 service 层，两者全缺才 400。 */
  @IsOptional() @IsString() @MaxLength(64)
  companyId?: string;

  @IsString() @IsNotEmpty() @Length(6, 6)
  registrationCode: string;

  /**
   * 注册会话 token（2026-10-09 主轨）：步骤 0 已验证消费验证码后签发，向导上传与最终提交凭它走完。
   * 与 registrationCode 二选一；两者都缺省走既有验证码轨（e2e/内部导入兼容）。
   */
  @IsString() @IsOptional() @MaxLength(128)
  registrationToken?: string;

  @IsArray() @ValidateNested({ each: true }) @Type(() => CreateQualificationDto)
  qualifications: CreateQualificationDto[];

  /** 银行账户（选填，可多项） */
  @EmptyAsUndefined()
  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => RegisterBankAccountDto)
  bankAccounts?: RegisterBankAccountDto[];

  /** 主体业绩（选填，可多项，每项须含证明材料） */
  @EmptyAsUndefined()
  @IsArray() @IsOptional() @ValidateNested({ each: true }) @Type(() => RegisterPerformanceDto)
  performances?: RegisterPerformanceDto[];

  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(20, { each: true })
  tags: string[];
}