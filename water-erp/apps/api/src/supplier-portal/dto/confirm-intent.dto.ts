import { IsArray, IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

const ALLOWED_AI_STATUSES = ['符合', '不符合', '待核实'] as const;

/** 确认参与意向时带回的一条勾选（2026-12-11 资格条款流转）：公告带资格条件条款时逐条带回 */
class ClauseAckDto {
  @IsString() @IsNotEmpty()
  clauseId!: string;

  @IsBoolean()
  checked!: boolean;

  /** AI 检验结论的客户端回传（符合 / 不符合 / 待核实；没检验可不带）——只作留痕，不参与判定 */
  @IsOptional() @IsString() @MaxLength(20) @IsIn(ALLOWED_AI_STATUSES)
  aiStatus?: string;
}

export class ConfirmIntentDto {
  @IsOptional() @IsArray() @ValidateNested({ each: true })
  @Type(() => ClauseAckDto)
  clauseAcks?: ClauseAckDto[];
}
