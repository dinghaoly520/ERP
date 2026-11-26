/** 上传协调服务（2026-11-25 spec §4.3）的单元用例：同步段落盘、建好附件记录后，提取段交给任务登记表
 *  限时等待；同一项目按先后串行、不同项目并行；只把文件元信息交给提取段。
 *  真实路由的接线（状态码、参数装饰器、请求到达打点）见 project-management.controller.spec.ts。 */
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PmiPendingJobService } from './pmi-pending-job.service';
import { PmiStageUploadService } from './pmi-stage-upload.service';

const FILE = { originalname: 'a.pdf', mimetype: 'application/pdf', size: 1, buffer: Buffer.from('x') } as never;
const KEYS = ['PM_PENDING_WAIT_MS', 'PM_PENDING_MIN_WAIT_MS', 'PM_PENDING_MAX_RUNNING'];
const never = () => new Promise<never>(() => {});
const saved = { ...process.env };
beforeEach(() => { process.env.PM_PENDING_WAIT_MS = '30'; process.env.PM_PENDING_MIN_WAIT_MS = '10'; });
afterEach(() => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, saved); jest.restoreAllMocks(); });

/** 静音协调服务的 WARN 与任务登记表对「转后台后失败」记的 ERROR——两条都带堆栈；返回的 spy 供用例断言 */
function silenceLogs() {
  return {
    warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
    error: jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
  };
}

function makeCoord() {
  const pmi = {
    addStageAttachment: jest.fn().mockResolvedValue({ record: { id: 'att-1', fileName: 'a.pdf' }, absolutePath: '/tmp/a.pdf' }),
    extractStageAttachmentFields: jest.fn().mockResolvedValue({ extractedInfo: { expertInfo: '张三' } }),
  };
  const jobs = new PmiPendingJobService();
  return { pmi, jobs, coord: new PmiStageUploadService(pmi as never, jobs) };
}

describe('PmiStageUploadService.upload', () => {
  it('提取在等待上限内完成 → 响应与今天一致，没有 pending 字段', async () => {
    const { coord } = makeCoord();
    const r = await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(r).toEqual({ id: 'att-1', fileName: 'a.pdf', extractedInfo: { expertInfo: '张三' } });
  });

  it('提取超过等待上限 → 附件记录照常返回，带 extractedPending 与单号', async () => {
    const { pmi, coord } = makeCoord();
    pmi.extractStageAttachmentFields.mockImplementation(() => new Promise(() => {}));
    const r = await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(r).toMatchObject({ id: 'att-1', extractedInfo: null, extractedPending: true, pendingJobId: expect.any(String) });
  });

  it('提取意外失败 → 上传仍成功，带 extractedFailed 标记', async () => {
    const { pmi, coord } = makeCoord();
    const logs = silenceLogs();
    pmi.extractStageAttachmentFields.mockRejectedValue(new Error('提取炸了'));
    await expect(coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' }))
      .resolves.toEqual({ id: 'att-1', fileName: 'a.pdf', extractedInfo: null, extractedFailed: true });
    // 协调服务记了一条 WARN；日志要能定位到是哪个附件、为什么失败
    expect(logs.warn).toHaveBeenCalledTimes(1);
    const [text, stack] = logs.warn.mock.calls[0];
    for (const part of ['pm-1', 'EXPERT_SELECTION', 'att-1', '提取炸了']) expect(text).toEqual(expect.stringContaining(part));
    expect(stack).toEqual(expect.stringContaining('提取炸了'));
    // 等待期内的失败由协调服务记了，任务登记表不重复记
    expect(logs.error).not.toHaveBeenCalled();
  });

  it('登记表已被别人的任务占满时，上传的提取照常排队并转后台', async () => {
    process.env.PM_PENDING_MAX_RUNNING = '1';
    const { pmi, jobs, coord } = makeCoord();
    await jobs.run('someone-else', 'analyze', never);
    await expect(jobs.run('another', 'analyze', never)).rejects.toBeInstanceOf(ServiceUnavailableException); // 对照：普通任务此时确实被拒
    pmi.extractStageAttachmentFields.mockImplementation(() => new Promise(() => {}));
    const r = await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(r).toMatchObject({ id: 'att-1', extractedPending: true });
  });

  it('传给提取的只有文件元信息，不带上传缓冲区', async () => {
    const { pmi, coord } = makeCoord();
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(pmi.extractStageAttachmentFields.mock.calls[0][2]).toEqual({ originalname: 'a.pdf', mimetype: 'application/pdf', size: 1 });
  });

  it('同一项目的两次提取按先后执行', async () => {
    const { pmi, coord } = makeCoord();
    let release!: () => void;
    pmi.extractStageAttachmentFields.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ extractedInfo: null }); }));
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    await coord.upload('pm-1', 'CONTRACT', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledTimes(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledTimes(2);
  });

  it('不同项目并行，不等彼此', async () => {
    const { pmi, coord } = makeCoord();
    pmi.extractStageAttachmentFields.mockImplementation(() => new Promise(() => {}));
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    await coord.upload('pm-2', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledTimes(2);
  });

  it('前一个提取失败不挡后一个', async () => {
    const { pmi, coord } = makeCoord();
    const logs = silenceLogs();
    let fail!: (e: Error) => void;
    pmi.extractStageAttachmentFields.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    await coord.upload('pm-1', 'CONTRACT', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledTimes(1);
    fail(new Error('第一个失败'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledTimes(2);
    // 第一个任务是在转后台之后才失败的：登记表为此记一条 ERROR，协调服务不再记 WARN
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('请求到达时刻透传给任务登记表', async () => {
    const { jobs, coord } = makeCoord();
    const spy = jest.spyOn(jobs, 'run');
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1', arrivedAt: 777 });
    expect(spy.mock.calls[0][3]).toMatchObject({ arrivedAt: 777 });
  });

  // ── 以下 5 条为简报之外的补充：钉住的都是任务说明里明文写了、上面 9 条验不出来的入参与边界 ──

  it('同步段与提取段的入参：项目、步骤、上传人、轮次，以及落盘路径与建好的附件记录 id', async () => {
    const { pmi, coord } = makeCoord();
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 2, { ownerId: 'u1' });
    // 轮次不带到同步段，多轮项目会错挂到别的轮（R6-1）
    expect(pmi.addStageAttachment).toHaveBeenCalledWith('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 2);
    expect(pmi.extractStageAttachmentFields).toHaveBeenCalledWith('pm-1', 'EXPERT_SELECTION', expect.anything(), { absolutePath: '/tmp/a.pdf', attachmentId: 'att-1' });
  });

  it('交给登记表的只有发起人、到达时刻与「不占在途名额」，不带结束回调（操作日志在响应时照旧记）', async () => {
    const { jobs, coord } = makeCoord();
    const run = jest.spyOn(jobs, 'run');
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(run.mock.calls[0][0]).toBe('u1');
    expect(run.mock.calls[0][3]).toEqual({ arrivedAt: undefined, exemptFromLimit: true });
  });

  it('同步段被拒 → 原错误原样抛出（上传照常失败），不登记提取任务', async () => {
    const { pmi, jobs, coord } = makeCoord();
    const err = new ConflictException({ error: '该步骤属已完成的历史轮次，仅供查看', code: 'PAST_ROUND_READONLY' });
    pmi.addStageAttachment.mockRejectedValue(err);
    const run = jest.spyOn(jobs, 'run');
    await expect(coord.upload('pm-1', 'TENDER_DOCUMENT', FILE, 'u1', 1, { ownerId: 'u1' })).rejects.toBe(err);
    expect(run).not.toHaveBeenCalled();
  });

  it('队列里还有人排着时，先结束的不清链尾：后来的照旧排在后面', async () => {
    const { pmi, coord } = makeCoord();
    let releaseFirst!: () => void;
    pmi.extractStageAttachmentFields.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve({ extractedInfo: null }); }));
    pmi.extractStageAttachmentFields.mockImplementation(() => new Promise(() => {})); // 其余的一直不结束
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' }); // 第一个在跑
    await coord.upload('pm-1', 'CONTRACT', FILE, 'u1', 1, { ownerId: 'u1' }); // 第二个排在它后面
    releaseFirst(); // 第一个结束：第二个开始跑，队列并没有空
    // 让第一个任务的收尾跑完——清链尾也在其中。真实世界里下一次上传是另一个请求，总在它之后；
    // 紧挨着 releaseFirst() 发起的话，第三个任务会赶在收尾之前挂上链尾，守卫有没有都一样
    await new Promise((resolve) => setImmediate(resolve));
    await coord.upload('pm-1', 'AWARD_DECISION', FILE, 'u1', 1, { ownerId: 'u1' }); // 第三个必须等第二个
    expect(pmi.extractStageAttachmentFields.mock.calls.map((call) => call[1])).toEqual(['EXPERT_SELECTION', 'CONTRACT']);
  });

  it('队列排空后，项目的链尾从表里清掉', async () => {
    const { pmi, coord } = makeCoord();
    const tails = (coord as unknown as { tails: Map<string, Promise<void>> }).tails;
    let release!: () => void;
    pmi.extractStageAttachmentFields.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ extractedInfo: null }); }));
    await coord.upload('pm-1', 'EXPERT_SELECTION', FILE, 'u1', 1, { ownerId: 'u1' });
    expect(tails.has('pm-1')).toBe(true);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(tails.has('pm-1')).toBe(false);
  });
});
