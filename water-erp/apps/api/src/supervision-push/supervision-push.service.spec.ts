// apps/api/src/supervision-push/supervision-push.service.spec.ts
// A-153：getStatus gate.reason 须返回业务中文错误文本（前端闸门提示直接展示），
// 而非 Nest HttpException 的类默认 message（如 'Conflict'）。
import { SupervisionPushService } from './supervision-push.service';

/** 直接 new（依赖全部 mock）——getStatus 只触碰 systemConfig.get / prisma 查询三处 */
function makeSvc(overrides?: {
  bidProject?: unknown;
  bidSignPacket?: unknown;
  findProject?: () => Promise<unknown>;
}) {
  const prisma = {
    bidProject: { findUnique: overrides?.findProject ?? (async () => overrides?.bidProject ?? null) },
    bidSignPacket: { findUnique: async () => overrides?.bidSignPacket ?? null },
    supervisionPushLog: { findFirst: async () => null },
  };
  const systemConfig = { get: async () => null };
  return new SupervisionPushService(
    prisma as never,
    {} as never, // StorageService（getStatus 不触达）
    systemConfig as never,
    {} as never, // BidSignPacketService（闸门未过时 buildSnapshot 不会被调用）
    {} as never, // PlatformSigningService
  );
}

describe('SupervisionPushService.getStatus gate.reason', () => {
  it('项目不存在 → 返回业务文本「项目不存在」（而非 NotFound message）', async () => {
    const st = await makeSvc().getStatus('p-nope');
    expect(st.gate.ready).toBe(false);
    expect(st.gate.reason).toBe('项目不存在');
  });

  it('签字包未生成 → 返回中文业务错误文本', async () => {
    const st = await makeSvc({ bidProject: { id: 'p1', projectCode: 'BID-1' } }).getStatus('p1');
    expect(st.gate.ready).toBe(false);
    expect(st.gate.reason).toBe('评标签字包未生成，无法推送评标报告');
  });

  it('非 HttpException（普通 Error）→ 保持 e.message 回退', async () => {
    const st = await makeSvc({
      findProject: async () => { throw new Error('数据库连接失败'); },
    }).getStatus('p1');
    expect(st.gate.ready).toBe(false);
    expect(st.gate.reason).toBe('数据库连接失败');
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 10：闸门原因与推送台账的失败原因都上页面 ──
  it('普通 Error 的消息是英文技术串 → gate.reason 回中文兜底，原文不回前端', async () => {
    const st = await makeSvc({
      findProject: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432'); },
    }).getStatus('p1');
    expect(st.gate.ready).toBe(false);
    expect(st.gate.reason).toMatch(/[一-鿿]/);
    expect(st.gate.reason).not.toMatch(/[A-Za-z]{2,}/);
  });

  /** push() 只依赖这几个私有环节——按原型直构后逐个换掉，fetch 换成全局桩 */
  function makePushSvc(fetchImpl: () => Promise<unknown>) {
    const svc: any = Object.create(SupervisionPushService.prototype);
    svc.logger = { warn: jest.fn(), error: jest.fn() }; // 类字段不随原型直构初始化
    svc.getConfig = async () => ({ enabled: true, endpoint: 'https://push.example.invalid/r', platformCode: 'SC-TEST', timeoutMs: 1000, authToken: '' });
    svc.buildEvaluationEnvelope = async () => ({
      envelope: { x: 1 }, fingerprint: 'f'.repeat(64), signature: { certDn: 'CN=test' }, project: { projectCode: 'BID-1' },
    });
    svc.storage = { upload: async () => undefined };
    svc.prisma = {
      // 旧轮写闸（2026-12-07）首读——无 PMI 挂载 → 放行
      bidProject: { findUnique: async () => ({ round: 1, projectManagementItemId: null }) },
      fileAsset: { create: async () => ({ id: 'asset-1' }) },
      supervisionPushLog: { count: async () => 0, create: async (a: any) => ({ id: 'log-1', ...a.data }) },
      auditLog: { create: async () => ({}) },
    };
    const original = global.fetch;
    (global as any).fetch = jest.fn(fetchImpl);
    return {
      svc,
      restore: () => { (global as any).fetch = original; },
    };
  }

  it('推送请求抛出英文异常（连接被拒、超时）→ 台账行 FAILED，失败原因落中文、原文不落库', async () => {
    const errors = ['fetch failed', 'connect ECONNREFUSED 10.60.14.14:443', 'The operation was aborted due to timeout'];
    for (const message of errors) {
      const { svc, restore } = makePushSvc(async () => { throw new Error(message); });
      try {
        const log: any = await svc.push('p1', 'EVALUATION_REPORT', 'u1');
        expect(log.status).toBe('FAILED');
        expect(log.errorMessage).toMatch(/[一-鿿]/);
        expect(log.errorMessage).not.toMatch(/[A-Za-z]{2,}/);
        // 原文不落库，但要留排查线索
        expect(svc.logger.warn).toHaveBeenCalledWith(expect.stringContaining(message));
      } finally { restore(); }
    }
  });

  it('推送请求抛出的是中文业务提示 → 失败原因照带这句', async () => {
    const { svc, restore } = makePushSvc(async () => { throw new Error('信封签名失败：签名私钥不可用'); });
    try {
      const log: any = await svc.push('p1', 'EVALUATION_REPORT', 'u1');
      expect(log.status).toBe('FAILED');
      expect(log.errorMessage).toBe('信封签名失败：签名私钥不可用');
    } finally { restore(); }
  });

  it('未配置时 config 给出 env 缺省值（enabled=false / timeoutMs=8000）', async () => {
    const st = await makeSvc({ bidProject: { id: 'p1' } }).getStatus('p1');
    expect(st.config.enabled).toBe(false);
    expect(st.config.timeoutMs).toBe(8000);
    expect(st.latest).toBeNull();
  });
});
