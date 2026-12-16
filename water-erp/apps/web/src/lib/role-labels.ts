import type { AuthRole } from '@/lib/api/auth';
import { ROLE_LABEL } from '@water-erp/shared';

/** 角色名——共享包单源，与接口日志里叫同一个名字 */
export const ROLE_LABELS: Record<AuthRole, string> = ROLE_LABEL;
