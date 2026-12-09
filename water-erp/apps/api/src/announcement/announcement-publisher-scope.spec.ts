import { stripComments } from '../../test/helpers/strip-comments';
import {
  announcementCompanyWhere,
  mayAccessAnnouncement,
  resolveCreateCompanyStamp,
} from './announcement-publisher-scope';

/**
 * 公告发布单位 admin 可选「/」（平台级公告，2026-12-08 用户裁定三项口径）：
 * ①「/」+ 全部公司可选（admin 代发）；② 平台级公告 :3005 非 admin 读面可见、写面仍拦；
 * ③ 展示「/」。本 spec 覆盖纯函数行为 + controller 端点接线绊线。
 */

const FALLBACK = { companyId: 'co-me', companyName: '我的公司' };

describe('announcementCompanyWhere（读面过滤：本公司 ∪ 平台级）', () => {
  it('admin 全部视野：不加过滤', () => {
    expect(announcementCompanyWhere({ all: true })).toEqual({});
  });

  it('非 admin：本公司 ∪ 平台级(null)', () => {
    const where = announcementCompanyWhere({ all: false, companyIds: ['co-1'] });
    expect(where).toEqual({
      OR: [{ companyId: { in: ['co-1'] } }, { companyId: null }],
    });
  });

  it('未归属账号（永假哨兵）：不因平台级放宽，维持永假', () => {
    const where = announcementCompanyWhere({ all: false, companyIds: ['__no_company__'] });
    expect(where).toEqual({ companyId: { in: ['__no_company__'] } });
    expect(JSON.stringify(where)).not.toContain('null');
  });
});

describe('mayAccessAnnouncement（:id 访问：读放行平台级、写拦）', () => {
  const scope: { all: false; companyIds: string[] } = { all: false, companyIds: ['co-1'] };

  it('admin 全量放行', () => {
    expect(mayAccessAnnouncement(null, { all: true }, false)).toBe(true);
    expect(mayAccessAnnouncement('co-2', { all: true }, false)).toBe(true);
  });

  it('本公司公告读写均放行', () => {
    expect(mayAccessAnnouncement('co-1', scope, false)).toBe(true);
    expect(mayAccessAnnouncement('co-1', scope, true)).toBe(true);
  });

  it('平台级(null)：读端点放行、写端点拦', () => {
    expect(mayAccessAnnouncement(null, scope, true)).toBe(true);
    expect(mayAccessAnnouncement(null, scope, false)).toBe(false);
  });

  it('他公司公告读写均拦', () => {
    expect(mayAccessAnnouncement('co-2', scope, true)).toBe(false);
    expect(mayAccessAnnouncement('co-2', scope, false)).toBe(false);
  });
});

describe('resolveCreateCompanyStamp（create 归属三分支）', () => {
  it('admin + platformWide：落空（平台级 companyId=null）', async () => {
    const stamp = await resolveCreateCompanyStamp(
      { role: 'admin', platformWide: true },
      async () => FALLBACK,
      async () => null,
    );
    expect(stamp).toEqual({});
  });

  it('admin + publisherCompanyId：按所选公司 stamp；不存在 400', async () => {
    const stamp = await resolveCreateCompanyStamp(
      { role: 'admin', publisherCompanyId: 'co-js' },
      async () => FALLBACK,
      async (id) => (id === 'co-js' ? { id: 'co-js', name: '四川水发建设有限公司' } : null),
    );
    expect(stamp).toEqual({ companyId: 'co-js', companyName: '四川水发建设有限公司' });

    await expect(
      resolveCreateCompanyStamp(
        { role: 'admin', publisherCompanyId: 'co-404' },
        async () => FALLBACK,
        async () => null,
      ),
    ).rejects.toMatchObject({ status: 400, response: { code: 'PUBLISHER_COMPANY_NOT_FOUND' } });
  });

  it('非 admin：两字段一律忽略，走登录人快照兜底', async () => {
    const fallback = jest.fn(async () => FALLBACK);
    const stamp = await resolveCreateCompanyStamp(
      { role: 'staff', platformWide: true, publisherCompanyId: 'co-js' },
      fallback,
      async () => ({ id: 'co-js', name: 'x' }),
    );
    expect(stamp).toBe(FALLBACK);
  });

  it('admin 未选：走登录人快照兜底', async () => {
    const stamp = await resolveCreateCompanyStamp({ role: 'admin' }, async () => FALLBACK, async () => null);
    expect(stamp).toBe(FALLBACK);
  });
});

describe('controller 接线绊线（读源码）', () => {
  const src = stripComments(
    require('fs').readFileSync(__dirname + '/announcement.controller.ts', 'utf8'),
  );
  const lines = src.split('\n');

  const countCall = (fragment: string) =>
    lines.filter((l) => l.includes(fragment)).length;

  it('五个读端点（:id / attachments / bid-document / history / participants 的 GET）传 platformReadable', () => {
    // assertAnnouncementScope(id, user, true) —— 读放行平台级
    expect(countCall('await this.assertAnnouncementScope(id, user, true)')).toBe(5);
  });

  it('写端点不传 platformReadable（两参调用 = 写面默认拦平台级）', () => {
    // 两参形式（user 结尾、不带 true）= 写端点
    const twoArg = countCall('await this.assertAnnouncementScope(id, user);') + countCall('await this.assertAnnouncementScope(id, req.user);');
    expect(twoArg).toBeGreaterThan(0);
    // 全部调用 = 5 读 + ≥1 附件守卫 + 写端点；没有任何第三参非 true 的形态
    expect(countCall('assertAnnouncementScope(id, user, false)')).toBe(0);
  });

  it('create 归属经 resolveCreateCompanyStamp（admin 分支收口在纯函数）', () => {
    expect(countCall('resolveCreateCompanyStamp(')).toBe(1);
  });

  it('读面过滤换 announcementCompanyWhere（list/stats/companyCounts 三处）', () => {
    expect(countCall('announcementCompanyWhere(')).toBe(3);
  });
});
