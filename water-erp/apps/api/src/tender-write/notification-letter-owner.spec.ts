import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import * as JSZip from 'jszip';
import { ExportNotificationLetterDto } from './tender-write.dto';
import { TenderWriteService } from './tender-write.service';
import { TENANT_OWNER_COMPANY_TOKEN } from './tenant-tokens';

/** 中标通知书的落款（采购人，模板里的 {{采购人名称}}）：带项目导出时按项目归属公司——与制作弹窗的
 *  预览同口径（预览也是项目归属公司优先、没有项目用登录人公司）。此前服务端只按登录人公司解析，
 *  预览与导出的文档落款对不上；前端传的项目编号接口也不收。 */

const LOGIN_COMPANY = '川西采购服务中心有限公司'; // 登录人账号上的公司
const PROJECT_COMPANY = '川东水利建设有限公司'; // 项目的归属公司

type UserRow = { company: string | null; companyId: string | null; role: string };
type PmiRow = { companyName: string | null; companyId: string | null; createdById: string | null };

const USERS: Record<string, UserRow> = {
  'u-staff': { company: LOGIN_COMPANY, companyId: 'co-A', role: 'staff' },
  'u-admin': { company: LOGIN_COMPANY, companyId: 'co-A', role: 'admin' },
  'u-null-co': { company: LOGIN_COMPANY, companyId: null, role: 'staff' },
};
const PROJECTS: Record<string, PmiRow> = {
  'pmi-same': { companyName: PROJECT_COMPANY, companyId: 'co-A', createdById: 'u-staff' },
  'pmi-other': { companyName: PROJECT_COMPANY, companyId: 'co-B', createdById: 'u-someone' },
  // 空白公司名：项目这边不出任何值
  'pmi-blank': { companyName: '   ', companyId: 'co-B', createdById: 'u-someone' },
  // 存量无归属 companyId=null 但填了 companyName
  'pmi-null-co': { companyName: PROJECT_COMPANY, companyId: null, createdById: 'u-someone' },
};

/** 按 select 裁行的假库：只回查询里选到的列（与真库一致）——查询漏选一列时读到的是 undefined */
const pick = (row: Record<string, unknown>, select?: Record<string, unknown>): Record<string, unknown> =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k] === true && k in row).map((k) => [k, row[k]])) : { ...row };

const build = () => {
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const u = USERS[where.id];
        return u ? pick(u, select) : null;
      }),
    },
    company: { findUnique: jest.fn(async () => null) },
    projectManagementItem: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const p = PROJECTS[where.id];
        return p ? pick(p, select) : null;
      }),
    },
  };
  return { svc: new TenderWriteService({} as any, {} as any, prisma as any), prisma };
};

/** 导出文档去掉标签以后的正文 */
const docxText = async (buffer: Buffer): Promise<string> => {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml')!.async('string');
  return xml.replace(/<[^>]+>/g, '');
};

const draft = {
  projectName: '测试项目',
  projectCode: 'XM-2026-001',
  winnerName: '某施工单位',
  winnerPrice: '1000000',
  winnerPriceChinese: '壹佰万元整',
  contactName: '张三',
  contactPhone: '13800000000',
  contactEmail: 'a@example.com',
  signatureDate: '2026-12-08',
};

const DRAFT: Record<string, string> = draft;

/** 出 docx 的用例要过真模板渲染（每个占位符一条正则扫整份 document.xml），慢——单独放宽上限 */
const DOCX_TIMEOUT_MS = 60_000;

describe('中标通知书落款：带项目按项目归属公司，否则登录人公司', () => {
  it('同公司经办人带项目：落款是项目归属公司，文档里不出现登录人公司，且项目行只查一次', async () => {
    const { svc, prisma } = build();
    const r = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-same' } as never, { sub: 'u-staff' });
    const text = await docxText(r.buffer);
    expect(text).toContain(PROJECT_COMPANY);
    expect(text).not.toContain(LOGIN_COMPANY);
    // 一次查齐公司名与归属，不重复打两次 projectManagementItem.findUnique
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith({
      where: { id: 'pmi-same' },
      select: { companyName: true, companyId: true },
    });
  }, DOCX_TIMEOUT_MS);

  it('不带项目（独立编制入口）或纯空白项目编号：落款是登录人公司，不查项目', async () => {
    const { svc, prisma } = build();
    const r = await svc.exportNotificationLetter(DRAFT, { sub: 'u-staff' });
    const text = await docxText(r.buffer);
    expect(text).toContain(LOGIN_COMPANY);
    expect(text).not.toContain(PROJECT_COMPANY);
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();

    const rBlank = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: '   ' } as never, { sub: 'u-staff' });
    expect(await docxText(rBlank.buffer)).toContain(LOGIN_COMPANY);
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  }, DOCX_TIMEOUT_MS);

  it('项目查不到：回退登录人公司，不报错', async () => {
    const { svc } = build();
    const r = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-missing' } as never, { sub: 'u-staff' });
    const text = await docxText(r.buffer);
    expect(text).toContain(LOGIN_COMPANY);
    expect(text).not.toContain(PROJECT_COMPANY);
  }, DOCX_TIMEOUT_MS);

  it('项目没有归属公司名：项目这边不出值，回退登录人公司——项目归属在别家公司也不拦', async () => {
    const { svc, prisma } = build();
    const r = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-blank' } as never, { sub: 'u-staff' });
    const text = await docxText(r.buffer);
    expect(text).toContain(LOGIN_COMPANY);
    expect(text).not.toContain(PROJECT_COMPANY);
    // 没有用到项目的任何值，所以不过归属闸（不按 { companyId, role } 查登录人权限）
    expect(prisma.user.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ select: { companyId: true, role: true } }),
    );
  }, DOCX_TIMEOUT_MS);

  it('跨公司：非管理员带别家公司的项目 → 403 COMPANY_SCOPE_FORBIDDEN，不产出文档', async () => {
    const { svc } = build();
    await expect(
      svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-other' } as never, { sub: 'u-staff' }),
    ).rejects.toMatchObject({ status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN', error: '该项目不属于本公司' } });
  });

  it('双方均无归属 companyId=null（非管理员）：不因 null===null 放行，照常 403', async () => {
    const { svc } = build();
    await expect(
      svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-null-co' } as never, { sub: 'u-null-co' }),
    ).rejects.toMatchObject({ status: 403, response: { code: 'COMPANY_SCOPE_FORBIDDEN', error: '该项目不属于本公司' } });
  });

  it('跨公司：管理员带别家公司的项目 → 放行，落款是项目归属公司', async () => {
    const { svc } = build();
    const r = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-other' } as never, { sub: 'u-admin' });
    const text = await docxText(r.buffer);
    expect(text).toContain(PROJECT_COMPANY);
    expect(text).not.toContain(LOGIN_COMPANY);
  }, DOCX_TIMEOUT_MS);

  it('台账导出不读项目编号：带了也不查项目', async () => {
    const { svc, prisma } = build();
    await svc.exportNotificationLedger({ ...DRAFT, pmiProjectId: 'pmi-same' } as never);
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  }, DOCX_TIMEOUT_MS);

  it('登录人与项目都没有公司名：落款保持模板里的平台主公司', async () => {
    const { svc } = build();
    const r = await svc.exportNotificationLetter({ ...DRAFT, pmiProjectId: 'pmi-missing' } as never, { sub: 'u-nobody' });
    const text = await docxText(r.buffer);
    expect(text).toContain(TENANT_OWNER_COMPANY_TOKEN);
    expect(text).not.toContain(LOGIN_COMPANY);
    expect(text).not.toContain(PROJECT_COMPANY);
  }, DOCX_TIMEOUT_MS);
});

/** 请求体到服务之间的数据契约：全局校验管道开着白名单模式，数据契约里没声明的字段会被剥掉——
 *  服务端实现了「按项目出落款」而契约没收这个字段，线上照样按登录人公司出（直接调服务的用例测不到）。 */
describe('导出中标通知书的数据契约 × ValidationPipe 白名单', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const meta = { type: 'body' as const, metatype: ExportNotificationLetterDto, data: '' };
  const body: Record<string, unknown> = { ...draft };

  it('带项目编号：经管道后字段还在', async () => {
    const v = (await pipe.transform({ ...body, pmiProjectId: 'pmi-1' }, meta)) as ExportNotificationLetterDto;
    expect(v.pmiProjectId).toBe('pmi-1');
  });

  it('不带项目编号：照常通过（独立编制入口）', async () => {
    const v = (await pipe.transform(body, meta)) as ExportNotificationLetterDto;
    expect(v.pmiProjectId).toBeUndefined();
    expect(v.projectName).toBe('测试项目');
  });

  it('项目编号不是字符串：被拒（400）', async () => {
    await expect(pipe.transform({ ...body, pmiProjectId: { id: 'pmi-1' } }, meta)).rejects.toMatchObject({ status: 400 });
    await expect(pipe.transform({ ...body, pmiProjectId: 123 }, meta)).rejects.toMatchObject({ status: 400 });
  });
});
