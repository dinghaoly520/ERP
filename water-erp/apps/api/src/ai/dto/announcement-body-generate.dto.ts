import { IsIn, IsString, IsOptional, IsObject, MaxLength } from 'class-validator';

/**
 * AI 公告正文三模式入参（2026-12-09 用户裁定：正文区「AI 生成/优化」+「自动调整格式」两按钮，
 * 均充分调用 AI 能力——格式调整也走 LLM，规则引擎退居读端兜底）。
 * 与 ai.service.generateAnnouncementBodyContent 签名对齐；currentValue 为正文 HTML（草稿态
 * 语料非信任边界），服务端对 LLM 输出过同一白名单消毒后才返回，语料按处截断。
 */
export class AnnouncementBodyGenerateDto {
  /** 任务模式：generate=正文为空按公告类型骨架写整篇；optimize=非空保事实重建；format=保字重排（只调格式不改字） */
  @IsIn(['generate', 'optimize', 'format'])
  mode: 'generate' | 'optimize' | 'format';

  /** 公告标题：提示词上下文 + 服务端剥「模型回显标题段」的判定基准 */
  @IsOptional() @IsString() @MaxLength(200)
  title?: string;

  /** 公告类型中文名（如 平台通知、政策法规、采购公告）——决定 generate 模式的类型骨架 */
  @IsOptional() @IsString() @MaxLength(100)
  typeLabel?: string;

  /** 当前正文 HTML：generate 语义上为空；optimize/format 为操作对象（format 原样直传提示词，≤20000 字） */
  @IsOptional() @IsString() @MaxLength(20000)
  currentValue?: string;

  /** 已填写的结构化字段（label → value），作生成/优化的事实语料（服务端逐项截断 200 字） */
  @IsOptional() @IsObject()
  siblings?: Record<string, string>;

  /** 发布单位名（2026-12-10 用户裁定「若有发布单位，右下角还需要落款和日期」）：非空时
   *  服务端确定性补右对齐落款两行（单位名+日期）；空=平台级/未归属不落款 */
  @IsOptional() @IsString() @MaxLength(200)
  publisherName?: string;

  /** 发布日期 YYYY-MM-DD（落款日期；缺省服务端按北京时间当天） */
  @IsOptional() @IsString() @MaxLength(10)
  publishDate?: string;
}
