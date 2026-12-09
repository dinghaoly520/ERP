import { Logger } from '@nestjs/common';
import { LogResourceService } from './log-resource.service';

const ID = 'cmvt4oyta02lguur8a8ep21b5';
const ID2 = 'cmvt4oyta02lguur8a8ep21b6';
const ID3 = 'cmvt4oyta02lguur8a8ep21b7';
const bidRow = { projectCode: 'DMGY-TP-2026103006', name: '1030谈判采购003' };
const flush = () => new Promise((r) => setImmediate(r));

/**
 * 项目名解析器（设计稿 docs/superpowers/specs/2026-12-08-log-project-label-design.md 5.1、5.2）。
 * 查库是外部的、可能很慢的那一层，换成桩；时钟由用例拨（svc.now），时限用 jest 的假定时器。
 */
describe('LogResourceService（设计稿 5.2）', () => {
  let clock: number;
  let prisma: any;
  let svc: LogResourceService;
  let warn: jest.SpyInstance;
  const req = (params?: Record<string, string>) => ({ params });
  const missAll = () => {
    for (const m of [prisma.bidProject, prisma.projectManagementItem, prisma.procurementProject]) m.findUnique.mockResolvedValue(null);
  };

  beforeEach(() => {
    clock = 1_700_000_000_000;
    prisma = {
      bidProject: { findUnique: jest.fn() },
      projectManagementItem: { findUnique: jest.fn() },
      procurementProject: { findUnique: jest.fn() },
    };
    svc = new LogResourceService(prisma as never);
    svc.now = () => clock;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { warn.mockRestore(); jest.useRealTimers(); });

  it('没有可查的参数：同步返回 null，不查库', () => {
    expect(svc.resolve(req())).toBeNull();
    expect(svc.resolve(req({ month: '2026_11' }))).toBeNull();
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('按三张表的顺序查，命中即停；只查编号与名称两列；项目管理项的编号可空', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'DMGY-YQ-2026102901', title: '合同及编' });
    await expect(svc.resolve(req({ id: ID }))).resolves.toEqual({ kind: 'pmi', id: ID, code: 'DMGY-YQ-2026102901', name: '合同及编' });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith({ where: { id: ID }, select: { projectCode: true, name: true } });
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledWith({ where: { id: ID }, select: { projectCode: true, title: true } });
    expect(prisma.procurementProject.findUnique).not.toHaveBeenCalled();

    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: null, title: '没有编号的项目' });
    await expect(svc.resolve(req({ id: ID2 }))).resolves.toEqual({ kind: 'pmi', id: ID2, name: '没有编号的项目' });

    prisma.bidProject.findUnique.mockResolvedValue(bidRow);
    await expect(svc.resolve(req({ id: ID3 }))).resolves.toEqual({ kind: 'bid', id: ID3, code: 'DMGY-TP-2026103006', name: '1030谈判采购003' });
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(2); // 第三个主键在第一张表就命中
  });

  it('旧立项表也认', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    prisma.procurementProject.findUnique.mockResolvedValue({ projectCode: 'LEG-1', title: '旧立项项目' });
    await expect(svc.resolve(req({ id: ID }))).resolves.toEqual({ kind: 'procurement', id: ID, code: 'LEG-1', name: '旧立项项目' });
  });

  it('三张表都没有：按查不到；60 秒内不再查库，过期后重查', async () => {
    missAll();
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 59_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 2_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
  });

  it('查到的缓存 10 分钟', async () => {
    prisma.bidProject.findUnique.mockResolvedValue(bidRow);
    await svc.resolve(req({ id: ID }));
    clock += 10 * 60_000 - 1;
    await expect(svc.resolve(req({ id: ID }))).resolves.toMatchObject({ kind: 'bid', id: ID });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    clock += 2; // 满 10 分钟即过期
    await svc.resolve(req({ id: ID }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
  });

  it('多个候选：第一个查不到接着查第二个，查到就不再查后面的', async () => {
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => Promise.resolve(where.id === ID ? null : bidRow));
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    prisma.procurementProject.findUnique.mockResolvedValue(null);
    await expect(svc.resolve(req({ expertId: ID, id: ID2 }))).resolves.toMatchObject({ id: ID2 });
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.projectManagementItem.findUnique).toHaveBeenCalledTimes(1);
    await svc.resolve(req({ id: ID2, expertId: ID }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2); // 两头都走缓存
  });

  it('同一个主键的并发请求只查一次库，共用结果', async () => {
    let release!: (v: unknown) => void;
    prisma.bidProject.findUnique.mockReturnValue(new Promise((r) => { release = r; }));
    const a = svc.resolve(req({ id: ID }))!;
    const b = svc.resolve(req({ id: ID }))!;
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
    release(bidRow);
    expect(await a).toEqual(await b);
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
  });

  it('在时限之内查到：之后不报超时', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    prisma.bidProject.findUnique.mockResolvedValue(bidRow);
    await expect(svc.resolve(req({ id: ID }))).resolves.toMatchObject({ kind: 'bid' });
    jest.advanceTimersByTime(300);
    expect(warn).not.toHaveBeenCalled();
  });

  it('超过 300 毫秒按查不到返回并告警；后到的结果照样进缓存', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    let release!: (v: unknown) => void;
    prisma.bidProject.findUnique.mockReturnValue(new Promise((r) => { release = r; }));
    const pending = svc.resolve(req({ id: ID }))!;
    jest.advanceTimersByTime(300);
    await expect(pending).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    release(bidRow);
    await flush();
    prisma.bidProject.findUnique.mockClear();
    await expect(svc.resolve(req({ id: ID }))).resolves.toMatchObject({ kind: 'bid', id: ID });
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('查库出错按查不到处理、不往上抛；出错不进缓存；每分钟至多告警一次', async () => {
    prisma.bidProject.findUnique.mockRejectedValue(new Error('connection lost'));
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    clock += 61_000;
    await expect(svc.resolve(req({ id: ID }))).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('缓存至多 5000 条，满了淘汰最早写入的', async () => {
    prisma.bidProject.findUnique.mockImplementation(({ where }: any) => Promise.resolve({ ...bidRow, name: where.id }));
    const id = (i: number) => `id-${String(i).padStart(12, '0')}`;
    for (let i = 0; i < 5001; i += 1) await svc.resolve(req({ id: id(i) }));
    prisma.bidProject.findUnique.mockClear();
    await svc.resolve(req({ id: id(0) }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1); // 最早的那条已被淘汰
    await svc.resolve(req({ id: id(5000) }));
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
  });
});
