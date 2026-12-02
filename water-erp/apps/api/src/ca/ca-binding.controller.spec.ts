/**
 * 能力接口 GET /api/ca/capabilities——「可投递方式」字段只跟绑定走（本地票 136k，2026-12-02）。
 *
 * 平台已全面开放加密投递。这个字段过去要「已绑证书且开关开」才列新版、对谁都列旧方式，
 * 提交页又先看它——没绑证书的供应商因此被说成「新版加密投递通道尚未开放，请联系管理员」。
 * 现在：没绑证书为空，绑了两种都列；环境变量 CA_SUPPLIER_V3_ENABLED 不再被任何代码读取。
 * 字段本身保留（改名或删掉都会让先于门户上线时的旧页面把所有人拦下），投递链从不看它。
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

  test('未登录、或登录人不是供应商：provider none，没有绑定、没有可用操作、没有可投递方式', async () => {
    // 整体相等：提前返回的响应与正常响应形状一致，页面不必按「为什么没绑定」分两种读法
    const none = { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: [] };
    for (const options of [{ userId: '' }, { userId: undefined }, { supplier: null }]) {
      expect(await capabilitiesOf([caBindingRow()], options)).toEqual(none);
    }
  });
});

describe('能力接口：「可投递方式」字段只跟绑定走', () => {
  test('没绑证书时为空——不再对谁都列旧方式', async () => {
    expect((await capabilitiesOf([])).allowedEnvelopeVersions).toEqual([]);
    expect((await capabilitiesOf([legacyBindingRow()])).allowedEnvelopeVersions).toEqual([]);
    expect((await capabilitiesOf([revokedRow()])).allowedEnvelopeVersions).toEqual([]);
  });

  test('已绑定 CA 证书：两种方式都列', async () => {
    expect((await capabilitiesOf([caBindingRow()])).allowedEnvelopeVersions).toEqual(['dual-v2', 'dual-v3']);
  });

  test('未登录、或登录人不是供应商：为空', async () => {
    for (const options of [{ userId: '' }, { supplier: null }]) {
      expect((await capabilitiesOf([caBindingRow()], options)).allowedEnvelopeVersions).toEqual([]);
    }
  });

  test('环境变量 CA_SUPPLIER_V3_ENABLED 不再起作用：设成 false，已绑定的仍列新版', async () => {
    const prev = process.env.CA_SUPPLIER_V3_ENABLED;
    process.env.CA_SUPPLIER_V3_ENABLED = 'false';
    try {
      expect((await capabilitiesOf([caBindingRow()])).allowedEnvelopeVersions).toEqual(['dual-v2', 'dual-v3']);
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
