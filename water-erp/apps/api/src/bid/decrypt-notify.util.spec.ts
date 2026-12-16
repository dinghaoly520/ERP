import { notifySupplierDecryptAttribution } from './decrypt-notify.util';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationService } from '../notification/notification.service';

// 解密归因通知按采购方式取词（2026-12-16 终审补）：「投标文件／招标文件」只该出现在招标项目上。
type MockNotifier = { sendToUser: jest.Mock };

function makeNotifier(): MockNotifier {
  return { sendToUser: jest.fn().mockResolvedValue(undefined) };
}

function run(notifier: MockNotifier, kind: 'BIDDER' | 'PLATFORM', procurementMethod?: string | null) {
  const prisma = { supplier: { findUnique: jest.fn().mockResolvedValue({ userId: 'u-1' }) } };
  return notifySupplierDecryptAttribution(
    prisma as unknown as PrismaService, notifier as unknown as NotificationService, 's-1', '甲公司', 'p-1', kind, procurementMethod,
  );
}

describe('notifySupplierDecryptAttribution — 文件称谓按方式取词', () => {
  it('谈判采购：视为撤销响应文件，保证金依采购文件规定处理', async () => {
    const notifier = makeNotifier();
    await run(notifier, 'BIDDER', '谈判采购');
    expect(notifier.sendToUser).toHaveBeenCalledWith('u-1', ['in_app'], expect.objectContaining({
      content: expect.stringContaining('视为撤销响应文件，保证金依采购文件规定处理'),
    }));
  });

  it('邀请招标：视为撤销标书，保证金依招标文件规定处理', async () => {
    const notifier = makeNotifier();
    await run(notifier, 'BIDDER', '邀请招标');
    expect(notifier.sendToUser).toHaveBeenCalledWith('u-1', ['in_app'], expect.objectContaining({
      content: expect.stringContaining('视为撤销标书，保证金依招标文件规定处理'),
    }));
  });

  it('平台原因（PLATFORM）同样按方式取词：视为撤回响应文件', async () => {
    const notifier = makeNotifier();
    await run(notifier, 'PLATFORM', '询比采购');
    expect(notifier.sendToUser).toHaveBeenCalledWith('u-1', ['in_app'], expect.objectContaining({
      content: expect.stringContaining('视为撤回响应文件，您有权要求责任方赔偿直接损失'),
    }));
  });

  it('采购方式缺失或为空：回落「投标文件／招标文件」，通知照发', async () => {
    for (const method of [undefined, null, '']) {
      const notifier = makeNotifier();
      await run(notifier, 'BIDDER', method);
      expect(notifier.sendToUser).toHaveBeenCalledWith('u-1', ['in_app'], expect.objectContaining({
        content: expect.stringContaining('视为撤销投标文件，保证金依招标文件规定处理'),
      }));
    }
  });
});
