import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 流标二轮后旧轮「开标评标」只读回看开标确认面板（2026-12-07，
 * spec docs/superpowers/specs/2026-12-07-pmi-past-round-bid-confirm-readonly）。
 *
 * 旧轮步骤整体锁定（2026-10-23 统一流）后，开标确认面板此前零入口可达——想回看第一轮的
 * 供应商投标、专家确认、开标进度、监督时间线、归档留痕无从查看。现在旧轮「开标评标」
 * 已完成卡给出「查看开标确认」只读入口（对齐 U1「查看评分标准」先例），面板 viewOnly 态
 * 全区块展示、修改入口收起。组件带路由与接口跑不了行为测试，用读源码守着接线。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const timeline = read("../components/projects/project-stage-timeline.tsx");
const panel = read("../components/projects/project-detail-panel.tsx");
const bidConfirm = read("../components/projects/bid-confirm-panel.tsx");
const archiveBlock = read("../components/projects/bid-confirm/archive-block.tsx");
const fieldConfig = read("../components/projects/opening-field-config-card.tsx");

const count = (src: string, needle: string) =>
  src.split(needle).length - 1;

/** 多行代码块按「逐行 trim 后相等、行号连续」匹配（缩进不敏感）；要求恰好出现一次 */
function hasBlock(src: string, block: string[], what: string): void {
  const lines = src.split("\n");
  const hits: number[] = [];
  for (let i = 0; i + block.length <= lines.length; i += 1) {
    if (block.every((w, k) => lines[i + k].trim() === w)) hits.push(i);
  }
  assert.equal(hits.length, 1, `${what}：这一段应当在源码里恰好出现一次（找到 ${hits.length} 处）`);
}

test("时间轴：旧轮开标评标已完成卡渲染「查看开标确认」——仅旧轮（round < currentRound）+ 已完成 + 有回调", () => {
  const COND =
    "stageKey === 'BID_EVALUATION' && entry.isCompleted && currentRound != null && entry.round < currentRound && onViewBidConfirm";
  assert.ok(timeline.includes(COND), "入口条件应含旧轮判定（entry.round < currentRound）");
  assert.ok(timeline.includes("查看开标确认"), "按钮文案「查看开标确认」");
  assert.ok(timeline.includes("onViewBidConfirm(entry.round)"), "点击按卡片自身轮次打开");
});

test("时间轴：入口不按 actionsDisabled 收口——查看型入口与「查看评分标准」同模式（leader/admin 查看者可用）", () => {
  // onViewBidConfirm 的接线下放给父组件；时间轴 prop 定义存在即可（不与 onStageAction 一样被父层禁用）
  assert.ok(timeline.includes("onViewBidConfirm?: (round: number) => void"));
});

test("父面板：三个既有打开路径恒置可编辑态（viewOnly=false），查看入口置 true", () => {
  // 1) 流标提示条「打开开标确认面板」 2) 时间轴快捷操作 3) 深链自动弹开
  assert.equal(
    count(panel, "setBidConfirmViewOnly(false)"),
    3,
    "流标提示条 / 时间轴快捷操作 / 深链三处打开都应显式置 viewOnly=false",
  );
  assert.ok(
    panel.includes("onViewBidConfirm={(round) => {"),
    "时间轴 onViewBidConfirm 接线存在",
  );
  hasBlock(
    panel,
    ["setBidConfirmRound(round);", "setBidConfirmViewOnly(true);", "setBidConfirmOpen(true);"],
    "查看入口：先设轮次、再置只读、后开面板",
  );
  assert.ok(panel.includes("viewOnly={bidConfirmViewOnly}"), "BidConfirmPanel 收到 viewOnly");
});

test("面板：viewOnly 不回写 PMI 基本信息、不走 ensure 懒建", () => {
  assert.ok(
    bidConfirm.includes("if (!viewOnly) syncProjectInfo(ws, rsvpLocal, onSyncRef.current);"),
    "旧轮不同步确认名单到 PMI 基本信息",
  );
  assert.ok(
    bidConfirm.includes("if (viewOnly) throw new Error('该轮次尚未建立投标项目');"),
    "旧轮 refs 解析不到项目时不懒建（ensure 是写路径）",
  );
});

test("面板：viewOnly 顶部横幅替代开标临近预警与「已开标」横幅（ARCHIVED 旧轮不双横幅并排）；底部开标决策栏不渲染", () => {
  assert.ok(bidConfirm.includes("历史轮次只读"), "只读横幅文案存在");
  assert.ok(
    bidConfirm.includes("{!viewOnly && !isOpened && isOpeningImminent && ("),
    "开标临近预警在 viewOnly 下不显示",
  );
  assert.ok(
    bidConfirm.includes("{!viewOnly && isOpened && ("),
    "「已开标」横幅在 viewOnly 下不显示（顶部已有历史轮次只读横幅）",
  );
  assert.ok(
    bidConfirm.includes("{!viewOnly && workspace && bidProject && !loading && stage && stage !== 'ARCHIVED' && ("),
    "底部开标决策栏在 viewOnly 下不渲染",
  );
});

test("面板：修改类入口在 viewOnly 下收起（替换/补抽、商谈报告、档案移交登记）", () => {
  assert.equal(count(bidConfirm, "!viewOnly && !departed"), 2, "替换与补抽两处都受 viewOnly 收口");
  assert.ok(bidConfirm.includes("viewOnly ? ("), "商谈报告卡 action 只读分支（历史轮次 · 只读徽标）");
  assert.ok(
    bidConfirm.includes("{!viewOnly && (") && bidConfirm.includes("}>档案移交</button>"),
    "档案移交登记入口受 viewOnly 收起（监管数据包导出保留）",
  );
});

test("面板：五个子块都收到 readOnly 透传（含档案清单对标卡——人工登记走 archive-manual-item）", () => {
  assert.ok(bidConfirm.includes("<SupervisionPushBlock bidProjectId={bpId} isAdmin={isAdminUser} readOnly={viewOnly} />"));
  assert.ok(bidConfirm.includes("<PlatformPushBlock bidProjectId={bpId} readOnly={viewOnly} />"));
  assert.ok(bidConfirm.includes("readOnly={viewOnly}") && bidConfirm.includes("<ArchiveBlock"), "ArchiveBlock 收 readOnly");
  assert.ok(bidConfirm.includes("<ArchiveTemplateCard bidProjectId={bpId} readOnly={viewOnly} />"), "档案清单对标卡收 readOnly");
  assert.ok(bidConfirm.includes("<OpeningFieldConfigCard") && bidConfirm.includes("readOnly={viewOnly}"));
});

test("归档区块：readOnly 收起三个归档操作入口，note 换只读口径", () => {
  assert.equal(
    count(archiveBlock, "!readOnly && stage ==="),
    3,
    "开标归档（OPENING）/ 开标归档（流标收尾）（ABORTED）/ 完整归档（EVALUATING）三处全部收起",
  );
  assert.ok(archiveBlock.includes("该轮次属已完成的历史轮次，归档操作已收起，材料仅供查阅"), "未归档态 note 换只读口径");
});

test("唱标字段配置：readOnly 并入 locked（ABORTED 不在 LOCKED_STAGES，靠此收口）；工具行整行收起——存为模板/管理模板库不受 locked 禁用，历史轮次不应从只读视图写模板库", () => {
  assert.ok(
    fieldConfig.includes("const locked = LOCKED_STAGES.includes(bidProject.stage) || readOnly;"),
    "readOnly 与阶段锁定共用同一 disabled 面",
  );
  assert.ok(fieldConfig.includes("历史轮次只读——唱标字段配置仅供查看"), "锁定横幅按只读口径出字");
  assert.ok(fieldConfig.includes("{!readOnly && ("), "工具行（添加/恢复默认/存为模板/管理模板库/保存）整行按 readOnly 收起");
});

test("档案清单对标卡：readOnly 收起「批量登记」（archive-manual-item 写径，后端同闸兜底）", () => {
  const archiveTemplate = read("../components/projects/archive-template-card.tsx");
  assert.ok(
    archiveTemplate.includes("{!readOnly && pendingRows.length > 0 && ("),
    "批量登记入口受 readOnly 收起",
  );
});

test("上级平台推送块：readOnly 禁用清单勾选（组选与行选）——推送入口已收起，勾选不再可交互", () => {
  const platformPush = read("../components/projects/bid-confirm/platform-push-block.tsx");
  assert.ok(platformPush.includes("disabled={readOnly || readyIds.length === 0}"), "组选勾选禁用");
  assert.ok(platformPush.includes("disabled={readOnly || !row.ready || busy}"), "行选勾选禁用");
});
