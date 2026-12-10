"use client";

/**
 * 供应商正式注册入口（游客路由）。向导实现在 RegistrationWizard——2026-12-10 起与「转为正式供应商」
 * （/convert，转正必须提供完整数据，用户裁定）共用同一套步骤、校验与界面，这里只负责以注册模式挂载。
 */
import { RegistrationWizard } from "@/components/registration/registration-wizard";

export default function RegisterPage() {
  return <RegistrationWizard mode="register" />;
}
