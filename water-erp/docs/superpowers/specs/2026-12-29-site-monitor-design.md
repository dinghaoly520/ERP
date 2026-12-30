# 开评标现场监控（快照轮询 + 令牌监督入口）设计

- 日期：2026-12-29
- 状态：已实施（2026-12-29，冒烟通过）；§11 开标地点联动为 2026-12-29 追加设计，同日已实施（Task 1–6，e2e 地点闸全链见 `test/site-monitor.e2e-spec.ts`）
- 关联材料：海康威视资料包（微信接收，解压于 /tmp/hikvision-pack；含 H5player 2.5.1 SDK、开发指南、摄像机手册、摄像头 IP 表、观澜编码配置视频）

## 1. 背景与选型结论

3F 开评标室装有海康摄像机 3 台（IP 表：10.20.194.43/44/45，账号 admin）。需求：在 ERP 内做页面展示监控画面，**开评标现场监督用**——必须支持**无 ERP 账号的外部监督人员**查看。

### 1.1 现场实测（2026-12-28，开发机经 VPN ~77ms 可达摄像机网段）

| 验证项 | 结果 |
|---|---|
| 摄像机 | ✅ 3 台在线，型号 DS-2CD7D45DWDV3-IS，固件 V5.11.1（build 261016），HTTP 80 |
| ISAPI（digest 认证） | ✅ `/ISAPI/System/deviceInfo` 可读 |
| 抓图 | ✅ `/ISAPI/Streaming/channels/101/picture` 主码流 2560×1440 ≈300KB JPEG；`/102/picture` 子码流 704×576 ≈38KB |
| RTSP | 手册载明 `rtsp://用户:密码@IP:554/Streaming/Channels/{101\|102}`（v1 不用，留作真视频升级路径） |
| WebSocket 7681 | 端口开放、握手成功，但 h5player 直连实测收不到画面——资料包 h5player 面向「媒体网关 EUrl」协议，裸摄像机握手规则资料包未给 |

### 1.2 为什么不用资料包的 H5player 路线（裁定：快照轮询）

1. 资料包 h5player 的取流 URL 由海康平台（媒体网关 mgc / HikCentral）发放，现场只有裸摄像机、无平台软件；
2. 生产门户是 https，浏览器直连摄像机 `ws://`/`http://` 会被混合内容策略拦截——**摄像机必须服务端代理**，两条路线都绕不开；
3. h5player 直连 7681 实测挂起（协议不明），逆向摄像机自有网页（Web3.0 SPA、chunk 会话门槛）收益递减放弃。

选定 **A：NestJS 代理 ISAPI 抓图 + 前端轮询**（2026-12-30 起约 0.2 秒/帧）——零新增基础设施、凭据不出服务端、监督场景「看现场情况」够用。真视频（go2rtc 流媒体桥拉 RTSP→MSE/WebRTC）为将来升级路径，届时令牌与管理面全复用（§9）。

## 2. 用户裁定记录

| # | 裁定 |
|---|---|
| 1 | 集成进 ERP 门户，与开评标业务关联——**不放公开门户 :3002**（「不是谁都可以看的，入口不能随意放置」） |
| 2 | 落位 **方案 A：:3007 为主**——开标大厅「监督视图」加「现场画面」区块；外部监督令牌页也宿主 :3007；管理面在 :3005 |
| 3 | 监督人员为**外部人员（无 ERP 账号）**，走专门令牌入口 |
| 4 | 技术路线 **A：快照轮询** |
| 5 | 摄像机拍的是**开评标室——严格闸**（令牌限时、可吊销、访问留痕） |
| 6 | **只有开标后才能看**：画面开放窗口与项目阶段联动，非随时可看 |

## 3. 总体架构

```
监督人员(无账号)──令牌链接──▶ :3007 /bid/supervision?t=… （公开令牌页，仅令牌可开）
主持人/现场人员──登录──────▶ :3007 开标大厅「监督视图」→「现场画面」区块
经办(办公室)───────────────▶ :3005 /site-monitor 管理页（摄像机·链接·访问记录）
                                        │
三者共用：apps/api 新增 site-monitor 模块 ──(digest 认证·1秒共享缓存)──▶ 摄像机 ISAPI 抓图
```

- 快照端点鉴权**双通道**：有效登录会话（内部角色）**或** 有效令牌，二选一——内部看画面不签发令牌。
- :3007 令牌页是登录门户内的公开路由，先例：专家门户平板配对页 `/tablet/pair`；bid-portal proxy 对该路由豁免登录改跳。
- 摄像机为平台级资源，**不参与公司隔离**。

## 4. 数据模型（Prisma，一条迁移；种子不灌——2026-11-16 快照瘦身裁定，3 台由管理页录入）

```prisma
model MonitorCamera {
  id           String   @id @default(cuid())
  name         String            // 展示名，如「开标室」
  host         String            // IP 或主机名
  username     String
  passwordEnc  String            // FIELD_ENC_SECRET 国密工具加密，明文绝不出服务端
  channelMain  Int      @default(101)
  channelSub   Int      @default(102)
  enabled      Boolean  @default(true)
  sortOrder    Int      @default(0)
  createdAt    DateTime @default(now())
  updatedAt    DateTime @updatedAt
}

model MonitorAccessToken {
  id             String    @id @default(cuid())
  tokenHash      String    @unique          // sha256(令牌)；令牌本身不落库
  projectId      String                     // 关联投标项目 id（快照字符串，不建外键）
  note           String                     // 发放对象说明，如「集团督导·张三」
  createdById    String                     // 账号 id 快照，不建外键（避开删账号三张登记表）
  createdByName  String                     // 显示名快照（操作人显示姓名裁定）
  expiresAt      DateTime                   // 默认 +4h，上限 +72h
  revokedAt      DateTime?
  lastViewAt     DateTime?
  viewCount      Int       @default(0)
  createdAt      DateTime  @default(now())
}

model MonitorAccessLog {
  id        String   @id @default(cuid())
  tokenId   String
  cameraId  String?
  action    String   // view | issue | revoke
  ip        String
  ua        String?  // 截断摘要
  createdAt DateTime @default(now())
  @@index([tokenId, createdAt])
}
```

## 5. 开放窗口与令牌严格闸

### 5.1 阶段闸（服务端单源，内部/外部同一把尺）

- **可见条件 = 关联 BidProject.stage ∈ { OPENING, EVALUATING }**：:3005「按时开标」之后 → 完整归档（ARCHIVED）/流标（ABORTED）之前。
- **每次快照请求实时核验**（主键查询，开销可忽略）——不是签发时定死；中途流标立即断流。
- :3007 监督视图「现场画面」区块同一把闸：项目进入 OPENING 才出现；旧轮回看（viewOnly）不显示。
- 页面状态文案：未到 OPENING「尚未开标，画面未开放」；已 ARCHIVED/ABORTED「开评标已结束，画面已关闭」；令牌问题「链接已失效，请联系经办人」。

### 5.2 令牌

- 签发（仅 :3005 管理页）：必填关联投标项目 + 发放对象说明 + 有效期（默认 4 小时、上限 72 小时）；令牌 = 随机 24 字节 base64url，库只存 sha256 哈希，**完整链接只显示一次**。
- 校验：哈希命中 + 未过期 + 未吊销；任一不满足一律「链接已失效」**不区分原因**（防探测枚举）。
- 应急总闸：SystemConfig `site-monitor:enabled`，值为 `false`（或 `0`/`off`）即关、键不存在或其它值=开；关后观看/令牌端点一律按「链接已失效」处理（应对链接外泄）——进程内缓存 10 秒，至多 10 秒生效；管理端点不受此闸（事故期间须能继续吊销、改配置）。
- 审计：签发/吊销写 `AuditLog`；观看写 `MonitorAccessLog`（同一令牌同一摄像机每分钟至多 1 条，防轮询刷表）；管理页按令牌查访问记录。

### 5.3 例外（不走阶段闸）

:3005 管理页「连通性测试」按钮——经办配置设备的诊断动作，走内部角色权限直接拉一帧，写操作日志，不算观看。

## 6. 接口（apps/api/src/site-monitor/）

### 6.1 管理端（登录 + @Roles('staff','leader','admin')）

| 端点 | 说明 |
|---|---|
| `GET /api/site-monitor/cameras` | 列表（管理面含 host；观看面绝不回） |
| `POST /api/site-monitor/cameras` | 新增 |
| `PATCH /api/site-monitor/cameras/:id` | 修改（密码字段带 `*` 掩码回声视为未修改） |
| `DELETE /api/site-monitor/cameras/:id` | 删除 |
| `POST /api/site-monitor/cameras/:id/test` | 连通性测试（诊断，不走阶段闸，走操作日志） |
| `POST /api/site-monitor/tokens` | 签发 `{projectId, note, expiresAt}` → 完整 URL 只回一次 |
| `GET /api/site-monitor/tokens` | 列表（状态/查看数/最近访问，令牌本体不可见） |
| `POST /api/site-monitor/tokens/:id/revoke` | 吊销 |
| `GET /api/site-monitor/tokens/:id/access-log` | 访问记录 |

### 6.2 观看端（@OptionalAuth + 双通道守卫：令牌 ∨ 内部登录；内部通道需 req.user，@Public 达不到）

| 端点 | 说明 |
|---|---|
| `GET /api/site-monitor/view?t=…` | 观看会话信息（令牌通道）：项目编号/名称、状态（阶段闸三态+令牌态）、失效时刻、摄像机列表（仅 id/name/sortOrder） |
| `GET /api/site-monitor/view?projectId=…` | 同上（内部通道：登录+内部角色；:3007 大厅区块用，阶段闸项目取自此参数） |
| `GET /api/site-monitor/view/cameras/:id/snapshot?t=…&q=sub\|main` | 快照（默认子码流；令牌通道，阶段闸项目取自令牌） |
| `GET /api/site-monitor/view/cameras/:id/snapshot?projectId=…&q=sub\|main` | 快照（内部通道，阶段闸项目取自此参数） |

> 双通道的鉴权与阶段闸在同一个守卫/服务里收口：`t` 与 `projectId` 二选一——`t` 有效走令牌路（免登录），否则要求登录内部角色且 `projectId` 必填；两者同权同尺（§5.1），互不放宽。

快照实现：服务端 digest 认证拉 `http://host/ISAPI/Streaming/channels/{102|101}/picture`；**进程内 1 秒共享缓存**（观看人数再多、每台摄像机负载恒定 1 次/秒）；超时 5 秒，失败 503 JSON；响应 `Cache-Control: no-store`。IP 与凭据绝不出服务端。

## 7. 前端

### 7.1 :3007 令牌页 `/bid/supervision?t=…`

- 公开路由（proxy 豁免），无导航、无任何登录入口；简洁画面页（cgzxui 体系，画面本身即内容）。
- 标题「开评标现场监控」+ 项目编号/名称 + 发放对象 + 失效时刻。
- 摄像机网格（3 台自适应，手机可看）；子码流轮询每台 0.2 秒错峰（2026-12-30 提频裁定；缓存/限流随调：快照缓存 200ms、观看者 1200/分、IP 3600/分）；页签不可见暂停；点画面放大切主码流。
- 状态态：等待开标 / 已结束 / 链接失效（§5.1 文案）。

### 7.2 :3007 开标大厅监督视图「现场画面」区块

- 组件级挂入现有监督视图；阶段闸控制出现（< OPENING 或旧轮 viewOnly 不渲染）。
- 同一摄像机网格组件，走内部登录通道。

### 7.3 :3005 管理页 `/site-monitor`

- 侧栏菜单「现场监控」，staff/leader/admin。
- 三段：摄像机（增删改/启停/连通性测试）｜监督链接（签发/复制/吊销/状态，签发时选关联项目+对象说明+有效期）｜访问记录（按令牌）。

### 7.4 文案口径

- 全中文；@ApiOperation 中文摘要（守卫 `api-operation-summary.spec` 钉住）。
- 不写「每2秒自动刷新」类机制表述（2026-11-23 禁机制泄露裁定）；错误提示走 `userFacingMessage` 口径；画面不可用「画面暂不可用」。

## 8. 部署前提与日志

- **生产 API 机须能通 10.20.194.x:80**——开发机实测可达（~77ms），生产机上线前验证；不通找网络侧开通路由。
- 监督链接形如 `https://bid-ssyc.scsfjt.com/bid/supervision?t=…`。
- 快照轮询端点（`GET /api/site-monitor/view*`）登记 OPERATION_LOG 默认排除表（CLAUDE.md：新增定时轮询接口须同步登记）；观看审计由 MonitorAccessLog 承担。
- `t` 令牌查询参数进 `operation-log/sensitive-routes.ts` 敏感键登记（与回执令牌同名键 `t`——实施时核实：已登记则复用，未登记则加行）。

## 9. v1 边界（不做）与升级路径

### 9.1 遗留清单（2026-12-29 实施终审分诊——均可带病上线）

- **运维项**：①生产 API 机连通 10.20.194.x 上线前验证（§8）；②摄像机 OSD 时钟比主机快约 3 分钟——摄像机侧 NTP 校时；③真机口令已从仓库清出（冒烟脚本改读 `SMOKE_CAMERA_PASSWORD`，无默认值）但 git 历史仍在——是否轮换摄像机口令由运维定；④ip 层限流 600/min/出口 ≈ 同一 NAT 下 6 位并发观看者（超出的第 7 位 429）。
- **代码遗留（低危，后续票）**：MonitorAccessToken.projectId 无索引；签发/吊销审计与状态变更非同事务；logView check-then-create 非原子（多一条留痕）；UA 截断不一致（logView 200/issue 全量）；null-company 项目「可直发不可列」（仅直连 API 可触、admin 兜底）；内部通道不隔离（裁定接受——画面平台级，残留=持他司 cuid 可见 projectCode/name）；陈旧 cookie+有效 t → 401（外部监督者无 cookie 不受影响）；令牌页标签标题继承壳标题；390px 信息行右缘裁切；管理面「测试」走 1 秒缓存（有人在看时可能回缓存帧）；host 正则放行 loopback（受限 SSRF，固定路径 GET）；项目已删令牌折叠进「尚未开标」文案；e2e 以种子账号登录——跑 e2e 时该账号在线会话会被顶（勿在 :3005 在线时跑）。
- **升级路径**：真视频（go2rtc 拉 RTSP 出 MSE/WebRTC）时令牌/阶段闸/管理面/审计全复用；项目选择器已接服务端搜索（take 50/次）。

不做：真视频/回放/录像/对讲/云台控制；与开标会话时间自动联动（v1 签发时手设有效期，阶段闸已兜底）；摄像机-项目房间映射（3 台全量展示，靠命名区分）。

升级路径（真视频）：部署 go2rtc（开源单文件）拉 RTSP 出 MSE/WebRTC，观看端换流地址即可，令牌/阶段闸/管理面/审计全复用。

## 10. 测试

- **单测**：令牌服务（签发/过期/吊销/哈希/防探测统一文案）；阶段闸（OPENING 前拒、OPENING/EVALUATING 放行、ARCHIVED/ABORTED 拒、流标即断）；快照服务（stub ISAPI fetch：digest、1 秒缓存命中、超时 502、no-store）；双通道守卫（令牌∨内部登录）；加密落库（passwordEnc 不可逆读取、掩码回声）。
- **e2e**：管理 CRUD + 令牌全链路（签发→带令牌取 view/快照→阶段流转断流→吊销后失效）；摄像机响应 stub。
- **仓库惯例守卫**：新端点 @ApiOperation 中文；轮询端点排除表登记；敏感键登记。

## 11. 开标地点联动（2026-12-29 用户裁定追加——仅监控场所可看画面；已实施）

**裁定**：①开标室不止一个，仅「四川省成都市水发科创中心B栋3楼采购中心」配备视频监控；②「开标地点=监控场所」权威源 = **两级**（2026-12-29 修订，原定 `Company.bidOpeningAddress` 系 2026-10-10 多条目化前的遗留列，据此做闸落地即死）：**项目当前轮采购公告的 `metadata.openingLocation`（实际发布值，解析复用 `resolveOwnAnnouncement` 同款口径）→ 无公告项目回退公司默认地点条目（`CompanyPlace.isDefault`）**；归一化后精确相等才放行，零 schema 改动；③相似说法识别与红色「视频监控」标注覆盖三处输入（公司信息管理地点条目 / 公告编辑弹窗 / 采购文件编写占位符），且**地点条目行与公告地点选择列表命中规范地址也显红标**。

### 11.1 内置地址与匹配器（@water-erp/shared 单源）

```ts
export const MONITORED_OPENING_ADDRESSES = [
  { address: '四川省成都市水发科创中心B栋3楼采购中心', badge: '视频监控' },
] as const;
export function isMonitoredOpeningAddress(value): boolean   // 归一化后精确相等
export function suggestMonitoredOpeningAddress(value): string | null  // 相似→建议采用的规范地址
```

- 归一化：去空白、全角→半角、小写、汉字数字↔阿拉伯（三↔3）、栋↔座；比较在两侧对称剥离**前导**行政区划缀（四川省/成都市等）后按**精确等值**——「按包含」不用于闸侧（2026-12-29 终审修订：原措辞与铁律矛盾，闸实现即锚定剥离+纯等值）。
- **铁律：模糊匹配只用于提示采用，监控闸只认归一化后精确相等**——相似说法永远不能直接换来监控权限。

### 11.2 三处输入统一组件（apps/web 内一份）

`opening-location-input.tsx`（cgzxui）：内置地址候选（规范全称 + **红色「视频监控」**字样）；当前值精确匹配 → 常驻红色「视频监控」徽标；相似不等 → 提示「检测到相似地址，是否采用规范地址「…」？该地点配备视频监控」+「采用」按钮（点击才写入规范值）；不相似写法不受影响。

### 11.3 地点闸（服务端每次实时核验，与阶段闸同款）

- 判定链：项目 → 当前轮采购公告 `metadata.openingLocation`（无公告/字段空 → 公司 `companyId` 的 `CompanyPlace` 默认条目地址）→ 归一化 == 内置规范地址。**变更（CHANGE_NOTICE）移动开标地点时以最新已发布变更公告的新值为准（2026-12-29 终审裁定 A）**——比当前轮采购公告更晚（`createdAt`）且已发布（PUBLISHED）的变更公告里，取最新一条带「开标地点」变更的登记记录 `ProjectChangeRecord.changeset` 新值（记录经 `announcementId` 关联到该公告；变更公告 `metadata` 本身不载 `openingLocation`，新值的唯一结构化来源是登记记录）；变更公告早于采购公告（重采后的新采购公告）、未发布或登记无该项 → 采购公告值不变；新值为空 → 同「字段空」回退公司默认条目。观看/签发/选择器 `monitorable` 同一条链。

- 签发（POST tokens）：项目公司地址不匹配 → 403「该项目开标地点不在视频监控场所，不能签发监督链接」。
- 观看（view/snapshot，两通道同尺）：不匹配 → 新状态 `LOCATION`「该项目开标地点不在视频监控场所」；快照 409 同文案；:3007 区块同文案。
- 「连通性测试」诊断口不设地点闸（§5.3 先例）。
- `GET /site-monitor/projects` 增 `monitorable` 布尔（服务端判定），:3005 签发项目行显红色「视频监控」标记。

### 11.4 测试

- shared 匹配器单测（精确/相似/不相似/别称折叠/空值）。
- API：地点闸（匹配放行、不匹配 403/LOCATION、公司配置实时生效）、projects monitorable。
- e2e：公司地址设为科创中心→可签可看；改为别处→403+LOCATION。
- copy-lint/红牌闸照跑。

### 11.5 边界（不做）

监控地址库做成可运营维护的表（v1 内置常量）；多场所按房间分镜头；除「当前轮采购公告 → 公司默认条目」以外的其他回退链（如按轮次回溯历史公告）。

## 12. 真视频与声音（2026-12-30 用户裁定：音视频一起切真流/子码流改 H.264/默认静音点开一路）（已实施）

**裁定**：①画面从 0.2 秒快照升级为真视频（音画同步）；②摄像机子码流编码已改 **H.264**（三台已实操完成，主码流保持 H.265 不动）、音频已开启（G.711alaw，三台已实测收到环境声）；③声音默认静音、点某路画面开它的声音、开新关旧（同时只响一路）、带音量控制。

### 12.1 桥接选型（已实测验证）

- **mediamtx**（brew/镜像可得的单文件流媒体服务）按需拉摄像机 RTSP 子码流，浏览器走标准 **WebRTC/WHEP** 直连观看（H.264 视频 + PCMA 音频均为 WebRTC 原生编码，零转码零 CPU）。
- 已否决：go2rtc（GitHub 直连不可达）；rtsp-relay/npm（无音频支持）；MJPEG/HLS（无声/高延迟）。
- 实测（2026-12-30 开发机）：mediamtx v1.23 按需拉三路 `rtsp://…/Channels/102` → 对外再发布 h264+pcm_alaw 双轨；WHEP 端点应答正常。

### 12.2 鉴权整合——临时流名即凭证

- **不做**静态 mediamtx 配置、**不开**公网匿名流：API 在观看会话（view 端点，闸门=令牌+阶段+地点全过后）经 mediamtx 管理 API **动态注册临时路径**：路径名 = `sm-` + 18 字节 base64url（24 字符、144 位熵，不可猜），source = 该摄像机 RTSP 地址（**凭据从库解密后只写进 mediamtx 内存配置，绝不出现在任何响应**）。
- 浏览器拿到的只是 `WHEP 地址 = <mediamtx 对外源>/<随机名>/whep`——随机名即观看能力，TTL 与令牌一致（到期由清理任务删除路径）。
- 吊销/总闸/阶段翻转：revoke 删除对应 mediamtx 路径；前端每 60 秒重取 view 复验全闸（失败格借复验强制重试一次）；**安静期兜底**——Scheduler 每 2 分钟跑一次 `reconcileStale()`（Redis 台账键 TTL 过期即判无主回收），已捕获流名的路径在总闸/吊销后最迟 2 分钟被删（2026-12-30 终审收口：mediamtx 路径本身无 TTL，此前只在有人新注册时顺带回收）。
- 防御纵深（可选后续）：另开 mediamtx `authHTTPAddress` 回调二次校验。

### 12.3 前端

- `SiteCameraGrid` 渲染内核换 `<video>` + WHEP（约 60 行标准 RTCPeerConnection，无第三方播放器）；三路并排即看即连（sourceOnDemand：无人看=零拉流）。
- **声音**：默认静音；点画面开该路声音（开新关旧）；悬停出音量条。
- **放大**：真视频全屏（子码流）；现有「主码流高清抓图」保留为按钮（诊断/存档用）。
- **回退**：WHEP 连接失败（桥不可达/网段不通）自动回退现有 0.2 秒快照轮询模式，页面不空白。
- 页签不可见时断开连接（省流），回前台重连。

### 12.4 部署与运维

- **开发机**：mediamtx 已就位（brew，路径注册走 `http://127.0.0.1:9997` 管理 API）；API env：`MEDIAMTX_API_URL`、`MEDIAMTX_WHEP_ORIGIN`（浏览器可达源，dev 为本机 LAN IP）。
- **生产**：mediamtx 容器随 API 同机部署（编排加一个服务，镜像 `bluenviron/mediamtx`，须能通摄像机网段）；浏览器需能直连 mediamtx 的 8889/TCP 与 UDP ICE 端口段（现场/办公 LAN 满足；**公网远程监督**需网络侧开端口或后续加 TURN——v1 按 LAN，公网另票）。**发布验收项（2026-12-30 终审）**：①生产 https 门户下 WHEP 必须经 TLS 反代——nginx 为 8889 加 https location、`MEDIAMTX_WHEP_ORIGIN` 指 https 地址，否则 `http://` 混合内容被浏览器拦截、真视频**静默降级为快照且无任何报错**；②管理 API 9997 只绑回环（容器分立时走同网络命名空间或防火墙收口）；③生产配置建议 `rtsp: no` 关闭 8554（无人向桥发布，收发布面）。
- 资源：零转码，每路子码流 ~1Mbps；观看人数不影响摄像机与桥负载（mediamtx 扇出）。

### 12.5 快照链路去留

保留：:3005 连通性测试、主码流高清抓图、WHEP 失败回退、以及「桥未部署时的降级形态」。0.2 秒轮询不再是主路径。

### 12.6 边界（不做）

录像/回放/对讲（另票）；多路同开声音（一路裁定）；公网远程监督的 TURN；主码流真视频（H.265 不能 WebRTC，放大用子码流全屏）；连通性测试暂不探测编码——摄像机被重置回 H.265 静音时表现为真视频静默回退快照（另票加编码探测）。
