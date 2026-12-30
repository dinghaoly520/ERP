# 现场监控真视频与声音（spec §12）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 监控画面从 0.2 秒快照升级为 mediamtx/WHEP 真视频（音画同步、H.264+G.711），默认静音点开一路声音，桥失败自动回退快照；鉴权沿用令牌+阶段+地点三闸，桥侧凭证=临时流名。

**Architecture:** mediamtx（开发机已装好并实测）按需拉摄像机 RTSP 子码流；API 在三闸全过后经 mediamtx 管理 API 注册随机名临时路径（凭据只进 mediamtx 内存）；浏览器 `<video>` 走标准 WHEP 直连；view 端点每摄像机下发 `whepUrl`，前端 60 秒复验换名重连；吊销/关闸删路径。

**Tech Stack:** NestJS 11（axios/fetch 调 mediamtx REST + Redis 登记）、Next 16 + 原生 RTCPeerConnection（无第三方播放器）、mediamtx v1.23。

## Global Constraints

- **鉴权铁律不变**：`whepUrl` 只在三闸（令牌/阶段+地点/总闸）全过后下发；流名=24 字节随机（不可猜）；凭据解密后只写进 mediamtx 配置，任何响应/日志不得出现。
- 环境开关：`MEDIAMTX_API_URL`（缺省 http://127.0.0.1:9997）、`MEDIAMTX_WHEP_ORIGIN`（浏览器可达源；**两者任一未设=桥禁用**，view 响应无 whepUrl、前端走快照回退——e2e/CI 恒为此态）。
- 文案全中文、禁机制泄露；@ApiOperation 中文；copy-lint/红牌闸照跑。
- 共享工作树：路径限定提交、禁 `git add -A`；提交尾行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；单测不依赖 `.env`（env 相关用例自设自还原）。
- mediamtx 本机已在跑（v1.23）；配置 API 端点形态以本机实例实测为准（`GET /v3/config/paths/list` 可核对；路径 upsert/delete 的确切动词实现时先探后写）。

---

### Task 1: mediamtx 桥服务（注册/删除/回收/开关）

**Files:**
- Create: `apps/api/src/site-monitor/mediamtx.service.ts`
- Test: `apps/api/src/site-monitor/mediamtx.service.spec.ts`
- Modify: `apps/api/src/site-monitor/site-monitor.module.ts`（providers 加 MediamtxService；Redis 注入沿用全局 RedisModule 惯例——参考既有 ioredis 用法）

**Interfaces:**
- Consumes: `openPii` 解密摄像机凭据；`PrismaService`；Redis（ioredis，既有全局模块）。
- Produces:
  - `MediamtxService.isEnabled(): boolean`（两个 env 都设才 true）
  - `MediamtxService.ensureStreamKey(tokenId: string, cameraId: string, expiresAt: Date): Promise<string | null>`——随机流名 `sm-<base64url 18B>`；Redis 键 `site-monitor:stream:<key>` 值 `{tokenId,cameraId}`、TTL=至 expiresAt；同 (tokenId,cameraId) 幂等复用；经管理 API `PUT /v3/config/paths/<key>`（body `{source, sourceOnDemand: true}`，source=该摄像机子码流 RTSP、凭据从库解密拼入）；失败回 null（前端自然回退快照）
  - `MediamtxService.whepUrl(key: string): string`（`${MEDIAMTX_WHEP_ORIGIN}/${key}/whep`）
  - `MediamtxService.deleteByToken(tokenId: string): Promise<void>`——从 Redis 集合 `site-monitor:stream-keys:<tokenId>` 取本令牌全部流名，逐个 `DELETE /v3/config/paths/<key>` + 清 Redis
  - `MediamtxService.reconcileStale(): Promise<void>`——列 mediamtx 全部 `sm-*` 路径，无对应 Redis 键者删除（API 重启后收敛；在每次 ensureStreamKey 时顺带节流执行，≥60 秒一次）

- [ ] **Step 1: 写失败测试**（mock 全局 fetch 与 ioredis；env 自设自还原）
  - isEnabled 两 env 缺一即 false
  - ensureStreamKey：注册 PUT 调用形状正确（URL 含流名、body 含 sourceOnDemand true、source 含摄像机 host 与子码流通道、**不含明文断言只验非空**）；幂等复用同 key；桥失败抛错时回 null 不上抛
  - deleteByToken：删全部路径与 Redis 集合
  - reconcileStale：删除无主 sm-* 路径、保留有主的
- [ ] **Step 2: RED** → **Step 3: 实现** → **Step 4: GREEN**（`pnpm --filter api test -- mediamtx`）
- [ ] **Step 5: Commit** `feat(site-monitor): mediamtx 桥服务——临时流名注册/删除/回收/env 开关`

---

### Task 2: view 端点下发 whepUrl + 吊销清理

**Files:**
- Modify: `apps/api/src/site-monitor/site-monitor-view.controller.ts`
- Modify: `apps/api/src/site-monitor/site-monitor-admin.controller.ts`（revoke 接 `deleteByToken`）
- Test: 两控制器 spec 追加；`apps/api/test/site-monitor.e2e-spec.ts` 追加禁用态断言

**Interfaces:**
- Consumes: Task 1 `ensureStreamKey/whepUrl/deleteByToken/isEnabled`。
- Produces: view 响应（status OK 时）每摄像机对象增 `whepUrl: string | null`——桥启用且三闸过后为地址，否则 null；`expiresAt` 不变。

- [ ] **Step 1: 失败测试**：控制器 spec——isEnabled true 时 view OK 响应 cameras 带 whepUrl（mock ensureStreamKey 返回 key）；false 时全 null 且不调桥；snapshot 端点不涉桥。admin spec——revoke 调 deleteByToken。e2e 追加：现环境（env 未设）断言 whepUrl 恒 null（快照回退态契约）。
- [ ] **Step 2-4: RED→实现→GREEN**（实现点：view OK 分支在 listCamerasForView 后，对令牌通道 `expiresAt=令牌到期`、内部通道 `expiresAt=now+10min`，逐台 ensureStreamKey + whepUrl；注入 MediamtxService；revoke 尾部 `void deleteByToken(id)` 失败仅告警）
- [ ] **Step 5: Commit** `feat(site-monitor): view 下发 whepUrl——三闸后临时流名；吊销删流`

---

### Task 3: 前端真视频内核（WHEP/声音交互/回退）

**Files:**
- Modify: `apps/bid-portal/src/components/bid/site-camera-grid.tsx`
- Test: `apps/bid-portal/src/lib/__tests__/site-camera-grid-video.test.ts`（读源码型，沿用本门户 strip-comments 惯例）

**Interfaces:**
- Consumes: view 响应 `cameras[].whepUrl`（null=回退快照）。
- Produces: 同名组件对外的行为面不变（状态文案/信息条/放大/离线占位），渲染内核与交互升级。

行为规格（写进实现）：
- **WHEP 客户端**（标准流程，无第三方库）：
  ```ts
  const pc = new RTCPeerConnection();
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = (e) => { videoRef.srcObject = e.streams[0]; };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const res = await fetch(whepUrl, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: offer.sdp! });
  if (!res.ok) throw new Error('桥不可达');
  await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  ```
- 每摄像机一个 `<video muted playsInline autoPlay>`；whepUrl 为 null 或连接失败 → 该格回退现有快照轮询（0.2 秒），其余格不受影响。
- **声音**：默认静音；点画面=开该路声音并静音其余（开新关旧）；卡片悬停出音量条（range，控制该 video.volume）。
- **放大**：真视频全屏（同一 video 流），遮罩内保留「高清抓图」按钮（打开主码流快照 `q=main` 一次性图片预览，cgzxui 弹层）。
- **60 秒复验**：定时重取 view（复验三闸、拿新 whepUrl）；流名变化才重连（比较 URL），否则不断流。
- **页签不可见**：close 全部 RTCPeerConnection，回前台重连；卸载清理。
- 文案：不写「WebRTC/WHEP/重连」等机制词；桥失败回退时不提示技术细节（静默回退即可）。
- [ ] **Step 1: 读源码型失败测试**：钉「whepUrl 为 null 时回退快照轮询路径仍在」「video 元素 + muted 默认」「存在 60 秒 view 重取定时器与清理」。
- [ ] **Step 2-4: RED→实现→GREEN**；`cd apps/bid-portal && npx tsc --noEmit && pnpm --filter bid-portal test`；仓库根 `bash scripts/copy-lint.sh` 与红牌闸。
- [ ] **Step 5: Commit** `feat(site-monitor): 监控网格真视频内核——WHEP 音视频/默认静音点开一路/快照回退/60秒复验`

---

### Task 4: dev 桥常驻 + 真机冒烟 + 收尾

**Files:**
- Create: `water-erp/scripts/dev-services/mediamtx.yml`（动态路径模式：`api: yes`、`paths: {}`，无任何静态源；webrtc 端口默认 8889）
- Modify: `apps/api/.env` 追加两行（`MEDIAMTX_API_URL=http://127.0.0.1:9997`、`MEDIAMTX_WHEP_ORIGIN=http://localhost:8889`）——**.env 不入库，改动记入 CLAUDE.md 部署注记**
- Modify: `CLAUDE.md`（现场监控补记追加 §12 一段：真视频/声音交互/桥部署/回退/摄像机 H.264+音频已改）
- Modify: spec §12 标题加（已实施）

步骤：
- [ ] **Step 1**: 停沙箱 mediamtx（静态三路径那份），以 `mediamtx.yml` 动态模式重启（后台常驻、日志 /tmp/mediamtx/mediamtx-dynamic.log）
- [ ] **Step 2**: `apps/api/.env` 加两行；API nest watch 自动重载后，用现存预览令牌（或重铸一条，DB 直插不登录）curl view：断言 `status OK` 且 `cameras[].whepUrl` 非空、含 `sm-` 流名
- [ ] **Step 3**: WHEP 冒烟——node 脚本对 whepUrl 发 offer（Task 3 同款流程），断言拿到 answer SDP 且 `pc.connectionState` 进入 connecting/connected、ontrack 收到视频轨（音轨存在性断言 `addTransceiver audio` 方向即可；无头浏览器不做）
- [ ] **Step 4**: 快照回退冒烟——临时把 `MEDIAMTX_WHEP_ORIGIN` 置空重启（或停 mediamtx）→ view whepUrl 全 null（回退态）→ 恢复
- [ ] **Step 5**: 清理预览夹具（预览公司/项目/令牌 + mediamtx 上的 sm-* 路径）
- [ ] **Step 6**: CLAUDE.md/spec 收尾；`pnpm verify` 全绿（并行会话红须甄别归属）
- [ ] **Step 7: Commit** `feat(site-monitor): §12 收尾——dev 桥常驻/真机 WHEP 冒烟/回退冒烟/文档`

---

## Self-Review 记录

- **Spec coverage**：§12.1 选型（已定 mediamtx，无需实现）→ 部署件在 Task 4；§12.2 临时流名/删除/复验→Task 1/2；§12.3 全部交互→Task 3；§12.4 dev/生产→Task 4+CLAUDE.md（生产容器属发布脚本线，注记部署要点，另票接发布脚本）；§12.5 快照保留→Task 3 回退+抓图按钮；§12.6 边界未实现（符合）。
- **Placeholder scan**：无占位；mediamtx 配置 API 确切动词留「先探后写」指令（本机实例在跑，属实证步骤非猜测）。
- **Type consistency**：`ensureStreamKey(tokenId,cameraId,expiresAt)→key|null`、`whepUrl(key)`、`deleteByToken(tokenId)` 在 Task 1 定义、Task 2 消费一致；`cameras[].whepUrl` Task 2 产出、Task 3 消费一致。
