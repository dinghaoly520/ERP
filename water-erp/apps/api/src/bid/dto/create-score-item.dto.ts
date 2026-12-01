import { IsEnum, IsString, IsNotEmpty, IsNumber, Min, Max, IsOptional } from 'class-validator';
import { EmptyAsUndefined } from '../../common/decorators/empty-as-undefined.decorator';
import { ScoreCategory } from '@prisma/client';

export class CreateScoreItemDto {
  @IsEnum(ScoreCategory)
  category: ScoreCategory;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsNumber()
  @Min(0)
  @Max(9999.9)
  maxScore: number;

  @EmptyAsUndefined()
  @IsString()
  @IsOptional()
  scoringCriteria?: string;

  @EmptyAsUndefined()
  @IsString()
  @IsOptional()
  evidenceHint?: string;
}
