import { IsBoolean, IsInt, Min, IsObject, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/**
 * 投标草稿与递交数据的服务端格式校验。
 * ValidationPipe 的 whitelist 会移除未声明装饰器的字段，每个透传字段均需装饰器。
 * splitFiles、clientDeks、envelope 使用 @IsObject() 保留嵌套结构。
 */
export class SaveBidDraftDto {
  /** 投标报价：数字字符串（前端口径 万元或元，≥10000 视为元），≤4 位小数 */
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsOptional()
  @Matches(/^\d{1,12}(\.\d{1,4})?$/, { message: '投标报价须为不超过 4 位小数的数字' })
  bidPrice?: string;

  /** 工期：自由文本（如「90 日历天」），只做长度校验 */
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value?.trim()))
  @IsOptional()
  @IsString()
  @Length(1, 50, { message: '工期须为 1-50 字符' })
  deliveryPeriod?: string;

  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsOptional() @IsString() @MaxLength(500) qualityCommitment?: string;
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsOptional() @IsString() @MaxLength(500) technicalFile?: string;
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsOptional() @IsString() @MaxLength(500) businessFile?: string;
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsOptional() @IsString() @MaxLength(500) coverLetter?: string;

  @IsOptional() @IsString() @MaxLength(64) technicalFileAssetId?: string;
  @IsOptional() @IsString() @MaxLength(64) businessFileAssetId?: string;
  @IsOptional() @IsString() @MaxLength(64) coverLetterAssetId?: string;
  @IsOptional() @IsString() @MaxLength(64) bidBondAssetId?: string;
  /** 完整/拆分模型别名（服务层 normalizeBidFileAssets 归一） */
  @IsOptional() @IsString() @MaxLength(64) fullBidFileAssetId?: string;
  @IsOptional() @IsString() @MaxLength(64) coverLetterFileAssetId?: string;

  /** 前端完整/拆分模型（服务层归一到三角色契约）——嵌套结构宽松放行 */
  @IsOptional() @IsObject() splitFiles?: { tech?: any; biz?: any; other?: any };
  /** E2EE 客户端加密密钥（assetId → "keyHex:ivHex:authTagHex"） */
  @IsOptional() @IsObject() clientDeks?: Record<string, string>;
  /** 附加唱标项草稿值（2026-12-14：仅存草稿态，正式提交随 V3Fields 加密并清零明文列） */
  @IsOptional() @IsObject() customFields?: Record<string, string>;
}

/** 递交在草稿字段之上增加双信封 v2 信封与证书签名（服务层验签） */
export class SubmitBidDto extends SaveBidDraftDto {
  @IsOptional() @IsObject() envelope?: any; // DualEnvelope（@water-erp/ukey 类型，仅类型引用避免循环依赖）
  @IsOptional() @IsString() @MaxLength(4096) signature?: string;
  /** 旧轨 SM2 抗抵赖签名对：服务层 signature+fileHash 联合触发验签——缺装饰器被剥落后验签静默跳过（SHA-256 hex=64） */
  @IsOptional() @IsString() @MaxLength(128) fileHash?: string;

  // ── SCCA dual-v3 轨（阶段2，2026-10-14）──
  @IsOptional() @IsString() @MaxLength(128) operationId?: string;
  @IsOptional() @IsString() @MaxLength(64) signatureFormat?: string; // 'scca-pkcs7-base64'
  @IsOptional() @IsString() @MaxLength(262144) signP7?: string;
  /** CAS 基线版本（服务端现值不符→409）——缺装饰器会被 whitelist 剥落致 CAS 死码（评审 I1） */
  @IsOptional() @IsInt() @Min(0) baseRevision?: number;
  /** 唱标字段配置 SHA-256 指纹（防陈旧表单提交，不符→409 OPENING_FIELD_CONFIG_CHANGED） */
  @IsOptional() @IsString() @Length(64, 64) openingFieldConfigHash?: string;
}

/** 回执签名提交（Task6）：旧轨 SM2 hex（空=免签 unsigned-legacy）或 dual-v3 P7 强签 */
export class SignReceiptDto {
  /** 旧轨 SM2 签名 hex；SCCA 全面适配后空=免签（向后兼容） */
  @IsOptional() @IsString() @MaxLength(512) signature?: string;
  // ── SCCA dual-v3（阶段2 Task6）──
  @IsOptional() @IsString() @MaxLength(128) operationId?: string;
  @IsOptional() @IsString() @MaxLength(64) signatureFormat?: string; // 'scca-pkcs7-base64'
  @IsOptional() @IsString() @MaxLength(262144) signP7?: string;
}
