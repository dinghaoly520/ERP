"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { CaOpeningDecryptCard } from "@/components/ca-opening-decrypt-card";
import { CaOpeningConfirmButton } from "@/components/ca-opening-confirm-button";
import { CaBidReuploadCard } from "@/components/ca-bid-reupload-card";
import { ProjectNotFound, PROJECT_LIST_HREF } from "@/components/project-not-found";
import { toast } from "sonner";
import dayjs from "dayjs";
import { Check, CloudOff, Clock, Lock, MessageSquareOff, TriangleAlert, User, Wifi } from "lucide-react";
import { bidApi } from "@/lib/api/bid";
import { supplierApi, type OpeningRecordRow } from "@/lib/api/supplier";
// A-113：唱标字段动态渲染辅助（后端 opening-field-config.util.ts 的渲染镜像，含法定四列本页固定口径）
import {
  resolveOpeningFields,
  openingColumnLabel,
  openingColumnWidth,
  openingRecordCell,
  otherOpeningRows,
  formatOpeningAmount,
  formatBidSubmissionPrice,
  type OpeningFieldDef,
} from "@/lib/opening-fields";
import { openingHallApi } from "@/lib/api/opening-hall";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useBidWebSocket } from "@/hooks/use-bid-websocket";
import { ChatPanel } from "@/components/chat-panel";
import { EmptyState, SpButton, SpDialog, SpTextarea, LoadingBlock } from "@/components/ui";
import "@/styles/pages/opening.css";
import "@/styles/pages/bid-components.css"; // ChatPanel（chat-panel / cp-*）样式

/** 唱标总表「状态」列短标签——BidOpeningRecord.confirmStatus 为 String 列（非 ConfirmStatus 枚举，
 *  该枚举属 BidSupplier.confirmStatus），实际写入域为中文状态：待供应商确认/供应商已确认/供应商提出异议/
 *  异议已处理-确认/异议已处理-退回，另有 legacy「待确认」与封拍卖轨建录 PENDING；未知值原串直出，不静默吞信息 */
const OPENING_CONFIRM_LABELS: Record<string, string> = {
  待供应商确认: "待确认",
  供应商已确认: "已确认",
  供应商提出异议: "有异议",
  "异议已处理-确认": "异议后确认",
  "异议已处理-退回": "异议后退回",
  待确认: "待确认",
  PENDING: "待确认",
  缺席视为确认: "缺席确认",
};

/** 解密状态枚举→中文标签（bidSupplier.decryptStatus：PENDING/RUNNING/SUCCESS/DANGER——显示层用，逻辑判定保留英文） */
const DECRYPT_STATUS_LABEL: Record<string, string> = {
  PENDING: "待解密",
  RUNNING: "解密中",
  SUCCESS: "解密成功",
  DANGER: "解密异常",
};

export default function OpeningHallPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;
  const router = useRouter();
  // U3：ChatPanel 的 userId 取登录用户 User.id（消息 senderId = actor.userId，非 Supplier.id）
  const auth = useAuth();

  const [project, setProject] = useState<any>(null);
  const [record, setRecord] = useState<any>(null);
  const [records, setRecords] = useState<OpeningRecordRow[]>([]);
  // A-113：本项目唱标字段配置（随公开唱标表端点附带；开标前端点 400 → null，渲染处回退默认四列）
  const [fieldConfig, setFieldConfig] = useState<OpeningFieldDef[] | null>(null);
  const [checkedInAt, setCheckedInAt] = useState<string | null>(null);
  const [onlineCount, setOnlineCount] = useState(0);
  const [decryptStatus, setDecryptStatus] = useState<string>("");
  const [supplierId, setSupplierId] = useState("");
  const [supplierName, setSupplierName] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [loadErrorMsg, setLoadErrorMsg] = useState("");
  // 卡片右上角的「刷新」点了几次：每点一次，「开标期补传」入口重新判一次（2026-12-03 用户裁定——
  // 平台恢复、证书重新绑定以后，不用重新打开页面，点「刷新」入口就会亮）
  const [reuploadRecheck, setReuploadRecheck] = useState(0);
  // 读过了、确实没有项目（项目编号不存在，接口回 200 不带数据）：出空态。
  // 首屏项目本来就是空的，不能只看「项目为空」——那会先闪一下空态
  const [projectMissing, setProjectMissing] = useState(false);
  const [profileError, setProfileError] = useState(false);
  // 首屏读取还没完成。初值就是 true：第一帧先出「加载中…」，项目读回来再出大厅。
  // 原来初值是 false——一进页面先画大厅外壳（标题「加载中…」、空卡片、聊天栏），数据回来再填；
  // 项目编号不存在时会先闪一下外壳，外壳里的聊天面板还会抢着发请求、失败后弹红色提示
  const [bootstrapping, setBootstrapping] = useState(true);
  // 异议弹窗（ElMessageBox.prompt 的样式化等价）：textarea + 必填校验
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeSubmitting, setDisputeSubmitting] = useState(false);

  // ── 聊天栏拖拽调宽：null = 默认比例（未拖过/已重置）；数值 = 用户拖定的像素宽（localStorage 持久化）──
  const [chatW, setChatW] = useState<number | null>(null);
  const hallRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const chatWRef = useRef<number | null>(null); // 落盘镜像：pointerup 与最后一次 move 可能同批，闭包读 state 会滞后
  const CHAT_W_KEY = "opening-hall-chat-w";
  const CHAT_W_MIN = 300;
  // 挂载后恢复上次宽度（放 effect 避免 SSR 水合不一致）
  useEffect(() => {
    const v = Number(localStorage.getItem(CHAT_W_KEY));
    if (Number.isFinite(v) && v >= CHAT_W_MIN) setChatW(v);
  }, []);
  function clampChatW(w: number, hallRect: DOMRect): number {
    return Math.min(Math.round(hallRect.width * 0.6), Math.max(CHAT_W_MIN, Math.round(w)));
  }
  function onResizeStart(e: React.PointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成事件无捕获也不影响：move 仍派发至把手 */ }
    document.body.classList.add("hall-resizing");
  }
  function onResizeMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current || !hallRef.current) return;
    const rect = hallRef.current.getBoundingClientRect();
    const w = clampChatW(rect.right - e.clientX, rect);
    chatWRef.current = w;
    setChatW(w);
  }
  function onResizeEnd() {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    document.body.classList.remove("hall-resizing");
    if (chatWRef.current != null) localStorage.setItem(CHAT_W_KEY, String(chatWRef.current));
  }
  function resetChatW() {
    chatWRef.current = null;
    setChatW(null);
    localStorage.removeItem(CHAT_W_KEY);
  }
  function onResizeKey(e: React.KeyboardEvent<HTMLDivElement>) {
    // 键盘可达：← 右列加宽（把手左移）、→ 右列收窄；±24px。默认态基值取右列实测宽（而非视口一半，避免首按跳变）
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const hall = hallRef.current;
    if (!hall) return;
    const rect = hall.getBoundingClientRect();
    const rightEl = hall.querySelector<HTMLElement>(":scope > .right");
    const cur = chatW ?? (rightEl ? Math.round(rightEl.getBoundingClientRect().width) : Math.round(rect.width / 2));
    setChatW(clampChatW(cur + (e.key === "ArrowLeft" ? 24 : -24), rect));
  }

  // bootstrap 在 await 后要读最新 loadError/project——React 状态异步，用 ref 镜像
  const loadErrorRef = useRef(false);
  const projectRef = useRef<any>(null);
  const loadErrorMsgRef = useRef("");

  const stage: string = project?.stage ?? "";
  const isOpening = stage === "OPENING";

  /** 投递报价显示文本（P1-C：与唱标总表同口径——千分位+元 / 带单位原文直出；
      dual-v2 单位提示 → 「153.95 万元」，2026-09-14） */
  const submittedPriceText = formatBidSubmissionPrice(
    record?.submitted?.bidPrice,
    record?.submitted?.bidPriceInYuan,
    record?.submitted?.bidPriceUnit,
  );

  async function refresh() {
    // 失败保留上次成功数据（P1-8：勿抹成 null 令开标记录区静默消失）；首屏（project 为空）时由错误态 + 刷新展示
    try {
      const [p, recRes, list] = await Promise.all([
        bidApi.getProject(projectId),
        supplierApi.getOpeningRecord(projectId)
          .then((r: unknown) => {
            setRecord(r);
            // 初始化 decryptStatus（后端权威值——WS 事件仅做后续更新，刷新后不初始化会致
            // DANGER 态补传卡不显示/SUCCESS 态误标已解密）
            const rr = r as { decryptResult?: string; decryptStatus?: string } | null;
            if (rr?.decryptStatus) setDecryptStatus(rr.decryptStatus);
            else if (rr?.decryptResult) setDecryptStatus(rr.decryptResult === '解密成功' ? 'SUCCESS' : rr.decryptResult);
          })
          .catch(() => { /* 拉取失败保留上次成功记录 */ }),
        // 读唱标记录列表：不是本项目投标人（403）、开标还没开始（400）都是接口的正常答复——项目编号不存在时
        // 也是 403（先查名册）。声明这两类状态码是预期内的，接口层不再弹提示；失败照旧置空列表、页面不报错。
        // 服务异常、断网不在此列，照常提示——总表空着却不吭声，开标现场会以为没有人被唱标
        supplierApi.getOpeningRecords(projectId, { silentStatuses: [400, 403] }).catch(() => null),
      ]);
      setProject(p);
      setProjectMissing(!p);
      setRecords(list?.records ?? []);
      setFieldConfig(list?.fieldConfig?.fields ?? null);
      setLoadError(false);
      loadErrorRef.current = false;
      projectRef.current = p;
    } catch (e: any) {
      setLoadError(true);
      loadErrorRef.current = true;
      const msg = e instanceof ApiError ? e.message : e?.message || "加载开标大厅数据失败";
      setLoadErrorMsg(msg);
      loadErrorMsgRef.current = msg;
    }
  }

  /** @returns 是否加载失败（profileError）——供 retryProfile/bootstrap 提示 */
  async function loadProfile(): Promise<boolean> {
    try {
      const profile = await supplierApi.getProfile();
      setSupplierId(profile?.id ?? "");
      setSupplierName(profile?.name ?? "");
      const err = !profile?.id;
      setProfileError(err);
      return err;
    } catch {
      setProfileError(true);
      return true;
    }
  }

  /** 读不到供应商身份时右侧那一块的「刷新」。说「大厅交流」不说「会话」——面板里的「会话」指开标会话（2026-12-04） */
  async function retryProfile() {
    setProfileError(false);
    const err = await loadProfile();
    if (err) toast.error("供应商身份信息加载失败，大厅交流暂不可用");
  }

  /** 首屏加载逻辑：挂载与「刷新」共用 */
  async function bootstrap() {
    setBootstrapping(true);
    try {
      await Promise.all([loadProfile(), refresh(), loadPresence()]);
    } finally {
      // 读取途中抛了错也要撤掉首屏标记，否则页面停在「加载中…」
      setBootstrapping(false);
    }
    if (loadErrorRef.current && !projectRef.current) toast.error(loadErrorMsgRef.current);
  }

  async function loadPresence() {
    const res = await openingHallApi.presence(projectId).catch(() => null);
    if (res) {
      setOnlineCount(res.onlineCount ?? 0);
      // B4-1（2026-09-30）：签到状态服务端权威——此前仅本地 state，刷新/重进大厅徽标丢失、
      // 按钮重现（后端 presence 已下发 myCheckInAt）
      if (res.myCheckInAt) setCheckedInAt(res.myCheckInAt);
    }
  }

  async function checkIn() {
    try {
      const res = await openingHallApi.checkIn(projectId);
      setCheckedInAt(res?.checkInAt ?? null);
      toast.success("签到成功");
    } catch {
      // U5：业务错误消息已由全局 API 层统一弹出，此处不重复提示
    }
  }

  // A-114 开标确认电子签名（口令弹窗 → 解锁 U盾 → canonical 签名 → 提交）已随 mock U盾轨
  // 下线（2026-10-13）；开标记录确认/补签已由 dual-v3（SCCA）轨恢复（CaOpeningConfirmButton）。异议通道不受影响。

  async function submitDispute() {
    const reason = disputeReason.trim();
    if (!reason) return; // 输入校验：请填写异议原因
    setDisputeSubmitting(true);
    try {
      await supplierApi.disputeOpening(projectId, reason);
      toast.success("异议已提交，请等待主持人处理");
      setDisputeOpen(false);
      setDisputeReason("");
      await refresh();
    } catch {
      // U5：业务错误消息已由全局 API 层统一弹出，此处不重复提示
    } finally {
      setDisputeSubmitting(false);
    }
  }

  // 实时事件 → UI：阶段流转/唱标更新→refresh；解密仅认本司；在场计数直写；
  // 异议处理结果 toast（确认/退回）。handlers 每渲染取最新闭包（详见 use-bid-websocket.ts）
  // X-P2-09/SUP-P3-06：接回 connection/reconnectNow——重连即全量补拉（断连窗口错过的事件
  // 此前无任何补偿），顶栏渲染连接徽标与手动刷新按钮（对齐 :3007 任务板 O5/O6 口径）
  const { connection: wsConnection, reconnectNow: wsReconnectNow } = useBidWebSocket(projectId, () => ({
    onReconnected: () => {
      refresh().catch(() => {});
    },
    // refresh 内部已 try/catch（失败置标志、保留上次数据），.catch 仅作兜底，避免 unhandled rejection
    onStageChange: () => {
      refresh().catch(() => {});
    },
    onDecryptStatus: (d) => {
      // SUP-P3-02：载荷 supplierId 是 BidSupplier 行 id——此前比对 Supplier.id（profile.id）
      // 恒不相等、解密状态永不实时更新（只能靠 refresh 兜底）；本司行 id 从开标记录取
      const myRowId = record?.bidSupplierId;
      if (myRowId ? d.supplierId === myRowId : d.supplierId === supplierId) setDecryptStatus(d.decryptStatus);
    },
    onHallPresence: (d) => {
      setOnlineCount(d.onlineCount);
    },
    onOpeningDisputeResolved: (d) => {
      toast.info(d.confirm ? `异议已处理（确认）：${d.result}` : `异议已处理（退回）：${d.result}`);
      refresh().catch(() => {});
    },
    // 唱标录入/更新 → 实时刷新开标记录（此前无此事件，唱标后供应商页不更新，只能手动刷新）
    onOpeningRecordUpdated: () => {
      refresh().catch(() => {});
    },
  }));

  useEffect(() => {
    bootstrap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A-113：两表同一 config 渲染——公开总表列序（config 缺失回退默认四列=现状渲染）、
  // 本司对比区动态字段增显行（仅 config 动态键且有值；无密封源不做比对，仅展示）。
  // 必须位于下方错误态 early return 之前——否则「失败→刷新成功」两次渲染 hooks 数量
  // 不一致，React 运行时崩溃（2026-11-05 :3004 排查实录）
  const tableFields = useMemo(() => resolveOpeningFields(fieldConfig), [fieldConfig]);
  const myOtherRows = useMemo(() => otherOpeningRows(tableFields, record), [tableFields, record]);

  // 首屏加载失败（尚无项目数据）：错误态 + 刷新
  if (loadError && !project) {
    return (
      <div className="hall">
        <div className="hall-error">
          <EmptyState role="alert" icon={CloudOff} title={loadErrorMsg || "加载开标大厅数据失败"}>
            <SpButton variant="primary" loading={bootstrapping} onClick={bootstrap}>
              刷新
            </SpButton>
          </EmptyState>
        </div>
      </div>
    );
  }

  // 首屏读取中：只出「加载中…」，项目读回来再出大厅。排在错误态之后：点「刷新」时人留在错误块上，
  // 不在两块之间来回闪。条件带着「还没有项目数据」这一半：开标中由实时消息触发的刷新不置首屏标记，
  // 已有大厅数据时也不该被加载块挡住
  if (bootstrapping && !project) {
    return (
      <div className="hall">
        <div className="hall-error">
          <LoadingBlock />
        </div>
      </div>
    );
  }

  // 读不到项目、接口又没报错（项目编号不存在）：空态。此前停在「加载中…」，大厅是空壳
  if (projectMissing) {
    return (
      <div className="hall">
        <div className="hall-error">
          <ProjectNotFound onGoToList={() => router.push(PROJECT_LIST_HREF)} />
        </div>
      </div>
    );
  }

  // 后端/种子数据实际写入 '待供应商确认'（bid.service.ts），旧页兼容 '待确认'，两者都接受
  // 确认/补签电子签名：mock 轨已下线，由 dual-v3 轨承载（A-114，见上）；异议在待确认态开放，不受影响
  const canDispute = isOpening && !!record && (record.confirmStatus === "待确认" || record.confirmStatus === "待供应商确认");

  return (
    <div className="hall" ref={hallRef} style={chatW != null ? ({ "--chat-w": `${chatW}px` } as React.CSSProperties) : undefined}>
      <div className="left">
        <section className="hall-card">
          <header className="hall-card__header">
            <div className="head">
              <span className="name">{project?.name || "加载中…"}</span>
              <div className="meta">
                {/* C9（第四波）：解密窗口剩余倒计时——数据源同端 getProject.openingSession（旧实现不显示，供应商只能干等窗口状态） */}
                {isOpening && (project as any)?.openingSession?.decryptWindowEnd && (
                  <span className="presence">
                    <Clock size={14} strokeWidth={2} />
                    {new Date((project as any).openingSession.decryptWindowEnd).getTime() <= Date.now()
                      ? "解密窗口已结束"
                      : `解密窗口剩余 ${Math.max(0, Math.ceil((new Date((project as any).openingSession.decryptWindowEnd).getTime() - Date.now()) / 60000))} 分钟`}
                  </span>
                )}
                {/* 在线数：图标 + 等宽数字，左对齐（开标阶段状态由签到按钮/阶段提示条/聊天禁言条表达，不再单设徽标） */}
                <span className="presence">
                  <User size={14} strokeWidth={2} />
                  在线 <b className="num">{onlineCount}</b> 家
                </span>
                {/* X-P2-09/SUP-P3-06：连接状态徽标 + 手动刷新（断连期间数据静默陈旧，此前无任何指示）。
                    三态用语与其他四处实时连接徽标统一（2026-11-30 文案裁定）；悬浮说明把后果说出来 */}
                <span
                  className="presence"
                  style={{ color: wsConnection === "connected" ? undefined : "var(--danger)" }}
                  title={wsConnection === "reconnecting" ? "实时连接中断，正在重连…" : wsConnection === "disconnected" ? "实时连接已断开，显示的可能不是最新数据，请点「刷新」" : undefined}
                >
                  <Wifi size={14} strokeWidth={2} />
                  {wsConnection === "connected" ? "实时" : wsConnection === "reconnecting" ? "正在重连…" : "已断开"}
                </span>
                <button type="button" className="neu-btn-xs" onClick={() => { wsReconnectNow(); setReuploadRecheck((n) => n + 1); refresh().catch(() => {}); }}>
                  刷新
                </button>
              </div>
            </div>
          </header>

          <div className="hall-card__body">
            <table className="hall-desc">
              <tbody>
                {/* 2026-10-15 文案精简：解密状态+确认状态合并为一行汇总徽标区 */}
                <tr>
                  <th>状态</th>
                  <td>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="hall-tag hall-tag--sm" style={{
                        background: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 12%, transparent)`,
                        borderColor: `color-mix(in oklch, ${decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)"} 30%, transparent)`,
                        color: decryptStatus === "SUCCESS" ? "var(--success)" : decryptStatus === "DANGER" ? "var(--danger)" : "var(--warning)",
                      }}>
                        {DECRYPT_STATUS_LABEL[decryptStatus] ?? (decryptStatus || record?.decryptResult || "待解密")}
                      </span>
                      {record && (
                        <span className="hall-tag hall-tag--sm" style={{
                          background: `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 12%, transparent)`,
                          borderColor: `color-mix(in oklch, ${record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)"} 30%, transparent)`,
                          color: record.confirmStatus === "供应商已确认" ? "var(--success)" : "var(--warning)",
                        }}>
                          {OPENING_CONFIRM_LABELS[record.confirmStatus] ?? record.confirmStatus}
                        </span>
                      )}
                      {record?.confirmSignature && (
                        <span className="hall-tag hall-tag--sm gap-1 bg-[color-mix(in_oklch,var(--success)_12%,transparent)] border-[color-mix(in_oklch,var(--success)_30%,transparent)] text-success"
                          title={`已电子签名 · ${record.confirmSignature.algorithm ?? "SM2/SM3"}${record.confirmSignature.verifiedAt ? ` · ${dayjs(record.confirmSignature.verifiedAt).format("MM-DD HH:mm")}` : ""}`}>
                          <Lock size={11} strokeWidth={1.75} /> 签名
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
                {/* 对比行：✓/⚠ 图标代文字徽标（悬浮 title 显示详情） */}
                <tr>
                  <th>投标报价</th>
                  <td>
                    <span className={record?.submitted?.priceMismatch ? "mismatch" : undefined}>
                      {formatOpeningAmount(record?.amount, record?.amountUnit)}
                    </span>
                    {record?.submitted?.priceMismatch ? (
                      <span className="hall-tag hall-tag--sm hall-tag--warning-plain ml-1.5">唱标 ≠ 投递 {submittedPriceText}</span>
                    ) : record?.submitted?.bidPrice ? (
                      <span className="hall-tag hall-tag--sm ml-1.5 bg-[color-mix(in_oklch,var(--success)_12%,transparent)] border-[color-mix(in_oklch,var(--success)_30%,transparent)] text-success">与投递一致</span>
                    ) : null}
                  </td>
                </tr>
                <tr>
                  <th>交货工期</th>
                  <td>
                    <span className={record?.submitted?.periodMismatch ? "mismatch" : undefined}>
                      {record?.period || "—"}
                    </span>
                    {record?.submitted?.periodMismatch ? (
                      <span className="hall-tag hall-tag--sm hall-tag--warning-plain ml-1.5">唱标 ≠ 投递 {record?.submitted?.deliveryPeriod || "—"}</span>
                    ) : record?.submitted?.deliveryPeriod ? (
                      <span className="hall-tag hall-tag--sm ml-1.5 bg-[color-mix(in_oklch,var(--success)_12%,transparent)] border-[color-mix(in_oklch,var(--success)_30%,transparent)] text-success">与投递一致</span>
                    ) : null}
                  </td>
                </tr>
                <tr>
                  <th>质量承诺</th>
                  <td>
                    <span
                      className={
                        record?.submitted?.qualityCommitment && record?.qualityTarget != null && record.qualityTarget !== record.submitted.qualityCommitment
                          ? "mismatch"
                          : undefined
                      }
                    >
                      {record?.qualityTarget || "—"}
                    </span>
                    {record?.submitted?.qualityCommitment && record?.qualityTarget != null && record.qualityTarget !== record.submitted.qualityCommitment ? (
                      <span className="hall-tag hall-tag--sm hall-tag--warning-plain ml-1.5">唱标 ≠ 投递 {record.submitted.qualityCommitment}</span>
                    ) : record?.submitted?.qualityCommitment ? (
                      <span className="hall-tag hall-tag--sm ml-1.5 bg-[color-mix(in_oklch,var(--success)_12%,transparent)] border-[color-mix(in_oklch,var(--success)_30%,transparent)] text-success">与投递一致</span>
                    ) : null}
                  </td>
                </tr>
                {/* A-113：动态唱标字段增显区（仅 config 含动态键且有值时渲染；无法定密封源不比对，仅展示） */}
                {myOtherRows.length > 0 && (
                  <>
                    <tr className="hall-desc__group">
                      <th colSpan={2}>其他唱标字段</th>
                    </tr>
                    {myOtherRows.map((r) => (
                      <tr key={r.key}>
                        <th>{r.label}</th>
                        <td>{r.value}</td>
                      </tr>
                    ))}
                  </>
                )}
                {record?.handleResult && (
                  <tr>
                    <th>异议处理结果</th>
                    <td>{record.handleResult}</td>
                  </tr>
                )}
              </tbody>
            </table>

            <div className="actions">
              {isOpening && !checkedInAt ? (
                <SpButton variant="primary" onClick={checkIn}>
                  签到
                </SpButton>
              ) : checkedInAt ? (
                <span className="hall-tag hall-tag--info">已签到 {new Date(checkedInAt).toLocaleTimeString("zh-CN")}</span>
              ) : null}
              {/* dual-v3 解密（v3 轨；已解密→禁用态，状态可见不隐藏）+ DANGER 态补传按钮（同行同族） */}
              {isOpening && (record?.submitted as any)?.envelopeVersion === 'dual-v3'
                && String(decryptStatus).toUpperCase() !== 'DANGER' && (
                <CaOpeningDecryptCard
                  projectId={projectId}
                  onDecrypted={() => refresh()}
                  done={String(decryptStatus).toUpperCase() === 'SUCCESS' || record?.decryptResult === '解密成功'}
                />
              )}
              {isOpening && (record?.submitted as any)?.envelopeVersion === 'dual-v3'
                && String(decryptStatus).toUpperCase() === 'DANGER' && (
                <CaBidReuploadCard projectId={projectId} recheck={reuploadRecheck} onReuploaded={() => refresh()} />
              )}
              {canDispute && !record?.handleResult && (
                <SpButton warning onClick={() => setDisputeOpen(true)}>
                  提出异议
                </SpButton>
              )}
              {/* 异议退回后（record 回待供应商确认 + handleResult 在）——确认按钮改文案提示裁决 */}
              {/* dual-v3 确认唱标（办法§30 开标记录经投标人确认；2026-10-14 补接线） */}
              {canDispute && (record?.submitted as any)?.envelopeVersion === 'dual-v3' && (
                <CaOpeningConfirmButton
                  projectId={projectId}
                  onConfirmed={() => refresh()}
                  overrideLabel={record?.handleResult ? '接受裁决并确认' : undefined}
                />
              )}
            </div>
            {!isOpening && stage && <div className="stage-hint">大厅互动仅在开标阶段开放。</div>}
          </div>
        </section>

        {/* 唱标记录总表：自开标起向本项目全体投标人公开（《电子招标投标办法》第30条），
             WS opening:record:updated → refresh() 实时更新；本司行按 bidSupplierId 高亮 */}
        <section className="hall-card records-card">
          <header className="hall-card__header">
            <div className="records-head">
              <span className="records-title">唱标记录（全部投标人）</span>
              <span className="records-count">{records.length} 条</span>
            </div>
          </header>
          <div className="hall-card__body">
            <table className="hall-table">
              <thead>
                <tr>
                  <th className="col-supplier w-supplier">供应商</th>
                  {/* A-113：字段列按项目配置渲染（法定列沿用既有标签/列宽/取值，动态列取 customFields 空显 '—'） */}
                  {tableFields.map((f) => (
                    <th key={f.key} className={openingColumnWidth(f)}>
                      {openingColumnLabel(f)}
                    </th>
                  ))}
                  <th className="w-status">状态</th>
                </tr>
              </thead>
              <tbody>
                {records.map((row) => (
                  <tr key={row.id}>
                    <td className="col-supplier w-supplier">
                      <span>{row.supplierName}</span>
                      {row.bidSupplierId === record?.bidSupplierId && (
                        <span className="hall-tag hall-tag--sm hall-tag--info self-tag">本司</span>
                      )}
                    </td>
                    {tableFields.map((f) => (
                      <td key={f.key} className={openingColumnWidth(f)}>
                        {/* P1-1：法定金额列归一展示（裸数字千分位+元、带单位原文直出）；
                            dual-v2 行按 amountUnit 直出「153.95 万元」——公开表与本司区同口径（2026-09-14）；其余列取值口径不变 */}
                        {f.key === "amount"
                          ? formatOpeningAmount(openingRecordCell(f, row), row.amountUnit)
                          : openingRecordCell(f, row)}
                      </td>
                    ))}
                    <td className="w-status">{OPENING_CONFIRM_LABELS[row.confirmStatus] ?? row.confirmStatus}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {records.length === 0 && <div className="hall-table-empty">暂无唱标记录（开标后实时展示）</div>}
          </div>
        </section>
      </div>

      {/* 拖拽把手：左右拖调聊天栏宽，双击重置，←/→ 键盘微调（≤960px 纵排隐藏） */}
      <div
        className="hall-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整聊天栏宽度（双击重置）"
        tabIndex={0}
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        onDoubleClick={resetChatW}
        onKeyDown={onResizeKey}
      >
        <span className="hall-resizer__grip" />
      </div>

      <div className="right">
        {supplierId ? (
          <ChatPanel projectId={projectId} supplierId={supplierId} supplierName={supplierName} userId={auth.user?.id ?? ""} stage={stage} sessionReady={!!(project as any)?.openingSession} sessionEnded={!!(project as any)?.openingSession?.handoverAt} initialControl={(project as any)?.openingSession?.exchangeControl ?? "OPEN"} />
        ) : profileError ? (
          <section className="hall-card">
            <div className="hall-card__body">
              <EmptyState role="alert" icon={MessageSquareOff} title="大厅交流暂不可用">
                <SpButton variant="primary" onClick={retryProfile}>
                  刷新
                </SpButton>
              </EmptyState>
            </div>
          </section>
        ) : (
          <section className="hall-card">
            <div className="hall-card__body">
              <div className="empty">正在加载大厅交流…</div>
            </div>
          </section>
        )}
      </div>

      {/* 提出开标异议（ElMessageBox.prompt 等价：textarea + 必填校验） */}
      <SpDialog
        open={disputeOpen}
        onClose={() => setDisputeOpen(false)}
        title="提出开标异议"
        icon={MessageSquareOff}
        footer={
          <div className="neu-btn-group">
            <SpButton onClick={() => setDisputeOpen(false)}>取消</SpButton>
            <SpButton variant="primary" loading={disputeSubmitting} disabled={!disputeReason.trim()} onClick={submitDispute}>
              提交
            </SpButton>
          </div>
        }
      >
        <SpTextarea
          value={disputeReason}
          onChange={(e) => setDisputeReason(e.target.value)}
          placeholder="请输入异议原因"
          autoFocus
        />
        {!disputeReason.trim() && <p className="mt-2 text-xs text-warning">请填写异议原因</p>}
      </SpDialog>
    </div>
  );
}
