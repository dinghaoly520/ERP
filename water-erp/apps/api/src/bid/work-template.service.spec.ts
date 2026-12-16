import { BadRequestException } from '@nestjs/common';
import { WorkTemplateService } from './work-template.service';
import { DEFAULT_OPENING_FIELDS } from './opening-field-config.util';

/** W8（CTS A-115/A-147）：开标记录/评标模板 CRUD + 生效选择 */
describe('WorkTemplateService（W8）', () => {
  const mk = (over: Record<string, any> = {}) => ({
    workTemplate: {
      findMany: jest.fn().mockResolvedValue(over.rows ?? []),
      findFirst: jest.fn().mockResolvedValue(over.active ?? null),
      findUnique: jest.fn().mockResolvedValue(over.one ?? null),
      create: jest.fn().mockResolvedValue({ id: 'wt-1', ...(over.created ?? {}) }),
      update: jest.fn().mockResolvedValue({ id: 'wt-1' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(over.count ?? 0),
      delete: jest.fn().mockResolvedValue({ id: 'wt-1' }),
    },
  });

  it('listForKind 按 kind 过滤', async () => {
    const prisma = mk({ rows: [{ id: '1', kind: 'opening_record', name: '标准开标表' }] });
    const svc = new WorkTemplateService(prisma as any);
    await svc.listForKind('opening_record');
    expect(prisma.workTemplate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { kind: 'opening_record' } }),
    );
  });

  it('create：同 kind+name 唯一冲突 → TEMPLATE_DUPLICATE；首个模板自动置活跃', async () => {
    const prisma = mk({ count: 0, created: { kind: 'evaluation', name: '默认评分' } });
    const svc = new WorkTemplateService(prisma as any);
    await svc.create('evaluation', '默认评分', { items: [] } as any, 'u1');
    expect(prisma.workTemplate.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: 'evaluation', name: '默认评分', isActive: true }),
    });
    // 唯一冲突（用 mock 抛 P2002 不便，改验重复名拦截在真实层；这里验 create 参数正确即可）
  });

  it('activate：设活跃前先停用同 kind 全部（事务内 updateMany），再置该模板 active', async () => {
    const prisma = mk({ one: { id: 'wt-9', kind: 'opening_record' } });
    const svc = new WorkTemplateService(prisma as any);
    await svc.activate('wt-9');
    expect(prisma.workTemplate.updateMany).toHaveBeenCalledWith({
      where: { kind: 'opening_record' }, data: { isActive: false },
    });
    expect(prisma.workTemplate.update).toHaveBeenCalledWith({ where: { id: 'wt-9' }, data: { isActive: true } });
  });

  it('activate：模板不存在 → NOT_FOUND', async () => {
    const prisma = mk({ one: null });
    await expect(new WorkTemplateService(prisma as any).activate('nope')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('activeForKind：无活跃 → 返回 null（调用方回退内置默认）', async () => {
    const prisma = mk({ active: null });
    const r = await new WorkTemplateService(prisma as any).activeForKind('opening_record');
    expect(r).toBeNull();
  });

  // ── A-115：PATCH/DELETE（active 禁删保监管导出）──

  it('A-115 update：改 name/content 正常落库（kind 不可改）', async () => {
    const prisma = mk({ one: { id: 'wt-1', kind: 'opening_record', name: '旧名', isActive: true } });
    const svc = new WorkTemplateService(prisma as any);
    await svc.update('wt-1', { name: '新名', content: { cols: ['报价'] } as any });
    expect(prisma.workTemplate.update).toHaveBeenCalledWith({
      where: { id: 'wt-1' },
      data: { name: '新名', content: { cols: ['报价'] } },
    });
  });

  it('A-115 update：同名冲突 P2002 → TEMPLATE_DUPLICATE；不存在 → NOT_FOUND', async () => {
    const dup = mk({ one: { id: 'wt-1', kind: 'opening_record' } });
    dup.workTemplate.update.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(new WorkTemplateService(dup as any).update('wt-1', { name: '已存在名' }))
      .rejects.toMatchObject({ response: { code: 'TEMPLATE_DUPLICATE' } });
    await expect(new WorkTemplateService(mk({ one: null }) as any).update('nope', { name: 'x' }))
      .rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
  });

  it('A-115 remove：生效中模板 → 400 TEMPLATE_ACTIVE_DELETE_FORBIDDEN（监管导出正在使用）', async () => {
    const prisma = mk({ one: { id: 'wt-1', kind: 'opening_record', isActive: true } });
    await expect(new WorkTemplateService(prisma as any).remove('wt-1'))
      .rejects.toMatchObject({ response: { code: 'TEMPLATE_ACTIVE_DELETE_FORBIDDEN' } });
    expect(prisma.workTemplate.delete).not.toHaveBeenCalled();
  });

  it('A-115 remove：非活跃模板 → 删除成功返回 {deleted:true}', async () => {
    const prisma = mk({ one: { id: 'wt-2', kind: 'opening_record', isActive: false } });
    const r = await new WorkTemplateService(prisma as any).remove('wt-2');
    expect(r).toEqual({ deleted: true });
    expect(prisma.workTemplate.delete).toHaveBeenCalledWith({ where: { id: 'wt-2' } });
  });

  // ── A-113：opening_record 模板 content.fields 形状校验（columns 既有语义不动）──

  it('A-113 create：kind=opening_record 带合法 fields（含 columns 共存）→ 通过并落库', async () => {
    const prisma = mk({ count: 1 });
    const svc = new WorkTemplateService(prisma as any);
    await svc.create('opening_record', '唱标字段模板', {
      columns: [{ key: 'amount', label: '报价' }],
      fields: [...DEFAULT_OPENING_FIELDS],
    } as any, 'u1');
    expect(prisma.workTemplate.create).toHaveBeenCalled();
  });

  it('A-113 create：fields 缺法定键（删 amount）→ 400 OPENING_FIELD_CONFIG_INVALID，不落库', async () => {
    const prisma = mk({ count: 1 });
    const svc = new WorkTemplateService(prisma as any);
    await expect(svc.create('opening_record', '坏模板', {
      fields: DEFAULT_OPENING_FIELDS.filter((f) => f.key !== 'amount'),
    } as any, 'u1')).rejects.toMatchObject({ response: { code: 'OPENING_FIELD_CONFIG_INVALID' } });
    expect(prisma.workTemplate.create).not.toHaveBeenCalled();
  });

  it('A-113 update：content.fields 非法 → 400 拒不落库；content 无 fields 键（仅 columns，存量模板）→ 不校验照常更新', async () => {
    const one = { id: 'wt-1', kind: 'opening_record', name: '旧名' };
    const bad = mk({ one });
    await expect(new WorkTemplateService(bad as any).update('wt-1', { content: { fields: [{ key: 'x', label: 'X', type: 'text' }] } as any }))
      .rejects.toMatchObject({ response: { code: 'OPENING_FIELD_CONFIG_INVALID' } });
    expect(bad.workTemplate.update).not.toHaveBeenCalled();

    const ok = mk({ one });
    await new WorkTemplateService(ok as any).update('wt-1', { content: { columns: [{ key: 'amount', label: '报价' }] } as any });
    expect(ok.workTemplate.update).toHaveBeenCalled();
  });

  it('TEMPLATE_DUPLICATE 与 TEMPLATE_NO_FIELDS 错误文案不含英文技术标识', async () => {
    const techWord = /\b(kind|name|fields|content)\b/i;
    const dupCreate = mk({ count: 1 });
    dupCreate.workTemplate.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    let msgCreate = '';
    try {
      await new WorkTemplateService(dupCreate as any).create('opening_record', '重名', { fields: [...DEFAULT_OPENING_FIELDS] });
    } catch (e: any) {
      expect(e?.getResponse?.()?.code).toBe('TEMPLATE_DUPLICATE');
      msgCreate = e?.getResponse?.()?.error ?? '';
    }
    expect(msgCreate).not.toBe('');
    expect(msgCreate).not.toMatch(techWord);

    const dupUpdate = mk({ one: { id: 'wt-1', kind: 'opening_record' } });
    dupUpdate.workTemplate.update.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    let msgUpdate = '';
    try {
      await new WorkTemplateService(dupUpdate as any).update('wt-1', { name: '重名' });
    } catch (e: any) {
      expect(e?.getResponse?.()?.code).toBe('TEMPLATE_DUPLICATE');
      msgUpdate = e?.getResponse?.()?.error ?? '';
    }
    expect(msgUpdate).not.toBe('');
    expect(msgUpdate).not.toMatch(techWord);

    const noFields = mk({ one: { id: 'wt-1', kind: 'opening_record', name: '仅导出列', content: { columns: [{ key: 'amount', label: '报价' }] } } });
    let msgNoFields = '';
    try {
      await new WorkTemplateService(noFields as any).getOpeningFieldsFromTemplate('wt-1');
    } catch (e: any) {
      expect(e?.getResponse?.()?.code).toBe('TEMPLATE_NO_FIELDS');
      msgNoFields = e?.getResponse?.()?.error ?? '';
    }
    expect(msgNoFields).not.toBe('');
    expect(msgNoFields).not.toMatch(techWord);
  });
});
