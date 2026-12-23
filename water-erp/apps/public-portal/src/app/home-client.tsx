'use client';

import React from 'react';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { portalURL } from '@water-erp/config';
import { fetchPublicAnnouncements, type AnnouncementItem } from '@/lib/announcements';
import { buildCompanyColorMap } from '@/lib/company-color';
import GradientText from '@/components/GradientText';
import { UnifiedHeader } from '@/components/unified-header';
import { FlowBackdrop } from '@/components/flow-stage';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   蜀水云采·智慧水发 — Landing Page
   复刻自 water_erp_web/index.html 设计稿
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

export default function HomeClient({ initialAnnouncements }: { initialAnnouncements: AnnouncementItem[] }) {
  const router = useRouter();
  const [announceTab, setAnnounceTab] = useState(0);
  const [heroIndex, setHeroIndex] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setHeroIndex(prev => (prev + 1) % 7);
    }, 6000);
    return () => clearInterval(timer);
  }, []);

  // BG 图库（2026-10-14 替换为终版实际项目吉祥物图，7 张全部参与轮换）
  // 映射（源 → 目标）：0065→01、0072→02、0092→03、0093→04、鲁班水库→05、图片5→06、图片7→07
  const heroImages = useMemo(() => {
    const BG_POOL = [
      'mascot-final-01.png',
      'mascot-final-02.png',
      'mascot-final-03.png',
      'mascot-final-04.png',
      'mascot-final-05.png',
      'mascot-final-06.png',
      'mascot-final-07.png',
    ];
    return BG_POOL.map(f => `BG/${f}`);
  }, []);

  // 按公告类型分别获取，避免全局分页导致各类型数量不均；分组与公告页 tab 口径一致
  // （2026-09-16 拍板：首页放全部分类——全部/采购/流标/中标(中标公告+预成交公示合并)/补遗/资格预审/政策/平台，空类型也显示 tab 呈空态）
  const typeGroups = useMemo(() =>
    ['BID_NOTICE', 'FAILED_BID_NOTICE', 'WIN_BID_NOTICE', 'PRE_WIN_NOTICE', 'ADDENDUM', 'CHANGE_NOTICE', 'PREQUAL_NOTICE', 'POLICY', 'PLATFORM'], []);
  /** 首页公告 tab 固定顺序（与 /announcements 页 ANNOUNCEMENT_TABS 同口径） */
  const HOME_ANNOUNCE_TABS = useMemo(() => [
    { key: 'all', label: '全部', color: '#064ea2', types: null as string[] | null },
    { key: 'BID_NOTICE', label: '采购公告', color: '#064ea2', types: ['BID_NOTICE'] },
    { key: 'FAILED_BID_NOTICE', label: '流标公告', color: '#e08a00', types: ['FAILED_BID_NOTICE'] },
    { key: 'win', label: '中标公告', color: '#18a56c', types: ['WIN_BID_NOTICE', 'PRE_WIN_NOTICE'] },
    { key: 'ADDENDUM', label: '补遗公告', color: '#e08a00', types: ['ADDENDUM'] },
    { key: 'CHANGE_NOTICE', label: '变更公告', color: '#e08a00', types: ['CHANGE_NOTICE'] },
    { key: 'PREQUAL_NOTICE', label: '资格预审公告', color: '#0b63ce', types: ['PREQUAL_NOTICE'] },
    { key: 'POLICY', label: '政策法规', color: '#d43030', types: ['POLICY'] },
    { key: 'PLATFORM', label: '平台通知', color: '#f5a623', types: ['PLATFORM'] },
  ], []);
  const [fetchedAnnouncements, setFetchedAnnouncements] = useState<AnnouncementItem[]>(initialAnnouncements);
  const hasInitialData = useRef(initialAnnouncements.length > 0);
  const [announcementsLoading, setAnnouncementsLoading] = useState(initialAnnouncements.length === 0);
  const [announcementsError, setAnnouncementsError] = useState(false);
  const loadAnnouncements = useCallback(() => {
    setAnnouncementsLoading(true);
    // allSettled：单个类型失败不影响其它类型；刷新为空时保留已有(服务端)数据，不清空
    Promise.allSettled(typeGroups.map(type => fetchPublicAnnouncements({ type, pageSize: 10 })))
      .then(results => {
        const items = results.map(r => (r.status === 'fulfilled' ? r.value.items : [])).flat();
        const anyFulfilled = results.some(r => r.status === 'fulfilled');
        if (items.length > 0) { setFetchedAnnouncements(items); setAnnouncementsError(false); }
        else if (anyFulfilled) { setFetchedAnnouncements([]); setAnnouncementsError(false); } // 请求成功但无公告 → 空态「暂无公告」，不是加载失败
        else setAnnouncementsError(true); // 全部类型请求都失败才是加载失败
      })
      .catch(() => setAnnouncementsError(true))
      .finally(() => setAnnouncementsLoading(false));
  }, []);

  useEffect(() => {
    // 有服务端预取数据时不立即刷新：二轮 fetch 与 reconciliation 竞态会致 tab 点击失效，仅页面重新可见时刷新。
    // 2026-11-05 修复：pageshow 首次加载也触发（persisted=false），不判 persisted 会击穿守卫（挂载即 8 连发）——只认 bfcache 恢复（true）。
    const isInitialPageshow = (ev: Event) => ev.type === 'pageshow' && !(ev as PageTransitionEvent).persisted;
    if (hasInitialData.current) {
      const refresh = (ev?: Event) => {
        if (ev && isInitialPageshow(ev)) return;
        if (document.visibilityState !== 'visible') return;
        Promise.allSettled(typeGroups.map(type => fetchPublicAnnouncements({ type, pageSize: 10 })))
          .then(results => {
            const items = results.map(r => (r.status === 'fulfilled' ? r.value.items : [])).flat();
            if (items.length > 0) setFetchedAnnouncements(items);
          })
          .catch(() => { /* 静默失败，保留已有数据 */ });
      };
      document.addEventListener('visibilitychange', refresh);
      window.addEventListener('pageshow', refresh);
      return () => {
        document.removeEventListener('visibilitychange', refresh);
        window.removeEventListener('pageshow', refresh);
      };
    }
    // 无服务端预取数据时：立即加载 + 注册可见性监听
    loadAnnouncements();
    // 浏览器后退(bfcache 恢复)与切回标签页时都重新拉取
    const onShow = (ev: Event) => { if (!isInitialPageshow(ev)) loadAnnouncements(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') loadAnnouncements(); };
    window.addEventListener('pageshow', onShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pageshow', onShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadAnnouncements, typeGroups]);

  // 按固定 tab 分组：全部=合并全部类型按日期倒序；中标=中标公告+预成交公示合并；
  // 空类型保留 tab（items 为空时内容区显示空态）——只展示数据库真实数据，不使用本地兜底
  const announceData = useMemo(() => HOME_ANNOUNCE_TABS.map(tab => {
    // v2 修订（2026-09-28 用户裁定）：公示期满的已下线标题壳**仍进首页轮播/侧栏**——
    // 标题可见、灰态不可点、正文不可查看（版式口径同「全部公告」页标题壳）
    const src = tab.types ? fetchedAnnouncements.filter(a => tab.types!.includes(a.type)) : fetchedAnnouncements;
    const items = [...src].sort((a, b) => (a.date < b.date ? 1 : -1))
      .map(a => ({ tag: a.tag, color: a.color, type: a.type, date: a.date, urgent: a.urgent, title: a.title, desc: a.desc, content: a.content, aiSummary: a.aiSummary, code: a.code, deadline: a.deadline, id: a.id, deadlineLabel: a.deadlineLabel, companyName: a.companyName, titleOnly: a.titleOnly === true, offlinedReason: a.offlinedReason }));
    return {
      key: tab.key,
      label: tab.label,
      color: tab.color,
      items,
    };
  }), [fetchedAnnouncements, HOME_ANNOUNCE_TABS]);

  // 公司色标（2026-12-21 速览加密度）：全量公告的公司名 → canon 序分配 16 色板
  // （页内零撞色、同集合恒同色；详见 lib/company-color.ts）
  const companyColorMap = useMemo(
    () => buildCompanyColorMap(announceData.flatMap(t => t.items.map(i => i.companyName))),
    [announceData]);

  // 当前选中类型（安全访问：加载中或数据为空时为 undefined）
  const currentAnnounce = announceData.length > 0
    ? announceData[Math.min(announceTab, announceData.length - 1)]
    : undefined;

  // 今日（本地时区，yyyy-mm-dd）——挂载时定一次，供「过期」判定做日级比较
  const [todayStr] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });

  // 排序取数（2026-12-21 四~六轮·用户裁定累积）：封顶 10 条。排序分层：
  // ①未过期·公告类（重要在前）②未过期·政策法规/平台通知（重要在前）③过期·公告类
  // ④过期·政策/平台——公告类恒前、政策平台相对后放；同层内保持发布日期倒序。
  // 未过期=非壳行且（无截止或截止日不早于今天）。
  // 六轮（左右结构）：左侧大屏双卡**只取未过期**前 2 条，其余（含过期）进右侧排序列表。
  const rankedItems = useMemo(() => {
    if (!currentAnnounce) return [] as NonNullable<typeof currentAnnounce>['items'];
    const rest = currentAnnounce.items;
    const isExpired = (i: (typeof rest)[number]) => i.titleOnly || (!!i.deadline && i.deadline.slice(0, 10) < todayStr);
    const isNotice = (i: (typeof rest)[number]) => i.type === 'POLICY' || i.type === 'PLATFORM';
    const layer = (i: (typeof rest)[number]) => (isExpired(i) ? 2 : 0) + (isNotice(i) ? 1 : 0);
    return [...rest]
      .sort((a, b) => (layer(a) - layer(b)) || ((a.urgent ? 0 : 1) - (b.urgent ? 0 : 1)))
      .slice(0, 10);
  }, [currentAnnounce, todayStr]);
  const isExpiredItem = (i: (typeof rankedItems)[number]) =>
    i.titleOnly || (!!i.deadline && i.deadline.slice(0, 10) < todayStr);
  /** 左侧大屏双卡：仅未过期（2026-12-22 用户裁定），取排序前 2 */
  const duoItems = useMemo(() => rankedItems.filter(i => !isExpiredItem(i)).slice(0, 2), [rankedItems, todayStr]);
  /** 右侧排序列表：大屏之外的其余条目（含过期） */
  const duoIds = useMemo(() => new Set(duoItems.map(i => i.id)), [duoItems]);
  const sideItems = useMemo(() => rankedItems.filter(i => !duoIds.has(i.id)), [rankedItems, duoIds]);

  useEffect(() => {
    if (announceData.length > 0 && announceTab >= announceData.length) setAnnounceTab(0);
  }, [announceData.length, announceTab]);

  // ── 滚动位置恢复 ──
  // 从公告详情页返回时，恢复离开首页时的滚动位置（router.back() + bfcache 的补充保障）
  const saveHomeScroll = useCallback(() => {
    sessionStorage.setItem('homeScrollY', String(window.scrollY));
  }, []);
  useEffect(() => {
    const saved = sessionStorage.getItem('homeScrollY');
    if (saved) {
      sessionStorage.removeItem('homeScrollY');
      const y = parseInt(saved, 10);
      requestAnimationFrame(() => window.scrollTo(0, y));
    }
  }, []);

  // 门户入口 URL：默认 portalURL（生产可用 NEXT_PUBLIC_*_PORTAL_URL 覆盖）；注意 portalURL
  // SSR 阶段无 window 会返回 localhost——须挂载后（mounted）再求值，否则局域网访问的入口卡片错指 localhost。
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // 供应商入口不带 forceLogin=1（2026-09-28）：该参数曾让登录页挂载即登出、
  // 顶掉正在使用的供应商会话——打开入口页不应有任何会话副作用，点「登录」成功才轮换。
  const SUPPLIER_URL = process.env.NEXT_PUBLIC_SUPPLIER_PORTAL_URL ?? portalURL('supplier', '/login');
  const WEB_URL = process.env.NEXT_PUBLIC_WEB_PORTAL_URL ?? portalURL('web', '/login');

  // 入口 href 兜底用 undefined 而非 '#'（2026-10-30 用户实录）：dev 重建后旧标签 JS 失效（Next stale）
  // 掉回服务端 DOM，'#'+target=_blank 点击=新标签复制当前页；无 href 不导航，JS 恢复后自动换真地址。
  const features = [
    { icon: 'cart', title: '电子商城', desc: '办公集采、员工内购、大宗商品', href: 'https://j.youzan.com/-khlqe?shopAutoEnter=1&kdt_id=157422811' },
    { icon: 'share', title: '供应商门户', desc: '供应商注册、投标、反馈', href: mounted ? SUPPLIER_URL : undefined },
    { icon: 'users', title: '采购管理工作台', desc: '信息发布、供应商管理、专家管理', href: mounted ? WEB_URL : undefined },
    { icon: 'safe', title: '在线开评标系统', desc: '在线开标、专家评标、监督归档', href: mounted ? portalURL('expert', '/login?forceLogin=1') : undefined },
  ];


  const cooperation = [
    { icon: 'sun',     title: '阳光透明', desc: '公开公平公正，流程全程可追溯' },
    { icon: 'shield',  title: '合规高效', desc: '规范业务流程，提升采购效率' },
    { icon: 'heart',   title: '互信共赢', desc: '阳光透明合作，互信互利共赢' },
    { icon: 'star',    title: '价值创造', desc: '优化资源配置，创造更大价值' },
  ];

  return (
    <div className="flow-page text-[#18243a] overflow-x-hidden" style={{ fontFamily: '"Microsoft YaHei","PingFang SC",Arial,sans-serif' }}>
      <FlowBackdrop />
      {/* ═══════════════════ Header · 统一顶栏 ═══════════════════ */}
      <UnifiedHeader />

      <main>
        {/* ═══════════════════ Hero ═══════════════════ */}
        <section className="relative min-h-[clamp(380px,36vw,580px)] overflow-hidden">
          {/* SVG clipPath — 用 objectBoundingBox 归一化坐标，实现响应式弧线裁切 */}
          <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
            <defs>
              <clipPath id="heroArcClip" clipPathUnits="objectBoundingBox">
                <path d="M 0,0 L 1,0 L 1,1 A 0.5,0.11 0 0,0 0,1 Z" />
              </clipPath>
            </defs>
          </svg>

          {/* 深蓝内容区 — clip-path 弧形裁切底部，与装饰弧线同范围外扩 8%，确保两端对齐 */}
          <div className="absolute" style={{ left: '-4%', right: '-4%', top: 0, bottom: 0, clipPath: 'url(#heroArcClip)' }}>
            <div className="absolute inset-0 bg-[#0b3d7a]" />
            <div className="absolute inset-0" style={{
              background: 'linear-gradient(90deg,rgba(246,250,255,.95) 0%,rgba(246,250,255,.88) 35%,rgba(246,250,255,.5) 60%,rgba(246,250,255,.15) 100%)',
            }}>
              {heroImages.map((src, i) => (
                <img
                  key={src}
                  src={`/assets/${src}`}
                  alt=""
                  fetchPriority={i === 0 ? 'high' : 'low'}
                  decoding="async"
                  className="absolute inset-0 w-full h-full object-cover transition-opacity duration-700"
                  style={{ opacity: i === heroIndex ? 1 : 0 }}
                />
              ))}
            </div>
          </div>

          <div className="absolute right-6 bottom-16 z-10 flex gap-1.5">
            {heroImages.map((_, i) => (
              <button
                key={i}
                type="button"
                aria-label={`切换到第 ${i + 1} 张背景图`}
                onClick={() => setHeroIndex(i)}
                className="h-1 rounded-full border-0 cursor-pointer transition-all duration-300"
                style={{
                  width: i === heroIndex ? 32 : 16,
                  background: i === heroIndex ? '#064ea2' : 'rgba(255,255,255,0.5)',
                }}
              />
            ))}
          </div>

          {/* 弧线装饰边＋光影（2026-12-23 修复离缝）：与深蓝内容区/clipPath 同框（-4% 外扩、
              同一 objectBoundingBox 归一化路径）——装饰弧与图片裁切底边恒为同一条曲线，
              任意视口宽度/缩放比例下都贴合；旧版 border 圆角近似是独立几何，部分比例下离缝 */}
          <svg
            className="absolute pointer-events-none z-20"
            style={{ left: '-4%', right: '-4%', top: 0, bottom: 0 }}
            viewBox="0 0 1 1"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              {/* 左蓝右绿渐变描边——视觉等价旧版 border-t 蓝 / border-r 绿 */}
              <linearGradient id="heroArcStroke" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stopColor="#0b59ad" />
                <stop offset="1" stopColor="#18a56c" />
              </linearGradient>
            </defs>
            {/* 装饰边线：与 clipPath 完全同一条弧 */}
            <path
              d="M 0,1 A 0.5,0.11 0 0,0 1,1"
              fill="none"
              stroke="url(#heroArcStroke)"
              strokeWidth="0.007"
              strokeLinecap="round"
            />
            {/* 光影一：stroke-dashoffset 动画，光斑严格沿弧线路径运动 */}
            <path
              d="M 0,1 A 0.5,0.11 0 0,0 1,1"
              fill="none"
              stroke="rgba(160,210,255,0.85)"
              strokeWidth="0.016"
              strokeLinecap="round"
              strokeDasharray="0.12 1.4"
              style={{ animation: 'arcDashTravel 6s ease-in-out infinite' }}
            >
            </path>
            {/* 光影二：更亮光点，不同速，形成追逐效果 */}
            <path
              d="M 0,1 A 0.5,0.11 0 0,0 1,1"
              fill="none"
              stroke="rgba(120,230,200,0.7)"
              strokeWidth="0.010"
              strokeLinecap="round"
              strokeDasharray="0.06 1.5"
              style={{ animation: 'arcDashTravel 8s ease-in-out infinite 1.5s' }}
            >
            </path>
          </svg>

          <div className="relative z-20 px-[clamp(40px,4vw,72px)] py-[clamp(56px,5vw,96px)]">
            <GradientText
              colors={['#ffffff', '#d0e4ff', '#c0f0e4', '#e0d8ff', '#ffffff']}
              animationSpeed={8}
              direction="horizontal"
              yoyo={true}
              className="mb-5"
            >
              <h1 className="text-[clamp(40px,3.6vw,62px)] font-black leading-[1.15] tracking-[0.10em] m-0">蜀水云采·智慧水发</h1>
            </GradientText>
            <p className="text-[clamp(16px,1.2vw,20px)] text-white/80 font-medium mb-12 max-w-xl">四川省水利发展集团有限公司统一招采门户 —— 阳光透明、合规高效的电子化招标采购平台</p>
            <div className="flex gap-4">
              <button onClick={() => router.push('/procurement-portal')} className="hero-btn">
                我要采购
              </button>
              <button onClick={() => router.push('/bidding-hall')} className="hero-btn-outline">
                我要投标
              </button>
            </div>
          </div>
        </section>

        {/* ═══════════════════ 快捷入口 ═══════════════════ */}
        <section className="relative z-10 py-8">
          <div className="px-[clamp(20px,2vw,40px)]">
            <div className="flex items-stretch max-w-[1800px] mx-auto gap-2">
              {features.map((f, idx) => (
                <React.Fragment key={f.title}>
                  {idx > 0 && <div className="feature-divider" />}
                  <a href={f.href} target="_blank" rel="noopener noreferrer" suppressHydrationWarning
                    className="relative flex flex-1 items-center gap-3 px-10 py-5 no-underline text-inherit overflow-hidden group feature-entry-card"
                    onMouseMove={e => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      e.currentTarget.style.setProperty('--glow-x', `${e.clientX - rect.left}px`);
                      e.currentTarget.style.setProperty('--glow-y', `${e.clientY - rect.top}px`);
                    }}>
                    <div className="feature-card-glow" />
                    <div className="relative w-10 h-10 shrink-0">
                      <div className="feature-icon-ring" />
                      <div className="w-full h-full rounded-[10px] bg-[#eef3fb] text-[#064ea2] flex items-center justify-center group-hover:bg-[#064ea2] group-hover:text-white transition-all duration-300" dangerouslySetInnerHTML={{ __html: SVG_ICONS[f.icon] }} />
                    </div>
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <strong className="text-[18px] font-bold text-[#1c2941] group-hover:text-[#064ea2] transition-colors whitespace-nowrap">{f.title}</strong>
                      <span className="text-[13px] text-[#8a96aa] group-hover:text-[#5a7da8] transition-colors whitespace-nowrap">{f.desc}</span>
                    </div>
                    <span className="feature-card-arrow">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
                    </span>
                  </a>
                </React.Fragment>
              ))}
            </div>
          </div>
        </section>

        {/* ═══════════════════ 公告信息（主角）═══════════════════ */}
        <section className="relative z-10 py-14 overflow-hidden">
          <div className="relative z-10 px-[clamp(40px,4vw,72px)]">
            {/* ── 标题栏 ── */}
            <div className="flex items-center justify-between mb-8">
              <div className="flex items-center gap-5">
                <div className="announce-title-group">
                  <div className="announce-title-accent" />
                  <h2 className="text-[26px] font-black text-[#18243a]">公告</h2>
                </div>
                <div
                  className="neu-segment"
                  role="group"
                  aria-label="公告类型"
                  data-count={String(announceData.length)}
                  data-index={String(announceTab)}
                >
                  <span className="neu-segment-thumb" aria-hidden="true" />
                  {announceData.map((tab, i) => (
                    <button key={tab.key} onClick={() => setAnnounceTab(i)}
                      className="neu-segment-btn"
                      aria-pressed={i === announceTab}>
                      {tab.label}
                      {tab.items.length > 0 && <span className="neu-segment-count">{tab.items.length}</span>}
                    </button>
                  ))}
                </div>
              </div>
              <a href="/announcements" className="announce-view-all">
                全部公告
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="announce-view-all-arrow"><path d="M9 18l6-6-6-6"/></svg>
              </a>
            </div>

            {/* ── 内容网格 ── */}
            {/* 空态那一支要求「没有出错」（2026-12-04）：公告读取失败、手上又没有数据时，
                此前落到空态、按「暂无公告」显示，下面「公告加载失败」那一支走不到 */}
            {currentAnnounce && rankedItems.length === 0 && !announcementsLoading && !announcementsError ? (
              /* 空类型 tab：固定 8 分类后，无数据的类型呈空态卡片而非隐藏 */
              <div className="h-[300px] rounded-xl flex flex-col items-center justify-center gap-3 text-[#9aa6b8] text-sm"
                style={{ background: 'linear-gradient(135deg, rgba(238,243,251,.9), rgba(230,238,250,.6))' }}>
                <span>「{currentAnnounce.label}」暂无公告</span>
                <span className="text-xs opacity-70">该分类下没有已发布的公告，发布后将在此展示</span>
                <span className="text-xs text-[#b6c0cf]">共 0 项</span>
              </div>
            ) : currentAnnounce && rankedItems.length > 0 ? (
            <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 items-stretch">
              {/* 左右结构（2026-12-22 六轮·用户裁定）：左 3/5=上下两张大屏卡（只放有效期内公告），
                  右 2/5=排序列表（四层序，含过期件）——无内滚动，右列行均匀填充与大屏等高 */}
              <div className="lg:col-span-3 flex flex-col gap-4">
                {duoItems.map(featuredItem => (
                  <div
                    key={featuredItem.id}
                    className="announce-featured announce-featured-duo group flex-1"
                    style={{ '--card-color': featuredItem.color } as React.CSSProperties}
                    onClick={() => { saveHomeScroll(); router.push(`/announcements/${featuredItem.id}?from=home`); }}
                    role="article">
                    <div className="announce-featured-border" />
                    <div className="announce-featured-inner">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="announce-tag shrink-0" style={{ backgroundColor: featuredItem.color }}>{featuredItem.tag}</span>
                        <span className="text-xs text-[#999] shrink-0">{featuredItem.date}</span>
                        {featuredItem.urgent && (
                          <span className="announce-tag-urgent shrink-0">
                            <span className="announce-tag-urgent-dot" />
                            重要
                          </span>
                        )}
                      </div>
                      {/* 标题 — 内嵌 <a> 提供真实链接（SEO + 右键新窗口） */}
                      <h3 className="announce-featured-title">
                        <a href={`/announcements/${featuredItem.id}?from=home`}
                          onClick={(e) => { e.stopPropagation(); saveHomeScroll(); }}
                          className="announce-featured-title-link">
                          {featuredItem.title}
                        </a>
                      </h3>
                      <p className="announce-featured-content-preview">
                        {featuredItem.aiSummary || featuredItem.desc || featuredItem.content.replace(/<h2>.*?<\/h2>/g, '').replace(/<[^>]+>/g, '').trim().slice(0, 320)}
                      </p>
                      <div className="flex items-center justify-between mt-auto">
                        <div className="flex items-center gap-5 text-xs min-w-0">
                          {featuredItem.code && <span className="announce-meta">项目编号 <span className="announce-meta-val">{featuredItem.code}</span></span>}
                          {/* 发布单位为空补「/」——2026-12-08 裁定口径，随 2026-12-22 远端 70faa4def 移植进双大卡 */}
                          <span className="announce-company">
                            {featuredItem.companyName && (
                              <span className="announce-company-dot" style={{ backgroundColor: companyColorMap.get(featuredItem.companyName) ?? 'oklch(0.62 0.02 258)' }} />
                            )}
                            <span className="truncate">{featuredItem.companyName || '/'}</span>
                          </span>
                          {featuredItem.deadline && (
                            <span className="announce-meta">{featuredItem.deadlineLabel} <em className="announce-deadline">{featuredItem.deadline}</em></span>
                          )}
                        </div>
                        <span className="announce-detail-btn shrink-0">查看详情</span>
                      </div>
                    </div>
                  </div>
                ))}
                {duoItems.length === 0 && (
                  /* 该类型下暂无有效期内公告：大屏位出占位卡（列表照常展示过期件） */
                  <div className="flex-1 rounded-xl flex flex-col items-center justify-center gap-2 text-[#9aa6b8] text-sm"
                    style={{ background: 'linear-gradient(135deg, rgba(238,243,251,.9), rgba(230,238,250,.6))' }}>
                    <span>「{currentAnnounce.label}」暂无有效期内的公告</span>
                    <span className="text-xs opacity-70">右侧列表按发布时间展示全部记录</span>
                  </div>
                )}
              </div>

              {/* 右列：排序显示（四层序）——行均匀填充与大屏等高、无内滚动 */}
              <div className="announce-side lg:col-span-2">
                <div className="announce-side-header">
                  <span className="announce-side-title">最新公告</span>
                  <span className="announce-side-count">共 {currentAnnounce.items.length} 项</span>
                </div>
                <div className="announce-side-list">
                  {sideItems.map((item, idx, arr) => (
                    <React.Fragment key={item.id}>
                      {item.titleOnly ? (
                        /* 已下线标题壳（2026-10-20 改可点）：详情为「公示期已过/已下线」提示页 */
                        <a href={`/announcements/${item.id}?from=home`} className="announce-side-item announce-side-item-row6 group" onClick={saveHomeScroll}
                          style={{ '--rank-color': '#b6c0cf', opacity: 0.75 } as React.CSSProperties}>
                          <div className="announce-side-item-rank">{String(idx + 1).padStart(2, '0')}</div>
                          <div className="flex flex-col gap-1 flex-1 min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-[13px] text-[#aaa] shrink-0 tabular-nums">{item.date.slice(5)}</span>
                              {item.companyName && (
                                <span className="announce-company ml-auto min-w-0">
                                  <span className="announce-company-dot" style={{ backgroundColor: companyColorMap.get(item.companyName) ?? 'oklch(0.62 0.02 258)' }} />
                                  <span className="truncate">{item.companyName}</span>
                                </span>
                              )}
                            </div>
                            <span className="announce-side-item-title" style={{ color: '#8a96aa' }}>{item.title}</span>
                          </div>
                        </a>
                      ) : (
                        <a href={`/announcements/${item.id}?from=home`}
                          className="announce-side-item announce-side-item-row6 group"
                          onClick={saveHomeScroll}
                          style={{ '--rank-color': item.color } as React.CSSProperties}>
                          <div className="announce-side-item-rank">{String(idx + 1).padStart(2, '0')}</div>
                          <div className="flex flex-col gap-1 flex-1 min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-[13px] text-[#aaa] shrink-0 tabular-nums">{item.date.slice(5)}</span>
                              {item.companyName && (
                                <span className="announce-company ml-auto min-w-0">
                                  <span className="announce-company-dot" style={{ backgroundColor: companyColorMap.get(item.companyName) ?? 'oklch(0.62 0.02 258)' }} />
                                  <span className="truncate">{item.companyName}</span>
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="announce-side-item-title flex-1 min-w-0">{item.title}</span>
                              {item.deadline && (
                                <span className="announce-row-deadline shrink-0">{item.deadline}</span>
                              )}
                            </div>
                          </div>
                        </a>
                      )}
                      {idx < arr.length - 1 && <div className="announce-side-divider" aria-hidden="true" />}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </div>
            ) : announcementsLoading ? (
              <div className="h-[300px] rounded-xl bg-[#eef3fb] animate-pulse" />
            ) : announcementsError ? (
              <div className="h-[200px] flex flex-col items-center justify-center gap-3 text-[#9aa6b8] text-sm">
                <span>公告加载失败</span>
                <button onClick={loadAnnouncements} className="neu-btn-soft">刷新</button>
              </div>
            ) : (
              <div className="h-[200px] flex items-center justify-center text-[#9aa6b8] text-sm">暂无公告</div>
            )}
          </div>
        </section>

        {/* ═══════════════════ 价值观 ═══════════════════ */}
        <section className="relative py-12 overflow-hidden">
          <img src="/assets/bg-waterworks-bottom.png" alt="" className="absolute inset-0 w-full h-full object-cover object-bottom opacity-50" />
          <div className="absolute inset-0" style={{ background: "linear-gradient(0deg, transparent 0%, oklch(0.975,0.012,258/0.6) 60%, oklch(0.975,0.012,258/0.95) 100%)" }} />
          <div className="relative z-10 px-[clamp(40px,4vw,72px)]">
            <h2 className="value-title">携手水发　共创阳光招采新未来</h2>
            <div className="flex items-stretch max-sm:grid max-sm:grid-cols-2 max-sm:gap-4">
              {cooperation.map((item, i) => (
                <React.Fragment key={i}>
                  <div className="flex-1 flex items-center gap-4">
                    <div className="value-icon" dangerouslySetInnerHTML={{ __html: SVG_ICONS[item.icon] }} />
                    <div>
                      <strong className="value-item-title">{item.title}</strong>
                      <span className="value-item-desc">{item.desc}</span>
                    </div>
                  </div>
                  {i < cooperation.length - 1 && <div className="value-divider" />}
                </React.Fragment>
              ))}
            </div>
          </div>
        </section>

        {/* ═══════════════════ 友情链接 · Footer（玻璃雾化，与顶栏通透呼应）═══════════════════ */}
        <footer className="footer-glass">
          <div className="px-[clamp(40px,4vw,72px)]">
            {/* ── 友情链接（内凹轨道整体：标签首段 + 轨道上凸起瓷片链接）── */}
            <div className="flex justify-center py-6">
              <div className="footer-links-well">
                <span className="footer-links-label select-none">
                  <span className="block w-1 h-1 rounded-full bg-[#0891a0]" />
                  友情链接
                </span>
                <a href="https://slt.sc.gov.cn/" target="_blank" rel="noopener noreferrer" className="footer-link">
                  四川省水利厅
                  <svg className="footer-link-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </a>
                <a href="https://www.scsfjt.com/" target="_blank" rel="noopener noreferrer" className="footer-link">
                  四川省水利发展集团有限公司
                  <svg className="footer-link-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </a>
                <a href="https://www.scswhi.com.cn/" target="_blank" rel="noopener noreferrer" className="footer-link">
                  四川水发勘测设计研究有限公司
                  <svg className="footer-link-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </a>
                <a href="https://www.sdgcj.cn/" target="_blank" rel="noopener noreferrer" className="footer-link">
                  四川水发建设有限公司
                  <svg className="footer-link-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </a>
                <a href="https://www.dsjt.cc/" target="_blank" rel="noopener noreferrer" className="footer-link">
                  四川水发投资有限公司
                  <svg className="footer-link-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>
                </a>
              </div>
            </div>

            {/* ── 底部信息带（2026-10-26）：品牌©版权 + 集团版权所有·备案瓷片，样式见 globals.css .footer-legal ── */}
            <div className="footer-legal">
              <span className="footer-legal-brand">© 2026 蜀水云采·智慧水发</span>
              <span className="footer-legal-meta">
                <span className="footer-legal-owner">Copyright ® 2026 四川省水利发展集团有限公司 版权所有</span>
                <span className="footer-legal-divider" aria-hidden="true" />
                <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer" className="footer-legal-icp">蜀ICP备2020033056号-1</a>
              </span>
            </div>
          </div>
        </footer>
      </main>

      {/* ═══════════════════ 置顶按钮 ═══════════════════ */}
      <button onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} className="back-to-top">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
      </button>
    </div>
  );
}

/* ━━━━ SVG Icons ━━━━ */
const S = 'width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const SVG_ICONS: Record<string, string> = {
  file: `<svg viewBox="0 0 24 24" ${S}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>`,
  cart: `<svg viewBox="0 0 24 24" ${S}><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>`,
  share: `<svg viewBox="0 0 24 24" ${S}><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>`,
  users: `<svg viewBox="0 0 24 24" ${S}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  safe: `<svg viewBox="0 0 24 24" ${S}><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  sun: `<svg viewBox="0 0 24 24" ${S}><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" ${S}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  heart: `<svg viewBox="0 0 24 24" ${S}><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`,
  star: `<svg viewBox="0 0 24 24" ${S}><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
};
