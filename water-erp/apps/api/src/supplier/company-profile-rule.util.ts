import { BadRequestException } from '@nestjs/common';

/** 企业简介长度尺（2026-12-14 用户裁定「全链同尺」）：trim 后 ≥50、≤1000。
 *  注册/补正走 DTO 装饰器、转正走 convert-to-regular.util 的 inline 检查、
 *  资料变更走本函数——supplier.service 与 supplier-portal.service 两个 createChangeRequest
 *  （直连/门户两条提交路由，各自独立实现）各一处调用。 */
export const COMPANY_PROFILE_MIN = 50;
export const COMPANY_PROFILE_MAX = 1000;

export function assertCompanyProfileAcceptable(value: string): void {
  const v = value.trim();
  if (v.length < COMPANY_PROFILE_MIN) {
    throw new BadRequestException({ error: `企业简介不能少于 ${COMPANY_PROFILE_MIN} 字`, code: 'COMPANY_PROFILE_TOO_SHORT' });
  }
  if (v.length > COMPANY_PROFILE_MAX) {
    throw new BadRequestException({ error: `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`, code: 'COMPANY_PROFILE_TOO_LONG' });
  }
}
