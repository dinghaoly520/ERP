import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx-js-style';
import JSZip from 'jszip';
import {
  buildSasacZipBuffer,
  buildShuiliZipBuffer,
  groupByPurchaser,
  sanitizeFileName,
  UNASSIGNED_COMPANY,
} from './sasac-zip-export';
import type { SasacProjectRow, SasacSupplierRow } from './api/procurements';
import type { SasacShuiliRow } from './api/sasac';

/** 分单位压缩包导出（2026-12-17 用户裁定）：分组/文件名归一用纯函数直测；zip 结构用真实
 *  jszip+xlsx-js-style 落地再读回——断言条目名、每司文件的工作表与行数（分单位过滤生效）。 */

const baseProject = {
  id: '', archived: false,
  purchaserCode: '91510000MA61R0XXXX', contact: '张三', category: '工程', method: '公开招标',
  publishForm: '公告公示', budgetAmount: 100, awardAmount: 90,
  procurementDate: '2026-01-10', awardDate: '2026-02-10', centralized: '是', salePeriodOk: '是',
  salePeriodNote: '', publicityPeriodOk: '是', publicityPeriodNote: '',
  wonSupplierName: '甲公司', wonSupplierCode: '91510000AAAAAAAA1', stage: '',
};
const project = (id: string, name: string, purchaserName: string): SasacProjectRow =>
  ({ ...baseProject, id, name, purchaserName } as SasacProjectRow);

const supplier = (id: string, name: string): SasacSupplierRow =>
  ({ id, name, creditCode: '91510000BBBBBBBB1', mainBusiness: '施工', foundingDate: '2010-01-01',
     industry: '建筑', profile: '简介', registeredCapital: 1000, isTemporary: false } as SasacSupplierRow);

test('groupByPurchaser：trim 归一、空值入兜底组、中文名排序', () => {
  const groups = groupByPurchaser(
    [project('1', 'p1', '乙公司'), project('2', 'p2', ' 甲公司 '), project('3', 'p3', ''), project('4', 'p4', null as unknown as string), project('5', 'p5', '乙公司')],
    (p) => p.purchaserName,
  );
  assert.deepEqual(groups.map((g) => g.company), [UNASSIGNED_COMPANY, '乙公司', '甲公司'].sort((a, b) => a.localeCompare(b, 'zh')));
  const yi = groups.find((g) => g.company === '乙公司')!;
  assert.equal(yi.rows.length, 2);
  const unassigned = groups.find((g) => g.company === UNASSIGNED_COMPANY)!;
  assert.equal(unassigned.rows.length, 2);
});

test('sanitizeFileName：zip 路径非法字符替换为下划线，空串回退兜底名', () => {
  assert.equal(sanitizeFileName('甲/乙:公司'), '甲_乙_公司');
  assert.equal(sanitizeFileName('   '), UNASSIGNED_COMPANY);
});

test('国资委 zip：一司一文件（采购项目按单位过滤）+ 供应商/组织结构树全量附属表', async () => {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const buffer = await buildSasacZipBuffer(
    [project('1', '甲项目', '甲公司'), project('2', '乙项目', '乙公司'), project('3', '丙项目', '甲公司')],
    [supplier('s1', '供应商一')],
  );
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files).sort();
  assert.deepEqual(names, [
    `乙公司_${day}.xlsx`, `采购供应商（全量）_${day}.xlsx`, `采购组织结构树_${day}.xlsx`, `甲公司_${day}.xlsx`,
  ].sort());
  // 甲公司文件：仅采购项目 sheet，2 数据行，采购单位列恒为甲公司
  const jia = await zip.file(`甲公司_${day}.xlsx`)!.async('uint8array');
  const wb = XLSX.read(jia, { type: 'array' });
  assert.deepEqual(wb.SheetNames, ['采购项目']);
  const ws = wb.Sheets['采购项目'];
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1 });
  assert.equal(rows.length, 3); // 表头 + 2 行
  const purchaserCol = (rows[0] as string[]).indexOf('采购单位名称');
  assert.ok(purchaserCol >= 0, '表头应含「采购单位名称」列');
  assert.equal((rows[1] as unknown[])[purchaserCol], '甲公司');
  // 附属表：供应商 sheet 数据 1 行
  const sup = await zip.file(`采购供应商（全量）_${day}.xlsx`)!.async('uint8array');
  const wbS = XLSX.read(sup, { type: 'array' });
  assert.equal(XLSX.utils.sheet_to_json(wbS.Sheets['采购供应商']).length, 1);
});

test('水利厅 zip：过程/供应商按项目编号挂回所属单位，一司一文件三 sheet', async () => {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const p = (code: string, purchaser: string): SasacShuiliRow => ({ id: code, projectCode: code, purchaserName: purchaser, name: `项目${code}` });
  const rows = {
    shuiliProjects: [p('SL001', '甲公司'), p('SL002', '乙公司'), p('SL003', '甲公司')],
    shuiliProcess: [
      { id: 'f1', projectCode: 'SL001', phase: '2' },
      { id: 'f2', projectCode: 'SL002', phase: '3' },
      { id: 'f3', projectCode: 'SL003', phase: '1' },
    ],
    shuiliSuppliers: [
      { id: 'v1', projectCode: 'SL001', name: '供应商甲' },
      { id: 'v2', projectCode: 'SL002', name: '供应商乙' },
    ],
  };
  const buffer = await buildShuiliZipBuffer(rows, 'YN');
  const zip = await JSZip.loadAsync(buffer);
  assert.deepEqual(Object.keys(zip.files).sort(), [`乙公司_${day}.xlsx`, `甲公司_${day}.xlsx`].sort());
  const jia = XLSX.read(await zip.file(`甲公司_${day}.xlsx`)!.async('uint8array'), { type: 'array' });
  assert.deepEqual(jia.SheetNames, ['采购项目基础信息', '采购项目过程信息', '采购供应商']);
  assert.equal(XLSX.utils.sheet_to_json(jia.Sheets['采购项目基础信息']).length, 2);
  assert.equal(XLSX.utils.sheet_to_json(jia.Sheets['采购项目过程信息']).length, 2);
  assert.equal(XLSX.utils.sheet_to_json(jia.Sheets['采购供应商']).length, 1);
  const yi = XLSX.read(await zip.file(`乙公司_${day}.xlsx`)!.async('uint8array'), { type: 'array' });
  assert.equal(XLSX.utils.sheet_to_json(yi.Sheets['采购供应商']).length, 1);
});
