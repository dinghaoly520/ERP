import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PUBLIC_ANNOUNCEMENT_METADATA_KEYS,
  SHELL_ANNOUNCEMENT_METADATA_KEYS,
  projectForPublic,
  titleOnlyShellForPublic,
} from './public-projection';

const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'];
const SHELL_KEYS = LIVE_KEYS.filter((k) => k !== 'attachments').concat(['offlinedReason', 'titleOnly']);
const sortedKeys = (row: object) => Object.keys(row).sort();

/** 一条「什么都有」的公告行：管理端才该见的列、敏感的 metadata、招标文件、带存储键的附件、一条坏附件行 */
const ROW = {
  id: 'w1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: '<p>正文</p>', summary: 's', aiSummary: 'a',
  publishDate: '2026-11-01T00:00:00.000Z', publicityEnd: null, viewCount: 7, relatedProjectCode: 'P-1', companyName: '某公司', isTop: true,
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', authorId: 'u-9', companyId: 'co-9',
  dataClass: 'public_mandatory', dataDomain: 'trade',
  metadata: {
    projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z',
    downloadPassword: 'pw', restrictedSupplierIds: ['S1'], recycle: { by: '张三' }, selectedTenderObjectKey: 'project-management/x', contactEmail: 'a@b.c',
  },
  attachments: [
    { id: 'att1', title: '附件', announcementId: 'w1', fileAssetId: 'fa1', createdAt: 'x', fileAsset: { id: 'fa1', key: 'uploads/x.pdf', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } },
    { id: 'att2', title: '坏行（没有文件记录）' },
  ],
  bidDocument: { id: 'bd', title: '招标文件' },
};
const KEEP = { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z' };

describe('projectForPublic — 在投公告（审计第 5 处）', () => {
  const live = projectForPublic(ROW, { content: ROW.content });

  it('顶层只出 16 个键', () => {
    expect(sortedKeys(live)).toEqual([...LIVE_KEYS].sort());
  });

  it('metadata 只出白名单键', () => {
    expect(live.metadata).toEqual(KEEP);
  });

  it('附件只出 id、title 与文件记录的 id/原名/大小/类型；坏行跳过', () => {
    expect(live.attachments).toEqual([
      { id: 'att1', title: '附件', fileAsset: { id: 'fa1', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } },
    ]);
  });

  it('壳字段与 visibility 不出现', () => {
    expect(live).not.toHaveProperty('titleOnly');
    expect(live).not.toHaveProperty('offlinedReason');
    expect(live).not.toHaveProperty('visibility');
  });

  it('正文用调用方传入的版本；不传则取行里的原值', () => {
    expect(projectForPublic(ROW, { content: '<p>归一后</p>' }).content).toBe('<p>归一后</p>');
    expect(projectForPublic(ROW).content).toBe('<p>正文</p>');
  });
});

describe('titleOnlyShellForPublic — 已下线标题壳', () => {
  it('顶层键：在投公告去掉 attachments，加 titleOnly、offlinedReason', () => {
    expect(sortedKeys(titleOnlyShellForPublic(ROW, 'OFFLINED'))).toEqual([...SHELL_KEYS].sort());
  });

  it('正文、摘要、AI 摘要清空', () => {
    const shell = titleOnlyShellForPublic(ROW, 'PUBLICITY_ENDED', { content: '<p>不该出现</p>' });
    expect([shell.content, shell.summary, shell.aiSummary]).toEqual(['', null, null]);
    expect(shell.offlinedReason).toBe('PUBLICITY_ENDED');
  });

  it('metadata 只出 projectCode 与 deadline', () => {
    expect(titleOnlyShellForPublic(ROW, 'RECYCLED').metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
  });

  it('供应商视角另带 visibility', () => {
    const shell = titleOnlyShellForPublic(ROW, 'PUBLICITY_ENDED', { visibility: 'RESTRICTED' });
    expect(shell.visibility).toBe('RESTRICTED');
    expect(sortedKeys(shell)).toEqual([...SHELL_KEYS, 'visibility'].sort());
  });
});

describe('投影的边界', () => {
  it.each([
    ['null', null],
    ['数组', ['a']],
    ['字符串', 'x'],
  ])('metadata 是%s（存量脏数据）→ 投影成 {}，不报错', (_name, metadata) => {
    expect(projectForPublic({ ...ROW, metadata }).metadata).toEqual({});
    expect(titleOnlyShellForPublic({ ...ROW, metadata }, 'OFFLINED').metadata).toEqual({});
  });

  it('metadata 里的 __proto__ 键不被带出', () => {
    const metadata = JSON.parse('{"__proto__":{"polluted":1},"budget":"1"}');
    expect(Object.keys(projectForPublic({ ...ROW, metadata }).metadata)).toEqual(['budget']);
  });

  it('缺字段的行不报错：空值按类型给默认', () => {
    expect(projectForPublic({ id: 'x', title: 'y', type: 'POLICY', status: 'PUBLISHED' })).toEqual({
      id: 'x', title: 'y', type: 'POLICY', status: 'PUBLISHED', summary: null, content: '', aiSummary: null,
      publishDate: null, publicityEnd: null, viewCount: 0, relatedProjectCode: null, companyName: null, isTop: false,
      createdAt: null, attachments: [], metadata: {},
    });
  });

  it('白名单 45 个键，敏感键一个都不在', () => {
    expect(PUBLIC_ANNOUNCEMENT_METADATA_KEYS.size).toBe(53); // 2026-12-08 +bidderPriceMode 与多家中标聚合 7 键（兄弟行+中标标记）
    expect([...SHELL_ANNOUNCEMENT_METADATA_KEYS].sort()).toEqual(['deadline', 'projectCode']);
    const sensitive = ['downloadPassword', 'restrictedSupplierIds', 'recycle', 'selectedTenderObjectKey', 'selectedTenderFileName', 'sunshinePublish', 'scheduledPublishError', 'scheduledPublishDate', 'contactEmail', 'contactPhone', 'supervisionContact', 'projectOverview', 'visibility', 'notifyOnPublish', 'winCandidates', 'announcementStart', 'announcementEnd'];
    expect(sensitive.filter((k) => PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  it('壳的两个键都在白名单内', () => {
    expect([...SHELL_ANNOUNCEMENT_METADATA_KEYS].every((k) => PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toBe(true);
  });
});

/**
 * 门户契约：白名单必须盖住 :3002 与 :3004 实际读取的字段（读的是两个门户的源码）。
 * 门户加了展示字段而这里红了——先确认那个字段该不该公开，该就加进白名单，并在上面的条数断言里改数。
 * 门户不再读某个键、白名单里多出没人读的键而这里红了——确认两个门户都不读了，再从白名单里拿掉、改数。
 */
describe('门户契约：白名单盖住两个门户实际读取的字段', () => {
  const APPS = resolve(__dirname, '../../../');
  /** [字段表所在文件, 字段表声明处的标记] */
  const TABLES: Array<[string, string]> = [
    ['public-portal/src/lib/announcements.ts', 'export const ANNOUNCEMENT_TYPE_META'],
    ['supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx', 'const ANNO_TYPE_META'],
  ];
  /** 字段表对象字面量里的键：从声明处截到第一个顶格的 `};`——同一文件里类型页签表的 key 是公告类型，不能算 */
  const tableKeysOf = (source: string, marker: string): Set<string> => {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`没找到字段表声明：${marker}`);
    const block = source.slice(start, source.indexOf('\n};', start));
    const keys = new Set<string>();
    const re = /\bkey:\s*['"]([A-Za-z0-9_]+)['"]/g;
    for (let m = re.exec(block); m; m = re.exec(block)) keys.add(m[1]);
    return keys;
  };
  const [publicTable, supplierTable] = TABLES.map(([file, marker]) => tableKeysOf(readFileSync(resolve(APPS, file), 'utf8'), marker));

  it('两张字段表的键完全相同', () => {
    expect([...publicTable].filter((k) => !supplierTable.has(k))).toEqual([]);
    expect([...supplierTable].filter((k) => !publicTable.has(k))).toEqual([]);
  });

  it('字段表的键都在白名单内', () => {
    expect([...publicTable].filter((k) => !PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  /** 详情页：[名称, 文件]——字段表之外还会直接读 metadata 的页面 */
  const DETAIL_PAGES: Array<[string, string]> = [
    ['门户详情页', 'public-portal/src/app/announcements/[id]/page.tsx'],
    ['供应商门户详情页', 'supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx'],
  ];
  /** 一个详情页在字段表之外直接读取的 metadata 键（读的是页面源码） */
  const directReadsOf = (file: string): Set<string> => {
    const reads = new Set<string>();
    const re = /\b(?:meta|metaFields\.meta|item\.metadata\??|announcement\.metadata \|\| \{\}\))\.([A-Za-z_]\w*)/g;
    for (const m of readFileSync(resolve(APPS, file), 'utf8').matchAll(re)) reads.add(m[1]);
    return reads;
  };

  it('白名单里没有字段表之外的闲置键——只多详情页在表外直接读取的四个键', () => {
    const outsideTable = [...PUBLIC_ANNOUNCEMENT_METADATA_KEYS].filter((k) => !publicTable.has(k)).sort();
    // newOpenTime / newDeadline：存量补遗公告的调整后开标时间/递交截止只存在这两个键里。
    // 2026-12-08 两个门户的补遗字段表改读 openTime / deadline（字段表里不再有这两个键），
    // 旧公告靠详情页兜底读取——所以它们留在白名单里，算「表外直接读取的键」。
    expect(outsideTable).toEqual(['bidder1Winner', 'bidder2Name', 'bidder2Price', 'bidder2Winner', 'bidder3Name', 'bidder3Price', 'bidder3Winner', 'bidderPriceMode', 'downloadPeriod', 'newDeadline', 'newOpenTime', 'objectionContact']); // 模式/兄弟行/中标标记：详情页标签派生与多家聚合用（2026-12-08）
    // 表外的每一个键都得有详情页真的在读——没人读的就是闲置键，该从白名单里拿掉
    const readSomewhere = new Set(DETAIL_PAGES.flatMap(([, file]) => [...directReadsOf(file)]));
    expect(outsideTable.filter((k) => !readSomewhere.has(k))).toEqual([]);
  });

  it.each(DETAIL_PAGES)('%s在字段表之外直接读取的 metadata 键都在白名单内', (_name, file) => {
    const reads = directReadsOf(file);
    expect(reads.size).toBeGreaterThan(0);
    expect([...reads].filter((k) => !PUBLIC_ANNOUNCEMENT_METADATA_KEYS.has(k))).toEqual([]);
  });

  it('门户首页卡片的报名截止读 metadata.deadline（所以标题壳仍下发它）', () => {
    expect(readFileSync(resolve(APPS, TABLES[0][0]), 'utf8')).toMatch(/\ba\?\.metadata\?\.deadline\b/);
  });
});
