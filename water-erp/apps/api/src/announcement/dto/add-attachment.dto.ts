/**
 * 公告附件挂载请求体（2026-11-24 审计第 5 处）——原为 controller 内联类型（ValidationPipe 对内联类型零校验）。
 * 这里只管请求体形状；能不能挂由服务端的挂载收编闸判定（本人上传、公告类目、未被引用）。
 */
import { IsString, IsNotEmpty, IsOptional, MaxLength } from 'class-validator';

export class AddAnnouncementAttachmentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  fileAssetId: string;

  @IsString() @IsOptional() @MaxLength(255)
  title?: string;
}
