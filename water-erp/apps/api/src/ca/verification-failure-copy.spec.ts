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
  'CA_GATEWAY_REJECTED', 'CA_CERT_CHAIN', 'CA_CERT_EXPIRED', 'CA_CERT_NOT_YET_VALID', 'CA_VERIFY_UNAVAILABLE',
  'CA_P7_MALFORMED',
];

describe('验签失败：每种原因都有一句给人看的话', () => {
  test('十种失败原因与「原因不明」都有话，且都说出接下来做什么', () => {
    const codes = [...ALL_CODES, undefined, '将来新增的码'];
    expect(codes.filter((code) => !verificationFailureText(code).trim())).toEqual([]);
    // 逐个列出没说出做法的码（遇到第一个失败就停的话，后面的码要等下一轮才发现）
    expect(codes.filter((code) => !verificationFailureText(code).includes('请'))).toEqual([]);
  });

  test('十种原因各说各的，不互相重复', () => {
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

  // 这个判断在服务器上做（验证服务拿服务器时钟与证书生效时间比），供应商电脑的时钟与此无关——
  // 所以不能让人去查自己的电脑；找证书发放机构也解决不了平台服务器时间偏慢
  test('证书还没到生效时间：让人过几分钟再试、仍不通过找平台管理员；不提电脑、不说「已过期」、不让人去换发', () => {
    const text = verificationFailureText('CA_CERT_NOT_YET_VALID');
    expect(text).toMatch(/还没到生效时间/);
    expect(text).toMatch(/过几分钟/);
    expect(text).toMatch(/联系平台管理员/);
    expect(text).not.toMatch(/电脑|系统时间|过期|换发|重新绑定|证书发放机构/);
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

describe('验签失败：要求的是哪张证书，随场景说', () => {
  // 投递、补传、回执、解密证明、开标确认、澄清答复：要求签名证书就是账号绑定的那张（默认场景）。
  // 绑定：要求的是本次提交上来的签名证书——首次绑定时账号还没有绑定。
  // 证书登录：要求的是登录时选定的证书——U盾 里插着的可能就是对的。
  test('绑定：证书不一致时不说「账号绑定的」，也不让人「换上绑定账号的那把 U盾」', () => {
    for (const code of ['CA_FINGERPRINT_MISMATCH', 'CA_SIGNER_COUNT']) {
      const text = verificationFailureText(code, 'binding');
      expect(text).toMatch(/本次提交的签名证书/);
      expect(text).not.toMatch(/账号绑定|绑定账号|换上/);
    }
  });

  test('绑定：证书过期——换发后重新绑定（人就在这一页上）', () => {
    const text = verificationFailureText('CA_CERT_EXPIRED', 'binding');
    expect(text).toMatch(/过期/);
    expect(text).toMatch(/换发/);
    expect(text).toMatch(/重新绑定/);
  });

  test('绑定：证书还没到生效时间——过几分钟后再绑定，不提电脑、不让人去换发', () => {
    const text = verificationFailureText('CA_CERT_NOT_YET_VALID', 'binding');
    expect(text).toMatch(/还没到生效时间/);
    expect(text).toMatch(/过几分钟/);
    expect(text).toMatch(/再绑定|重新绑定/);
    expect(text).not.toMatch(/电脑|系统时间|过期|换发/);
  });

  test('证书登录：证书还没到生效时间——过几分钟后再登录，不提绑定、不提电脑、不让人去换发', () => {
    const text = verificationFailureText('CA_CERT_NOT_YET_VALID', 'login');
    expect(text).toMatch(/还没到生效时间/);
    expect(text).toMatch(/过几分钟/);
    expect(text).toMatch(/再登录|重新登录/);
    expect(text).not.toMatch(/电脑|系统时间|过期|换发|绑定/);
  });

  test('证书登录：证书不一致时说的是「登录时选定的证书」，不让人换 U盾', () => {
    const text = verificationFailureText('CA_FINGERPRINT_MISMATCH', 'login');
    expect(text).toMatch(/登录时选定的证书/);
    expect(text).not.toMatch(/账号绑定|绑定账号|换上/);
    expect(verificationFailureText('CA_SIGNER_COUNT', 'login')).not.toMatch(/账号绑定|绑定账号|换上/);
  });

  test('证书登录：证书过期——照默认的话说（换发新证书并重新绑定）', () => {
    expect(verificationFailureText('CA_CERT_EXPIRED', 'login')).toBe(verificationFailureText('CA_CERT_EXPIRED'));
  });

  test('两个场景里其余原因的话与默认场景相同', () => {
    const differing: Record<string, string[]> = {
      binding: ['CA_FINGERPRINT_MISMATCH', 'CA_SIGNER_COUNT', 'CA_CERT_EXPIRED', 'CA_CERT_NOT_YET_VALID'],
      login: ['CA_FINGERPRINT_MISMATCH', 'CA_SIGNER_COUNT', 'CA_CERT_NOT_YET_VALID'],
    };
    for (const scene of ['binding', 'login'] as const) {
      for (const code of [...ALL_CODES, undefined]) {
        const same = verificationFailureText(code, scene) === verificationFailureText(code);
        if (differing[scene]!.includes(String(code))) expect(same).toBe(false);
        else expect(same).toBe(true);
      }
    }
  });

  test('两个场景的话同样不带内部说法、都给出做法、互不重复', () => {
    for (const scene of ['binding', 'login'] as const) {
      const texts = ALL_CODES.map((code) => verificationFailureText(code, scene));
      for (const text of [...texts, verificationFailureText(undefined, scene)]) {
        expect(text).toMatch(/请/);
        expect(text).not.toMatch(/P7|CA_[A-Z_]+|SCCA|指纹|网关|验签|PKCS|OID/);
      }
      expect(new Set(texts).size).toBe(ALL_CODES.length);
    }
  });

  test('带动作的整句也分场景', () => {
    expect(verificationFailedMessage('绑定签名', 'CA_FINGERPRINT_MISMATCH', 'binding'))
      .toBe(`绑定签名未通过验证：${verificationFailureText('CA_FINGERPRINT_MISMATCH', 'binding')}`);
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

  test('绑定出口按「绑定」场景取话，证书登录按「登录」场景取话；六个业务出口用默认场景', () => {
    const code = (file: string) => stripComments(readFileSync(join(SRC_ROOT, file), 'utf8'));
    expect(code('ca/ca-binding.controller.ts')).toContain("verificationFailedMessage('绑定签名', verification.code, 'binding')");
    expect(code('ca/ca-auth.controller.ts')).toContain("verificationFailureText(verification.code, 'login')");
    const business = code('supplier-portal/supplier-portal.service.ts');
    expect(business.match(/verificationFailedMessage\(/g)).toHaveLength(6);
    expect(business.match(/verificationFailedMessage\([^)]*, '(binding|login)'\)/g)).toBeNull();
  });
});
