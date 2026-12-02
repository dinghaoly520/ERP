/**
 * 提交标书页「现在能不能投、不能投该怎么办」——判定与文案（2026-12-02，本地票 136k）。
 *
 * 平台已全面开放加密投递，提交页只看一件事：有没有绑定 CA 证书。不能投的情形各配各的话，
 * 回答看页面的供应商想问的两个问题——为什么不能投、接下来做什么。
 * 判定是纯函数（`judgeSubmitReadiness`），页面只负责取接口、把结果转成提示（`submitBlockFor`）。
 */
import dayjs from 'dayjs';
import { getActiveCaBinding, getSigningCertFingerprint } from './ca-binding';

/** 就绪：投递要用的四样东西 */
export interface SccaSubmitContext {
  supplierId: string;
  signingBindingId: string;
  signingCertFingerprint: string;
  adminCert: { adminCertId: string; publicKey: string };
}

/** 不能投的四种情形 */
export type SubmitBlockKind = 'need-bind' | 'identity-missing' | 'platform-not-ready' | 'load-failed';

export type SubmitReadiness =
  | { kind: 'ready'; ctx: SccaSubmitContext }
  | { kind: SubmitBlockKind };

export interface SubmitReadinessInput {
  /** 能力接口的返回（GET /api/ca/capabilities） */
  caps: unknown;
  /** 供应商身份（GET /api/supplier-portal/status） */
  status: unknown;
  /** 平台加密证书（GET /api/supplier-portal/admin-cert）：成功是证书对象，失败是带 code 的接口错误 */
  adminCert: unknown;
}

/** 页面上那条提示：标题必有；正文与「前往绑定」按钮按情形给 */
export interface SubmitBlock {
  title: string;
  body?: string;
  needBind?: boolean;
}

/** 菜单上那一页的名字——提示里要点名页面时用它，别另写 */
export const UKEY_PAGE_NAME = '证书与U盾';

export const SUBMIT_BLOCK_COPY: Record<SubmitBlockKind, SubmitBlock> = {
  'need-bind': {
    title: '尚未绑定 CA 证书，暂时无法提交标书',
    body: `标书需要用贵司 U盾 里的证书加密、签名，请先到「${UKEY_PAGE_NAME}」页把证书绑定到贵司账号，再回到本页投递；在此之前可以先填写内容并保存草稿。`,
    needBind: true,
  },
  'identity-missing': {
    title: '供应商身份信息获取失败，请刷新重试',
  },
  'platform-not-ready': {
    title: '平台暂时无法接收加密标书',
    body: '请联系平台管理员，无需重复尝试。',
  },
  'load-failed': {
    title: '无法获取投递所需的信息，请刷新重试',
  },
};

/**
 * 判定顺序：绑定 → 供应商身份 → 平台加密证书。
 * 没绑证书排最前——这是供应商自己能解决的事，先让他看到。
 */
export function judgeSubmitReadiness({ caps, status, adminCert }: SubmitReadinessInput): SubmitReadiness {
  const binding = getActiveCaBinding(caps);
  const fingerprint = getSigningCertFingerprint(binding);
  if (!binding || !fingerprint) return { kind: 'need-bind' };

  const supplierId = (status as { id?: unknown } | null | undefined)?.id;
  if (typeof supplierId !== 'string' || !supplierId) return { kind: 'identity-missing' };

  const cert = adminCert as { adminCertId?: unknown; publicKey?: unknown; code?: unknown } | null | undefined;
  if (typeof cert?.adminCertId !== 'string' || typeof cert.publicKey !== 'string') {
    // 平台没有在用的加密证书（ADMIN_CERT_MISSING）不是刷新能解决的，单独一种
    return { kind: cert?.code === 'ADMIN_CERT_MISSING' ? 'platform-not-ready' : 'load-failed' };
  }

  return {
    kind: 'ready',
    ctx: {
      supplierId,
      signingBindingId: binding.id ?? '',
      signingCertFingerprint: fingerprint,
      adminCert: { adminCertId: cert.adminCertId, publicKey: cert.publicKey },
    },
  };
}

/** 就绪时没有提示；其余情形取对应的那一条 */
export function submitBlockFor(readiness: SubmitReadiness): SubmitBlock | null {
  return readiness.kind === 'ready' ? null : SUBMIT_BLOCK_COPY[readiness.kind];
}

/**
 * 已通过审核的供应商为什么不能投：过了截止时间就说截止时间，其余情形说不在投标阶段。
 * 时间格式与同页上方「投标截止：…」提醒一致（浏览器本地时区）。
 */
export function cannotSubmitTitle(project: unknown, nowMs: number): string {
  const deadlineRaw = (project as { deadline?: unknown } | null | undefined)?.deadline;
  const deadline = typeof deadlineRaw === 'string' ? new Date(deadlineRaw).getTime() : Number.NaN;
  if (!Number.isNaN(deadline) && deadline <= nowMs) {
    return `投标截止时间已过（${dayjs(deadline).format('YYYY年MM月DD日 HH:mm')}），不能再提交标书`;
  }
  return '该项目当前不在投标阶段，不能提交标书';
}
