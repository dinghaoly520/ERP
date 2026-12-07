/**
 * 异常文案巡检（2026-11-30 报错直出用户检查清单 漏点 11）：出口闸是「含中文即透传」，
 * 中文里夹着的内部枚举名会原样到用户眼前（「非法招标阶段流转：ARCHIVED -> OPENING」）。
 * 这里从源头拦：异常文案里不得出现投标阶段的枚举名——要提阶段就写中文（已归档、评标中…）。
 *
 * 扫描口径与 scripts 无关，直接读源码：`new XException('…' | { error: '…', … })` 里的字符串。
 * 确属写给开发者的接口约定文案（例如「roomType 须为 PUBLIC 或 PRIVATE」用的是别的枚举，不会命中）
 * 不在此列；真有例外写进 ALLOW，并写明原因。
 */
import * as fs from 'fs';
import * as path from 'path';
import { stripComments } from '../../../test/helpers/strip-comments';

const SRC_ROOT = path.resolve(__dirname, '../..');
/** 投标阶段枚举名（packages/shared types.ts 的 BidStage） */
const STAGE_ENUM = /\b(DOWNLOAD|SUBMIT|OPENING|EVALUATING|ARCHIVED|ABORTED)\b/;
/** 允许出现的文件与理由 */
const ALLOW: Record<string, string> = {
  // LlmService 的技术消息全英文（DeepSeek LLM not configured / timed out / network error），
  // 出口闸按「无中文」换成通用兜底，不会到用户眼前；原始串只进日志，且被 llm.service.spec
  // 按英文片段断言。含中文的两条（空内容、截断）已改掉。
  'local-ai/llm.service.ts': '技术消息全英文、被出口闸替换；spec 按英文片段断言',
};

/** 从开引号读到对应的闭引号（模板串允许嵌套 ${…}）；返回串内文本，读不到返回 null */
function readString(src: string, open: number): string | null {
  const quote = src[open];
  let depth = 0;
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (quote === '`') {
      if (c === '$' && src[i + 1] === '{') { depth++; i++; continue; }
      if (depth > 0) {
        if (c === '{') depth++;
        else if (c === '}') depth--;
        continue;
      }
      if (c === '`') return src.slice(open + 1, i);
      continue;
    }
    if (c === quote) return src.slice(open + 1, i);
  }
  return null;
}

function* walk(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) yield full;
  }
}

/** 去注释的结果按源码文本记一份：下面两条巡检扫的是同一批文件，不必各解析一遍 */
const STRIPPED = new Map<string, string>();

/** 取出一段源码里所有异常文案：Exception('…') 的首个字符串参数，以及 Exception({ error|message: '…' }) 的值 */
function exceptionMessages(src: string): string[] {
  let clean = STRIPPED.get(src);
  if (clean === undefined) {
    clean = stripComments(src);
    STRIPPED.set(src, clean);
  }
  const out: string[] = [];
  for (const m of clean.matchAll(/\b[A-Z]\w*(?:Exception|Error)\s*\(/g)) {
    let i = m.index! + m[0].length;
    while (clean[i] === ' ' || clean[i] === '\n' || clean[i] === '\t' || clean[i] === '\r') i++;
    const isOpenBrace = clean[i] === '{';
    if (isOpenBrace) {
      const km = /^(?:\s|[\w$]+:|,)*?\b(?:error|message)\s*:\s*/.exec(clean.slice(i + 1, i + 400));
      if (!km) continue;
      i = i + 1 + km[0].length;
    }
    while (clean[i] === ' ' || clean[i] === '\n' || clean[i] === '\t' || clean[i] === '\r') i++;
    if (!clean[i] || !'\'"`'.includes(clean[i])) continue;
    const text = readString(clean, i);
    if (text !== null) out.push(text);
  }
  return out;
}

describe('异常文案巡检——不得出现投标阶段枚举名', () => {
  it('提取异常文案时先去注释：跳过参数内与对象键前的注释，不把被注释掉的异常算进来', () => {
    const sample = [
      "// throw new BadRequestException('旧代码 DOWNLOAD')",
      "/* new ConflictException({ error: '旧代码 OPENING' }) */",
      "throw new BadRequestException(/* 说明 */ '直接参数');",
      "throw new ConflictException({ /* 字段说明 */ error: '对象参数' });",
      "throw new ForbiddenException({ // 行尾说明\n  message: '对象 message' });",
    ].join('\n');
    expect(exceptionMessages(sample)).toEqual(['直接参数', '对象参数', '对象 message']);
  });

  it('apps/api/src 里没有把 DOWNLOAD/SUBMIT/OPENING/EVALUATING/ARCHIVED/ABORTED 写进异常文案', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (ALLOW[rel]) continue;
      const src = fs.readFileSync(file, 'utf8');
      for (const text of exceptionMessages(src)) {
        // 占位符 ${…} 里是什么值由运行期决定，不在这里判断；只看写死在文案里的
        const hit = STAGE_ENUM.exec(text.replace(/\$\{[^}]*\}/g, ''));
        if (hit) offenders.push(`${rel}（${hit[1]}）：${text.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * 2026-11-30 第三批（报错直出用户检查清单 5.4 第 2 条）：把此前「刻意保留」的三类文案按可达性重审，
 * 用户从页面走得到的消息里的内部说法一律去掉。以下是这次从用户可见消息里清掉的词——防回归。
 * 确属写给开发者的接口约定文案（参数名、错误码）不在此列，真有例外写进 ALLOW 并写明原因。
 */
const INTERNAL_COPY = [
  { re: /\bSCCA\b/, why: '证书通道内部代号——供应商可见的消息里改说「CA 证书 / U盾」' },
  { re: /dual-v2/, why: '双信封内部轨代号——说「投标文件数据格式不对」即可' },
  { re: /\bDEK\b/, why: '信封加密内部术语——说「缺少密钥信息」' },
  { re: /\b(keystore|bootstrap)\b/, why: '部署细节——现场可见的消息里说「证书私钥未就绪」' },
  { re: /payloadHash/, why: '推送内部字段——说「数据指纹」' },
  { re: /携带 preview/, why: '推送内部字段——说「请先预览」' },
  { re: /\bFileAsset\b/, why: '数据表内部名——说「文件记录」' },
  { re: /objectKey/, why: '存储内部字段——说「只能引用项目阶段附件里的文件」' },
  { re: /scope=/, why: '归档接口参数——说「完整归档 / 开标归档」' },
  { re: /host 面/, why: '角色内部叫法——说「主持人视图」' },
  { re: /backfill-gb-codes/, why: '脚本路径——说「联系管理员补录」' },
  { re: /platform-push\/export/, why: '接口路径——说「离线导出」' },
  { re: /\bPhase\b/, why: '联调阶段内部叫法——说「省平台接口尚未启用」' },
  { re: /dump 导出/, why: '开发命令——说「名单数据文件不存在」' },
  { re: /（id：/, why: '记录编号不该进文案——编号留日志' },
  { re: /\bLibreOffice\b/, why: '转换组件产品名——说「文档转换服务」' },
  { re: /DeepSeek/, why: '模型厂商名——说「AI 服务」' },
  { re: /API Key/, why: '配置项名称——说「认证失败」' },
  { re: /\.env\b/, why: '配置文件名——说「未配置」' },
  { re: /SUNSHINE_PUSH_/, why: '环境变量名——说「未配置」' },
  { re: /plaintextSha256/, why: '校验字段内部名——说「完整性校验值格式不对」' },
  { re: /gbProcureCode/, why: '字段内部名——说「国标采购编码」' },
  { re: /category=bid_document/, why: '类目内部名——说「本项目已上传的加密件」' },
];

describe('异常文案巡检——用户可见消息里的内部说法（第三批清掉的词）', () => {
  it('apps/api/src 的异常文案里不再出现这批内部说法', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (ALLOW[rel]) continue;
      const src = fs.readFileSync(file, 'utf8');
      for (const text of exceptionMessages(src)) {
        const bare = text.replace(/\$\{[^}]*\}/g, '');
        for (const { re, why } of INTERNAL_COPY) {
          if (re.test(bare)) offenders.push(`${rel}（${why}）：${text.replace(/\s+/g, ' ').slice(0, 90)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
