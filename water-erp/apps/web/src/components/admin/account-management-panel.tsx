"use client";

import { Fragment, useCallback, useEffect, useState, useTransition } from "react";
import {
  Ban,
  Building2,
  CircleCheck,
  Eye,
  EyeOff,
  KeyRound,
  Fingerprint,
  Globe,
  LogOut,
  Loader2,
  Pencil,
  Plus,
  ShieldCheck,
  Snowflake,
  Trash2,
  UserCog,
  Search,
  AlertTriangle,
} from "lucide-react";
import { Modal } from "@/components/workbench";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { userFacingMessage } from "@water-erp/client";
import { NO_STORED_PASSWORD_HINT, SESSION_CHANGED_403, storedPasswordFailureText } from "@/lib/stored-password-copy";
import { fetchCurrentUser, type AuthRole } from "@/lib/api/auth";
import { isPasswordAcceptable, PASSWORD_POLICY_MESSAGE } from "@water-erp/shared";
import { PasswordStrengthMeter } from "@/components/password-strength-meter";
import { RegistrationReviewPanel } from "@/components/admin/registration-review-panel";
import { UnitSearchSelect } from "@/components/login/unit-search-select";
import { PasswordRequestsPanel } from "@/components/admin/password-requests-panel";
import { CompaniesModal } from "@/components/admin/companies-modal";
import { SupplierCompanyMultiSelect } from "@/components/admin/supplier-company-multi-select";
import { ROLE_LABELS } from "@/lib/role-labels";
import {
  createAccount,
  deleteAccount,
  fetchAccounts,
  fetchCompanyOptions,
  fetchLoginIps,
  fetchPendingSummary,
  fetchSharedIps,
  fetchSupplierAccounts,
  freezeAccount,
  revealAccountPassword,
  resetAccountPassword,
  unfreezeAccount,
  updateAccount,
  updateSupplierCompanies,
  type AdminAccount,
  type CompanyOption,
  type LoginIpEntry,
  type SharedIpGroup,
  type SupplierAccount,
} from "@/lib/api/accounts";

// 权限设定与注册/审核一致：管理权限 → leader、办公权限 → staff
const PERMISSION_OPTIONS = [
  { value: "management", label: "管理权限", role: "leader" as AuthRole },
  { value: "office", label: "办公权限", role: "staff" as AuthRole },
];

const PERMISSION_ROLE: Record<string, AuthRole> = { management: "leader", office: "staff" };

/** 内部角色 → 权限档位；特殊角色（admin/供应商/专家/开标主持）返回 null 不可改 */
function roleToPermission(role: AuthRole): "management" | "office" | null {
  if (role === "leader") return "management";
  if (role === "staff") return "office";
  return null;
}

/** 列表展示：内部角色显示权限档位，特殊角色显示原角色标签 */
function permissionLabel(role: AuthRole): string {
  const p = roleToPermission(role);
  if (p) return PERMISSION_OPTIONS.find((o) => o.value === p)!.label;
  return ROLE_LABELS[role] ?? role;
}

/** 权限配色（2026-11-04 用户口径）：管理权限（含管理员/开标主持等管理侧角色）=品牌蓝、办公权限=石板灰 */
const PERMISSION_TONE: Record<"management" | "office", string> = {
  management: "bg-[rgba(122,168,255,0.18)] text-[color:var(--accent)]",
  office: "bg-[rgba(100,116,139,0.1)] text-[rgba(71,85,105,0.95)]",
};

function permissionToneCls(role: AuthRole): string {
  // 特殊角色（admin/bid_host）无档位，归管理侧蓝色
  return PERMISSION_TONE[roleToPermission(role) ?? "management"];
}

/** 组内排序（2026-11-04 用户口径）：管理权限在前、特殊角色（管理员/开标主持）居中、办公权限殿后；同档保持原序 */
function permissionRank(role: AuthRole): number {
  if (role === "leader") return 0;
  if (role === "staff") return 2;
  return 1;
}

const inputCls = "neu-input w-full text-sm";

/** IP/时间列显示格式：无记录「—」；IP 换行 + 相对友好的短时间（MM-DD HH:mm） */
function formatLoginAt(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 供应商账号状态标签（2026-11-23 修复「停用后误显待审核」）：
 * 供应商处置/管线态（supplier.status）优先于账号级 isFrozen/isActive——停用/黑名单后端联动
 * User.isActive=false，与注册待审同值，纯账号三态词汇无法分辨。词汇对齐 shared SUPPLIER_STATUS_LABEL。
 */
function supplierAccountStatus(s: SupplierAccount): { label: string; cls: string } {
  const st = s.supplier?.status;
  if (st === "BLACKLIST") return { label: "黑名单", cls: "bg-[rgba(215,89,89,0.1)] text-[color:var(--danger)]" };
  if (st === "DISABLED") return { label: "已停用", cls: "bg-[rgba(100,116,139,0.12)] text-[#64748b]" };
  if (st === "REJECTED") return { label: "审核不通过", cls: "bg-[rgba(100,116,139,0.12)] text-[#64748b]" };
  if (st === "RETURNED") return { label: "已退回补正", cls: "bg-[rgba(234,138,42,0.14)] text-[#b45309]" };
  if (s.isFrozen) return { label: "已冻结", cls: "bg-[rgba(215,89,89,0.1)] text-[color:var(--danger)]" };
  if (s.isActive) return { label: "已激活", cls: "bg-[rgba(92,181,150,0.12)] text-[#1d7a5f]" };
  return { label: "待审核", cls: "bg-[rgba(234,179,8,0.12)] text-[#a16207]" };
}

function statusOf(account: AdminAccount): "frozen" | "pending" | "active" {
  if (account.isFrozen) return "frozen";
  if (!account.isActive) return "pending";
  return "active";
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  frozen: { label: "已冻结", cls: "bg-[rgba(215,89,89,0.12)] text-[color:var(--danger)]" },
  pending: { label: "未激活", cls: "bg-[rgba(233,194,111,0.14)] text-[rgba(176,134,55,0.96)]" },
  active: { label: "正常", cls: "bg-[rgba(92,181,150,0.12)] text-[rgba(42,140,110,0.92)]" },
};

/**
 * 错误文案归一：403 = 会话身份错位（页面是旧版本代码、或共享 cookie 被其他
 * 标签页登录的普通账号覆盖，后端按 cookie 认成了非管理员）——刷新页面即可恢复，
 * 明确告知用户怎么办，而不是干巴巴一句「无权访问」。
 */
function friendlyError(e: unknown, fallback: string): string {
  if (e instanceof ApiError && e.status === 403) return SESSION_CHANGED_403;
  return userFacingMessage(e, fallback);
}

/**
 * 口令规则的问号气泡（2026-12-23 用户裁定：规则原写在输入框的占位文字里，一输入就看不见了）。
 * 建号弹窗的「初始密码」与改密弹窗的「新密码」共用：与项目管理弹窗是同一套
 * （pm-help-anchor / pm-help-dot / pm-help-tip）——鼠标悬停、键盘 Tab 聚焦问号时弹出；
 * 读屏软件靠输入框的 aria-describedby 念出规则（指回这里传进去的 id）。
 */
function PasswordRuleHint({ id }: { id: string }) {
  return (
    <span className="pm-help-anchor" tabIndex={0}>
      <span className="pm-help-dot" role="img" aria-label="口令规则说明">?</span>
      <span className="pm-help-tip !w-max whitespace-nowrap" id={id} role="tooltip">
        至少 8 位，含大写、小写、数字、特殊字符中的 3 种
      </span>
    </span>
  );
}

export function AccountManagementPanel() {
  const [currentUser, setCurrentUser] = useState<AuthRole | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AdminAccount[]>([]);
  const [loading, setLoading] = useState(true);
  // 页面级致命错误（加载失败整页态）；操作类成功/报错一律走 sonner toast 顶部弹出即消失（2026-11-04 用户口径）
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [isPending, startTransition] = useTransition();
  // 三合一（2026-08-21）：注册审核 / 密码审批并入账号管理
  const [tab, setTab] = useState<"list" | "registration" | "password">("list");
  // 深链（2026-09-26）：通知 link 带 ?tab= 直达对应审批分区（挂载读一次 + 参数变化响应）
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t === "registration" || t === "password" || t === "list") setTab(t);
  }, []);
  // 2026-09-14：账号列表双分区——工作人员（审批管理，保留现状）/ 供应商（只读 + 密码查看 + 归属调整）
  const [listView, setListView] = useState<"staff" | "supplier">("staff");
  const [sharedIps, setSharedIps] = useState<Record<string, string[]>>({});
  const [suppliers, setSuppliers] = useState<SupplierAccount[]>([]);
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [revealed, setRevealed] = useState<Record<string, string | null>>({});
  const [revealingId, setRevealingId] = useState<string | null>(null);
  // 登录 IP 存证（2026-09-28）：单账号「查看全部 IP」弹窗 + 跨供应商串号检测弹窗
  const [ipTarget, setIpTarget] = useState<SupplierAccount | null>(null);
  const [sharedIpsOpen, setSharedIpsOpen] = useState(false);
  // admin 工具窗口（2026-10-09）：单位管理（与账号语义相邻，留弹窗）；
  // 合规规则/系统健康同日迁出为独立页挂侧栏「系统管理」组，不再由本页承载
  const [toolView, setToolView] = useState<"companies" | null>(null);

  const [formState, setFormState] = useState<
    { mode: "create" } | { mode: "edit"; account: AdminAccount } | null
  >(null);
  const [resetTarget, setResetTarget] = useState<AdminAccount | null>(null);
  const [confirmState, setConfirmState] = useState<
    { type: "delete" | "freeze" | "unfreeze"; account: AdminAccount } | null
  >(null);

  const loadAccounts = useCallback(async () => {
    try {
      const user = await fetchCurrentUser();
      setCurrentUser(user.role);
      setCurrentUserId(user.id);
      if (user.role !== "admin") {
        setAccounts([]);
        return;
      }
      setAccounts(await fetchAccounts());
      // 供应商视图数据（失败不阻断工作人员列表）
      const [supplierRes, companyRows] = await Promise.all([
        fetchSupplierAccounts().catch(() => ({ rows: [] as SupplierAccount[], sharedIps: {} as Record<string, string[]> })),
        fetchCompanyOptions().catch(() => [] as CompanyOption[]),
      ]);
      setSuppliers(supplierRes.rows);
      setSharedIps(supplierRes.sharedIps ?? {});
      setCompanies(companyRows);
    } catch (error) {
      setErrorMessage(friendlyError(error, "加载账号列表失败。"));
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    void loadAccounts().finally(() => setLoading(false));
  }, [loadAccounts]);

  // 待审批汇总（红标数据源）：登录态确认后拉取，审批动作后 refresh() 重拉
  const [pending, setPending] = useState({ registrations: 0, passwordChanges: 0, passwordResets: 0, profileChanges: 0, total: 0 });
  const loadPending = useCallback(() => {
    fetchPendingSummary().then(setPending).catch(() => {});
  }, []);
  useEffect(() => { if (currentUser === "admin") loadPending(); }, [currentUser, loadPending]);

  const refresh = () => {
    startTransition(async () => {
      await loadAccounts();
      loadPending();
    });
  };

  const filtered = accounts.filter((a) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      a.username.toLowerCase().includes(q) ||
      a.displayName.toLowerCase().includes(q) ||
      (a.company ?? "").toLowerCase().includes(q)
    );
  });

  // 未归属巡检（2026-09-17）：公司隔离引擎读 User.companyId，按 company 文本分组会漏掉
  // 「有公司名但无 companyId」的坏数据——此处按 id 计数，>0 时在工作人员分区头亮警示。
  const unassignedCount = accounts.filter((a) => !a.companyId).length;

  // 按公司分组（工作人员：User.company；供应商：Supplier.companyName；未归属沉底）
  const groupBy = <T,>(rows: T[], keyOf: (row: T) => string) =>
    Object.entries(
      rows.reduce<Record<string, T[]>>((acc, row) => {
        const key = keyOf(row).trim() || "未归属";
        (acc[key] ??= []).push(row);
        return acc;
      }, {}),
    ).sort((x, y) => {
      if (x[0] === "未归属") return 1;
      if (y[0] === "未归属") return -1;
      return x[0].localeCompare(y[0]);
    });
  // 工作人员组内排序（2026-11-04）：管理权限 → 特殊角色 → 办公权限
  const staffGroups = groupBy(filtered, (a) => a.company ?? "").map(
    ([name, rows]) =>
      [name, [...rows].sort((x, y) => permissionRank(x.role) - permissionRank(y.role))] as [string, AdminAccount[]],
  );

  const supplierFiltered = suppliers.filter((s) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      (s.supplier?.name ?? "").toLowerCase().includes(q) ||
      s.username.toLowerCase().includes(q) ||
      s.displayName.toLowerCase().includes(q)
    );
  });
  const supplierGroups = groupBy(supplierFiltered, (s) => s.supplier?.companyName ?? "");

  const toggleReveal = async (id: string) => {
    if (revealed[id] !== undefined) {
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    setRevealingId(id);
    try {
      const r = await revealAccountPassword(id);
      // 没有存档密码（密码为空）不另弹提示：格子里直接写「重置一次后即可查看」，与改密窗口同一句（2026-12-23 用户裁定）
      setRevealed((prev) => ({ ...prev, [id]: r.password }));
    } catch (error) {
      toast.error(storedPasswordFailureText(error));
    } finally {
      setRevealingId(null);
    }
  };

  // 归属公司多选保存（2026-11-04）：替换集提交 → 本地行更新 + sonner toast（自动消失，
  // 不再进长留的 actionMessage 横幅）；错误同样走 toast，不打断浏览
  const saveSupplierCompanies = async (id: string, companyIds: string[]) => {
    try {
      const r = await updateSupplierCompanies(id, companyIds);
      setSuppliers((prev) =>
        prev.map((s) =>
          s.id === id && s.supplier
            ? { ...s, supplier: { ...s.supplier, companies: r.companies, companyId: r.companyId, companyName: r.companyName } }
            : s,
        ),
      );
      toast.success("归属公司已调整");
    } catch (error) {
      toast.error(friendlyError(error, "调整归属公司失败。"));
      throw error; // 让组件停在展开态（不静默关闭）
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-[360px] items-center justify-center">
        <div className="inline-flex items-center gap-3 text-sm text-[color:var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" />
          正在加载账号列表…
        </div>
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="rounded-[20px] border border-[rgba(215,89,89,0.18)] bg-[rgba(255,241,241,0.76)] px-5 py-4 text-sm text-[color:var(--danger)]">
        {errorMessage}
      </div>
    );
  }

  if (currentUser !== "admin") {
    return (
      <div className="rounded-[20px] border border-white/60 bg-white/62 px-6 py-6 text-sm leading-7 text-[color:var(--muted-foreground)]">
        当前账号不是管理员，无法使用账号管理。请使用管理员账号登录。
      </div>
    );
  }

  const SUBTITLE: Record<typeof tab, string> = {
    list: "账号的新增、删除、权限与冻结管理",
    registration: "审核新账号的注册申请并分配权限",
    password: "处理修改密码、忘记密码与资料变更的审批",
  };

  return (
    <div className="space-y-5">
      {/* 页面标题卡片（与其他板块同款 page-hero）+ tab 第二行 */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <UserCog size={17} strokeWidth={1.9} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <div className="page-hero__title">账号管理</div>
                {pending.total > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold text-[var(--danger)]" style={{ background: "color-mix(in oklch, var(--danger) 9%, transparent)" }}>
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--danger)]" />
                    {pending.total} 项待审
                  </span>
                )}
              </div>
              <div className="page-hero__sub">{SUBTITLE[tab]}</div>
            </div>
          </div>

          <div className="page-hero__right">
            {/* 公司信息管理（原「单位管理」，2026-10-10 更名增强：弹窗内可维护全量公司的开标/监督/采购人信息）；
                合规规则/系统健康已迁侧栏「系统管理」组独立页（2026-10-09 迁出），本页不再重复入口 */}
            <button type="button" onClick={() => setToolView("companies")} className="neu-btn-soft" title="公司信息与业绩维护（全部公司）">公司信息管理</button>
            {tab === "list" && listView === "staff" ? (
              <button
                type="button"
                onClick={() => setFormState({ mode: "create" })}
                className="neu-btn-soft"
              >
                <Plus size={15} strokeWidth={2} />
                新增账号
              </button>
            ) : null}
          </div>
        </div>

        <div className="page-hero__divider" />
      </div>

      {/* 工具栏卡片：文字下划线 tab + 搜索（白色为主的克制风格） */}
      <div className="wb-toolbar">
        <div className="flex w-full flex-wrap items-end justify-between gap-3 border-b border-[color-mix(in_oklch,var(--muted-foreground)_16%,transparent)]">
          <div className="flex" role="tablist" aria-label="账号管理视图">
            <button type="button" role="tab" aria-selected={tab === "list"} className={`page-tab ${tab === "list" ? "is-active" : ""}`} onClick={() => setTab("list")}>
              <UserCog size={13} strokeWidth={1.9} />
              账号列表
            </button>
            <button type="button" role="tab" aria-selected={tab === "registration"} className={`page-tab ${tab === "registration" ? "is-active" : ""}`} onClick={() => setTab("registration")}>
              <ShieldCheck size={13} strokeWidth={1.9} />
              注册审核
              <PendingBadge count={pending.registrations} />
            </button>
            <button type="button" role="tab" aria-selected={tab === "password"} className={`page-tab ${tab === "password" ? "is-active" : ""}`} onClick={() => setTab("password")}>
              <KeyRound size={13} strokeWidth={1.9} />
              安全审批
              <PendingBadge count={pending.passwordChanges + pending.passwordResets + pending.profileChanges} />
            </button>
          </div>
          {/* 列表 tab 显示搜索框；其他 tab 等高占位（二级分区切换已下移到列表上方独立一层） */}
          {tab === "list" ? (
            <div className="relative mb-1.5 w-[280px] shrink-0">
              <Search size={14} className="absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[var(--muted-foreground)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索用户名 / 姓名 / 公司"
                aria-label="搜索账号"
                className="neu-input neu-input-sm !pl-9 w-full text-sm"
              />
            </div>
          ) : (
            <div aria-hidden className="mb-1.5 h-9 w-[280px] shrink-0" />
          )}
        </div>
      </div>

      {tab === "registration" ? (
        <RegistrationReviewPanel
          onAccountsChanged={() => {
            // 通过/拒绝注册改变了账号集合与待审计数——静默刷新列表与红标数据
            // （切回账号列表无需手动刷新；注册审核角标即时回落）
            startTransition(async () => {
              await loadAccounts();
              loadPending();
            });
          }}
        />
      ) : tab === "password" ? (
        <PasswordRequestsPanel onChanged={() => loadPending()} />
      ) : (
      <>

      {/* 二级分区层（仅「账号列表」tab）：工作人员=审批管理 / 供应商=只读+密码查看 —— 与页面级 tab 分层 */}
      {tab === "list" && (
        <div className="flex items-center justify-between gap-3">
          <div
            className="neu-segment w-full max-w-[320px]"
            role="group"
            aria-label="账号分区"
            data-index={listView === "supplier" ? "1" : "0"}
          >
            <span aria-hidden className="neu-segment-thumb" />
            <button
              type="button"
              aria-pressed={listView === "staff"}
              onClick={() => setListView("staff")}
              className="neu-segment-btn"
            >
              <UserCog size={13} strokeWidth={1.9} />
              内部人员账号
              <span className="neu-segment-count">{accounts.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={listView === "supplier"}
              onClick={() => setListView("supplier")}
              className="neu-segment-btn"
            >
              <Building2 size={13} strokeWidth={1.9} />
              供应商账号
              <span className="neu-segment-count">{suppliers.length}</span>
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {listView === "supplier" && (
              <button
                type="button"
                onClick={() => setSharedIpsOpen(true)}
                className="neu-btn-xs !h-8"
                title="检测不同供应商是否登录过相同 IP（串号预警）"
              >
                <Globe size={13} strokeWidth={1.9} />
                IP 串号检测
              </button>
            )}
            {listView === "staff" && unassignedCount > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold text-[var(--warning)]"
                style={{ backgroundColor: "color-mix(in oklch, var(--warning) 10%, transparent)" }}
                title="这些账号未归属公司，在按公司展示的页面中不会出现——请在「修改」中补填公司"
              >
                <AlertTriangle size={10} strokeWidth={2.2} />
                {unassignedCount} 个账号未归属公司
              </span>
            )}
          </div>
        </div>
      )}

      {/* 列表（工作人员：审批管理，保留现状；供应商：只读视图） */}
      {listView === "staff" ? (
      <div className="overflow-hidden rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.18)] bg-[oklch(1_0_0_/_0.88)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.7),2px_2px_6px_oklch(0.5_0.08_258_/_0.1),-1px_-1px_4px_oklch(1_0_0_/_0.85)]">
        <div className="overflow-x-auto">
          {/* 列宽稳健化（2026-10-22）：table-fixed + colgroup 显式列宽——列宽由表头决定、
              不再被长内容（手机号/公司名/操作按钮）撑爆；单元格内容截断+悬停看全文，跨浏览器一致 */}
          <table className="w-full min-w-[960px] table-fixed border-collapse text-sm">
            <colgroup>
              <col style={{ width: '18%' }} />{/* 账号（用户名+手机两行） */}
              <col style={{ width: '14%' }} />{/* 姓名 */}
              <col style={{ width: '12%' }} />{/* 权限 */}
              <col style={{ width: '14%' }} />{/* 部门 */}
              <col style={{ width: '10%' }} />{/* 状态 */}
              <col style={{ width: '32%' }} />{/* 操作（4 按钮） */}
            </colgroup>
            <thead>
              <tr className="border-b border-white/70 text-center text-xs text-[color:var(--muted-foreground)]">
                <th className="px-4 py-3 font-medium">账号</th>
                <th className="px-4 py-3 font-medium">姓名</th>
                <th className="px-4 py-3 font-medium">权限 / 角色</th>
                <th className="px-4 py-3 font-medium">部门</th>
                <th className="px-4 py-3 font-medium">状态</th>
                <th className="px-4 py-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {staffGroups.map(([groupName, rows]) => (
                <Fragment key={groupName}>
                  <tr className="border-b border-white/55 bg-[color-mix(in_oklch,var(--accent)_5%,transparent)]">
                    <td colSpan={6} className="px-4 py-2 text-left text-xs font-semibold tracking-wide text-[color:var(--accent)]">
                      <Building2 size={12} strokeWidth={2} className="mr-1 inline-block align-[-1px]" />
                      {groupName}
                      <span className="ml-1.5 font-normal text-[color:var(--muted-foreground)]">{rows.length} 个账号</span>
                    </td>
                  </tr>
                  {rows.map((account) => {
                const status = statusOf(account);
                const meta = STATUS_META[status];
                const self = currentUserId && account.id === currentUserId;
                return (
                  <tr key={account.id} className="border-b border-white/55 last:border-0 hover:bg-white/40">
                    <td className="px-4 py-3 text-center">
                      <div className="truncate font-medium text-[color:var(--foreground)]" title={account.username}>
                        {account.username}
                        {self ? (
                          <span className="ml-1.5 text-[10px] text-[color:var(--muted-foreground)]">（我）</span>
                        ) : null}
                      </div>
                      <div className="truncate text-xs text-[color:var(--muted-foreground)]" title={account.phone ?? ''}>{account.phone ?? "—"}</div>
                    </td>
                    <td className="px-4 py-3 text-center text-[color:var(--foreground)]"><span className="block truncate" title={account.displayName}>{account.displayName}</span></td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold leading-none ${permissionToneCls(account.role)}`}>
                        {permissionLabel(account.role)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center text-[color:var(--muted-foreground)]">
                      <span className="block truncate" title={account.departmentName ?? ''}>{account.departmentName || "—"}</span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold leading-none ${meta.cls}`}>
                        {status === "frozen" ? <Snowflake size={11} strokeWidth={2} /> : status === "active" ? <CircleCheck size={11} strokeWidth={2} /> : null}
                        {meta.label}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setFormState({ mode: "edit", account })}
                          className="inline-flex h-8 items-center gap-1 rounded-[10px] border border-white/60 bg-white/62 px-2.5 text-xs font-medium text-[color:var(--foreground)] transition hover:bg-white/85"
                          title="修改资料 / 权限"
                        >
                          <Pencil size={13} strokeWidth={1.9} />
                          资料
                        </button>
                        <button
                          type="button"
                          onClick={() => setResetTarget(account)}
                          className="inline-flex h-8 items-center gap-1 rounded-[10px] border border-white/60 bg-white/62 px-2.5 text-xs font-medium text-[color:var(--foreground)] transition hover:bg-white/85"
                          title="修改密码"
                        >
                          <KeyRound size={13} strokeWidth={1.9} />
                          改密
                        </button>
                        <button
                          type="button"
                          disabled={!!self}
                          onClick={() =>
                            setConfirmState({
                              type: status === "frozen" ? "unfreeze" : "freeze",
                              account,
                            })
                          }
                          className="inline-flex h-8 items-center gap-1 rounded-[10px] border border-white/60 bg-white/62 px-2.5 text-xs font-medium text-[color:var(--foreground)] transition hover:bg-white/85 disabled:cursor-not-allowed disabled:opacity-40"
                          title={status === "frozen" ? "解冻" : "冻结"}
                        >
                          <Ban size={13} strokeWidth={1.9} />
                          {status === "frozen" ? "解冻" : "冻结"}
                        </button>
                        <button
                          type="button"
                          disabled={!!self}
                          onClick={() => setConfirmState({ type: "delete", account })}
                          className="inline-flex h-8 items-center gap-1 rounded-[10px] border border-[rgba(215,89,89,0.16)] bg-[rgba(255,243,243,0.84)] px-2.5 text-xs font-medium text-[color:var(--danger)] transition hover:bg-[rgba(255,230,230,0.9)] disabled:cursor-not-allowed disabled:opacity-40"
                          title="删除"
                        >
                          <Trash2 size={13} strokeWidth={1.9} />
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <span className="neu-icon-well mb-3 inline-flex h-12 w-12 items-center justify-center rounded-[16px] text-[color:var(--muted-foreground)]">
              <UserCog size={20} strokeWidth={1.6} />
            </span>
            <div className="text-sm font-medium text-[color:var(--foreground)]">没有匹配的账号</div>
            <div className="mt-1 text-sm text-[color:var(--muted-foreground)]">点击右上角「新增账号」创建</div>
          </div>
        ) : null}
      </div>
      ) : (
      <div className="overflow-hidden rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.18)] bg-[oklch(1_0_0_/_0.88)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.7),2px_2px_6px_oklch(0.5_0.08_258_/_0.1),-1px_-1px_4px_oklch(1_0_0_/_0.85)]">
        <div className="overflow-x-auto">
          {/* 列宽稳健化（2026-10-22）：同工作人员表 table-fixed + colgroup */}
          <table className="w-full min-w-[1080px] table-fixed border-collapse text-sm">
            <colgroup>
              <col style={{ width: '18%' }} />{/* 供应商 */}
              <col style={{ width: '15%' }} />{/* 信用代码（=登录账号） */}
              <col style={{ width: '8%' }} />{/* 联系人 */}
              <col style={{ width: '11%' }} />{/* 手机 */}
              <col style={{ width: '9%' }} />{/* 状态 */}
              <col style={{ width: '15%' }} />{/* 归属公司 */}
              <col style={{ width: '9%' }} />{/* 注册 IP */}
              <col style={{ width: '9%' }} />{/* 最近登录 IP */}
              <col style={{ width: '13%' }} />{/* 密码 */}
            </colgroup>
            <thead>
              <tr className="border-b border-white/70 text-center text-xs text-[color:var(--muted-foreground)]">
                <th className="px-4 py-3 font-medium">供应商</th>
                <th className="px-4 py-3 font-medium">信用代码</th>
                <th className="px-4 py-3 font-medium">联系人</th>
                <th className="px-4 py-3 font-medium">手机</th>
                <th className="px-4 py-3 font-medium" style={{ width: 120 }}>状态</th>
                <th className="px-4 py-3 font-medium">归属公司</th>
                <th className="px-4 py-3 font-medium">注册 IP</th>
                <th className="px-4 py-3 font-medium">最近登录 IP</th>
                <th className="px-4 py-3 font-medium" style={{ width: 200 }}>密码</th>
              </tr>
            </thead>
            <tbody>
              {supplierGroups.map(([groupName, rows]) => (
                <Fragment key={groupName}>
                  <tr className="border-b border-white/55 bg-[color-mix(in_oklch,var(--accent)_5%,transparent)]">
                    <td colSpan={9} className="px-4 py-2 text-left text-xs font-semibold tracking-wide text-[color:var(--accent)]">
                      <Building2 size={12} strokeWidth={2} className="mr-1 inline-block align-[-1px]" />
                      {groupName}
                      <span className="ml-1.5 font-normal text-[color:var(--muted-foreground)]">{rows.length} 个账号</span>
                    </td>
                  </tr>
                  {rows.map((s) => (
                    <tr key={s.id} className="border-b border-white/55 last:border-0 hover:bg-white/40">
                      <td className="px-4 py-3 text-center font-medium text-[color:var(--foreground)]">
                        <div className="flex min-w-0 items-center justify-center gap-1.5">
                          <span className="min-w-0 truncate" title={s.supplier?.name ?? s.displayName ?? ''}>{s.supplier?.name ?? s.displayName}</span>
                          {s.supplier?.isTemporary ? (
                            <span className="shrink-0 rounded-full bg-[rgba(234,179,8,0.12)] px-2 py-0.5 text-[10px] font-semibold leading-none text-[#a16207]">临时</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center font-mono text-xs text-[color:var(--muted-foreground)]"><span className="block truncate" title={s.supplier?.creditCode ?? ''}>{s.supplier?.creditCode ?? "—"}</span></td>
                      <td className="px-4 py-3 text-center text-[color:var(--foreground)]"><span className="block truncate" title={s.displayName || ""}>{s.displayName || "—"}</span></td>
                      <td className="px-4 py-3 text-center text-[color:var(--muted-foreground)]"><span className="block truncate" title={s.phone ?? ""}>{s.phone ?? "—"}</span></td>
                      <td className="px-4 py-3 text-center">
                        {(() => {
                          const badge = supplierAccountStatus(s);
                          return (
                            <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold leading-none ${badge.cls}`}>
                              {badge.label}
                            </span>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <SupplierCompanyMultiSelect
                          companies={companies}
                          selectedIds={s.supplier?.companies?.map((c) => c.id) ?? (s.supplier?.companyId ? [s.supplier.companyId] : [])}
                          onSave={(ids) => saveSupplierCompanies(s.id, ids)}
                        />
                      </td>
                      <td className="px-4 py-3 text-center">
                        {s.regIp ? (
                          <span
                            className={`font-mono text-xs font-medium ${sharedIps[s.regIp] ? 'text-[var(--danger)] font-bold' : 'text-[color:var(--foreground)]'}`}
                            title={sharedIps[s.regIp] ? `与以下供应商的注册/登录 IP 一致：${sharedIps[s.regIp].join('、')}` : s.regIp}
                          >
                            {s.regIp}
                          </span>
                        ) : (
                          <span className="text-xs text-[color:var(--muted-foreground)]">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {s.lastLogin?.ip ? (
                          <button
                            type="button"
                            onClick={() => setIpTarget(s)}
                            className="group inline-flex flex-col items-center gap-0.5 rounded-[10px] px-2 py-1 transition hover:bg-white/70"
                            title="查看该账号登录过的所有 IP"
                          >
                            <span className={`max-w-full truncate font-mono text-xs font-medium group-hover:text-[color:var(--accent)] ${sharedIps[s.lastLogin.ip] ? 'text-[var(--danger)] font-bold' : 'text-[color:var(--foreground)]'}`} title={sharedIps[s.lastLogin.ip] ? `${s.lastLogin.ip}——与以下供应商的注册/登录 IP 一致：${sharedIps[s.lastLogin.ip].join('、')}` : s.lastLogin.ip}>
                              {s.lastLogin.ip}
                            </span>
                            <span className="text-[10px] leading-none text-[color:var(--muted-foreground)]">
                              {formatLoginAt(s.lastLogin.at)}
                            </span>
                          </button>
                        ) : (
                          <span className="text-xs text-[color:var(--muted-foreground)]">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="inline-flex items-center gap-2 whitespace-nowrap">
                          {revealed[s.id] !== undefined ? (
                            <span
                              className={
                                revealed[s.id] === null
                                  ? "text-xs text-[color:var(--muted-foreground)]"
                                  : "font-mono text-xs tracking-wide text-[color:var(--foreground)]"
                              }
                            >
                              {revealed[s.id] ?? NO_STORED_PASSWORD_HINT}
                            </span>
                          ) : (
                            <span className="tracking-[2px] text-[color:var(--muted-foreground)]">••••••</span>
                          )}
                          <button
                            type="button"
                            onClick={() => void toggleReveal(s.id)}
                            disabled={revealingId === s.id}
                            className="neu-btn-xs !h-7 !px-2"
                            title={revealed[s.id] !== undefined ? "隐藏密码" : "查看密码"}
                          >
                            {revealingId === s.id ? <Loader2 size={12} className="animate-spin" /> : revealed[s.id] !== undefined ? <EyeOff size={12} strokeWidth={1.9} /> : <Eye size={12} strokeWidth={1.9} />}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        {supplierFiltered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <span className="neu-icon-well mb-3 inline-flex h-12 w-12 items-center justify-center rounded-[16px] text-[var(--muted-foreground)]">
              <Building2 size={20} strokeWidth={1.6} />
            </span>
            <div className="text-sm font-medium text-[color:var(--foreground)]">没有匹配的供应商账号</div>
            <div className="mt-1 text-sm text-[color:var(--muted-foreground)]">供应商在供应商门户注册后出现在此处</div>
          </div>
        ) : null}
      </div>
      )}

      {/* 新增 / 编辑表单 */}
      {formState ? (
        <AccountFormModal
          mode={formState.mode}
          account={formState.mode === "edit" ? formState.account : undefined}
          companies={companies}
          pending={isPending}
          onClose={() => setFormState(null)}
          onDone={(msg) => {
            setFormState(null);
            toast.success(msg);
            refresh();
          }}
        />
      ) : null}

      {/* 修改密码 */}
      {resetTarget ? (
        <ResetPasswordModal
          account={resetTarget}
          pending={isPending}
          onClose={() => setResetTarget(null)}
          onDone={(msg) => {
            setResetTarget(null);
            toast.success(msg);
          }}
        />
      ) : null}

      {/* 删除 / 冻结 / 解冻 确认 */}
      {confirmState ? (
        <ConfirmActionModal
          type={confirmState.type}
          account={confirmState.account}
          pending={isPending}
          onClose={() => setConfirmState(null)}
          onDone={(msg) => {
            setConfirmState(null);
            toast.success(msg);
            refresh();
          }}
        />
      ) : null}

      {/* 登录 IP 存证（2026-09-28）：单账号全部登录 IP / 跨供应商串号检测 */}
      {ipTarget ? (
        <LoginIpModal
          account={ipTarget}
          onClose={() => setIpTarget(null)}
        />
      ) : null}
      {sharedIpsOpen ? (
        <SharedIpModal onClose={() => setSharedIpsOpen(false)} />
      ) : null}
      </>
      )}

      {/* admin 工具窗口：单位管理（从页头按钮打开，与 tab 无关） */}
      {toolView === "companies" ? (
        <CompaniesModal
          onClose={() => setToolView(null)}
          onChanged={() => {
            // 单位改名改变公司选项集，静默刷新账号表单/供应商归属下拉
            startTransition(async () => {
              await loadAccounts();
            });
          }}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

function AccountFormModal({
  mode,
  account,
  companies,
  pending,
  onClose,
  onDone,
}: {
  mode: "create" | "edit";
  account?: AdminAccount;
  companies: CompanyOption[];
  pending: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [username, setUsername] = useState(account?.username ?? "");
  const [displayName, setDisplayName] = useState(account?.displayName ?? "");
  const [password, setPassword] = useState("");
  // 权限档位：create 默认办公权限；edit 由当前角色反推，特殊角色不可改
  const initialPermission = account ? roleToPermission(account.role) : null;
  const permissionEditable = mode === "create" || initialPermission !== null;
  const [permission, setPermission] = useState<"management" | "office">(
    initialPermission ?? "office",
  );
  const [company, setCompany] = useState(account?.company ?? "");
  const [departmentName, setDepartmentName] = useState(account?.departmentName ?? "");
  const [phone, setPhone] = useState(account?.phone ?? "");
  const [email, setEmail] = useState(account?.email ?? "");
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (mode === "create") {
      if (username.trim().length < 2) return setError("请输入用户名");
      // 口令策略与注册同一口径（2026-12-08 统一）：≥8 位且三类字符，「中」及以上
      if (!isPasswordAcceptable(password)) return setError(PASSWORD_POLICY_MESSAGE);
    }
    // 姓名 / 公司必填（2026-09-14）：新建与编辑统一
    if (!displayName.trim()) return setError("请输入姓名");
    if (!company.trim()) return setError("请选择公司");
    try {
      if (mode === "create") {
        await createAccount({
          username: username.trim(),
          displayName: displayName.trim(),
          password,
          role: PERMISSION_ROLE[permission],
          company: company.trim() || undefined,
          departmentName: departmentName.trim() || undefined,
          phone: phone.trim() || undefined,
          email: email.trim() || undefined,
        });
        onDone(`已新增账号「${username.trim()}」。`);
      } else if (account) {
        await updateAccount(account.id, {
          displayName: displayName.trim(),
          // 特殊角色（管理员/供应商/专家/开标主持）不改权限
          ...(permissionEditable ? { role: PERMISSION_ROLE[permission] } : {}),
          company: company.trim() || null,
          departmentName: departmentName.trim() || null,
          // 掩码回声防御（2026-10-15）：回填值含 * = 出口掩码，不送该键（后端同样忽略）；
          // 留空 = 清空手机/邮箱；输入完整新值 = 更新
          phone: phone.trim().includes("*") ? undefined : (phone.trim() || null),
          email: email.trim().includes("*") ? undefined : (email.trim() || null),
        });
        onDone(`已更新账号「${account.username}」。`);
      }
    } catch (e) {
      setError(friendlyError(e, "操作失败，请稍后重试。"));
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={mode === "create" ? "新增账号" : `编辑账号「${account?.username}」`}
      size="md"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={pending} className="neu-btn-soft">
            取消
          </button>
          <button type="button" onClick={submit} disabled={pending} className="neu-btn-primary">
            {pending ? <Loader2 size={14} className="animate-spin" /> : null}
            {mode === "create" ? "创建账号" : "保存"}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">
            用户名 {mode === "create" ? <span className="text-[color:var(--danger)]">*</span> : null}
          </span>
          <input
            type="text"
            value={username}
            disabled={mode === "edit"}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="登录账号"
            className={`${inputCls} disabled:opacity-50`}
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">
              姓名 <span className="text-[color:var(--danger)]">*</span>
            </span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="请输入姓名"
              className={inputCls}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">
              权限 <span className="text-[color:var(--danger)]">*</span>
            </span>
            {permissionEditable ? (
              <div
                className="neu-segment"
                role="group"
                aria-label="申请权限"
                data-index={permission === "office" ? "1" : "0"}
              >
                <span aria-hidden className="neu-segment-thumb" />
                {PERMISSION_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={permission === opt.value}
                    onClick={() => setPermission(opt.value as "management" | "office")}
                    className="neu-segment-btn"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : (
              <div className="rounded-[8px] bg-[var(--surface)] px-3 py-2.5 text-xs leading-5 text-[color:var(--muted-foreground)]">
                特殊角色（{permissionLabel(account!.role)}），不可在此修改权限
              </div>
            )}
          </label>
        </div>
        {mode === "create" ? (
          <label className="block">
            <span className="mb-1 flex items-center gap-1 text-xs font-medium text-[color:var(--muted-foreground)]">
              初始密码 <span className="text-[color:var(--danger)]">*</span>
              <PasswordRuleHint id="initial-password-rule" />
            </span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="initial-password-rule"
              className={inputCls}
              autoComplete="new-password"
            />
            {password ? <PasswordStrengthMeter password={password} /> : null}
          </label>
        ) : null}
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">
              公司 <span className="text-[color:var(--danger)]">*</span>
            </span>
            <UnitSearchSelect
              value={company}
              onChange={setCompany}
              placeholder="请选择公司"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">部门</span>
            <input type="text" value={departmentName} onChange={(e) => setDepartmentName(e.target.value)} placeholder="部门" className={inputCls} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">手机号</span>
            <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="手机号" className={inputCls} />
            {mode === "edit" && phone.includes("*") ? (
              <span className="mt-1 block text-[10px] text-[color:var(--muted-foreground)]">
                当前显示为掩码，保持原样提交不会修改；输入完整号码可更新，清空则删除
              </span>
            ) : null}
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-[color:var(--muted-foreground)]">邮箱</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="邮箱" className={inputCls} />
            {mode === "edit" && email.includes("*") ? (
              <span className="mt-1 block text-[10px] text-[color:var(--muted-foreground)]">
                当前显示为掩码，保持原样提交不会修改；输入完整邮箱可更新，清空则删除
              </span>
            ) : null}
          </label>
        </div>
        {error ? <p className="text-xs text-[color:var(--danger)]">{error}</p> : null}
      </div>
    </Modal>
  );
}

function ResetPasswordModal({
  account,
  pending,
  onClose,
  onDone,
}: {
  account: AdminAccount;
  pending: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  // 2026-09-14：改密窗口显示原密码（passwordVault 解密；无副本=本功能上线前的旧密码）
  // 2026-12-21 用户裁定恢复：存档密码归供应商与内部账号（专家账号不存，接口侧判）——进窗口就查，不按角色拦。
  // 2026-12 审计第 6 处曾收窄成「只有供应商账号才查」；而这个按钮只出现在工作人员列表里，区块等于对谁都不显示
  const [currentPassword, setCurrentPassword] = useState<string | null>(null);
  const [currentLoading, setCurrentLoading] = useState(true);
  // 2026-12-23 用户裁定：读取失败与「没有存档密码」分开说——失败原因记在这里，不再把密码置空
  // （置空等于告诉人「重置一次后即可查看」，断网、服务出错时是误导）
  const [readError, setReadError] = useState<string | null>(null);
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  useEffect(() => {
    let alive = true;
    revealAccountPassword(account.id)
      .then((r) => { if (alive) setCurrentPassword(r.password); })
      .catch((e) => { if (alive) setReadError(storedPasswordFailureText(e)); })
      .finally(() => { if (alive) setCurrentLoading(false); });
    return () => { alive = false; };
  }, [account.id]);

  const submit = async () => {
    setError(null);
    // 口令策略与注册同一口径（2026-12-08 统一）：≥8 位且三类字符，「中」及以上
    if (!isPasswordAcceptable(password)) return setError(PASSWORD_POLICY_MESSAGE);
    try {
      await resetAccountPassword(account.id, password);
      onDone(`已重置账号「${account.username}」的密码，其已登录的会话已全部下线。`);
    } catch (e) {
      setError(friendlyError(e, "重置失败，请稍后重试。"));
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
            <KeyRound size={14} strokeWidth={1.9} className="text-[var(--accent)]" />
          </span>
          修改密码
        </span>
      }
      description={
        <span>
          账号 <span className="font-mono font-semibold text-[color:var(--foreground)]">{account.username}</span>
          {account.displayName ? ` · ${account.displayName}` : ""}
        </span>
      }
      size="sm"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={pending} className="neu-btn-soft !h-9 !text-xs">
            取消
          </button>
          <button type="button" onClick={submit} disabled={pending} className="neu-btn-soft !h-9 !text-xs">
            {pending ? <Loader2 size={13} className="animate-spin" /> : null}
            确认修改
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 原密码：内凹展示盒（carved，与代码块同语言）+ 显隐切换 */}
        <div>
          <span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]">
            原密码
          </span>
          <div className="neu-pre flex items-center gap-2.5 rounded-[10px] px-3 py-2.5">
            <Fingerprint size={14} strokeWidth={1.9} className="shrink-0 text-[color:var(--muted-foreground)]" />
            {currentLoading ? (
              <span className="flex flex-1 items-center gap-2 text-xs text-[color:var(--muted-foreground)]">
                <Loader2 size={12} className="animate-spin" /> 正在读取存档的密码…
              </span>
            ) : readError ? (
              <span className="flex-1 text-xs leading-5 text-[color:var(--danger)]">{readError}</span>
            ) : currentPassword ? (
              <>
                <span className="flex-1 truncate font-mono text-sm tracking-wider text-[color:var(--foreground)]">
                  {showCurrent ? currentPassword : "••••••••"}
                </span>
                <button
                  type="button"
                  onClick={() => setShowCurrent((v) => !v)}
                  className="neu-btn-xs !h-7 !px-2"
                  title={showCurrent ? "隐藏原密码" : "显示原密码"}
                >
                  {showCurrent ? <EyeOff size={12} strokeWidth={1.9} /> : <Eye size={12} strokeWidth={1.9} />}
                </button>
              </>
            ) : (
              <span className="flex-1 text-xs leading-5 text-[color:var(--muted-foreground)]">
                {NO_STORED_PASSWORD_HINT}
              </span>
            )}
          </div>
        </div>
        {/* 新密码：neu-input + 显隐切换；口令规则在标签旁的问号气泡里（PasswordRuleHint） */}
        <label className="block">
          <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-[color:var(--muted-foreground)]">
            新密码 <span className="text-[color:var(--danger)]">*</span>
            <PasswordRuleHint id="reset-password-rule" />
          </span>
          <div className="relative">
            <input
              type={showNew ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="reset-password-rule"
              className={`${inputCls} pr-10 font-mono`}
              autoComplete="new-password"
            />
            <button
              type="button"
              onClick={() => setShowNew((v) => !v)}
              className="absolute right-2 top-1/2 z-10 -translate-y-1/2 rounded-md p-1.5 text-[color:var(--muted-foreground)] hover:text-[color:var(--foreground)]"
              title={showNew ? "隐藏新密码" : "显示新密码"}
            >
              {showNew ? <EyeOff size={13} strokeWidth={1.9} /> : <Eye size={13} strokeWidth={1.9} />}
            </button>
          </div>
          {password ? <PasswordStrengthMeter password={password} /> : null}
        </label>
        {/* 影响面警示条（warning 淡底，与会话吊销语义一致） */}
        <div className="flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2.5">
          <LogOut size={13} strokeWidth={1.9} className="mt-0.5 shrink-0 text-[var(--warning)]" />
          <span className="text-xs leading-5 text-[color:var(--muted-foreground)]">
            确认修改后，该账号<strong className="text-[color:var(--foreground)]">所有已登录会话立即失效</strong>，需用新密码重新登录。
          </span>
        </div>
        {error ? <p className="text-xs text-[color:var(--danger)]">{error}</p> : null}
      </div>
    </Modal>
  );
}

function ConfirmActionModal({
  type,
  account,
  pending,
  onClose,
  onDone,
}: {
  type: "delete" | "freeze" | "unfreeze";
  account: AdminAccount;
  pending: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const config = {
    delete: { title: "删除账号", desc: `确定删除账号「${account.username}」？此操作不可恢复。`, label: "确认删除" },
    freeze: { title: "冻结账号", desc: `冻结后「${account.username}」将无法登录，已登录会话立即失效。`, label: "确认冻结" },
    unfreeze: { title: "解冻账号", desc: `解冻后「${account.username}」可正常登录。`, label: "确认解冻" },
  }[type];

  const submit = async () => {
    setError(null);
    try {
      if (type === "delete") {
        await deleteAccount(account.id);
        onDone(`已删除账号「${account.username}」。`);
      } else if (type === "freeze") {
        await freezeAccount(account.id);
        onDone(`已冻结账号「${account.username}」。`);
      } else {
        await unfreezeAccount(account.id);
        onDone(`已解冻账号「${account.username}」。`);
      }
    } catch (e) {
      setError(friendlyError(e, "操作失败，请稍后重试。"));
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={config.title}
      size="sm"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={pending} className="neu-btn-soft">
            取消
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={pending}
            className={`neu-btn-primary ${type === "delete" ? "is-danger" : ""}`}
          >
            {pending ? <Loader2 size={14} className="animate-spin" /> : null}
            {config.label}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm leading-6 text-[color:var(--foreground)]">{config.desc}</p>
        {error ? <p className="text-xs text-[color:var(--danger)]">{error}</p> : null}
      </div>
    </Modal>
  );
}


/** 待审红色角标：>0 时红底白字数字，=0 不渲染 */
function PendingBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      className="ml-1 inline-flex min-w-[16px] items-center justify-center rounded-full px-1 py-px text-[10px] font-extrabold leading-none text-white"
      style={{ background: "var(--danger)" }}
      aria-label={`${count} 项待审`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** UA 摘要：取平台/浏览器核心词，避免长串刷屏 */
function uaSummary(ua: string | null): string {
  if (!ua) return "—";
  const m = ua.match(/(Windows NT [\d.]+|Mac OS X [\d_]+|Linux[^;)]*|Android [\d.]+|iPhone|iPad)/);
  const os = m?.[1]?.replace(/_/g, ".") ?? "";
  const b = /Edg\//.test(ua) ? "Edge"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari" : "";
  return [os, b].filter(Boolean).join(" · ") || ua.slice(0, 40);
}

/** 单账号「登录过的所有 IP」弹窗：按 IP 聚合（首末次时间/次数/最近设备） */
function LoginIpModal({
  account,
  onClose,
}: {
  account: SupplierAccount;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [ips, setIps] = useState<LoginIpEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchLoginIps(account.id)
      .then((r) => { if (alive) setIps(r.ips); })
      .catch((e) => { if (alive) setError(friendlyError(e, "获取登录 IP 记录失败。")); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [account.id]);

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
            <Globe size={14} strokeWidth={1.9} className="text-[var(--accent)]" />
          </span>
          登录 IP 记录
        </span>
      }
      description={
        <span>
          {account.supplier?.name ?? account.displayName ?? account.username}
          <span className="ml-2 font-mono text-xs text-[color:var(--muted-foreground)]">{account.username}</span>
        </span>
      }
      size="lg"
      footer={
        <button type="button" onClick={onClose} className="neu-btn-soft !h-9 !text-xs">
          关闭
        </button>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center py-10">
          <Loader2 size={16} className="animate-spin text-[color:var(--muted-foreground)]" />
        </div>
      ) : error ? (
        <p className="text-sm text-[color:var(--danger)]">{error}</p>
      ) : ips.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center">
          <Globe size={22} strokeWidth={1.6} className="mb-2 text-[color:var(--muted-foreground)]" />
          <div className="text-sm text-[color:var(--foreground)]">暂无登录记录</div>
          <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">该账号自上线以来尚未成功登录</div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-[14px] border border-white/60 bg-white/55">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-white/70 text-center text-xs text-[color:var(--muted-foreground)]">
                <th className="px-3 py-2.5 font-medium">IP 地址</th>
                <th className="px-3 py-2.5 font-medium">登录次数</th>
                <th className="px-3 py-2.5 font-medium">首次登录</th>
                <th className="px-3 py-2.5 font-medium">最近登录</th>
                <th className="px-3 py-2.5 font-medium">最近设备</th>
              </tr>
            </thead>
            <tbody>
              {ips.map((e) => (
                <tr key={e.ip} className="border-b border-white/55 last:border-0">
                  <td className="px-3 py-2.5 text-center font-mono text-xs font-medium text-[color:var(--foreground)]">{e.ip}</td>
                  <td className="px-3 py-2.5 text-center text-xs text-[color:var(--muted-foreground)]">{e.count} 次</td>
                  <td className="px-3 py-2.5 text-center text-xs text-[color:var(--muted-foreground)]">{formatLoginAt(e.firstAt)}</td>
                  <td className="px-3 py-2.5 text-center text-xs text-[color:var(--foreground)]">{formatLoginAt(e.lastAt)}</td>
                  <td className="px-3 py-2.5 text-center text-xs text-[color:var(--muted-foreground)]">{uaSummary(e.lastUserAgent)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

/** 跨供应商同 IP 检测弹窗（串号预警）：不同供应商登录过相同 IP */
function SharedIpModal({ onClose }: { onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [groups, setGroups] = useState<SharedIpGroup[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchSharedIps()
      .then((r) => { if (alive) setGroups(r.shared); })
      .catch((e) => { if (alive) setError(friendlyError(e, "检测失败。")); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]">
            <ShieldCheck size={14} strokeWidth={1.9} className="text-[var(--accent)]" />
          </span>
          IP 串号检测
        </span>
      }
      size="lg"
      footer={
        <button type="button" onClick={onClose} className="neu-btn-soft !h-9 !text-xs">
          关闭
        </button>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center py-10">
          <Loader2 size={16} className="animate-spin text-[color:var(--muted-foreground)]" />
        </div>
      ) : error ? (
        <p className="text-sm text-[color:var(--danger)]">{error}</p>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center">
          <CircleCheck size={22} strokeWidth={1.6} className="mb-2 text-[#1d7a5f]" />
          <div className="text-sm font-medium text-[color:var(--foreground)]">未发现共享 IP</div>
          <div className="mt-1 text-xs leading-5 text-[color:var(--muted-foreground)]">
            各供应商登录 IP 互不重叠（127.0.0.1 本地回环已排除）
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2.5">
            <AlertTriangle size={13} strokeWidth={1.9} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            <span className="text-xs leading-5 text-[color:var(--muted-foreground)]">
              发现 <strong className="text-[color:var(--foreground)]">{groups.length}</strong> 个 IP 被多家供应商登录过——同一 IP 可能是同一自然人/办公网络操控多家账号，建议结合投标行为进一步核查。
            </span>
          </div>
          {groups.map((g) => (
            <div key={g.ip} className="overflow-hidden rounded-[14px] border border-white/60 bg-white/55">
              <div className="border-b border-white/60 bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] px-4 py-2 text-left">
                <span className="font-mono text-sm font-semibold text-[color:var(--accent)]">{g.ip}</span>
                <span className="ml-2 text-xs text-[color:var(--muted-foreground)]">{g.suppliers.length} 家供应商</span>
              </div>
              <div className="divide-y divide-white/55">
                {g.suppliers.map((s) => (
                  <div key={s.name} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <span className="text-sm font-medium text-[color:var(--foreground)]">{s.name}</span>
                    <span className="text-xs text-[color:var(--muted-foreground)]">
                      {formatLoginAt(s.firstAt)} ~ {formatLoginAt(s.lastAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
