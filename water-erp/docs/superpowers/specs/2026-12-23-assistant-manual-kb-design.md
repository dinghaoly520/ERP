# 水叮当「岗位操作手册」知识库设计（2026-12-23）

## 背景与目标

《蜀水云采智慧水发操作手册-岗位分册讲解版》（10 篇 docx，含总目录；文本合计约 135k 字，36MB 体积几乎全为截图）需要进入 :3005 工作台水叮当的知识库，使涉及手册内容的提问能快速、准确地回答。

既有机制（零改动即可承接）：水叮当对话对登录用户经 `AssistantRagService.buildContext` 检索 assistant 域（自己∪共享）知识库，跨库按相似度取 top5（截断 0.35）注入系统提示词，来源文件名进尾注；系统提示词防伪铁律规定操作步骤只能来自 SYSTEM_KNOWLEDGE 骨架或知识库命中——手册入库即成为操作类问题的事实源。

## 用户裁定（2026-12-23）

1. **dev 嵌入服务用本机 ollama 跑 bge-m3**。背景：知识库检索依赖嵌入模型，dev 链 `:8003`（vLLM，`services-up.sh` 硬编码 Linux 路径 `/home/asus/...`）在 macOS 上无法运行——这是知识库文件显「AI 未收录」（indexed=false）与检索整体降级的根因。本机已装 ollama；生产不受影响（生产为 llama.cpp 版 bge-m3，同模型同 1024 维）。
2. **手册内容随仓库版本化**（方案 A：docx→md 转换 + md 提交仓库 + 种子脚本重建），沿用「系统操作指引」库的既有模式（db:seed 清库后可重建，2026-11-04 设计）。

## 内容链路

- **转换脚本** `apps/api/scripts/manual-to-md.ts`（tsx 运行，mammoth 已是 api 依赖）：入参=手册目录路径（zip 已解压的目录），docx → md。标题样式映射 `#`/`##`（生成稿样式不规范时按「一、/1.1」编号兜底识别——实现时以真实文件为准）；表格转 md 表格；截图自然丢弃（截图本就不进 RAG）；清理空行与页眉页脚残留。10 篇全转（含 00-总目录，答「手册覆盖哪些岗位」用得上）。
- **产物**：`apps/api/knowledge-seeds/manuals/01-蜀水云采-采购经办人操作手册.md` 等 10 篇（约 200KB），文件名保留原 docx 名（换扩展名）——检索尾注的来源文件名即此名。
- **落库**：新共享库 **「岗位操作手册」**（domain=assistant、isShared=true），与现有「系统操作指引」并存——检索跨库合并 top5，互不挤占；不合并（关注点分离：全文讲解版 vs 蒸馏速查指引）。
- **种子脚本** `seed-assistant-kb.ts`：单库改为按「库名→目录」清单循环（`系统操作指引→knowledge-seeds`、`岗位操作手册→knowledge-seeds/manuals`）；按文件名幂等跳过、`--force` 同名先删后传、chunkCount=0 重传——语义全部照旧。

## dev 嵌入基建（本机，不进仓库）

- `brew services start ollama` + `ollama pull bge-m3`（约 1.2GB 一次性下载；官方库拉不到时用社区镜像名替代，装完 `ollama show` 核对 1024 维）。
- `apps/api/.env`（gitignored）：`EMBEDDING_BASE_URL=http://localhost:11434/v1`、`EMBEDDING_MODEL=bge-m3`（原两行留注释备查——切回 Linux vLLM 时恢复）。
- 兼容性（已逐项核对）：探活 `GET /v1/models` 且模型名模糊匹配（`bge-m3:latest` ∋ `bge-m3`）；嵌入 `POST /v1/embeddings` 收 OpenAI 形态 `{model, input[]}` 回 `data[].embedding`；`DocumentChunk.embedding vector(1024)` 与 bge-m3 维度一致；批大小 4、单批 120s 闸对 ollama 本机响应（毫秒级）余量充足。
- 改 .env 后须重启 API 与 ai-bid worker（env 构造期读取）。存量「系统操作指引」4 篇未索引文件在嵌入可用后 reindex，消除「AI 未收录」。
- **不改 `services-up.sh`**：它是 Linux 环境的命令行唯一权威；ollama 是 Mac dev 的替代端点，仅经 .env 切换。

## 检索与回答——零代码改动

新库自动进检索集（assistant 域 + isShared）。附带效果：:3008 水叮当门户与 :3011 水叮当第四 Tab 同域同库，自动同步可用。

## 生产部署

嵌入服务生产在跑（llama.cpp 版 bge-m3）——发布后在 `apps/api` 下跑一次 `npx tsx scripts/seed-assistant-kb.ts` 即建库入库（与「系统操作指引」同款手工步骤），传完即自动解析+嵌入索引。

## 验证

1. ollama 端点：`curl /v1/models` 列出 bge-m3；`/v1/embeddings` 试一条中文文本回 1024 维。
2. 种子跑完：知识库面板查 10 篇文件 READY 且 indexed=true（解析队列为异步，稍候轮询）。
3. 终验由用户在 :3005 水叮当实测手册问题（不代登验证——单设备登录会踢用户会话）。
4. `pnpm verify` 收尾（改动了仓库内文件）。

## 边界（明确不做）

- 不按登录角色挑手册——检索按问题语义自然命中对应岗位分册。
- 不改系统提示词与 RAG 检索逻辑。
- 截图与图注不进检索（文本自含操作步骤；「如下图」字样保留，回答以文字为准）。
- 不做 docx 直接入库（丢标题结构、二进制无法版本化——方案 B 已否）。
