import test from "node:test";
import assert from "node:assert/strict";
import { analysisServiceView, fmtDuration, ocrEngineSub, type HealthReport } from "./health-api";

/* 耗时（2026-11-30 文案裁定）：慢接口榜原来写「27143 ms」，看的人要自己换算。
   一秒以内说毫秒，一分钟以内说秒，再长说几分钟几秒。 */
test("fmtDuration：不到一秒说毫秒，保留整数", () => {
  assert.equal(fmtDuration(0), "0 毫秒");
  assert.equal(fmtDuration(29), "29 毫秒");
  assert.equal(fmtDuration(999), "999 毫秒");
});

test("fmtDuration：一分钟以内说秒，最多一位小数、整数不带小数点", () => {
  assert.equal(fmtDuration(1000), "1 秒");
  assert.equal(fmtDuration(17541), "17.5 秒");
  assert.equal(fmtDuration(2200), "2.2 秒");
  assert.equal(fmtDuration(59999), "60 秒");
});

test("fmtDuration：一分钟以上说几分钟几秒，整分不带秒", () => {
  assert.equal(fmtDuration(60000), "1 分钟");
  assert.equal(fmtDuration(120500), "2 分钟 1 秒");
  assert.equal(fmtDuration(3600000), "60 分钟");
});

/* 分析服务瓷片的徽标与副行（2026-11-30 文案裁定）：回答「我提交的 AI 分析有没有人在处理」。
   不写心跳秒数和进程数——心跳只证明进程在，不证明在干活；进程数恒为 1 不携带信息。 */

type Snapshot = NonNullable<HealthReport["queues"]["tenderProcessing"]>;
const snapshot = (p: Partial<Snapshot> = {}): Snapshot => ({
  waiting: 0, active: 0, failed: 0, lastFinishedAt: null, failedJobs: [], ...p,
});
const alive = { alive: true, count: 1, lastBeatAgoSec: 12 };
const dead = { alive: false, count: 0, lastBeatAgoSec: null };

test("分析服务瓷片：在跑且有任务在处理——说处理几个，另有几个在等待", () => {
  const view = analysisServiceView(alive, {
    tenderProcessing: snapshot({ active: 2, waiting: 1 }),
    bidderProcessing: snapshot({ active: 0, waiting: 4 }),
  });
  assert.deepEqual(view, { pill: "运行中", sub: "正在处理 2 个分析任务，另有 5 个在等待" });
});

test("分析服务瓷片：在跑、没有排队——只说处理几个", () => {
  const view = analysisServiceView(alive, {
    tenderProcessing: snapshot({ active: 1 }),
    bidderProcessing: snapshot(),
  });
  assert.equal(view.sub, "正在处理 1 个分析任务");
});

test("分析服务瓷片：在跑但只有等待、没有在处理的——只陈述等待数，不说「正在处理」", () => {
  const view = analysisServiceView(alive, {
    tenderProcessing: snapshot({ waiting: 3 }),
    bidderProcessing: snapshot(),
  });
  assert.equal(view.sub, "有 3 个分析任务在等待");
});

test("分析服务瓷片：在跑且空闲——说没有待处理任务，不编「最近完成」", () => {
  const view = analysisServiceView(alive, {
    tenderProcessing: snapshot(),
    bidderProcessing: snapshot(),
  });
  assert.deepEqual(view, { pill: "运行中", sub: "暂无待处理任务" });
});

test("分析服务瓷片：在跑且空闲、有过完成记录——带最近完成时间", () => {
  const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const view = analysisServiceView(alive, {
    tenderProcessing: snapshot({ lastFinishedAt: new Date(Date.now() - 9 * 60 * 1000).toISOString() }),
    bidderProcessing: snapshot({ lastFinishedAt: threeMinutesAgo }),
  });
  assert.equal(view.sub, "暂无待处理任务 · 最近完成 3 分钟前");
});

test("分析服务瓷片：在跑但队列读不到——不虚构「空闲」", () => {
  const view = analysisServiceView(alive, { tenderProcessing: null, bidderProcessing: null });
  assert.deepEqual(view, { pill: "运行中", sub: "任务情况暂时读不到" });
});

test("分析服务瓷片：两个队列只读到一个——按读到的那个算，并点明另一类读不到", () => {
  // 读不到的那一类里有没有任务无从得知——不能让「暂无待处理任务」盖住它
  const view = analysisServiceView(alive, { tenderProcessing: snapshot({ active: 1, waiting: 2 }), bidderProcessing: null });
  assert.equal(view.sub, "正在处理 1 个分析任务，另有 2 个在等待（投标书逐项分析的任务情况读不到）");
});

test("分析服务瓷片：只读到的那个空闲——不说笼统的「暂无待处理任务」", () => {
  const view = analysisServiceView(alive, { tenderProcessing: null, bidderProcessing: snapshot() });
  assert.equal(view.sub, "暂无待处理任务（招标文件解析的任务情况读不到）");
});

test("分析服务瓷片：只读到的那个空闲且有过完成记录——不带「最近完成」，那只是半截信息", () => {
  const view = analysisServiceView(alive, {
    tenderProcessing: null,
    bidderProcessing: snapshot({ lastFinishedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString() }),
  });
  assert.equal(view.sub, "暂无待处理任务（招标文件解析的任务情况读不到）");
});

test("分析服务瓷片：没在跑且只读到一个队列——同样点明读不到的那一类", () => {
  const view = analysisServiceView(dead, { tenderProcessing: null, bidderProcessing: snapshot({ waiting: 4 }) });
  assert.deepEqual(view, { pill: "未运行", sub: "有 4 个分析任务在等待（招标文件解析的任务情况读不到）" });
});

test("分析服务瓷片：没在跑、有任务在等——徽标未运行，副行说几个在等", () => {
  const view = analysisServiceView(dead, {
    tenderProcessing: snapshot({ waiting: 7 }),
    bidderProcessing: snapshot(),
  });
  assert.deepEqual(view, { pill: "未运行", sub: "有 7 个分析任务在等待" });
});

test("分析服务瓷片：没在跑时，停在半途的任务也算在等待", () => {
  // 服务刚崩溃时，执行中的任务在队列里仍记为「执行中」——对使用者它们同样是没做完的
  const view = analysisServiceView(dead, {
    tenderProcessing: snapshot({ active: 2 }),
    bidderProcessing: snapshot({ waiting: 1 }),
  });
  assert.deepEqual(view, { pill: "未运行", sub: "有 3 个分析任务在等待" });
});

test("分析服务瓷片：没在跑、也没有任务——说当前没有待处理任务", () => {
  const view = analysisServiceView(dead, { tenderProcessing: snapshot(), bidderProcessing: snapshot() });
  assert.deepEqual(view, { pill: "未运行", sub: "当前没有待处理的分析任务" });
});

test("分析服务瓷片：没在跑、队列也读不到——同样不虚构", () => {
  const view = analysisServiceView(dead, { tenderProcessing: null, bidderProcessing: null });
  assert.deepEqual(view, { pill: "未运行", sub: "任务情况暂时读不到" });
});

/* OCR 识别服务瓷片的副行（2026-11-30 文案裁定）：回答「扫描件现在由谁识别」。
   不写副本数——单实例下恒为 1/1、不携带信息，且与瓷片右上角的徽标重复。 */

const up = { ok: true, upCount: 1, total: 1, replicas: [] };

test("ocr engine sub says local when online is off or absent", () => {
  // 现状（开关缺省关闭）与旧版 OCR 服务的 health（没有 online 段）都落到这一句
  assert.equal(ocrEngineSub({ ...up }), "本机识别");
  assert.equal(ocrEngineSub({ ...up, online: { enabled: false, level: "full", concurrency: 12 } }), "本机识别");
});

test("ocr engine sub names the concurrency at the full tier", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "full", concurrency: 12 } }), "在线识别 · 12 路并发");
});

test("ocr engine sub says the tier dropped, in plain words", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "degraded", concurrency: 8 } }), "在线识别 · 已降至 8 路并发");
});

test("ocr engine sub says work moved to the local engine", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "local", concurrency: 0 } }), "在线识别暂不可用，已转本机识别");
});

test("ocr engine sub says nothing when the service cannot be reached", () => {
  // 服务探不到：不对够不到的服务声称任何档位；返回 undefined 后 ProbeTile 落默认的「不可用」
  assert.equal(ocrEngineSub({ ok: false, upCount: 0, total: 2, replicas: [] }), undefined);
  assert.equal(ocrEngineSub({ ok: false, upCount: 0, total: 2, replicas: [], online: { enabled: true, level: "full", concurrency: 12 } }), undefined);
});

test("ocr engine sub does not invent a number for a level it does not know", () => {
  // 新前端对旧服务混部、或日后新增档位：只说在线，不拼不认识的并发数
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "mystery" as never, concurrency: 12 } }), "在线识别");
});

test("ocr engine sub takes the number from the reported concurrency", () => {
  // 两个档位各用一个非常规的上报值：写死的数字（满档 12、降一档 8）在这里对不上
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "full", concurrency: 9 } }), "在线识别 · 9 路并发");
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "degraded", concurrency: 5 } }), "在线识别 · 已降至 5 路并发");
});
