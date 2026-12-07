/**
 * 能力接口 GET /api/ca/capabilities——「可投递方式」是给旧门户读的兼容字段（本地票 136k 2026-12-02；136m 2026-12-04 收口）。
 *
 * 平台已全面开放新版加密投递（dual-v3），旧方式（dual-v2）的服务端投递入口已关闭。
 * 这个字段过去要「已绑证书且开关开」才列新版、对谁都列旧方式，2026-12-02 之前的提交页又拿它当第一道闸——
 * 没绑证书的供应商因此被说成「新版加密投递通道尚未开放，请联系管理员」。
 * 现在它恒只列新版 `['dual-v3']`（回答「平台收哪些方式」，与绑定无关），环境变量 CA_SUPPLIER_V3_ENABLED 不再被任何代码读取。
 * 字段本身保留：删掉或改值成空，都会让先于门户上线时的旧页面把没绑证书的人继续说成「平台没开放」。
 * 「这个账号现在能不能投」看 activeBinding；投递链从不看这个字段。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { CaBindingController } from './ca-binding.controller';

const SIGN_CERT = {
  serialHex: '3bf7e28c', subjectDisplay: 'CN=某公司',
  notAfter: new Date('2027-10-16T07:41:32.000Z'), sha256Fingerprint: 'e8543a48',
};
const ENC_CERT = {
  serialHex: '37bf4bfd', subjectDisplay: 'CN=某公司', notAfter: new Date('2027-10-16T07:41:32.000Z'),
};

const SUPPLIER = { id: 'sup-1', userId: 'user-1', caCredentialRevision: 3 };

/** 已绑定 CA 证书：一条生效中的绑定行，挂签名、加密两张证书 */
const caBindingRow = () => ({
  id: 'bind-1', supplierId: SUPPLIER.id, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7',
  signingCaCertificate: SIGN_CERT, encryptionCaCertificate: ENC_CERT,
});
/** 生效中的绑定行还是旧的绑定方式（不是 CA 证书） */
const legacyBindingRow = () => ({
  id: 'bind-legacy', supplierId: SUPPLIER.id, bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2',
  signingCaCertificate: null, encryptionCaCertificate: null,
});
/** 已撤销的 CA 绑定行——绑过又换绑/解绑，不算绑定 */
const revokedRow = () => ({ ...caBindingRow(), id: 'bind-old', bindingStatus: 'REVOKED' });

/** 假库：只实现控制器用到的两个读法，都按 where 真过滤（不同用例的数据不会串） */
function makePrisma(certs: Array<Record<string, unknown>>, supplier: typeof SUPPLIER | null = SUPPLIER) {
  return {
    supplier: {
      findUnique: async ({ where }: { where: { userId: string } }) =>
        supplier && supplier.userId === where.userId ? supplier : null,
    },
    supplierCert: {
      findFirst: async ({ where }: { where: { supplierId: string; bindingStatus: string } }) =>
        certs.find((row) => row.supplierId === where.supplierId && row.bindingStatus === where.bindingStatus) ?? null,
    },
  };
}

async function capabilitiesOf(
  certs: Array<Record<string, unknown>>,
  options: { userId?: string; supplier?: typeof SUPPLIER | null } = {},
) {
  const ctl = new CaBindingController(
    makePrisma(certs, options.supplier) as never,
    {} as never, {} as never, {} as never, {} as never, {} as never,
  );
  // 不传 userId ＝ 正常登录人；显式传（含空串、undefined）＝ 令牌里没有账号
  const sub = 'userId' in options ? options.userId : 'user-1';
  const req = { user: { sub } };
  return (await ctl.getCapabilities(req as never)) as Record<string, any>;
}

describe('能力接口：绑定状态照实返回', () => {
  test('没绑证书：provider none、没有绑定、没有任何可用操作', async () => {
    const res = await capabilitiesOf([]);
    expect(res.provider).toBe('none');
    expect(res.activeBinding).toBeNull();
    expect(res.allowedActions).toEqual([]);
  });

  test('已绑定 CA 证书：provider scca、绑定种类 ca，带双证与指纹', async () => {
    const res = await capabilitiesOf([caBindingRow()]);
    expect(res.provider).toBe('scca');
    expect(res.credentialScheme).toBe('scca-pkcs7');
    expect(res.caCredentialRevision).toBe(3);
    expect(res.activeBinding).toEqual({
      id: 'bind-1',
      kind: 'ca',
      signingCert: {
        serialHex: '3bf7e28c', subject: 'CN=某公司',
        notAfter: new Date('2027-10-16T07:41:32.000Z'), sha256Fingerprint: 'e8543a48',
      },
      encryptionCert: { serialHex: '37bf4bfd', subject: 'CN=某公司', notAfter: new Date('2027-10-16T07:41:32.000Z') },
    });
    expect(res.allowedActions).toEqual(['self-test', 'sign']);
  });

  test('生效中的绑定是旧的绑定方式：绑定行照实返回、种类 legacy，不算 CA 证书绑定', async () => {
    const res = await capabilitiesOf([legacyBindingRow()]);
    expect(res.provider).toBe('none');
    expect(res.activeBinding).toMatchObject({ id: 'bind-legacy', kind: 'legacy', signingCert: null, encryptionCert: null });
    expect(res.allowedActions).toEqual([]);
  });

  test('已撤销的绑定行不算绑定', async () => {
    const res = await capabilitiesOf([revokedRow()]);
    expect(res.provider).toBe('none');
    expect(res.activeBinding).toBeNull();
  });

  test('未登录、或登录人不是供应商：provider none，没有绑定、没有可用操作', async () => {
    // 提前返回的响应固定这四个键（没有供应商行，取不到 credentialScheme / caCredentialRevision）；
    // 页面要读的键都在，读法与正常响应一致
    const none = { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: ['dual-v3'] };
    for (const options of [{ userId: '' }, { userId: undefined }, { supplier: null }]) {
      expect(await capabilitiesOf([caBindingRow()], options)).toEqual(none);
    }
  });
});

describe('能力接口：「可投递方式」是兼容字段，恒等于平台收的方式', () => {
  /** 2026-12-02 之前提交页的判法（照旧代码抄）：可投递方式里没有新版 → 说平台没开放；有才往下看绑定 */
  function oldSubmitPageVerdict(caps: Record<string, any>): '平台没开放' | '请先绑定' | '可以投' {
    const allowed = Array.isArray(caps.allowedEnvelopeVersions) && caps.allowedEnvelopeVersions.includes('dual-v3');
    if (!allowed) return '平台没开放';
    const binding = caps.activeBinding;
    const fingerprint: unknown = binding?.signingCert?.sha256Fingerprint;
    if (!binding || binding.kind !== 'ca' || typeof fingerprint !== 'string') return '请先绑定';
    return '可以投';
  }

  test('恒只列新版（dual-v3），不含已关闭的 dual-v2，与有没有绑定无关（没绑、旧绑定方式、已撤销、已绑、未登录、非供应商都一样）', async () => {
    const onlyV3 = ['dual-v3'];
    for (const certs of [[], [legacyBindingRow()], [revokedRow()], [caBindingRow()]]) {
      const versions = (await capabilitiesOf(certs)).allowedEnvelopeVersions;
      expect(versions).toEqual(onlyV3);
      expect(versions).not.toContain('dual-v2');
    }
    for (const options of [{ userId: '' }, { supplier: null }]) {
      const versions = (await capabilitiesOf([caBindingRow()], options)).allowedEnvelopeVersions;
      expect(versions).toEqual(onlyV3);
      expect(versions).not.toContain('dual-v2');
    }
  });

  test('接口先于门户上线也没事：旧提交页拿这个字段当第一道闸——没绑证书的人现在走到的是「请先绑定」，不再是「平台没开放」', async () => {
    expect(oldSubmitPageVerdict(await capabilitiesOf([]))).toBe('请先绑定');
    expect(oldSubmitPageVerdict(await capabilitiesOf([legacyBindingRow()]))).toBe('请先绑定');
    expect(oldSubmitPageVerdict(await capabilitiesOf([revokedRow()]))).toBe('请先绑定');
    expect(oldSubmitPageVerdict(await capabilitiesOf([caBindingRow()]))).toBe('可以投');
  });

  test('环境变量 CA_SUPPLIER_V3_ENABLED 不再起作用：设成 false，仍只列新版', async () => {
    const prev = process.env.CA_SUPPLIER_V3_ENABLED;
    process.env.CA_SUPPLIER_V3_ENABLED = 'false';
    try {
      expect((await capabilitiesOf([])).allowedEnvelopeVersions).toEqual(['dual-v3']);
      expect((await capabilitiesOf([caBindingRow()])).allowedEnvelopeVersions).toEqual(['dual-v3']);
    } finally {
      if (prev === undefined) delete process.env.CA_SUPPLIER_V3_ENABLED;
      else process.env.CA_SUPPLIER_V3_ENABLED = prev;
    }
  });

  test('不再返回「不可用原因」字段——没绑证书这件事页面自己会说', async () => {
    for (const certs of [[], [caBindingRow()]]) {
      const res = await capabilitiesOf(certs);
      expect(Object.keys(res)).not.toContain('disabledReasons');
    }
  });

  test('开关函数已删：代码里不再有读这个环境变量的地方', () => {
    const utilSrc = readFileSync(join(__dirname, '../supplier-portal/envelope-version.util.ts'), 'utf8');
    expect(utilSrc).not.toMatch(/CA_SUPPLIER_V3_ENABLED/);
    expect(utilSrc).not.toMatch(/export function v3Enabled/);
  });
});
