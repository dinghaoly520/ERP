import { IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';

/** 合同校验（spec 2026-12-22-contract-verify-design §2.1）三个写端点的请求体 */

/** 发起校验：选当前轮「合同」步骤里的一份附件作合同正本（轮次取项目当前轮，不由前端传） */
export class ContractVerifyDto {
  @IsString()
  @IsNotEmpty({ message: '请选择合同正本。' })
  masterAttachmentId!: string;
}

/** 确认写入：三字段都是可编辑文本域回传值——只写传了且非空的；金额是数字 */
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
}

/** 人工确认通过：模型误判的兜底，理由必填并进审计 */
export class ContractVerifyManualPassDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: '请填写人工确认通过的理由。' })
  @MaxLength(200, { message: '理由不超过 200 字。' })
  reason!: string;
}
