/**
 * 资料变更申请的原值快照（2026-12-02）。
 *
 * bankAccounts / performances 是关系表、tags 是数组列——两个 createChangeRequest
 * 此前直接取 Supplier 列值：聚合字段取到 undefined（关系默认不 include），审批端
 * 「原值 → 新值」的原值恒空；tags 则把数组直接塞给 String 列。提交时在此把当前行
 * 序列化为与客户端 newValue 同形状的 JSON 快照，审批端才有真实对照原值（业绩转入
 * 场景据此展示「新增 N 项」行级差异）。
 *  - performances 只快照自报业绩行（recordType=performance），与审批通过的替换范围一致；
 *  - bankAccounts 的 accountNo 列值本身已密封，透传不再二次密封（读取侧 open/mask
 *    对密封值本就先拆封，双重密封会让掩码出口显示密文）；
 *  - signDate 落 YYYY-MM-DD（北京墙上时间口径，与 :3004 提交形状一致）。
 */

import type { PrismaService } from '../prisma/prisma.service';

/** Date → 北京当天日期串（两种入库形态——UTC 零点 / 东八零点——都取北京日期） */
function beijingDate(d: Date): string {
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

export async function captureChangeOldValue(
  prisma: PrismaService,
  supplierId: string,
  fieldName: string,
  columnValue: unknown,
): Promise<string | null> {
  if (fieldName === 'performances') {
    const rows = await prisma.supplierPerformance.findMany({
      where: { supplierId, recordType: 'performance' },
      orderBy: { createdAt: 'asc' },
    });
    return JSON.stringify(rows.map((p) => ({
      projectName: p.projectName,
      clientName: p.clientName ?? '',
      contractAmount: p.contractAmount ?? '',
      signDate: p.signDate ? beijingDate(p.signDate) : '',
      description: p.description ?? '',
      proofFiles: Array.isArray(p.proofFiles) ? p.proofFiles : [],
    })));
  }
  if (fieldName === 'bankAccounts') {
    const rows = await prisma.supplierBankAccount.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'asc' },
    });
    return JSON.stringify(rows.map((b) => ({
      accountName: b.accountName,
      bankName: b.bankName,
      bankBranch: b.bankBranch ?? '',
      // 已密封列值，与客户端 sealChangeValue 后的 newValue 同态落库
      accountNo: b.accountNo,
      isDefault: b.isDefault,
    })));
  }
  // 数组列（tags）序列化为 JSON；简单字段原样透传（PII 字段列值本身已密封）
  if (fieldName === 'tags') return JSON.stringify(Array.isArray(columnValue) ? columnValue : []);
  // Int 列（社保参保人数，2026-12-10 企业信用步）：与客户端提交的字符串 newValue 同形，审批端才有对照原值
  if (fieldName === 'socialInsuranceHeadcount') return columnValue == null ? null : String(columnValue);
  return typeof columnValue === 'string' ? columnValue : null;
}
