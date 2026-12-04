"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { CheckCircle2, LifeBuoy, TriangleAlert, X } from "lucide-react";
import { authApi } from "@/lib/api/auth";
import {
  normalizePasswordResetRequest,
  validatePasswordResetRequest,
  type PasswordResetRequestInput,
} from "@/lib/password-reset";
import { SpButton, SpDialog, SpInput } from "@/components/ui";
import { userFacingMessage } from '@water-erp/client';

interface PasswordResetRequestDialogProps {
  open: boolean;
  onClose: () => void;
  initialUsername?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

const EMPTY_FORM: PasswordResetRequestInput = {
  username: "",
  applicantName: "",
  applicantContact: "",
  verificationCode: "",
  newPassword: "",
  confirmPassword: "",
};

export function PasswordResetRequestDialog({ open, onClose, initialUsername = "", returnFocusRef }: PasswordResetRequestDialogProps) {
  const [form, setForm] = useState<PasswordResetRequestInput>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [codeStatus, setCodeStatus] = useState<"idle" | "checking" | "ok" | "bad">("idle");
  const timerRef = useRef<number | NodeJS.Timeout | null>(null);

  const applicantContact = form.applicantContact.trim();
  const isSendCodeDisabled = sendingCode || codeCooldown > 0;

  // 验证码输满 6 位 → 400ms 防抖预检（不消费验证码），即时反馈 ✓/✗
  useEffect(() => {
    setCodeStatus("idle");
    const code = form.verificationCode.trim();
    if (code.length !== 6 || !/^1[3-9]\d{9}$/.test(applicantContact)) return;
    setCodeStatus("checking");
    const timer = setTimeout(() => {
      authApi.checkRegistrationCode(applicantContact, code)
        .then(() => setCodeStatus("ok"))
        .catch(() => setCodeStatus("bad"));
    }, 400);
    return () => clearTimeout(timer);
  }, [form.verificationCode, applicantContact]);
  useEffect(() => {
    if (open) {
      setForm({ ...EMPTY_FORM, username: initialUsername });
      setSubmitting(false);
      setError(null);
      setSubmitted(false);
      setSendingCode(false);
      setCodeCooldown(0);
    }

    return () => {
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, initialUsername]);

  function startCooldown(seconds = 60) {
    setCodeCooldown(seconds);
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    timerRef.current = window.setInterval(() => {
      setCodeCooldown((remaining) => {
        if (remaining <= 1) {
          if (timerRef.current) {
            window.clearInterval(timerRef.current);
            timerRef.current = null;
          }
          return 0;
        }
        return remaining - 1;
      });
    }, 1000);
  }

  async function sendCode() {
    if (isSendCodeDisabled) return;
    if (!/^1\d{10}$/.test(applicantContact)) {
      setError("请先输入 11 位正确的手机号码");
      return;
    }

    setError(null);
    setSendingCode(true);
    try {
      await authApi.sendRegistrationCode(applicantContact, "supplier_password_reset");
      setError("验证码已发送到该手机号，请查收");
      startCooldown();
    } catch (reason) {
      setError(userFacingMessage(reason, "验证码发送失败，请稍后重试"));
    } finally {
      setSendingCode(false);
    }
  }

  function update(field: keyof PasswordResetRequestInput, value: string) {
    setForm((current) => ({ ...current, [field]: value }));
    setError(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validationError = validatePasswordResetRequest(form);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSubmitting(true);
    try {
      await authApi.requestPasswordReset(normalizePasswordResetRequest(form));
      setSubmitted(true);
    } catch (reason) {
      setError(userFacingMessage(reason, "申请提交失败，请稍后重试"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SpDialog
      open={open}
      onClose={onClose}
      title="忘记密码"
      subtitle="提交身份核验与新密码，管理员审核通过后生效"
      icon={LifeBuoy}
      returnFocusRef={returnFocusRef}
      footer={(
        <>
          <SpButton onClick={onClose}>{submitted ? "关闭" : "取消"}</SpButton>
          {!submitted && (
            <SpButton variant="primary" type="submit" form="supplier-password-reset-form" loading={submitting}>
              提交申请
            </SpButton>
          )}
        </>
      )}
    >
      {submitted ? (
        <div className="flex items-start gap-3" role="status">
          <CheckCircle2 className="mt-0.5 shrink-0 text-emerald-600" size={20} aria-hidden="true" />
          <div>
            <p className="font-semibold">申请已提交</p>
            <p className="mt-1 text-sm text-slate-600">
              管理员审核通过后，会按你填写的新密码重置，请尽快登录并再次修改。
            </p>
          </div>
        </div>
      ) : (
        <form id="supplier-password-reset-form" className="space-y-4" onSubmit={submit} noValidate>
          <label className="block text-sm font-medium">
            登录账号
            <SpInput
              className="mt-1 w-full"
              value={form.username}
              onChange={(event) => update("username", event.target.value)}
              autoComplete="username"
              data-dialog-initial-focus
            />
          </label>
          <label className="block text-sm font-medium">
            申请人姓名
            <SpInput
              className="mt-1 w-full"
              value={form.applicantName}
              onChange={(event) => update("applicantName", event.target.value)}
              autoComplete="name"
            />
          </label>
          <label className="block text-sm font-medium">
            联系方式（11位手机号）
            <div className="mt-1 flex gap-2">
              <SpInput
                className="w-full flex-1"
                value={form.applicantContact}
                onChange={(event) => update("applicantContact", event.target.value)}
                autoComplete="tel"
                placeholder="请输入本人手机号码或办公联系方式"
              />
              <button
                type="button"
                className="neu-btn-soft shrink-0 disabled:cursor-not-allowed"
                onClick={sendCode}
                disabled={isSendCodeDisabled}
              >
                {sendingCode ? "发送中..." : codeCooldown ? `${codeCooldown}s` : "获取验证码"}
              </button>
            </div>
          </label>
          <label className="block text-sm font-medium">
            短信验证码
            <div className="mt-1 flex items-center gap-2">
              <SpInput
                className="w-full flex-1"
                value={form.verificationCode}
                onChange={(event) => update("verificationCode", event.target.value)}
                autoComplete="one-time-code"
                maxLength={6}
                inputMode="numeric"
                placeholder="6 位验证码"
              />
              <span className="w-[18px] shrink-0 text-center" aria-hidden="true">
                {codeStatus === "checking" ? "…"
                  : codeStatus === "ok" ? <CheckCircle2 size={16} strokeWidth={2.25} className="text-emerald-600" />
                  : codeStatus === "bad" ? <X size={16} strokeWidth={2.25} className="text-red-600" />
                  : null}
              </span>
            </div>
          </label>
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            申请前须先通过电话核验身份，请致电采购中心 <a className="underline" href="tel:02866666666">028-66666666</a>。
            验证码将发送至该手机号，须为申请人本人号码；申请提交后经采购管理人员审核，通过后生效。仅已入库的供应商账号可申请。
          </p>
          <label className="block text-sm font-medium">
            新密码
            <SpInput
              className="mt-1 w-full"
              value={form.newPassword}
              onChange={(event) => update("newPassword", event.target.value)}
              type="password"
              autoComplete="new-password"
              placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"
            />
          </label>
          <label className="block text-sm font-medium">
            确认新密码
            <SpInput
              className="mt-1 w-full"
              value={form.confirmPassword}
              onChange={(event) => update("confirmPassword", event.target.value)}
              type="password"
              autoComplete="new-password"
              placeholder="再次输入新密码"
            />
          </label>
          {error && (
            <p className="flex items-start gap-2 text-sm text-red-700" role="alert">
              <TriangleAlert className="mt-0.5 shrink-0" size={16} aria-hidden="true" />{error}
            </p>
          )}
        </form>
      )}
    </SpDialog>
  );
}
