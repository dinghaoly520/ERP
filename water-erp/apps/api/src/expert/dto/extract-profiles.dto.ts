import { IsArray, IsOptional, IsString } from 'class-validator';

/**
 * 批量画像的请求体（2026-12-08 审计第 4 处）。
 *
 * 必须是带装饰器的类：全局校验管道对内联类型（形如 `{ projectId?: string }`）不校验——
 * 终审实证过，项目编号包在数组里发来，公司闸判断不了类型就放行，处理器再把它强转成文本
 * （公司闸那一侧也已改成拒绝）。
 *
 * `projectId` 这里只管类型：没带、null 与空串留给处理器回 PROJECT_ID_REQUIRED（业务码不变）。
 */
export class ExtractionProfilesDto {
  @IsOptional()
  @IsString({ message: '项目编号应为文本' })
  projectId?: string;

  @IsOptional()
  @IsArray({ message: '人员名单应为文本列表' })
  @IsString({ each: true, message: '人员名单应为文本列表' })
  userIds?: string[];
}
