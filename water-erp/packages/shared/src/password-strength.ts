/**
 * 口令强度统一策略（CTS-EBS01 4.8 → 2026-12-04 用户裁定升级）：
 * ≥8 位，且包含大写字母、小写字母、数字、特殊字符中的至少 3 种；
 * 界面实时显示强度（弱/中/强），「中」及以上方可使用。
 * 存量账户不受影响——登录不校验强度，仅新设口令（注册/临时注册/管理端注册/改密/重置）受约束。
 * 后端 DTO 闸用 PASSWORD_PATTERN（@Matches），界面强度条用 passwordLevel——两者判定一致（__tests__ 有互证用例）。
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MIN_CHAR_TYPES = 3;

/** 特殊字符＝字母数字与空白以外（空格、换行等不计入特殊字符一类） */
const CHAR_TYPE_TESTS: Array<(pw: string) => boolean> = [
  (pw) => /[a-z]/.test(pw),
  (pw) => /[A-Z]/.test(pw),
  (pw) => /\d/.test(pw),
  (pw) => /[^A-Za-z0-9\s]/.test(pw),
];

export function passwordCharTypeCount(pw: string): number {
  return CHAR_TYPE_TESTS.reduce((n, hit) => (hit(pw) ? n + 1 : n), 0);
}

export type PasswordLevel = 'weak' | 'medium' | 'strong';

/** 界面强度档标签（门槛＝「中」及以上可用） */
export const PASSWORD_LEVEL_LABEL: Record<PasswordLevel, string> = { weak: '弱', medium: '中', strong: '强' };

/** 档位由低到高（下标即强度条应点亮的段数） */
export const PASSWORD_LEVEL_ORDER: PasswordLevel[] = ['weak', 'medium', 'strong'];

export function passwordLevel(pw: string): PasswordLevel {
  const types = passwordCharTypeCount(pw);
  if (pw.length < PASSWORD_MIN_LENGTH || types < PASSWORD_MIN_CHAR_TYPES) return 'weak';
  // 达标即「中」；4 类或 12 位以上升「强」
  if (types === 4 || pw.length >= 12) return 'strong';
  return 'medium';
}

/** 「中」及以上＝可用（注册/改密的唯一强度闸） */
export function isPasswordAcceptable(pw: string): boolean {
  return passwordLevel(pw) !== 'weak';
}

export const PASSWORD_POLICY_MESSAGE = '密码须至少 8 位，且包含大写字母、小写字母、数字、特殊字符中的至少 3 种';

/** DTO @Matches 用正则（≥8 位且 4 类中至少 3 类；与 passwordLevel 判定一致，见 __tests__ 互证用例） */
export const PASSWORD_PATTERN = new RegExp(
  [
    '^(?:',
    '(?=[\\s\\S]*[a-z])(?=[\\s\\S]*[A-Z])(?=[\\s\\S]*\\d)',
    '|(?=[\\s\\S]*[a-z])(?=[\\s\\S]*[A-Z])(?=[\\s\\S]*[^A-Za-z0-9\\s])',
    '|(?=[\\s\\S]*[a-z])(?=[\\s\\S]*\\d)(?=[\\s\\S]*[^A-Za-z0-9\\s])',
    '|(?=[\\s\\S]*[A-Z])(?=[\\s\\S]*\\d)(?=[\\s\\S]*[^A-Za-z0-9\\s])',
    ')[\\s\\S]{8,}$',
  ].join(''),
);
