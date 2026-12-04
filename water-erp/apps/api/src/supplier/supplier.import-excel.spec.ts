import * as XLSX from 'xlsx';
import { SupplierService } from './supplier.service';

/** Excel 批量导入：成立日期/企业简介两列（2026-12-04 注册必填裁定的导入侧对齐）。
 *  日期列从 Excel 读出来是序列号（XLSX.read 未开 cellDates），不是字符串——按数字转换而非 .trim()。 */
describe('SupplierService.importFromExcel — 成立日期/企业简介列（2026-12-04）', () => {
  const mkSvc = () => {
    const prisma: any = {};
    const svc = new (SupplierService as any)(prisma, { create: jest.fn() }, null, null, null, null);
    return svc as any;
  };
  const build = (rows: unknown[][]) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  };
  const HEAD = ['企业名称*', '统一社会信用代码*', '企业类型', '法定代表人', '法定代表人身份证号', '注册地址', '经营范围', '成立日期', '企业简介'];

  it('日期单元格（Excel 日期型 → 读回为序列号）→ 转成 YYYY-MM-DD 入库；企业简介文本直通', async () => {
    const svc = mkSvc();
    const register = jest.spyOn(svc, 'register').mockResolvedValue({} as any);
    const buf = build([HEAD, ['甲公司', '91510000MA00000001', '有限责任公司', '张三', '510104199001011234', '成都市', '水利', new Date(2016, 4, 1), '主营水利工程施工。']]);
    const res = await svc.importFromExcel(buf, 'u-admin');
    expect(res.created).toBe(1);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ establishedDate: '2016-05-01', companyProfile: '主营水利工程施工。' }));
  });

  it('文本日期 2016/5/1 → 规范为 2016-05-01；无法识别的日期文本不传（留空）而非抛错', async () => {
    const svc = mkSvc();
    const register = jest.spyOn(svc, 'register').mockResolvedValue({} as any);
    const buf = build([
      HEAD,
      ['乙公司', '91510000MA00000002', '有限责任公司', '李四', '510104199001011235', '成都市', '水利', '2016/5/1', '简介'],
      ['丙公司', '91510000MA00000003', '有限责任公司', '王五', '510104199001011236', '成都市', '水利', '待定', '简介'],
    ]);
    const res = await svc.importFromExcel(buf, 'u-admin');
    expect(res.created).toBe(2);
    expect(register).toHaveBeenNthCalledWith(1, expect.objectContaining({ establishedDate: '2016-05-01' }));
    expect(register).toHaveBeenNthCalledWith(2, expect.objectContaining({ establishedDate: undefined }));
  });

  it('导入模板含「成立日期」「企业简介」两列（选填，无星标）', () => {
    const svc = mkSvc();
    const wb = XLSX.read(svc.getImportTemplate(), { type: 'buffer' });
    const headers = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[wb.SheetNames[0]], { header: 1 })[0];
    expect(headers).toContain('成立日期');
    expect(headers).toContain('企业简介');
  });
});
