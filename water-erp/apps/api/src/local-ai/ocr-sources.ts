/** 识别服务日志里的「来源功能」标签唯一登记处。新增调识别服务的入口必须从这里取值并传入 source。 */
export const OCR_SOURCES = {
  knowledgeParse: '知识库解析',
  tenderReview: '采购文件审查',
  pmiAttachment: '项目附件解析',
  historyImport: '历史项目导入',
  aiBidTender: 'AI 辅助评标·采购文件',
  aiBidBidder: 'AI 辅助评标·投标文件',
  scoreStandard: '评分标准编制',
  expertFile: '专家库文件分析',
  expertIntake: '专家证件识别录入',
  expertMemo: '专家手写备忘识别',
  tenderWriteImport: '招标文件编写·导入识别',
} as const;

export type OcrSourceKey = keyof typeof OCR_SOURCES;
