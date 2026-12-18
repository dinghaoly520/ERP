import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

/**
 * 企业信息页「资质信息／企业信用」拆分（2026-12-18 用户裁定，按注册向导步骤划分）：
 * - 五类信用材料名单 = constants/supplier 的必传三样 + 选传两样（单源合成，不另抄）；
 * - 页面分段与「申请资料变更」弹窗页签都拆成两部分：isCreditQual 判定、各映射各的组；
 * - 「企业信用」分区的添加入口走 QualAddPanel credit 模式（类型候选收窄为五类信用材料），
 *   资质分区的入口不带 credit（34 类词表）——两个入口各自设 qualAddCredit；
 * - 健康面板只按资质材料算（QualsTab 收到的已是过滤后的 regularQuals）；
 * - 「社保参保人数」出在企业信用分区（注册时它就在这一步），修改走「基本资料」变更审批。
 * 页面带路由和数据加载，跑不了行为测试，照惯例读源码、按代码行断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, ' ');

const constants = flatOf(read('../../constants/supplier.ts'));
const quals = flatOf(read('../../components/profile/qualifications.tsx'));
const page = flatOf(read('../../app/(main)/profile/page.tsx'));

test('五类名单由必传+选传单源合成，qualifications.tsx 引入并导出判定函数', () => {
  assert.ok(
    constants.includes('export const CREDIT_QUAL_TYPES: readonly string[] = [...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES];'),
    'constants 合成导出全集',
  );
  assert.ok(
    quals.includes('import { QUAL_TYPE_OPTIONS, qualTypeSelectOptions, CREDIT_REQUIRED_QUAL_TYPES, CREDIT_OPTIONAL_QUAL_TYPES, CREDIT_QUAL_TYPES } from "@/constants/supplier";'),
    '组件从 constants 引入',
  );
  assert.ok(quals.includes('export const isCreditQual = (q: { type: string }) => CREDIT_QUAL_TYPES.includes(q.type);'), '导出 isCreditQual 判定');
});

test('页面分段拆分：六段切换含「企业信用」，两组资质行各映射各的', () => {
  assert.ok(page.includes('data-count="6"'), '分段计数改为 6');
  assert.ok(page.includes('data-index={{ info: "0", quals: "1", credit: "2", contacts: "3", bank: "4", perf: "5" }[activeTab]}'), '滑动拇指索引含 credit');
  assert.ok(page.includes('aria-pressed={activeTab === "credit"}'), '企业信用分段按钮');
  assert.ok(page.includes('const creditQuals = qualifications.filter(isCreditQual);'), 'creditQuals 按判定筛');
  assert.ok(page.includes('const regularQuals = qualifications.filter((q) => !isCreditQual(q));'), 'regularQuals 为其余');
  assert.ok(page.includes('<QualsTab qualifications={regularQuals}'), '资质信息分段收到过滤后的组（健康面板随拆分只按资质算）');
  assert.ok(page.includes('<CreditQualsTab'), '企业信用分段用独立组件');
  assert.ok(page.includes('headcount={profile?.socialInsuranceHeadcount ?? null}'), '参保人数传给企业信用分区');
});

test('变更弹窗拆分：页签含「企业信用」，credit 模式与 quals 同一条立即生效通道', () => {
  assert.ok(page.includes('onClick={() => crSwitch("credit")}'), '弹窗页签切换');
  assert.ok(page.includes('crMode === "quals" || crMode === "credit" ? crHasQualChanges'), '变更判定并入 quals 同一把');
  assert.ok(page.includes('if ((m === "quals" || m === "credit") && !crQualSnapDone.current)'), '首次进入补拉资质快照同路');
  assert.ok(page.includes('{regularQuals.map((q) => ('), '资质信息页签只映射非信用资质');
  assert.ok(page.includes('{creditQuals.map((q) => ('), '企业信用页签映射信用材料');
  assert.ok(page.includes('(crMode === "quals" || crMode === "credit" || crMode === "contacts")'), '页脚「立即生效」提示覆盖企业信用');
});

test('添加入口的分区上下文：资质=34 类词表，企业信用=五类候选', () => {
  assert.ok(page.includes('const [qualAddCredit, setQualAddCredit] = useState(false);'), '分区上下文状态');
  assert.ok(
    page.includes('onAdd={(profile as any)?.isTemporary ? undefined : () => { setQualAddCredit(false); setQualDialogOpen(true); }}') ||
    page.includes('onClick={() => { setQualAddCredit(false); setQualDialogOpen(true); }'),
    '资质分区入口设 false',
  );
  assert.ok(
    page.includes('onClick={() => { setQualAddCredit(true); setQualDialogOpen(true); }'),
    '企业信用分区入口设 true（页面分段与弹窗页签两处）',
  );
  assert.ok(page.includes('credit={qualAddCredit}'), 'QualAddPanel 收到 credit 上下文');
  assert.ok(
    // 非信用分支过滤掉词表内的信用类型（社保缴纳证明）：从「资质信息」入口添加的类型不能
    // 落到「企业信用」分区渲染（跨分区跳卡）；信用分支收窄为五类候选
    quals.includes('options={credit ? creditOptions : qualTypeSelectOptions(industry).filter((o) => !CREDIT_QUAL_TYPES.includes(o.label))}'),
    '类型候选按模式收窄',
  );
  assert.ok(
    quals.includes('...CREDIT_REQUIRED_QUAL_TYPES.map((label) => ({ label, badge: "注册必传" }))'),
    '信用候选前三类标「注册必传」',
  );
});
