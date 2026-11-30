/** 提取字段的条件写入（2026-11-25 spec §4.4：晚到的写入不得覆盖任务启动后的改动）。
 *
 *  转后台的提取任务要跑几分钟，期间用户可能已经手填或确认了字段——开标时间还会联动改写
 *  投标项目的开标与截止时间。任务开始执行时给要写的字段拍一份基线，之后每次写入只写
 *  「当前值仍等于基线」的字段；项目在写入时若已不可修改（已归档、已终止、在回收站），一步都不写。 */
import { type Prisma, type ProjectManagementStatus } from '@prisma/client';
import { type PrismaService } from '../prisma/prisma.service';

/** 允许经本类写入的项目字段，也是拍基线与写前复读选取的列 */
export const EXTRACTED_FIELD_KEYS = ['initiationDate','expertInfo','biddingUnits','awardedSupplier','contractAmount','contractNumber','projectOverview','bidOpeningTime','paymentPerformance'] as const;
export type ExtractedFieldKey = (typeof EXTRACTED_FIELD_KEYS)[number];
export type ExtractedFieldValues = Partial<Record<ExtractedFieldKey, unknown>>;

/** 由 EXTRACTED_FIELD_KEYS 生成，字段清单不用写两遍 */
const FIELD_SELECT = Object.fromEntries(EXTRACTED_FIELD_KEYS.map((key) => [key, true])) as Record<ExtractedFieldKey, true>;

/** 写前复读比拍基线多取一列 status：每次写入前都要判项目是否仍可写 */
const READ_SELECT = { ...FIELD_SELECT, status: true };

/** 项目可写的状态。与人工写入口的 assertPmiMutable 同口径：status 不是 ACTIVE（已归档、已终止、在回收站）
 *  就不可写。service 里有一份状态常量，但它是模块私有的，而 service 之后要引用本文件——这里用字面量加
 *  枚举类型约束，不反向引用 service，免得形成循环依赖 */
const WRITABLE_STATUS: ProjectManagementStatus = 'ACTIVE';

/** 两个字段值是否相同，用来判断「自任务启动以来有没有被改过」。
 *  空值（null / undefined）互等；日期按时刻比；金额列读出来是 Prisma Decimal，与数字按数值比
 *  （Decimal 实例之间用 == 比的是引用，恒不等）；其余是文本，按原文比。 */
export function sameFieldValue(a: unknown, b: unknown): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  const numA = numericValue(a);
  const numB = numericValue(b);
  if (numA !== undefined && numB !== undefined) return numA === numB;
  return a === b;
}

/** number 与 Decimal 取数值。Decimal 只认 toString 出来的数值串——单测与替身里没有 Decimal 类可供
 *  instanceof。文本不取数值：'2026' 与 2026 不相等。 */
function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return undefined;
  if (typeof value === 'object') {
    const num = Number(String(value));
    return Number.isNaN(num) ? undefined : num;
  }
  return undefined;
}

export class ExtractedFieldWriter {
  private constructor(
    private readonly prisma: Pick<PrismaService, 'projectManagementItem' | 'attachment'>,
    private readonly projectId: string,
    /** 各字段在任务开始执行时的值；自己写入后推进为写入值 */
    private readonly baseline: ExtractedFieldValues,
    /** 任务绑定的附件；绑了就每次写入前确认它还在 */
    private readonly attachmentId: string | null,
  ) {}

  /** 在任务开始执行时调用。排队中的任务等出队时才拍基线：入队时拍，会把前一个任务刚写的值
   *  误判成「被人改过」。项目行此时不在也不报错——基线为空，之后的写入由 update 兜住。 */
  static async start(
    prisma: Pick<PrismaService, 'projectManagementItem' | 'attachment'>,
    projectId: string,
    opts?: { attachmentId?: string | null },
  ): Promise<ExtractedFieldWriter> {
    const row = await prisma.projectManagementItem.findUnique({ where: { id: projectId }, select: FIELD_SELECT });
    // 逐字段拷贝值，不留行对象的引用：复读可能回同一个对象
    const baseline: ExtractedFieldValues = {};
    for (const key of EXTRACTED_FIELD_KEYS) baseline[key] = row?.[key];
    return new ExtractedFieldWriter(prisma, projectId, baseline, opts?.attachmentId ?? null);
  }

  /** 绑定的附件是否还在。没绑附件恒为 true。 */
  async isAlive(): Promise<boolean> {
    const attachmentId = this.attachmentId;
    if (!attachmentId) return true;
    const attachment = await this.prisma.attachment.findUnique({ where: { id: attachmentId }, select: { id: true } });
    return attachment !== null;
  }

  /** 按条件写入 data 里的字段，返回真正写入的字段键；空数组表示一步都没写。
   *
   *  只写当前值仍等于基线的字段；值为 undefined 的键跳过，不计入返回；项目行已不在、或状态已不是
   *  ACTIVE 时同样不写。写前复读再比对，不用原子的 updateMany：任务一跑几分钟，复读到写入之间的
   *  窗口只有毫秒级。 */
  async update(data: ExtractedFieldValues): Promise<ExtractedFieldKey[]> {
    // 附件已被删除（同名替换或手动删除）：旧文件的识别结果一步都不写
    if (!(await this.isAlive())) return [];
    const row = await this.prisma.projectManagementItem.findUnique({ where: { id: this.projectId }, select: READ_SELECT });
    // 项目行已不在（任务期间被彻底删除），或状态已不是 ACTIVE（已归档、已终止、在回收站）：一步都不写。
    // 人工写入口的 assertPmiMutable 在请求入口判一次；转后台后，那次检查到真正写入之间隔着排队和识别，
    // 所以这里在写入时再判一次，口径相同。status 缺失同样按不可写处理
    if (!row || row.status !== WRITABLE_STATUS) return [];

    const payload: ExtractedFieldValues = {};
    for (const [name, value] of Object.entries(data)) {
      // 值为 undefined 的键不算数：Prisma 会忽略它，写不进去；算作「已写入」会让调用方误以为联动条件成立
      if (value === undefined) continue;
      // 不在 EXTRACTED_FIELD_KEYS 里的键没有基线，不写：Record<string, string> 这类对象能通过类型检查
      const key = EXTRACTED_FIELD_KEYS.find((k) => k === name);
      if (key && sameFieldValue(row[key], this.baseline[key])) payload[key] = value;
    }
    const applied = Object.keys(payload) as ExtractedFieldKey[];
    if (applied.length === 0) return [];

    // 值的类型由调用方保证（ExtractedFieldValues 的值是 unknown）
    await this.prisma.projectManagementItem.update({
      where: { id: this.projectId },
      data: payload as Prisma.ProjectManagementItemUpdateInput,
    });
    // 基线只用来认别人的改动：自己写入的值推进基线，同一任务里后一次写入才能覆盖前一次
    // （中标通知书里的供应商要覆盖定标审批表里的）；人工在此之后再改，仍然会被挡住。
    // 推进为写入值、不另读库值：库里若做了舍入（金额列保留两位），再写同一字段会被判成已改而跳过，方向保守。
    for (const key of applied) this.baseline[key] = payload[key];
    return applied;
  }
}
