import { BadRequestException } from '@nestjs/common';
import { Document, Packer } from 'docx';
import * as vm from 'vm';
import JSZip = require('jszip');
import { OpeningSignService } from './opening-sign.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { DEFAULT_OPENING_FIELDS } from './opening-field-config.util';

async function extractDocxText(doc: Document): Promise<string> {
  const buf = await Packer.toBuffer(doc);
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml')!.async('string');
  return [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join('');
}

describe('OpeningSignService — P1-3①A 开标记录纸面签字', () => {
  let svc: any;
  let prisma: any;
  let storage: any;

  const SESSION = {
    projectId: 'p1', host: '主持人甲', supervisor: '监督人乙',
    status: '开标完成', handoverAssetId: 'fa-handover',
    hostSignScanFileId: null as string | null, supervisorSignScanFileId: null as string | null,
    openingSignRegisteredAt: null as Date | null, openingSignRegisteredBy: null as string | null,
    decryptWindowStart: new Date(Date.now() - 3600_000), decryptWindowEnd: new Date(Date.now() - 1800_000),
  };
  const PROJECT = {
    id: 'p1', name: 'P', projectCode: 'GK-1', procurementMethod: '公开招标',
    openTime: new Date(Date.now() - 7200_000), deadline: new Date(Date.now() - 86400_000), stage: 'EVALUATING',
  };

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue(PROJECT) },
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue({ ...SESSION }), update: jest.fn().mockResolvedValue({}) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([
        { supplierName: '甲公司', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', dangerAttribution: null },
      ]) },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([
        { supplierName: '甲公司', amount: '100', period: '120天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: 'CONFIRMED', customFields: null, objectionReason: null, handleResult: null },
      ]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      fileAsset: {
        upsert: jest.fn().mockResolvedValue({ id: 'fa-page' }),
        findUnique: jest.fn().mockResolvedValue({ id: 'fa-scan-host', sha256: 'abc123' }),
        update: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (fn: any) => fn({
        bidOpeningSession: { update: jest.fn().mockResolvedValue({}) },
        fileAsset: { update: jest.fn().mockResolvedValue({}) },
        bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
      })),
    };
    storage = {
      upload: jest.fn().mockResolvedValue({}),
      download: jest.fn().mockResolvedValue(Buffer.from(JSON.stringify({ packageType: 'BID_OPENING_HANDOVER', project: { id: 'p1' }, fingerprint: 'old' }))),
    };
    const { Test } = await import('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        OpeningSignService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    svc = module.get(OpeningSignService);
    (svc as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  });

  describe('generateSignPage — N7 终态闸', () => {
    it('ARCHIVED 后拒绝 PROJECT_TERMINAL 且不触存储（防归档证据件指纹变异）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...PROJECT, stage: 'ARCHIVED' });
      await expect(svc.generateSignPage('p1', 'u1'))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
      expect(storage.upload).not.toHaveBeenCalled();
      expect(prisma.fileAsset.upsert).not.toHaveBeenCalled();
    });

    it('ABORTED（流标）同样拒绝', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...PROJECT, stage: 'ABORTED' });
      await expect(svc.generateSignPage('p1', 'u1'))
        .rejects.toMatchObject({ response: { code: 'PROJECT_TERMINAL' } });
      expect(storage.upload).not.toHaveBeenCalled();
    });
  });

  describe('generateSignPage — PDF 转换拿不到结果', () => {
    it('400 PDF_CONVERT_FAILED，文案指引稍后重试（原因可能是 LibreOffice 不可用，也可能是转换繁忙），且不写存储', async () => {
      // 这里只验「转换拿不到结果」这一步的表现：组卷两步打桩跳过
      jest.spyOn(svc, 'buildSnapshot').mockResolvedValue({ project: { projectCode: 'GK-1' } });
      jest.spyOn(svc, 'buildDocx').mockReturnValue(new Document({ sections: [{ children: [] }] }));
      const util = require('../common/office-to-pdf.util');
      const convertSpy = jest.spyOn(util, 'convertOfficeToPdf').mockResolvedValue(null);
      try {
        await expect(svc.generateSignPage('p1', 'u1')).rejects.toMatchObject({
          response: { code: 'PDF_CONVERT_FAILED', error: expect.stringContaining('稍后重试') },
        });
        expect(storage.upload).not.toHaveBeenCalled();
        expect(prisma.fileAsset.upsert).not.toHaveBeenCalled();
      } finally { convertSpy.mockRestore(); }
    });
  });

  describe('generateSignPage — 等槽时间', () => {
    it('现场生成签字页时转换等槽 30 秒（普通上传是 5 秒）：并行的 Word 上传占满槽时不至于当场报「转换繁忙」', async () => {
      // 这里只验「转换拿到结果之后用的是更长的等槽时间」：组卷两步打桩跳过
      jest.spyOn(svc, 'buildSnapshot').mockResolvedValue({ project: { projectCode: 'GK-1' } });
      jest.spyOn(svc, 'buildDocx').mockReturnValue(new Document({ sections: [{ children: [] }] }));
      const util = require('../common/office-to-pdf.util');
      const convertSpy = jest.spyOn(util, 'convertOfficeToPdf').mockResolvedValue({
        buffer: Buffer.from('%PDF-1.4'), fileName: '开标记录签字页.pdf', mimeType: 'application/pdf',
      });
      try {
        const res = await svc.generateSignPage('p1', 'u1');
        expect(res.assetId).toBe('fa-page');
        expect(convertSpy).toHaveBeenCalledWith(
          expect.anything(), expect.anything(), expect.anything(), { slotWaitMs: 30_000 },
        );
      } finally { convertSpy.mockRestore(); }
    });
  });

  describe('uploadSignScan', () => {
    it('host 扫描上传 → FileAsset upsert（category=opening_sign_scan）+ 会话 hostSignScanFileId 更新', async () => {
      prisma.fileAsset.upsert.mockResolvedValue({ id: 'fa-scan-host' });
      const res = await svc.uploadSignScan('p1', 'host', { buffer: Buffer.from('scan'), originalname: 'host.pdf', mimetype: 'application/pdf' }, 'u-host');
      expect(res.assetId).toBe('fa-scan-host');
      expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ category: 'opening_sign_scan' }),
      }));
      expect(prisma.bidOpeningSession.update).toHaveBeenCalledWith({
        where: { projectId: 'p1' },
        data: { hostSignScanFileId: 'fa-scan-host' },
      });
    });

    it('supervisor 上传但项目无监督人 → 400 NO_SUPERVISOR', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ ...SESSION, supervisor: null });
      await expect(svc.uploadSignScan('p1', 'supervisor', { buffer: Buffer.from('x'), originalname: 's.pdf', mimetype: 'application/pdf' }))
        .rejects.toMatchObject({ response: { code: 'NO_SUPERVISOR' } });
    });
  });

  describe('registerSign', () => {
    it('P2-6：ARCHIVED 后登记 → 409（签字登记会重建开标文件包并改写指纹——归档证据不可变异）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...PROJECT, stage: 'ARCHIVED' });
      prisma.bidOpeningSession.findUnique.mockResolvedValue({
        ...SESSION, supervisor: null, handoverAssetId: 'fa-h', hostSignScanFileId: 'fa-scan-host',
      });
      await expect(svc.registerSign('p1')).rejects.toMatchObject({
        response: { code: 'PROJECT_ARCHIVED_IMMUTABLE' },
      });
      expect(storage.upload).not.toHaveBeenCalled();
    });

    it('未完成开标（无 handoverAssetId）→ 400 HANDOVER_NOT_READY', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ ...SESSION, handoverAssetId: null });
      await expect(svc.registerSign('p1')).rejects.toMatchObject({ response: { code: 'HANDOVER_NOT_READY' } });
    });

    it('主持人扫描未上传 → 400 HOST_SCAN_MISSING', async () => {
      await expect(svc.registerSign('p1')).rejects.toMatchObject({ response: { code: 'HOST_SCAN_MISSING' } });
    });

    it('登记闭环 → 重建开标文件包（signatures 段 + 新 fingerprint）+ 会话/监督日志/审计三写', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue({ ...SESSION, hostSignScanFileId: 'fa-scan-host', supervisorSignScanFileId: 'fa-scan-sup' });
      prisma.fileAsset.findUnique.mockImplementation(({ where }: any) =>
        where.id === 'fa-scan-host' ? { id: 'fa-scan-host', sha256: 'hash-host' }
          : where.id === 'fa-scan-sup' ? { id: 'fa-scan-sup', sha256: 'hash-sup' } : null);

      const res = await svc.registerSign('p1', 'u-host');
      expect(res.registered).toBe(true);
      expect(res.packageSha256).toMatch(/^[0-9a-f]{64}$/);
      // 下载原包 → 追加 signatures → 覆盖上传
      expect(storage.download).toHaveBeenCalledWith('bid-opening-handover/p1.json');
      expect(storage.upload).toHaveBeenCalledTimes(1);
      const uploadedBuf = storage.upload.mock.calls[0][1] as Buffer;
      const uploaded = JSON.parse(uploadedBuf.toString('utf8'));
      expect(uploaded.signatures).toBeTruthy();
      expect(uploaded.signatures.host.sha256).toBe('hash-host');
      expect(uploaded.signatures.supervisor.sha256).toBe('hash-sup');
      expect(uploaded.fingerprint).toBe(res.packageSha256);
      expect(uploaded.fingerprint).not.toBe('old');
    });

    it('幂等：已登记 → 直接返回现状不重建', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue({
        ...SESSION, hostSignScanFileId: 'fa-scan-host', openingSignRegisteredAt: new Date('2026-08-25T00:00:00Z'),
      });
      const res = await svc.registerSign('p1');
      expect(res.alreadyRegistered).toBe(true);
      expect(storage.download).not.toHaveBeenCalled();
    });
  });

  describe('getStatus', () => {
    it('无会话 → hasSession:false', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
      const res = await svc.getStatus('p1');
      expect(res).toEqual({ hasSession: false });
    });

    it('有会话 → 徽标字段齐', async () => {
      prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
      const res = await svc.getStatus('p1');
      expect(res).toMatchObject({ hasSession: true, host: '主持人甲', handoverReady: true, hostScanUploaded: false, registeredAt: null });
    });
  });

  describe('buildDocx — 法定表述与北京时间（OS-02/03/05/06）', () => {
    const sampleSnap = {
      project: {
        name: '渠系工程公开招标',
        projectCode: 'GK-2026-01',
        procurementMethod: '公开招标',
        openTime: '2026-08-10T01:30:00.000Z',
        deadline: '2026-08-10T01:20:00.000Z',
      },
      host: '主持人甲',
      supervisor: '监督人乙',
      window: { start: '2026-08-10T01:30:00.000Z', end: '2026-08-10T02:00:00.000Z' },
      suppliers: [
        { supplierName: '甲公司', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', dangerAttribution: null },
        { supplierName: '乙公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: 'BIDDER' },
        { supplierName: '丙公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: 'PLATFORM' },
        { supplierName: '丁公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: 'UNKNOWN' },
        { supplierName: '戊公司', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', dangerAttribution: null },
      ],
      records: [
        { supplierName: '甲公司', amount: '100万元', amountUnit: '万元', period: '120日历天', qualityTarget: '合格', bondStatus: '已缴纳', confirmStatus: 'CONFIRMED' },
      ],
      disputes: [],
    };

    it('渲染法定表述：OS-02 投标截止时间、OS-03 开标记录、OS-05 解密归因法定中文、OS-06 第三十二条、保留 OS-01/04', async () => {
      const text = await extractDocxText(svc.buildDocx(sampleSnap));
      // OS-01 / OS-04 本轮保留招标系单套词
      expect(text).toContain('开标记录签字页');
      expect(text).toContain('投标人投标报价工期质量目标保证金确认状态');
      // OS-02 + 北京时间（01:30Z → 09:30:00, 01:20Z → 09:20:00, 02:00Z → 10:00:00）
      expect(text).toContain('开标时间：2026-08-10 09:30:00　投标截止时间：2026-08-10 09:20:00');
      expect(text).toContain('解密窗口：2026-08-10 09:30:00 至 2026-08-10 10:00:00');
      // OS-03
      expect(text).toContain('一、开标记录（投标人名称、投标报价、工期、质量目标、保证金、确认状态）');
      expect(text).not.toContain('唱标记录');
      // OS-05 解密归因中文化
      expect(text).toContain('乙公司：解密异常（归因：因投标人原因（视为撤销））');
      expect(text).toContain('丙公司：解密异常（归因：非投标人原因（视为撤回））');
      expect(text).toContain('丁公司：解密异常（归因：待归因）');
      expect(text).toContain('戊公司：解密异常（归因：待归因）');
      // confirmStatus 英文枚举转中文
      expect(text).toContain('已确认');
      // OS-06 条号汉字
      expect(text).toContain('《电子招标投标办法》第三十二条开标记录的组成文件');
      expect(text).not.toContain('第32条');
      // 禁英文枚举与 UTC ISO 直出
      for (const raw of ['BIDDER', 'PLATFORM', 'UNKNOWN', 'CONFIRMED', 'T01:30:00', 'T01:20:00', 'T02:00:00']) {
        expect(text).not.toContain(raw);
      }
    });

    it('TZ=UTC 与 TZ=Asia/Shanghai 下签字页时间均恒为北京时间', async () => {
      const origTz = vm.runInThisContext('process.env.TZ') as string | undefined;
      try {
        for (const tz of ['UTC', 'Asia/Shanghai']) {
          vm.runInThisContext(`process.env.TZ = ${JSON.stringify(tz)}`);
          const text = await extractDocxText(svc.buildDocx(sampleSnap));
          expect(text).toContain('开标时间：2026-08-10 09:30:00　投标截止时间：2026-08-10 09:20:00');
          expect(text).toContain('解密窗口：2026-08-10 09:30:00 至 2026-08-10 10:00:00');
        }
      } finally {
        if (origTz === undefined) vm.runInThisContext('delete process.env.TZ');
        else vm.runInThisContext(`process.env.TZ = ${JSON.stringify(origTz)}`);
      }
    });

    it('终审修复（术语基线 3.4）：二、开标异议记录的答复用「异议答复」（与评标签字包同词），不再写「处理」；未答复的仍标待处理', async () => {
      const text = await extractDocxText(svc.buildDocx({
        ...sampleSnap,
        disputes: [
          { supplierName: '乙公司', reason: '唱标金额与密封报价不符', handleResult: '以密封报价为准' },
          { supplierName: '丁公司', reason: '工期口径异议', handleResult: null },
        ],
      }));
      expect(text).toContain('二、开标异议记录');
      expect(text).toContain('· 乙公司：唱标金额与密封报价不符（异议答复：以密封报价为准）');
      expect(text).toContain('· 丁公司：工期口径异议（异议答复：待处理）');
      expect(text).not.toContain('（处理：');
    });
  });

  describe('buildSnapshot / buildDocx — 附加唱标项动态列', () => {
    async function extractDocxXml(doc: Document): Promise<string> {
      const buf = await Packer.toBuffer(doc);
      const zip = await JSZip.loadAsync(buf);
      return await zip.file('word/document.xml')!.async('string');
    }

    it('配置了附加唱标项（项目经理、付款方式）→ 快照带 dynamicFields 与 customFields，docx 表格在保证金与确认状态间追加动态列（空值显 —）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        ...PROJECT,
        openingFieldConfig: {
          fields: [
            ...DEFAULT_OPENING_FIELDS,
            { key: 'projectManager', label: '项目经理', type: 'text', required: true },
            { key: 'paymentTerms', label: '付款方式', type: 'text', required: false },
          ],
        },
      });
      prisma.bidOpeningRecord.findMany.mockResolvedValue([
        {
          bidSupplierId: 'bs1',
          supplierName: '甲公司',
          amount: '120',
          amountUnit: '万元',
          period: '120天',
          qualityTarget: '合格',
          bondStatus: '已缴纳',
          confirmStatus: 'CONFIRMED',
          customFields: { projectManager: '张三' },
          objectionReason: null,
          handleResult: null,
        },
      ]);

      const snap = await svc.buildSnapshot('p1');
      expect(snap.dynamicFields).toEqual([
        { key: 'projectManager', label: '项目经理' },
        { key: 'paymentTerms', label: '付款方式' },
      ]);
      expect(snap.records[0].customFields).toEqual({ projectManager: '张三' });

      const xml = await extractDocxXml((svc as any).buildDocx(snap));
      expect(xml).toContain('一、开标记录（投标人名称、投标报价、工期、质量目标、保证金、项目经理、付款方式、确认状态）');
      expect(xml).toContain('项目经理');
      expect(xml).toContain('付款方式');
      expect(xml).toContain('张三');
      expect(xml).toContain('—');
      // 列顺序：保证金 < 项目经理 < 付款方式 < 确认状态（在表头行中依次出现）
      const headerRowMatch = xml.match(/<w:tr\b[\s\S]*?<\/w:tr>/);
      expect(headerRowMatch).toBeTruthy();
      const headerRowXml = headerRowMatch![0];
      expect(headerRowXml.indexOf('保证金')).toBeLessThan(headerRowXml.indexOf('项目经理'));
      expect(headerRowXml.indexOf('项目经理')).toBeLessThan(headerRowXml.indexOf('付款方式'));
      expect(headerRowXml.indexOf('付款方式')).toBeLessThan(headerRowXml.indexOf('确认状态'));
    });

    it('未配置附加唱标项 → dynamicFields 为 []，docx 保持原 6 列与节标题', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ ...PROJECT, openingFieldConfig: null });
      const snap = await svc.buildSnapshot('p1');
      expect(snap.dynamicFields).toEqual([]);
      expect(snap.records[0].customFields).toBeNull();

      const xml = await extractDocxXml((svc as any).buildDocx(snap));
      expect(xml).toContain('一、开标记录（投标人名称、投标报价、工期、质量目标、保证金、确认状态）');
      const headerRowMatch = xml.match(/<w:tr\b[\s\S]*?<\/w:tr>/);
      expect(headerRowMatch).toBeTruthy();
      const tcCount = (headerRowMatch![0].match(/<w:tc\b/g) ?? []).length;
      expect(tcCount).toBe(6);
    });
  });
});
