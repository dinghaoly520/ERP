'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquareQuote, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { openingHallApi } from '@/lib/opening-hall';
import { useBidWebSocket } from '@/hooks/use-bid-websocket';
import { NeuSelect } from '@/components/neu-select';
import type {
  HallMessagePayload,
  HallPresenceUpdatePayload,
  HallCheckinPayload,
  HallExchangeControlPayload,
  StageChangePayload,
} from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';

type Msg = { id: string; senderRole: string; senderName: string; content: string; createdAt: string };
type Session = { supplierId: string; supplierName: string; checkInAt: string | null; unread: number };

/** 主持人常用语：按开标流程阶段分组，点击填入输入框（可再编辑后发送）。
 *  措辞口径：解密由开标主持人统一执行（单条/批量解密 + 解密窗口），投标人只留意结果，
 *  故解密组均为「主持人解密」视角，不得写成「请各家完成解密」。
 *  投标方提交的文件称谓按采购方式取词（bidDocumentLabel：招标方式「标书」、其余「响应文件」），
 *  随项目的 documentLabel 传入、组内逐条代入。 */
/** 内置常用语：每条带稳定 id（分组序号:条目序号）。主持人删除的内置语按 id 记，不按原文记——
 *  原文会随文件称谓（标书／响应文件）和改措辞变，按原文记曾让删过的常用语改字后重新出现、旧原文成为无主条目。
 *  新增内置语一律加在分组末尾，别插在中间（id 按位置定）。 */
function hostPhrases(doc: string): { label: string; items: { id: string; text: string }[] }[] {
  return [
  {
    label: '开场签到',
    items: [
      { id: '0:0', text: '各位投标人，本项目开标会现在开始，请各家确认在线并签到。' },
      { id: '0:1', text: '请尚未签到的投标人尽快完成签到，开标时间即将到来。' },
      { id: '0:2', text: `签到已完成，感谢各家准时参加，现在进入${doc}解密环节。` },
    ],
  },
  {
    label: '文件解密',
    items: [
      { id: '1:0', text: `现在进入${doc}解密环节，将由主持人对各家的${doc}进行统一解密，请各家留意解密结果。` },
      { id: '1:1', text: `正在对各家的${doc}进行解密，请各家耐心等待并留意本公司的解密状态。` },
      { id: '1:2', text: `全部${doc}解密完成，现在进入唱标环节。` },
      { id: '1:3', text: '个别投标人文件解密异常，工作人员正在处理，请相关单位耐心等待。' },
      { id: '1:4', text: '解密窗口即将关闭，请各家留意解密结果，如有疑问请及时联系工作人员。' },
    ],
  },
  {
    label: '唱标',
    items: [
      { id: '2:0', text: '现在开始唱标，请各家投标人仔细核对唱标内容。' },
      { id: '2:1', text: `唱标完毕，请各家确认唱标内容与${doc}是否一致。` },
    ],
  },
  {
    label: '异议处理',
    items: [
      { id: '3:0', text: '如对唱标内容有异议，请在异议窗口内通过平台提交，我们将依规处理。' },
      { id: '3:1', text: '异议已收到，工作人员正在核实，请稍候。' },
      { id: '3:2', text: '异议已处理完毕，感谢各家配合。' },
    ],
  },
  {
    label: '结束离场',
    items: [
      { id: '4:0', text: '本次开标会各项议程已全部完成，感谢各位投标人参与，开标会到此结束。' },
      { id: '4:1', text: '开标记录已生成，请各家确认后离场，谢谢。' },
    ],
  },
  {
    label: '通用',
    items: [
      { id: '5:0', text: '请各位投标人保持在线，不要关闭会场。' },
      { id: '5:1', text: '如遇平台问题，请及时通过会场交流联系工作人员。' },
      { id: '5:2', text: '会场纪律提醒：请勿在会场内发布与开标无关的内容。' },
    ],
  },
  ];
}

/** 自定义常用语持久化（浏览器本地）：custom = 用户新增条目；hiddenBuiltin = 被删除的内置语 id（v2）。
 *  v1 存的是原文：首载按当前内置语（标书／响应文件／旧写法「投标文件」三种称谓各渲染一遍）对一次，对得上的转成 id，对不上的丢弃。 */
const PHRASES_STORAGE_KEY = 'bid-portal.host-phrases.v2';
const PHRASES_STORAGE_KEY_V1 = 'bid-portal.host-phrases.v1';
type CustomPhrase = { label: string; text: string };
type PhraseStore = { custom: CustomPhrase[]; hiddenBuiltin: string[] };
type PhraseItem = { id: string; text: string; builtin: boolean };

/** v1 原文 → v2 id：同一位置在不同称谓下的几种写法都认 */
function migrateHiddenTexts(texts: string[]): string[] {
  const byText = new Map<string, string>();
  for (const doc of ['响应文件', '标书', '投标文件']) {
    hostPhrases(doc).forEach(g => g.items.forEach(it => byText.set(it.text, it.id)));
  }
  return texts.map(t => byText.get(t)).filter((id): id is string => !!id);
}
/** 未读红角标（微信式圆形数字胶囊，99+ 封顶）——2026-11-17 会场交流改造：
 *  原私聊未读仅文字 ●n 且 tab/会话行皆无醒目提示，报告人漏看私聊（生产反馈#2）。 */
function UnreadBadge({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span className="flex h-[16px] min-w-[16px] flex-none items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[9px] font-extrabold leading-none text-white">
      {n > 99 ? '99+' : n}
    </span>
  );
}


/** 内凹按压态分段控件样式（与 supervision-view 共用） */
export const SEG_ACTIVE = 'rounded-[7px] px-2 py-1 text-xs font-semibold text-[color:var(--foreground)] bg-[oklch(0.92_0.012_258)] shadow-[inset_2px_2px_5px_oklch(0.55_0.03_258_/_0.18),inset_-2px_-2px_5px_oklch(1_0_0_/_0.6)] transition-all';

export function ExchangeDrawer({ projectId, initialStageClosed, sessionActive = true, sessionEnded = false, documentLabel }: { projectId: string; initialStageClosed?: boolean; sessionActive?: boolean; sessionEnded?: boolean; documentLabel?: string }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'PUBLIC' | 'PRIVATE'>('PUBLIC');
  const [activeSupplier, setActiveSupplier] = useState<Session | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [publicMsgs, setPublicMsgs] = useState<Msg[]>([]);
  const [privateMsgs, setPrivateMsgs] = useState<Msg[]>([]);
  const [publicUnread, setPublicUnread] = useState(0);
  const [roster, setRoster] = useState<HallPresenceUpdatePayload['onlineSuppliers']>([]);
  const [control, setControl] = useState<'OPEN' | 'MUTED' | 'CLOSED'>('OPEN');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [showPhrases, setShowPhrases] = useState(false);
  const [customPhrases, setCustomPhrases] = useState<CustomPhrase[]>([]);
  const [hiddenBuiltin, setHiddenBuiltin] = useState<string[]>([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newLabel, setNewLabel] = useState('自定义');
  const [newText, setNewText] = useState('');
  const [checkins, setCheckins] = useState<Record<string, string>>({});
  // R4：stage:change 离开 OPENING 后关闭输入；Wave 5-6：初值由页面当前项目阶段同步
  // （纯事件驱动时，阶段已离 OPENING 后才开的抽屉初始仍可输入，首次发送撞 403）
  const [stageClosed, setStageClosed] = useState(initialStageClosed ?? false);
  // 会话未组建闸（2026-10-22）：后端 sendMessage 对无 BidOpeningSession 恒 403 SESSION_NOT_CREATED——
  // 前端输入同步禁用；初值来自页面（project.openingSession），组建成功经 onOpeningStarted 事件 / prop 翻转
  const [sessionReady, setSessionReady] = useState(sessionActive);
  const hydratedRef = useRef(false); // R3：本轮打开是否已首载（决定重连后是否补齐）
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const toMsg = (d: HallMessagePayload): Msg => ({
    id: d.id, senderRole: d.senderRole, senderName: d.senderName, content: d.content, createdAt: d.createdAt,
  });
  // 时间格式：当天仅显示时刻，跨天带月日（避免跨天消息时间歧义）
  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString('zh-CN')
      : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  };
  const activeSupplierRef = useRef<string | null>(null);
  activeSupplierRef.current = activeSupplier?.supplierId ?? null;
  // tabRef：事件回调内读当前 tab（避免在 setTab 更新器里做副作用——StrictMode/并发双调会重复计数）
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // openRef：事件回调内读抽屉开合——关闭态 tab 恒为 'PUBLIC'，未读计数须按开合判定（见 onHallMessage）
  const openRef = useRef(open);
  openRef.current = open;
  // projectIdRef：hydrate 陈旧响应守卫（切项目后旧请求晚归时不再写回新项目的 state）
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const { connection, reconnectNow } = useBidWebSocket(projectId, {
    // R4：阶段离开 OPENING → 关闭 host 输入（大厅互动仅在开标阶段开放；MUTED 不影响 host 发言）
    onStageChange: useCallback((d: StageChangePayload) => {
      if (d.to && d.to !== 'OPENING') setStageClosed(true);
    }, []),
    // 组建开标会话（:3007 组建/重新组建）→ 解除输入闸（与后端 SESSION_NOT_CREATED 闸对齐）
    onOpeningStarted: useCallback(() => setSessionReady(true), []),
    onHallMessage: useCallback((d: HallMessagePayload) => {
      if (d.roomType === 'PUBLIC') {
        setPublicMsgs(prev => { const exists = prev.some(m => m.id === d.id); return exists ? prev : [...prev, toMsg(d)]; });
        // 抽屉关闭（tab 恒 PUBLIC）或正看私聊时才计数——旧条件只看 tab，关闭态公聊永不计数，
        // 触发按钮红角标形同虚设（2026-10-22 修复）
        if (!openRef.current || tabRef.current !== 'PUBLIC') setPublicUnread(n => n + 1);
      } else {
        setPrivateMsgs(prev => (d.supplierId === activeSupplierRef.current ? [...prev, toMsg(d)] : prev));
        // 私聊未读：关闭态或未选中该供应商时 +1；会话不在列表（首开前 sessions 为空）补一行占位，
        // 否则关闭态私聊永远计不进角标（打开抽屉时 hydrate 会以服务端未读分布整表覆盖）
        const countIt = !openRef.current || d.supplierId !== activeSupplierRef.current;
        setSessions(prev => {
          if (!prev.some(s => s.supplierId === d.supplierId)) {
            return [...prev, { supplierId: d.supplierId as string, supplierName: d.senderName || (d.supplierId as string), checkInAt: null, unread: countIt ? 1 : 0 }];
          }
          return prev.map(s => s.supplierId === d.supplierId && countIt ? { ...s, unread: s.unread + 1 } : s);
        });
      }
    }, []),
    onHallPresence: useCallback((d: HallPresenceUpdatePayload) => setRoster(d.onlineSuppliers), []),
    onHallCheckin: useCallback((d: HallCheckinPayload) => setCheckins(prev => ({ ...prev, [d.supplierId]: d.checkInAt })), []),
    onHallExchangeControl: useCallback((d: HallExchangeControlPayload) => setControl(d.control), []),
  });

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [publicMsgs, privateMsgs, tab]);

  /** 公聊历史/未读/花名册 + 私聊（若已选中供应商）一把拉齐。首开与 R3 重连补齐共用。 */
  const hydrate = useCallback(async () => {
    const [pub, unread, pres] = await Promise.allSettled([
      openingHallApi.messages(projectId, { roomType: 'PUBLIC', limit: 100 }),
      openingHallApi.unread(projectId),
      openingHallApi.presence(projectId),
    ]);
    // 陈旧响应守卫（I2）：切项目后本 hydrate（闭包旧 projectId）晚归时丢弃，不写回新项目 state
    if (projectIdRef.current !== projectId) return;
    let lastPublicId: string | undefined;
    if (pub.status === 'fulfilled') {
      lastPublicId = pub.value.items[pub.value.items.length - 1]?.id;
      setPublicMsgs(prev => {
        // 按 id 合并，避免覆盖 hydrate 请求在途期间到达的 socket 增量。
        // Wave 5-5：fresh 只保留比服务端窗口最新一条还新的本地消息（真在途增量）——消息超 100
        // 条重开抽屉时，窗口外的旧残留若追加尾部会造成尾部乱序且永不消除，故丢弃
        const items = pub.value.items;
        const maxIso = items[items.length - 1]?.createdAt;
        const fresh = prev.filter(m => !items.some((i: any) => i.id === m.id) && (!maxIso || m.createdAt > maxIso));
        return [...items.map(toMsg), ...fresh];
      });
    }
    if (unread.status === 'fulfilled') {
      setSessions(unread.value.sessions ?? []);
      // U2：默认停留 PUBLIC——未读即时清零（看的是公聊列表本身）
      setPublicUnread(tabRef.current === 'PUBLIC' ? 0 : (unread.value.public ?? 0));
    }
    if (pres.status === 'fulfilled') {
      setRoster((pres.value.suppliers ?? []).filter((s: any) => s.online).map((s: any) => ({
        supplierId: s.supplierId, supplierName: s.supplierName, checkInAt: s.checkInAt ? String(s.checkInAt) : null,
      })));
    }
    // 私聊：已选中供应商时补拉历史（同 openPrivate 的陈旧响应守卫）
    const sid = activeSupplierRef.current;
    let lastPrivateId: string | undefined;
    if (sid) {
      const r = await openingHallApi.messages(projectId, { roomType: 'PRIVATE', supplierId: sid, limit: 100 }).catch(() => null);
      if (r && projectIdRef.current === projectId) {
        lastPrivateId = r.items[r.items.length - 1]?.id;
        setPrivateMsgs(prev => {
          if (activeSupplierRef.current !== sid || projectIdRef.current !== projectId) return prev;
          // Wave 5-5：同公聊——只保留比服务端窗口最新一条还新的本地在途增量，丢弃窗口外旧残留
          const maxIso = r.items[r.items.length - 1]?.createdAt;
          const fresh = prev.filter(m => !r.items.some((i: any) => i.id === m.id) && (!maxIso || m.createdAt > maxIso));
          return [...r.items.map(toMsg), ...fresh];
        });
      }
    }
    if (projectIdRef.current !== projectId) return;
    // U2：hydrate 后对当前 tab 即时 markRead，游标定在已加载末条（在途消息不被 now() 误判已读）
    if (tabRef.current === 'PUBLIC') {
      openingHallApi.markRead(projectId, 'public', lastPublicId).catch(() => {});
    } else if (sid) {
      openingHallApi.markRead(projectId, `supplier:${sid}`, lastPrivateId).catch(() => {});
    }
  }, [projectId]);

  // 首次 open 立即 hydrate；其后仅重连回 connected 时重跑补齐断线窗口（R3）
  useEffect(() => {
    if (!open) { hydratedRef.current = false; return; }
    if (!hydratedRef.current) { hydratedRef.current = true; hydrate(); }
    else if (connection === 'connected') { hydrate(); }
  }, [open, projectId, connection, hydrate]);

  // U8：切换项目时重置抽屉全部状态，避免跨项目数据串档
  useEffect(() => {
    activeSupplierRef.current = null;
    setActiveSupplier(null);
    setPrivateMsgs([]);
    setPublicMsgs([]);
    setSessions([]);
    setPublicUnread(0);
    setTab('PUBLIC');
    setCheckins({});
    setRoster([]);
    setStageClosed(initialStageClosed ?? false);
    setControl('OPEN'); // M1：避免 A 项目的 CLOSED 串到 B 项目（control 无 REST 来源，仅事件驱动）
    setSessionReady(sessionActive); // 同 stageClosed：切项目以新项目会话存在性复位
    setInput('');
    setShowPhrases(false);
    setShowAddForm(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在切项目时以新项目阶段初值复位；initialStageClosed 的后续变化由下方只升不降的 effect 接管
  }, [projectId]);

  // Wave 5-6：prop 初值同步——stageClosed 原纯事件驱动，阶段已离 OPENING 后才开的抽屉初始仍可输入。
  // 声明在切项目复位 effect 之后：同一 commit 内复位先跑、同步后跑，最终值正确。
  // 只升不降：事件已置 true 后不被 prop 回退（阶段不会倒流，防御 prop 闪变）
  useEffect(() => {
    setStageClosed(prev => prev || (initialStageClosed ?? false));
  }, [initialStageClosed]);

  // 会话闸 prop 同步：只升不降（会话一经组建不会回退；WS onOpeningStarted 亦只升）
  useEffect(() => {
    setSessionReady(prev => prev || sessionActive);
  }, [sessionActive]);

  // 常用语定制：首载从 localStorage 恢复（effect 仅客户端执行，SSR 阶段不触碰 localStorage）
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PHRASES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PhraseStore>;
        if (Array.isArray(parsed.custom)) {
          setCustomPhrases(parsed.custom.filter((c): c is CustomPhrase => !!c && typeof c.label === 'string' && typeof c.text === 'string'));
        }
        if (Array.isArray(parsed.hiddenBuiltin)) {
          setHiddenBuiltin(parsed.hiddenBuiltin.filter((t): t is string => typeof t === 'string'));
        }
        return;
      }
      // 没读过 v2：把 v1（按原文记的）转成 id 后落到 v2，旧键删掉
      const legacy = localStorage.getItem(PHRASES_STORAGE_KEY_V1);
      if (!legacy) return;
      const parsed = JSON.parse(legacy) as Partial<PhraseStore>;
      const custom = Array.isArray(parsed.custom)
        ? parsed.custom.filter((c): c is CustomPhrase => !!c && typeof c.label === 'string' && typeof c.text === 'string')
        : [];
      const hidden = Array.isArray(parsed.hiddenBuiltin) ? migrateHiddenTexts(parsed.hiddenBuiltin.filter((t): t is string => typeof t === 'string')) : [];
      setCustomPhrases(custom);
      setHiddenBuiltin(hidden);
      localStorage.setItem(PHRASES_STORAGE_KEY, JSON.stringify({ custom, hiddenBuiltin: hidden }));
      localStorage.removeItem(PHRASES_STORAGE_KEY_V1);
    } catch { /* 损坏数据跳过 */ }
  }, []);

  const persistPhrases = useCallback((custom: CustomPhrase[], hidden: string[]) => {
    try { localStorage.setItem(PHRASES_STORAGE_KEY, JSON.stringify({ custom, hiddenBuiltin: hidden })); } catch {}
  }, []);

  function addPhrase() {
    const text = newText.trim();
    if (!text) return;
    const next = [...customPhrases, { label: newLabel.trim() || '自定义', text }];
    setCustomPhrases(next);
    persistPhrases(next, hiddenBuiltin);
    setNewText('');
    setShowAddForm(false);
  }

  /** 删除常用语：内置语按 id 记入 hiddenBuiltin（下次渲染即隐藏），自定义条目直接移除；均持久化 */
  function removePhrase(item: PhraseItem, groupLabel: string) {
    if (item.builtin) {
      const next = [...hiddenBuiltin, item.id];
      setHiddenBuiltin(next);
      persistPhrases(customPhrases, next);
    } else {
      const next = customPhrases.filter(c => !(c.label === groupLabel && c.text === item.text));
      setCustomPhrases(next);
      persistPhrases(next, hiddenBuiltin);
    }
  }

  function restoreDefaultPhrases() {
    setCustomPhrases([]);
    setHiddenBuiltin([]);
    try { localStorage.removeItem(PHRASES_STORAGE_KEY); localStorage.removeItem(PHRASES_STORAGE_KEY_V1); } catch {}
  }

  async function openPrivate(s: Session) {
    // 同步写 ref：消除点击到重渲染之间 activeSupplierRef 的旧值窗口
    activeSupplierRef.current = s.supplierId;
    setActiveSupplier(s); setTab('PRIVATE');
    // 切换供应商：先同步清空上一家的消息（同 tick 内无 socket 事件可插入），
    // hydrate 返回后再按 id 合并，保留请求在途期间到达的 socket 增量
    setPrivateMsgs([]);
    setSessions(prev => prev.map(x => (x.supplierId === s.supplierId ? { ...x, unread: 0 } : x)));
    const r = await openingHallApi.messages(projectId, { roomType: 'PRIVATE', supplierId: s.supplierId, limit: 100 }).catch(() => null);
    setPrivateMsgs(prev => {
      if (!r) return prev;
      // 陈旧响应守卫：快速切换 A→B→C 且 B 请求晚归时，丢弃 B 的响应，不污染 C 的会话
      if (activeSupplierRef.current !== s.supplierId) return prev;
      // Wave 5-5：同公聊——只保留比服务端窗口最新一条还新的本地在途增量，丢弃窗口外旧残留
      const maxIso = r.items[r.items.length - 1]?.createdAt;
      const fresh = prev.filter(m => !r.items.some((i: any) => i.id === m.id) && (!maxIso || m.createdAt > maxIso));
      return [...r.items.map(toMsg), ...fresh];
    });
    await openingHallApi.markRead(projectId, `supplier:${s.supplierId}`, r?.items?.[r.items.length - 1]?.id).catch(() => {});
  }

  async function send() {
    const content = input.trim();
    if (!content || sending) return;
    if (tab === 'PRIVATE' && !activeSupplier) return;
    setSending(true);
    try {
      await openingHallApi.send(projectId, {
        roomType: tab,
        supplierId: tab === 'PRIVATE' ? activeSupplier!.supplierId : undefined,
        content,
      });
      setInput('');
    } catch (e: any) {
      // U9：alert → sonner toast（页面级 Toaster 已挂载）
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setSending(false);
    }
  }

  async function changeControl(next: 'OPEN' | 'MUTED' | 'CLOSED') {
    if (!sessionReady) return; // 后端无会话时 update → 409；按钮已禁用，防御直达调用
    try {
      await openingHallApi.setControl(projectId, next);
      setControl(next);
    } catch (e: any) {
      // U9：alert → sonner toast
      toast.error(userFacingMessage(e, '操作失败'));
    }
  }

  // 内置常用语按项目的文件称谓生成（documentLabel 缺省按「响应文件」，与 bidDocumentLabel 默认一致）
  const builtinPhrases = useMemo(() => hostPhrases(documentLabel ?? '响应文件'), [documentLabel]);
  // 常用语分组渲染源：内置组剔除已删除项后，并入用户自定义条目（同名分组合并追加，新分组排末尾）
  const phraseGroups = useMemo(() => {
    const map = new Map<string, PhraseItem[]>();
    const order: string[] = [];
    for (const g of builtinPhrases) {
      const items = g.items.filter(it => !hiddenBuiltin.includes(it.id)).map(it => ({ id: it.id, text: it.text, builtin: true }));
      if (items.length) { map.set(g.label, items); order.push(g.label); }
    }
    for (const c of customPhrases) {
      if (!map.has(c.label)) { map.set(c.label, []); order.push(c.label); }
      map.get(c.label)!.push({ id: `custom:${c.label}:${c.text}`, text: c.text, builtin: false });
    }
    return order.map(label => ({ label, items: map.get(label)! }));
  }, [builtinPhrases, customPhrases, hiddenBuiltin]);
  const phraseDirty = customPhrases.length > 0 || hiddenBuiltin.length > 0;

  // 私聊 tab 归并公聊里的 SYSTEM 控制提示（交流控制变更落 PUBLIC 房）——按时间插入排序，
  // 使「主持人已开启全员禁言」等居中提示条在私聊视图同样可见，重载后与公聊视图一致
  const sysMsgs = publicMsgs.filter(m => m.senderRole === 'SYSTEM');
  const msgs = tab === 'PUBLIC' ? publicMsgs : [...privateMsgs, ...sysMsgs].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));

  // R4：阶段离开 OPENING 关输入；U11：control=CLOSED 关 host 输入（MUTED 不影响 host 发言）；
  // 会话未组建关输入（后端恒 403 SESSION_NOT_CREATED，免首次发送撞墙）；
  // sessionEnded：完成开标·移交只写 handoverAt、stage 停留 OPENING——会话终局独立关输入
  // （2026-11-05：此前该态误显「尚未组建开标会话」，优先级与供应商端 ChatPanel 同序）
  const inputDisabled = (tab === 'PRIVATE' && !activeSupplier) || !sessionReady || stageClosed || sessionEnded || control === 'CLOSED';
  const inputHint = stageClosed ? '开标阶段已结束，互动已关闭' : sessionEnded ? '开标已结束，交流已关闭' : control === 'CLOSED' ? '主持人已关闭聊天大厅' : !sessionReady ? '尚未组建开标会话，会话组建后开放交流' : '';
  // 三态用语与供应商聊天面板、开标大厅、专家实时状态条统一（2026-11-30 文案裁定）；
  // 悬浮说明沿用专家评标页横幅的两句话，把后果说出来
  const connBadge = connection === 'connected'
    ? { text: '实时', cls: 'text-[var(--success)]', dot: 'bg-[var(--success)]', hint: '实时连接正常' }
    : connection === 'reconnecting'
      ? { text: '正在重连…', cls: 'text-[var(--warning)]', dot: 'bg-[var(--warning)]', hint: '实时连接中断，正在重连…' }
      : { text: '已断开', cls: 'text-[var(--danger)]', dot: 'bg-[var(--danger)]', hint: '实时连接已断开，显示的可能不是最新消息，请点「重连」' };

  const segActive = SEG_ACTIVE;

  // ── 双拖拽（2026-11-17 用户需求）：①会话列表↔消息区分割线（拖宽左侧看供应商全称）
  // ②抽屉左缘拖整窗宽。镜像供应商大厅 hall-resizer 模式（pointer capture+localStorage+双击重置）。
  const asideRef = useRef<HTMLElement>(null);
  const NAV_W_KEY = 'exchange-drawer-nav-w';
  const DRAWER_W_KEY = 'exchange-drawer-w';
  const NAV_W_DEF = 150, NAV_W_MIN = 110, DRAWER_W_DEF = 600, DRAWER_W_MIN = 420;
  const [navW, setNavW] = useState(NAV_W_DEF);
  const [drawerW, setDrawerW] = useState<number>(DRAWER_W_DEF);
  const navDragRef = useRef<{ on: boolean; v: number }>({ on: false, v: NAV_W_DEF });
  const drawerDragRef = useRef<{ on: boolean; v: number }>({ on: false, v: DRAWER_W_DEF });
  const drawerWMax = () => Math.min(960, window.innerWidth - 32);
  const clampNav = (w: number, dw: number) => Math.max(NAV_W_MIN, Math.min(380, dw - 300, Math.round(w)));
  const clampDrawer = (w: number) => Math.max(DRAWER_W_MIN, Math.min(drawerWMax(), Math.round(w)));
  // 挂载恢复上次宽度（effect 避免水合不一致）
  useEffect(() => {
    const n = Number(localStorage.getItem(NAV_W_KEY));
    const d = Number(localStorage.getItem(DRAWER_W_KEY));
    if (Number.isFinite(d) && d >= DRAWER_W_MIN) setDrawerW(clampDrawer(d));
    if (Number.isFinite(n) && n >= NAV_W_MIN) setNavW(clampNav(n, Number.isFinite(d) && d >= DRAWER_W_MIN ? d : DRAWER_W_DEF));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const dragStart = (ref: React.MutableRefObject<{ on: boolean; v: number }>) => (e: React.PointerEvent<HTMLDivElement>) => {
    ref.current.on = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 捕获失败不影响 move 派发 */ }
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };
  const dragEnd = (ref: React.MutableRefObject<{ on: boolean; v: number }>, key: string) => () => {
    if (!ref.current.on) return;
    ref.current.on = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem(key, String(ref.current.v));
  };
  const onNavResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!navDragRef.current.on || !asideRef.current) return;
    const rect = asideRef.current.getBoundingClientRect();
    const w = clampNav(e.clientX - rect.left, rect.width);
    navDragRef.current.v = w;
    setNavW(w);
  };
  const onDrawerResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drawerDragRef.current.on || !asideRef.current) return;
    const rect = asideRef.current.getBoundingClientRect();
    const w = clampDrawer(rect.right - e.clientX);
    drawerDragRef.current.v = w;
    setDrawerW(w);
    setNavW(prev => clampNav(prev, w)); // 整窗收窄时联动钳制左栏
  };
  const resetNavW = () => { navDragRef.current.v = NAV_W_DEF; setNavW(NAV_W_DEF); localStorage.removeItem(NAV_W_KEY); };
  const resetDrawerW = () => { drawerDragRef.current.v = DRAWER_W_DEF; setDrawerW(DRAWER_W_DEF); localStorage.removeItem(DRAWER_W_KEY); };
  const onNavResizeKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const dw = asideRef.current?.getBoundingClientRect().width ?? drawerW;
    setNavW(clampNav(navW + (e.key === 'ArrowRight' ? 24 : -24), dw));
  };

  // 会话列表（微信式）：在线名单（可主动发起）∪ 既有私聊会话（含离线历史未读）——
  // 在线者在前，会话未读/签到从 session 行携带
  const rosterIds = useMemo(() => new Set(roster.map(r => r.supplierId)), [roster]);
  const conversations: Session[] = useMemo(() => {
    const byId = new Map<string, Session>();
    for (const r of roster) byId.set(r.supplierId, { supplierId: r.supplierId, supplierName: r.supplierName, checkInAt: r.checkInAt, unread: 0 });
    for (const sess of sessions) {
      const cur = byId.get(sess.supplierId);
      if (cur) { cur.unread = sess.unread; cur.checkInAt = cur.checkInAt ?? sess.checkInAt; }
      else byId.set(sess.supplierId, { ...sess });
    }
    return [...byId.values()].sort((a, b) => Number(rosterIds.has(b.supplierId)) - Number(rosterIds.has(a.supplierId)));
  }, [roster, sessions, rosterIds]);

  // presence 30s 轮询兜底（2026-11-17 生产反馈#1）：在场名单原仅 WS hall:presence 事件+开抽屉
  // 一次 REST——事件丢失（连接抖动/重连不触发广播）时名单永久停留旧值（生产实录「0 在线」
  // 但供应商在场）。抽屉打开期间低频轮询自愈，口径与 hydrate 相同。
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      openingHallApi.presence(projectId).then(pres => {
        if (projectIdRef.current !== projectId) return; // 陈旧响应守卫（同 hydrate）
        setRoster((pres.suppliers ?? []).filter((x: any) => x.online).map((x: any) => ({
          supplierId: x.supplierId, supplierName: x.supplierName, checkInAt: x.checkInAt ? String(x.checkInAt) : null,
        })));
      }).catch(() => {});
    }, 30_000);
    return () => clearInterval(timer);
  }, [open, projectId]);

  // 触发按钮红角标总量 = 公聊未读 + 各私聊未读（与供应商端 cp-badge 同规格：17px 圆角胶囊、99+ 封顶）
  const totalUnread = publicUnread + sessions.reduce((a, s) => a + s.unread, 0);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="neu-btn-soft relative"
      >
        会场交流
        {totalUnread > 0 && (
          <span className="absolute -right-2 -top-1.5 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[10px] font-extrabold text-white">
            {totalUnread > 99 ? '99+' : totalUnread}
          </span>
        )}
      </button>

      {/* C2：抽屉经 portal 渲染到 body——避免被父级 backdrop-filter / overflow-hidden 裁剪；
          抽屉仅在 open（客户端 state）为 true 时渲染，SSR 不触碰 document。
          层级：抽屉 z-40 低于唱标录入模态 z-50 ✓。新外壳无 sticky 顶栏，故浮动 inset 玻璃板。 */}
      {open && createPortal(
        <aside ref={asideRef} style={{ width: `${drawerW}px` }} className="fixed bottom-2 right-2 top-2 z-40 flex max-w-[94vw] flex-col overflow-hidden rounded-[20px] bg-[linear-gradient(175deg,oklch(0.985_0.008_258_/_0.94),oklch(0.975_0.012_258_/_0.9))] shadow-[-6px_0_30px_oklch(0.45_0.06_258_/_0.18),inset_1px_0_0_oklch(1_0_0_/_0.7)] backdrop-blur-2xl">
          {/* 整窗左缘拖柄（2026-11-17）：拖动调整会场交流窗口总宽；双击复位 */}
          <div
            role="separator" aria-orientation="vertical" aria-label="拖动调整会场交流窗口宽度（双击重置）" tabIndex={0}
            onPointerDown={dragStart(drawerDragRef)} onPointerMove={onDrawerResizeMove} onPointerUp={dragEnd(drawerDragRef, DRAWER_W_KEY)} onPointerCancel={dragEnd(drawerDragRef, DRAWER_W_KEY)}
            onDoubleClick={resetDrawerW}
            className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none"
          >
            <span className="absolute left-1/2 top-1/2 h-14 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[oklch(0.72_0.02_258_/_0.35)] transition-colors" />
          </div>
          <header className="flex items-center justify-between border-b border-[oklch(0.6_0.04_258_/_0.14)] px-4 py-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-[color:var(--foreground)]">会场交流</h3>
              {/* R10：连接态徽标；断开时给手动重连入口 */}
              <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${connBadge.cls}`} title={connBadge.hint}>
                <span className={`h-1.5 w-1.5 rounded-full ${connBadge.dot}`} />
                {connBadge.text}
                {connection === 'disconnected' && (
                  <button type="button" onClick={reconnectNow} className="ml-0.5 font-semibold text-[var(--accent-strong)] hover:underline">重连</button>
                )}
              </span>
            </div>
            <div className="flex items-center gap-1 text-xs">
              {(['OPEN', 'MUTED', 'CLOSED'] as const).map(c => (
                <button key={c} type="button" onClick={() => changeControl(c)} disabled={!sessionReady}
                  title={sessionReady ? undefined : '尚未组建开标会话'}
                  className={`${control === c ? segActive : 'neu-btn-xs'} disabled:cursor-not-allowed disabled:opacity-50`}>
                  {c === 'OPEN' ? '开放' : c === 'MUTED' ? '禁言' : '关闭'}
                </button>
              ))}
              <button type="button" onClick={() => setOpen(false)} className="neu-btn-xs ml-2" aria-label="关闭"><X size={14} /></button>
            </div>
          </header>

          {/* 2026-11-17 会场交流改造（生产反馈）：tab 切换 → 微信/QQ 式双栏会话列表。
              左栏=会话（公聊置顶+供应商，在线绿点/未读红标/签到✓ 悬停），右栏=消息+输入。
              会话源 merge：在线名单（可主动发起）∪ 既有私聊会话（含离线历史未读）。 */}
          <div className="flex min-h-0 flex-1">
            <nav style={{ width: `${navW}px` }} className="flex flex-none flex-col overflow-y-auto">
              <div className="flex items-center justify-between px-3 pb-1 pt-2.5 text-[10px] font-semibold text-[color:var(--muted-foreground)]">
                <span>会话</span>
                <span>在线 {roster.length}</span>
              </div>
              <button
                type="button"
                onClick={() => { setTab('PUBLIC'); setPublicUnread(0); openingHallApi.markRead(projectId, 'public', publicMsgs[publicMsgs.length - 1]?.id).catch(() => {}); }}
                className={`mx-2 flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs transition-colors ${tab === 'PUBLIC' ? 'bg-[oklch(0.92_0.012_258)] font-semibold text-[color:var(--foreground)] shadow-[inset_1px_1px_3px_oklch(0.55_0.03_258_/_0.16)]' : 'text-[color:var(--muted-foreground)] hover:bg-[oklch(0.95_0.01_258)]'}`}
              >
                <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-[var(--accent-strong)] text-[10px] font-bold text-white">公</span>
                <span className="min-w-0 flex-1 truncate text-left">公聊大厅</span>
                <UnreadBadge n={publicUnread} />
              </button>
              <div className="px-3 pb-1 pt-2 text-[10px] font-semibold text-[color:var(--muted-foreground)]">供应商</div>
              {conversations.map(c => {
                const online = rosterIds.has(c.supplierId);
                const active = tab === 'PRIVATE' && activeSupplier?.supplierId === c.supplierId;
                return (
                  <button
                    key={c.supplierId}
                    type="button"
                    onClick={() => openPrivate(c)}
                    title={`${c.supplierName}${online ? ' · 在线' : ''}${c.checkInAt || checkins[c.supplierId] ? ' · 已签到' : ''}`}
                    className={`mx-2 flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs transition-colors ${active ? 'bg-[oklch(0.92_0.012_258)] font-semibold text-[color:var(--foreground)] shadow-[inset_1px_1px_3px_oklch(0.55_0.03_258_/_0.16)]' : 'text-[color:var(--muted-foreground)] hover:bg-[oklch(0.95_0.01_258)]'}`}
                  >
                    <span className={`h-1.5 w-1.5 flex-none rounded-full ${online ? 'bg-[var(--success)]' : 'bg-[oklch(0.75_0.02_258)]'}`} />
                    <span className="min-w-0 flex-1 truncate text-left">{c.supplierName}</span>
                    <UnreadBadge n={c.unread} />
                  </button>
                );
              })}
              {conversations.length === 0 && (
                <div className="px-3 py-2 text-center text-[10px] leading-4 text-[color:var(--muted-foreground)]">暂无在线供应商</div>
              )}
            </nav>
            {/* 会话列表↔消息区分割线（2026-11-17）：拖宽左栏看供应商全称；双击复位；键盘 ←/→ */}
            <div
              role="separator" aria-orientation="vertical" aria-label="拖动调整会话列表宽度，双击重置，方向键微调" tabIndex={0}
              onPointerDown={dragStart(navDragRef)} onPointerMove={onNavResizeMove} onPointerUp={dragEnd(navDragRef, NAV_W_KEY)} onPointerCancel={dragEnd(navDragRef, NAV_W_KEY)}
              onDoubleClick={resetNavW} onKeyDown={onNavResizeKey}
              className="group relative w-1.5 flex-none cursor-col-resize touch-none border-r border-[oklch(0.6_0.04_258_/_0.14)]"
            >
              <span className="absolute left-1/2 top-1/2 h-10 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[oklch(0.72_0.02_258_/_0.35)] transition-all group-hover:bg-[oklch(0.5_0.16_258)] group-hover:h-14" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
          <div ref={listRef} className="flex-1 overflow-y-auto px-4 py-3">
            {tab === 'PRIVATE' && !activeSupplier && <div className="pt-10 text-center text-xs text-[color:var(--muted-foreground)]">选择一家供应商开始私聊</div>}
            {msgs.map(m => m.senderRole === 'SYSTEM' ? (
              // 系统消息：居中提示条
              <div key={m.id} className="mx-auto my-2 w-fit max-w-[85%] rounded-full bg-[oklch(0.6_0.04_258_/_0.12)] px-3 py-1 text-center text-[11px] text-[color:var(--muted-foreground)]">{m.content}</div>
            ) : (
              // 气泡式：己方（HOST）右对齐品牌气泡，供应商左对齐带头像 + 凸起玻璃泡
              <div key={m.id} className={`my-3 flex items-start gap-2 ${m.senderRole === 'HOST' ? 'flex-row-reverse' : ''}`}>
                <div className={`flex h-7 w-7 flex-none items-center justify-center rounded-full text-xs font-semibold ${m.senderRole === 'HOST' ? 'bg-[oklch(0.5_0.17_255)] text-white' : 'bg-[oklch(0.82_0.15_85)] text-[oklch(0.33_0.09_75)]'}`}>
                  {(m.senderName || '?').slice(0, 1)}
                </div>
                <div className={`flex max-w-[74%] flex-col ${m.senderRole === 'HOST' ? 'items-end' : 'items-start'}`}>
                  <div className="mb-0.5 text-[11px] text-[color:var(--muted-foreground)]">{m.senderName} · {fmtTime(m.createdAt)}</div>
                  <div className={`whitespace-pre-wrap break-all rounded-xl px-3 py-2 text-sm leading-relaxed ${m.senderRole === 'HOST'
                    ? 'rounded-tr-sm bg-[var(--accent-strong)] text-white shadow-[2px_2px_6px_oklch(0.45_0.08_258_/_0.18)]'
                    : 'rounded-tl-sm bg-[oklch(0.985_0.006_258)] text-[color:var(--foreground)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.7),2px_2px_5px_oklch(0.55_0.03_258_/_0.1),-1px_-1px_3px_oklch(1_0_0_/_0.85)]'}`}>{m.content}</div>
                </div>
              </div>
            ))}
          </div>

          <div className="border-t border-[oklch(0.6_0.04_258_/_0.14)]">
            {inputHint && <div className="px-3 pt-2 text-[11px] font-medium text-[var(--warning)]">{inputHint}</div>}
            {/* 主持人常用语：点击填入输入框（可再编辑后发送）；输入禁用（阶段结束/大厅关闭）时不展开。
                「+」新增自定义常用语、「×」删除条目（内置语记隐藏、自定义移除）、「恢复默认」清空定制，均持久化 localStorage */}
            {showPhrases && !inputDisabled && (
              <div className={`flex flex-col transition-[max-height] duration-300 ease-out ${showAddForm ? 'max-h-[460px]' : 'max-h-64'}`}>
                <div className="flex flex-none items-center justify-between px-3.5 pb-1.5 pt-2">
                  <span className="text-[11px] font-semibold text-[color:var(--muted-foreground)]">常用语管理</span>
                  <div className="flex items-center gap-1">
                    {phraseDirty && (
                      <button type="button" onClick={restoreDefaultPhrases}
                        className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[color:var(--muted-foreground)] transition-colors hover:bg-[oklch(0.6_0.04_258_/_0.12)] hover:text-[color:var(--foreground)]">
                        恢复默认
                      </button>
                    )}
                    <button type="button" onClick={() => setShowAddForm(s => !s)} title="新增常用语"
                      className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-semibold transition-all ${showAddForm
                        ? 'bg-[oklch(0.92_0.012_258)] text-[color:var(--foreground)] shadow-[inset_1px_1px_3px_oklch(0.55_0.03_258_/_0.18)]'
                        : 'text-[color:var(--accent-strong)] hover:bg-[oklch(0.96_0.02_258)]'}`}>
                      <Plus size={12} />新增
                    </button>
                  </div>
                </div>

                {showAddForm && (
                  <div className="flex-none border-y border-[oklch(0.6_0.04_258_/_0.14)] px-3.5 py-2.5">
                    <div className="mb-2 flex items-center gap-2">
                      <label className="flex-none text-[11px] font-semibold text-[color:var(--muted-foreground)]">分组</label>
                      {/* .neu-input/.neu-btn-primary is-water 的字号高度写在 layer 外（14px/40px），面板内统一 12px 行高须 ! 覆盖 */}
                      <NeuSelect value={newLabel} onChange={e => setNewLabel(e.target.value)} className="min-w-0 flex-1" compact>
                        {builtinPhrases.map(g => <option key={g.label} value={g.label}>{g.label}</option>)}
                        <option value="自定义">自定义</option>
                      </NeuSelect>
                    </div>
                    <textarea value={newText} onChange={e => setNewText(e.target.value)} rows={3}
                      onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) addPhrase(); }}
                      placeholder="输入常用语内容…（Ctrl+Enter 保存）"
                      className="neu-input !h-auto w-full resize-none !py-2 !text-xs leading-relaxed" />
                    <div className="mt-2.5 flex justify-end gap-1.5">
                      <button type="button" onClick={() => { setShowAddForm(false); setNewText(''); }} className="neu-btn-xs">取消</button>
                      <button type="button" onClick={addPhrase} disabled={!newText.trim()}
                        className="neu-btn-primary is-water !h-7 !px-3 !text-xs disabled:opacity-40">保存</button>
                    </div>
                  </div>
                )}

                <div className="flex-1 overflow-y-auto px-3.5 pb-2.5 pt-2">
                  {phraseGroups.map(g => (
                    <div key={g.label} className="mb-2 last:mb-0">
                      <div className="mb-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">{g.label}</div>
                      <div className="flex flex-col gap-1">
                        {g.items.map(item => (
                          <div key={item.text} className="group flex items-stretch gap-1">
                            <button type="button"
                              onClick={() => { setInput(item.text); setShowPhrases(false); inputRef.current?.focus(); }}
                              className="flex-1 rounded-lg bg-[oklch(0.985_0.006_258)] px-2.5 py-1.5 text-left text-xs leading-relaxed text-[color:var(--foreground)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.7),1px_1px_3px_oklch(0.55_0.03_258_/_0.1),-1px_-1px_2px_oklch(1_0_0_/_0.8)] transition-colors hover:bg-[oklch(0.96_0.02_258)] hover:text-[color:var(--accent-strong)]">
                              {item.text}
                            </button>
                            <button type="button" onClick={() => removePhrase(item, g.label)} title="删除该常用语"
                              className="flex-none self-center rounded-md px-1 text-[color:var(--muted-foreground)] opacity-0 transition-all hover:bg-[oklch(0.95_0.05_27_/_0.5)] hover:text-[var(--danger)] group-hover:opacity-100">
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                  {phraseGroups.length === 0 && (
                    <div className="py-3 text-center text-xs text-[color:var(--muted-foreground)]">暂无常用语，点右上角「+新增」添加</div>
                  )}
                </div>
              </div>
            )}
            <div className="flex gap-2 p-3">
              <button type="button"
                onClick={() => setShowPhrases(s => !s)}
                disabled={inputDisabled}
                title="常用语"
                className={`inline-flex items-center !h-[40px] gap-1 whitespace-nowrap !px-2.5 text-xs ${showPhrases && !inputDisabled ? segActive : 'neu-btn-xs'}`}>
                <MessageSquareQuote size={15} />常用语
              </button>
              <input
                ref={inputRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !(e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) send(); }}
                placeholder={inputDisabled ? (tab === 'PRIVATE' && !activeSupplier ? '请先选择供应商' : '互动已关闭') : '输入消息（Enter 发送）'}
                disabled={inputDisabled}
                className="neu-input flex-1"
              />
              <button type="button" onClick={send} disabled={sending || !input.trim() || inputDisabled}
                className="neu-btn-primary is-water !h-[40px] !px-4 text-sm disabled:opacity-40">发送</button>
            </div>
          </div>
            </div>
          </div>
        </aside>,
        document.body,
      )}
    </>
  );
}
