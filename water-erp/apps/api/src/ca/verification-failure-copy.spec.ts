/**
 * 签名验证没通过时，告诉签名的人哪里不对、接下来怎么做（本地票 136k，2026-12-02）。
 *
 * 供应商门户把接口说明原样显示。此前投递、补传、回执、解密、开标确认、澄清答复六处直接拼失败码
 * （「P7 验签失败: CA_CERT_EXPIRED」——P7 是协议名、码是内部标识），证书登录另有一张「码→短语」的表。
 * 现在 8 处都从 verification-failure-copy 取话。
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { verificationFailureText, verificationFailedMessage } from './verification-failure-copy';

/** 去掉块注释与整行的 // 注释（与门户按代码行断言的测试同一做法） */
const stripComments = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

const ALL_CODES = [
  'CA_CONTENT_MISMATCH', 'CA_SIGNER_COUNT', 'CA_ALG_UNSUPPORTED', 'CA_FINGERPRINT_MISMATCH',
  'CA_GATEWAY_REJECTED', 'CA_CERT_CHAIN', 'CA_CERT_EXPIRED', 'CA_VERIFY_UNAVAILABLE', 'CA_P7_MALFORMED',
];

describe('验签失败：每种原因都有一句给人看的话', () => {
  test('九种失败原因与「原因不明」都有话，且都说出接下来做什么', () => {
    const codes = [...ALL_CODES, undefined, '将来新增的码'];
    expect(codes.filter((code) => !verificationFailureText(code).trim())).toEqual([]);
    // 逐个列出没说出做法的码（遇到第一个失败就停的话，后面的码要等下一轮才发现）
    expect(codes.filter((code) => !verificationFailureText(code).includes('请'))).toEqual([]);
  });

  test('九种原因各说各的，不互相重复', () => {
    const texts = ALL_CODES.map((code) => verificationFailureText(code));
    expect(new Set(texts).size).toBe(ALL_CODES.length);
  });

  test('不带内部说法：协议名、失败码、厂商简称、指纹、网关、验签', () => {
    for (const code of [...ALL_CODES, undefined, 'UNKNOWN_CODE']) {
      expect(verificationFailureText(code)).not.toMatch(/P7|CA_[A-Z_]+|SCCA|指纹|网关|验签|PKCS|OID/);
    }
  });

  test('证书过期：说去换发新证书，并回到「证书与U盾」页重新绑定', () => {
    expect(verificationFailureText('CA_CERT_EXPIRED')).toMatch(/过期/);
    expect(verificationFailureText('CA_CERT_EXPIRED')).toMatch(/换发/);
    expect(verificationFailureText('CA_CERT_EXPIRED')).toMatch(/「证书与U盾」页/);
  });

  test('签名用的证书与绑定的不一致：让人换上绑定账号的那把 U盾', () => {
    expect(verificationFailureText('CA_FINGERPRINT_MISMATCH')).toMatch(/U盾/);
    expect(verificationFailureText('CA_FINGERPRINT_MISMATCH')).not.toMatch(/换发/);
  });

  test('验证服务暂时不可用：让人稍后重试，不让人去换证书', () => {
    const text = verificationFailureText('CA_VERIFY_UNAVAILABLE');
    expect(text).toMatch(/稍后重试/);
    expect(text).not.toMatch(/换发|重新绑定|重新签名/);
  });

  test('签名的内容与本次操作不对应：让人在当前页面重新发起', () => {
    expect(verificationFailureText('CA_CONTENT_MISMATCH')).toMatch(/重新发起/);
  });
});

describe('验签失败：带动作的整句', () => {
  test('「哪个动作的签名没通过」在前，原因与做法在后', () => {
    expect(verificationFailedMessage('投标签名', 'CA_CERT_EXPIRED'))
      .toBe(`投标签名未通过验证：${verificationFailureText('CA_CERT_EXPIRED')}`);
  });

  test('原因缺失（不应发生）也有整句', () => {
    expect(verificationFailedMessage('回执签名', undefined))
      .toBe(`回执签名未通过验证：${verificationFailureText(undefined)}`);
  });
});

describe('验签失败：所有出口都从这里取话', () => {
  const SRC_ROOT = join(__dirname, '..');
  const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [full] : [];
  });

  test('提示里不再直接拼失败码，也不再说「P7 验签失败」', () => {
    // 只看代码、不看注释：注释里提到旧说法不算数
    const offenders = sourceFiles(SRC_ROOT)
      .map((file) => ({ file: file.slice(SRC_ROOT.length + 1), src: stripComments(readFileSync(file, 'utf8')) }))
      .filter(({ src }) => /\$\{verification\.code\}/.test(src) || /验签失败/.test(src))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  test('「码→话」只有一张表：证书登录控制器不再自带一张', () => {
    const src = readFileSync(join(SRC_ROOT, 'ca/ca-auth.controller.ts'), 'utf8');
    expect(src).not.toMatch(/function verificationErrorMessage/);
    expect(src).toMatch(/verificationFailureText\(/);
  });

  test('六个业务出口与绑定都经带动作的整句', () => {
    const counts: Record<string, RegExp> = {
      'supplier-portal/supplier-portal.service.ts': /verificationFailedMessage\(/g,
      'ca/ca-binding.controller.ts': /verificationFailedMessage\(/g,
    };
    expect(readFileSync(join(SRC_ROOT, 'supplier-portal/supplier-portal.service.ts'), 'utf8').match(counts['supplier-portal/supplier-portal.service.ts']))
      .toHaveLength(6);
    expect(readFileSync(join(SRC_ROOT, 'ca/ca-binding.controller.ts'), 'utf8').match(counts['ca/ca-binding.controller.ts']))
      .toHaveLength(1);
  });
});
