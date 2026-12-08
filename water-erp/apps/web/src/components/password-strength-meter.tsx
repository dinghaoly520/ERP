"use client";

import {
  passwordLevel,
  PASSWORD_LEVEL_LABEL,
  PASSWORD_LEVEL_ORDER,
  type PasswordLevel,
} from "@water-erp/shared";

// 口令强度档配色（弱=红 / 中=琥珀 / 强=绿；档位与判定在 @water-erp/shared 单源）
const PASSWORD_LEVEL_COLOR: Record<PasswordLevel, string> = {
  weak: "var(--danger)",
  medium: "#d4a017",
  strong: "var(--success)",
};

/** 口令强度条（注册弹窗 / 账号管理建号与改密共用，2026-12-04 起全站同一张脸）：
 *  三段条 + 档位字样；「弱」时点明未达可用下限——「中」及以上才放行（isPasswordAcceptable） */
export function PasswordStrengthMeter({ password }: { password: string }) {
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
