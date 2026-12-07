// apps/api/src/platform-push/platform-push.service.spec.ts
// 对接专项 Phase 1 定向 spec：pending 完整度判定 / preview hash 一致 / dispatch 幂等 409 /
// PAYLOAD_DRIFT 400 / stub 501 / mock 全链 / offline EXPORTED / 脱敏生效 / ITEM_NOT_READY。
// Phase 2 K2 新增：plan 合成项（开标前限定+budget 缺口）/ plan: stage 闸防直传绕过 / fulfillment 信封附履约事件。
// 依赖全部 mock（同 supervision-push.service.spec 的轻量直构风格）；通道用真实薄实现。
import { canonicalJson } from '@water-erp/ukey';
import * as crypto from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { PlatformPushService } from './platform-push.service';
import { ScProvinceChannel } from './channels/sc-province.channel';
import { CebNationalChannel } from './channels/ceb-national.channel';
import { MwrWaterChannel } from './channels/mwr-water.channel';
import { MockChannel } from './channels/mock.channel';
import { OfflineExportChannel } from './channels/offline.export-channel';

const PROJECT = {
  id: 'p1', projectCode: 'BID-1786934256839', name: '引大济岷工程', gbProcureCode: 'GX-SC-2026-000000-01-001',
  procurementMethod: '公开招标', deadline: new Date('2026-08-20T09:00:00Z'), openTime: new Date('2026-08-21T09:00:00Z'),
  ceilingPrice: { toString: () => '1200000.00' } as any, budget: { toString: () => '1500000.00' } as any,
};

/** K2：PMI 关联（pending/loadItems 的 include projectManagementItem 形状） */
const PMI = { title: '引大济岷工程2026年度采购计划', procurementCategory: '工程' };

/** K2：履约事件（ContractFulfillment 行——已交付 + 未付款两条） */
const FULFILLMENTS = [
  { type: 'delivery', dueDate: new Date('2026-09-01T00:00:00Z'), doneDate: new Date('2026-08-30T00:00:00Z') },
  { type: 'payment', dueDate: new Date('2026-10-01T00:00:00Z'), doneDate: null },
];

const ANN = {
  id: 'a1', type: 'BID_NOTICE', title: '引大济岷工程招标公告', content: '<p>正文</p>',
  publishDate: new Date('2026-08-05T00:00:00Z'), publicityEnd: null,
  relatedProjectCode: PROJECT.projectCode, metadata: null, status: 'PUBLISHED',
};

const CONTRACT = {
  id: 'c1', contractCode: 'HT-2026-001', supplierName: '中科院成都信息技术股份有限公司',
  amount: { toString: () => '980000.00' } as any, signedAt: new Date('2026-08-25T00:00:00Z'),
  contractType: 'standard', status: 'signed', projectCode: PROJECT.projectCode, projectId: PROJECT.id,
};

const PENALTY = {
  id: 'pen1', penaltyDocNo: '川水发罚〔2026〕15号', authority: '四川省水利厅',
  decisionDate: new Date('2026-07-01T00:00:00Z'), penaltyContent: '弄虚作假，限制投标 1 年',
  publicUntil: new Date('2027-07-01T00:00:00Z'), supplier: { name: '某建设集团有限公司' },
};

/** 单项路径（preview/dispatch/export——loadItems 走 findUnique） */
function makeSvc(ov: {
  bidProject?: unknown; announcements?: unknown[]; contracts?: unknown[]; penalties?: unknown[];
  fulfillments?: unknown[]; existingLogs?: unknown[]; evalResults?: unknown[]; uploadError?: Error;
  mockChannel?: MockChannel;
} = {}) {
  const created = { pushLogs: [] as any[], supervisionLogs: [] as any[], auditLogs: [] as any[], fileAssets: [] as any[] };
  const prisma = {
    bidProject: { findUnique: async (a: any) =>
      a.where.id === 'p1' || a.where.projectCode === PROJECT.projectCode ? (ov.bidProject ?? PROJECT) : null },
    announcement: { findUnique: async (a: any) => (a.where.id === 'a1' ? (ov.announcements?.[0] ?? ANN) : null) },
    contract: {
      findUnique: async (a: any) => (a.where.id === 'c1' ? (ov.contracts?.[0] ?? CONTRACT) : null),
      // K2：fulfillment 信封回源（按 projectCode 找合同 id 集）
      findMany: async () => ov.contracts ?? [],
    },
    contractFulfillment: { findMany: async () => ov.fulfillments ?? [] },
    supplierPenalty: { findUnique: async (a: any) => (a.where.id === 'pen1' ? (ov.penalties?.[0] ?? PENALTY) : null) },
    bidEvaluationResult: { findMany: async () => ov.evalResults ?? [] },
    platformPushLog: {
      findMany: async (args?: any) => (ov.existingLogs ?? []).filter((l: any) =>
        // Phase 2 K1：尊重预检的 status 过滤（无 status 的行按 SUCCESS 终态处理——与既有用例口径一致）
        !args?.where?.status?.in || args.where.status.in.includes(l.status ?? 'SUCCESS')),
      count: async () => 0,
      create: async (a: any) => { created.pushLogs.push(a.data); return { id: `log-${created.pushLogs.length}`, ...a.data }; },
    },
    bidSupervisionLog: { create: async (a: any) => { created.supervisionLogs.push(a.data); return {}; } },
    auditLog: { create: async (a: any) => { created.auditLogs.push(a.data); return {}; } },
    fileAsset: { create: async (a: any) => { created.fileAssets.push(a.data); return { id: 'asset-1' }; } },
  };
  const storage = { upload: async () => { if (ov.uploadError) throw ov.uploadError; return { key: 'ok' }; } };
  const companyScope = { resolveScope: async () => ({ all: true }), assertInScope: () => undefined } as never;
  const svc = new PlatformPushService(
    prisma as never,
    companyScope,
    new ScProvinceChannel(), new CebNationalChannel(), new MwrWaterChannel(),
    ov.mockChannel ?? new MockChannel(), new OfflineExportChannel(prisma as never, storage as never),
  );
  return { svc, created };
}

/** 批量路径（pending——findMany 三源聚合 + lastPush 归并） */
function makePendingSvc(data: { anns: any[]; contracts: any[]; penalties: any[]; project: any; logs?: any[] }) {
  const prisma = {
    bidProject: { findUnique: async () => data.project },
    announcement: { findMany: async () => data.anns },
    contract: { findMany: async () => data.contracts },
    supplierPenalty: { findMany: async () => data.penalties },
    platformPushLog: { findMany: async () => data.logs ?? [], count: async () => 0, create: async (a: any) => ({ id: 'l', ...a.data }) },
    bidSupervisionLog: { create: async () => ({}) },
    auditLog: { create: async () => ({}) },
    fileAsset: { create: async () => ({ id: 'a' }) },
    bidEvaluationResult: { findMany: async () => [] },
  };
  const companyScope = { resolveScope: async () => ({ all: true }), assertInScope: () => undefined } as never;
  return new PlatformPushService(
    prisma as never,
    companyScope,
    new ScProvinceChannel(), new CebNationalChannel(), new MwrWaterChannel(),
    new MockChannel(), new OfflineExportChannel(prisma as never, { upload: async () => ({}) } as never),
  );
}

const sha = (v: unknown) => crypto.createHash('sha256').update(canonicalJson(v as any)).digest('hex');

describe('PlatformPushService.pending 完整度判定', () => {
  it('公告/合同/全局处罚三源聚合；缺 gbProcureCode+publishDate 的公告行 missing 标注禁推', async () => {
    const svc = makePendingSvc({
      anns: [{ ...ANN, publishDate: null }],
      contracts: [CONTRACT],
      penalties: [PENALTY],
      project: { ...PROJECT, gbProcureCode: null },
    });
    const out = await svc.pending({ projectId: 'p1' });
    const annRow = out.items.find((i: any) => i.itemId === 'announcement:a1')!;
    expect(annRow.ready).toBe(false);
    // CR-08（裁定 A）：missing 随行携带中文 label（组装点即话术源头）；键与话术成对校验
    expect(annRow.missing.map((m: any) => m.key)).toEqual(expect.arrayContaining(['gbProcureCode', 'publishDate']));
    expect(annRow.missing.every((m: any) => typeof m.label === 'string' && m.label.length > 0)).toBe(true);
    // 同项目缺码传导至合同行；金额/签约时间完整
    const conRow = out.items.find((i: any) => i.itemId === 'contract:c1')!;
    expect(conRow.missing.map((m: any) => m.key)).toEqual(['gbProcureCode']);
    // 处罚为全局行（不挂项目），结构化字段全量 → ready
    const penaltyRow = out.items.find((i: any) => i.itemId === 'penalty:pen1')!;
    expect(penaltyRow.ready).toBe(true);
    expect(penaltyRow.missing).toEqual([]);
    expect(out.project.gbProcureCode).toBeNull();
    expect(out.channels.map((c: any) => c.code)).toEqual(['sc_province', 'ceb_national', 'mwr_water', 'mock', 'offline']);
  });

  it('映射完整时 ready=true 且 lastPush 挂最近一次推送态', async () => {
    const svc = makePendingSvc({
      anns: [ANN], contracts: [], penalties: [], project: PROJECT,
      logs: [{ itemId: 'announcement:a1', channel: 'mock', status: 'SUCCESS', createdAt: new Date(), responseSnippet: 'MOCK-1' }],
    });
    const out = await svc.pending({ projectId: 'p1' });
    const annRow = out.items.find((i: any) => i.itemId === 'announcement:a1')!;
    expect(annRow.ready).toBe(true);
    expect(annRow.lastPush).toMatchObject({ channel: 'mock', status: 'SUCCESS', responseSnippet: 'MOCK-1' });
  });

  it('项目不存在 → 404 PROJECT_NOT_FOUND', async () => {
    const svc = makePendingSvc({ anns: [], contracts: [], penalties: [], project: null });
    await expect(svc.pending({ projectId: 'nope' })).rejects.toMatchObject({
      status: 404, response: { code: 'PROJECT_NOT_FOUND' },
    });
  });
});

describe('PlatformPushService K2：plan 合成项（开标前）', () => {
  it('pending：stage=DOWNLOAD → 合成 plan:p1 行（PMI+budget 齐 → ready）；preview 信封含 PMI+BidProject 字段链', async () => {
    const svc = makePendingSvc({
      anns: [], contracts: [], penalties: [],
      project: { ...PROJECT, stage: 'DOWNLOAD', projectManagementItem: PMI },
    });
    const out = await svc.pending({ projectId: 'p1' });
    const planRow = out.items.find((i: any) => i.itemId === 'plan:p1')!;
    expect(planRow.itemType).toBe('plan');
    expect(planRow.title).toBe(`${PROJECT.name}·招标计划`);
    expect(planRow.ready).toBe(true);
    expect(planRow.missing).toEqual([]);
    // loadItems plan: 回源 → 同一 planToItem → 信封字段链（projectName 取 PMI 立项名）
    const prev = await svc.preview({ itemIds: ['plan:p1'] });
    expect(prev.items[0].envelope.itemType).toBe('plan');
    expect(prev.items[0].envelope.fields).toMatchObject({
      projectName: PMI.title,
      procurementCategory: PMI.procurementCategory,
      budget: '1500000.00',
      openTime: PROJECT.openTime.toISOString(),
      deadline: PROJECT.deadline.toISOString(),
      procurementMethod: '公开招标',
    });
  });

  it('pending：budget 缺失 → plan 行 missing 标注禁推；已开标（OPENING）→ 不再合成 plan 行', async () => {
    const svc = makePendingSvc({
      anns: [], contracts: [], penalties: [],
      project: { ...PROJECT, stage: 'DOWNLOAD', budget: null },
    });
    const out = await svc.pending({ projectId: 'p1' });
    const planRow = out.items.find((i: any) => i.itemId === 'plan:p1')!;
    expect(planRow.ready).toBe(false);
    expect(planRow.missing.map((m: any) => m.key)).toEqual(['budget']);
    expect(planRow.missing[0].label).toContain('预算');
    // 开标后计划信息窗口关闭——清单不再出现 plan 行（由招标公告类承接）
    const opened = makePendingSvc({
      anns: [], contracts: [], penalties: [],
      project: { ...PROJECT, stage: 'OPENING' },
    });
    const out2 = await opened.pending({ projectId: 'p1' });
    expect(out2.items.find((i: any) => i.itemId === 'plan:p1')).toBeUndefined();
  });

  it('loadItems stage 闸：plan: 直传但项目已 OPENING → 400 ITEM_NOT_PUSHABLE（防绕过开标前限定）', async () => {
    const svc = makePendingSvc({
      anns: [], contracts: [], penalties: [],
      project: { ...PROJECT, stage: 'OPENING', projectManagementItem: PMI },
    });
    await expect(svc.preview({ itemIds: ['plan:p1'] })).rejects.toMatchObject({
      status: 400, response: { code: 'ITEM_NOT_PUSHABLE' },
    });
  });
});

describe('PlatformPushService K2：fulfillment 信封附履约事件', () => {
  it('PERFORMANCE_NOTICE 公告 → itemType=fulfillment，fields.fulfillments=最近事件（type/dueDate/doneDate ISO）', async () => {
    const { svc } = makeSvc({
      announcements: [{ ...ANN, type: 'PERFORMANCE_NOTICE', title: '引大济岷工程履约公告' }],
      contracts: [CONTRACT],
      fulfillments: FULFILLMENTS,
    });
    const r = await svc.preview({ itemIds: ['announcement:a1'] });
    const env = r.items[0].envelope;
    expect(env.itemType).toBe('fulfillment');
    expect(env.fields.relatedProjectCode).toBe(PROJECT.projectCode);
    expect(env.fields.fulfillments).toEqual([
      { type: 'delivery', dueDate: '2026-09-01T00:00:00.000Z', doneDate: '2026-08-30T00:00:00.000Z' },
      { type: 'payment', dueDate: '2026-10-01T00:00:00.000Z', doneDate: null },
    ]);
  });
});

describe('PlatformPushService.preview', () => {
  it('返回中间信封+payloadHash；hash=sha256(canonicalJson(envelope)) 且两次调用一致', async () => {
    const { svc } = makeSvc();
    const r1 = await svc.preview({ itemIds: ['announcement:a1'] });
    const r2 = await svc.preview({ itemIds: ['announcement:a1'] });
    expect(r1.items[0].payloadHash).toBe(r2.items[0].payloadHash);
    expect(r1.items[0].payloadHash).toBe(sha(r1.items[0].envelope));
    const env = r1.items[0].envelope;
    expect(env.schema).toBe('sc-v2-preview');
    expect(env.itemType).toBe('bid_notice');
    expect(env.gbProcureCode).toBe(PROJECT.gbProcureCode);
    expect(env.fields.procurementMethod).toBe('公开招标');
  });

  it('脱敏生效：mask.ceilingPrice → fields.ceilingPrice=null 且 masked 记录、hash 随之变化', async () => {
    const { svc } = makeSvc();
    const r = await svc.preview({ itemIds: ['announcement:a1'], mask: { ceilingPrice: true } });
    expect(r.items[0].envelope.fields.ceilingPrice).toBeNull();
    expect(r.items[0].envelope.masked).toEqual(['ceilingPrice']);
    const plain = await svc.preview({ itemIds: ['announcement:a1'] });
    expect(plain.items[0].envelope.fields.ceilingPrice).toBe('1200000.00');
    expect(r.items[0].payloadHash).not.toBe(plain.items[0].payloadHash);
  });

  it('不完整行 preview → 400 ITEM_NOT_READY', async () => {
    const { svc } = makeSvc({ bidProject: { ...PROJECT, gbProcureCode: null } });
    await expect(svc.preview({ itemIds: ['announcement:a1'] })).rejects.toMatchObject({
      status: 400, response: { code: 'ITEM_NOT_READY' },
    });
  });

  it('CR-08 评审补漏：ITEM_NOT_READY 消息显键名（{key,label} 契约下 join 前取 key，防 [object Object] 直出 toast）', async () => {
    const { svc } = makeSvc({ bidProject: { ...PROJECT, gbProcureCode: null } });
    const err = await svc.preview({ itemIds: ['announcement:a1'] }).then(
      () => null,
      (e: any) => e,
    );
    expect(err?.getResponse?.().error).toContain('缺 gbProcureCode');
    expect(err?.getResponse?.().error).not.toContain('[object');
  });

  it('itemId 前缀不合法 → 400 INVALID_ITEM_ID', async () => {
    const { svc } = makeSvc();
    await expect(svc.preview({ itemIds: ['bogus:xyz'] })).rejects.toMatchObject({
      status: 400, response: { code: 'INVALID_ITEM_ID' },
    });
  });
});

describe('PlatformPushService.dispatch（人工确认制铁律）', () => {
  it('hash 不一致 → 400 PAYLOAD_DRIFT', async () => {
    const { svc } = makeSvc();
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'mock',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: '0'.repeat(64) }],
    }, 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'PAYLOAD_DRIFT' } });
  });

  it('幂等三元组命中 → 409 ALREADY_PUSHED', async () => {
    const { svc: s0 } = makeSvc();
    const hash = (await s0.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    const { svc } = makeSvc({ existingLogs: [{ itemId: 'announcement:a1' }] });
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'mock',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1')).rejects.toMatchObject({ status: 409, response: { code: 'ALREADY_PUSHED' } });
  });

  it('Phase 2 K1：FAILED 行不占坑——同载荷重推放行（新 attemptNo 行）', async () => {
    const { svc: s0 } = makeSvc();
    const hash = (await s0.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    const { svc, created } = makeSvc({ existingLogs: [{ itemId: 'announcement:a1', status: 'FAILED' }] });
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'mock',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1')).resolves.toBeDefined();
    expect(created.pushLogs.length).toBeGreaterThan(0);
  });

  it('Phase 2 K1：STUB_REFUSED 行不占坑——同载荷重试再落新行（不再 409）', async () => {
    const { svc: s0 } = makeSvc();
    const hash = (await s0.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    const { svc } = makeSvc({ existingLogs: [{ itemId: 'announcement:a1', status: 'STUB_REFUSED' }] });
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'mock',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1')).resolves.toBeDefined();
  });

  it('stub 通道 → 落 STUB_REFUSED 台账行后 501 CHANNEL_NOT_CONNECTED', async () => {
    const { svc, created } = makeSvc();
    const hash = (await svc.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'sc_province',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1')).rejects.toMatchObject({ status: 501, response: { code: 'CHANNEL_NOT_CONNECTED' } });
    expect(created.pushLogs).toHaveLength(1);
    expect(created.pushLogs[0]).toMatchObject({ channel: 'sc_province', status: 'STUB_REFUSED', itemType: 'bid_notice' });
  });

  it('mock 通道全链：SUCCESS 台账行（回执前缀 MOCK-）+ 监督日志 + AuditLog 各就位', async () => {
    const { svc, created } = makeSvc();
    const hash = (await svc.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    const r = await svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'mock',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1');
    expect(r.channel).toBe('mock');
    expect(r.results[0].status).toBe('SUCCESS');
    expect(r.results[0].responseSnippet).toMatch(/^MOCK-\d+$/);
    expect(created.pushLogs[0]).toMatchObject({ channel: 'mock', itemType: 'bid_notice', payloadSha256: hash, createdById: 'u1' });
    expect(created.supervisionLogs[0]).toMatchObject({ action: '上级平台推送', riskFlag: '无', operatorId: 'u1', projectId: 'p1' });
    expect(created.auditLogs[0]).toMatchObject({ userId: 'u1', action: 'PLATFORM_PUSH' });
  });

  it('offline 走 dispatch → 400 OFFLINE_USE_EXPORT（离线须走 export 端点）', async () => {
    const { svc } = makeSvc();
    await expect(svc.dispatch({
      itemIds: ['announcement:a1'], channel: 'offline',
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: '0'.repeat(64) }],
    }, 'u1')).rejects.toMatchObject({ status: 400, response: { code: 'OFFLINE_USE_EXPORT' } });
  });
});

describe('PlatformPushService.exportItems（offline 三件套）', () => {
  it('EXPORTED 台账行 + FileAsset(platform_push_package) + 下载 URL；脱敏随载荷进导出包', async () => {
    const { svc, created } = makeSvc();
    const preview = await svc.preview({ itemIds: ['contract:c1'], mask: { contractAmount: true } });
    const hash = preview.items[0].payloadHash;
    expect(preview.items[0].envelope.fields.amount).toBeNull();
    expect(preview.items[0].envelope.masked).toEqual(['contractAmount']);
    const r = await svc.exportItems({
      itemIds: ['contract:c1'], mask: { contractAmount: true },
      payloadHashes: [{ itemId: 'contract:c1', payloadHash: hash }],
    }, 'u1');
    expect(r.results[0].status).toBe('EXPORTED');
    expect(r.results[0].packetAssetId).toBe('asset-1');
    expect(r.results[0].downloadUrl).toBe('/api/upload/files/asset-1');
    expect(created.pushLogs[0]).toMatchObject({ channel: 'offline', status: 'EXPORTED', packetAssetId: 'asset-1', payloadSha256: hash });
    expect(created.fileAssets[0]).toMatchObject({ category: 'platform_push_package' });
    expect(created.fileAssets[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(created.fileAssets[0].key).toMatch(/^platform-push\/p1\/contract-\d+\.json$/);
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 10：台账行的失败原因会上页面（推送台账悬浮、失败提示）──
  const NO_ENGLISH = /^[^A-Za-z]*$/;

  it('导出通道异常（MinIO 不可用，英文原文）→ FAILED 台账行不丢留痕，失败原因落中文、原文不落库', async () => {
    const { svc, created } = makeSvc({ uploadError: new Error('minio down') });
    const hash = (await svc.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    const r = await svc.exportItems({
      itemIds: ['announcement:a1'],
      payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1');
    expect(r.results[0].status).toBe('FAILED');
    expect(created.pushLogs[0].status).toBe('FAILED');
    expect(created.pushLogs[0].errorMessage).toMatch(/[\u4e00-\u9fff]/);
    expect(created.pushLogs[0].errorMessage).toMatch(NO_ENGLISH);
  });

  it('在线通道请求抛出英文异常（fetch failed / 超时）→ 台账行失败原因落中文，原文不落库', async () => {
    for (const raw of [new TypeError('fetch failed'), new DOMException('The operation was aborted due to timeout', 'TimeoutError')]) {
      const failing = Object.assign(new MockChannel(), { dispatch: async () => { throw raw; } });
      const { svc, created } = makeSvc({ mockChannel: failing });
      const hash = (await svc.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
      const r = await svc.dispatch({
        channel: 'mock', itemIds: ['announcement:a1'], payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
      }, 'u1');
      expect(r.results[0].status).toBe('FAILED');
      expect(created.pushLogs[created.pushLogs.length - 1].errorMessage).toMatch(/[\u4e00-\u9fff]/);
      expect(created.pushLogs[created.pushLogs.length - 1].errorMessage).toMatch(NO_ENGLISH);
    }
  });

  it('通道抛出的是中文业务提示（脱敏未生效、签名失败等）→ 失败原因照带这句', async () => {
    const failing = Object.assign(new MockChannel(), {
      dispatch: async () => { throw new Error('签名失败：管理方证书私钥不可用'); },
    });
    const { svc, created } = makeSvc({ mockChannel: failing });
    const hash = (await svc.preview({ itemIds: ['announcement:a1'] })).items[0].payloadHash;
    await svc.dispatch({
      channel: 'mock', itemIds: ['announcement:a1'], payloadHashes: [{ itemId: 'announcement:a1', payloadHash: hash }],
    }, 'u1');
    expect(created.pushLogs[created.pushLogs.length - 1].errorMessage).toBe('签名失败：管理方证书私钥不可用');
  });
});

// ── 公司隔离（2026-12-07 用户裁定：不存在跨公司经办，主持人亦不豁免——例外仅 admin）──
describe('PlatformPushService 公司隔离', () => {
  const scopedCompanyScope = {
    resolveScope: async () => ({ all: false, companyIds: ['co-me'] }),
    assertInScope: (companyId: string | null | undefined) => {
      if (companyId !== 'co-me') throw new ForbiddenException({ error: '该项目不属于本公司，无权访问', code: 'COMPANY_SCOPE_FORBIDDEN' });
    },
  } as never;

  function makeScopedSvc(projectCompanyId: string | null, logWhere: { where?: unknown } = {}, cs: unknown = scopedCompanyScope) {
    const prisma = {
      bidProject: { findUnique: async () => ({ ...PROJECT, companyId: projectCompanyId }), findMany: async () => [{ id: 'p-me' }] },
      announcement: { findUnique: async () => ANN, findMany: async () => [] },
      contract: { findUnique: async () => null, findMany: async () => [] },
      supplierPenalty: { findUnique: async () => null, findMany: async () => [] },
      contractFulfillment: { findMany: async () => [] },
      bidEvaluationResult: { findMany: async () => [] },
      platformPushLog: {
        findMany: async (args?: any) => { logWhere.where = args?.where; return []; },
        count: async () => 0,
        create: async (a: any) => ({ id: 'l', ...a.data }),
      },
      bidSupervisionLog: { create: async () => ({}) },
      auditLog: { create: async () => ({}) },
      fileAsset: { create: async () => ({ id: 'a' }) },
    };
    const svc = new PlatformPushService(
      prisma as never,
      cs as never,
      new ScProvinceChannel(), new CebNationalChannel(), new MwrWaterChannel(),
      new MockChannel(), new OfflineExportChannel(prisma as never, { upload: async () => ({}) } as never),
    );
    return { svc, logWhere };
  }

  const staff = { sub: 'u-staff', role: 'staff' } as never;

  it('pending：他公司项目 → 403', async () => {
    const { svc } = makeScopedSvc('co-other');
    await expect(svc.pending({ projectId: 'p1' } as never, staff)).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });

  it('pending：本公司项目 → 正常装配', async () => {
    const { svc } = makeScopedSvc('co-me');
    const r = await svc.pending({ projectId: 'p1' } as never, staff);
    expect(r.project.id).toBe('p1');
  });

  it('preview：数据项经项目归属闸（他公司公告 → 403，公告快照 companyId 权威）', async () => {
    const foreignAnn = { ...ANN, companyId: 'co-other' } as never;
    // 独立构造以覆盖公告行——直接断言 preview 拒绝
    const prisma = {
      bidProject: { findUnique: async () => ({ ...PROJECT, companyId: 'co-other' }), findMany: async () => [] },
      announcement: { findUnique: async () => foreignAnn },
      contract: { findUnique: async () => null, findMany: async () => [] },
      supplierPenalty: { findUnique: async () => null, findMany: async () => [] },
      contractFulfillment: { findMany: async () => [] },
      bidEvaluationResult: { findMany: async () => [] },
      platformPushLog: { findMany: async () => [], count: async () => 0, create: async (a: any) => ({ id: 'l', ...a.data }) },
      bidSupervisionLog: { create: async () => ({}) },
      auditLog: { create: async () => ({}) },
      fileAsset: { create: async () => ({ id: 'a' }) },
    };
    const svc2 = new PlatformPushService(
      prisma as never,
      scopedCompanyScope,
      new ScProvinceChannel(), new CebNationalChannel(), new MwrWaterChannel(),
      new MockChannel(), new OfflineExportChannel(prisma as never, { upload: async () => ({}) } as never),
    );
    await expect(svc2.preview({ itemIds: ['announcement:a1'] }, staff)).rejects.toMatchObject({
      response: { code: 'COMPANY_SCOPE_FORBIDDEN' },
    });
  });

  it('status：非 admin 台账收窄到本公司项目（where.projectId in）', async () => {
    const { svc, logWhere } = makeScopedSvc('co-me');
    await svc.status(undefined, staff);
    expect(logWhere.where).toMatchObject({ projectId: { in: ['p-me'] } });
  });

  it('status：admin 全量（不加 projectId 条件）', async () => {
    const { svc, logWhere } = makeScopedSvc('co-me', {}, { resolveScope: async () => ({ all: true }) } as never);
    await svc.status(undefined, { sub: 'a', role: 'admin' } as never);
    expect((logWhere.where as any).projectId).toBeUndefined();
  });
});
