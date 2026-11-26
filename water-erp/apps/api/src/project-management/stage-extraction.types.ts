/** 上传拆段（2026-11-25）：阶段附件上传的「同步段」落盘建记录后即返回，正文提取另成「提取段」
 *  放到后台任务里跑。这里是提取段的入参与结果形状——纯类型，没有运行时导出。 */

/** 提取段结束时项目基本信息里的提取信息（取库里当时的值），作为任务结果回给前端展示 */
export type StageExtractedInfo = {
  initiationDate: string | null;
  evaluationMethod: string | null;
  expertInfo: string | null;
  biddingUnits: string | null;
  awardedSupplier: string | null;
  contractAmount: number | null;
  contractNumber: string | null;
  projectOverview: string | null;
  bidOpeningTime: string | null;
};

/** 提取段的执行上下文：同步段落盘的文件路径，以及它建好的附件记录 */
export interface StageExtractionContext {
  absolutePath: string;
  attachmentId: string;
}

/** 提取段只需要文件的元信息——排队中的任务不持有上传缓冲区 */
export type StageExtractionFile = Pick<Express.Multer.File, 'originalname' | 'mimetype' | 'size'>;
