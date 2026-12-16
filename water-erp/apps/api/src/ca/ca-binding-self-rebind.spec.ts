/**
 * 绑定接口怎么对待「签名证书的占用登记」与「当前绑定」（2026-12-16）。
 *
 * 占用登记一张签名证书只有一条、只归一个主体。此前 bind 一律新增登记、撞唯一键就报
 * 「该签名证书已被其他主体占用」——登记在本账号名下的证书（供应商拿自己已绑定的盾再绑一次）
 * 也被说成别的主体占用。绑定挑战又不比对当前绑定：同一组证书要走到输 PIN、盾签之后才失败。
 *
 * 证书用真证书走真解析：test/fixtures/scca 的两张（签名证带数字签名用途与机构识别号、加密证带密钥加密用途），
 * 另一张同企业的签名证与另一张加密证（ca-chain 的叶子证书——主体里没有机构识别号）。库与挑战存储是按真库、真缓存的行为写的内存实现
 * （占用登记按证书编号唯一、事务里读得到自己的写入且失败回滚、挑战与密码验证凭据都只能用一次）。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { CaBindingController } from './ca-binding.controller';

const fixture = (name: string) => readFileSync(join(__dirname, '..', '..', 'test', 'fixtures', 'scca', name), 'utf-8').trim();
const SIGN_PEM = fixture('S2-sign-cert.b64');
const ENC_PEM = fixture('S2-enc-cert.b64');
/** 另一张真证书（ca-chain 里的叶子证书，用途含数字签名与密钥加密，主体里没有机构识别号）——顶替加密证；当签名证用就是「没有识别号的证书」 */
const OTHER_CERT_B64 = readFileSync(join(__dirname, '..', '..', 'test', 'fixtures', 'ca-chain', 'leaf.der')).toString('base64');
/** 同一家企业的另一张签名证（主体识别号与上一张相同，密钥与序列号不同）——「换发了一张签名证」 */
const SIGN2_PEM = fixture('S2-sign-cert-2.b64');

// 手算的夹具常量，不借被测代码：
// 指纹＝openssl x509 -in <文件> -outform DER | sha256sum；叶子证书＝sha256sum leaf.der
const SIGN_SHA = '8dcdbaca9c0fcfe8c56a312cdc0dbbeb9e5a05d49f5340cabf3557c13e60426e';
const ENC_SHA = 'b9e1048f9bf5be2df1bb54fd8f92eeddc77f0bfba7af64863bb47a3365a3e70a';
const OTHER_CERT_SHA = '6f497468c37825ada844356e50c1beb8c78fa25cbb8d6663f136474e49dc10c3';
const SIGN2_SHA = '3f43f52785d7f64431ffec7aec846a89a0ae9f6ed1bf4ad517c9617edd45925c';
/** 两张证书的序列号（openssl x509 -noout -serial，转小写——留痕里记小写，与证书登记的写法一致） */
const SIGN_SERIAL_HEX = '4eb04e332bcf5e7e16cedf998cbd88eda62015e2';
const ENC_SERIAL_HEX = '32c7e5941645e082d6ee28cf013313834e0cffb3';
/** 两张证书主体里的机构识别号（OU=NO.1:…）——账号的统一社会信用代码与它一致才允许绑定 */
const CREDIT_CODE = '500999202610091118';

const SUPPLIER_ID = 'sup-1';
const OTHER_SUPPLIER_ID = 'sup-other';
const REQ = { user: { sub: 'user-1', sid: 'sid-1' }, headers: { 'x-forwarded-for': '10.0.0.8', 'user-agent': 'ua/1' } };

/** 证书编号写死，断言里可以直接写 */
const CERT_ID = new Map([
  [SIGN_SHA, 'cert-sign'], [ENC_SHA, 'cert-enc'], [OTHER_CERT_SHA, 'cert-other'], [SIGN2_SHA, 'cert-sign-2'],
]);
/** 反查：证书编号 → 指纹 */
const CERT_SHA = new Map(Array.from(CERT_ID, ([sha, id]) => [id, sha] as const));

interface Claim { certificateId: string; supplierId: string | null; status: string; releaseAt: Date | null }
interface Binding {
  id: string; supplierId: string; bindingStatus: string; credentialScheme: string;
  signingCaCertificateId: string | null; encryptionCaCertificateId: string | null;
  revocationReason: string | null;
}

/** 生效中的 CA 绑定行（库里其余字段与本文件无关） */
const activeBinding = (signingCertId: string | null, encryptionCertId: string | null): Binding => ({
  id: 'binding-1', supplierId: SUPPLIER_ID, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7',
  signingCaCertificateId: signingCertId, encryptionCaCertificateId: encryptionCertId, revocationReason: null,
});
const ownClaim: Claim = { certificateId: 'cert-sign', supplierId: SUPPLIER_ID, status: 'ACTIVE', releaseAt: null };
/** 别的盾的签名证书在本账号名下的登记（编号不在夹具映射里，断言里照样写死） */
const previousClaim: Claim = { certificateId: 'cert-previous', supplierId: SUPPLIER_ID, status: 'ACTIVE', releaseAt: null };
/** 旧方式（没走四川CA、直接报公钥）留下的生效中绑定行——按旧证书那个中间件绑的，没有 CA 证书可引用 */
const legacyBinding: Binding = {
  id: 'legacy-1', supplierId: SUPPLIER_ID, bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2',
  signingCaCertificateId: null, encryptionCaCertificateId: null, revocationReason: null,
};

type Row = Record<string, unknown>;
/** where 里的值要么相等，要么是 { in: [...] }（登记释放按证书编号一批改） */
const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => {
  if (value !== null && typeof value === 'object' && Array.isArray((value as { in?: unknown[] }).in)) {
    return ((value as { in: unknown[] }).in as unknown[]).includes(row[key]);
  }
  return row[key] === value;
});

/** 内存库：只实现两个接口用到的读写。占用登记按证书编号唯一；事务里读得到自己的写入（与真库一致） */
function makeDb(seed: { bindings?: Binding[]; claims?: Claim[]; creditCode?: string | null } = {}) {
  const bindings = (seed.bindings ?? []).map((b) => ({ ...b }));
  const claims = (seed.claims ?? []).map((c) => ({ ...c }));
  const audits: Row[] = [];
  /**
   * hooks＝真库里会出现的几种情形：
   * auditFails＝审计表写不进去；revokedCount＝作废旧绑定那一句实际改到的行数（别的转账先提交了就是 0）；
   * createUniqueViolation＝新建绑定行撞上「一人一条生效中绑定」的唯一约束
   */
  const hooks = { auditFails: false, revokedCount: undefined as number | undefined, createUniqueViolation: false };
  const tx = {
    caCertificate: {
      upsert: async ({ where }: { where: { sha256Fingerprint: string } }) => ({ id: CERT_ID.get(where.sha256Fingerprint) }),
    },
    caSigningCertificateClaim: {
      findUnique: async ({ where }: { where: { certificateId: string } }) =>
        claims.find((c) => c.certificateId === where.certificateId) ?? null,
      create: async ({ data }: { data: { certificateId: string; supplierId: string | null } }) => {
        if (claims.some((c) => c.certificateId === data.certificateId)) {
          throw Object.assign(
            new Error('Unique constraint failed on the constraint: CaSigningCertificateClaim_certificateId_key'),
            { code: 'P2002' },
          );
        }
        const row: Claim = { ...data, status: 'ACTIVE', releaseAt: null };
        claims.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { certificateId: string }; data: Partial<Claim> }) => {
        const row = claims.find((c) => c.certificateId === where.certificateId);
        if (!row) throw new Error('登记不存在');
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Row; data: Partial<Claim> }) => {
        const hit = claims.filter((c) => matches(c as unknown as Row, where));
        for (const c of hit) Object.assign(c, data);
        return { count: hit.length };
      },
    },
    supplierCert: {
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        // 作废旧绑定那一句带「仍是生效中」的条件，可以指定它实际改到的行数
        if (hooks.revokedCount !== undefined && where.bindingStatus === 'ACTIVE') return { count: hooks.revokedCount };
        const hit = bindings.filter((b) => matches(b as unknown as Row, where));
        for (const b of hit) Object.assign(b, data);
        return { count: hit.length };
      },
      findFirst: async ({ where }: { where: Row }) => bindings.find((b) => matches(b as unknown as Row, where)) ?? null,
      findMany: async ({ where }: { where: Row }) => bindings.filter((b) => matches(b as unknown as Row, where)),
      create: async ({ data }: { data: Omit<Binding, 'id'> }) => {
        if (hooks.createUniqueViolation) {
          throw Object.assign(new Error('Unique constraint failed on the constraint: supplier_cert_one_active'), { code: 'P2002' });
        }
        const row: Binding = { id: `binding-${bindings.length + 1}`, ...data };
        bindings.push(row);
        return row;
      },
    },
    supplier: { update: async () => ({}) },
    auditLog: {
      create: async ({ data }: { data: Row }) => {
        if (hooks.auditFails) throw new Error('审计表写不进去');
        const row = { id: `audit-${audits.length + 1}`, ...JSON.parse(JSON.stringify(data)) };
        audits.push(row);
        return row;
      },
    },
  };
  const prisma = {
    supplier: {
      // 没指定信用代码用夹具那张证书的；显式传 null ＝ 账号没有统一社会信用代码
      findUnique: async () => ({
        id: SUPPLIER_ID, creditCode: 'creditCode' in seed ? seed.creditCode : CREDIT_CODE, caCredentialRevision: 1,
      }),
    },
    supplierCert: {
      // 绑定挑战带关联取两张证书的指纹；编号不在夹具里的（别的证书）没有指纹
      findFirst: async ({ where }: { where: Row }) => {
        const row = bindings.find((b) => matches(b as unknown as Row, where));
        if (!row) return null;
        const fingerprintOf = (certId: string | null) =>
          certId && CERT_SHA.has(certId) ? { sha256Fingerprint: CERT_SHA.get(certId) } : null;
        return {
          ...row,
          signingCaCertificate: fingerprintOf(row.signingCaCertificateId),
          encryptionCaCertificate: fingerprintOf(row.encryptionCaCertificateId),
        };
      },
    },
    // 事务失败要回滚——否则「被拒之后库里是什么样」在这份内存库里和真库对不上
    $transaction: async (run: (t: typeof tx) => Promise<unknown>) => {
      const snapshot = JSON.parse(JSON.stringify({ bindings, claims, audits })) as { bindings: Binding[]; claims: Claim[]; audits: Row[] };
      try {
        return await run(tx);
      } catch (e) {
        bindings.splice(0, bindings.length, ...snapshot.bindings);
        claims.splice(0, claims.length, ...snapshot.claims);
        audits.splice(0, audits.length, ...snapshot.audits);
        throw e;
      }
    },
  };
  return { prisma, bindings, claims, audits, hooks };
}

/** 挑战与密码验证凭据的存储（真实现在缓存里）：挑战、凭据都只能用一次，应答的形状照真实现 */
function makeChallengeStore() {
  const challenges = new Map<string, { purpose: string; toSign: string; claimed: boolean }>();
  const proofs = new Set(['proof-1']);
  let seq = 0;
  return {
    challenges,
    service: {
      consumeProof: async (proofId: string) => {
        if (!proofs.has(proofId)) return false;
        proofs.delete(proofId);
        return true;
      },
      getPurpose: async (challengeId: string) => challenges.get(challengeId)?.purpose ?? null,
      claimAndConsume: async (challengeId: string, purpose: string) => {
        const ch = challenges.get(challengeId);
        if (!ch || ch.claimed || ch.purpose !== purpose) return null;
        ch.claimed = true;
        return { toSign: ch.toSign, payload: null };
      },
      createBound: async (p: { userId: string; purpose: string; signCertSha256: string; encCertSha256?: string }) => {
        const challengeId = `ca-ch-${++seq}`;
        const toSign = JSON.stringify({
          version: 1, purpose: p.purpose, userId: p.userId, challengeId,
          signCertSha256: p.signCertSha256, ...(p.encCertSha256 ? { encCertSha256: p.encCertSha256 } : {}),
        });
        challenges.set(challengeId, { purpose: p.purpose, toSign, claimed: false });
        return { challengeId, toSign, expiresAt: new Date('2027-01-01T00:00:00.000Z') };
      },
    },
  };
}

/** 盾签验证走证书发放机构的网关——这里只要「验证通过」这一个结果 */
const makeController = (db: ReturnType<typeof makeDb>, store: ReturnType<typeof makeChallengeStore>) =>
  new CaBindingController(
    db.prisma as never,
    store.service as never,
    { verifySignature: async () => ({ ok: true }) } as never,
    { record: async () => undefined } as never,
    {} as never,
    { assertBindEligible: async () => undefined } as never,
  );

const certsOf = (signCertPem: string, encCertPem: string) => ({ signCertPem, encCertPem });

/** 向导的一次操作：选证书发挑战；挑战发出来了，才输 PIN 盾签后绑定（发挑战被拒时这里就被拒） */
function attemptRebind(
  db: ReturnType<typeof makeDb>,
  store: ReturnType<typeof makeChallengeStore>,
  signCertPem: string,
  encCertPem: string,
  expectedActiveBindingId: string | null,
) {
  const controller = makeController(db, store);
  return (async () => {
    const challenge = await controller.createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(signCertPem, encCertPem) } as never,
      REQ as never,
    );
    return controller.bind(
      {
        credentialScheme: 'scca-pkcs7', challengeId: challenge.challengeId, signP7: '盾内签名',
        credentialProofId: 'proof-1', ...certsOf(signCertPem, encCertPem), expectedActiveBindingId,
      } as never,
      REQ as never,
    );
  })();
}

describe('绑定挑战：提交的证书与当前绑定的关系', () => {
  test('同一组证书（签名证、加密证都没变）：不发挑战，告知这已是当前绑定的证书', async () => {
    // 会挂的改动：绑定挑战不比对当前绑定——同一组证书照常发出挑战，用户输完 PIN、签完名才在绑定那一步失败
    const db = makeDb({ bindings: [activeBinding('cert-sign', 'cert-enc')] });
    const store = makeChallengeStore();

    await expect(
      makeController(db, store).createBindChallenge(
        { credentialProofId: 'proof-1', ...certsOf(SIGN_PEM, ENC_PEM) } as never,
        REQ as never,
      ),
    ).rejects.toMatchObject({ response: { code: 'CA_SAME_CERTIFICATE' } });
    expect([...store.challenges.keys()]).toEqual([]);
  });

  test('签名证没变、只换了加密证：照常发出换绑挑战', async () => {
    // 会挂的改动：比对只看签名证——换发了加密证的盾被当成「没变」拦下
    const db = makeDb({ bindings: [activeBinding('cert-sign', 'cert-enc')] });
    const store = makeChallengeStore();

    const res = (await makeController(db, store).createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(SIGN_PEM, OTHER_CERT_B64) } as never,
      REQ as never,
    )) as Row;

    expect(res).toMatchObject({ challengeId: 'ca-ch-1', purpose: 'replace', expectedActiveBindingId: 'binding-1' });
  });

  test('加密证没变、只换了签名证：照常发出换绑挑战', async () => {
    // 会挂的改动：比对只看加密证——换了签名证的盾被当成「没变」拦下
    const db = makeDb({ bindings: [activeBinding('cert-sign', 'cert-enc')] });
    const store = makeChallengeStore();

    const res = (await makeController(db, store).createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(SIGN2_PEM, ENC_PEM) } as never,
      REQ as never,
    )) as Row;

    expect(res).toMatchObject({ challengeId: 'ca-ch-1', purpose: 'replace', expectedActiveBindingId: 'binding-1' });
  });

  test('还没绑定过：没有当前绑定可比，照常发出首次绑定挑战', async () => {
    // 会挂的改动：没有生效中的绑定时比对出错（把「没绑定」当成「同一组证书」）
    const db = makeDb();
    const store = makeChallengeStore();

    const res = (await makeController(db, store).createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(SIGN_PEM, ENC_PEM) } as never,
      REQ as never,
    )) as Row;

    expect(res).toMatchObject({ challengeId: 'ca-ch-1', purpose: 'bind', expectedActiveBindingId: null });
  });

  test('手里还留着旧方式的生效中绑定行：按首次绑定发挑战（旧方式行不算当前 CA 绑定）', async () => {
    // 会挂的改动：找「当前绑定」不分绑定方式，把旧方式行当成当前 CA 绑定——发出的是换绑挑战、带的是旧方式行的编号，
    // 页面按「没绑过」传空编号，到绑定那一步必被判成「绑定状态已变化」，这个账号从此绑不上 CA
    const db = makeDb({ bindings: [legacyBinding] });
    const store = makeChallengeStore();

    const res = (await makeController(db, store).createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(SIGN_PEM, ENC_PEM) } as never,
      REQ as never,
    )) as Row;

    expect(res).toMatchObject({ challengeId: 'ca-ch-1', purpose: 'bind', expectedActiveBindingId: null });
  });
});

describe('绑定挑战：选完证书就核对身份（盾插错了不用输 PIN）', () => {
  /** 另一家公司的账号的统一社会信用代码 */
  const ANOTHER_COMPANY = '91510100MA6CMYAY32';
  const MISMATCH_TEXT = `证书主体识别号（${CREDIT_CODE}）与账号统一社会信用代码（${ANOTHER_COMPANY}）不一致`;
  const NO_ID_TEXT = '证书主体缺少机构识别号（SN/OU=NO.1），无法绑定企业账号';
  const challengeWith = (db: ReturnType<typeof makeDb>, store: ReturnType<typeof makeChallengeStore>, signCertPem: string) =>
    makeController(db, store).createBindChallenge(
      { credentialProofId: 'proof-1', ...certsOf(signCertPem, ENC_PEM) } as never, REQ as never,
    );
  /** 账号没绑定、已绑定两种情形——首次绑定和换证都在选证书这一步拦 */
  const BINDING_STATE: Array<[string, Binding[]]> = [
    ['没绑定（首次绑定）', []],
    ['已绑定（换一张证书）', [activeBinding('cert-sign', 'cert-enc')]],
  ];

  test.each(BINDING_STATE)('签名证书是别家公司的，账号%s：不发挑战，说清是哪两个号对不上', async (_label, bindings) => {
    // 会挂的改动：身份核对只在提交绑定那一步做——盾插错了要输完 PIN、签完名才被告知（2026-12-16 用户真盾实测）
    const db = makeDb({ bindings, creditCode: ANOTHER_COMPANY });
    const store = makeChallengeStore();

    await expect(challengeWith(db, store, SIGN_PEM)).rejects.toMatchObject({
      response: { code: 'CA_IDENTITY_MISMATCH', error: MISMATCH_TEXT },
    });
    expect([...store.challenges.keys()]).toEqual([]);
  });

  test('签名证书主体里没有机构识别号：不发挑战，说明缺什么', async () => {
    // 会挂的改动：没有识别号的证书（个人证书）在选证书这一步放行——留给提交绑定那一步去拒
    const db = makeDb();
    const store = makeChallengeStore();

    await expect(challengeWith(db, store, OTHER_CERT_B64)).rejects.toMatchObject({
      response: { code: 'CA_IDENTITY_MISMATCH', error: NO_ID_TEXT },
    });
    expect([...store.challenges.keys()]).toEqual([]);
  });

  test('账号没有统一社会信用代码：有识别号的证书照常发挑战，没有识别号的照样拒', async () => {
    // 会挂的改动：判定写成「账号没有信用代码就整个放行」——没有识别号的证书（个人证书）绑得上没有信用代码的账号
    await expect(challengeWith(makeDb({ creditCode: null }), makeChallengeStore(), SIGN_PEM))
      .resolves.toMatchObject({ challengeId: 'ca-ch-1' });
    await expect(challengeWith(makeDb({ creditCode: null }), makeChallengeStore(), OTHER_CERT_B64))
      .rejects.toMatchObject({ response: { code: 'CA_IDENTITY_MISMATCH', error: NO_ID_TEXT } });
  });

  test('同一家企业的另一张签名证：核对只拦对不上的，照常发挑战', async () => {
    // 会挂的改动：核对写成「识别号等于上一张证书的」之类——换发的证书被当成别家公司的
    const db = makeDb();
    const store = makeChallengeStore();

    const res = (await challengeWith(db, store, SIGN2_PEM)) as Row;

    expect(res).toMatchObject({ challengeId: 'ca-ch-1', purpose: 'bind', expectedActiveBindingId: null });
  });

  test('签名证书平台读不出来（不是国密 SM2 证书，或内容损坏）：按证书类型不支持拒绝，说清找谁，不报服务器错误', async () => {
    // 会挂的改动：选证书这一步读不出证书就让解析的报错原样往外抛——成了服务器错误，页面只能显示兜底的那句话
    const db = makeDb();
    const store = makeChallengeStore();
    // 解析器具体报了什么只进日志——响应里不带内部说法
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      await expect(challengeWith(db, store, Buffer.from('not-a-certificate-0123456789-0123456789').toString('base64')))
        .rejects.toMatchObject({
          response: { code: 'CA_ALG_UNSUPPORTED', error: '证书的类型平台不支持——请联系证书发放机构确认后更换证书' },
        });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('签名证书解析失败'));
    } finally {
      warn.mockRestore();
    }
    expect([...store.challenges.keys()]).toEqual([]);
  });

  test('提交绑定那一步照样核对，与选证书那一步同一句话（挑战发了以后换成别家公司的证书也绑不上）', async () => {
    // 会挂的改动：核对挪到选证书那一步以后，把提交绑定那一份删了
    const db = makeDb({ creditCode: ANOTHER_COMPANY });
    const store = makeChallengeStore();
    const controller = makeController(db, store);
    const submit = (signCertPem: string) => controller.bind(
      { credentialScheme: 'scca-pkcs7', challengeId: 'ca-ch-1', signP7: '盾内签名', credentialProofId: 'proof-1',
        ...certsOf(signCertPem, ENC_PEM), expectedActiveBindingId: null } as never,
      REQ as never,
    );

    await expect(submit(SIGN_PEM)).rejects.toMatchObject({ response: { code: 'CA_IDENTITY_MISMATCH', error: MISMATCH_TEXT } });
    await expect(submit(OTHER_CERT_B64)).rejects.toMatchObject({ response: { code: 'CA_IDENTITY_MISMATCH', error: NO_ID_TEXT } });
    expect(db.bindings).toEqual([]);
  });
});

describe('绑定：签名证书的占用登记归谁', () => {
  test('签名证没变、换了一张加密证：换绑成功——新绑定生效、旧绑定作废，签名证的登记原样不动（没释放）', async () => {
    // 会挂的改动：
    // ① 绑定不看登记归属、一律新增登记——撞唯一键，自己的证书被报成「已被其他主体占用」；
    // ② 「当前绑定与预期一致」的复核排在撤销旧绑定之后——撤销后生效中的绑定恒为空，换绑必被判成「绑定状态已变化」
    const db = makeDb({ bindings: [activeBinding('cert-sign', 'cert-enc')], claims: [ownClaim] });

    const result = await attemptRebind(db, makeChallengeStore(), SIGN_PEM, OTHER_CERT_B64, 'binding-1');

    expect(result).toEqual({ cert: { id: 'binding-2', credentialScheme: 'scca-pkcs7' }, evidenceId: expect.any(String) });
    expect(db.bindings).toEqual([
      expect.objectContaining({ id: 'binding-1', bindingStatus: 'REVOKED' }),
      expect.objectContaining({
        id: 'binding-2', bindingStatus: 'ACTIVE', supplierId: SUPPLIER_ID,
        signingCaCertificateId: 'cert-sign', encryptionCaCertificateId: 'cert-other',
      }),
    ]);
    expect(db.claims).toEqual([ownClaim]);
  });

  test('换成另一张还没登记的签名证：换绑成功，签名证登记到本账号名下', async () => {
    // 会挂的改动：复核排在撤销旧绑定之后（同上一条②）；或已有登记才处理、没有登记却漏了新增——这张签名证以后谁都能再绑
    const db = makeDb({ bindings: [activeBinding('cert-previous', 'cert-enc')] });

    await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1');

    expect(db.bindings.map((b) => [b.id, b.bindingStatus])).toEqual([['binding-1', 'REVOKED'], ['binding-2', 'ACTIVE']]);
    expect(db.claims).toEqual([{ certificateId: 'cert-sign', supplierId: SUPPLIER_ID, status: 'ACTIVE', releaseAt: null }]);
  });

  test('签名证登记在别的账号名下：拒绝绑定，本账号现有的绑定与那条登记都原样保留', async () => {
    // 会挂的改动：登记归属不拦——同一张签名证书绑到两个账号上
    const foreignClaim: Claim = { certificateId: 'cert-sign', supplierId: OTHER_SUPPLIER_ID, status: 'ACTIVE', releaseAt: null };
    const existing = activeBinding('cert-previous', 'cert-enc');
    const db = makeDb({ bindings: [existing], claims: [foreignClaim] });

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1'))
      .rejects.toMatchObject({ response: { code: 'CA_CERT_ALREADY_CLAIMED' } });

    expect(db.bindings).toEqual([existing]);
    expect(db.claims).toEqual([foreignClaim]);
  });

  test('发完挑战后绑定被别处改过（页面以为还没绑，库里已有生效中的绑定）：拒绝，库原样', async () => {
    // 会挂的改动：复核被去掉，或又排回撤销旧绑定之后——撤销后生效中的绑定恒为空，与「预期没有绑定」恰好相等，拦不住
    const existing = activeBinding('cert-previous', 'cert-enc');
    const db = makeDb({ bindings: [existing] });

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, null))
      .rejects.toMatchObject({ response: { code: 'CA_BINDING_CHANGED' } });

    expect(db.bindings).toEqual([existing]);
    expect(db.claims).toEqual([]);
  });

  test('手里还留着旧方式的生效中绑定行：首次绑定 CA 照常成功，旧方式行一并作废', async () => {
    // 会挂的改动：复核「当前绑定与预期一致」时不分绑定方式——读到旧方式行、对不上页面传的空编号，
    // 拒绝绑定；刷新页面也不解决（页面只认 CA 绑定），这个账号从此绑不上 CA、投不了标
    const db = makeDb({ bindings: [legacyBinding] });

    const result = await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, null);

    expect(result).toEqual({ cert: { id: 'binding-2', credentialScheme: 'scca-pkcs7' }, evidenceId: expect.any(String) });
    expect(db.bindings.map((b) => [b.id, b.bindingStatus, b.credentialScheme])).toEqual([
      ['legacy-1', 'REVOKED', 'legacy-raw-sm2'],
      ['binding-2', 'ACTIVE', 'scca-pkcs7'],
    ]);
  });
});

describe('绑定：作废旧绑定、建立新绑定都留痕', () => {
  test('换绑：被换掉的旧绑定记下作废原因，并写一行审计（谁、把哪一条换成了哪一条）', async () => {
    // 会挂的改动：旧绑定只记作废时间、不记原因，也不写审计——事后看不出这条绑定是被本人换绑换掉的，
    // 还是出了别的事（契约第 67 条：旧行要带作废时刻、原因与操作人）
    const db = makeDb({ bindings: [activeBinding('cert-previous', 'cert-enc')] });

    await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1');

    expect(db.bindings[0]).toMatchObject({ id: 'binding-1', bindingStatus: 'REVOKED', revocationReason: 'replaced' });
    // 行编号与时间由库生成，不是这一笔写进去的——去掉以后逐键比对，多写一个键也会被发现
    delete db.audits[0].id;
    delete db.audits[0].createdAt;
    expect(db.audits).toEqual([{
      userId: 'user-1', action: 'CA_BIND', resourceType: 'supplier_cert', resourceId: 'binding-2',
      details: {
        supplierId: SUPPLIER_ID, replacedBindingIds: ['binding-1'],
        signCertSerialHex: SIGN_SERIAL_HEX, encCertSerialHex: ENC_SERIAL_HEX,
      },
      ipAddress: '10.0.0.8', userAgent: 'ua/1',
    }]);
  });

  test('首次绑定：也写一行审计，没有被换掉的绑定', async () => {
    const db = makeDb();

    await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, null);

    expect(db.bindings.map((b) => [b.id, b.bindingStatus])).toEqual([['binding-1', 'ACTIVE']]);
    expect(db.audits).toMatchObject([{
      userId: 'user-1', action: 'CA_BIND', resourceId: 'binding-1', details: { supplierId: SUPPLIER_ID, replacedBindingIds: [] },
    }]);
  });

  test('审计写不进去：整笔回滚，旧绑定照旧生效', async () => {
    // 会挂的改动：审计写在事务之外、或写失败不阻断——库里的绑定换成了新的，审计里却没有这一笔
    const db = makeDb({ bindings: [activeBinding('cert-previous', 'cert-enc')] });
    db.hooks.auditFails = true;

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1')).rejects.toThrow('审计表写不进去');
    expect(db.bindings).toEqual([expect.objectContaining({ id: 'binding-1', bindingStatus: 'ACTIVE', revocationReason: null })]);
    expect(db.audits).toEqual([]);
  });
});

describe('绑定：同一账号两处同时操作', () => {
  test('复核通过后、作废之前旧绑定已被别处换掉：拒绝，不写审计', async () => {
    // 会挂的改动：作废旧绑定不认改到了几行（改不到也往下走）——另一处刚换上的新绑定被这一笔悄悄换掉，两边都以为自己成功了
    const db = makeDb({ bindings: [activeBinding('cert-previous', 'cert-enc')] });
    db.hooks.revokedCount = 0;

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1'))
      .rejects.toMatchObject({ response: { code: 'CA_BINDING_CHANGED' } });
    expect(db.audits).toEqual([]);
    expect(db.claims).toEqual([]);
  });

  test('两处同时首次绑定、后到的撞上「一人一条生效中绑定」：按「绑定状态已变化」拒绝，不报服务器错误', async () => {
    // 会挂的改动：唯一约束冲突原样往上抛——另一处刚绑成功，这一处看到的却是「数据操作失败」
    const db = makeDb();
    db.hooks.createUniqueViolation = true;

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, null))
      .rejects.toMatchObject({ response: { code: 'CA_BINDING_CHANGED' } });
    expect(db.bindings).toEqual([]);
    expect(db.audits).toEqual([]);
  });
});

describe('绑定：占用登记跟着绑定走（与取消绑定同一口径）', () => {
  test('取消绑定之后重新绑定同一张签名证书：登记回到占用中', async () => {
    // 会挂的改动：绑定只新增登记、不认已释放的登记——登记停在「已释放」，与生效中的绑定对不上
    const db = makeDb({ claims: [{ ...ownClaim, status: 'RELEASED', releaseAt: new Date('2026-12-16T01:00:00.000Z') }] });

    await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, null);

    expect(db.bindings.map((b) => [b.id, b.bindingStatus])).toEqual([['binding-1', 'ACTIVE']]);
    expect(db.claims).toEqual([{ certificateId: 'cert-sign', supplierId: SUPPLIER_ID, status: 'ACTIVE', releaseAt: null }]);
  });

  test('换绑到另一张签名证书：旧证书的登记释放，新证书的登记在本账号名下', async () => {
    // 会挂的改动：换绑不释放旧证书的登记——旧证书的登记永远停在「占用中」，与它已作废的绑定对不上
    const db = makeDb({ bindings: [activeBinding('cert-previous', 'cert-enc')], claims: [previousClaim] });

    await attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1');

    expect(db.claims).toEqual([
      { certificateId: 'cert-previous', supplierId: SUPPLIER_ID, status: 'RELEASED', releaseAt: expect.any(Date) },
      { certificateId: 'cert-sign', supplierId: SUPPLIER_ID, status: 'ACTIVE', releaseAt: null },
    ]);
  });

  test('换成另一张签名证被拒（登记在别的账号名下）：旧证书的登记不释放', async () => {
    // 会挂的改动：释放排在「这是谁的登记」之前且事务不回滚——绑定没换成，旧证书的登记却被释放了
    const db = makeDb({
      bindings: [activeBinding('cert-previous', 'cert-enc')],
      claims: [previousClaim, { certificateId: 'cert-sign', supplierId: OTHER_SUPPLIER_ID, status: 'ACTIVE', releaseAt: null }],
    });

    await expect(attemptRebind(db, makeChallengeStore(), SIGN_PEM, ENC_PEM, 'binding-1'))
      .rejects.toMatchObject({ response: { code: 'CA_CERT_ALREADY_CLAIMED' } });

    expect(db.claims[0]).toEqual(previousClaim);
  });
});
