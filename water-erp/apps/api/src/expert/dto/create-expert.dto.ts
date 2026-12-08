import { IsString, IsNotEmpty, IsOptional, IsEmail, MinLength, ValidationArguments, ValidationOptions, registerDecorator } from 'class-validator';
import { Transform } from 'class-transformer';
import {
  EXPERT_ID_NUMBER_RE,
  ID_NUMBER_INVALID_MESSAGE,
  expertIdNumberProblem,
} from '../expert-id-number.util';

/** 身份证号必填且格式合规（2026-12-08 审计第 4 处）：没填、格式不对各只出一句。
 *  没有叠「是文本 + 不为空 + 匹配」三个校验器——它们会一起报，一句话的事出三行。 */
export function IsExpertIdNumber(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object, propertyName) => {
    registerDecorator({
      name: 'isExpertIdNumber',
      target: object.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      validator: {
        validate: (value: unknown) => typeof value === 'string' && EXPERT_ID_NUMBER_RE.test(value.trim()),
        defaultMessage: (args: ValidationArguments) =>
          expertIdNumberProblem(args.value as string | null | undefined)?.message ?? ID_NUMBER_INVALID_MESSAGE,
      },
    });
  };
}

export class CreateExpertDto {
  @IsOptional()
  @IsString() @IsNotEmpty()
  /** 登录账号；缺省=姓名（2026-11-09 用户裁定：专家默认以姓名+身份证号登录，
   *  录入界面与 CSV 模板已删账号/密码字段——显式传值仍兼容旧调用方） */
  username?: string;

  @IsString() @IsNotEmpty()
  displayName!: string;

  @IsOptional()
  @IsString() @MinLength(6)
  /** 登录口令；缺省=身份证号（身份证号必填，所以不再有别的回退） */
  password?: string;

  @IsString() @IsNotEmpty()
  specialty!: string;

  @IsOptional() @IsString() title?: string;
  /** 执业资格（2026-11-04 与职称分列）：标准全称顿号分隔，service 层逐项校验 */
  @IsOptional() @IsString() qualifications?: string;
  /** 归属公司（2026-10-15 录入收窄 admin 后的工作单位选择器）：给定则以该公司为归属与工作单位，未给定回退操作人公司快照 */
  @IsOptional() @IsString() companyId?: string;
  @IsOptional() @IsString() employer?: string;
  @IsOptional() @IsString() departmentName?: string;
  @IsOptional() @IsString() phone?: string;
  /** 身份证号（必填，2026-12-08 审计第 4 处）：15 位数字或 18 位（末位可为 X）；口令缺省等于它，首尾空格先去掉 */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsExpertIdNumber()
  idNumber!: string;
  @IsOptional() @IsString() ethnicity?: string;
  @IsOptional() @IsString() education?: string;
  @IsOptional() @IsString() licenseNo?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() notes?: string;
}
