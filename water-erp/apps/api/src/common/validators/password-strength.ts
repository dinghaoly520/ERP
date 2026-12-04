/**
 * 口令强度统一策略（CTS-EBS01 4.8 → 2026-12-04 用户裁定升级）：
 * ≥8 位，且包含大写字母、小写字母、数字、特殊字符中的至少 3 种（存量口令不受影响，仅约束新注册与改密）。
 * 单一实现在 @water-erp/shared（DTO 闸正则与界面「弱/中/强」强度条同源，互证用例在 shared __tests__）；
 * 此处转发以保持既有 import 路径稳定（auth 注册 / 供应商正式与临时注册 / 改密与重置申请）。
 */
export { PASSWORD_PATTERN, PASSWORD_POLICY_MESSAGE } from '@water-erp/shared';
