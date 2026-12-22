import { IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, registerDecorator, type ValidationOptions } from 'class-validator';
import { Transform } from 'class-transformer';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';
import { isRealCalendarDate } from '../contract-verify.util';

/** 合同校验（spec 2026-12-22-contract-verify-design §2.1）三个写端点的请求体 */

/** 发起校验：选当前轮「合同」步骤里的一份附件作合同正本（轮次取项目当前轮，不由前端传） */
export class ContractVerifyDto {
  @IsString()
  @IsNotEmpty({ message: '请选择合同正本。' })
  masterAttachmentId!: string;
}

/** YYYY-MM-DD 且是真实日历日（2026-02-30 不行）——签订时间用，与 contract-verify.util 的归一同一把尺 */
function IsCalendarDate(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isCalendarDate',
      target: object.constructor,
      propertyName,
      options: { message: '签订时间应为 YYYY-MM-DD 格式的有效日期。', ...validationOptions },
      validator: {
        validate: (value: unknown) => typeof value === 'string' && isRealCalendarDate(value),
      },
    });
  };
}

/** 确认写入：字段都是可编辑文本域回传值——只写传了且非空的；金额是数字，签订时间是 date 控件原文 */
export class ContractVerifyConfirmDto {
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  contractNumber?: string;

  /** 文本域回传的可能是数字串（"123.45"）：转成数字再校验；空串按未填，转不出数字的原样交给校验器报错 */
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value === '' ? undefined : value;
    const t = value.trim();
    if (t === '') return undefined;
    const n = Number(t);
    return Number.isFinite(n) ? n : value;
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  contractAmount?: number;

  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  @MaxLength(800)
  paymentPerformance?: string;

  /** 合同签订时间（2026-12-22）：date 控件原文 YYYY-MM-DD，落 DateTime 列时按北京零点构造 */
  @EmptyAsUndefined()
  @IsOptional()
  @IsString()
  @IsCalendarDate()
  contractSignDate?: string;
}

/** 人工确认通过：模型误判的兜底，理由必填并进审计 */
export class ContractVerifyManualPassDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: '请填写人工确认通过的理由。' })
  @MaxLength(200, { message: '理由不超过 200 字。' })
  reason!: string;
}
