import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { INTERNAL_ROLES } from './auth-scope';
import { decryptPasswordVault, encryptPasswordVaultFor, keepsPasswordVault } from './password-vault.util';

/**
 * 口令副本归供应商与内部账号，专家账号不存（2026-12-21 用户裁定恢复；12-15 审计整改曾收窄成只给供应商）：
 * 归谁只有 keepsPasswordVault 一处判断，各写入点经 encryptPasswordVaultFor 共用，不在调用方各写一遍
 */

describe('encryptPasswordVaultFor', () => {
  const ORIGINAL_SECRET = process.env.PASSWORD_VIEW_SECRET;
  beforeAll(() => { process.env.PASSWORD_VIEW_SECRET = 'unit-test-view-secret'; });
  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.PASSWORD_VIEW_SECRET;
    else process.env.PASSWORD_VIEW_SECRET = ORIGINAL_SECRET;
  });

  it.each(['admin', 'leader', 'staff', 'bid_host', 'internal_user', 'supplier'])(
    '%s 账号 → 存密文，能解回原密码',
    (role) => {
      const vault = encryptPasswordVaultFor(role, 'Passw0rd123');

      expect(vault).toEqual(expect.any(String));
      expect(vault).not.toContain('Passw0rd123');
      expect(decryptPasswordVault(vault)).toBe('Passw0rd123');
    },
  );

  it.each(['bid_expert', undefined])('专家账号或缺角色（%s）→ 不存副本', (role) => {
    expect(encryptPasswordVaultFor(role, 'Passw0rd123')).toBeNull();
  });

  it('没配密钥 → 谁都不存（与原加密函数的降级行为一致）', () => {
    const saved = process.env.PASSWORD_VIEW_SECRET;
    delete process.env.PASSWORD_VIEW_SECRET;
    try {
      expect(encryptPasswordVaultFor('supplier', 'Passw0rd123')).toBeNull();
      expect(encryptPasswordVaultFor('staff', 'Passw0rd123')).toBeNull();
    } finally {
      process.env.PASSWORD_VIEW_SECRET = saved;
    }
  });
});

describe('keepsPasswordVault', () => {
  it('供应商、四类内部角色、待审核的内部注册 → 存；专家、空、缺、未知角色 → 不存', () => {
    expect(['supplier', ...INTERNAL_ROLES, 'internal_user'].every((role) => keepsPasswordVault(role))).toBe(true);
    expect(['bid_expert', '', undefined, null, 'root'].map((role) => keepsPasswordVault(role))).toEqual([false, false, false, false, false]);
  });
});

/**
 * 写入点绊线（读源码）：直接调 encryptPasswordVault（不看角色）的，只许是两条只服务供应商账号的
 * 注册链路；别处要存副本一律走 encryptPasswordVaultFor(角色, 口令)——新加写入点照此接入。
 */
describe('口令副本写入点', () => {
  const SRC_ROOT = join(__dirname, '..');
  const DIRECT_CALL = /(?<![A-Za-z])encryptPasswordVault\(/g;
  const countDirect = (source: string) => (stripComments(source).match(DIRECT_CALL) ?? []).length;

  it('判法带阳性对照：直接调用数得出来，带角色的不算，注释里的也不算', () => {
    expect(countDirect("a = encryptPasswordVault(x); b = encryptPasswordVaultFor('staff', y); // encryptPasswordVault(z)")).toBe(1);
    expect(countDirect("b = encryptPasswordVaultFor('supplier', y);")).toBe(0);
  });

  it('源码里只剩 supplier.service（三处注册）与 supplier-portal.service（自助改密）直接调用', () => {
    const hits: Record<string, number> = {};
    const entries = readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) continue;
      if (entry.name === 'password-vault.util.ts') continue; // 定义本身
      const file = join(entry.parentPath, entry.name);
      const n = countDirect(readFileSync(file, 'utf8'));
      if (n) hits[relative(SRC_ROOT, file)] = n;
    }

    expect(hits).toEqual({
      'supplier/supplier.service.ts': 3,
      'supplier-portal/supplier-portal.service.ts': 1,
    });
  });
});
