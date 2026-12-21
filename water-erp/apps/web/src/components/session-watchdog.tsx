"use client";

import { useEffect } from "react";
import { api } from "@/lib/api";
import { getWebToken } from "@/lib/session-store";
import { getIdleMs } from "@/lib/idle-tracker";
import { showIdleWarningOverlay, dismissIdleWarning } from "@/lib/session-kick";

/**
 * 单设备登录心跳（2026-08-21）：15s 轮询 /auth/heartbeat（带 X-Web-Token）。
 * 空闲标签页/设备没有业务请求，靠心跳让被顶下线/冻结的会话在 15s 内
 * 触发 on401 弹窗并回到登录页。未登录（无 webToken）不发请求。
 *
 * 长时间未操作自动下线（2026-12-21）：心跳携带 idleMs（最后操作时刻在
 * lib/idle-tracker，localStorage 全标签页共享）——闲置 ≥3h 由服务端吊销会话回
 * 401 SESSION_IDLE_TIMEOUT（遮罩由 on401 统一弹出）；闲置到 3 小时前 10 分钟
 * 先弹「即将自动退出」预警（任何操作即收回）。合盖/切走再回来：visibilitychange
 * 与 focus 立即补发一拍，赶在用户第一下业务点击之前完成判定。
 */
export function SessionWatchdog() {
  useEffect(() => {
    // 预警状态机（模块外置以便清理）：warnShown 防同拍重复弹；闲置回落即收回
    let warnShown = false;

    const tick = () => {
      if (!getWebToken()) return;
      const idle = getIdleMs();
      if (idle >= IDLE_WARN_AT_MS) {
        if (!warnShown) {
          warnShown = true;
          showIdleWarningOverlay();
        }
      } else if (warnShown) {
        warnShown = false;
        dismissIdleWarning();
      }
      // 上报封顶 30 天：更大的值没有业务含义，防脏值
      api.get(`/auth/heartbeat?idleMs=${Math.min(idle, MAX_REPORT_IDLE_MS)}`).catch(() => {
        /* 401 由 on401 统一弹窗处理 */
      });
    };
    tick();
    const timer = window.setInterval(tick, 15_000);
    // 恢复前台即补发：合盖次日回来 / 切走数小时的标签页，先于用户操作完成闲置判定
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", tick);
    };
  }, []);
  return null;
}

/** 闲置多久弹预警：3 小时阈值（服务端 session-idle-timeout.ts 单一权威）前 10 分钟 */
const IDLE_WARN_AT_MS = 3 * 60 * 60 * 1000 - 10 * 60 * 1000;
/** 心跳上报封顶：30 天 */
const MAX_REPORT_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
