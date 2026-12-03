"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useConfirm } from "@/components/use-confirm";
import { leaveGuard } from "./leave-guard-core";

/**
 * 离开守卫（页面用）。
 *
 * useLeaveGuard(dirty, message) 返回 { leaveGuardDialog, release }：
 *  · leaveGuardDialog 是「离开确认」弹窗，消费组件须把它渲染出来；
 *  · release 用在「内容已经落库、可以走了」的时刻（提交成功后的跳转）——那之后本页不再拦。
 *
 * 有未保存的内容时：
 *  · 刷新、关闭、整页跳到外站 → beforeunload（浏览器原生提示，样式改不了）；
 *  · 站内跳转（点链接、程序化跳转、后退/前进）→ 上面那个门户样式的确认弹窗。
 *
 * 怎么拦在 hooks/leave-guard-core.ts，挂在页面上靠 components/leave-guard-provider.tsx；
 * 这里只做两件事：把「此刻脏不脏」「怎么问」登记给守卫，外加 beforeunload。
 * （2026-11-06 到 12-02 的做法是在这里改写 history.pushState / replaceState——在 Next 16 下
 * 那一刀恒太晚，页面已经切走才拦到，等于没拦；根因与三个口子见核心文件开头。）
 */
export function useLeaveGuard(
  dirty: boolean | (() => boolean),
  message = "当前有未保存的修改，离开后会丢失。确定离开吗？",
): { leaveGuardDialog: ReactNode; release: () => void } {
  const { confirm, dialog } = useConfirm();

  // 守卫是在点击、后退这些事件里来问「此刻脏不脏」的：它读的必须是最近一次提交后的值
  const latest = useRef({ dirty, message });
  useLayoutEffect(() => {
    latest.current = { dirty, message };
  });

  const releasedRef = useRef(false);
  const release = useCallback(() => { releasedRef.current = true; }, []);

  useEffect(() => {
    if (!leaveGuard) return;
    const isDirty = () =>
      !releasedRef.current
      && (typeof latest.current.dirty === "function" ? latest.current.dirty() : !!latest.current.dirty);
    const unregister = leaveGuard.register({
      isDirty,
      confirmLeave: () => confirm({ title: "离开确认", message: latest.current.message }),
    });

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!isDirty()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    return () => {
      // 挂起中的确认随页面卸载作废（确认框的 promise 结算为取消）
      unregister();
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [confirm]);

  return { leaveGuardDialog: dialog, release };
}
