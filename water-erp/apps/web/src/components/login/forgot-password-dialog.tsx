"use client";

import { AlertCircle, CheckCircle2, Info, LifeBuoy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/workbench";
import { requestPasswordReset, sendPasswordResetCode } from "@/lib/api/auth";
import {
  normalizePasswordResetRequest,
  validatePasswordResetRequest,
} from "@/lib/password-reset";
import { userFacingMessage } from '@water-erp/client';

type ForgotPasswordDialogProps = {
  isOpen: boolean;
  onClose: () => void;
};

/**
 * 发码后的提示（2026-12 审计第 6 处）：验证码发往账号预留的手机，申请人填不了手机号。
 * 账号不存在、不能申请、没有预留手机，接口都回同一句——不透露账号是否存在；
 * 接口没带说明时用这一句。
 */
const CODE_SENT_NOTICE = "若账号存在且已预留手机号，验证码将发送至该账号预留手机";

export function ForgotPasswordDialog({
  isOpen,
  onClose,
}: ForgotPasswordDialogProps) {
  const [username, setUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [codeSending, setCodeSending] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const codeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // 发码后的中性提示，与报错行分开——此前「验证码已发送」走的是报错行，成功提示染成红色
  const [codeNotice, setCodeNotice] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const resetState = () => {
    setUsername("");
    setNewPassword("");
    setConfirmPassword("");
    setVerificationCode("");
    setSubmitting(false);
    setErrorMessage(null);
    setCodeNotice(null);
    setSuccessMessage(null);
    setCodeCooldown(0);
  };

  useEffect(() => {
    if (!isOpen) {
      if (codeTimerRef.current) {
        clearInterval(codeTimerRef.current);
        codeTimerRef.current = null;
      }
      setCodeCooldown(0);
    }
  }, [isOpen]);

  function startCooldown(seconds = 60) {
    if (codeTimerRef.current) {
      clearInterval(codeTimerRef.current);
      codeTimerRef.current = null;
    }
    setCodeCooldown(seconds);
    codeTimerRef.current = setInterval(() => {
      setCodeCooldown((prev) => {
        if (prev <= 1) {
          if (codeTimerRef.current) {
            clearInterval(codeTimerRef.current);
            codeTimerRef.current = null;
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  }

  // 验证码只按登录账号发（发到该账号预留的手机）；账号没填就点发码，先提示补账号
  const handleSendCode = async () => {
    const account = username.trim();
    if (!account) {
      setErrorMessage("请先填写需要重置的账号");
      return;
    }
    setErrorMessage(null);
    setCodeNotice(null);
    setCodeSending(true);
    try {
      const result = await sendPasswordResetCode(account);
      setCodeNotice(result.message || CODE_SENT_NOTICE);
      startCooldown();
    } catch (error) {
      setErrorMessage(userFacingMessage(error, "验证码发送失败"));
    } finally {
      setCodeSending(false);
    }
  };

  const handleClose = () => {
    resetState();
    onClose();
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const form = { username, verificationCode, newPassword, confirmPassword };
    const validationError = validatePasswordResetRequest(form);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setSubmitting(true);

    try {
      await requestPasswordReset(normalizePasswordResetRequest(form));

      setSuccessMessage(
        "申请已提交。管理员审核通过后，新密码即生效。",
      );
      setUsername("");
      setVerificationCode("");
      setNewPassword("");
      setConfirmPassword("");
      setCodeNotice(null);
    } catch (error) {
      setErrorMessage(
        userFacingMessage(error, "提交重置申请失败，请稍后重试。"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={isOpen} onClose={handleClose} title="忘记密码" size="md"
      footer={<>
        <button type="button" onClick={handleClose} className="neu-btn-soft">取消</button>
        <button type="submit" form="forgot-password-form" disabled={submitting} className="neu-btn-primary">
          {submitting ? "提交中..." : "提交申请"}
        </button>
      </>}>
      <div className="flex items-start gap-3">
        <div className="shrink-0 text-[var(--accent)]"><LifeBuoy size={17} strokeWidth={1.85} /></div>
        <div>
          <div className="text-sm font-semibold text-[var(--foreground)]">提交密码重置申请</div>
          <p className="text-xs text-[var(--muted-foreground)] mt-1 leading-relaxed">
            请填写账号、短信验证码和新密码。管理员审核通过后，新密码才会生效。
          </p>
        </div>
      </div>

      <form id="forgot-password-form" onSubmit={handleSubmit} noValidate className="space-y-3">
        <label className="block">
          <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">账号</span>
          <input
            type="text"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="请输入需要重置的账号"
            className="neu-input w-full text-sm"
            autoComplete="username"
          />
          <span className="mt-1 block text-[11px] text-[var(--muted-foreground)]">
            验证码将发送至该账号预留的手机号
          </span>
        </label>

        <label className="block">
          <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">验证码</span>
          <div className="flex gap-2">
            <input
              type="text"
              value={verificationCode}
              onChange={(event) => setVerificationCode(event.target.value)}
              placeholder="6 位验证码"
              className="neu-input w-full flex-1 text-sm"
              maxLength={6}
              autoComplete="one-time-code"
            />
            <button
              type="button"
              onClick={handleSendCode}
              disabled={codeSending || codeCooldown > 0}
              className="neu-btn-soft shrink-0 text-xs disabled:opacity-50"
            >
              {codeSending ? "发送中..." : codeCooldown > 0 ? `${codeCooldown}s` : "获取验证码"}
            </button>
          </div>
        </label>

        <label className="block">
          <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">新密码</span>
          <input
            type="password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"
            className="neu-input w-full text-sm"
            autoComplete="new-password"
          />
        </label>

        <label className="block">
          <span className="text-xs font-medium text-[var(--muted-foreground)] mb-1 block">确认新密码</span>
          <input
            type="password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            placeholder="请再次输入新密码"
            className="neu-input w-full text-sm"
            autoComplete="new-password"
          />
        </label>

        {codeNotice ? (
          <div
            className="flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-3 py-2 text-xs leading-5 text-[var(--muted-foreground)]"
            aria-live="polite"
          >
            <Info size={14} strokeWidth={1.9} className="mt-0.5 shrink-0 text-[var(--accent)]" />
            <span>{codeNotice}</span>
          </div>
        ) : null}

        <p className="text-xs leading-5 text-[var(--muted-foreground)]">
          未收到验证码或需人工核验身份，请联系采购中心 <a className="underline" href="tel:02866666666">028-66666666</a>。
          提交申请后由管理员审核通过后生效。
        </p>

        {errorMessage ? (
          <div className="flex items-start gap-2 text-sm text-[var(--danger)]" aria-live="polite">
            <AlertCircle size={16} strokeWidth={1.9} className="mt-[1px] shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {successMessage ? (
          <div className="flex items-start gap-2 text-sm text-[var(--success)]" aria-live="polite">
            <CheckCircle2 size={16} strokeWidth={1.9} className="mt-[1px] shrink-0" />
            <span>{successMessage}</span>
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
