"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { leaveGuard } from "@/hooks/leave-guard-core";

/**
 * 离开守卫的宿主（挂在根部的 Providers 上，每个页面都有）：把守卫接到当前页面上——
 * 点链接、程序化跳转、路由写地址之后记位置，都在这里挂上、卸载时还原。
 * 守卫本身与「什么时候弹确认」在 hooks/leave-guard-core.ts、hooks/use-leave-guard.ts。
 */
export function LeaveGuardProvider() {
  const router = useRouter();

  useEffect(() => {
    if (!leaveGuard) return;
    // 兜底跳转要用包之前的 push：守卫已经问过了，再走包过的 push 会问第二遍
    const push = router.push;
    return leaveGuard.attach({
      router,
      document,
      history: window.history,
      navigate: (href) => push(href),
    });
  }, [router]);

  return null;
}
