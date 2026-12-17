/**
 * 取消 CA 证书绑定（2026-12-16）。
 *
 * 供应商本人验过登录密码之后，把自己生效中的 CA 证书绑定撤掉。要点：
 *  - 只动「路径上这一条、而且是生效中」的绑定——撤不掉别人刚绑上去的新证；
 *  - 有在途业务就拦，而且不动密码验证的凭据（那是一次性的，拦下就作废的话，办完在途业务还得重新验密码）；
 *  - 绑定行、占用登记、版本号、审计在同一笔事务里，哪一步失败都不留半截。
 *
 * 库是按真库的行为写的内存实现：事务里读得到自己的写入、失败回滚；凭据证明只能消费一次。
 */
import { ConflictException } from '@nestjs/common';
import { CaUnbindService } from './ca-unbind.service';

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);

interface Binding {
  id: string; supplierId: string; bindingStatus: string; credentialScheme: string;
  signingCaCertificateId: string | null; encryptionCaCertificateId: string | null; revokedAt: Date | null; revocationReason: string | null;
}
interface Claim { certificateId: string; supplierId: string | null; status: string; releaseAt: Date | null }

/** 本供应商生效中的 CA 绑定行 */
const OWN_BINDING: Binding = {
  id: 'bind-1', supplierId: 'sup-1', bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7',
  signingCaCertificateId: 'cert-sign', encryptionCaCertificateId: 'cert-enc', revokedAt: null, revocationReason: null,
};
const OWN_CLAIM: Claim = { certificateId: 'cert-sign', supplierId: 'sup-1', status: 'ACTIVE', releaseAt: null };

function makeDb(seed: { binding?: Partial<Binding>; claims?: Claim[] } = {}) {
  const supplier = { id: 'sup-1', userId: 'user-1', caCredentialRevision: 4 };
  const bindings: Binding[] = [{ ...OWN_BINDING, ...seed.binding }];
  const claims: Claim[] = (seed.claims ?? [OWN_CLAIM]).map((c) => ({ ...c }));
  const audits: Row[] = [];
  /** beforeTx＝事务开始前别人已经提交的改动（回滚撤不掉它）；auditFails＝审计表写不进去 */
  const hooks: { beforeTx?: () => void; auditFails?: boolean } = {};

  const updateMany = (rows: Row[], required: string[] = []) => async ({ where, data }: { where: Row; data: Row }) => {
    // 与真库一致：必填列拿 null 去筛，库直接报错，不会悄悄当成「没有匹配的行」
    for (const column of required) {
      if (where[column] === null) throw new Error(`Argument \`${column}\` must not be null`);
    }
    const hit = rows.filter((row) => matches(row, where));
    for (const row of hit) Object.assign(row, data);
    return { count: hit.length };
  };
  const tx = {
    supplierCert: { updateMany: updateMany(bindings as unknown as Row[]) },
    caSigningCertificateClaim: { updateMany: updateMany(claims as unknown as Row[], ['certificateId']) },
    supplier: {
      update: async ({ data }: { data: { caCredentialRevision: { increment: number } } }) => {
        supplier.caCredentialRevision += data.caCredentialRevision.increment;
        return { ...supplier };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Row }) => {
        if (hooks.auditFails) throw new Error('审计表写不进去');
        audits.push(JSON.parse(JSON.stringify(data)));
        return { id: `audit-${audits.length}` };
      },
    },
  };
  const prisma = {
    supplier: {
      findUnique: async ({ where }: { where: { userId: string } }) => (supplier.userId === where.userId ? { ...supplier } : null),
    },
    supplierCert: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = bindings.find((b) => b.id === where.id);
        return row ? {
          ...row,
          signingCaCertificate: row.signingCaCertificateId ? { serialHex: '3BF7E28C' } : null,
          encryptionCaCertificate: row.encryptionCaCertificateId ? { serialHex: '37BF4BFD' } : null,
        } : null;
      },
    },
    $transaction: async (run: (t: typeof tx) => Promise<unknown>) => {
      hooks.beforeTx?.();
      const snapshot = JSON.parse(JSON.stringify({ bindings, claims, supplier }));
      try {
        return await run(tx);
      } catch (e) {
        bindings.splice(0, bindings.length, ...snapshot.bindings);
        claims.splice(0, claims.length, ...snapshot.claims);
        Object.assign(supplier, snapshot.supplier);
        throw e;
      }
    },
  };
  return { prisma, bindings, claims, audits, supplier, hooks };
}

/** 密码验证凭据（真实现在缓存里）：按账号与动作核对，核对通过即作废 */
function makeProofs(stored0: Array<[string, string, string]> = [['proof-1', 'user-1', 'revoke']]) {
  const stored = new Map(stored0.map(([proofId, userId, action]) => [proofId, { userId, action }]));
  const calls: Array<[string, string, string]> = [];
  return {
    calls,
    has: (proofId: string) => stored.has(proofId),
    remaining: () => [...stored.keys()].sort(),
    challengeService: {
      consumeProof: async (proofId: string, userId: string, action: string) => {
        calls.push([proofId, userId, action]);
        const p = stored.get(proofId);
        if (!p || p.userId !== userId || p.action !== action) return false;
        stored.delete(proofId);
        return true;
      },
    },
  };
}

/** 在途门禁的桩：记下问的是哪个供应商、哪种说法 */
function makeGate(blocked = false) {
  const calls: Array<[string, string]> = [];
  return {
    calls,
    eligibilityService: {
      assertNoPendingCredentialWork: async (supplierId: string, verb: string) => {
        calls.push([supplierId, verb]);
        if (blocked) {
          throw new ConflictException({ error: '存在在途业务（1 项待办），须先完成后再取消绑定', code: 'CERT_DEPENDENCIES_PENDING' });
        }
      },
    },
  };
}

const INPUT = { userId: 'user-1', bindingId: 'bind-1', credentialProofId: 'proof-1', ipAddress: '10.0.0.8', userAgent: 'ua/1' };

function build(db = makeDb(), proofs = makeProofs(), gate = makeGate()) {
  return {
    db, proofs, gate,
    svc: new CaUnbindService(db.prisma as never, proofs.challengeService as never, gate.eligibilityService as never),
  };
}

describe('取消绑定：办成之后', () => {
  test('绑定行撤销、占用登记释放、版本号加一、写一行审计；凭据按「取消绑定」动作消费', async () => {
    const { svc, db, proofs, gate } = build();

    const result = await svc.revoke(INPUT);

    expect(result).toEqual({
      cert: { id: 'bind-1', credentialScheme: 'scca-pkcs7', bindingStatus: 'REVOKED' },
      caCredentialRevision: 5,
    });
    // 证书引用、绑定时间不动，只记撤销时刻与原因
    expect(db.bindings).toHaveLength(1);
    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'REVOKED', revocationReason: 'self-unbind', signingCaCertificateId: 'cert-sign' });
    expect(db.bindings[0]!.revokedAt).toBeInstanceOf(Date);
    // 占用登记：释放，主体归属留着
    expect(db.claims[0]).toMatchObject({ certificateId: 'cert-sign', supplierId: 'sup-1', status: 'RELEASED' });
    expect(db.claims[0]!.releaseAt).toBeInstanceOf(Date);
    expect(db.supplier.caCredentialRevision).toBe(5);
    expect(db.audits).toEqual([{
      userId: 'user-1', action: 'CA_UNBIND', resourceType: 'supplier_cert', resourceId: 'bind-1',
      details: { supplierId: 'sup-1', signCertSerialHex: '3bf7e28c', encCertSerialHex: '37bf4bfd' },
      ipAddress: '10.0.0.8', userAgent: 'ua/1',
    }]);
    expect(proofs.calls).toEqual([['proof-1', 'user-1', 'revoke']]);
    expect(proofs.has('proof-1')).toBe(false);
    expect(gate.calls).toEqual([['sup-1', '取消绑定']]);
  });

  test('绑定行没挂签名证书（数据异常）：照样取消，不去动占用登记', async () => {
    const { svc, db } = build(makeDb({ binding: { signingCaCertificateId: null } }));

    await svc.revoke(INPUT);

    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'REVOKED', revocationReason: 'self-unbind' });
    expect(db.claims[0]).toMatchObject({ status: 'ACTIVE', releaseAt: null });
    expect(db.audits).toHaveLength(1);
  });

  test('绑定行没挂加密证书（数据异常）：照样取消，审计里加密证书序列号记空', async () => {
    const { svc, db } = build(makeDb({ binding: { encryptionCaCertificateId: null } }));

    await svc.revoke(INPUT);

    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'REVOKED', revocationReason: 'self-unbind' });
    expect((db.audits[0]!.details as Row).encCertSerialHex).toBeNull();
  });
});

describe('取消绑定：这些情形不办，凭据也不作废', () => {
  /** 库与凭据当前的样子（被拒前后逐字比对） */
  const stateOf = (db: ReturnType<typeof makeDb>, proofs: ReturnType<typeof makeProofs>) =>
    JSON.stringify({ bindings: db.bindings, claims: db.claims, supplier: db.supplier, audits: db.audits, proofs: [...proofs.remaining()] });

  test('绑定行不存在 → 404 CERT_NOT_FOUND', async () => {
    const { svc, db, proofs } = build();
    const before = stateOf(db, proofs);
    await expect(svc.revoke({ ...INPUT, bindingId: 'bind-nope' })).rejects.toMatchObject({ status: 404, response: { code: 'CERT_NOT_FOUND' } });
    expect(stateOf(db, proofs)).toBe(before);
  });

  test('别人的绑定 → 403 FORBIDDEN', async () => {
    const { svc, db, proofs } = build(makeDb({ binding: { supplierId: 'sup-other' } }));
    const before = stateOf(db, proofs);
    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 403, response: { code: 'FORBIDDEN' } });
    expect(stateOf(db, proofs)).toBe(before);
  });

  test('旧方式的绑定行 → 400 NOT_CA_BINDING', async () => {
    const { svc, db, proofs } = build(makeDb({ binding: { credentialScheme: 'legacy-raw-sm2' } }));
    const before = stateOf(db, proofs);
    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 400, response: { code: 'NOT_CA_BINDING' } });
    expect(stateOf(db, proofs)).toBe(before);
  });

  test('已经不是生效中的绑定 → 409 CA_BINDING_CHANGED', async () => {
    const { svc, db, proofs } = build(makeDb({ binding: { bindingStatus: 'REVOKED' } }));
    const before = stateOf(db, proofs);
    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 409, response: { code: 'CA_BINDING_CHANGED' } });
    expect(stateOf(db, proofs)).toBe(before);
  });

  test('登录人不是供应商 → 403 SUPPLIER_NOT_FOUND', async () => {
    const { svc, db, proofs } = build();
    await expect(svc.revoke({ ...INPUT, userId: 'user-other' })).rejects.toMatchObject({ status: 403, response: { code: 'SUPPLIER_NOT_FOUND' } });
    expect(db.audits).toHaveLength(0);
    expect(proofs.calls).toEqual([]);
  });

  test('有在途业务 → 409 CERT_DEPENDENCIES_PENDING；门禁先于凭据，凭据留着', async () => {
    const { svc, db, proofs } = build(makeDb(), makeProofs(), makeGate(true));
    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 409, response: { code: 'CERT_DEPENDENCIES_PENDING' } });
    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'ACTIVE' });
    expect(db.claims[0]).toMatchObject({ status: 'ACTIVE' });
    expect(db.audits).toHaveLength(0);
    expect(proofs.has('proof-1')).toBe(true);
  });
});

describe('取消绑定：凭据与并发', () => {
  test('凭据证明无效 → 403 REAUTH_REQUIRED，什么都不写', async () => {
    const { svc, db, proofs } = build(makeDb(), makeProofs([['proof-1', 'user-1', 'bind']]));
    // 存的是「绑定」动作的凭据——拿来取消绑定不对口径
    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 403, response: { code: 'REAUTH_REQUIRED' } });
    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'ACTIVE' });
    expect(db.claims[0]).toMatchObject({ status: 'ACTIVE' });
    expect(db.audits).toHaveLength(0);
    expect(proofs.has('proof-1')).toBe(true);
  });

  test('门禁通过之后、提交之前这条绑定已不在生效中 → 409 CA_BINDING_CHANGED，登记与版本号不动', async () => {
    const { svc, db } = build();
    db.hooks.beforeTx = () => { db.bindings[0]!.bindingStatus = 'REVOKED'; };

    await expect(svc.revoke(INPUT)).rejects.toMatchObject({ status: 409, response: { code: 'CA_BINDING_CHANGED' } });
    expect(db.claims[0]).toMatchObject({ status: 'ACTIVE', releaseAt: null });
    expect(db.supplier.caCredentialRevision).toBe(4);
    expect(db.audits).toHaveLength(0);
  });

  test('审计写不进去：整笔回滚，绑定与登记都还是生效中', async () => {
    const { svc, db } = build();
    db.hooks.auditFails = true;

    await expect(svc.revoke(INPUT)).rejects.toThrow('审计表写不进去');
    expect(db.bindings[0]).toMatchObject({ bindingStatus: 'ACTIVE', revocationReason: null });
    expect(db.bindings[0]!.revokedAt).toBeNull();
    expect(db.claims[0]).toMatchObject({ status: 'ACTIVE', releaseAt: null });
    expect(db.supplier.caCredentialRevision).toBe(4);
  });
});
