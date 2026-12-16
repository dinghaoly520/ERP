import { HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * 异常 → 对外响应四项（status/code/message/extra）的映射，从 HttpExceptionFilter 抄出的纯函数
 * （2026-11-26 日志完善：过滤器到任务 7 才切到本函数，此前两边保持逐字一致）。
 * 相比过滤器多记两件日志要用的事：
 * - logCode：自带业务错误码的沿用（{ code, error }、嵌套形态、校验数组、限流、Prisma 各分支），
 *   否则按状态码取通用码。2026-11-30（报错直出用户检查清单 漏点 8）起响应的 code 与它恒相等——
 *   此前没自带业务码的异常，响应 code 是 Nest 内置异常带出的类名式 error 值（'Bad Request'、
 *   'Not Found'）或初值 INTERNAL_ERROR（未登录的 401 即是，与状态码对不上）；
 * - rawMessage：非 HttpException 的原始消息（HttpException 恒 null）——对外已中文化，
 *   原始英文串只进日志，不丢排查线索；
 * - stack：Error 的堆栈。
 */
export interface ExceptionDescription {
  status: number;
  code: string; // 对外响应的错误码：业务码或状态码通用码，只含大写字母与下划线
  message: string;
  extra: Record<string, unknown>; // 对外响应四项，与改造前逐键一致
  logCode: string; // 日志用的码：自带业务错误码沿用，否则按状态码取通用码（与 code 同值）
  rawMessage: string | null; // 非 HttpException 的原始消息；HttpException 为 null
  stack: string | undefined;
}

/** 状态码 → 通用码（响应与日志共用）。没列到的状态码统一 INTERNAL_ERROR。 */
export function statusDefaultCode(status: number): string {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 405:
      return 'METHOD_NOT_ALLOWED';
    case 408:
      return 'REQUEST_TIMEOUT';
    case 409:
      return 'CONFLICT';
    case 410:
      return 'GONE';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    case 422:
      return 'UNPROCESSABLE_ENTITY';
    case 429:
      return 'TOO_MANY_REQUESTS';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    case 504:
      return 'GATEWAY_TIMEOUT';
    default:
      return 'INTERNAL_ERROR';
  }
}

/**
 * 把 Prisma 已知错误码转成用户可读的中文提示，避免把原始技术报错（乱码般的英文堆栈）直接抛给前端。
 * 返回 null 表示该错误码无对应文案，走默认"服务器内部错误"。
 */
function prismaErrorToMessage(e: Prisma.PrismaClientKnownRequestError): { status: number; code: string; message: string } | null {
  const meta = (e.meta ?? {}) as Record<string, unknown>;
  switch (e.code) {
    case 'P2025':
      return { status: 404, code: 'RECORD_NOT_FOUND', message: '操作的记录不存在或已被删除，请刷新后重试。' };
    case 'P2002': {
      // 约束列名 → 中文（2026-10-16 用户裁定）：全命中才展示列名；任一未收录（哈希/对象键等技术列）
      // 整体退回「该记录」——既不让英文列名外露，也不用生造术语污染文案
      const raw = Array.isArray(meta.target) ? (meta.target as string[]) : meta.target != null ? [String(meta.target)] : [];
      const labels = raw.map((t) => UNIQUE_COLUMN_LABEL_ZH[t]);
      const label = raw.length > 0 && labels.every(Boolean) ? labels.join('、') : '该记录';
      return { status: 409, code: 'DUPLICATE_RECORD', message: `数据重复，${label}已存在，请勿重复提交。` };
    }
    case 'P2003':
      return { status: 409, code: 'FK_CONSTRAINT', message: '操作失败：存在关联数据依赖，请先处理相关记录。' };
    case 'P2024':
      return { status: 504, code: 'DB_TIMEOUT', message: '数据库响应超时，请稍后重试。' };
    case 'P2028':
      return { status: 500, code: 'TX_ERROR', message: '事务执行失败，请稍后重试。' };
    case 'P1001':
    case 'P1002':
    case 'P1003':
      return { status: 503, code: 'DB_UNAVAILABLE', message: '数据库连接失败，请稍后重试或联系管理员。' };
    default:
      return null;
  }
}

/** 含中日韩统一表意字符（中文）即视为已本地化消息，出口原样透传 */
const HAS_CJK = /[一-鿿]/;

/** Prisma 唯一约束列名 → 中文名（P2002 唯一冲突文案用，2026-10-16）。
 *  收录口径 = 全库 @unique / @@unique 的业务语义列（schema 扫描）；技术列
 *  （backupKey/contentHash/objectKey/key/roomKey/serialHex/sha256Fingerprint/
 *  issuerNameDerHash）刻意不收录——命中即整体退回「该记录」通用文案。
 *  新增唯一约束后请对表补录，防英文列名漏网。 */
const UNIQUE_COLUMN_LABEL_ZH: Record<string, string> = {
  // 账号与公司
  username: '用户名', role: '角色', userId: '用户', phoneIdx: '手机号',
  companyId: '公司', name: '名称', code: '编码',
  // 供应商
  supplierId: '供应商', supplierNo: '供应商编号', supplierName: '供应商名称',
  creditCode: '统一社会信用代码', qualificationId: '资质',
  // 项目与轮次
  projectId: '项目', projectCode: '项目编号', projectManagementItemId: '项目管理项',
  bidProjectId: '开评标项目', procurementProjectId: '采购项目',
  procurementRoundId: '采购轮次', roundId: '评审轮次', roundNo: '轮次号', round: '轮次',
  stage: '阶段', stageKey: '阶段', stageCode: '阶段编码', phase: '阶段',
  // 公告与文档
  announcementId: '公告', attachmentId: '附件', documentId: '文档', docId: '文档',
  documentType: '文档类型', fileAssetId: '附件资产', templateId: '模板',
  version: '版本', revision: '版本',
  // 专家与评分
  expertId: '专家', pointId: '评分点', scoreItemId: '评分项',
  // 投标
  bidSupplierId: '投标供应商记录', submissionId: '投标递交', fileRole: '文件角色',
  // CA 证书
  certSn: '证书序列号', certificateId: '证书', bindingId: '证书绑定记录', usage: '用途',
  // 编号类
  contractCode: '合同编号', penaltyDocNo: '处罚文书编号', faCode: '框架协议编码',
  badgeCode: '徽章编码', month: '月份', date: '日期',
  // 流程杂项
  categoryId: '分类',
  requirementId: '要求项', bidderResultId: '中标结果', motionId: '动议',
  prequalId: '资格预审', invitationId: '邀请记录', requestId: '申请记录',
  taskId: '任务', kind: '类型', token: '令牌', rsvpToken: '回执令牌',
};

/**
 * Nest/express 框架默认英文文案 → 中文（2026-10-10 用户裁定：报错信息不允许出现英文）。
 * 未带自定义 message 的内置异常（ForbiddenException() 等）会带这些默认串到达过滤器。
 */
const FRAMEWORK_DEFAULT_ZH: Record<string, string> = {
  'Forbidden resource': '无权访问该功能，请联系管理员开通权限',
  'Forbidden Resource': '无权访问该功能，请联系管理员开通权限',
  'Forbidden Exception': '无权访问该功能，请联系管理员开通权限',
  Unauthorized: '未登录或登录已过期，请重新登录',
  'Unauthorized Exception': '未登录或登录已过期，请重新登录',
  'Not Found': '请求的接口不存在',
  'Not Found Exception': '请求的接口不存在',
  'Bad Request': '请求参数有误，请检查后重试',
  'Bad Request Exception': '请求参数有误，请检查后重试',
  'Validation failed': '请求参数校验失败，请检查后重试',
  Conflict: '请求冲突，请刷新后重试',
  'Conflict Exception': '请求冲突，请刷新后重试',
  Gone: '资源已失效，请刷新后重试',
  'Request Timeout': '请求超时，请重试',
  'Payload Too Large': '上传内容超出大小限制',
  'Unsupported Media Type': '不支持的文件类型',
  'Unprocessable Entity': '请求参数无法处理，请检查后重试',
  'Too Many Requests': '操作过于频繁，请稍候再试',
  'Method Not Allowed': '请求方法不被允许',
  'Service Unavailable': '服务暂不可用，请稍后重试',
  'Gateway Timeout': '网关超时，请稍后重试',
  'Internal Server Error': '服务器内部错误，请稍后重试',
};

/** http-errors/body-parser 约定：非 HttpException 的异常可能带 statusCode/status 数值属性
 *  （如 body-parser 的 PayloadTooLargeError=413）。提取之，避免「请求体超限」被伪装成裸 500
 *  （2026-11-02 OCR ocr-intake 500 事故：>10MB base64 证件 PDF → 前端只见「请求失败 (500)」）。
 *  取值非法（非整数/越界）返回 null，维持 500 语义。 */
function numStatusOf(exception: unknown): number | null {
  const e = exception as { statusCode?: unknown; status?: unknown } | null | undefined;
  if (!e) return null;
  const v = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : NaN;
  return Number.isInteger(v) && v >= 400 && v < 600 ? v : null;
}

/** 消息既非中文、又无框架默认映射时按状态码兜底中文——英文外露的最后闸门 */
function statusFallbackZh(status: number): string {
  if (status === 401) return '未登录或登录已过期，请重新登录';
  if (status === 403) return '无权访问该功能';
  if (status === 404) return '请求的资源不存在或已被删除';
  if (status === 409) return '请求冲突，请刷新后重试';
  if (status === 413) return '上传内容超出大小限制';
  if (status === 422) return '请求参数无法处理，请检查后重试';
  if (status === 429) return '操作过于频繁，请稍候再试';
  if (status >= 500) return '服务器内部错误，请稍后重试或联系管理员';
  if (status >= 400) return '请求参数有误，请检查后重试';
  return '请求处理失败，请稍后重试';
}

/** class-validator 英文校验消息 → 中文（ValidationPipe 未配自定义 message，出口统一翻译） */
const VALIDATION_RULES: Array<[RegExp, string]> = [
  [/must be a valid email address|must be an email/i, '应为有效邮箱'],
  [/must be a valid (ISO ?8601 )?date/i, '应为有效日期'],
  [/must be an integer/i, '应为整数'],
  [/must be a boolean( value)?/i, '应为布尔值'],
  [/must be a number string|must be a number/i, '应为数字'],
  [/must be a string/i, '应为文本'],
  [/must be an array/i, '应为列表'],
  [/must be an object/i, '应为对象'],
  [/must be one of the following values/i, '不在允许的取值范围内'],
  [/must be longer than or equal to (\d+) characters?/i, '长度不足（最少 $1 字）'],
  [/must be shorter than or equal to (\d+) characters?/i, '超出长度上限（最多 $1 字）'],
  [/must contain no more than (\d+) characters?/i, '超出长度上限（最多 $1 字）'],
  [/must contain at least (\d+) characters?/i, '长度不足（最少 $1 字）'],
  [/should not be empty|must be defined|should be defined/i, '不能为空'],
  [/each value in|each element/i, '存在不合法的取值'],
  [/is not valid/i, '格式不正确'],
  [/is invalid/i, '格式不正确'],
];

/** 常见 DTO 字段键 → 中文名（2026-10-14 禁英文补全：校验消息里的 camelCase 键不再透出）。
 *  未列入的键兜底「该字段」——具体端点应优先在 DTO 校验器上写中文 message。 */
const FIELD_LABEL_ZH: Record<string, string> = {
  requesterName: '需求申请人',
  requesterDepartment: '需求部门',
  procurementTitle: '采购事项名称',
  procurementCategory: '采购类别',
  procurementMethod: '采购方式',
  procurementOrganizationForm: '采购组织形式',
  budgetAmount: '预算金额',
  isAnnualBudget: '年度预算',
  hasProcurementDemand: '采购需求征集标识',
  initiationDate: '立项日期',
  projectReason: '立项事由',
  supplierRequirements: '供方要求',
  demandProject: '项目归属',
  fileName: '文件名',
  objectKey: '存储键',
  mimeType: '文件类型',
  fileSize: '文件大小',
  username: '用户名',
  password: '密码',
  displayName: '姓名',
  phone: '手机号',
  email: '邮箱',
  contactName: '联系人',
  contactPhone: '联系电话',
  contactEmail: '联系邮箱',
  name: '名称',
  title: '标题',
  content: '内容',
  type: '类型',
  status: '状态',
  code: '编码',
  id: '标识',
  projectId: '项目',
  supplierId: '供应商',
  companyId: '公司',
  userId: '用户',
  reason: '原因',
  note: '备注',
  link: '链接',
  token: '令牌',
};

/** 单条校验消息翻译："property contactName must be a string" → "联系人应为文本"
 *  （2026-10-16 文案优化：弃「参数「X」…」双层书名号模板，改自然主谓句——「内容不能为空」而非「参数「内容」不能为空」） */
function translateValidationMessage(raw: string): string {
  const m = raw.match(/^(?:property\s+)?([A-Za-z][\w.]*)\s+([\s\S]*)$/);
  const propKey = m?.[1];
  let body = (m?.[2] ?? raw).trim();
  for (const [re, zh] of VALIDATION_RULES) {
    if (re.test(body)) {
      body = body.replace(re, zh);
      break;
    }
  }
  if (!HAS_CJK.test(body)) body = '取值不合法';
  if (!propKey) return body;
  const label = FIELD_LABEL_ZH[propKey] ?? FIELD_LABEL_ZH[propKey.split('.')[0]];
  return `${label ?? '该项'}${body}`;
}

/** 把任意抛出的异常映射成对外响应四项 + 日志三件套（logCode/rawMessage/stack）。
 *  code 只在「自带业务错误码」的分支里赋值；其余异常的 code 在返回处按状态码取通用码。 */
export function describeException(exception: unknown): ExceptionDescription {
  let status = HttpStatus.INTERNAL_SERVER_ERROR;
  let message = '服务器内部错误';
  let code: string | null = null;
  // 业务错误码是否自带：自带时响应码与日志码都用它，否则按状态码取通用码。
  // Nest 内置异常带出的类名式 error 值（'Bad Request' 等）不算自带，不进响应
  let logCode: string | null = null;
  // 对接专项 Phase 2 K4：结构化附加键（加法契约）——业务异常携 itemIds/items 数组时透传进响应体
  const extra: Record<string, unknown> = {};

  if (exception instanceof HttpException) {
    status = exception.getStatus();
    const res = exception.getResponse();
    // 限流（429 ThrottlerException）此前把英文类名原样透给前端（实测用户看到
    // "ThrottlerException: Too Many Requests"高频弹错）——转中文并给出等待指引
    if (status === 429) {
      message = '操作过于频繁，请稍候片刻再试';
      code = 'TOO_MANY_REQUESTS';
      logCode = code;
    } else if (typeof res === 'string') {
      message = res;
    } else if (typeof res === 'object' && res !== null) {
      const obj = res as Record<string, unknown>;

      // Custom error format: { code: 'MACHINE_CODE', error: 'human-readable message' }
      if (typeof obj.code === 'string' && typeof obj.error === 'string') {
        code = obj.code;
        message = obj.error;
        logCode = code;
        if (Array.isArray(obj.itemIds)) extra.itemIds = obj.itemIds;
        if (Array.isArray(obj.items)) extra.items = obj.items;
        // I6 修复（SCCA 阶段1）：CA 资格/在途门禁的阻塞清单与受限动作白名单透传
        if (Array.isArray(obj.affectedItems)) extra.affectedItems = obj.affectedItems;
        if (Array.isArray(obj.allowedActions)) extra.allowedActions = obj.allowedActions;
        if (typeof obj.expectedFingerprint === 'string') extra.expectedFingerprint = obj.expectedFingerprint;
      // class-validator 校验错误数组：{ message: string[], error: 'Bad Request' }
      // 注意必须先于下方 object 分支判断 —— typeof 数组 === 'object'，
      // 否则数组被当 nested 对象吞掉，只剩 exception.message（'Bad Request Exception'）
      } else if (Array.isArray(obj.message)) {
        // 校验消息逐条翻译成中文（2026-10-10 报错禁英文：ValidationPipe 无自定义 message）
        message = (obj.message as unknown[]).map((v) => translateValidationMessage(String(v))).join('；');
        code = 'VALIDATION_ERROR';
        logCode = code;
      // NestJS nests custom objects into message: { message: { code, error }, error: 'Bad Request' }
      } else if (typeof obj.message === 'object' && obj.message !== null) {
        const nested = obj.message as Record<string, unknown>;
        if (typeof nested.code === 'string' && typeof nested.error === 'string') {
          code = nested.code;
          message = nested.error;
          logCode = code;
        } else {
          message = exception.message;
        }
      } else {
        // NestJS convention: { message: '...', error: 'ErrorName' }
        // （数组形态已在上方提前分支处理；error 的类名式英文值不进响应）
        message = (obj.message as string) || exception.message;
      }
    }
  } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    // Prisma 已知错误（如 P2025 记录不存在）→ 转为清晰中文提示，不暴露原始技术报错
    const mapped = prismaErrorToMessage(exception);
    if (mapped) {
      status = mapped.status;
      code = mapped.code;
      message = mapped.message;
    } else {
      message = '数据操作失败，请稍后重试。';
      code = exception.code;
    }
    logCode = code;
  } else if (exception instanceof Prisma.PrismaClientValidationError) {
    message = '数据参数校验失败，请检查输入后重试。';
    code = 'PRISMA_VALIDATION';
    logCode = code;
  } else if (
    exception instanceof Prisma.PrismaClientInitializationError ||
    exception instanceof Prisma.PrismaClientRustPanicError
  ) {
    status = HttpStatus.SERVICE_UNAVAILABLE;
    message = '数据库服务异常，请稍后重试或联系管理员。';
    code = 'DB_ERROR';
    logCode = code;
  } else if (exception instanceof Prisma.PrismaClientUnknownRequestError) {
    // Prisma 没归类的错误（事务里撞死锁、驱动层报错……）：消息是整段原始报错，带源码路径与行号——只进日志
    // （rawMessage 留着），对外给通用句。不能落到下面按「有没有汉字」判的那一道：路径里有汉字（本机工作区在
    // 「桌面」下）就整段放行了（2026-12-16 遗留小项）。不带业务码，响应码照旧按状态码取
    message = '数据操作失败，请稍后重试。';
  } else if (exception instanceof Error) {
    // http-errors 形态（body-parser 413 等）：按异常自带状态码响应，别一律裸 500
    const st = numStatusOf(exception);
    if (st) status = st;
    message = exception.message;
  }

  // ── 英文兜底闸（2026-10-10 用户裁定：报错信息不允许出现英文）──
  // 含中文的业务消息原样透传；框架默认英文串按映射翻译；
  // 其余无中文消息（英文抛出点/技术串/哨兵码）按状态码给中文——原文已记进 rawMessage
  if (!HAS_CJK.test(message)) {
    message = FRAMEWORK_DEFAULT_ZH[message.trim()] ?? statusFallbackZh(status);
  }

  // 没自带业务码的异常：响应码与日志码都按状态码取通用码
  const finalCode = logCode ?? statusDefaultCode(status);

  return {
    status,
    code: finalCode,
    message,
    extra,
    logCode: finalCode,
    rawMessage:
      exception instanceof HttpException
        ? null
        : exception instanceof Error
          ? exception.message
          : String(exception),
    stack: exception instanceof Error ? exception.stack : undefined,
  };
}

/**
 * 日志用单行描述：`[日志码] 中文原因`；5xx 且有原文时追加 ` | 原始: …`——对外已中文化，
 * 原始英文串只在这里露头。结果截到 1024 字（2026-11-26 日志完善定值）：超长消息不拖垮单行日志。
 */
export function formatErrorForLog(d: ExceptionDescription): string {
  let line = `[${d.logCode}] ${d.message}`;
  if (d.status >= 500 && d.rawMessage) line += ` | 原始: ${d.rawMessage}`;
  return line.length > 1024 ? line.slice(0, 1024) : line;
}

/** 调用方自己给的兜底含英文时用它（结果一定是中文） */
const NEUTRAL_REASON = '操作未完成，请稍后重试';

/**
 * 会被用户看到的「失败原因」。HTTP 错误响应之外还有两类出口会把异常消息送到用户眼前：
 * 发布成功的响应里附带的警示（200 响应）、落库后上页面的失败原因字段——出口闸只管 HTTP
 * 错误响应，管不到它们，所以写这两类字段之前先过这里（2026-11-30 报错直出用户检查清单 漏点 9、10）。
 * - HttpException：业务消息，或出口同款中文兜底（与错误响应里的 error 一致）；
 * - 其他异常：消息本身含中文的视为已本地化，原样保留（自己抛的 Error 常带中文业务提示）；
 *   英文技术串、空消息换成调用方的 fallback。
 * fallback 传空串表示「没有可带的原因」：此时返回空串，由调用方省掉「（原因）」这一段
 * （HttpException 仍回出口中文，不会是空串）。调用方给的兜底自己含英文时换成一句中性的中文。
 * 原始报错不从这里返回——需要留排查线索的由调用方记日志。
 * 已知边界：中文里夹着原始英文串的消息（「中文前缀: fetch failed」）会原样保留，这类要在抛出点改。
 */
export function userFacingReason(exception: unknown, fallback: string): string {
  const safeFallback = fallback === '' || HAS_CJK.test(fallback) ? fallback : NEUTRAL_REASON;
  if (exception instanceof HttpException) return describeException(exception).message;
  // Prisma 没归类的错误同理：原始报错不进 200 响应、不落库——它的消息带源码路径，路径里有汉字就会被当成「已本地化」
  if (exception instanceof Prisma.PrismaClientUnknownRequestError) return safeFallback;
  const own = exception instanceof Error ? exception.message : typeof exception === 'string' ? exception : '';
  const text = own.trim();
  return text && HAS_CJK.test(text) ? text : safeFallback;
}
