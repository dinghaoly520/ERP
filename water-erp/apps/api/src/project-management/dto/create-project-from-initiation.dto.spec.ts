import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { AttachmentRefDto, CreateProjectFromInitiationDto } from './create-project-from-initiation.dto';

/**
 * 建项目入参里四个附件字段的形状（审计第 2 处：建项目附件只认记录 id）。
 * 走真的校验管道，选项与 main.ts 的全局管道相同（whitelist + transform）：没声明的属性会被剥掉。
 * 控制器与服务的单测都是直接构造实例、绕过管道，这一层此前没人守：
 * 把「附件标识不能为空」拿掉、或把存储键加回 DTO，那两份单测照旧全绿。
 */
describe('CreateProjectFromInitiationDto 的附件字段（审计第 2 处：只认记录 id）', () => {
  type Field = 'initiationAttachment' | 'initiationAttachments' | 'demandAttachment' | 'demandAttachments';
  const FIELDS: Field[] = ['initiationAttachment', 'initiationAttachments', 'demandAttachment', 'demandAttachments'];
  const SINGLE: Field[] = ['initiationAttachment', 'demandAttachment'];

  /** 除附件字段之外的必填项 */
  const base = () => ({
    requesterName: '需求人',
    requesterDepartment: '需求部门',
    procurementTitle: '采购事项',
    procurementMethod: '竞争性谈判',
    budgetAmount: '100',
    isAnnualBudget: 'true',
    hasProcurementDemand: 'true',
  });
  const withRef = (field: Field, ref: Record<string, unknown>): Record<string, unknown> =>
    (SINGLE.includes(field) ? { [field]: ref } : { [field]: [ref] });
  const refsOf = (dto: CreateProjectFromInitiationDto | null, field: Field): AttachmentRefDto[] => {
    const value = dto?.[field];
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
  };

  /** 错误说明里的字段位置：单数字段一段，数组字段到第几个元素 */
  const errorPath = (field: Field): string => (SINGLE.includes(field) ? `${field}.` : `${field}.0.`);

  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  /** 过一遍管道：通过时 dto 是 DTO 实例；被拒时 dto 为空、messages 是 400 上的错误说明 */
  const through = async (payload: Record<string, unknown>): Promise<{ dto: CreateProjectFromInitiationDto | null; messages: string[] | null }> => {
    try {
      const dto = await pipe.transform({ ...base(), ...payload }, { type: 'body', metatype: CreateProjectFromInitiationDto });
      return { dto: dto as CreateProjectFromInitiationDto, messages: null };
    } catch (e) {
      if (!(e instanceof BadRequestException)) throw e;
      const response = e.getResponse() as { message?: string[] };
      return { dto: null, messages: response.message ?? [] };
    }
  };

  it('不带附件的入参通过管道（四个附件字段都可省）', async () => {
    const { dto, messages } = await through({});
    expect(messages).toBeNull();
    expect(dto).toBeInstanceOf(CreateProjectFromInitiationDto);
  });

  it.each(FIELDS)('%s：只带 attachmentId 的引用通过管道', async (field) => {
    const { dto, messages } = await through(withRef(field, { attachmentId: 'ck1' }));
    expect(messages).toBeNull();
    expect(refsOf(dto, field).map((r) => r.attachmentId)).toEqual(['ck1']);
  });

  it.each(FIELDS)('%s：attachmentId 为空串 → 400', async (field) => {
    const { dto, messages } = await through(withRef(field, { attachmentId: '' }));
    expect(dto).toBeNull();
    // 400 上的错误说明带字段位置（哪个附件字段、数组里的第几个）
    expect(messages).toEqual([`${errorPath(field)}附件标识不能为空`]);
  });

  it.each(FIELDS)('%s：附件标识不是文本 → 400', async (field) => {
    const { dto, messages } = await through(withRef(field, { attachmentId: 123 }));
    expect(dto).toBeNull();
    expect(messages).toEqual([`${errorPath(field)}附件标识格式不正确`]);
  });

  it.each(FIELDS)('%s：旧形状（没有 attachmentId，只有存储键与文件名）→ 400', async (field) => {
    const { dto, messages } = await through(
      withRef(field, { objectKey: 'project-management/1-a-x.pdf', fileName: 'x.pdf', mimeType: 'application/pdf', fileSize: 1 }),
    );
    expect(dto).toBeNull();
    expect(messages).toHaveLength(2);
    expect(messages).toEqual(expect.arrayContaining(
      [`${errorPath(field)}附件标识格式不正确`, `${errorPath(field)}附件标识不能为空`],
    ));
  });

  it.each(FIELDS)('%s：请求体里夹带的存储键、文件名、类型、大小、上传人都被剥掉，引用上只剩 attachmentId', async (field) => {
    const { dto, messages } = await through(
      withRef(field, {
        attachmentId: 'ck1',
        objectKey: '../../.env',
        fileName: 'x.pdf',
        mimeType: 'text/html',
        fileSize: 1,
        createdById: 'u1',
      }),
    );
    expect(messages).toBeNull();
    expect(refsOf(dto, field).map((r) => Object.keys(r))).toEqual([['attachmentId']]);
  });

  it('建项目路由按这个 DTO 绑定请求体——换成内联类型，上面的校验就都不会发生', () => {
    const { ProjectManagementController } = require('../project-management.controller');
    const types: unknown[] = Reflect.getMetadata('design:paramtypes', ProjectManagementController.prototype, 'create');
    expect(types).toContain(CreateProjectFromInitiationDto);
  });
});
