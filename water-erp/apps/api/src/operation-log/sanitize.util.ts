import { piiMaskingEnabled } from '../logging/pii-switch';

/** 凭证类字段 —— 值整体替换为 ***（绝不入库明文），不服从明文开关 */
const CREDENTIAL_KEYS = [
  'password', 'pwd', 'token', 'secret', 'apikey', 'api_key', 'authorization',
  'kmssecret', 'kms', 'privatekey', 'captcha', 'verificationcode', 'smscode',
];

/** 个人信息类字段 —— 部分掩码（保留可识别性），只在明文开关打开时处理 */
const PHONE_KEYS = ['phone', 'mobile', 'telephone'];
const IDCARD_KEYS = ['idcard', 'idnumber'];
const BANK_KEYS = ['bankcard', 'cardno', 'bankaccount', 'accountno']; // accountNo：注册 2.0 银行账号键名

const includesAny = (key: string, words: string[]): boolean => {
  const k = key.toLowerCase();
  return words.some((w) => k.includes(w));
};

function maskPhone(value: unknown): string {
  const d = String(value).replace(/\D/g, '');
  if (d.length < 7) return '***';
  return `${d.slice(0, 3)}****${d.slice(-4)}`;
}

function maskIdCard(value: unknown): string {
  const s = String(value);
  if (s.length < 10) return '***';
  return `${s.slice(0, 6)}${'*'.repeat(Math.max(s.length - 10, 4))}${s.slice(-4)}`;
}

function maskBank(value: unknown): string {
  const d = String(value).replace(/\D/g, '');
  if (d.length < 8) return '***';
  return `${d.slice(0, 4)}****${d.slice(-4)}`;
}

/** 邮箱键（PII，等保+密评 2026-10 补） */
const EMAIL_KEYS = ['email'];

function maskEmailValue(value: unknown): string {
  const s = String(value);
  const at = s.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${s.slice(0, 1)}***${s.slice(at)}`;
}

/** 脱敏选项：显式 maskPii 优先；未写时读环境变量（LOG_PII_MASK==='true'） */
export interface SanitizeOptions {
  maskPii?: boolean;
  /** 按路由登记的凭证键（全等匹配、不分大小写），命中即 ***，不服从明文开关 */
  extraCredentialKeys?: Set<string>;
}

/** 按字段名对单个值脱敏（不递归；嵌套由 sanitizeObject 处理） */
export function sanitizeValue(key: string, value: unknown, opts?: SanitizeOptions): unknown {
  if (value === null || value === undefined) return value;
  if (includesAny(key, CREDENTIAL_KEYS) || opts?.extraCredentialKeys?.has(key.toLowerCase())) return '***';
  const maskPii = opts?.maskPii ?? piiMaskingEnabled();
  if (maskPii && includesAny(key, PHONE_KEYS)) return maskPhone(value);
  if (maskPii && includesAny(key, IDCARD_KEYS)) return maskIdCard(value);
  if (maskPii && includesAny(key, BANK_KEYS)) return maskBank(value);
  if (maskPii && includesAny(key, EMAIL_KEYS)) return maskEmailValue(value);
  if (typeof value === 'object') return sanitizeObject(value, opts);
  return value;
}

/** 递归脱敏对象/数组 */
export function sanitizeObject(input: unknown, opts?: SanitizeOptions): unknown {
  if (Array.isArray(input)) return input.map((v) => (typeof v === 'object' && v !== null ? sanitizeObject(v, opts) : v));
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k] = sanitizeValue(k, v, opts);
    return out;
  }
  return input;
}

export function truncateString(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…[截断]` : s;
}

/** Decode a query key/value, tolerating malformed %-encoding */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Mask credential-keyed query params before logging: `?token=xyz` → `?token=***`.
 * Only PARAM KEYS matching CREDENTIAL_KEYS (or extraCredentialKeys) are masked (by key,
 * consistent with body sanitization). Non-credential params (keyword, page, filters...)
 * are preserved for audit value. Then truncate to maxLen.
 */
export function sanitizeQueryString(query: string, maxLen = 2048, extraCredentialKeys?: Set<string>): string {
  const masked = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const key = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      const decodedKey = safeDecode(key).toLowerCase();
      const isCredential =
        CREDENTIAL_KEYS.some((w) => decodedKey.includes(w)) || (extraCredentialKeys?.has(decodedKey) ?? false);
      return isCredential ? `${key}=***` : `${key}=${val}`;
    })
    .join('&');
  return truncateString(masked, maxLen);
}

/**
 * 脱敏请求体并截断：先递归脱敏 → JSON.stringify → 超 maxBytes 则存 { _truncated, preview }。
 * 不可序列化（循环引用等）返回 null。
 */
export function sanitizeBody(body: unknown, maxBytes = 4096, opts?: SanitizeOptions): unknown {
  if (body === null || body === undefined) return null;
  let sanitized: unknown;
  let serialized: string;
  try {
    sanitized = sanitizeObject(body, opts);
    serialized = JSON.stringify(sanitized);
  } catch {
    return null;
  }
  if (serialized.length <= maxBytes) return sanitized;
  return { _truncated: true, preview: serialized.slice(0, maxBytes) };
}

/** 截断体形态（sanitizeBody 超限产物）：{ _truncated: true, preview: string } */
function truncatedPreviewOf(body: unknown): string | null {
  if (body && typeof body === 'object' && (body as { _truncated?: unknown })._truncated === true) {
    const preview = (body as { preview?: unknown }).preview;
    if (typeof preview === 'string') return preview;
  }
  return null;
}

/**
 * 日志体预览文本：普通体 JSON.stringify 后截断；截断体只对既有预览文本截断（不再序列化一遍）；
 * 空体/不可序列化返回 null。
 */
export function bodyPreview(body: unknown, max = 300): string | null {
  if (body === null || body === undefined) return null;
  const preview = truncatedPreviewOf(body);
  if (preview !== null) return truncateString(preview, max);
  try {
    return truncateString(JSON.stringify(body), max);
  } catch {
    return null;
  }
}

/**
 * 预览文本里的键值对：字符串值（结尾被截断、缺收尾引号的也算一对），
 * 以及数字/true/false/null 形态的值——后者的凭证键也要盖（存量库里就有明文数字 code）。
 */
const PREVIEW_PAIR_RE = /"([^"\\]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)("|$)|(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(true|false|null))/g;

/** 对截断体预览文本按键值对打码：键命中个人信息或凭证的，值替换成同类掩码 */
function maskPreviewPairs(preview: string, extraCredentialKeys?: Set<string>): string {
  let out = '';
  let last = 0;
  PREVIEW_PAIR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PREVIEW_PAIR_RE.exec(preview)) !== null) {
    const key = m[1];
    const isCredential = includesAny(key, CREDENTIAL_KEYS) || (extraCredentialKeys?.has(key.toLowerCase()) ?? false);
    const stringValue = m[2];
    out += preview.slice(last, m.index);
    if (stringValue !== undefined) {
      const closed = m[3] === '"';
      out += `"${key}":"`;
      if (isCredential) out += '***';
      else if (includesAny(key, PHONE_KEYS)) out += maskPhone(stringValue);
      else if (includesAny(key, IDCARD_KEYS)) out += maskIdCard(stringValue);
      else if (includesAny(key, BANK_KEYS)) out += maskBank(stringValue);
      else if (includesAny(key, EMAIL_KEYS)) out += maskEmailValue(stringValue);
      else out += stringValue;
      if (closed) out += '"';
    } else if (isCredential) {
      // 数字/布尔/null 形态的凭证值（验证码/口令恒为 *** 是绝对规则）：整体换成 "***"，仍是合法 JSON 片段
      out += `"${key}":"***"`;
    } else {
      out += m[0];
    }
    last = m.index + m[0].length;
  }
  out += preview.slice(last);
  return out;
}

/**
 * 读端重新打码（给非 admin 读者）：恒打码、不看明文开关。
 * 普通体整体过 sanitizeObject；截断体只对预览文本按键值对打码（值被截在一半也盖得住）。
 * 四个掩码函数对已掩码值再算一次结果不变，故对旧数据重复调用是幂等的。
 */
export function maskPiiForReader(body: unknown, extraCredentialKeys?: Set<string>): unknown {
  if (body === null || body === undefined) return body;
  const preview = truncatedPreviewOf(body);
  if (preview !== null) {
    return { ...(body as Record<string, unknown>), preview: maskPreviewPairs(preview, extraCredentialKeys) };
  }
  return sanitizeObject(body, { maskPii: true, extraCredentialKeys });
}
