import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

import {
  normalizePasswordResetRequest,
  validatePasswordResetRequest,
} from "./password-reset";

const base = {
  username: "caigou",
  verificationCode: "123456",
  newPassword: "Water2026",
  confirmPassword: "Water2026",
};

test("forgot-password reset requires an account, the code and a matching strong password", () => {
  assert.equal(validatePasswordResetRequest(base), null);
  assert.equal(validatePasswordResetRequest({ ...base, username: "  " }), "请输入需要重置的账号。");
  assert.equal(validatePasswordResetRequest({ ...base, verificationCode: "" }), "请输入短信验证码。");
  assert.equal(validatePasswordResetRequest({ ...base, verificationCode: "abc123" }), "验证码应为6位数字。");
  assert.equal(validatePasswordResetRequest({ ...base, newPassword: "" }), "请输入新密码。");
  assert.match(validatePasswordResetRequest({ ...base, newPassword: "12345678" }) ?? "", /至少 3 种/);
  // 2026-12-04 口令策略升级：旧口径可过的字母+数字两类口令不再放行
  assert.match(validatePasswordResetRequest({ ...base, newPassword: "passw0rd123" }) ?? "", /至少 3 种/);
  assert.match(validatePasswordResetRequest({ ...base, confirmPassword: "Water2027" }) ?? "", /不一致/);
});

// 2026-12 审计第 6 处：验证码由服务端发到账号预留的手机，申请人不再自填联系方式，
// 姓名也不填（服务端按账号取）——表单里留着这两项，等于让人以为码会发到自己填的号码上
test("forgot-password reset no longer asks for the applicant name or contact", () => {
  const withoutApplicant = { ...base, applicantName: "", applicantContact: "" };
  assert.equal(validatePasswordResetRequest(withoutApplicant), null);
  assert.deepEqual(normalizePasswordResetRequest(withoutApplicant), {
    username: "caigou",
    verificationCode: "123456",
    newPassword: "Water2026",
  });
});

test("forgot-password reset trims the account and the code without changing password text", () => {
  assert.deepEqual(normalizePasswordResetRequest({
    username: "  caigou ",
    verificationCode: " 123456 ",
    newPassword: " Water2026 ",
    confirmPassword: " Water2026 ",
  }), {
    username: "caigou",
    verificationCode: "123456",
    newPassword: " Water2026 ",
  });
});

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flat = (source: string) => stripComments(source).replace(/\s+/g, " ");

/** 从 `from` 这一行起到下一个顶层导出为止的一段源码（去注释、压空白） */
function exportSegment(source: string, from: string): string {
  const clean = stripComments(source);
  const start = clean.indexOf(from);
  assert.ok(start >= 0, `源码里找不到：${from}`);
  const next = clean.indexOf("\nexport ", start + from.length);
  return flat(clean.slice(start, next < 0 ? undefined : next));
}

test("工作台接口层：发码只传登录账号，重置申请不再上送申请人姓名与联系方式", () => {
  const authApi = read("../lib/api/auth.ts");

  const sendCode = exportSegment(authApi, "export async function sendPasswordResetCode(");
  assert.ok(sendCode.includes("/auth/password-reset-code"), "发码走重置专用接口");
  assert.ok(sendCode.includes("JSON.stringify({ username })"), "请求体只有登录账号——调用方填不了手机号");

  const submit = exportSegment(authApi, "export async function requestPasswordReset(");
  assert.ok(submit.includes("/auth/password-reset-requests"));
  assert.ok(!submit.includes("applicantContact") && !submit.includes("applicantName"), "入参里不再有申请人两项");

  // 注册验证码接口不再收重置场景（接口侧只认两个注册场景），类型跟着收窄
  assert.ok(
    !flat(authApi).includes('"management_password_reset"'),
    "注册发码的场景里不再有重置——否则任何人都能借注册接口让平台向任意手机号发重置短信",
  );
});

test("忘记密码弹窗：验证码按账号发给预留手机，不再收申请人姓名与联系方式", () => {
  const dialog = flat(read("../components/login/forgot-password-dialog.tsx"));

  assert.ok(dialog.includes("sendPasswordResetCode(account)"), "「获取验证码」按已填的账号调重置发码接口");
  assert.equal(dialog.split("sendPasswordResetCode(").length - 1, 1, "弹窗里只有这一处发码调用");
  assert.ok(!dialog.includes("sendRegistrationCode"), "不再借注册发码接口");
  assert.ok(!dialog.includes("checkRegistrationCode"), "不再做注册验证码预检");
  assert.ok(!dialog.includes("applicantContact") && !dialog.includes("applicantName"), "两个申请人输入框已删");
  assert.ok(dialog.includes('if (!account) { setErrorMessage("请先填写需要重置的账号"); return; }'), "账号没填就点发码要先提示");

  // 发码成功是中性提示，不再走红色报错行
  assert.ok(!dialog.includes("验证码已发送，请查收"), "「已发送」不再经报错行显示");
  assert.ok(dialog.includes("setCodeNotice("), "发码后的提示有独立的状态");
  assert.ok(dialog.includes("CODE_SENT_NOTICE"), "提示语说明验证码发往账号预留手机、与账号是否存在无关");
});

// 2026-12-21 用户裁定恢复：存档密码归供应商与内部账号，专家账号不存（接口侧判）。
// 「改密」按钮只在工作人员列表里有——窗口里按角色判「是不是供应商」，等于这个区块对谁都不显示
test("账号管理改密弹窗：进窗口即查存档密码并显示「原密码」", () => {
  const panel = stripComments(read("../components/admin/account-management-panel.tsx"));
  const start = panel.indexOf("function ResetPasswordModal(");
  const end = panel.indexOf("function ConfirmActionModal(");
  assert.ok(start > 0 && end > start, "在源码里定位到改密弹窗");
  const modal = flat(panel.slice(start, end));

  assert.ok(!modal.includes("canReveal"), "不按角色决定查不查——「改密」只在工作人员列表里有，按角色判等于永远不显示");
  assert.match(
    modal,
    /useEffect\(\(\) => \{ let alive = true; revealAccountPassword\(account\.id\)/,
    "进窗口就查存档密码",
  );
  assert.equal(modal.split("revealAccountPassword(").length - 1, 1, "弹窗里只有这一处调用");
  const body = modal.indexOf('<div className="space-y-4">');
  const labelAt = modal.indexOf("原密码");
  assert.ok(body >= 0 && labelAt > body, "定位到弹窗正文容器与「原密码」标签");
  // 从正文容器的开标签到标签之间，只应是区块自己的两个开标签——多出任何条件都说明区块被包起来了
  assert.equal(
    modal.slice(body, labelAt),
    '<div className="space-y-4"> <div> <span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]"> ',
    "「原密码」区块不在任何条件里",
  );

  // 供应商账号列表只带「有没有副本」：接口不下发密文
  const supplierAccount = exportSegment(read("../lib/api/accounts.ts"), "export type SupplierAccount = {");
  assert.ok(supplierAccount.includes("hasVault: boolean"), "列表项用 hasVault 表示有没有存档密码");
  assert.ok(!supplierAccount.includes("passwordVault:"), "列表项里没有密文字段");
});

// 2026-12-23 用户裁定：口令规则从输入框的占位文字挪进标签旁的问号气泡（占位文字一输入就看不见了），
// 建号弹窗的「初始密码」与改密弹窗的「新密码」用同一个部件。气泡沿用工作台现成的那一套
// （pm-help-anchor / pm-help-dot / pm-help-tip）。
const RULE = "至少 8 位，含大写、小写、数字、特殊字符中的 3 种";
const HINT =
  "function PasswordRuleHint({ id }: { id: string }) { return ( " +
  '<span className="pm-help-anchor" tabIndex={0}> ' +
  '<span className="pm-help-dot" role="img" aria-label="口令规则说明">?</span> ' +
  `<span className="pm-help-tip !w-max whitespace-nowrap" id={id} role="tooltip"> ${RULE} </span> ` +
  "</span> ); }";
const RESET_LABEL_ROW =
  '<span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-[color:var(--muted-foreground)]"> ' +
  '新密码 <span className="text-[color:var(--danger)]">*</span> <PasswordRuleHint id="reset-password-rule" /> ' +
  "</span> " +
  '<div className="relative"> ';
const CREATE_FIELD =
  '<span className="mb-1 flex items-center gap-1 text-xs font-medium text-[color:var(--muted-foreground)]"> ' +
  '初始密码 <span className="text-[color:var(--danger)]">*</span> <PasswordRuleHint id="initial-password-rule" /> ' +
  "</span> " +
  '<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} ' +
  'aria-describedby="initial-password-rule" className={inputCls} autoComplete="new-password" />';

function panelSource() {
  return flat(stripComments(read("../components/admin/account-management-panel.tsx")));
}

function formModalSource() {
  const panel = panelSource();
  const start = panel.indexOf("function AccountFormModal(");
  const end = panel.indexOf("function ResetPasswordModal(");
  assert.ok(start > 0 && end > start, "在源码里定位到建号弹窗");
  return panel.slice(start, end);
}

function resetModalSource() {
  const panel = panelSource();
  const start = panel.indexOf("function ResetPasswordModal(");
  const end = panel.indexOf("function ConfirmActionModal(");
  assert.ok(start > 0 && end > start, "在源码里定位到改密弹窗");
  return panel.slice(start, end);
}

test("账号管理：口令规则写成问号气泡这一个部件，建号与改密两个口令输入框都用它、不再拿规则当占位文字", () => {
  const panel = panelSource();

  assert.equal(panel.split(HINT).length - 1, 1, "部件本体只有一个：问号可键盘聚焦、气泡里写规则全文、单行不折行");
  assert.equal(panel.split(RULE).length - 1, 1, "规则全文只写这一处");
  assert.ok(!panel.includes('placeholder="至少 8 位'), "两个口令输入框都不再拿规则当占位文字——占位文字一输入就没了");

  const reset = resetModalSource();
  assert.equal(reset.split(RESET_LABEL_ROW).length - 1, 1, "改密弹窗：「新密码」＋必填星号＋问号气泡，原样连着、不包任何条件");
  assert.ok(reset.includes('aria-describedby="reset-password-rule"'), "改密弹窗的输入框指回气泡");

  const form = formModalSource();
  assert.equal(form.split(CREATE_FIELD).length - 1, 1, "建号弹窗：「初始密码」＋必填星号＋问号气泡，输入框指回气泡");
});

test("账号管理：口令规则的问号气泡不靠鼠标也看得到", () => {
  const panel = panelSource();

  // 键盘：问号能 Tab 聚焦，聚焦时气泡照常弹出（弹窗一开就把焦点放在标题上，不会自己弹）
  assert.ok(HINT.includes('<span className="pm-help-anchor" tabIndex={0}>'), "问号可以键盘聚焦");
  assert.equal(panel.split(HINT).length - 1, 1, "部件就是用例里钉的这一份");
  const css = read("../app/globals.css");
  assert.ok(
    css.includes(".pm-help-anchor:hover .pm-help-tip,") && css.includes(".pm-help-anchor:focus-visible .pm-help-tip"),
    "样式表里悬停与键盘聚焦都弹出气泡，且用 focus-visible（程序化聚焦不弹）",
  );

  // 读屏：规则原来在占位文字里，读屏软件会当输入框的说明念出来——挪走后靠 aria-describedby 接回输入框
  for (const [name, source, inputStart] of [
    ["改密弹窗", resetModalSource(), '<input type={showNew ? "text" : "password"}'],
    ["建号弹窗", formModalSource(), '<input type="password" value={password}'],
  ] as const) {
    const hintId = /<PasswordRuleHint id="([^"]+)" \/>/.exec(source)?.[1];
    assert.ok(hintId, `${name}：标签旁挂着问号气泡`);
    const at = source.indexOf(inputStart);
    assert.ok(at > 0, `${name}：定位到口令输入框`);
    assert.ok(
      source.slice(at, source.indexOf("/>", at)).includes(`aria-describedby="${hintId}"`),
      `${name}：输入框用 aria-describedby 指向气泡上的 id`,
    );
  }
});

// 2026-12-23 用户裁定：「原密码」标签去掉括号里的说明；没有存档密码时不再讲来龙去脉，只留一句怎么办。
// 这句话对能出现在这个窗口里的账号都成立——「改密」只在工作人员列表里，这些账号重置口令后系统都存密码
test("账号管理改密弹窗：「原密码」标签不带括号说明，没有存档密码时只说怎么才能看到", () => {
  const modal = resetModalSource();

  assert.ok(
    modal.includes('<span className="mb-1.5 block text-xs font-medium text-[color:var(--muted-foreground)]"> 原密码 </span>'),
    "标签只写「原密码」",
  );
  assert.ok(!modal.includes("系统存档的当前密码"), "括号里的说明已删");
  assert.ok(modal.includes("{NO_STORED_PASSWORD_HINT}"), "没有存档密码时显示共用的那一句（字面见 stored-password-copy.test.ts）");
  assert.ok(
    !modal.includes("旧审批流程") && !modal.includes("查不到；重置一次"),
    "讲来龙去脉的那几句已删",
  );
});

// 2026-12-23 用户裁定：读取失败与「没有存档密码」分开说。
// 此前读失败也走 setCurrentPassword(null)，断网、服务出错时窗口照样说「重置一次后即可查看」
test("账号管理改密弹窗：读取失败显示失败原因，不再当成没有存档密码", () => {
  const modal = resetModalSource();

  assert.ok(
    /\.then\(\(r\) => \{ if \(alive\) setCurrentPassword\(r\.password\); \}\) \.catch\(\((\w+)\) => \{ if \(alive\) setReadError\(storedPasswordFailureText\(\1\)\); \}\)/.test(modal),
    "读到了就存密码，读失败记下失败原因——两条路分开",
  );
  assert.ok(!modal.includes("setCurrentPassword(null)"), "读失败不再把密码置空（置空等于「没有存档密码」）");

  // 框里的四种样子按先后排：读取中 → 失败原因 → 密码 → 没有存档密码的那一句
  const looks = ["正在读取存档的密码…", ") : readError ? (", '{showCurrent ? currentPassword : "••••••••"}', "{NO_STORED_PASSWORD_HINT}"];
  const at = looks.map((s) => modal.indexOf(s));
  assert.ok(at.every((i) => i > 0), `四种样子都在弹窗里：${JSON.stringify(at)}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "失败原因排在密码与「没有存档密码」前面");
});

test("账号管理供应商列表：「查看密码」与改密窗口说同样的话", () => {
  const panel = stripComments(read("../components/admin/account-management-panel.tsx"));
  const flatPanel = flat(panel);
  const start = flatPanel.indexOf("const toggleReveal = async (id: string) =>");
  const end = flatPanel.indexOf("const saveSupplierCompanies = async", start);
  assert.ok(start > 0 && end > start, "在源码里定位到「查看密码」的处理函数");
  const toggle = flatPanel.slice(start, end);

  assert.ok(!toggle.includes("toast.info("), "没有存档密码时不再另弹提示——格子里直接写那句话");
  assert.ok(toggle.includes("toast.error(storedPasswordFailureText(error));"), "读取失败弹失败原因");
  assert.ok(!toggle.includes("获取密码失败"), "旧的「获取密码失败」不再出现");

  assert.ok(flatPanel.includes("{revealed[s.id] ?? NO_STORED_PASSWORD_HINT}"), "格子里没有存档密码时显示同一句话");
  assert.ok(!panel.includes("（无副本）"), "格子里的「（无副本）」已换掉");
  assert.ok(
    !panel.includes("或者不是供应商账号") && !panel.includes("下次改密后可以查看"),
    "过时的那句提示已删",
  );
  // 两句话与判法只有 lib 这一份，面板只引用、不再各写各的
  assert.ok(panel.includes('from "@/lib/stored-password-copy";'), "面板从共用的模块引入");
  assert.ok(!panel.includes('"重置一次后即可查看"') && !panel.includes('"存档的密码读取失败'), "面板里不再各写一份字面");
});
