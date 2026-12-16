import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { stripComments } from '../../test/helpers/strip-comments';
import { decryptPasswordVault, encryptPasswordVaultFor } from './password-vault.util';

/** 口令副本只给供应商账号（审计第 6 处 P5-2）：各写入点共用这一处判断，不在调用方各写一遍 */

describe('encryptPasswordVaultFor', () => {
  const ORIGINAL_SECRET = process.env.PASSWORD_VIEW_SECRET;
  beforeAll(() => { process.env.PASSWORD_VIEW_SECRET = 'unit-test-view-secret'; });
  afterAll(() => {
    if (ORIGINAL_SECRET === undefined) delete process.env.PASSWORD_VIEW_SECRET;
    else process.env.PASSWORD_VIEW_SECRET = ORIGINAL_SECRET;
  });

  it.each(['admin', 'leader', 'staff', 'bid_host', 'bid_expert', 'internal_user', undefined])(
    '非供应商账号（%s）→ 不存副本',
    (role) => {
      expect(encryptPasswordVaultFor(role, 'Passw0rd123')).toBeNull();
    },
  );

  it('供应商账号 → 存密文，能解回原密码', () => {
    const vault = encryptPasswordVaultFor('supplier', 'Passw0rd123');

    expect(vault).toEqual(expect.any(String));
    expect(vault).not.toContain('Passw0rd123');
    expect(decryptPasswordVault(vault)).toBe('Passw0rd123');
  });

  it('没配密钥 → 供应商账号也不存（与原加密函数的降级行为一致）', () => {
    const saved = process.env.PASSWORD_VIEW_SECRET;
    delete process.env.PASSWORD_VIEW_SECRET;
    try {
      expect(encryptPasswordVaultFor('supplier', 'Passw0rd123')).toBeNull();
    } finally {
      process.env.PASSWORD_VIEW_SECRET = saved;
    }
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
