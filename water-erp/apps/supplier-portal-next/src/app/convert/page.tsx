"use client";

/**
 * 临时供应商转为正式供应商（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）。
 * 复用注册向导的转正模式：账号已在，去掉「身份与账号」步，其余五步与正式注册同一套界面与校验，
 * 提交到转正审批（:3005 审批通过后整体落地）。
 *
 * 向导的转正草稿键按用户编号取，所以等登录态就绪再挂载；本路由不是游客页，未登录由 proxy 拦去登录页。
 */
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { RegistrationWizard } from "@/components/registration/registration-wizard";

export default function ConvertPage() {
  const router = useRouter();
  const { ready, user } = useAuth();

  // 兜底：登录态就绪却没有用户（proxy 之外的直达）——回登录页，不在未登录状态挂向导
  useEffect(() => {
    if (ready && !user) router.replace("/login");
  }, [ready, user, router]);

  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--muted-foreground)]" role="status">
        正在加载…
      </div>
    );
  }

  return <RegistrationWizard mode="convert" />;
}
