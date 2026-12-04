import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_CHAR_TYPES,
  PASSWORD_PATTERN,
  PASSWORD_LEVEL_LABEL,
  PASSWORD_LEVEL_ORDER,
  passwordLevel,
  isPasswordAcceptable,
} from '../password-strength';

test('等级判定：弱＝长度不足或种类不足；中＝达标且恰 3 类；强＝4 类或 ≥12 位', () => {
  // 弱——长度不足（种类再全也不行）
  assert.equal(passwordLevel('Ab1!'), 'weak');
  // 弱——旧策略（≥8 位含字母数字）可过、新策略不再放行的 2 类口令
  assert.equal(passwordLevel('passw0rd123'), 'weak');
  assert.equal(passwordLevel('abcdefgh1'), 'weak');
  assert.equal(passwordLevel('!@#$%^&*'), 'weak'); // 仅特殊字符 1 类
  // 中——8–11 位且恰 3 类
  assert.equal(passwordLevel('Test1234'), 'medium');
  assert.equal(passwordLevel('Abcde12345'), 'medium');
  assert.equal(passwordLevel('PASSWD!#12'), 'medium');
  // 强——8 位起即 4 类
  assert.equal(passwordLevel('Test1234!'), 'strong');
  assert.equal(passwordLevel('Water@2026'), 'strong');
  // 强——12 位及以上且 ≥3 类
  assert.equal(passwordLevel('Test123456789'), 'strong');
});

test('「中」及以上才可用（注册/改密唯一强度闸，2026-12-04 用户裁定）', () => {
  assert.equal(isPasswordAcceptable(''), false);
  assert.equal(isPasswordAcceptable('passw0rd123'), false);
  assert.equal(isPasswordAcceptable('Test1234'), true);
  assert.equal(isPasswordAcceptable('Water@2026'), true);
});

test('空白字符不计入特殊字符一类', () => {
  // 空格 + 小写 + 数字＝仅 2 类 → 弱（防「敲个空格凑第三类」）
  assert.equal(passwordLevel(' passw0rd123'), 'weak');
  // 去掉空格补大写 → 3 类 → 中（可用）
  assert.equal(passwordLevel('Passw0rd123'), 'medium');
});

test('PASSWORD_PATTERN 与强度函数判定一致（DTO 闸与界面强度条同源不漂移）', () => {
  const fixtures = [
    '', 'Ab1!', 'passw0rd123', 'abcdefgh1', '!@#$%^&*', 'Test1234', 'Abcde12345',
    'PASSWD!#12', 'Test1234!', 'Water@2026', 'Test123456789', ' passw0rd123',
    'PASSWD!#12', 'Aa1!Aa1!', '12345678', 'password', '中文密码2026A', 'Ab cd1234',
    'ab\nAB123', 'Swhi-CGZX-01@2026',
  ];
  for (const p of fixtures) {
    assert.equal(PASSWORD_PATTERN.test(p), isPasswordAcceptable(p), `fixture=${JSON.stringify(p)}`);
  }
});

test('常量与档位标签', () => {
  assert.equal(PASSWORD_MIN_LENGTH, 8);
  assert.equal(PASSWORD_MIN_CHAR_TYPES, 3);
  assert.deepEqual(PASSWORD_LEVEL_ORDER, ['weak', 'medium', 'strong']);
  assert.deepEqual(PASSWORD_LEVEL_LABEL, { weak: '弱', medium: '中', strong: '强' });
});
