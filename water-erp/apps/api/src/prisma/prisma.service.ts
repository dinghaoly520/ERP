import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }

  // 关应用时断开连接池（2026-12-10）。原先只有连库这一半：app.close() 之后连接留到进程结束——
  // 端到端用例在进程里起整套应用，CI 的数据库上限 100 个连接，起整套应用的用例逐个累积，
  // 最后几个套件连不上库。接口主进程不走 app.close()（main.ts 没开关停钩子），
  // 实际走到这里的是分析 worker 的优雅关停与测试。
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
