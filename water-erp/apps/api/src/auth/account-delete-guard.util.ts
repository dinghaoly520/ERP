import type { Prisma } from '@prisma/client';

/**
 * 删账号前的业务数据校验（审计第 6 处 P6-3）。
 *
 * 此前删账号只靠数据库外键报错兜底：级联的表跟着账号一起没了（专家档案、专家评分、
 * 工作安排……），没建外键的表留下悬空的账号 id，AuditLog.userId 还是级联删除——
 * 连这个人做过的所有操作的留痕一起毁掉。
 *
 * 现在事务内先按下面三张清单处理「指向账号的每一列」：
 *  - BUSINESS_DATA_REFS        业务数据：任何一列有记录就不许删（409 ACCOUNT_HAS_DATA），
 *                              建议改用「冻结」保留追溯；
 *  - PERSONAL_CASCADE_REFS     个人辅助数据：随账号级联删除，不拦；
 *  - UNLINK_BEFORE_DELETE_REFS 留痕：删号前把账号 id 置空，行留着。
 *
 * 三张清单合起来必须覆盖 schema.prisma 里指向 User 的每一条关系——
 * account-admin.controller.spec.ts 读 schema 核对，新加业务表没登记会红。
 * 新表一律登记进 BUSINESS_DATA_REFS；要进个人数据那张表，先想清楚删号后这条记录还有没有用。
 *
 * 只查关系列与公告的作者列。库里还有一批没建关系的「操作人」列（如监督日志、开标大厅消息、
 * 项目评价的 evaluatorId），删号后会留下悬空 id——不在本处范围，见账本。
 */

export interface UserRef {
  /** Prisma 客户端上的模型名 */
  model: string;
  /** 指向 User.id 的列 */
  field: string;
}

export interface BusinessDataRef extends UserRef {
  /** 中文说法：查到哪一项时回报给调用方 */
  label: string;
  /** false = schema 里没建关系，只是一列账号 id（公告的 authorId）——读 schema 的绊线不核这条关系，另核这一列还在 */
  relation?: boolean;
}

/** 业务数据：任何一列有记录就不许删号 */
export const BUSINESS_DATA_REFS: readonly BusinessDataRef[] = [
  { model: 'supplier', field: 'userId', label: '供应商档案' },
  { model: 'expertProfile', field: 'userId', label: '专家档案' },
  { model: 'expertCert', field: 'userId', label: '专家证书' },
  { model: 'bidExpert', field: 'userId', label: '评标工作位' },
  { model: 'bidProject', field: 'assignedHostUserId', label: '被指派主持的投标项目' },
  { model: 'expertEvaluation', field: 'expertUserId', label: '被评记录' },
  { model: 'expertEvaluation', field: 'evaluatorId', label: '专家评分记录' },
  { model: 'supplierEvaluation', field: 'evaluatorId', label: '供应商评价记录' },
  { model: 'supplierApprovalRecord', field: 'reviewerUserId', label: '供应商审批记录' },
  { model: 'supplierInvitation', field: 'createdById', label: '发出的供应商邀请' },
  { model: 'qualificationAlertAck', field: 'userId', label: '资质预警确认记录' },
  { model: 'businessTag', field: 'reviewedById', label: '审核过的业务标签' },
  { model: 'projectManagementItem', field: 'createdById', label: '创建的采购项目' },
  { model: 'projectManagementItem', field: 'terminatedById', label: '终止的采购项目' },
  { model: 'projectTeamMember', field: 'userId', label: '项目团队成员' },
  { model: 'procurementProject', field: 'creatorId', label: '创建的台账立项' },
  { model: 'procurementRound', field: 'createdById', label: '创建的台账轮次' },
  { model: 'procurementRound', field: 'updatedById', label: '更新过的台账轮次' },
  { model: 'importBatch', field: 'uploadedById', label: '台账导入批次' },
  { model: 'reviewTask', field: 'userId', label: '文档审查任务' },
  { model: 'tenderDocumentHistory', field: 'userId', label: '采购文件编写历史' },
  { model: 'announcement', field: 'authorId', label: '发布的公告', relation: false },
  { model: 'fileAsset', field: 'uploaderId', label: '上传的文件' },
  { model: 'attachment', field: 'uploadedById', label: '上传的项目附件' },
  { model: 'attachmentVersion', field: 'createdById', label: '项目附件版本' },
  { model: 'workArrangement', field: 'userId', label: '工作安排' },
  { model: 'workArrangementTemplate', field: 'userId', label: '工作安排模板' },
  { model: 'chatMessage', field: 'senderId', label: '发出的聊天消息' },
  { model: 'chatMessage', field: 'receiverId', label: '收到的聊天消息' },
  { model: 'passwordChangeRequest', field: 'approvedById', label: '审批过的改密申请' },
  { model: 'passwordResetRequest', field: 'reviewedById', label: '审批过的忘记密码申请' },
  { model: 'profileChangeRequest', field: 'reviewedById', label: '审批过的资料变更' },
];

/** 个人辅助数据：随账号级联删除，不拦删号。本人提的改密与资料变更申请也在这里——
 *  审批留痕在 AuditLog（删号时断链保留），申请行本身是账号的附属品 */
export const PERSONAL_CASCADE_REFS: readonly UserRef[] = [
  { model: 'userDraft', field: 'userId' },
  { model: 'userSettings', field: 'userId' },
  { model: 'userBadge', field: 'userId' },
  { model: 'notification', field: 'userId' },
  { model: 'assistantAlert', field: 'userId' },
  { model: 'assistantConversation', field: 'userId' },
  { model: 'passwordChangeRequest', field: 'userId' },
  { model: 'profileChangeRequest', field: 'userId' },
];

/** 留痕：删号前把账号 id 置空、行保留。AuditLog 的外键是级联删除，不先置空就连审计一起毁掉；
 *  忘记密码申请匹配到的账号置空后申请行留着（存量申请在 :3005 仍可驳回）。
 *  账号管理的删号按这张表逐列断链，顺序即执行顺序 */
export const UNLINK_BEFORE_DELETE_REFS: readonly UserRef[] = [
  { model: 'auditLog', field: 'userId' },
  { model: 'passwordResetRequest', field: 'matchedUserId' },
];

/** 删账号行之前先显式删掉的申请行（2026-12-16 评审遗留小项）：本人提的改密、资料变更申请本来随账号级联删除
 *  （登记在上面的个人数据那张表里），终态不变。提前到删账号行之前，是为了与批准事务（先占申请行、再改账号）
 *  同一个加锁顺序——此前删号先锁账号行、再级联到申请行，与批准事务互相等死（数据库判成死锁、回滚一边）。
 *  忘记密码申请不在其中：删号对它是先断「匹配到本人」的链、再删账号行，与它的批准事务顺序本来就一致。
 *  这是个人数据那张表的子集，不是第四张登记表；新加「先占申请行、再改账号」的审批事务时要同步登记 */
export const DELETE_BEFORE_ACCOUNT_REFS: readonly UserRef[] = [
  { model: 'passwordChangeRequest', field: 'userId' },
  { model: 'profileChangeRequest', field: 'userId' },
];

/** 查业务数据用得到的那部分事务客户端（任一 Prisma 客户端或事务都可以） */
export type DeleteGuardTx = Prisma.TransactionClient;

/**
 * 这个账号名下有哪些业务数据：返回命中的各项中文名（按登记顺序）；空数组 = 可以删。
 * 每一列一次 count，条件就是「这一列 = 账号 id」。
 */
export async function findUserBusinessDataHolders(tx: DeleteGuardTx, userId: string): Promise<string[]> {
  const hits = await Promise.all(
    BUSINESS_DATA_REFS.map(async (ref) => ({
      label: ref.label,
      // 清单是写死的常量：模型名、列名都来自上面的登记，不取自请求
      count: await (tx as unknown as Record<string, { count: (args: { where: Record<string, string> }) => Promise<number> }>)[ref.model]
        .count({ where: { [ref.field]: userId } }),
    })),
  );
  return hits.filter((h) => h.count > 0).map((h) => h.label);
}
