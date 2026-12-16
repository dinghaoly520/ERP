import { BadRequestException } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { ConfirmIntentDto } from './confirm-intent.dto';

describe('confirm-intent.dto（2026-12-11 资格条款流转：确认参与意向带回的逐条勾选）', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  // Express 5 下不带请求体的 POST，body 参数就是 undefined——旧调用（不带 body）照旧可用
  const transform = (value: any) => pipe.transform(value, { type: 'body', metatype: ConfirmIntentDto } as any);

  it('不带 body / 空对象 → 放行（视为未带勾选，由服务层的硬闸决定要不要）', async () => {
    // 管道把 undefined 转成空实例——只钉「不报 400、不带勾选」，不钉它是 undefined 还是空对象
    const noBody = await transform(undefined) as ConfirmIntentDto;
    expect(noBody?.clauseAcks).toBeUndefined();
    const empty = await transform({}) as ConfirmIntentDto;
    expect(empty.clauseAcks).toBeUndefined();
  });

  it('合法勾选透传；记录里的未知属性被剥落', async () => {
    const dto = await transform({
      clauseAcks: [
        { clauseId: 'q1', checked: true, aiStatus: '符合', content: '客户端塞的正文' },
        { clauseId: 'q2', checked: true },
      ],
      announcementId: '客户端塞的公告编号',
    }) as ConfirmIntentDto;
    expect(dto.clauseAcks).toEqual([
      { clauseId: 'q1', checked: true, aiStatus: '符合' },
      { clauseId: 'q2', checked: true },
    ]);
    expect((dto as any).announcementId).toBeUndefined();
  });

  it('勾选记录残缺（缺编号 / 勾选位缺失 / 勾选位不是布尔）→ 400', async () => {
    await expect(transform({ clauseAcks: [{ checked: true }] })).rejects.toThrow(BadRequestException);
    await expect(transform({ clauseAcks: [{ clauseId: 'q1' }] })).rejects.toThrow(BadRequestException);
    await expect(transform({ clauseAcks: [{ clauseId: 'q1', checked: 'yes' }] })).rejects.toThrow(BadRequestException);
  });

  it('clauseAcks 不是数组 / 记录不是对象 → 400', async () => {
    await expect(transform({ clauseAcks: 'q1' })).rejects.toThrow(BadRequestException);
    await expect(transform({ clauseAcks: ['q1'] })).rejects.toThrow(BadRequestException);
  });

  it('模型结论只认三字面量（符合/不符合/待核实）；超长或非法取值 → 400；置 null 视作未带', async () => {
    for (const status of ['符合', '不符合', '待核实']) {
      const ok = await transform({ clauseAcks: [{ clauseId: 'q1', checked: true, aiStatus: status }] }) as ConfirmIntentDto;
      expect(ok.clauseAcks![0].aiStatus).toBe(status);
    }
    await expect(transform({ clauseAcks: [{ clauseId: 'q1', checked: true, aiStatus: '通过' }] }))
      .rejects.toThrow(BadRequestException);
    await expect(transform({ clauseAcks: [{ clauseId: 'q1', checked: true, aiStatus: '' }] }))
      .rejects.toThrow(BadRequestException);
    await expect(transform({ clauseAcks: [{ clauseId: 'q1', checked: true, aiStatus: 'x'.repeat(21) }] }))
      .rejects.toThrow(BadRequestException);
    const dto = await transform({ clauseAcks: [{ clauseId: 'q1', checked: true, aiStatus: null }] }) as ConfirmIntentDto;
    expect(dto.clauseAcks![0].aiStatus).toBeNull();
  });
});
