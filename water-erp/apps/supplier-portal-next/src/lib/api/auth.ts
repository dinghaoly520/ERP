import { api, qs } from "../api";

export interface LoginParams {
  username: string;
  password: string;
}

export interface RegisterParams {
  /** 注册手机验证码（新必填：registrationPhone + registrationCode） */
  registrationPhone: string;
  /** 归属公司（Company 主数据 id；账号管理按公司分组） */
  companyId?: string;
  /** 归属公司名称（62 家名单；未命中主数据时后端建档） */
  companyName?: string;
  /** 旧轨：短信验证码直发（e2e/兼容；正式流程已由 registrationToken 取代） */
  registrationCode?: string;
  /** 注册会话 token（主轨，2026-10-09）：步骤 0 验证消费验证码后签发，向导上传与最终提交凭它走完全程 */
  registrationToken?: string;
  username?: string;
  displayName: string;
  password: string;
  email?: string;
  name: string;
  creditCode: string;
  enterpriseType: string;
  legalPerson: string;
  legalPersonIdCard: string;
  registeredAddress: string;
  businessScope: string;
  // ── 注册 2.0 扩展 ──
  logoUrl?: string;
  country?: string;
  region?: string;
  detailedAddress?: string;
  registeredCapital?: string;
  industry?: string;
  /** 企业注册成立日期（ISO 日期字符串 YYYY-MM-DD） */
  establishedDate?: string;
  /** 企业简介（≤1000 字） */
  companyProfile?: string;
  legalPersonPhone?: string;
  companyEmail?: string;
  companyWebsite?: string;
  /** 社保参保人数（企业信用步必填，2026-12-10）：正整数，走 Supplier.socialInsuranceHeadcount 列 */
  socialInsuranceHeadcount?: number;
  contacts: { name: string; gender?: string; phone: string; email?: string; idCard?: string; position?: string; isPrimary: boolean }[];
  qualifications: { type: string; name: string; fileUrl: string; attachments?: { name: string; url: string }[]; validFrom?: string; validTo?: string }[];
  bankAccounts?: { accountName: string; bankName: string; bankBranch?: string; accountNo: string; isDefault?: boolean }[];
  performances?: { projectName: string; clientName?: string; contractAmount?: string; signDate?: string; description?: string; proofFiles: { name: string; url: string }[] }[];
  tags?: string[];
}

/** 忘记密码申请：登录账号、验证码与新密码——申请人姓名与联系方式由服务端按账号取 */
export interface PasswordResetRequestParams {
  username: string;
  verificationCode: string;
  newPassword: string;
}

export interface RegisterTemporaryParams {
  invitationCode: string;
  /** 归属公司（Company 主数据 id；可选，留空即未归属，admin 可后补） */
  companyId?: string;
  /** 归属公司名称（62 家名单选择；companyId 未命中时后端按名称建档） */
  companyName?: string;
  name: string;
  creditCode: string;
  legalPerson: string;
  legalPersonIdCard: string;
  displayName: string;
  password: string;
  phone: string;
  registrationCode: string;
  tags: string[];
}

export const authApi = {
  /** 业务标签库（公开）：已审核入池的可选标签 */
  listBusinessTags() {
    return api.get<{ id: string; name: string }[]>("/supplier/tags", { silent: true });
  },

  /** 发送注册短信验证码（公开，3次/分钟限流）。重置验证码另走 sendPasswordResetCode */
  sendRegistrationCode(phone: string) {
    return api.post<any>("/verification/send-registration-code", { phone }, { silent: true });
  },

  /**
   * 忘记密码第一步：只传登录账号——验证码由服务端发到该账号预留的手机，调用方填不了手机号
   * （2026-12 审计第 6 处）。账号存在、能否申请、有没有预留手机，接口都回同一句，不透露账号是否存在。
   */
  sendPasswordResetCode(username: string) {
    return api.post<{ ok: boolean; message: string }>("/auth/password-reset-code", { username }, { silent: true });
  },

  /** 注册验证码预检（不消费；输满 6 位即时反馈 ✓/✗）*/
  checkRegistrationCode(phone: string, code: string) {
    return api.post<any>("/verification/check-registration-code", { phone, code }, { silent: true });
  },

  /**
   * 步骤 0「下一步」：消费验证码并签发注册会话 token（30 分钟滑动续期）。
   * 六步向导后续上传与最终提交凭 token，验证码使命就此完成（2026-10-09）。
   */
  verifyRegistrationCode(phone: string, code: string) {
    return api.post<{ ok: boolean; token: string; expiresIn: number }>(
      "/verification/verify-registration-code",
      { phone, code },
      { silent: true },
    );
  },

  /** 公司选项（id+name）：注册选择归属公司用 */
  companyOptions() {
    return api.get<{ id: string; name: string }[]>("/auth/companies/options");
  },

  /** 登录错误由登录页自行处理（ACCOUNT_PENDING/TEMPORARY_EXPIRED 分支），silent 跳过全局 toast */
  login(data: LoginParams) {
    return api.post<any>("/auth/login", data, { silent: true });
  },

  /** 注册错误由注册页展示行内提示，silent */
  register(data: RegisterParams) {
    return api.post<any>("/supplier/register", data, { silent: true });
  },

  logout() {
    return api.post<void>("/auth/logout", {}, { silent: true });
  },

  getMe() {
    return api.get<any>("/auth/me", { silent: true });
  },

  /** 公开：凭统一社会信用代码查询注册审核进度（无需登录）。 */
  /** 二选一：信用代码精确查询，或企业名称查询（唯一命中/同名候选，2026-10-14） */
  getRegisterStatusPublic(creditCode?: string, name?: string) {
    return api.get<any>(`/supplier/register/status/public${qs({ creditCode, name })}`, { silent: true });
  },

  /** 公开：催促审核（凭信用代码，向归属公司工作人员发站内通知）。 */
  urgeReview(creditCode: string) {
    return api.post<any>("/supplier/register/urge-review", { creditCode }, { silent: true });
  },

  /**
   * 注册前查重（公开）。creditCodeStatus: 命中状态（REJECTED=可重注册壳，不算阻塞重复）；
   * creditCodeIsTemporary/TemporaryExpired: 临时过期不改 status，凭此区分「过期→引导登录页续期」。
   * 多公司归属（2026-10-16）：companyId/companyName 供后端区分「本公司重复」vs「他司已注册」；
   * registeredElsewhere=true 表示信用代码在他司在库且本公司无 link——不拦死，引导登录走「申请加入」。
   */
  checkDuplicate(fields: { creditCode?: string; legalPersonIdCard?: string; contactIdCard?: string; phone?: string; companyId?: string; companyName?: string }) {
    return api.get<{
      creditCode: boolean;
      legalPersonIdCard: boolean;
      contactIdCard: boolean;
      phone: boolean;
      creditCodeStatus: string | null;
      creditCodeIsTemporary: boolean;
      creditCodeTemporaryExpired: boolean;
      registeredElsewhere?: boolean;
    }>(
      `/supplier/register/check-duplicate${qs(fields)}`,
      { silent: true },
    );
  },

  /** 退回补正：凭公司名+信用代码向主联系人手机发验证码。 */
  requestCorrection(name: string, creditCode: string) {
    return api.post<any>(`/supplier/register/correction/request`, { name, creditCode }, { silent: true });
  },
  /** 退回补正：校验验证码换发一次性补正 token。 */
  verifyCorrection(name: string, creditCode: string, code: string) {
    return api.post<any>(`/supplier/register/correction/verify`, { name, creditCode, code }, { silent: true });
  },
  /** 退回补正：凭 token 拉取已填资料（解封）+ 退回原因。 */
  getCorrectionDraft(token: string, name: string, creditCode: string) {
    return api.get<any>(`/supplier/register/correction/draft${qs({ token, name, creditCode })}`, { silent: true });
  },
  /** 退回补正：补正后重新提交。 */
  submitCorrection(data: Record<string, unknown>) {
    return api.post<any>(`/supplier/register/correction/submit`, data, { silent: true });
  },

  /** 撤销申请：凭公司名+信用代码+注册手机号发验证码（审核中/补正中/已撤回均可发起——
   *  撤回确认与撤回壳数据回填共用同一验证链路）。手机号与主联系人不符时后端同形返回
   *  maskedPhone:null（不发码、不可区分）。 */
  requestWithdraw(name: string, creditCode: string, phone: string) {
    return api.post<any>(`/supplier/register/withdraw/request`, { name, creditCode, phone }, { silent: true });
  },
  /** 撤销申请：校验验证码换发一次性撤回 token。 */
  verifyWithdraw(name: string, creditCode: string, code: string) {
    return api.post<any>(`/supplier/register/withdraw/verify`, { name, creditCode, code }, { silent: true });
  },
  /** 撤销申请：确认撤回（审核中/补正中 → 已撤回壳，计数+1）。 */
  submitWithdraw(token: string, name: string, creditCode: string) {
    return api.post<any>(`/supplier/register/withdraw/submit`, { token, name, creditCode }, { silent: true });
  },
  /** 撤销申请：凭 token 拉取撤回前已填资料（解封回填）。 */
  getWithdrawDraft(token: string, name: string, creditCode: string) {
    return api.get<any>(`/supplier/register/withdraw/draft${qs({ token, name, creditCode })}`, { silent: true });
  },

  /** 公开：校验邀请码（临时注册前）。返回 { valid, validityDays?, expiresAt?, reason? } */
  verifyInvitation(code: string) {
    return api.get<any>(`/supplier/invitations/verify${qs({ code })}`, { silent: true });
  },

  /** 公开：临时供应商注册（凭邀请码）。 */
  registerTemporary(data: RegisterTemporaryParams) {
    return api.post<any>("/supplier/register/temporary", data, { silent: true });
  },

  /** 公开：临时供应商过期续期（凭新邀请码，需用户名+密码验证身份）。 */
  reactivateTemporary(data: { username: string; password: string; invitationCode: string }) {
    return api.post<any>("/supplier-portal/reactivate", data, { silent: true });
  },

  /** 忘记密码提交：匿名提交重置申请，管理员审核后生效。 */
  requestPasswordReset(data: PasswordResetRequestParams) {
    return api.post<{ id: string; status: "PENDING"; requestedAt: string }>(
      "/auth/password-reset-requests",
      data,
      { silent: true },
    );
  },
};
