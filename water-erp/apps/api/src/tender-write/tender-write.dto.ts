import { IsIn, IsNumber, IsObject, IsOptional, IsString, Min } from 'class-validator';
import { EmptyAsUndefined } from '../common/decorators/empty-as-undefined.decorator';

export class ExportTenderWriteDto {
  @IsIn([
    'COMPETITIVE_NEGOTIATION',
    'SINGLE_SOURCE',
    'INQUIRY_PURCHASE',
    'INTERNAL_BIDDING',
    'INVITED_BIDDING',
    'PUBLIC_BIDDING',
  ])
  documentType:
    | 'COMPETITIVE_NEGOTIATION'
    | 'SINGLE_SOURCE'
    | 'INQUIRY_PURCHASE'
    | 'INTERNAL_BIDDING'
    | 'INVITED_BIDDING'
    | 'PUBLIC_BIDDING';

  @IsObject()
  answers: Record<string, unknown>;

  /** 导出格式（2026-11-12 用户裁定：导出时可选）——pdf 走 LibreOffice 转换，
   *  服务器未装时回退 docx（响应头 X-Export-Format 标记实际格式）。 */
  @IsIn(['docx', 'pdf'])
  @IsOptional()
  format?: 'docx' | 'pdf';

  /** 评分标准权威源（2026-12-01 一体化）：PMI 项目 id——弹窗导出携带；服务端按
   *  (projectManagementItemId, round) 只查不建地解析 BP（幽灵 BP 防呆）读 BidScoreItem
   *  渲染评分表；解析不到回退 answers.scoringItems 草稿快照。 */
  @IsString()
  @IsOptional()
  pmiProjectId?: string;

  @IsNumber()
  @Min(1)
  @IsOptional()
  round?: number;

  /** 项目编号（统一命名用，项目绑定场景由前端传入） */
  @IsString()
  @IsOptional()
  projectCode?: string;
}

export class ExportAnnouncementDto {
  @IsIn([
    'COMPETITIVE_NEGOTIATION',
    'SINGLE_SOURCE',
    'INQUIRY_PURCHASE',
    'INTERNAL_BIDDING',
    'INVITED_BIDDING',
    'PUBLIC_BIDDING',
  ])
  tenderType:
    | 'COMPETITIVE_NEGOTIATION'
    | 'SINGLE_SOURCE'
    | 'INQUIRY_PURCHASE'
    | 'INTERNAL_BIDDING'
    | 'INVITED_BIDDING'
    | 'PUBLIC_BIDDING';

  @IsIn(['procurement_document', 'failed_bid', 'winning_bid', 'change_notice', 'addendum'])
  category: 'procurement_document' | 'failed_bid' | 'winning_bid' | 'change_notice' | 'addendum';

  @IsObject()
  draft: Record<string, unknown>;

  /** 项目编号（统一命名用，项目绑定场景由前端传入） */
  @IsString()
  @IsOptional()
  projectCode?: string;

  /** 项目归属公司解析（2026-12-08）：项目绑定导出时「{{采购人名称}}」（落款/采购人）
   *  按 PMI 归属公司而非登录人公司——采购中心经办为各需求公司编制公告时落款
   *  此前恒取登录人公司（采购中心=设计院），与项目对不上。独立编写不传，口径不变。 */
  @IsString()
  @IsOptional()
  pmiProjectId?: string;
}

export class ExportNotificationLetterDto {
  @IsString()
  @IsOptional()
  projectName?: string;

  /** 项目编号（统一命名用） */
  @IsString()
  @IsOptional()
  projectCode?: string;

  @IsString()
  @IsOptional()
  winnerName?: string;

  @IsString()
  @IsOptional()
  winnerPrice?: string;

  @IsString()
  @IsOptional()
  winnerPriceChinese?: string;

  @IsString()
  @IsOptional()
  contactName?: string;

  @IsString()
  @IsOptional()
  contactPhone?: string;

  @IsString()
  @IsOptional()
  contactEmail?: string;

  @IsString()
  @IsOptional()
  signatureDate?: string;

  @IsString()
  @IsOptional()
  department?: string;

  @IsString()
  @IsOptional()
  controlPrice?: string;

  @IsString()
  @IsOptional()
  category?: string;

  @IsString()
  @IsOptional()
  project?: string;

  @IsString()
  @IsOptional()
  procurementMethod?: string;

  @IsString()
  @IsOptional()
  remark?: string;

  /** 项目归属公司解析（2026-12-08）：落款「{{采购人名称}}」按 PMI 归属公司而非
   *  登录人公司（口径同 ExportAnnouncementDto.pmiProjectId，见彼处注释） */
  @IsString()
  @IsOptional()
  pmiProjectId?: string;
}

/** 直接采购备案表（集团采购管理办法 附件6）：生成备案表 docx（上传至 09 阶段） */
/** 直接采购商谈报告（2026-11-18，模板文件/直接采购评审报告模板.docx）：开标确认面板
 *  第三区块表单——开标后 10 分钟方可填写；生成 docx 上传「开标评标」步骤附件 */
export class ExportDirectTalkReportDto {
  @IsString() @IsOptional() purchaserName?: string;
  @IsString() @IsOptional() coverDate?: string;
  @IsString() @IsOptional() projectOverview?: string;
  @IsString() @IsOptional() supplierName?: string;
  @IsString() @IsOptional() openingPlace?: string;
  @IsString() @IsOptional() openingTime?: string;
  @IsString() @IsOptional() expertMembers?: string;
  @IsString() @IsOptional() supervisors?: string;
  @IsString() @IsOptional() talkProcess?: string;
  @IsString() @IsOptional() finalQuote?: string;
  @IsString() @IsOptional() projectCode?: string;
  @IsString() @IsOptional() projectName?: string;
}

export class ExportDirectFilingDto {
  @IsString()
  @IsOptional()
  projectCode?: string;

  @IsString()
  @IsOptional()
  projectName?: string;

  @IsString()
  @IsOptional()
  purchaserName?: string;

  @IsString()
  @IsOptional()
  filingDate?: string;

  /** 中标金额（元，小写） */
  @IsString()
  @IsOptional()
  amount?: string;

  @IsString()
  @IsOptional()
  amountChinese?: string;

  @EmptyAsUndefined()
  @IsIn(['是', '否'])
  @IsOptional()
  approvalsComplete?: string;

  @EmptyAsUndefined()
  @IsIn(['有', '无'])
  @IsOptional()
  hasNegotiationReport?: string;

  @EmptyAsUndefined()
  @IsIn(['有', '无'])
  @IsOptional()
  hasWinnerConfirmation?: string;

  @EmptyAsUndefined()
  @IsIn(['有', '无'])
  @IsOptional()
  hasNotificationLetter?: string;

  @EmptyAsUndefined()
  @IsIn(['有', '无'])
  @IsOptional()
  hasContract?: string;

  @EmptyAsUndefined()
  @IsIn(['同意', '不同意'])
  @IsOptional()
  filingOpinion?: string;

  @IsString()
  @IsOptional()
  signatory?: string;

  @IsString()
  @IsOptional()
  remark?: string;
}
