import { AuditService } from './audit.service';

type Row = {
  id: string; userId: string; action: string; createdAt: Date;
  resourceType: string | null; resourceId: string | null; details: unknown;
};

/**
 * 审计读端的资源名解析（withResourceNames 经 getUserActivities 出口）。
 * 存量行有三种形态，名源各不相同——按形态各钉一条，免得改读端时砍掉某一种：
 * - 类型与编号各归各列（2026-11 起的写法：唱标字段配置、补遗开标联动、专家抽取确认）
 * - 编号拼在类型里的 `BidProject:<编号>`（阶段流转等存量主流形态）
 * - 只靠 details.projectId
 */
describe('审计读端：操作历史资源名解析', () => {
  const run = async (rows: Row[], projects: Array<{ id: string; projectCode: string; name: string }>) => {
    const service = new AuditService({
      auditLog: { findMany: jest.fn().mockResolvedValue(rows), count: jest.fn().mockResolvedValue(rows.length) },
      bidProject: { findMany: jest.fn().mockResolvedValue(projects) },
    } as any);
    return (await service.getUserActivities('u1')).items;
  };
  const row = (over: Partial<Row>): Row => ({
    id: 'a1', userId: 'u1', action: 'X', createdAt: new Date(),
    resourceType: null, resourceId: null, details: null, ...over,
  });
  const project = { id: 'p1', projectCode: 'BID-1', name: '测试项目' };

  it('类型与编号各归各列（details 里没有项目编号）→ 按编号列解析出项目名', async () => {
    const [item] = await run(
      [row({ resourceType: 'BidProject', resourceId: 'p1', details: { fieldCount: 5 } })],
      [project],
    );
    expect(item.resourceName).toBe('测试项目');
  });

  it('编号拼在类型里的存量形态 → 解析出项目名', async () => {
    const [item] = await run([row({ resourceType: 'BidProject:p1' })], [project]);
    expect(item.resourceName).toBe('测试项目');
  });

  it('只靠 details.projectId → 解析出项目名', async () => {
    const [item] = await run([row({ resourceType: 'other', details: { projectId: 'p1' } })], [project]);
    expect(item.resourceName).toBe('测试项目');
  });

  it('项目已删（查不到）→ 资源名为空，不抛错', async () => {
    const [item] = await run([row({ resourceType: 'BidProject', resourceId: 'p-gone' })], []);
    expect(item.resourceName).toBeNull();
  });
});
