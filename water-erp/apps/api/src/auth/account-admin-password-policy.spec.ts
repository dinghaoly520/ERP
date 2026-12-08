import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateAccountDto, ResetPasswordDto } from './account-admin.controller';

/**
 * 账号管理口令策略（2026-12-08 用户裁定「优化和统一」）：
 * 管理员代建账号 / 重置密码与自助注册同一口径——≥8 位，且包含大写字母、小写字母、
 * 数字、特殊字符中的至少 3 种（PASSWORD_PATTERN，@water-erp/shared 单一实现；
 * 推翻旧 @MinLength(6)——管理端代设的弱口令同样会被撞库）。
 */
const createPayload = {
  username: 'cgzx-temp01',
  displayName: '张三',
  password: 'Passw0rd123',
  role: 'staff',
  company: '四川水发勘测设计研究有限公司',
};

describe('账号管理 — 口令策略（≥8 位且大写/小写/数字/特殊字符 ≥3 类）', () => {
  it.each([
    ['Passw0rd123', true], // 大写+小写+数字 3 类（中）→ 过
    ['Test1234!', true], // 4 类（强）→ 过
    ['passw0rd123', false], // 旧「字母+数字」两类口径可过 → 拒
    ['123456', false], // 旧 @MinLength(6) 下限值：纯数字 → 拒
    ['passw0r', false], // 7 位（长度不足）→ 拒
    ['Ab1!', false], // 种类够 4 类但长度不足 → 拒
    [' password1', false], // 空格不计特殊字符，仅小写+数字 2 类 → 拒
    ['password', false], // 纯字母 → 拒
    ['12345678', false], // 纯数字 → 拒
  ])('password %p → %p', async (password, shouldPass) => {
    for (const dtoClass of [CreateAccountDto, ResetPasswordDto]) {
      const dto = plainToInstance(dtoClass, { ...createPayload, password });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'password')).toBe(!shouldPass);
    }
  });

  it('其余字段规则不受影响（缺用户名/姓名/角色仍被拒）', async () => {
    const errors = await validate(plainToInstance(CreateAccountDto, { password: 'Passw0rd123' }));
    expect(errors.map((e) => e.property).sort()).toEqual(['displayName', 'role', 'username']);
  });
});
