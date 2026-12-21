"use client";

import { useEffect } from "react";
import { startIdleTracking } from "@/lib/idle-tracker";

/**
 * 操作计时挂载点（2026-12-21）：挂在根布局——登录页也要计操作，否则「次日重新登录 →
 * 首拍心跳带陈旧闲置 → 刚登录就被踢」。纯事件监听，无渲染输出。
 */
export function IdleTracker() {
  useEffect(() => startIdleTracking(), []);
  return null;
}
