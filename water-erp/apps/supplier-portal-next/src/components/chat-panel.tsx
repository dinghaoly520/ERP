"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { HallMessagePayload } from "@water-erp/shared";
import { openingHallApi } from "@/lib/api/opening-hall";
import { useBidWebSocket } from "@/hooks/use-bid-websocket";

/**
 * 开标大厅交流面板（公聊/私聊）— 移植自 Vue ChatPanel.vue。
 * 保留全部工程注释中的行为：R3 重连 REST 补齐、R4 阶段关闭互动、
 * U2 默认 PUBLIC 清未读、U3 senderId 判己方气泡、U5 错误由全局层弹、
 * Wave 5-5 在途增量合并、中文输入法 Enter 不发送。
 */
type Msg = { id: string; senderId: string; senderRole: string; senderName: string; content: string; createdAt: string; roomType: string };

export function ChatPanel({ projectId, supplierId, supplierName: _supplierName, userId, stage, sessionReady = true, sessionEnded = false, initialControl = "OPEN" }: {
  stage?: string;
  projectId: string;
  supplierId: string;
  supplierName: string;
  userId: string;
  /** 开标会话是否已组建（2026-10-22）：未组建时后端恒 403 SESSION_NOT_CREATED，输入同步禁用；组建经 WS 翻转 */
  sessionReady?: boolean;
  /** 会话已终局（2026-11-05）：完成开标·移交只写 handoverAt、stage 停留 OPENING——
   *  此态 stageClosed 判不到、sessionOpen 又为 true，曾误显「尚未组建开标会话」；据此独立关交流 */
  sessionEnded?: boolean;
  /** 交流控制初值（2026-11-17 生产反馈）：来自项目载荷 openingSession.exchangeControl——
   *  控制态原仅 WS 事件驱动，供应商中途进入/事件丢失时禁言不生效（能发出请求被 403 拒） */
  initialControl?: "OPEN" | "MUTED" | "CLOSED";
}) {
  const [tab, setTab] = useState<"PUBLIC" | "PRIVATE">("PUBLIC");
  const [publicMsgs, setPublicMsgs] = useState<Msg[]>([]);
  const [privateMsgs, setPrivateMsgs] = useState<Msg[]>([]);
  const [publicUnread, setPublicUnread] = useState(0);
  const [privateUnread, setPrivateUnread] = useState(0);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [exchangeControl, setExchangeControl] = useState<"OPEN" | "MUTED" | "CLOSED">(initialControl);
  // R4：stage:change 离开 OPENING 后关闭互动；B4-1（2026-09-30）：初始化即按传入 stage 判定
  // ——评标中/归档后从「开标记录」进大厅回看时不会再收到 stage:change，此前输入框可发送但必被后端 403 拒
  const [stageClosed, setStageClosed] = useState(() => !!stage && stage !== "OPENING");
  // 会话闸：初值按传入 sessionReady 判定（页面 getProject.openingSession），组建成功经 onOpeningStarted 翻转
  const [sessionOpen, setSessionOpen] = useState(sessionReady);
  // props→state 同步（2026-11-12 bug#138）：本组件常在 project 加载完成前挂载（页面 supplierId
  // 先就绪即渲染），上面两个一次性 useState 初值会把 project=null 时的 false 锁死——已组建会话
  // 恒显「尚未组建」。钳成单向（只 false→true）：与 WS 翻转严格同向——会话只建不删、阶段单向
  // 棘轮；父页 refresh 无时序守卫，过期响应可能令 prop 回退，双向覆写会把 WS 已置位闸门打回
  // （评审收紧：数据源单调 ≠ 送达单调）。
  useEffect(() => { if (sessionReady) setSessionOpen(true); }, [sessionReady]);
  useEffect(() => { if (stage && stage !== "OPENING") setStageClosed(true); }, [stage]);
  // 控制态同步（2026-11-17 生产反馈）：面板先于 project 挂载，一次性 useState 初值会锁在
  // null 阶段的 OPEN——project 载荷晚到时校正；一旦 WS 控制事件到达过，事件为实时权威，prop 不再覆写
  useEffect(() => { if (!controlFromWsRef.current) setExchangeControl(initialControl); }, [initialControl]);
  const controlFromWsRef = useRef(false); // 控制态来源标记：WS 事件优先于项目载荷初值
  const hydratedRef = useRef(false); // R3：首次加载完成后才在重连时做 REST 补齐
  const wasConnectedRef = useRef(false); // R3：区分首连与断线重连——首连的补齐由挂载 hydrate 覆盖，不重复拉取
  const listEl = useRef<HTMLDivElement | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;

  // 私聊 tab 归并公聊里的 SYSTEM 控制提示（交流控制变更落 PUBLIC 房）——按时间插入排序
  const current = tab === "PUBLIC"
    ? publicMsgs
    : [...privateMsgs, ...publicMsgs.filter((m) => m.senderRole === "SYSTEM")]
        .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));

  const canSend = exchangeControl === "OPEN" && !stageClosed && !sessionEnded && sessionOpen;
  const controlHint = stageClosed
    ? "开标阶段已结束，互动已关闭"
    : sessionEnded
      ? "开标已结束，交流已关闭"
      : !sessionOpen
      ? "尚未组建开标会话，交流将在会话组建后开放"
      : exchangeControl === "MUTED"
      ? "主持人已开启全员禁言"
      : exchangeControl === "CLOSED"
        ? "主持人已关闭聊天大厅"
        : "";

  const scrollBottom = () => {
    if (listEl.current) listEl.current.scrollTop = listEl.current.scrollHeight;
  };

  const pushMsg = useCallback((d: HallMessagePayload) => {
    const m: Msg = { id: d.id, senderId: d.senderId, senderRole: d.senderRole, senderName: d.senderName, content: d.content, createdAt: d.createdAt, roomType: d.roomType };
    if (d.roomType === "PUBLIC") {
      setPublicMsgs((prev) => [...prev, m]);
      if (tabRef.current !== "PUBLIC") setPublicUnread((c) => c + 1);
    } else if (d.supplierId === supplierId) {
      setPrivateMsgs((prev) => [...prev, m]);
      if (tabRef.current !== "PRIVATE") setPrivateUnread((c) => c + 1);
    }
    setTimeout(scrollBottom, 0);
  }, [supplierId]);

  const { connection, reconnectNow } = useBidWebSocket(projectId, () => ({
    onHallMessage: pushMsg,
    onHallExchangeControl: (d) => { controlFromWsRef.current = true; setExchangeControl(d.control); },
    // R4：阶段离开 OPENING → 关闭输入（大厅互动仅在开标阶段开放）
    onStageChange: (d) => { if (d.to && d.to !== "OPENING") setStageClosed(true); },
    // 组建开标会话 → 解除输入闸（后端 SESSION_NOT_CREATED 的前端镜像；会话只建不删，翻转只升不降）
    onOpeningStarted: () => { setSessionOpen(true); },
  }));

  /** 返回本次 REST 页的最后一条消息 id（items 按时序升序），供 markRead 上报游标 */
  async function loadHistory(room: "PUBLIC" | "PRIVATE"): Promise<string | undefined> {
    const res = await openingHallApi.messages(projectId, {
      roomType: room,
      supplierId: room === "PRIVATE" ? supplierId : undefined,
      limit: 100,
    });
    const items: Msg[] = (res?.items || []).map((m: any) => ({
      id: m.id, senderId: m.senderId, senderRole: m.senderRole, senderName: m.senderName, content: m.content, createdAt: m.createdAt, roomType: m.roomType,
    }));
    // 与在途 socket 增量合并（按 id 去重）；fresh 只保留比服务端窗口最新一条还新的本地消息（Wave 5-5）
    const target = room === "PUBLIC" ? publicMsgs : privateMsgs;
    const maxIso = items[items.length - 1]?.createdAt;
    const fresh = target.filter((m) => !items.some((i) => i.id === m.id) && (!maxIso || m.createdAt > maxIso));
    const merged = [...items, ...fresh];
    if (room === "PUBLIC") setPublicMsgs(merged);
    else setPrivateMsgs(merged);
    setTimeout(scrollBottom, 0);
    return items[items.length - 1]?.id;
  }

  async function loadUnread() {
    const res = await openingHallApi.unread(projectId);
    setPublicUnread(res?.public ?? 0);
    setPrivateUnread(res?.private ?? 0);
  }

  /** 首屏挂载与 R3 重连补齐共用：重拉双聊天历史 + 未读，再对当前 tab 即时 markRead */
  const hydrate = useCallback(async () => {
    const [pub, priv] = await Promise.allSettled([loadHistory("PUBLIC"), loadHistory("PRIVATE")]);
    await loadUnread().catch(() => {});
    hydratedRef.current = true;
    // U2：默认停留 PUBLIC——未读即时清零，游标定在已加载末条
    if (tabRef.current === "PUBLIC") {
      setPublicUnread(0);
      await openingHallApi.markRead(projectId, "public", pub.status === "fulfilled" ? pub.value : undefined).catch(() => {});
    } else {
      setPrivateUnread(0);
      await openingHallApi.markRead(projectId, `supplier:${supplierId}`, priv.status === "fulfilled" ? priv.value : undefined).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, supplierId]);

  useEffect(() => { hydrate(); }, [hydrate]);

  // R3：断线后重连成功且已首次加载过 → 重跑 hydrate 补齐断线窗口。
  // 首次连接不算重连（此前无 wasConnected 判断，每次进页面 messages/unread/read 都拉两遍）
  useEffect(() => {
    if (connection !== "connected") return;
    if (wasConnectedRef.current && hydratedRef.current) hydrate();
    wasConnectedRef.current = true;
  }, [connection, hydrate]);

  async function switchTab(t: "PUBLIC" | "PRIVATE") {
    setTab(t);
    tabRef.current = t;
    if (t === "PUBLIC") {
      setPublicUnread(0);
      await openingHallApi.markRead(projectId, "public", publicMsgs[publicMsgs.length - 1]?.id).catch(() => {});
    } else {
      setPrivateUnread(0);
      await openingHallApi.markRead(projectId, `supplier:${supplierId}`, privateMsgs[privateMsgs.length - 1]?.id).catch(() => {});
    }
  }

  async function send() {
    const content = input.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      await openingHallApi.send(projectId, {
        roomType: tab,
        supplierId: tab === "PRIVATE" ? supplierId : undefined,
        content,
      });
      setInput("");
    } catch (e: any) {
      // U5：业务错误消息已由全局 API 层统一弹出，此处不重复提示。
      // 自愈（2026-11-17 生产反馈）：WS 控制事件丢失时本地 control 停留 OPEN——按服务端
      // 权威拒绝码同步本地态，输入即时禁用并显示正确提示词，不再重复撞墙
      if (e?.code === "EXCHANGE_MUTED") setExchangeControl("MUTED");
      else if (e?.code === "EXCHANGE_CLOSED") setExchangeControl("CLOSED");
      else if (e?.code === "HALL_CLOSED") setStageClosed(true);
    } finally {
      setSending(false);
    }
  }

  // 中文输入法组合期（isComposing / keyCode 229）的 Enter 是选词确认，不发送
  function onEnter(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || (e.nativeEvent as any).keyCode === 229) return;
    send();
  }

  // 时间格式：当天仅显示时刻，跨天带月日
  function fmtTime(iso: string): string {
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString("zh-CN")
      : d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  return (
    <div className="chat-panel">
      <div className="chat-panel__header">
        <div className="tabs">
          <span className="cp-tab-badge">
            <button type="button" className={`cp-tab${tab === "PUBLIC" ? " on" : ""}`} onClick={() => switchTab("PUBLIC")}>大厅公聊</button>
            {publicUnread > 0 && <span className="cp-badge">{publicUnread > 99 ? "99+" : publicUnread}</span>}
          </span>
          <span className="cp-tab-badge">
            <button type="button" className={`cp-tab${tab === "PRIVATE" ? " on" : ""}`} onClick={() => switchTab("PRIVATE")}>与主持人私聊</button>
            {privateUnread > 0 && <span className="cp-badge">{privateUnread > 99 ? "99+" : privateUnread}</span>}
          </span>
          {/* R10：连接态徽标；断开时给手动重连入口。
              三态用语与开评标交流抽屉、开标大厅、专家实时状态条统一（2026-11-30 文案裁定），
              悬浮说明沿用专家评标页横幅的两句话，把后果说出来 */}
          <span
            className={`conn conn-${connection}`}
            title={connection === "reconnecting" ? "实时连接中断，正在重连…" : connection === "disconnected" ? "实时连接已断开，显示的可能不是最新消息，请点「重连」" : undefined}
          >
            <span className="conn-dot" />
            {connection === "connected" ? "实时" : connection === "reconnecting" ? "正在重连…" : "已断开"}
            {connection === "disconnected" && (
              <button type="button" className="cp-reconnect" onClick={reconnectNow}>重连</button>
            )}
          </span>
        </div>
      </div>

      <div ref={listEl} className="msg-list">
        {current.length === 0 && <div className="empty">暂无消息</div>}
        {current.map((m) =>
          m.senderRole === "SYSTEM" ? (
            // 系统消息：居中提示条
            <div key={m.id} className="sys-tip">{m.content}</div>
          ) : (
            // 气泡式：己方右对齐（U3：按 senderId 判定），对方左对齐带头像
            <div key={m.id} className={`chat-row${m.senderId === userId ? " is-mine" : ""}`}>
              <div className={`avatar${m.senderRole === "HOST" ? " avatar-host" : ""}`}>{(m.senderName || "?").slice(0, 1)}</div>
              <div className="bubble-col">
                <div className="meta">{m.senderName} · {fmtTime(m.createdAt)}</div>
                <div className="bubble">{m.content}</div>
              </div>
            </div>
          ),
        )}
      </div>

      {!canSend && <div className="muted-hint">{controlHint}</div>}
      <div className="input-row">
        {/* keydown 而非 keyup：Chromium compositionend 先于 keyup，keyup 时 isComposing 已失效 */}
        <input
          className="cp-input"
          value={input}
          disabled={!canSend}
          maxLength={2000}
          placeholder="输入消息（Enter 发送）"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") onEnter(e); }}
        />
        <button type="button" className="cp-send" disabled={!canSend || !input.trim() || sending} onClick={send}>
          {sending ? "发送中…" : "发送"}
        </button>
      </div>
    </div>
  );
}
