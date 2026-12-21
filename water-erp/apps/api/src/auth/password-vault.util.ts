import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { INTERNAL_ROLES } from './auth-scope';

/**
 * 存档密码副本（User.passwordVault）。
 * AES-256-GCM（key = sha256(PASSWORD_VIEW_SECRET)）；密钥未配置时不写入也不可读（退化为纯 bcrypt，功能静默降级）。
 *
 * 归谁存、谁能看 = 供应商账号与内部账号（四类内部角色、待审核的内部注册），专家账号不存。
 * 这是用户拍板的产品决策（admin 可查看工作人员的存档密码），不是默认安全形态：2026-09-14 上线时对内部账号也写；
 * 审计报告 2026-11-23 的 P5-1 据此在 12-15 收窄成只给供应商——:3005「改密」窗口从此对任何账号都不再显示原密码；
 * 2026-12-21 用户裁定恢复。审计再提，改口径须用户裁定，别当成漏洞「修」掉。
 */
export function encryptPasswordVault(plain: string): string | undefined {
  const secret = process.env.PASSWORD_VIEW_SECRET;
  if (!secret || !plain) return undefined;
  const key = createHash('sha256').update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

/** 口令副本归谁，只在这一处判断：供应商账号、四类内部角色、待审核的内部注册；专家账号不存
 *  （没有查看入口，口令又是身份证号）。各写入点经 encryptPasswordVaultFor 共用这一处判断。 */
export function keepsPasswordVault(role: string | null | undefined): boolean {
  return role === 'supplier' || role === 'internal_user' || (INTERNAL_ROLES as readonly string[]).includes(role ?? '');
}

/** 带角色存副本：归不归它存看 keepsPasswordVault；不存的账号（专家、缺角色）返回 null。
 *  本来就只服务供应商账号的注册链路仍直接用 encryptPasswordVault。 */
export function encryptPasswordVaultFor(role: string | null | undefined, plain: string): string | null {
  return keepsPasswordVault(role) ? encryptPasswordVault(plain) ?? null : null;
}

export function decryptPasswordVault(vault: string | null | undefined): string | null {
  if (!vault) return null;
  const secret = process.env.PASSWORD_VIEW_SECRET;
  if (!secret) return null;
  const [ivB64, tagB64, dataB64] = vault.split('.');
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    const key = createHash('sha256').update(secret).digest();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null; // 密钥轮换/数据损坏 → 视为不可读，不抛错
  }
}
