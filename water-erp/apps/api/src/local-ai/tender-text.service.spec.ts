jest.mock('../ai-bid-analysis/utils/file-processor', () => ({
  processFile: jest.fn(),
}));

// PMI 附件本地盘读取——单测 mock 真实 fs（照 score-point-extractor.service.spec.ts 同款）
jest.mock('node:fs/promises', () => ({
  readFile: jest.fn(),
}));

import { resolve } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { processFile } from '../ai-bid-analysis/utils/file-processor';
import { readFile } from 'node:fs/promises';
import { OCR_SOURCES } from './ocr-sources';
import { OCR_UNLIMITED_PAGES } from './ocr.service';
import { TenderTextService } from './tender-text.service';

const processFileMock = jest.mocked(processFile);
const readFileMock = jest.mocked(readFile);

function mkService(prisma: any, ocr: any = {}) {
  return new TenderTextService(prisma, ocr);
}

/** 03 阶段附件行（两入口 select 的那几列） */
function attRow(over: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    fileName: 'tender.docx',
    objectKey: 'project-management/tender.docx',
    extractedText: null,
    projectManagementStageId: 'st1',
    ...over,
  };
}

beforeEach(() => {
  processFileMock.mockReset();
  readFileMock.mockReset();
});

describe('TenderTextService getTenderTextByPmiItem（PMI 主键入口，2026-12-11 资格条款流）', () => {
  /** 无可用文件：三项全 null（Task 4 据此报 no_source） */
  const NO_SOURCE = { text: null, fileName: null, attachmentId: null };
  /** 本项目「采购文件」步骤的阶段行——显式指针的归属校验按附件的阶段编号回查它 */
  const OWN_TENDER_STAGE = { projectManagementItemId: 'pmi1', stageKey: 'TENDER_DOCUMENT' };

  /** PMI 属 pmi1；显式指针默认指到 a1（挂 st1）、兜底默认无附件。附件行/阶段行/轮次按用例覆盖 */
  function mkPrisma(over: { att?: unknown | null; attStage?: unknown | null; round?: number | null } = {}) {
    return {
      projectManagementItem: {
        findUnique: jest.fn().mockResolvedValue({ currentRound: over.round === undefined ? 1 : over.round }),
      },
      projectManagementStage: {
        findFirst: jest.fn().mockResolvedValue({ id: 'st1' }),
        findUnique: jest.fn().mockResolvedValue(over.attStage === undefined ? OWN_TENDER_STAGE : over.attStage),
      },
      attachment: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(over.att === undefined ? attRow() : over.att),
        update: jest.fn().mockResolvedValue({}),
      },
    };
  }

  it('显式指针：附件 stage 属本项目 03 → 读本地文件并提取文本', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 2 }) },
      projectManagementStage: {
        findFirst: jest.fn().mockResolvedValue({ id: 'st1' }),
        findUnique: jest.fn().mockResolvedValue({ projectManagementItemId: 'pmi1', stageKey: 'TENDER_DOCUMENT' }),
      },
      attachment: {
        findUnique: jest.fn().mockResolvedValue({ id: 'a1', fileName: 'tender.docx', objectKey: 'project-management/tender.docx', extractedText: '正文', projectManagementStageId: 'st1' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    // 本地文件存在（extractedText 已有 → 直读缓存不触盘）
    const svc = mkService(prisma);
    const r = await svc.getTenderTextByPmiItem('pmi1', 'a1');
    expect(r).toEqual({ text: '正文', fileName: 'tender.docx', attachmentId: 'a1' });
  });

  it('显式指针不属于本项目 03 → 400 SOURCE_INVALID', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 1 }) },
      projectManagementStage: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ projectManagementItemId: 'pmi-OTHER', stageKey: 'TENDER_DOCUMENT' }),
      },
      attachment: { findUnique: jest.fn().mockResolvedValue({ id: 'aX', fileName: 'x', objectKey: 'project-management/x', extractedText: null, projectManagementStageId: 'st-other' }) },
    };
    const svc = mkService(prisma);
    await expect(svc.getTenderTextByPmiItem('pmi1', 'aX')).rejects.toMatchObject({ status: 400, response: { code: 'SOURCE_INVALID' } });
  });

  it('未传指针：取当前轮 03 最新附件；无附件 → text null', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 1 }) },
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue(null) }, // 无 03 阶段行
      attachment: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = mkService(prisma);
    const r = await svc.getTenderTextByPmiItem('pmi1');
    expect(r).toEqual({ text: null, fileName: null, attachmentId: null });
  });

  it('懒缓存命中不触盘：文件已不在盘也照常返回缓存正文（BP 入口此时回 null）', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const prisma = mkPrisma({ att: attRow({ extractedText: '正文' }) });
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1', 'a1')).toEqual({ text: '正文', fileName: 'tender.docx', attachmentId: 'a1' });
    expect(readFileMock).not.toHaveBeenCalled();
    expect(processFileMock).not.toHaveBeenCalled();
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('PMI 不存在 → 三项全 null，不再往下查', async () => {
    const prisma = mkPrisma();
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    expect(await mkService(prisma).getTenderTextByPmiItem('pmiX', 'a1')).toEqual(NO_SOURCE);
    expect(prisma.projectManagementStage.findFirst).not.toHaveBeenCalled();
    expect(prisma.attachment.findUnique).not.toHaveBeenCalled();
  });

  it('未传指针：按当前轮定位 03 阶段行，取该阶段最新附件（创建时间倒序）；不再做归属校验', async () => {
    const prisma = mkPrisma({ round: 2 });
    prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-r2' });
    prisma.attachment.findFirst.mockResolvedValue(attRow({ extractedText: '第二轮采购文件正文' }));
    const r = await mkService(prisma).getTenderTextByPmiItem('pmi1');
    expect(r).toEqual({ text: '第二轮采购文件正文', fileName: 'tender.docx', attachmentId: 'a1' });
    expect(prisma.projectManagementStage.findFirst).toHaveBeenCalledWith({
      where: { projectManagementItemId: 'pmi1', stageKey: 'TENDER_DOCUMENT', round: 2 },
      select: { id: true },
    });
    expect(prisma.attachment.findFirst).toHaveBeenCalledWith({
      where: { projectManagementStageId: 'st-r2' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, fileName: true, objectKey: true, extractedText: true, projectManagementStageId: true },
    });
    expect(prisma.projectManagementStage.findUnique).not.toHaveBeenCalled();
    expect(prisma.attachment.findUnique).not.toHaveBeenCalled();
  });

  it('currentRound 缺省按第 1 轮定位 03 阶段行', async () => {
    const prisma = mkPrisma({ round: null });
    await mkService(prisma).getTenderTextByPmiItem('pmi1');
    expect(prisma.projectManagementStage.findFirst).toHaveBeenCalledWith({
      where: { projectManagementItemId: 'pmi1', stageKey: 'TENDER_DOCUMENT', round: 1 },
      select: { id: true },
    });
  });

  it('显式指针查不到附件 → 三项全 null', async () => {
    const prisma = mkPrisma({ att: null });
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1', 'aX')).toEqual(NO_SOURCE);
  });

  it('显式指针附件挂在别的步骤 → 400 SOURCE_INVALID', async () => {
    const prisma = mkPrisma({ attStage: { projectManagementItemId: 'pmi1', stageKey: 'CONTRACT' } });
    await expect(mkService(prisma).getTenderTextByPmiItem('pmi1', 'a1')).rejects.toMatchObject({ status: 400, response: { code: 'SOURCE_INVALID' } });
  });

  it('显式指针附件无阶段归属（项目级附件）→ 400 SOURCE_INVALID，阶段编号为空不回查阶段行', async () => {
    const prisma = mkPrisma({ att: attRow({ projectManagementStageId: null }) });
    await expect(mkService(prisma).getTenderTextByPmiItem('pmi1', 'a1')).rejects.toMatchObject({ status: 400, response: { code: 'SOURCE_INVALID' } });
    expect(prisma.projectManagementStage.findUnique).not.toHaveBeenCalled();
  });

  it('显式指针属本项目 03 的旧轮附件 → 照常放行（不强制轮次，与 BP 入口同口径）', async () => {
    const prisma = mkPrisma({ round: 2, att: attRow({ extractedText: '上一轮的采购文件正文' }) });
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1', 'a1')).toEqual({ text: '上一轮的采购文件正文', fileName: 'tender.docx', attachmentId: 'a1' });
  });

  it('无懒缓存：读本地文件现算，非空文本回写 extractedText 懒缓存', async () => {
    const prisma = mkPrisma();
    prisma.attachment.findFirst.mockResolvedValue(attRow());
    readFileMock.mockResolvedValue(Buffer.from('docx-bytes'));
    processFileMock.mockResolvedValue({ text: '现算正文', pages: [], pageCount: 1 });
    const r = await mkService(prisma).getTenderTextByPmiItem('pmi1');
    expect(r).toEqual({ text: '现算正文', fileName: 'tender.docx', attachmentId: 'a1' });
    // 落盘路径只出自 resolveLocalAttachmentPath：uploads/<对象键>
    expect(readFileMock).toHaveBeenCalledWith(resolve(process.cwd(), 'uploads', 'project-management', 'tender.docx'));
    // 调识别带来源与文档名（直接调 processFile 的另传 docName，登记处 local-ai/ocr-sources.ts）；页数不设上限
    expect(processFileMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Buffer),
      'tender.docx',
      OCR_UNLIMITED_PAGES,
      { source: OCR_SOURCES.scoreStandard, docName: 'tender.docx' },
    );
    expect(prisma.attachment.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { extractedText: '现算正文', extractedTextAt: expect.any(Date) },
    });
  });

  it('现算文本为空 → 不回写懒缓存，照实返回', async () => {
    const prisma = mkPrisma();
    prisma.attachment.findFirst.mockResolvedValue(attRow());
    readFileMock.mockResolvedValue(Buffer.from('docx-bytes'));
    processFileMock.mockResolvedValue({ text: '   ', pages: [], pageCount: 1 });
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1')).toEqual({ text: '   ', fileName: 'tender.docx', attachmentId: 'a1' });
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('识别服务不可用 → 503 OCR_UNAVAILABLE，不冒充「有文件没取到字」', async () => {
    const prisma = mkPrisma();
    prisma.attachment.findFirst.mockResolvedValue(attRow());
    readFileMock.mockResolvedValue(Buffer.from('scan'));
    processFileMock.mockRejectedValue(new ServiceUnavailableException('OCR 服务请求失败（连接被拒）'));
    await expect(mkService(prisma).getTenderTextByPmiItem('pmi1')).rejects.toMatchObject({
      status: 503,
      response: { code: 'OCR_UNAVAILABLE', error: '文字识别服务暂时不可用，请稍后重试或联系系统维护人员' },
    });
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('本地文件读不到（已删/未落盘）→ text null，但带文件名与附件编号（调用方据此区分「有文件没取到字」）', async () => {
    const prisma = mkPrisma();
    prisma.attachment.findFirst.mockResolvedValue(attRow());
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1')).toEqual({ text: null, fileName: 'tender.docx', attachmentId: 'a1' });
    expect(processFileMock).not.toHaveBeenCalled();
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('取文抛非识别类错误 → 同样按「有文件没取到字」返回，不 500（与 BP 入口的口径不同）', async () => {
    const prisma = mkPrisma();
    prisma.attachment.findFirst.mockResolvedValue(attRow());
    readFileMock.mockResolvedValue(Buffer.from('docx-bytes'));
    processFileMock.mockRejectedValue(new Error('parser exploded'));
    expect(await mkService(prisma).getTenderTextByPmiItem('pmi1')).toEqual({ text: null, fileName: 'tender.docx', attachmentId: 'a1' });
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('附件键不合规（路径越界）→ 400 INVALID_OBJECT_KEY，不读盘', async () => {
    const prisma = mkPrisma({ att: attRow({ objectKey: 'project-management/../.env' }) });
    await expect(mkService(prisma).getTenderTextByPmiItem('pmi1', 'a1')).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_OBJECT_KEY' } });
    expect(readFileMock).not.toHaveBeenCalled();
  });
});

describe('TenderTextService getTenderText（BP 主键入口——取文段抽成共用函数后的存量行为）', () => {
  /** BP→PMI 解析链：BP 挂 pmi-1 第 1 轮；自动/显式两路都取到传入的附件行 */
  function mkBpPrisma(att: unknown) {
    return {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ projectManagementItemId: 'pmi-1', round: 1 }) },
      projectManagementStage: { findUnique: jest.fn().mockResolvedValue({ projectManagementItemId: 'pmi-1', stageKey: 'TENDER_DOCUMENT' }) },
      attachment: {
        findFirst: jest.fn().mockResolvedValue(att),
        findUnique: jest.fn().mockResolvedValue(att),
        update: jest.fn().mockResolvedValue({}),
      },
    };
  }

  it('本地文件读不到 → null（=无文件，调用方仅按编写内容生成）', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(await mkService(mkBpPrisma(attRow())).getTenderText('bp1')).toBeNull();
  });

  it('取文抛非识别类错误照常上抛，不吞成「无文件」', async () => {
    readFileMock.mockResolvedValue(Buffer.from('x'));
    processFileMock.mockRejectedValue(new Error('parser exploded'));
    await expect(mkService(mkBpPrisma(attRow())).getTenderText('bp1')).rejects.toThrow('parser exploded');
  });

  it('懒缓存直读：先读盘拿到文件才看懒缓存，文件不在盘 → null；之后进程内缓存命中——第二次不再查库、不触盘', async () => {
    readFileMock.mockResolvedValue(Buffer.from('docx-bytes'));
    const prisma = mkBpPrisma(attRow({ extractedText: '此前 OCR 的全文' }));
    const svc = mkService(prisma);
    expect(await svc.getTenderText('bp1')).toBe('此前 OCR 的全文');
    expect(await svc.getTenderText('bp1')).toBe('此前 OCR 的全文');
    expect(prisma.attachment.findFirst).toHaveBeenCalledTimes(1);
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(processFileMock).not.toHaveBeenCalled();
    expect(prisma.attachment.update).not.toHaveBeenCalled();
  });

  it('懒缓存命中但文件不在盘 → 仍按无文件返回 null（BP 入口先读盘，与 PMI 入口不同）', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(await mkService(mkBpPrisma(attRow({ extractedText: '此前 OCR 的全文' }))).getTenderText('bp1')).toBeNull();
  });
});
