"use client";

import { Check, CheckCircle2, Eye, EyeOff, Loader2, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Modal } from "@/components/workbench";
import { UnitSearchSelect } from "@/components/login/unit-search-select";
import { TypeaheadCombobox } from "@/components/workbench/typeahead-combobox";
import {
  sendRegistrationCode,
  registerUser,
  checkRegistrationCode,
  fetchDepartmentOptions,
} from "@/lib/api/auth";
import { sanitizePhoneInput } from "@/lib/phone-input";
import { REGISTER_AGREEMENT_TITLE, REGISTER_AGREEMENT } from "./register-agreement";
import { userFacingMessage } from '@water-erp/client';
import {
  isPasswordAcceptable,
  passwordLevel,
  PASSWORD_LEVEL_LABEL,
  PASSWORD_LEVEL_ORDER,
  PASSWORD_POLICY_MESSAGE,
  type PasswordLevel,
} from "@water-erp/shared";

// 口令强度档配色（弱=红 / 中=琥珀 / 强=绿；档位与判定在 @water-erp/shared 单源）
const PASSWORD_LEVEL_COLOR: Record<PasswordLevel, string> = {
  weak: "var(--danger)",
  medium: "#d4a017",
  strong: "var(--success)",
};

/** 输入实时强度条：三段（弱/中/强）+ 档位标签；「中」及以上才允许提交（2026-12-04） */
function PasswordStrengthMeter({ password }: { password: string }) {
  const level = passwordLevel(password);
  const lit = PASSWORD_LEVEL_ORDER.indexOf(level);
  return (
    <div className="mt-1.5 flex items-center gap-2" role="status">
      <span className="flex gap-1" aria-hidden="true">
        {PASSWORD_LEVEL_ORDER.map((candidate, i) => (
          <span
            key={candidate}
            className="h-1 w-7 rounded-full transition-colors duration-200"
            style={{ backgroundColor: i <= lit ? PASSWORD_LEVEL_COLOR[level] : "oklch(0.55 0.01 258 / 0.08)" }}
          />
        ))}
      </span>
      <span className="text-[11px] font-bold" style={{ color: PASSWORD_LEVEL_COLOR[level] }}>
        强度：{PASSWORD_LEVEL_LABEL[level]}
      </span>
      {level === "weak" && (
        <span className="text-[11px] text-[var(--danger)]">未达「中」，此密码暂不能使用</span>
      )}
    </div>
  );
}

type RegisterDialogProps = {
  isOpen: boolean;
  onClose: () => void;
};

type FormState = {
  username: string;
  password: string;
  confirmPassword: string;
  displayName: string;
  company: string;
  department: string;
  email: string;
  phone: string;
  officeLocation: string;
  verificationCode: string;
  requestedRole: "management" | "office";
};

const EMPTY_FORM: FormState = {
  username: "",
  password: "",
  confirmPassword: "",
  displayName: "",
  company: "",
  department: "",
  email: "",
  phone: "",
  officeLocation: "",
  verificationCode: "",
  // 默认办公权限、直接生效无需点击；可切换为管理权限（2026-11-09）
  requestedRole: "office",
};

export function RegisterDialog({ isOpen, onClose }: RegisterDialogProps) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [codeSending, setCodeSending] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [codeCheck, setCodeCheck] = useState<"idle" | "checking" | "ok" | "bad">("idle");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [showAgreement, setShowAgreement] = useState(false);
  const [deptOptions, setDeptOptions] = useState<string[]>([]);


  const set = (key: keyof FormState, value: string) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  // 部门下拉选项随公司选择级联（300ms 防抖）；接口不可用静默降级为纯手输
  useEffect(() => {
    const company = form.company.trim();
    if (!company) {
      setDeptOptions([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchDepartmentOptions(company)
        .then((rows) => {
          if (!cancelled) setDeptOptions(rows.map((r) => r.name));
        })
        .catch(() => {
          if (!cancelled) setDeptOptions([]);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [form.company]);

  // 验证码输满 6 位 → 400ms 防抖预检（不消费验证码），即时反馈 ✓/✗
  useEffect(() => {
    setCodeCheck("idle");
    if (form.verificationCode.length !== 6 || !/^1\d{10}$/.test(form.phone)) return;
    setCodeCheck("checking");
    const timer = setTimeout(() => {
      checkRegistrationCode(form.phone, form.verificationCode)
        .then(() => setCodeCheck("ok"))
        .catch(() => setCodeCheck("bad"));
    }, 400);
    return () => clearTimeout(timer);
  }, [form.verificationCode, form.phone]);

  const handleClose = () => {
    setForm(EMPTY_FORM);
    setErrorMessage(null);
    setSuccess(false);
    setCodeCooldown(0);
    onClose();
  };

  const handleSendCode = async () => {
    if (!/^1\d{10}$/.test(form.phone)) {
      setErrorMessage("请输入有效的手机号");
      return;
    }
    setErrorMessage(null);
    setCodeSending(true);
    try {
      await sendRegistrationCode(form.phone, "management_registration");
      setCodeCooldown(60);
      const timer = setInterval(() => {
        setCodeCooldown((prev) => {
          if (prev <= 1) {
            clearInterval(timer);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "验证码发送失败"),
      );
    } finally {
      setCodeSending(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    if (form.username.trim().length < 2) {
      setErrorMessage("请输入用户名");
      return;
    }
    // 用户名仅字母+数字且须同时包含（与后端 USERNAME_PATTERN 同口径）
    if (!/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9]+$/.test(form.username)) {
      setErrorMessage("用户名须为字母与数字的组合");
      return;
    }
    // 口令强度（2026-12-04 用户裁定：≥8 位且大写/小写/数字/特殊字符 ≥3 类，中及以上；
    // shared 单源，与后端 PASSWORD_PATTERN 同口径）
    if (!isPasswordAcceptable(form.password)) {
      setErrorMessage(PASSWORD_POLICY_MESSAGE);
      return;
    }
    if (form.password === form.username.trim()) {
      setErrorMessage("密码不能与用户名相同");
      return;
    }
    if (form.confirmPassword !== form.password) {
      setErrorMessage("两次输入的密码不一致");
      return;
    }
    if (!form.displayName.trim() || !form.company.trim() || !form.department.trim()) {
      setErrorMessage("姓名、公司、部门为必填项");
      return;
    }
    if (!/^1\d{10}$/.test(form.phone)) {
      setErrorMessage("请输入有效的手机号");
      return;
    }
    if (!form.verificationCode.trim()) {
      setErrorMessage("请输入手机验证码");
      return;
    }
    if (!agreed) {
      setErrorMessage("请先阅读并同意注册协议");
      return;
    }

    setSubmitting(true);
    try {
      await registerUser({
        username: form.username.trim(),
        password: form.password,
        displayName: form.displayName.trim(),
        company: form.company.trim(),
        department: form.department.trim(),
        email: form.email.trim() || undefined,
        phone: form.phone,
        officeLocation: form.officeLocation.trim() || undefined,
        verificationCode: form.verificationCode.trim(),
        requestedRole: form.requestedRole,
      });
      setSuccess(true);
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "注册失败，请稍后重试"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const inputCls = "neu-input w-full text-sm";

  return (
    <Modal
      open={isOpen}
      onClose={handleClose}
      title={success ? "注册已提交" : "注册新用户"}
      size="md"
      footer={
        success ? (
          <button type="button" onClick={handleClose} className="neu-btn-primary">
            我知道了
          </button>
        ) : (
          <>
            <button type="button" onClick={handleClose} className="neu-btn-soft">
              取消
            </button>
            <button
              type="submit"
              form="register-form"
              disabled={submitting}
              className="neu-btn-primary"
            >
              {submitting ? "提交中..." : "提交申请"}
            </button>
          </>
        )
      }
    >
      {success ? (
        <div className="flex flex-col items-center gap-4 py-6 text-center">
          <CheckCircle2 size={40} className="text-[var(--success)]" strokeWidth={1.5} />
          <div>
            <div className="text-sm font-semibold text-[var(--foreground)]">
              注册申请已提交，等待审核
            </div>
            <p className="text-xs text-[var(--muted-foreground)] mt-2 leading-relaxed max-w-[20rem]">
              您的账号需管理员审核通过后方可登录使用。审核期间申请资料不可修改，请耐心等待；若被拒绝，可重新提交注册。
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-3">
            <div className="shrink-0 text-[var(--accent)]">
              <ShieldCheck size={17} strokeWidth={1.85} />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--foreground)]">
                填写注册信息
              </div>
              <p className="text-xs text-[var(--muted-foreground)] mt-1 leading-relaxed">
                注册后需管理员审核通过方可登录。带 <span className="text-[var(--danger)]">*</span> 为必填。
              </p>
            </div>
          </div>

          <form
            id="register-form"
            onSubmit={handleSubmit}
            noValidate
            className="space-y-3"
          >
            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                用户名 <span className="text-[var(--danger)]">*</span>
              </span>
              <input
                type="text"
                value={form.username}
                onChange={(e) => set("username", e.target.value.replace(/[^A-Za-z0-9]/g, ""))}
                placeholder="登录账号（字母与数字组合）"
                className={inputCls}
                autoComplete="username"
              />
            </label>

            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                密码 <span className="text-[var(--danger)]">*</span>
              </span>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  value={form.password}
                  onChange={(e) => set("password", e.target.value)}
                  placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"
                  className={`${inputCls} pr-10`}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPassword((p) => !p)}
                  className="login-field-toggle"
                >
                  {showPassword ? <EyeOff size={15} strokeWidth={1.85} /> : <Eye size={15} strokeWidth={1.85} />}
                </button>
              </div>
              {form.password && (
                <PasswordStrengthMeter password={form.password} />
              )}
            </label>

            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                确认密码 <span className="text-[var(--danger)]">*</span>
              </span>
              <div className="relative">
                <input
                  type={showConfirmPassword ? "text" : "password"}
                  value={form.confirmPassword}
                  onChange={(e) => set("confirmPassword", e.target.value)}
                  placeholder="再次输入密码"
                  className={`${inputCls} pr-10`}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  aria-label={showConfirmPassword ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowConfirmPassword((p) => !p)}
                  className="login-field-toggle"
                >
                  {showConfirmPassword ? <EyeOff size={15} strokeWidth={1.85} /> : <Eye size={15} strokeWidth={1.85} />}
                </button>
              </div>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                  姓名 <span className="text-[var(--danger)]">*</span>
                </span>
                <input
                  type="text"
                  value={form.displayName}
                  onChange={(e) => set("displayName", e.target.value)}
                  placeholder="请输入姓名"
                  className={inputCls}
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                  邮箱
                </span>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => set("email", e.target.value)}
                  placeholder="请输入邮箱"
                  className={inputCls}
                  autoComplete="email"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                  公司 <span className="text-[var(--danger)]">*</span>
                </span>
                <UnitSearchSelect
                  value={form.company}
                  onChange={(v) => {
                    // 级联清空：换公司后原部门大概率不属于新公司（部门选项随公司刷新）
                    if (v !== form.company) {
                      set("company", v);
                      set("department", "");
                    }
                  }}
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                  部门 <span className="text-[var(--danger)]">*</span>
                </span>
                <TypeaheadCombobox
                  value={form.department}
                  onChange={(v) => set("department", v)}
                  options={deptOptions}
                  allowCustom
                  placeholder="选择或输入部门"
                  emptyText={
                    form.company.trim()
                      ? "该公司暂无部门记录，可直接输入"
                      : "请先选择公司，或直接输入部门"
                  }
                  customHint="直接使用"
                  triggerClassName="!h-[38px]"
                />
              </label>
            </div>

            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                办公位置
              </span>
              <input
                type="text"
                value={form.officeLocation}
                onChange={(e) => set("officeLocation", e.target.value)}
                placeholder="如：A 座 3 楼"
                className={inputCls}
              />
            </label>

            <div className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                申请权限 <span className="text-[var(--danger)]">*</span>
              </span>
              <div
                className="neu-segment"
                role="group"
                aria-label="申请权限"
                data-index={form.requestedRole === "office" ? "1" : "0"}
              >
                <span aria-hidden className="neu-segment-thumb" />
                <button
                  type="button"
                  aria-pressed={form.requestedRole === "management"}
                  onClick={() => set("requestedRole", "management")}
                  className="neu-segment-btn"
                >
                  管理权限
                </button>
                <button
                  type="button"
                  aria-pressed={form.requestedRole === "office"}
                  onClick={() => set("requestedRole", "office")}
                  className="neu-segment-btn"
                >
                  办公权限
                </button>
              </div>
              <span className="mt-1 block text-[11px] text-[var(--muted-foreground)]">
                默认申请办公权限，如需管理权限请切换（均需管理员审核）
              </span>
            </div>

            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                手机号 <span className="text-[var(--danger)]">*</span>
              </span>
              <div className="flex gap-2">
                <input
                  type="tel"
                  value={form.phone}
                  onChange={(e) => set("phone", sanitizePhoneInput(e.target.value))}
                  onBlur={(e) => {
                    // DOM 兜底回同步（2026-10-19，同供应商注册页口径）：旁路 onChange
                    // 的填充（自动填充/输入法）会让状态落后于显示值，失焦时以 DOM 为准对齐
                    const healed = sanitizePhoneInput(e.target.value);
                    if (healed !== form.phone) set("phone", healed);
                  }}
                  placeholder="请输入本人手机号"
                  className={`${inputCls} flex-1`}
                  autoComplete="tel"
                />
                <button
                  type="button"
                  onClick={handleSendCode}
                  disabled={codeSending || codeCooldown > 0}
                  className="neu-btn-soft shrink-0 whitespace-nowrap text-xs disabled:opacity-50"
                >
                  {codeSending ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : codeCooldown > 0 ? (
                    `${codeCooldown}s`
                  ) : (
                    "获取验证码"
                  )}
                </button>
              </div>
            </label>

            <label className="block">
              <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">
                验证码 <span className="text-[var(--danger)]">*</span>
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={form.verificationCode}
                  onChange={(e) => set("verificationCode", e.target.value)}
                  placeholder="6 位手机验证码"
                  className={`${inputCls} flex-1`}
                  maxLength={6}
                  autoComplete="one-time-code"
                />
                {codeCheck === "checking" && (
                  <Loader2 size={14} className="shrink-0 animate-spin text-[var(--muted-foreground)]" />
                )}
                {codeCheck === "ok" && (
                  <Check size={16} strokeWidth={2.5} className="shrink-0 text-[var(--success)]" />
                )}
                {codeCheck === "bad" && (
                  <X size={16} strokeWidth={2.5} className="shrink-0 text-[var(--danger)]" />
                )}
              </div>
              {codeCheck === "bad" && (
                <span className="mt-1 block text-[11px] text-[var(--danger)]">
                  验证码不正确，请核对后重新输入
                </span>
              )}
            </label>

            <div className="flex items-start gap-2 pt-1">
              <input
                type="checkbox"
                id="register-agree"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
              />
              <label htmlFor="register-agree" className="text-xs leading-relaxed text-[var(--muted-foreground)]">
                我已阅读并同意
                <button
                  type="button"
                  onClick={() => setShowAgreement(true)}
                  className="mx-1 font-medium text-[var(--accent)] underline underline-offset-2 hover:opacity-80"
                >
                  《{REGISTER_AGREEMENT_TITLE}》
                </button>
              </label>
            </div>

            {errorMessage && (
              <p className="text-xs text-[var(--danger)] pt-1">{errorMessage}</p>
            )}
          </form>
        </>
      )}

      {/* 协议展示窗口 */}
      <Modal
        open={showAgreement}
        onClose={() => setShowAgreement(false)}
        title={REGISTER_AGREEMENT_TITLE}
        size="lg"
        footer={
          <button
            type="button"
            onClick={() => {
              setAgreed(true);
              setShowAgreement(false);
            }}
            className="neu-btn-primary"
          >
            我已阅读并同意
          </button>
        }
      >
        <div className="space-y-4 text-sm leading-relaxed text-[var(--foreground)]">
          {REGISTER_AGREEMENT.map((section, i) => (
            <div key={i}>
              <h3 className="mb-1.5 font-semibold text-[var(--foreground)]">{section.heading}</h3>
              <p className="whitespace-pre-line text-[13px] leading-6 text-[var(--muted-foreground)]">
                {section.body}
              </p>
            </div>
          ))}
        </div>
      </Modal>
    </Modal>
  );
}
