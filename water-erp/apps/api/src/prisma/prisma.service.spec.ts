import { Test } from '@nestjs/testing';
import { PrismaService } from './prisma.service';

/**
 * 关应用时断开连接池（2026-12-10）。
 *
 * PrismaService 启动时连库，原先没有另一半：关应用不断连接池。端到端用例在进程里起整套应用，
 * 关掉之后连接留到 jest 进程结束；CI 的数据库上限 100 个连接，起整套应用的用例逐个累积，
 * 最后几个套件连不上库（2026-12-09 远端 e2e 红过一次）。
 *
 * 连库与断开都换成桩：这条用例不连任何数据库。
 */
describe('PrismaService — 关应用时断开连接池', () => {
  it('应用关闭时调用 $disconnect（启动时连上的连接不留给进程）', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [PrismaService] }).compile();
    const service = moduleRef.get(PrismaService);
    jest.spyOn(service, '$connect').mockResolvedValue(undefined);
    const disconnect = jest.spyOn(service, '$disconnect').mockResolvedValue(undefined);

    await moduleRef.init();
    expect(disconnect).not.toHaveBeenCalled();

    await moduleRef.close();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
