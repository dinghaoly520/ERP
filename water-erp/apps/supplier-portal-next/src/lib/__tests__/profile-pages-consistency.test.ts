/**
 * 企业资料页与注册口径的一致性（2026-12-10 全链路核验实录，注册→审批→变更→详情一路实走）：
 * - 联系人表没有身份证号列：注册必填、审核端与 :3005 详情都看得到，供应商本人却看不到自己填的证号；
 * - 资质信息 tab 没有「添加资质」入口，空态却写着「点击上方「添加资质」按钮」——那个按钮只在变更弹窗里才有
 *   （联系人 tab 就有直接入口，两者不一致）；
 * - 变更弹窗里新增银行账户不带出户名（注册向导的新行默认带出公司名），漏填要到提交才被拦；
 * - 联系人编辑面板的性别下拉没有无障碍名称。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const contacts = flatOf(read("../../components/profile/contacts.tsx"));
const quals = flatOf(read("../../components/profile/qualifications.tsx"));
const profile = flatOf(read("../../app/(main)/profile/page.tsx"));

test("联系人表：有身份证号列（紧跟联系电话），本人自视明文；列名与注册向导同叫法", () => {
  const phoneAt = contacts.indexOf('<th style={{ width: 150 }}>联系电话</th>');
  assert.ok(contacts.includes('<th style={{ width: 130 }}>部门职务</th>'), "职位 → 部门职务");
  assert.ok(!contacts.includes("<th") || !/<th[^>]*>(手机号|职位)</.test(contacts), "不再有「手机号 / 职位」列名");
  const idAt = contacts.indexOf('<th style={{ width: 180 }}>身份证号</th>');
  const emailAt = contacts.indexOf('<th style={{ width: 200 }}>邮箱</th>');
  assert.ok(phoneAt > 0 && idAt > phoneAt && emailAt > idAt, "列顺序：手机号 → 身份证号 → 邮箱");
  assert.ok(
    contacts.includes('<td><span className="ct-cell-ellipsis" title={row.idCard || undefined}>{row.idCard || "—"}</span></td>'),
    "身份证号单元格（超长省略、悬浮看全文、未填显 —）",
  );
});

test("联系人编辑面板：性别下拉有无障碍名称", () => {
  assert.ok(
    contacts.includes('<NeuSelect value={form.gender} aria-label="性别" onChange='),
    "性别下拉带 aria-label",
  );
});

test("资质信息 tab：有直接的「添加资质」入口（与联系人 tab 同款），空态指路成立", () => {
  assert.ok(
    quals.includes("export function QualsTab({ qualifications, onDelete, onAdd }: { qualifications: any[]; onDelete: (id: string) => void; onAdd?: () => void; }) {"),
    "QualsTab 接 onAdd",
  );
  assert.ok(
    quals.includes('{onAdd && ( <div className="mb-3"> <SpButton variant="primary" water icon={Plus} className="!h-[38px] !px-5" onClick={onAdd}>添加资质</SpButton> </div> )}'),
    "入口按钮在健康面板与卡片列表之前（空态说的「上方」）",
  );
  assert.ok(quals.includes("点击上方「添加资质」按钮，上传企业资质证照"), "空态指路文案");
  assert.ok(
    // 2026-12-18 拆分：五类信用材料移「企业信用」分段，QualsTab 收过滤后的 regularQuals；
    // 入口按钮增设分区上下文（false=34 类资质词表）
    profile.includes('<QualsTab qualifications={regularQuals} onDelete={(id) => void qHandleDelete(id)} onAdd={(profile as any)?.isTemporary ? undefined : () => { setQualAddCredit(false); setQualDialogOpen(true); }} />'),
    "资料页接上入口；临时供应商不开放（添加面板对临时供应商本就不挂载，B3-2）",
  );
});

test("变更弹窗：新增银行账户默认带出户名（与注册向导同口径）", () => {
  assert.ok(
    profile.includes('const crBankAdd = () => setCrBanks((rows) => [...rows, { ...emptyBank(), accountName: profile?.name ?? "" }]);'),
    "新行户名 = 企业名称",
  );
});
