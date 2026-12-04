"use client";

import { Eye, EyeOff } from "lucide-react";
import { useId, useState } from "react";
import {
  PASSWORD_LEVEL_LABEL,
  PASSWORD_LEVEL_ORDER,
  passwordLevel,
} from "@water-erp/shared";

type PasswordFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  placeholder?: string;
  autoComplete?: string;
  required?: boolean;
  /** 输入时实时显示强度条（弱/中/强，注册·临时注册密码框；2026-12-04 口令策略升级） */
  showStrength?: boolean;
};

export function PasswordField({
  label,
  value,
  onChange,
  error,
  placeholder = "请输入密码",
  autoComplete = "new-password",
  required = false,
  showStrength = false,
}: PasswordFieldProps) {
  const generatedId = useId();
  const errorId = `${generatedId}-error`;
  const [visible, setVisible] = useState(false);
  const level = passwordLevel(value);

  return (
    <div className={`reg-item${error ? " has-error" : ""}`}>
      <label className="reg-label" htmlFor={generatedId}>{label}{required && <i> *</i>}</label>
      <div className="pwd-iw">
        <input
          id={generatedId}
          className="pwd-inp"
          type={visible ? "text" : "password"}
          value={value}
          placeholder={placeholder}
          autoComplete={autoComplete}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          className={`pwd-eye${visible ? " on" : ""}`}
          aria-label={visible ? "隐藏密码" : "显示密码"}
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
        </button>
      </div>
      {showStrength && value && (
        <div className="pwd-meter" data-level={level}>
          <span className="pwd-meter-bars" aria-hidden="true">
            {PASSWORD_LEVEL_ORDER.map((candidate) => (
              <i key={candidate} data-on={PASSWORD_LEVEL_ORDER.indexOf(candidate) <= PASSWORD_LEVEL_ORDER.indexOf(level) ? "" : undefined} />
            ))}
          </span>
          <span className="pwd-meter-label">强度：{PASSWORD_LEVEL_LABEL[level]}</span>
          {level === "weak" && <span className="pwd-meter-warn">未达「中」，此密码暂不能使用</span>}
        </div>
      )}
      {error && <span id={errorId} className="reg-error-text" role="alert">{error}</span>}
    </div>
  );
}
