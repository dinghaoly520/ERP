# 专家抽取「AI 解释与抽签解耦」— 设计（综合择优 AI 频繁失效优化）

日期：2026-12-18。用户痛点（生产实录）：择优抽取时常「结果出来但横幅显『规则引擎』、徽章显『规则』」且「选用理由列是同一句套话」。

## 1 意图

择优（merit_best）模式下 AI 频繁降级。先厘清一个事实：**中选结果从来不靠 AI**——评分由规则引擎（`extendedRuleScore`：职称 15+履职 30+偏离 15+经验 15+负荷 10）+ 语义微调（embedding，≤+8）+ 加权随机决定；2026-10-27 用户裁定 AI 的 matchScore 恒 0、评分归规则引擎。AI 只产出两样装饰品：分析段落与每人选用理由。

但这个装饰品被接成了**一票否决的全局阻塞依赖**，失效点五个：

| # | 失效点 | 位置 |
|---|--------|------|
| 1 | 预算倒挂：LLM 超时 240s（retries:1 最坏 ~480s），:3005 代理慢档仅 120s——端口/IP 访问下代理先 504，后端仍在跑 | `expert-extraction-ai.service.ts:182` × `apps/web/src/proxy.ts:17,52` |
| 2 | 全有全无：JSON 解析失败/超时/503 → 整个 AI 结果作废，横幅连坐「⚠ AI 服务暂不可用」+全员理由换成同一句套话 | `expert-extraction.service.ts:283-302` |
| 3 | 预筛错位：AI 只看「履职等级前 15 名」，抽签按综合分走——抽中者常不在 15 人内，AI 成功时理由列仍大量「AI 契合分析暂缺」 | `expert-extraction-ai.service.ts:142-147` |
| 4 | flash 形状漂移：v4-flash 嵌套 JSON 拍平/思维链吃预算截断，正则抓 JSON 一炸即整体降级（既往实录） | `expert-extraction-ai.service.ts:186-188` |
| 5 | 同步等待：AI 跑多久用户等多久，最坏 4 分钟 | 调用链全局 |

用户选定**方案 B**（另议过 A 异步补齐、C 混合，均因复杂度/收益比否决）。

## 2 目标、非目标、反目标

目标

- 中选名单与 matchScore 在 AI 调用**之前**落定——AI 成败只影响解释文字，永不影响结果。
- AI 调用缩小（只送实际中选+候补）、加快（45s×1 重试，最坏 ~95s < 代理 120s 档）、逐条容错（回几条用几条，不整体作废）。
- 降级文案如实：徽章显「规则」、分析改为程序生成的确定性择优摘要，不再「⚠ 请稍后重试」误导（重抽不会因此变好）。

非目标

- AI 参与评分或排序（2026-10-27 裁定维持）。
- 异步补齐/202 轮询模式（PmiPending 模式；将来真需要再升级，本设计不返工）。
- 前端改动（响应契约不变；`aiReasons` 字段仅留作排障口径，不加展示）。
- 语义微调 embedding 链路、分层抽签算法、候补逻辑——一字不动。

反目标

- 预算回涨超过代理 120s 慢档（用断言钉死）。
- 送模型的输入带姓名/单位（评委名单保密纪律，现状口径守住）。
- 因为 AI 失败而让整个抽取请求报错/变慢（旧时序的最坏形态）。

## 3 设计

### 3.1 时序重排（`expert-extraction.service.ts` previewExtraction）

1. 候选池构建 → 规则评分 → 语义微调（仍在抽签前——它影响加权概率，失败降级不变）。
2. 配额恒取调用方所传 `quotaRows`（全部调用方都带：向导 run()/补选/重抽/开标端补抽弹窗）；无配额的裸 API 调用走现有 `ruleComposition` 兜底——**AI 不再承担配额推荐职责**（该路径现状即死路径）。
3. 分层抽签（逻辑不动）→ 正选+候补+部门限定代表落定。
4. **AI 调用挪到抽签后**（新方法 `explainSelection`，取代 `analyzeAndScore` 的职责）：只送实际中选+候补的人（典型 4~12 行）+ 项目概况 + 已抽定构成。
5. AI 产出仅两样：`analysis`（≤60 字）+ 每人 `reason`（≤50 字，2026-10-27「评审要点↔专业方向关联判断」提示词口径与禁令原文保留）。

`expert-extraction-ai.service.ts` 的 `analyzeAndScore` 重写为 `explainSelection`：删除配额推荐（requiredSpecialties）与评分（scoredExperts.matchScore/fitSpecialty）职责；`ruleComposition` 留在 extraction.service（无配额兜底仍在用）。

### 3.2 LLM 调用规格

- 输出 schema 缩到 `{"analysis":"…","reasons":[{"id":"e0","reason":"…"}]}`。
- 输入：项目 4 行（名称/方式/概况/预算）+ 抽定构成一行（配额标签×人数）+ 中选+候补脱敏行（`专业|职称|履职|偏离|负荷|经验`，e 编号匿名——不送姓名/单位）。
- 预算：`{ timeoutMs: 45_000, retries: 1 }`（最坏 ~95s 含退避 < 120s；连接层 `LLM_CONNECT_RETRIES` 照旧兜 EdgeOne 抖动）。
- 温度：random 0.5、其余 0.2（现状口径）。
- 解析容错三层：正则抓 JSON → 剥代码围栏再试 → 仍失败**不抛异常**，返回空结果按「本次 AI 未产出」处理；`reasons[]` 逐条校验（e 编号映射不回本次送出的人即丢弃、reason 截长 200），有几条用几条。
- `analysis` 截长 800（现状不变）。

### 3.3 降级语义

- 整次 AI 未产出：`engine='rules'`（徽章照实显「规则」），`analysis` = **程序生成的确定性择优摘要**（按中选+候补统计：如「按履职等级、偏离度、经验与负荷综合评分择优录取：履职 A 级 2 人、B 级 1 人；职称高级 2 人、中级 1 人」；random 模式仍说随机公平口径）。删除「⚠ AI 服务暂不可用…请稍后重试以获取 AI 分析」。
- 个别人缺理由：仅该行兜底一句「按综合评分录取，契合说明暂缺」，横幅/徽章不降级（engine 只在整次未产出时为 rules）。
- 三种模式统一走新路径（随机/专业匹配同样受益）。

### 3.4 响应契约与可观测

- 响应结构不变（engine/model/analysis/requiredSpecialties/candidatePool/backfills/shortages…），前端零改动。
- 新增可选字段 `aiReasons: { covered, total }`（正选+候补中拿到 AI 理由的人数/总数）。
- 降级 WARN 日志带失败原因与覆盖数（沿用 `recordFallback` 计数器；`getMetrics()` 死代码不复活、不加端点）。

### 3.5 测试

- 单测（`expert-extraction.service.spec.ts` 同族新增/改写）：
  1. AI 未产出 → 结果照常返回、engine='rules'、analysis 为确定性摘要、matchScore=规则分；
  2. 部分理由 → 逐人合并、缺者兜底、engine='deepseek'；
  3. 全部理由 → 全覆盖；
  4. 预算断言：explainSelection 以 `timeoutMs 45_000 / retries 1` 调 LlmService（防回涨超代理档）；
  5. 脱敏：送模型的行不含姓名/单位；
  6. e 编号映射不到的人（模型编造）被丢弃。
- e2e：`expert-admin.e2e-spec.ts` 现有 extract 用例回归，LLM 打桩（本机 .env 有真实 key、CI 没有，两环境一致须 `jest.spyOn` LlmService）。

## 4 部署注记

仅后端单文件域（expert 模块两文件+spec），无迁移、无共享包改动、无前端改动；API 先行部署即可（响应超集向后兼容，旧前端忽略 `aiReasons`）。
