/**
 * 提交标书页「现在能不能投、不能投该怎么办」——判定与文案（2026-12-02，本地票 136k）。
 *
 * 平台已全面开放加密投递，提交页只看一件事：有没有绑定 CA 证书。不能投的情形各配各的话，
 * 回答看页面的供应商想问的两个问题——为什么不能投、接下来做什么。
 * 判定是纯函数（`judgeSubmitReadiness`），页面只负责取接口、把结果转成提示（`submitBlockFor`）。
 * 开标大厅的「开标期补传」入口用的是同一个判定——证书过期、平台暂时收不了、信息取不到、取不到供应商身份时按钮置灰、把原因说出来（`reuploadBlockFor`）；
 * 四句话都与提交页同一句：证书过期、信息取不到两句只把「投递」换成「补传」，取不到供应商身份那句取提交页的标题，
 * 平台暂时收不了那句大厅多「刷新页面」一步（见 `platformNotReadyBody`）。
 */
import dayjs from 'dayjs';
import { bidDocumentLabel } from '@water-erp/shared';
import { getActiveCaBinding, getSigningCertFingerprint, isSigningCertExpired } from './ca-binding';

/** 就绪：投递要用的四样东西 */
export interface SccaSubmitContext {
  supplierId: string;
  signingBindingId: string;
  signingCertFingerprint: string;
  adminCert: { adminCertId: string; publicKey: string };
}

/** 不能投的五种情形 */
export type SubmitBlockKind = 'need-bind' | 'cert-expired' | 'identity-missing' | 'platform-not-ready' | 'load-failed';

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
  /** 判证书过没过期用的时间（毫秒）。页面传服务器时间；不传按本机当前时间 */
  nowMs?: number;
}

/** 页面上那条提示：标题必有；正文按情形给；去「证书与U盾」页的按钮出不出、叫什么，也按情形给 */
export interface SubmitBlock {
  title: string;
  body?: string;
  /** 提示条上那个去「证书与U盾」页的按钮叫什么；没有就没有按钮 */
  goToUkey?: string;
}

/** 菜单上那一页的名字——提示里要点名页面时用它，别另写 */
export const UKEY_PAGE_NAME = '证书与U盾';

/** 「证书已过期」这句话的两半：为什么不能用、接下来怎么做。提交页和开标大厅的补传入口共用——两处说的是同一件事（2026-12-02 用户裁定） */
const CERT_EXPIRED_WHY = '投递文件需要用贵司 U盾 里的证书签名，这张证书已经过了有效期';
const CERT_EXPIRED_FIX = `请换发新证书，再到「${UKEY_PAGE_NAME}」页重新绑定`;

/**
 * 「平台暂时无法接收」这句话的正文：找谁、恢复以后做什么。提交页和开标大厅的补传入口共用，只差一个动词和恢复以后的那一步。
 *
 * 写法（2026-12-03 用户两次裁定）：先是大厅那句「去掉第一句并优化精简」，接着「提交页那句也改」——两处都不带「不是贵司证书的问题」
 * （标题已经在说平台的事），也不说「及时」、不重复「平台」。
 * `afterRecovery`：恢复以后还要做的那一步，不传就是等着即可。「刷新页面」只在大厅说（第五批用户裁定「只加在大厅那一句上」）：
 * 提交页是表单，刷新会丢没保存的内容。大厅页进页面时判一次，平台恢复以后要刷新页面才重新判、「开标期补传」才会亮；
 * 卡片右上角的「刷新」也会重新判（同日第七批裁定）——按钮也叫「刷新」，这句话两种做法都说得通。
 */
const platformNotReadyBody = (verb: string, afterRecovery = '') => `请联系平台管理员，恢复后${afterRecovery}即可${verb}。`;

export const SUBMIT_BLOCK_COPY: Record<SubmitBlockKind, SubmitBlock> = {
  'need-bind': {
    title: '尚未绑定 CA 证书，暂时无法投递',
    body: `投递文件需要用贵司 U盾 里的证书加密、签名，请先到「${UKEY_PAGE_NAME}」页把证书绑定到贵司账号，再回到本页投递；在此之前可以先填写内容并保存草稿。`,
    goToUkey: '前往绑定',
  },
  'cert-expired': {
    title: '绑定的证书已过期，暂时无法投递',
    body: `${CERT_EXPIRED_WHY}。${CERT_EXPIRED_FIX}；在此之前可以先填写内容并保存草稿。`,
    // 人已经绑过：按钮不能还叫「前往绑定」
    goToUkey: '前往重新绑定',
  },
  // 「加载失败」与外壳提示条（「供应商身份信息加载失败，部分入口暂时隐藏。」）和各页面的「数据加载失败」是同一个词
  // （2026-12-03 第八批；原写「获取失败」，同一屏同一个故障两个说法）
  'identity-missing': {
    title: '供应商身份信息加载失败，请刷新重试',
  },
  'platform-not-ready': {
    title: '平台暂时无法接收投递文件',
    body: platformNotReadyBody('投递'),
  },
  'load-failed': {
    title: '无法获取投递所需的信息，请刷新重试',
  },
};

/**
 * 判定顺序：绑定 → 证书有没有过期 → 供应商身份 → 平台加密证书。
 * 没绑证书、证书过期都排在前头——这是供应商自己能解决的事，先让他看到。
 */
export function judgeSubmitReadiness({ caps, status, adminCert, nowMs }: SubmitReadinessInput): SubmitReadiness {
  const binding = getActiveCaBinding(caps);
  const fingerprint = getSigningCertFingerprint(binding);
  if (!binding || !fingerprint) return { kind: 'need-bind' };
  // 绑定还在生效不等于证书还能用：过期了接口会在传完文件后才拒，这里先说出来
  if (isSigningCertExpired(binding, nowMs ?? Date.now())) return { kind: 'cert-expired' };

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
 * 开标大厅「开标期补传」遇到证书过期时说的话：与提交页同一句——只把「提交标书」换成「补传标书」。
 * 大厅页没有表单可填，所以不带「可以先填写内容并保存草稿」那半句。
 */
export const REUPLOAD_CERT_EXPIRED_COPY: SubmitBlock = {
  title: '绑定的证书已过期，暂时无法补传',
  body: `${CERT_EXPIRED_WHY}。${CERT_EXPIRED_FIX}。`,
  goToUkey: '前往重新绑定',
};

/**
 * 平台暂时收不了投递文件：证书有效而平台没有在用的加密证书。这里没有证书的事可做，所以没有去证书页的按钮。
 * 标题与提交页同一句（只把「投递文件」换成「补传的投递文件」）；正文是同一句话，只多「刷新页面」这一步——两处的写法见 `platformNotReadyBody`。
 */
export const REUPLOAD_PLATFORM_NOT_READY_COPY: SubmitBlock = {
  title: '平台暂时无法接收补传的投递文件',
  body: platformNotReadyBody('补传', '刷新页面'),
};

/** 补传要用的信息取不到（断网、服务异常）：与提交页同一句，只把「投递」换成「补传」 */
export const REUPLOAD_LOAD_FAILED_COPY: SubmitBlock = {
  title: SUBMIT_BLOCK_COPY['load-failed'].title.replace('投递', '补传'),
};

/**
 * 取不到供应商身份（身份接口读取失败，或者返回里没有编号）：用提交页「取不到身份」那一条的标题，一个字不差。
 * 提交页原先只在身份接口回 200 而没有编号时才走到那一条——读取失败时它落进页面自己的兜底分支、说「无法获取投递所需的信息」
 * （2026-12-03 走查实录）；现在提交页也把那一次读取接住交给判定，两页在两种情形下说的都是这一句（同日用户裁定「提交页在身份读取失败时说的统一」）。
 * 这句话里没有「投递」要换成「补传」，除了刷新也没有别的做法可写，所以只有标题。
 */
const REUPLOAD_IDENTITY_MISSING_COPY: SubmitBlock = { title: SUBMIT_BLOCK_COPY['identity-missing'].title };

/**
 * 开标大厅的补传入口里，要把原因说出来的情形——按钮置灰、原因常驻：
 * - 证书已过期（2026-12-02 用户裁定；此前整张不出，供应商看不到补传入口、也不知道为什么）——与提交页同一句；
 * - 平台暂时收不了、补传要用的信息取不到（2026-12-03 用户提出；此前不出入口，只弹一条接口原话）——都与提交页同一句，
 *   「平台暂时收不了」大厅多「刷新页面」一步（见上）；
 * - 取不到供应商身份（2026-12-03 用户裁定；此前不出入口）——这一句取提交页那一条的标题，提交页自己何时说这句见上面。
 * 没绑证书照旧不出这个入口。就绪时没有提示。
 */
const REUPLOAD_BLOCK_COPY: Partial<Record<SubmitBlockKind, SubmitBlock>> = {
  'cert-expired': REUPLOAD_CERT_EXPIRED_COPY,
  'platform-not-ready': REUPLOAD_PLATFORM_NOT_READY_COPY,
  'load-failed': REUPLOAD_LOAD_FAILED_COPY,
  'identity-missing': REUPLOAD_IDENTITY_MISSING_COPY,
};

export function reuploadBlockFor(readiness: SubmitReadiness): SubmitBlock | null {
  return readiness.kind === 'ready' ? null : (REUPLOAD_BLOCK_COPY[readiness.kind] ?? null);
}

/**
 * 已通过审核的供应商为什么不能投：过了截止时间就说截止时间，其余情形说不在投标阶段。
 * 时间格式与同页上方「投标截止：…」提醒一致（浏览器本地时区）。
 */
export function cannotSubmitTitle(project: unknown, nowMs: number): string {
  const proj = project as { deadline?: unknown; procurementMethod?: string | null } | null | undefined;
  const doc = bidDocumentLabel(proj?.procurementMethod);
  const deadlineRaw = proj?.deadline;
  const deadline = typeof deadlineRaw === 'string' ? new Date(deadlineRaw).getTime() : Number.NaN;
  if (!Number.isNaN(deadline) && deadline <= nowMs) {
    return `投标截止时间已过（${dayjs(deadline).format('YYYY年MM月DD日 HH:mm')}），不能再投递${doc}`;
  }
  return `该项目当前不在投标阶段，不能投递${doc}`;
}
