/**
 * :3004 供应商门户单设备登录——被顶下线 / 账号冻结 / 长时间未操作 提示（2026-09-18 移植自 :3005；闲置退出 2026-12-21）。
 *
 * 后端 AuthGuard 对失效会话返回 401：
 *  - SESSION_REPLACED：该账号已在其他设备/浏览器/标签页登录（后登录者顶掉先登录者）。弹窗询问
 *    「是否反馈」，点是 → POST /auth/security-feedback 通知管理员处理，再回登录页；
 *  - ACCOUNT_FROZEN：账号被管理员冻结，单按钮提示；
 *  - SESSION_IDLE_TIMEOUT：长时间未操作（3 小时）自动下线，单按钮提示（spec
 *    docs/superpowers/specs/2026-12-21-session-idle-timeout-design.md）。
 * DOM 直插全屏遮罩（不经 React，任何页面状态下都能弹出），不可关闭。
 * 会话体系（2026-09-28 tab 级 token）：请求优先带本 tab 的 X-Supplier-Token（sessionStorage）。
 * 反馈身份取该旧 token（签名仍有效，仅 sid 被顶）——同浏览器场景下 cookie 已被新登录者
 * 覆盖，带 cookie 反馈会冒名成新登录者；跨设备场景 cookie 仍是自己的旧 token，两头皆准。
 * 另有「即将自动退出」预警遮罩（可消失）：闲置到 3 小时前 10 分钟由 SessionWatchdog 弹出，
 * 任何主动输入（点击/按键/滚动/触摸）即消失并重置计时；鼠标移动经宽口径重置计时后
 * 由下一拍心跳（15 秒内）收回。预警不广播 supplier:session-invalid（会话仍有效）。
 */

import { getSupplierToken, clearSupplierToken } from "./session-store";
import { touchActivity } from "./idle-tracker";

let shown = false;

function goToLogin() {
  clearSupplierToken();
  if (window.location.pathname !== "/login") window.location.href = "/login";
}

/** 反馈给管理员：身份取本 tab 旧 token（签名仍有效，仅会话被顶）；无则回退 cookie */
function sendSecurityFeedback() {
  const token = getSupplierToken();
  return fetch("/api/auth/security-feedback", {
    method: "POST",
    credentials: "include",
    headers: { "X-Portal": "supplier", ...(token ? { "X-Supplier-Token": token } : {}) },
  }).catch(() => {
    /* 反馈失败不阻塞回登录页 */
  });
}

interface OverlaySpec {
  title: string;
  desc: string;
  primaryText: string;
  onPrimary?: () => void;
  secondaryText?: string;
  onSecondary?: () => void;
}

const LOCK_ICON =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="color:var(--accent)"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const CLOCK_ICON =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="color:var(--accent)"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';

/** 全屏遮罩与瓷面卡片骨架（终态遮罩与闲置预警共用，视觉一处维护）；返回 overlay 与按钮行 */
function buildOverlayShell(iconSvg: string, title: string, desc: string) {
  const overlay = document.createElement("div");
  overlay.setAttribute("role", "alertdialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.style.cssText = [
    "position:fixed",
    "top:0",
    "right:0",
    "bottom:0",
    "left:0",
    "inset:0",
    "z-index:99999",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "padding:24px",
    "background:oklch(0.2 0.02 258 / 0.45)",
    "backdrop-filter:blur(4px)",
  ].join(";");

  const card = document.createElement("div");
  card.className = "neu-card";
  card.style.cssText = "max-width:400px;width:100%;padding:28px;text-align:center;";

  const iconWell = document.createElement("div");
  iconWell.className = "neu-icon-well";
  iconWell.style.cssText = "margin:0 auto 16px;width:52px;height:52px;border-radius:16px;display:flex;align-items:center;justify-content:center;";
  iconWell.innerHTML = iconSvg;

  const titleEl = document.createElement("div");
  titleEl.style.cssText = "font-size:15px;font-weight:600;color:var(--foreground);";
  titleEl.textContent = title;

  const descEl = document.createElement("div");
  descEl.style.cssText = "margin-top:8px;font-size:13px;line-height:1.7;color:var(--muted-foreground);";
  descEl.textContent = desc;

  const btnRow = document.createElement("div");
  btnRow.className = "neu-btn-group";
  btnRow.style.cssText = "margin-top:20px;display:flex;align-items:center;justify-content:center;gap:10px;width:100%;";

  card.append(iconWell, titleEl, descEl, btnRow);
  overlay.appendChild(card);
  return { overlay, btnRow };
}

// 两个按钮统一白瓷片设计（cgzxui 白瓷片语义）：纯白底 + 顶部内高光 + 方向性双影。
// 主次区分不再靠底色，而靠字重（primary=700 / secondary=600）与文字色（主=品牌蓝 / 次=muted）。
// inline style 直接覆盖——overlay 是 DOM 直插，CSS 类级联在特定加载时序下可能不生效。
function makeBtn(text: string, primary: boolean, onClick: () => void) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.style.cssText =
    "display:inline-flex;align-items:center;justify-content:center;gap:6px;height:38px;padding:0 20px;border:none;border-radius:9px;cursor:pointer;font:inherit;font-size:13px;white-space:nowrap;" +
    (primary
      ? "font-weight:700;color:var(--accent-strong,var(--brand,#064ea2));"
      : "font-weight:600;color:var(--fg-2,#5a6d8a);") +
    "background:oklch(1 0 0);box-shadow:inset 0 1px 0 oklch(1 0 0/0.95),2px 2px 6px oklch(0.55 0.03 258/0.16),-1px -1px 2px oklch(1 0 0/0.95);transition:transform 0.2s ease,box-shadow 0.2s ease;";
  btn.textContent = text;
  // hover 三态：inline style 不支持 :hover，用事件切换 box-shadow + transform
  const baseShadow = "inset 0 1px 0 oklch(1 0 0/0.95),2px 2px 6px oklch(0.55 0.03 258/0.16),-1px -1px 2px oklch(1 0 0/0.95)";
  const hoverShadow = "inset 0 1px 0 oklch(1 0 0/0.95),3px 3px 8px oklch(0.55 0.03 258/0.2),-2px -2px 4px oklch(1 0 0/0.98)";
  btn.addEventListener("mouseenter", () => {
    btn.style.transform = "translateY(-1px)";
    btn.style.boxShadow = hoverShadow;
  });
  btn.addEventListener("mouseleave", () => {
    btn.style.transform = "";
    btn.style.boxShadow = baseShadow;
  });
  btn.addEventListener("click", onClick);
  return btn;
}

/**
 * 终态遮罩渲染。opts（2026-12-21）：broadcast=false 供闲置预警用（会话仍有效，不广播
 * supplier:session-invalid）；markShown=false 不占用终态遮罩的一次性名额（预警可反复弹收）。
 * 返回 overlay 元素（预警需要持有引用以便收回）。
 */
function renderOverlay(spec: OverlaySpec, opts?: { broadcast?: boolean; markShown?: boolean }): HTMLElement | null {
  if (typeof window === "undefined" || (opts?.markShown !== false && shown)) return null;
  if (opts?.markShown !== false) shown = true;
  // 广播会话失效（2026-09-30 B1-2）：实时通知 / 开标 WS 收到后立即断开并停止重连——
  // 否则重连 handshake 携带的是覆盖者的 cookie，旧 tab 会继续弹出他人账号的通知内容。
  if (opts?.broadcast !== false) {
    window.dispatchEvent(new Event("supplier:session-invalid"));
  }

  const { overlay, btnRow } = buildOverlayShell(LOCK_ICON, spec.title, spec.desc);
  if (spec.onSecondary && spec.secondaryText) {
    btnRow.appendChild(makeBtn(spec.secondaryText, false, spec.onSecondary));
  }
  btnRow.appendChild(makeBtn(spec.primaryText, true, spec.onPrimary ?? goToLogin));
  document.body.appendChild(overlay);
  return overlay;
}

/** 被顶下线：询问是否反馈管理员，两条路径都回登录页 */
export function showSessionReplacedOverlay(message?: string) {
  renderOverlay({
    title: "登录已失效",
    desc: `${message && message.trim() ? message : "该账号已在其他设备登录"}。是否向管理员反馈？`,
    primaryText: "反馈给管理员",
    onPrimary: () => {
      void sendSecurityFeedback().finally(goToLogin);
    },
    secondaryText: "直接重新登录",
    onSecondary: goToLogin,
  });
  // 长时间无操作也强制回登录页（被顶下线 = 会话已不可用）
  scheduleGoToLogin();
}

/** C11（第四波）：硬跳让位进行中的关键操作——解密/重传等标记 data-sp-busy 的操作未完成时
 *  暂缓跳转（遮罩常驻已阻断误操作，跳转只为清理会话），每 5s 复查、最多宽限 5 分钟
 *  （验收补：与 B6「大文件需数分钟」对齐，见下方 300_000） */
function scheduleGoToLogin() {
  const start = Date.now();
  const tryGo = () => {
    if (document.querySelector('[data-sp-busy="1"]') && Date.now() - start < 300_000) { // 验收补：与 B6「大文件需数分钟」对齐
      window.setTimeout(tryGo, 5_000);
      return;
    }
    goToLogin();
  };
  window.setTimeout(tryGo, 20_000);
}

/** 账号被冻结：仅提示，回登录页 */
export function showFrozenOverlay(message?: string) {
  renderOverlay({
    title: "账号已被冻结",
    desc: message && message.trim() ? message : "该账号已被冻结，请联系管理员处理。",
    primaryText: "知道了",
    onPrimary: goToLogin,
  });
  window.setTimeout(goToLogin, 20000);
}

/* ══ 长时间未操作自动下线（2026-12-21，spec docs/superpowers/specs/2026-12-21-session-idle-timeout-design.md）══ */

/** 预警遮罩元素与 document 级按键监听（可消失——不占用终态遮罩的 shown 一次性名额） */
let idleWarnOverlay: HTMLElement | null = null;
let idleWarnKeydown: (() => void) | null = null;

/** 收回预警遮罩：闲置回落（含宽口径鼠标移动重置计时后由心跳拍收回）、退出遮罩顶替时调用 */
export function dismissIdleWarning() {
  if (idleWarnKeydown) {
    document.removeEventListener("keydown", idleWarnKeydown);
    idleWarnKeydown = null;
  }
  idleWarnOverlay?.remove();
  idleWarnOverlay = null;
}

/** 正式登出后回登录页（裸 fetch 避免与 api 层循环依赖——session-kick 被 lib/api.ts 引入；
 *  身份带本 tab 的 X-Supplier-Token，口径同 sendSecurityFeedback：同浏览器 cookie 可能已被覆盖） */
function logoutNow() {
  const token = getSupplierToken();
  fetch("/api/auth/logout", {
    method: "POST",
    credentials: "include",
    headers: { "X-Portal": "supplier", ...(token ? { "X-Supplier-Token": token } : {}) },
  }).catch(() => {
    /* 登出失败不阻塞回登录页 */
  });
  goToLogin();
}

/**
 * 闲置预警（闲置达 3 小时前 10 分钟，由 SessionWatchdog 弹出）：主按钮「继续使用」重置计时；
 * 次按钮「直接退出」走正式登出。宽口径下任何主动输入（点击/按键/滚动/触摸）即视为操作、
 * 预警消失（计时已由全局监听重置）；纯鼠标移动不立即收回——按钮须可达，计时重置后
 * 由下一拍心跳（15 秒内）收回。会话仍有效：不广播 supplier:session-invalid、不占终态名额。
 */
export function showIdleWarningOverlay() {
  if (typeof window === "undefined") return;
  dismissIdleWarning();
  const overlay = renderOverlay(
    {
      title: "即将自动退出登录",
      desc: "您已长时间未操作，系统将在 10 分钟后自动退出登录。",
      primaryText: "继续使用",
      onPrimary: () => {
        touchActivity();
        dismissIdleWarning();
      },
      secondaryText: "直接退出",
      onSecondary: logoutNow,
    },
    { broadcast: false, markShown: false },
  );
  if (!overlay) return;

  const onDeliberateInput = (e: Event) => {
    // 按钮上的输入留给各自的 click 处理（继续使用/直接退出），不当场收回
    if (e.target instanceof HTMLElement && e.target.closest("button")) return;
    dismissIdleWarning();
  };
  overlay.addEventListener("pointerdown", onDeliberateInput);
  overlay.addEventListener("wheel", onDeliberateInput, { passive: true });
  overlay.addEventListener("touchstart", onDeliberateInput, { passive: true });
  idleWarnKeydown = () => dismissIdleWarning();
  document.addEventListener("keydown", idleWarnKeydown);

  idleWarnOverlay = overlay;
}

/** 已自动退出登录（服务端 401 SESSION_IDLE_TIMEOUT）：不可关，重新登录；先顶替预警遮罩，
 *  跳转走 data-sp-busy 宽限版（进行中的解密/重传等大操作完成后再回登录页） */
export function showIdleTimeoutOverlay(message?: string) {
  dismissIdleWarning();
  renderOverlay({
    title: "已自动退出登录",
    desc: message && message.trim() ? message : "您已超过 3 小时未操作，系统已自动退出登录。请重新登录后继续使用。",
    primaryText: "重新登录",
  });
  scheduleGoToLogin();
}
