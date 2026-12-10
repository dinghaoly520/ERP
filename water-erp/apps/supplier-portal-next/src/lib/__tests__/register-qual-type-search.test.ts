/**
 * 资质类型下拉：可搜索 + 按国民经济行业顶前（2026-12-10 用户裁定）。
 * - 除营业执照行外的资质类型改用 RegSearchSelect（首行搜索），候选按
 *   recommendedQualTypesForIndustry(所选行业) 顶前、分组「与本行业相关」，其余按词表原序——仅排序不裁剪；
 * - 首行仍锁定营业执照（NeuSelect 禁用）；
 * - 顺手修 RegSearchSelect 既有 bug：搜索框占位符写死「搜索公司…」、searchPlaceholder 参数从未生效
 *   （体制类型/国民经济行业两个选择器的搜索框一直显示「搜索公司…」）。
 * 注册页带路由与接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言；
 * 行业推荐的取值契约在 qualification-type-options.test.ts 按行为测。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const register = flatOf(read("../../components/registration/registration-wizard.tsx"));
const searchSelect = flatOf(read("../../components/registration/unit-search-select.tsx"));

test("候选构造：走单源 qualTypeSelectOptions（行业推荐顶前标「推荐」、排除营业执照，构造契约在词表用例按行为测）", () => {
  assert.ok(register.includes("qualTypeSelectOptions(basic.industry, { excludeLicense: true })"), "注册下拉候选走单源构造");
  assert.ok(register.includes("options={qualTypeOptions}"), "下拉候选走构造结果");
  assert.ok(!register.includes("与本行业相关"), "注册资质下拉不再用分组头");
});

test("推荐标记：选项行右侧渲染 badge 小签（当前值行保留标记）", () => {
  assert.ok(searchSelect.includes("badge?: string"), "选项类型支持 badge");
  assert.ok(searchSelect.includes("{o.badge && <OptionBadge text={o.badge} />}"), "选项行右侧渲染标记");
  assert.ok(searchSelect.includes("function OptionBadge"), "标记为独立小签组件");
  assert.ok(searchSelect.includes("current?.badge && <OptionBadge text={current.badge} />"), "当前值行保留标记");
});

test("资质类型下拉改用可搜索选择器，首行仍锁定营业执照", () => {
  assert.ok(
    register.includes('searchPlaceholder="搜索资质类型…"') && register.includes('placeholder="请选择资质类型"'),
    "资质类型选择器带搜索（占位符写明用途）",
  );
  assert.ok(
    register.includes('<NeuSelect id={`qual-${i}-type`} className="reg-row-sel" value={q.type} disabled aria-label="资质 1 类型"'),
    "首行营业执照仍为禁用的 NeuSelect 锁定项",
  );
  assert.ok(!register.includes('<option value="" disabled>请选择资质类型</option>'), "不再有旧的占位 option");
});

test("RegSearchSelect 搜索框占位符修为透传 searchPlaceholder（原写死「搜索公司…」）", () => {
  assert.ok(searchSelect.includes("placeholder={searchPlaceholder}"), "搜索输入框占位符走参数");
  assert.equal(searchSelect.split("搜索公司…").length - 1, 1, "「搜索公司…」只剩归属公司选择器默认值一处");
});
