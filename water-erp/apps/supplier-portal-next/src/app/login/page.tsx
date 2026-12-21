"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, ArrowUpRight, BadgeCheck, BellRing, Clock3, Eye, EyeOff, KeyRound, Lock, SearchCheck, ShieldCheck, Undo2, Usb, User } from "lucide-react";
import { toast } from "sonner";
import { SUPPLIER_WITHDRAW_LIMIT } from "@water-erp/shared";
import { useAuth, type LoginResult } from "@/lib/auth-context";
import { authApi } from "@/lib/api/auth";
import { getErrorMessage, validateLoginCredentials } from "@/lib/registration-validation";
import { PasswordResetRequestDialog } from "@/components/auth/password-reset-request-dialog";
import { CaLoginCard } from '@/components/ca-login-card';

/**
 * 品牌蓝 · 新拟态登录卡（lp-* 样式）。
 * 不预填任何演示账号——硬编码真实种子凭证会让访客一键登录他企，属安全事故。
 * ACCOUNT_PENDING → 查询审核进度面板；TEMPORARY_EXPIRED → 邀请码续期面板。
 * 撤销申请入口在进度查询（2026-11-30 用户裁定）：审核中/退回补正的申请凭注册手机号 + 短信验证码自撤。
 */
const STATUS_TEXT: Record<string, string> = {
  PENDING: "待审核：您的注册申请正在审核中，请耐心等待。",
  RETURNED: "退回补正：申请被退回，请按原因补充材料后重新提交；如需放弃本次申请，可在下方撤回后重新注册。",
  APPROVED: "已通过：账号已激活，请使用注册账号登录。",
  DISABLED: "已停用：账号已被停用，如有疑问请联系采购中心。",
  BLACKLIST: "账号已列入不良供应商名单，如有异议请联系采购中心申诉。",
  WITHDRAWN: "已撤回：本次申请已撤回，可重新注册；注册时填写公司名称可加载撤回前填写的资料。",
};

// 时间线紧凑级名（全称带括号说明太长）
const REVIEW_STAGE_TEXT_SHORT: Record<string, string> = {
  STAFF: "初审",
  LEADER: "复审",
  ADMIN: "终审",
};

// 审批动作文案（2026-10-15）：时间线节点用
const APPROVAL_ACTION_TEXT: Record<string, string> = {
  APPROVED: "通过",
  REJECTED: "拒绝",
  RETURNED: "退回补正",
  WITHDRAWN: "撤回申请",
};

// 三级审批阶段文案（2026-09-29）：PENDING 状态下展示当前所处环节
const REVIEW_STAGE_TEXT: Record<string, string> = {
  STAFF: "初审（公司经办审核）",
  LEADER: "复审（部门领导审核）",
  ADMIN: "终审（管理员确认）",
};

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const { login, isLoggedIn } = useAuth();

  // B4-3：注册完成跳转 ?registered=1&creditCode=... 预填账号（注册用户名=统一社会信用代码）
  const [username, setUsername] = useState(() => {
    if (typeof window === "undefined") return "";
    const v = new URL(window.location.href).searchParams.get("creditCode");
    return v && v.trim() ? v.trim() : "";
  });
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pendingInfo, setPendingInfo] = useState<{ code: string } | null>(null);
  const [showPasswordReset, setShowPasswordReset] = useState(false);
  // CA 证书登录面板（2026-10-14：入口收编为 lp-foot 胶囊，与查询进度/忘记密码并列互斥）
  const [caOpen, setCaOpen] = useState(false);
  // 首次使用入口（2026-12-18 用户裁定）：那一段默认收起，只留一行文字；每次打开登录页都是收起态
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const passwordResetTriggerRef = useRef<HTMLButtonElement>(null);
  const shouldRestorePasswordResetFocusRef = useRef(false);

  // 注册成功跳转来的（?registered=1）：自动展开审核进度查询
  const [showQuery, setShowQuery] = useState(() => params.get("registered") === "1");
  const [queryCode, setQueryCode] = useState("");
  const [querying, setQuerying] = useState(false);
  const [queryResult, setQueryResult] = useState<{ found: boolean; ambiguous?: boolean; closedAfterCompletion?: boolean; candidates?: Array<{ name: string; creditCodeMasked: string; status: string; reviewStage: string | null }>; timeline?: Array<{ stage: string | null; action: string; at: string; reason: string | null }>; creditCode?: string; name?: string | null; status?: string | null; reason?: string | null; reviewedAt?: string | null; reviewedAction?: string | null; urgedAt?: string | null; reviewStage?: string | null; reviewStageLabel?: string | null; withdrawCount?: number } | null>(null);
  const [urging, setUrging] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // 撤销申请（2026-11-30 用户裁定：入口在进度查询）：填注册手机号 → 发码 → 输码 → 确认撤回。
  // 目标锁定当前查询命中行；换查询词/重新查询即整段重置（验证码不得跨申请复用）。
  // 在途请求守卫：epoch 随每次重置递增，重置后才返回的响应一律丢弃——否则旧申请的「验证码已发送至」
  // 会挂到新目标上；同步 ref 挡住状态更新前的连点（服务端 60s 冷却虽兜底，但会在成功 toast 后再弹一条错误）
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawPhone, setWithdrawPhone] = useState("");
  const [withdrawMaskedPhone, setWithdrawMaskedPhone] = useState<string | null>(null);
  const [withdrawCode, setWithdrawCode] = useState("");
  const [withdrawSending, setWithdrawSending] = useState(false);
  const [withdrawCooldown, setWithdrawCooldown] = useState(0);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const withdrawEpoch = useRef(0);
  const withdrawSendInFlight = useRef(false);
  const withdrawConfirmInFlight = useRef(false);
  const resetWithdrawForm = () => {
    withdrawEpoch.current += 1;
    setWithdrawOpen(false);
    setWithdrawPhone("");
    setWithdrawMaskedPhone(null);
    setWithdrawCode("");
    setWithdrawBusy(false);
  };
  // 名称查询命中时用返回的 creditCode（与催促审核同法）；信用代码查询用输入框原值
  const withdrawTarget = queryResult?.found && !queryResult.ambiguous && !queryResult.closedAfterCompletion
    && ["PENDING", "RETURNED"].includes(queryResult.status ?? "")
    ? { name: queryResult.name ?? "", creditCode: (queryResult.creditCode || queryCode.trim()).toUpperCase() }
    : null;
  const withdrawLimitReached = !!withdrawTarget && (queryResult?.withdrawCount ?? 0) >= SUPPLIER_WITHDRAW_LIMIT;

  // 临时供应商过期续期（?reactivate=1：注册页查重引导「去登录续期」的落点，预展开面板）
  const [showReactivate, setShowReactivate] = useState(() => params.get("reactivate") === "1");
  const [reactivateCode, setReactivateCode] = useState("");
  const [reactivating, setReactivating] = useState(false);

  const openPasswordResetDialog = () => {
    shouldRestorePasswordResetFocusRef.current = true;
    setShowPasswordReset(true);
    setShowReactivate(false);
    setShowQuery(false);
    setCaOpen(false);
    setQueryResult(null);
  };

  // CA 胶囊：开=收起其他面板，再点=收起自己
  const toggleCaLogin = () => {
    setCaOpen((v) => {
      if (!v) { setShowReactivate(false); setShowQuery(false); setQueryResult(null); }
      return !v;
    });
  };

  useEffect(() => {
    if (showPasswordReset || !shouldRestorePasswordResetFocusRef.current) return;
    shouldRestorePasswordResetFocusRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      passwordResetTriggerRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [showPasswordReset]);

  useEffect(() => {
    // 打开登录页绝不主动登出/顶掉现有会话（2026-09-28 用户拍板语义：只有点击「登录」
    // 成功才轮换会话顶掉旧设备）。旧 forceLogin=1 挂载即 logout 的逻辑已删——
    // 它让「从信息门户打开登录页」变成「顶掉正在使用的供应商」。
    if (isLoggedIn) router.replace("/dashboard");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleLogin(e?: React.FormEvent) {
    e?.preventDefault();
    const validationError = validateLoginCredentials(username, password);
    if (validationError) { toast.error(validationError); return; }
    setLoading(true);
    try {
      const result: LoginResult = await login(username, password);
      if (result === "ok") {
        // B4-3（2026-09-30）：消费登录门禁写入的 ?redirect= 深链（proxy.ts 登录跳转处写入但全站无人读，
        // 受保护页登录后回不到原页）；仅放行站内相对路径，防开放重定向
        const redirect = params.get("redirect") || "";
        const safeRedirect = redirect.startsWith("/") && !redirect.startsWith("//") ? redirect : "/dashboard";
        router.push(safeRedirect);
      } else if (typeof result === "object" && result !== null && "blocked" in result) {
        // 密码正确但账号被处置（停用/黑名单/驳回/退回补正）：透传后端指路文案，
        // 不误报「密码错误」（2026-11-23 补齐）
        toast.error(result.blocked);
      } else if (result === "invalid") {
        toast.error("用户名或密码错误");
      } else if (result === "frozen") {
        // 密码正确但账号被管理员冻结：明示原因，不误报「密码错误」
        toast.error("该账号已被冻结，请联系管理员处理");
      } else if (result === "expired") {
        // 临时权限过期：展开续期面板（凭新邀请码），而非仅弹错让用户死锁
        setCaOpen(false);
        setShowReactivate(true);
      } else if (result === "pending") {
        setPendingInfo({ code: "ACCOUNT_PENDING" });
      }
    } catch {
      toast.error("登录失败，请检查账号密码");
    } finally {
      setLoading(false);
    }
  }

  async function handleQueryStatus() {
    await runQueryStatus(queryCode.trim());
  }

  /** 进度查询核心：18 位大写字母数字 = 信用代码精确查询；否则按企业名称查询（2026-10-14）。
   *  撤回成功后按目标信用代码重查（不经查询输入框——请求途中输入框可能已被改动）。 */
  async function runQueryStatus(raw: string) {
    if (!raw) { toast.warning("请输入统一社会信用代码或企业名称"); return; }
    const isCreditCode = /^[0-9A-Z]{18}$/.test(raw.toUpperCase());
    setQuerying(true);
    setQueryResult(null);
    resetWithdrawForm();
    try {
      setQueryResult(await authApi.getRegisterStatusPublic(isCreditCode ? raw.toUpperCase() : undefined, isCreditCode ? undefined : raw));
      setNowMs(Date.now());
    } catch {
      toast.error("查询失败，请稍后重试");
    } finally {
      setQuerying(false);
    }
  }

  async function handleWithdrawSend() {
    if (!withdrawTarget) return;
    const phone = withdrawPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) { toast.warning("请输入注册时的 11 位手机号"); return; }
    if (withdrawSendInFlight.current) return;
    withdrawSendInFlight.current = true;
    const epoch = withdrawEpoch.current;
    setWithdrawSending(true);
    try {
      const res = await authApi.requestWithdraw(withdrawTarget.name, withdrawTarget.creditCode, phone);
      if (epoch !== withdrawEpoch.current) return; // 途中已换目标/重查：响应作废
      // 不符/未命中/无联系人同形返回（防枚举主联系人手机号），提示不区分是哪一种
      if (!res.maskedPhone) { toast.error("手机号与申请主联系人不一致，或未找到对应申请，请核对后重试；如有疑问请联系采购中心"); return; }
      setWithdrawMaskedPhone(res.maskedPhone);
      toast.success("验证码已发送至注册时的手机号");
      setWithdrawCooldown(60);
      const timer = setInterval(() => {
        setWithdrawCooldown((n) => { if (n <= 1) { clearInterval(timer); return 0; } return n - 1; });
      }, 1000);
    } catch (error: unknown) {
      if (epoch === withdrawEpoch.current) toast.error(getErrorMessage(error, "验证码发送失败"));
    } finally {
      withdrawSendInFlight.current = false;
      setWithdrawSending(false);
    }
  }

  async function handleWithdrawConfirm() {
    if (!withdrawTarget) return;
    if (withdrawConfirmInFlight.current) return;
    withdrawConfirmInFlight.current = true;
    const target = withdrawTarget; // 固化目标：途中换目标不得把重查指向别家
    const epoch = withdrawEpoch.current;
    setWithdrawBusy(true);
    try {
      const v = await authApi.verifyWithdraw(target.name, target.creditCode, withdrawCode.trim());
      await authApi.submitWithdraw(v.withdrawToken, target.name, target.creditCode);
      toast.success("申请已撤回，可重新注册");
      // 重新查询 → 结果转「已撤回」态（展示重新注册引导）；按目标信用代码精确重查
      await runQueryStatus(target.creditCode);
    } catch (error: unknown) {
      if (epoch === withdrawEpoch.current) toast.error(getErrorMessage(error, "撤回失败，请核对验证码"));
    } finally {
      withdrawConfirmInFlight.current = false;
      setWithdrawBusy(false);
    }
  }

  async function handleUrgeReview() {
    // 名称查询命中时用返回的 creditCode 催促；否则用输入的信用代码（2026-10-14）
    const code = queryResult?.creditCode || queryCode.trim();
    if (!/^[0-9A-Z]{18}$/.test(code.toUpperCase())) { toast.warning("请先凭统一社会信用代码查询后再催促"); return; }
    setUrging(true);
    try {
      await authApi.urgeReview(code);
      toast.success("已催促审核，采购中心工作人员将收到通知");
      // 本地即时回填 urgedAt，禁用再次点击
      setQueryResult((r) => (r ? { ...r, urgedAt: new Date().toISOString() } : r));
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, "催促失败，请稍后重试"));
    } finally {
      setUrging(false);
    }
  }

  async function handleReactivate() {
    const code = reactivateCode.trim();
    if (!code) { toast.warning("请输入新的邀请码"); return; }
    setReactivating(true);
    try {
      await authApi.reactivateTemporary({ username, password, invitationCode: code });
      toast.success("续期成功，请重新登录");
      setShowReactivate(false);
      setReactivateCode("");
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, "续期失败，请核对邀请码"));
    } finally {
      setReactivating(false);
    }
  }

  return (
    <main className="lp lp--supplier">
      <div className="lp-bg" aria-hidden="true" />

      <div className="lp-brand" aria-label="蜀水云采 · 智慧水发">
        <Image src="/logo.png" alt="" width={54} height={54} className="lp-brand-mark" priority />
        <span className="lp-brand-name">蜀水云采 · 智慧水发</span>
      </div>

      {!showPasswordReset ? (
        <section className="lp-panel" aria-label="登录表单">
        <div className="lp-card">
          <div className="lp-head">
            <div className="lp-brand-word">蜀水云采<span className="lp-dot">·</span>智慧水发</div>
            <div className="lp-divider" aria-hidden="true">◆</div>
            <h1 className="lp-title">供应商门户</h1>
            <p className="lp-subtitle">使用统一社会信用代码或企业名称全称登录</p>
          </div>

          <form className="lp-form" onSubmit={handleLogin}>
            <div className="lp-field">
              <label className="lp-label" htmlFor="lp-username">账号</label>
              <div className="lp-input-wrap">
                <span className="lp-prefix" aria-hidden="true"><User size={17} /></span>
                <input
                  id="lp-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="统一社会信用代码或企业名称全称"
                  autoComplete="username"
                />
              </div>
            </div>

            <div className="lp-field">
              <label className="lp-label" htmlFor="lp-password">密码</label>
              <div className="lp-input-wrap">
                <span className="lp-prefix" aria-hidden="true"><Lock size={17} /></span>
                <input
                  id="lp-password"
                  type={showPwd ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="lp-eye"
                  onClick={() => setShowPwd((v) => !v)}
                  aria-label={showPwd ? "隐藏密码" : "显示密码"}
                  aria-pressed={showPwd}
                >
                  {showPwd ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </div>
            </div>

            <button type="submit" className="lp-primary" disabled={loading}>
              {loading ? "登录中…" : "登 录"}
            </button>
          </form>

          {/* CA 证书登录面板（阶段1 Task10；2026-10-14 入口收编为页脚胶囊，展开时挂载即探测） */}
          {caOpen && (
            <div className="lp-ca-panel">
              <CaLoginCard autoStart onClose={() => setCaOpen(false)} />
            </div>
          )}

          {/* 待审核拦截提示 + 审核进度查询（A4 闭环） */}
          {(pendingInfo || showQuery) && (
            <div className="lp-pending">
              {pendingInfo && (
                <p className="lp-pending__hint">
                  该账号尚未激活（待审核或已停用）。可凭统一社会信用代码或企业名称查询审核进度：
                </p>
              )}
              <div className="lp-query">
                <input
                  className="lp-query-input"
                  value={queryCode}
                  onChange={(e) => { setQueryCode(e.target.value); resetWithdrawForm(); }}
                  placeholder="统一社会信用代码（18 位）或企业名称"
                  maxLength={100}
                  onKeyDown={(e) => { if (e.key === "Enter") handleQueryStatus(); }}
                />
                <button type="button" className="lp-secondary" disabled={querying} onClick={handleQueryStatus}>
                  {querying ? "查询中…" : "查询进度"}
                </button>
              </div>
              {queryResult && (
                <div className="lp-query__result">
                  {queryResult.ambiguous ? (
                    <>
                      <span>存在多家同名供应商，请改用统一社会信用代码精确查询：</span>
                      <span className="lp-query__stage" style={{ display: "block", marginTop: 6 }}>
                        {(queryResult.candidates ?? []).map((c) =>
                          `${c.creditCodeMasked}（${STATUS_TEXT[c.status] || c.status}${c.status === "PENDING" && c.reviewStage ? ` · ${REVIEW_STAGE_TEXT[c.reviewStage] || c.reviewStage}` : ""}）`).join("；")}
                      </span>
                    </>
                  ) : queryResult.closedAfterCompletion ? (
                    <>该注册的审核已完成超过 3 天，公开查询已关闭。审核通过后可直接使用注册账号（统一社会信用代码）登录；如有疑问请联系采购中心。</>
                  ) : queryResult.found ? (
                    <>
                      <strong>{queryResult.name}</strong>
                      <span>{STATUS_TEXT[queryResult.status as string] || queryResult.status}</span>
                      {queryResult.status === "PENDING" && queryResult.reviewStage && (
                        <span className="lp-query__stage">
                          当前进度：{REVIEW_STAGE_TEXT[queryResult.reviewStage] || queryResult.reviewStage}
                          （初审 → 复审 → 终审 三级审核）
                        </span>
                      )}
                      {(queryResult.timeline ?? []).length > 0 && (
                        <span className="lp-query__stage" style={{ display: "block", marginTop: 6 }}>
                          审核节点：
                          {(queryResult.timeline ?? []).map((n) => {
                            const stage = n.stage ? (REVIEW_STAGE_TEXT_SHORT[n.stage] || n.stage) : "审批";
                            const act = APPROVAL_ACTION_TEXT[n.action] || n.action;
                            const at = new Date(n.at).toLocaleString("zh-CN", { hour12: false });
                            return `${stage}·${act}（${at}）`;
                          }).join(" → ")}
                        </span>
                      )}
                      {queryResult.reviewedAt && (
                        <span className="lp-query__reviewed">
                          审核时间：{new Date(queryResult.reviewedAt).toLocaleString("zh-CN", { hour12: false })}
                        </span>
                      )}
                      {queryResult.reason && <span className="lp-query__reason">原因：{queryResult.reason}</span>}
                      {queryResult.status === "RETURNED" && (
                        <Link href="/register" className="lp-query__correct">
                          前往注册页补正资料 →
                        </Link>
                      )}
                      {queryResult.status === "WITHDRAWN" && (
                        <Link href="/register" className="lp-query__correct">
                          前往注册页重新申请 →
                        </Link>
                      )}
                      {/* 仍可催促的状态：未审核/退回/拒绝（APPROVED/DISABLED 无需催促） */}
                      {["PENDING", "RETURNED", "REJECTED"].includes(queryResult.status as string) && (
                        <button
                          type="button"
                          className="lp-query__urge"
                          disabled={urging || !!queryResult.urgedAt}
                          onClick={handleUrgeReview}
                        >
                          <BellRing size={13} strokeWidth={2} aria-hidden="true" />
                          {urging ? "催促中…" : queryResult.urgedAt ? "已催促" : "催促审核"}
                        </button>
                      )}
                      {/* 撤销申请（2026-11-30 用户裁定）：审核中/退回补正可自撤，凭注册手机号 + 短信验证码确认本人 */}
                      {withdrawTarget && (
                        withdrawLimitReached ? (
                          <span className="lp-query__withdraw-count">撤回次数已达上限，如有疑问请联系采购中心</span>
                        ) : (
                          <div className="lp-query__withdraw">
                            <button
                              type="button"
                              className="lp-query__withdraw-btn"
                              aria-expanded={withdrawOpen}
                              onClick={() => setWithdrawOpen((v) => !v)}
                            >
                              <Undo2 size={13} strokeWidth={2} aria-hidden="true" />
                              撤回申请
                            </button>
                            {(queryResult?.withdrawCount ?? 0) > 0 && (
                              <span className="lp-query__withdraw-count">已撤回 {queryResult?.withdrawCount}/{SUPPLIER_WITHDRAW_LIMIT}</span>
                            )}
                            {withdrawOpen && (
                              <div className="lp-query__withdraw-form">
                                <p>
                                  撤回后本次申请作废，可重新注册（累计限 {SUPPLIER_WITHDRAW_LIMIT} 次）。
                                  请填写注册时的手机号，验证码将发送至该手机。
                                </p>
                                <div className="lp-query">
                                  <input
                                    className="lp-query-input"
                                    value={withdrawPhone}
                                    maxLength={11}
                                    inputMode="tel"
                                    autoComplete="tel"
                                    placeholder="注册时的手机号"
                                    aria-label="注册时的手机号"
                                    disabled={withdrawSending}
                                    onChange={(e) => { setWithdrawPhone(e.target.value.replace(/\D/g, "")); setWithdrawMaskedPhone(null); setWithdrawCode(""); }}
                                    onKeyDown={(e) => { if (e.key === "Enter" && !withdrawMaskedPhone) void handleWithdrawSend(); }}
                                  />
                                  <button type="button" className="lp-secondary" disabled={withdrawSending || withdrawCooldown > 0} onClick={() => void handleWithdrawSend()}>
                                    {withdrawSending ? "发送中…" : withdrawCooldown > 0 ? `重新发送（${withdrawCooldown}s）` : "发送验证码"}
                                  </button>
                                </div>
                                {withdrawMaskedPhone && (
                                  <>
                                    <span className="lp-query__withdraw-count">验证码已发送至 {withdrawMaskedPhone}</span>
                                    <div className="lp-query">
                                      <input
                                        className="lp-query-input lp-query__withdraw-code"
                                        value={withdrawCode}
                                        maxLength={6}
                                        inputMode="numeric"
                                        autoComplete="one-time-code"
                                        placeholder="6 位验证码"
                                        aria-label="撤回申请短信验证码"
                                        disabled={withdrawBusy}
                                        onChange={(e) => setWithdrawCode(e.target.value.replace(/\D/g, ""))}
                                        onKeyDown={(e) => { if (e.key === "Enter" && withdrawCode.length === 6) void handleWithdrawConfirm(); }}
                                      />
                                      <button
                                        type="button"
                                        className="lp-query__withdraw-confirm"
                                        disabled={withdrawBusy || withdrawCode.length !== 6}
                                        onClick={() => void handleWithdrawConfirm()}
                                      >
                                        {withdrawBusy ? "撤回中…" : "确认撤回"}
                                      </button>
                                    </div>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      )}
                    </>
                  ) : (
                    <>未查询到该统一社会信用代码/企业名称对应的注册记录，请核对后重试，或先完成注册。</>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 临时供应商过期续期面板（凭新邀请码延长有效期） */}
          {showReactivate && (
            <div className="lp-pending">
              <p className="lp-pending__hint">临时供应商权限已过期。输入新的邀请码可延长有效期：</p>
              <div className="lp-query">
                <input
                  className="lp-query-input"
                  value={reactivateCode}
                  onChange={(e) => setReactivateCode(e.target.value)}
                  placeholder="请输入新的 8 位邀请码"
                  maxLength={20}
                  onKeyDown={(e) => { if (e.key === "Enter") handleReactivate(); }}
                />
                <button type="button" className="lp-secondary" disabled={reactivating} onClick={handleReactivate}>
                  {reactivating ? "续期中…" : "续期"}
                </button>
              </div>
            </div>
          )}

          <div className="lp-foot">
            <button
              type="button"
              className={`lp-foot-pill${caOpen ? " is-active" : ""}`}
              aria-expanded={caOpen}
              onClick={toggleCaLogin}
            >
              <Usb size={14} strokeWidth={1.9} aria-hidden="true" />
              CA 证书登录
            </button>
            <button
              type="button"
              className="lp-foot-pill"
              onClick={() => { setCaOpen(false); setShowQuery(true); setQueryResult(null); }}
            >
              <SearchCheck size={14} strokeWidth={1.9} aria-hidden="true" />
              查询审核进度
            </button>
            <button ref={passwordResetTriggerRef} type="button" className="lp-foot-pill" onClick={openPasswordResetDialog}>
              <KeyRound size={14} strokeWidth={1.9} aria-hidden="true" />
              忘记密码？
            </button>
          </div>

          {/* 首次使用入口（2026-12-18 用户裁定）：默认收起，点一下才出现下面三张卡，再点一下收起。
              不做胶囊；不与上面的面板互斥（这三张卡只是三个跳转链接）。
              「CA办理」（2026-12-21 用户提出）去四川CA 在线办证入口，新窗口打开。这个网址与分支
              feat/ca-apply-entry 上 lib/ca-apply.ts 的 SCCA_APPLY_URL 是同一个——那个分支合回来后
              这里改成引用它，页面里不留第二份。 */}
          <section className="lp-onboarding" aria-labelledby="lp-onboarding-toggle">
            <button
              id="lp-onboarding-toggle"
              type="button"
              className="lp-onboarding-toggle"
              aria-expanded={onboardingOpen}
              aria-controls="lp-register-options"
              onClick={() => setOnboardingOpen((v) => !v)}
            >
              首次使用此平台？
            </button>
            <div id="lp-register-options" className="lp-register-options" hidden={!onboardingOpen}>
              <Link href="/register" className="lp-register-option">
                <span className="lp-register-option__icon" aria-hidden="true"><ShieldCheck size={17} strokeWidth={1.8} /></span>
                <span className="lp-register-option__copy">
                  <strong>正式注册</strong>
                  <ArrowRight size={12} className="lp-register-option__arrow" aria-hidden="true" />
                  <small>长期合作，完成完整资料入库</small>
                </span>
              </Link>
              <Link href="/register-temporary" className="lp-register-option">
                <span className="lp-register-option__icon" aria-hidden="true"><Clock3 size={17} strokeWidth={1.8} /></span>
                <span className="lp-register-option__copy">
                  <strong>临时注册</strong>
                  <ArrowRight size={12} className="lp-register-option__arrow" aria-hidden="true" />
                  <small>已获邀请，凭 8&nbsp;位邀请码办理</small>
                </span>
              </Link>
              <a
                href="https://bss.scca.com.cn:8092/?p=SSYC#/"
                target="_blank"
                rel="noopener noreferrer"
                className="lp-register-option"
              >
                <span className="lp-register-option__icon" aria-hidden="true"><BadgeCheck size={17} strokeWidth={1.8} /></span>
                <span className="lp-register-option__copy">
                  <strong>CA办理</strong>
                  <ArrowUpRight size={12} className="lp-register-option__arrow" aria-hidden="true" />
                  <small>办理平台专用<span className="whitespace-nowrap">四川</span>CA数字证书</small>
                </span>
              </a>
            </div>
          </section>
        </div>
        </section>
      ) : null}
      <PasswordResetRequestDialog
        open={showPasswordReset}
        onClose={() => setShowPasswordReset(false)}
        initialUsername={username}
        returnFocusRef={passwordResetTriggerRef}
      />
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
