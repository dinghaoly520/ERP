import { ApiError, toApiError } from "@water-erp/client";
import {
  rememberWebSession,
  saveLoginPrefill,
  clearLoginPrefill,
  clearWebToken,
  getWebToken,
} from "@/lib/session-store";

export function normalizeApiBaseUrl(value?: string | null) {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "/api";
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://")
  ) {
    return trimmed.replace(/\/+$/, "");
  }

  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`.replace(/\/+$/, "");
  }

  return trimmed.replace(/\/+$/, "");
}

// Use relative /api path to leverage Next.js rewrites for cookie handling
const API_BASE = '/api';

/** 系统实际角色，与后端 Prisma schema 保持一致 */
export type AuthRole = "admin" | "leader" | "staff" | "bid_host" | "bid_expert" | "supplier";

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  role: AuthRole;
  email?: string | null;
  phone?: string | null;
  officeLocation?: string | null;
  company?: string | null;
  avatar?: string | null;
  isActive?: boolean;
  isFrozen?: boolean;
  createdAt?: string | null;
  department?: { id: string; name: string; code: string | null } | null;
};

export type DepartmentItem = {
  id: string;
  name: string;
  code: string | null;
};

export async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const fallbackMessage = "请求失败，请稍后重试。";
    const contentType = response.headers.get("content-type") ?? "";

    if (contentType.includes("application/json")) {
      // 经共享包统一构造：状态码、业务码与原始回包跟着错一起带出，页面按业务码分流
      // （如审批口的 ALREADY_REVIEWED＝这条申请已被别的审批人办掉，不算失败）。
      // 提示取 body.error（HttpExceptionFilter）或 body.message（ValidationPipe 数组取首条），都没有才用兜底。
      throw await toApiError(response, fallbackMessage);
    }

    const text = (await response.text()).trim();
    if (text === "Internal Server Error") {
      throw new Error("服务处理失败，请稍后重试。");
    }

    try {
      throw new Error(text || fallbackMessage);
    } catch {
      throw new Error(fallbackMessage);
    }
  }

  return response.json() as Promise<T>;
}

// 浏览器的英文网络报错在这里换成中文；换出来的话会原样出现在登录页的报错框里，
// 看的人是采购人员——只能说他们做得到的事（重试、找管理员），
// 不能让人去「确认后端已启动」「检查环境变量」（2026-11-30 文案裁定）
const REQUEST_UNREACHABLE_MESSAGE = "无法连接到系统服务，请稍后重试或联系管理员";
const REQUEST_ADDRESS_INVALID_MESSAGE = "系统服务地址配置有误，请联系管理员";

export function normalizeRequestErrorMessage(error: unknown) {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message) {
      const normalized = message.toLowerCase();
      if (
        normalized === "load failed" ||
        normalized === "failed to fetch" ||
        normalized === "networkerror when attempting to fetch resource."
      ) {
        return REQUEST_UNREACHABLE_MESSAGE;
      }

      if (normalized === "the string did not match the expected pattern.") {
        return REQUEST_ADDRESS_INVALID_MESSAGE;
      }

      if (
        normalized.includes("invalid url") ||
        normalized.includes("failed to parse url")
      ) {
        return REQUEST_ADDRESS_INVALID_MESSAGE;
      }

      return message;
    }
  }

  return REQUEST_UNREACHABLE_MESSAGE;
}

async function requestJson<T>(input: RequestInfo | URL, init?: RequestInit) {
  try {
    // 统一注入门户与 tab 级会话头：本文件所有端点共用此通道，缺 X-Web-Token 时
    // 后端回退共享 cookie——cookie 被其他标签页登录覆盖就会身份错位（403 无权访问）。
    const headers = new Headers(init?.headers);
    headers.set("X-Portal", "web");
    const token = getWebToken();
    if (token) headers.set("X-Web-Token", token);
    const response = await fetch(input, { ...init, headers, credentials: init?.credentials ?? "include" });
    return await parseJsonResponse<T>(response);
  } catch (error) {
    const message = normalizeRequestErrorMessage(error);
    // 接口的错只换成中文消息，状态码与业务码照带（此前一律包成普通 Error，业务码在这里丢掉）；
    // 其余报错照旧包成普通 Error
    if (error instanceof ApiError) {
      throw new ApiError(error.status, error.code, message, error.data);
    }
    throw new Error(message);
  }
}

export async function login(credentials: {
  username: string;
  password: string;
  /** 登录页「记住密码」勾选值：控制是否落本地预填（勿上送后端） */
  remember: boolean;
}): Promise<{ access_token: string; role: string; username: string }> {
  const { remember, ...payload } = credentials;
  const result = await requestJson<{ access_token: string; role: string; username: string }>(
    `${API_BASE}/auth/login`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  // 单设备登录：tab 级会话标识；「记住密码」勾选才保存账号密码预填，
  // 取消勾选登录同时清除旧预填（撤销此前记住的密码）
  rememberWebSession(result.access_token);
  if (remember) {
    saveLoginPrefill(payload.username, payload.password);
  } else {
    clearLoginPrefill();
  }
  return result;
}

/** 登录历史记录 */
export type LoginHistoryItem = {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
};

export async function fetchLoginHistory(): Promise<LoginHistoryItem[]> {
  return requestJson<LoginHistoryItem[]>(`${API_BASE}/auth/me/login-history`, {
    credentials: 'include',
    cache: 'no-store',
  });
}

export async function fetchCurrentUser(): Promise<AuthUser> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/auth/me`, {
      credentials: "include",
      cache: "no-store",
      headers: { "X-Portal": "web", ...(getWebToken() ? { "X-Web-Token": getWebToken()! } : {}) },
    });
  } catch (error) {
    throw new Error(normalizeRequestErrorMessage(error));
  }
  // 单设备登录（2026-08-21）：此函数走裸 fetch（不经 @water-erp/client 的 on401），
  // 被顶下线/冻结时需在此兜底弹提示——否则 app-shell 只会静默置空用户。
  if (response.status === 401 && typeof window !== "undefined") {
    let code = "";
    let message = "";
    try {
      const body = await response.clone().json();
      code = body?.code ?? "";
      message = body?.error ?? "";
    } catch {
      /* 非 JSON 响应忽略 */
    }
    if (code === "SESSION_REPLACED") {
      const { showSessionReplacedOverlay } = await import("@/lib/session-kick");
      showSessionReplacedOverlay(message);
      throw new Error(message || "登录已失效");
    }
    if (code === "ACCOUNT_FROZEN") {
      const { showFrozenOverlay } = await import("@/lib/session-kick");
      showFrozenOverlay(message);
      throw new Error(message || "账号已被冻结");
    }
    if (code === "SESSION_IDLE_TIMEOUT") {
      // 长时间未操作自动下线（2026-12-21）：此函数走裸 fetch（不经 on401），须在此兜底
      const { showIdleTimeoutOverlay } = await import("@/lib/session-kick");
      showIdleTimeoutOverlay(message);
      throw new Error(message || "已自动退出登录");
    }
  }
  return parseJsonResponse<AuthUser>(response);
}

export async function requestPasswordChange(payload: {
  currentPassword: string;
  newPassword: string;
}) {
  return requestJson<{
    id: string;
    status: "PENDING";
    requestedAt: string;
  }>(`${API_BASE}/auth/password-change-requests`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/**
 * 忘记密码第一步：只传登录账号——验证码由服务端发到该账号预留的手机，调用方填不了手机号
 * （2026-12 审计第 6 处）。账号存在、能否申请、有没有预留手机，接口都回同一句，不透露账号是否存在。
 */
export async function sendPasswordResetCode(username: string): Promise<{ ok: boolean; message: string }> {
  return requestJson<{ ok: boolean; message: string }>(`${API_BASE}/auth/password-reset-code`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username }),
  });
}

/** 忘记密码第二步：提交重置申请（管理员审批后按新密码生效）；申请人姓名与联系方式由服务端按账号取 */
export async function requestPasswordReset(payload: {
  username: string;
  verificationCode: string;
  newPassword: string;
}) {
  return requestJson<{
    id: string;
    status: "PENDING";
    requestedAt: string;
  }>(`${API_BASE}/auth/password-reset-requests`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export type PendingPasswordChangeRequest = {
  id: string;
  status: "PENDING";
  requestedAt: string;
  decisionNote: string | null;
  user: AuthUser;
};

export async function fetchPendingPasswordChangeRequests() {
  return requestJson<PendingPasswordChangeRequest[]>(
    `${API_BASE}/auth/admin/password-change-requests`,
    {
      credentials: "include",
      cache: "no-store",
    },
  );
}

export type PendingPasswordResetRequest = {
  id: string;
  requestedUsername: string;
  applicantName: string;
  applicantContact: string;
  status: "PENDING";
  requestedAt: string;
  decisionNote: string | null;
  matchedUser: AuthUser | null;
  /** 申请留下的手机是不是账号的预留手机；升级前提交、对不上的为 false（旧接口不回这一项） */
  reservedPhoneVerified?: boolean;
};

export async function fetchPendingPasswordResetRequests() {
  return requestJson<PendingPasswordResetRequest[]>(
    `${API_BASE}/auth/admin/password-reset-requests`,
    {
      credentials: "include",
      cache: "no-store",
    },
  );
}

export async function approvePasswordChangeRequest(id: string) {
  return requestJson<{
    id: string;
    status: "APPROVED";
    reviewedAt: string;
  }>(`${API_BASE}/auth/admin/password-change-requests/${id}/approve`, {
    method: "POST",
    credentials: "include",
  });
}

export async function approvePasswordResetRequest(id: string) {
  return requestJson<{
    id: string;
    requestedUsername: string;
    status: "APPROVED";
    reviewedById: string;
    reviewedAt: string;
  }>(`${API_BASE}/auth/admin/password-reset-requests/${id}/approve`, {
    method: "POST",
    credentials: "include",
  });
}

export async function rejectPasswordChangeRequest(
  id: string,
  decisionNote?: string,
) {
  return requestJson<{
    id: string;
    status: "REJECTED";
    reviewedAt: string;
    decisionNote?: string | null;
  }>(`${API_BASE}/auth/admin/password-change-requests/${id}/reject`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decisionNote }),
  });
}

export async function rejectPasswordResetRequest(
  id: string,
  decisionNote?: string,
) {
  return requestJson<{
    id: string;
    status: "REJECTED";
    reviewedAt: string;
    decisionNote?: string | null;
  }>(`${API_BASE}/auth/admin/password-reset-requests/${id}/reject`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decisionNote }),
  });
}

// ── 资料变更申请（所有资料修改一律走审批）──

export type ProfileChangePayload = Partial<
  Record<"displayName" | "email" | "phone" | "officeLocation" | "company" | "departmentId" | "avatar", string | null>
>;

export async function submitProfileChange(
  payload: ProfileChangePayload,
): Promise<{ id: string; status: "PENDING"; requestedAt: string }> {
  return requestJson<{ id: string; status: "PENDING"; requestedAt: string }>(
    `${API_BASE}/auth/profile-change-requests`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
}

/** 管理端：待审批资料变更（user 为当前值=旧值对照） */
export type PendingProfileChange = {
  id: string;
  payload: ProfileChangePayload;
  status: "PENDING";
  requestedAt: string;
  decisionNote: string | null;
  user: {
    id: string;
    username: string;
    displayName: string;
    email: string | null;
    phone: string | null;
    officeLocation: string | null;
    department?: { id: string; name: string } | null;
    company: string | null;
    departmentId: string | null;
    avatar: string | null;
    role: AuthRole;
  };
};

export async function fetchPendingProfileChanges(): Promise<PendingProfileChange[]> {
  return requestJson<PendingProfileChange[]>(`${API_BASE}/auth/admin/profile-change-requests`, {
    credentials: "include",
    cache: "no-store",
  });
}

export async function approveProfileChange(id: string) {
  return requestJson<{ id: string; status: string; reviewedAt: string; username: string }>(
    `${API_BASE}/auth/admin/profile-change-requests/${id}/approve`,
    { method: "POST", credentials: "include" },
  );
}

export async function rejectProfileChange(id: string, note?: string) {
  return requestJson<{ id: string; status: string; reviewedAt: string }>(
    `${API_BASE}/auth/admin/profile-change-requests/${id}/reject`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      // 键名是接口的 decisionNote：全局校验管道开着 whitelist，写成别的键会被悄悄剥掉，
      // 拒绝理由就到不了后端（此前写的是 note，理由一直没落库、没进通知）
      body: JSON.stringify({ decisionNote: note }),
    },
  );
}

export async function logout() {
  const result = await requestJson<{ success: true }>(`${API_BASE}/auth/logout`, {
    method: "POST",
    credentials: "include",
  });
  // 手动登出：会话标识失效。「记住密码」勾选时保留本地预填（记住语义），
  // 未勾选时本就未落存；撤销记住 = 取消勾选后再登录一次
  clearWebToken();
  return result;
}

/** 按名找/建本公司部门（个人资料手输部门用，公司隔离+幂等，2026-11-02） */
export async function findOrCreateDepartment(name: string): Promise<DepartmentItem> {
  return requestJson<DepartmentItem>(`${API_BASE}/auth/departments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

/** scope=platform：admin 平台级全量（密码审批面板映射申请人部门名用；非 admin 403） */
export async function fetchDepartments(scope?: 'platform'): Promise<DepartmentItem[]> {
  const qs = scope ? '?scope=platform' : '';
  return requestJson<DepartmentItem[]>(`${API_BASE}/auth/departments${qs}`, {
    credentials: 'include',
    cache: 'no-store',
  });
}

/** 注册弹窗（未登录）按公司名取部门下拉选项——公开只读；未命中公司/空参返回空表 */
export async function fetchDepartmentOptions(company: string): Promise<DepartmentItem[]> {
  const qs = `?company=${encodeURIComponent(company)}`;
  return requestJson<DepartmentItem[]>(`${API_BASE}/auth/department-options${qs}`, {
    cache: 'no-store',
  });
}

// ── 注册 ──

export type RegisterPayload = {
  username: string;
  displayName: string;
  password: string;
  company: string;
  department: string;
  email?: string;
  phone: string;
  officeLocation?: string;
  verificationCode: string;
  requestedRole: string;
};

/** 注册发码的场景只有两个：重置验证码另走 sendPasswordResetCode（接口侧不再收重置场景） */
export type RegistrationSmsScene = "supplier_registration" | "management_registration";

export async function sendRegistrationCode(
  phone: string,
  scene: RegistrationSmsScene = "supplier_registration",
): Promise<{ maskedPhone: string }> {
  return requestJson<{ maskedPhone: string }>(`${API_BASE}/verification/send-registration-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, scene }),
  });
}

/** 注册验证码预检（不消费，输满 6 位即时反馈）*/
export async function checkRegistrationCode(phone: string, code: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`${API_BASE}/verification/check-registration-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, code }),
  });
}

// ── 注册审核 ──

export type PendingRegistration = {
  id: string;
  username: string;
  displayName: string;
  company: string;
  departmentName: string | null;
  phone: string;
  email: string | null;
  officeLocation: string | null;
  requestedRole: string | null;
  createdAt: string;
};

export type RegistrationReview = {
  id: string;
  username: string;
  displayName: string;
  company: string;
  department: string | null;
  phone: string;
  email: string | null;
  officeLocation: string | null;
  requestedRole: string;
  decision: "APPROVED" | "REJECTED";
  decisionNote: string | null;
  reviewedByName: string | null;
  reviewedAt: string;
};

export async function fetchPendingRegistrations(): Promise<PendingRegistration[]> {
  return requestJson<PendingRegistration[]>(`${API_BASE}/auth/pending-registrations`, {
    credentials: "include",
    cache: "no-store",
  });
}

export async function fetchRegistrationReviews(): Promise<RegistrationReview[]> {
  return requestJson<RegistrationReview[]>(`${API_BASE}/auth/registration-reviews`, {
    credentials: "include",
    cache: "no-store",
  });
}

export async function approveRegistration(userId: string, role?: "management" | "office") {
  return requestJson<{ ok: boolean }>(`${API_BASE}/auth/users/${userId}/approve`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(role ? { role } : {}),
  });
}

export async function rejectRegistration(userId: string, note?: string) {
  return requestJson<{ ok: boolean }>(`${API_BASE}/auth/users/${userId}/reject`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note }),
  });
}

export async function registerUser(payload: RegisterPayload): Promise<{ pending: true }> {
  return requestJson<{ pending: true }>(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}
