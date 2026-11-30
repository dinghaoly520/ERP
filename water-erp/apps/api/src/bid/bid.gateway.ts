import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertPairingRegistry } from '../auth/expert-pairing.registry';
import { PORTS, portalFromHostname } from '@water-erp/config';
import { identityFromToken, noteLogIdentity, runWithLogContext } from '../logging/request-context.storage';
import { wsLogContext } from '../logging/ws-context.util';
import {
  BID_EVENT,
  type DecryptStatusPayload,
  type SubmissionOpenedPayload,
  type OpeningStartedPayload,
  type StageChangePayload,
  type EvaluationStartedPayload,
  type ExpertPresencePayload,
  type ExpertPresenceAggregatePayload,
  type ClarificationCreatedPayload,
  type ClarificationRepliedPayload,
  type SupervisionLogPayload,
  type AnomalyDetectedPayload,
  type BidValidityChangePayload,
  type LeadReviewSuggestedPayload,
  type MotionCreatedPayload,
  type HallMessagePayload,
  type HallPresenceUpdatePayload,
  type HallCheckinPayload,
  type HallExchangeControlPayload,
  type OpeningConfirmedPayload,
  type OpeningDisputedPayload,
  type OpeningDisputeResolvedPayload,
  type OpeningRecordUpdatedPayload,
  type OpeningCompletedPayload,
  type RoundStatusChangePayload,
  type ScoresSubmittedPayload,
  type DraftSavedPayload,
  type EvaluationExtendedPayload,
  type RoomCodeRotatedPayload,
  type ScoringReopenedPayload,
} from '@water-erp/shared';

/** Roles that may see individual presence / supervision / anomalies (command center). */
const HOST_ROLES = new Set(['admin', 'bid_host', 'leader', 'staff']);

export function canJoinHostRoom(role: string | undefined): boolean {
  return !!role && HOST_ROLES.has(role);
}

/** 供应商绝不可见的事件（评分过程/监督/异常——设计文档 §4.3）。 */
export const SUPPLIER_BLOCKED_EVENTS = new Set<string>([
  BID_EVENT.SUPERVISION_LOG,
  BID_EVENT.ANOMALY_DETECTED,
  BID_EVENT.EXPERT_PRESENCE,
]);

/**
 * Parse the auth token from the raw handshake cookie header.
 *
 * 同源多门户 cookie 可能共存（localhost 各门户跨端口共享 cookie；同域部署同理）：
 * 优先按 X-Portal 头、其次 Origin 端口、再次 Origin 域名子域（*.scsfjt.com 家族，
 * 2026-10-26 域名部署——Origin 无端口）判定门户归属（与 HTTP 侧 portal-cookie.ts 的
 * 解析链一致），避免 token_web 永远压过 token_supplier 导致供应商 socket 被误判为主持人。
 * bid（:3007）自 2026-08-14 起为独立门户（token_bid），必须显式分支，
 * 否则现场端 socket 拿不到 token、join:project 被硬门控 UNAUTHORIZED。
 *
 * 安全说明（2026-08 加固）：供应商/专家门户**不再回退**到 token_web。
 * 历史回退链 `token_supplier → token_web → token` 在 localhost 跨端口共享 cookie 的场景下，
 * 会让残留 token_web 的供应商浏览器被识别为主持人角色——虽 join:project 房间隔离兜底，
 * 但纵深防御失效。各门户现严格只读对应命名空间的 cookie。
 */
/** Origin 头解析（"scheme://host[:port]"）→ hostname + port。
 *  域名部署（*.scsfjt.com）Origin 无端口——门户判定回退 hostname 子域反查（portalFromHostname）。 */
function parseOrigin(origin: string | undefined): { hostname?: string; port?: string } {
  const rest = (origin ?? '').split('://')[1];
  if (!rest) return {};
  const [hostPart] = rest.split('/');
  const [hostname, port] = hostPart.split(':');
  return { hostname: hostname || undefined, port };
}

/** P2-1：握手门户判定（与 tokenFromHandshake 同链：X-Portal 头 → query.portal 自报 →
 *  Origin 端口 → 域名家族子域反查）——host 域隔离用。
 *
 * query.portal（2026-11-09）：同源反代拓扑（gatewayWsUrl 域名模式 = 同源 /socket.io/
 * 经门户 nginx）下，同源 GET 握手浏览器不带 Origin 头、XHR 轮询也加不了自定义头——
 * 各门户客户端 io() 以 query 自报门户（socket.handshake.query 取自 engine.io 握手
 * 请求）。安全口径：portal 值仅作 cookie 名选择器，JWT 校验照旧强制；伪造 portal
 * 只能选用自己浏览器里已有的 cookie，无提权面。X-Portal（nginx 注入的可信头）仍最优先。
 */
export function portalFromHandshake(socket: Socket): 'bid' | 'supplier' | 'expert' | 'web' | undefined {
  const xPortal = (socket.handshake.headers['x-portal'] as string | undefined)?.toLowerCase();
  if (xPortal === 'bid' || xPortal === 'supplier' || xPortal === 'expert' || xPortal === 'web') return xPortal;
  const rawQueryPortal = socket.handshake.query?.portal;
  const qPortal = (Array.isArray(rawQueryPortal) ? rawQueryPortal[0] : rawQueryPortal)?.toLowerCase();
  if (qPortal === 'bid' || qPortal === 'supplier' || qPortal === 'expert' || qPortal === 'web') return qPortal;
  const { hostname, port: originPort } = parseOrigin(socket.handshake.headers.origin as string | undefined);
  if (originPort === String(PORTS.bid)) return 'bid';
  if (originPort === String(PORTS.supplier) || originPort === String(PORTS.supplierNext)) return 'supplier';
  if (originPort === String(PORTS.expert)) return 'expert';
  // 域名家族（*.scsfjt.com，2026-10-26）：Origin 无端口，按子域反查门户归属
  const familyPortal = hostname ? portalFromHostname(hostname) : undefined;
  if (familyPortal === 'bid' || familyPortal === 'supplier' || familyPortal === 'expert' || familyPortal === 'web') {
    return familyPortal;
  }
  if (originPort) return 'web';
  return undefined;
}

export function tokenFromHandshake(socket: Socket): string | undefined {
  const raw = socket.handshake.headers.cookie;
  if (!raw) return undefined;
  const map = new Map<string, string>();
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  switch (portalFromHandshake(socket)) {
    case 'bid':
      // :3007 独立门户：严格只读 token_bid——token_web/token 回退已随 X-P1-01（2026-09-29）
      // 一并收口：admin 经非 web 门户登录现已写 token_bid，无 token_web 兼容场景；
      // 保留回退会让残留 token_web 的浏览器在 WS 层被识别成 :3005 身份（纵深防御失效）。
      return map.get('token_bid');
    case 'supplier':
      return map.get('token_supplier');
    case 'expert':
      return map.get('token_expert');
    default:
      // 默认分支：web（:3005）读 token_web；保留 legacy `token` 兜底仅用于直接访问
      // API（如 Swagger）的场景，与 HTTP 侧 portal-cookie.ts 一致。
      return map.get('token_web') || map.get('token');
  }
}

/**
 * WS CORS origin 解析（镜像 main.ts 的 corsOrigins 逻辑，避免 origin:true 全放行）。
 *
 * - 生产环境：读 CORS_ORIGINS（逗号分隔），未设则回退到本地门户端口列表；
 * - 非生产环境：放行任意 origin（局域网设备访问，与 HTTP 侧 CORS 一致）。
 */
function wsCorsOrigin(): string | string[] | ((origin: string, cb: (err: Error | null, ok?: boolean) => void) => void) {
  if (process.env.NODE_ENV !== 'production') {
    return (_origin: string, cb: (err: Error | null, ok?: boolean) => void) => cb(null, true);
  }
  const envOrigins = process.env.CORS_ORIGINS;
  if (envOrigins) {
    return envOrigins.split(',').map((o) => o.trim()).filter(Boolean);
  }
  const origins: string[] = [];
  for (const port of Object.values(PORTS)) {
    origins.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  }
  return origins;
}

@WebSocketGateway({
  namespace: 'bid',
  cors: { origin: wsCorsOrigin(), credentials: true },
  // bug#163（2026-11-17）：engine.io 默认 addTrailingSlash=true 只认 /socket.io/（带斜杠），
  // 旧版 socket.io-client（<4.6，生产存量 bundle）无斜杠握手被 404。false=按 /socket.io
  // 前缀比对，新旧客户端两形式通吃（e2e 契约锁：test/socket-io-path.e2e-spec.ts）。
  addTrailingSlash: false,
})
@Injectable()
export class BidGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(BidGateway.name);

  /** supplierId(Supplier.id) → socket id 集合（私聊定向投递 + 在场感知）。 */
  private readonly supplierSockets = new Map<string, Set<string>>();
  /** expertId(BidExpert.id) → socket id 集合（B1 2026-11-12：组长复议召集等专家定向投递）。 */
  private readonly expertSockets = new Map<string, Set<string>>();
  /** TAB-SYNC-02 P2-3：配对在线跟踪——expertId → scoped socket id 集（连接建立/断开维护） */
  private readonly pairingOnline = new Map<string, Set<string>>();
  /** socket.id → 所属项目（断连时回收在场表）。 */
  private readonly socketProjects = new Map<string, string>();

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    // TAB-SYNC-01（Task 6）：平板配对登记存活校验。@Optional 同 auth.guard.ts /
    // expert-pairing.registry 的 REDIS_CLIENT 模式，仅防测试直构；生产经 BidModule
    // imports ExpertPairingModule 解析。缺失时 scoped token 一律 fail closed 拒连。
    @Optional() private readonly pairingRegistry?: ExpertPairingRegistry,
  ) {}

  // ── Connection lifecycle: JWT auth + role flag ──

  async handleConnection(socket: Socket) {
    // 入会可能在握手鉴权完成前到达（2026-11-25 竞态修复）：鉴权 promise 必须在本方法的
    // 第一个 await 之前挂到连接上——Nest 在 connection 事件里同步调用本方法，而 CONNECT 包
    // 刚写入、客户端的任何消息都要晚一轮事件循环才到，所以入会处理执行时它一定在。
    // 鉴权全程跑在连接级日志上下文里（连接号、门户、IP 来自握手）。
    const authReady = runWithLogContext(wsLogContext(socket), () => this.authenticateHandshake(socket));
    (socket.data as any).authReady = authReady;
    await authReady;
  }

  /** 入会前等待握手鉴权落地（2026-11-25 竞态修复）。 */
  private async awaitHandshakeAuth(client: Socket): Promise<void> {
    const ready = (client.data as any).authReady as Promise<void> | undefined;
    if (!ready) return; // 没有凭证（单测直构的连接对象）：维持原行为，由 join 层 C1 兜底判未授权
    try { await ready; } catch { /* 鉴权以异常结束时身份缺失，同样落到未授权分支 */ }
  }

  /**
   * 握手鉴权主体（原 handleConnection 的全部内容，2026-11-25 原样搬入）。
   * 新增「连接后立刻可能到达」的消息处理必须先 await this.awaitHandshakeAuth(client)。
   */
  private async authenticateHandshake(socket: Socket): Promise<void> {
    const token = tokenFromHandshake(socket);
    // 严格握手鉴权（2026-08 加固）：无 token 或校验失败一律拒绝连接。
    // 历史「软鉴权」依赖 join:project 的 join 层兜底（C1）——但连接本身保持匿名可挂，
    // 与"分数永不出现在事件载荷"等铁律并行的纵深防御不一致。
    // 拒绝连接后客户端会触发 socket.io 重连，重新走握手 → 用新 token 进。
    if (!token) {
      this.logger.warn(`WS 拒绝连接：无 token（origin=${socket.handshake.headers.origin ?? 'unknown'}）`);
      socket.disconnect(true);
      return;
    }
    let role: string | undefined;
    let userId: string | undefined;
    let payload: { role?: string; sub?: string; sid?: string; scope?: string; jti?: string; pid?: string; eid?: string } | undefined;
    try {
      payload = await this.jwt.verifyAsync(token);
      role = payload?.role;
      userId = payload?.sub;
    } catch (err) {
      this.logger.warn(`WS 拒绝连接：JWT 校验失败（${(err as Error).message}）`);
      socket.disconnect(true);
      return;
    }
    if (!role || !userId) {
      this.logger.warn('WS 拒绝连接：JWT 载荷缺 role/sub');
      socket.disconnect(true);
      return;
    }
    // 验签成功且 role/userId 齐全：把身份并入当前连接的日志上下文（先取值、判空、再记）
    const identity = identityFromToken(payload);
    if (identity) noteLogIdentity(identity);
    // ── TAB-SYNC-01（Task 6，spec §10）：握手期会话/配对校验 ──
    // 存量缺口（评审事实更正）：此前 handleConnection 只验 JWT 签名，桌面登出/会话轮换后
    // 旧设备 socket 仍可凭未过期 JWT 自由重连（HTTP 面 AuthGuard 已拦、WS 面漏）。
    // ① sid 一致：带 sid 的 token（web/supplier/expert 单设备命名空间 + 平板配对令牌）与
    //    库中 User.webSessionId 对账（notification.gateway 同款先例）。无 sid 的 token
    //    （token_bid 等旧命名空间）不受影响，照常放行。
    if (payload?.sid) {
      // fail closed：@nestjs/websockets 订阅 handleConnection 无错误回调、返回 promise 被
      // 丢弃——findUnique 上抛 = socket 悬挂未认证 + unhandled rejection（默认 Node 语义
      // 终止进程；DB 瞬断 + WS 客户端自动重连 = API 崩溃向量）。异常一律拒连（fix round 1）。
      let su: { webSessionId: string | null; displayName: string | null } | null = null;
      try {
        su = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { webSessionId: true, displayName: true },
        });
      } catch (err) {
        this.logger.warn(
          `WS 拒绝连接：会话校验异常（fail closed）userId=${userId}（${(err as Error).message}）`,
        );
        socket.disconnect(true);
        return;
      }
      if (payload.sid !== su?.webSessionId) {
        this.logger.warn(`WS 拒绝连接：会话已轮换或登出（sid 失配）userId=${userId}`);
        socket.disconnect(true);
        return;
      }
      // 查库顺带取到姓名：覆盖写法再记一次完整身份（不改已记下的那个对象）
      if (identity) noteLogIdentity({ ...identity, displayName: su?.displayName });
    }
    // ② 配对存活：scope=tablet-pairing 受限令牌逐连接核对 Redis 登记（解绑/过期/被新配对
    //    单飞替换即拒——AuthGuard 逐请求口径的 WS 面）。fail closed：registry 缺失（测试
    //    直构防御位）或 Redis 故障（isAlive 抛 ServiceUnavailableException）一律拒连——
    //    Redis 不可用不得放进未校验的配对 socket。
    if (payload?.scope === 'tablet-pairing') {
      let alive = false;
      try {
        alive = this.pairingRegistry
          ? await this.pairingRegistry.isAlive(payload.jti as string, userId)
          : false;
      } catch (err) {
        this.logger.warn(
          `WS 拒绝连接：配对登记校验异常（fail closed）userId=${userId}（${(err as Error).message}）`,
        );
        socket.disconnect(true);
        return;
      }
      if (!alive) {
        this.logger.warn(`WS 拒绝连接：配对已解除或过期（pairingId=${payload.jti}）`);
        socket.disconnect(true);
        return;
      }
    }
    (socket.data as any).userId = userId;
    (socket.data as any).role = role;
    (socket.data as any).isHost = canJoinHostRoom(role);
    // TAB-SYNC-02 P2-1：scoped 令牌绑定项目落连接态——join:project 层据此设闸
    //（HTTP 面 PairingScopeGuard PAIRING_PROJECT_MISMATCH 的 WS 镜像；全量令牌无 pid 不设闸）
    if (payload?.scope === 'tablet-pairing' && typeof payload.pid === 'string') {
      (socket.data as any).pairingPid = payload.pid;
      (socket.data as any).pairingJti = payload.jti; // join 层存活复查寻址（T8 审查 Important）
      (socket.data as any).pairingEid = typeof payload.eid === 'string' ? payload.eid : undefined;
      // TAB-SYNC-02 P2-3：在线跟踪 + 0→1 翻转广播（桌面徽章 live 数据源）
      this.trackPairingOnline(socket, payload.pid, (socket.data as any).pairingEid);
    }
    this.logger.debug(`WS connected role=${role} host=${(socket.data as any).isHost}`);
  }

  /** TAB-SYNC-02 P2-2：吊销广播——向项目房发 pairing:revoked（平板在房内收事件后断开/
   *  回配对页；桌面同房刷新配对徽章）。客户端合作踢出足够：写路径 AuthGuard 恒有 Redis
   *  存活校验兜底（401 PAIRING_REVOKED），忽略事件的客户端拿不到任何写面。 */
  notifyPairingRevoked(projectId: string, expertId: string): void {
    // 终审 F2：投 experts 房（bid_expert join 双房之一；桌面+平板都在）——project 房有投标
    // 供应商，专家设备在场信号按 §4.3 约定供应商不可见（draft:saved/聚合进度同款路由）
    this.server?.to(`experts:${projectId}`).emit('pairing:revoked', { projectId, expertId });
  }

  /** TAB-SYNC-02 P2-2：踢除该专家名下的配对（scoped）socket——仅 pairingPid 有值的连接
   *  （P2-1 连接态）；全量桌面/专家连接不动。未 join 的悬挂 scoped socket 无业务房可收
   *  事件，靠握手存活校验（T6/fix#8）拒绝，不在本方法责任面。 */
  kickPairingSockets(expertId: string): void {
    const set = this.expertSockets.get(expertId);
    if (!set) return;
    for (const sid of set) {
      // T8 审查 Critical 修正：本网关是 namespace:'bid' 命名空间网关，@WebSocketServer 注入的
      // 是 Namespace——其 .sockets 直接就是 Map<SocketId, Socket>（非根 Server 的
      // server.sockets.sockets 三层路径；旧路径恒 undefined = 静默 no-op）
      const sock = (this.server as unknown as { sockets?: Map<string, { data?: { pairingPid?: string }; disconnect?: (close: boolean) => void }> })
        ?.sockets?.get?.(sid);
      if (sock?.data?.pairingPid) sock.disconnect?.(true);
    }
  }

  /** TAB-SYNC-02 P2-3：配对在线态查询（GET pairing 聚合 + 徽章初值） */
  isPairingOnline(expertId: string): boolean {
    const set = this.pairingOnline.get(expertId);
    return !!set && set.size > 0;
  }

  /** 0→1 翻转时向项目房广播 pairing:presence（桌面在房内按 expertId 过滤刷新徽章；
   *  同专家多连接不重复广播） */
  private trackPairingOnline(socket: Socket, projectId: string, expertId: string | undefined): void {
    // 握手鉴权是异步的：等完连接可能已经断开，断开回调那时已跑过、清不到这次登记——不登记
    if (!expertId || !socket.connected) return;
    let set = this.pairingOnline.get(expertId);
    const wasOnline = !!set && set.size > 0;
    if (!set) { set = new Set(); this.pairingOnline.set(expertId, set); }
    set.add(socket.id);
    if (!wasOnline) this.emitPairingPresence(projectId, expertId, true);
  }

  private untrackPairingOnline(socket: Socket): void {
    const expertId: string | undefined = (socket.data as any).pairingEid;
    if (!expertId) return;
    const set = this.pairingOnline.get(expertId);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      this.pairingOnline.delete(expertId);
      const pid: string | undefined = (socket.data as any).pairingPid;
      if (pid) this.emitPairingPresence(pid, expertId, false);
    }
  }

  private emitPairingPresence(projectId: string, expertId: string, online: boolean): void {
    // 终审 F2：同 notifyPairingRevoked——experts 房（供应商不可见）
    this.server?.to(`experts:${projectId}`).emit('pairing:presence', { projectId, expertId, online });
  }

  handleDisconnect(socket: Socket) {
    // TAB-SYNC-02 P2-3：scoped 连接离线——末连接断开才翻 false 并广播
    this.untrackPairingOnline(socket);
    const supplierId: string | undefined = (socket.data as any).supplierId;
    const projectId = this.socketProjects.get(socket.id);
    if (supplierId) {
      const set = this.supplierSockets.get(supplierId);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) this.supplierSockets.delete(supplierId);
      }
    }
    // B1（2026-11-12）：专家连接表回收（镜像 supplier——防止离场后仍收定向推送）
    const expertId: string | undefined = (socket.data as any).expertId;
    if (expertId) {
      const set = this.expertSockets.get(expertId);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) this.expertSockets.delete(expertId);
      }
    }
    this.socketProjects.delete(socket.id);
    if (projectId) this.broadcastHallPresence(projectId).catch(() => {});
  }

  // ── Room management: role-segregated routing ──

  /**
   * 入会处理是异步的（等鉴权、查库）：等完客户端可能已经断开。断开回调（handleDisconnect）
   * 那时已经跑过，之后再登记连接表、再进房，就成了永远没人清的「在线」残留——
   * 每处 await 之后、登记或进房之前先判（2026-11-26 独立审查 M-1）。
   */
  private closedDuringJoin(socket: Socket): boolean {
    return !socket.connected;
  }

  @SubscribeMessage('join:project')
  async handleJoinProject(client: Socket, projectId: string) {
    // 握手鉴权是异步的（验签 + 带会话编号的令牌查库对账），入会申请可能先到：
    // 先等它落地再读身份，否则会被下面的兜底误判 UNAUTHORIZED（2026-11-25 竞态修复）。
    await this.awaitHandshakeAuth(client);
    const role: string | undefined = (client.data as any).role;
    const userId: string | undefined = (client.data as any).userId;
    // 认证兜底（C1）：握手鉴权不过的连接在 handleConnection 里就被断开，这里是第二道——
    // 身份缺失（role 或 userId）一律拒绝，不得进任何项目房。
    if (!userId || !role) return { error: 'UNAUTHORIZED' };
    if (this.closedDuringJoin(client)) return { error: 'SOCKET_CLOSED' };

    if (role === 'supplier') {
      // 双层门控（设计 §4.2）：角色门（supplier 永不进 host 房）+ 成员门（须参投本项目）
      // P3-9（2026-11-20）：成员门收紧为「已提交」——受邀未投递/已撤回名册家非投标人，
      // 唱标公开口径是「全体投标人」，不得旁观解密进度/公聊/在场事件（对照 checkIn 既有闸）
      const supplier = await this.prisma.supplier.findFirst({ where: { userId } });
      if (!supplier) return { error: 'SUPPLIER_PROFILE_NOT_FOUND' };
      const member = await this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierId: supplier.id, submitStatus: '已提交' },
      });
      if (!member) return { error: 'NOT_PROJECT_MEMBER' };
      if (this.closedDuringJoin(client)) return { error: 'SOCKET_CLOSED' };

      (client.data as any).supplierId = supplier.id;
      (client.data as any).supplierName = member.supplierName;
      (client.data as any).projectId = projectId;

      let set = this.supplierSockets.get(supplier.id);
      if (!set) { set = new Set(); this.supplierSockets.set(supplier.id, set); }
      set.add(client.id);
      this.socketProjects.set(client.id, projectId);

      await this.prisma.bidSupplier.update({ where: { id: member.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
      // 登记已由断开回调清掉；已断开的连接不进房
      if (this.closedDuringJoin(client)) return { error: 'SOCKET_CLOSED' };
      client.join(`project:${projectId}`);
      this.broadcastHallPresence(projectId).catch(() => {});
      return { ok: true, supplierId: supplier.id, supplierName: member.supplierName };
    }

    if (role === 'bid_expert') {
      // 指派门控（S1）：仅本项目指派的专家（BidExpert projectId×userId）可进
      // project 房 + 专家聚合进度房（§4.3 供应商不可见）；断连时 socket.io 自动移出其加入的房间。
      // 已拒邀（declined）专家不得旁观项目评标进度；候补/pending 放行（候补可递补、pending 待响应）。
      const assigned = await this.prisma.bidExpert.findFirst({
        where: { projectId, userId, invitationStatus: { not: 'declined' } },
      });
      if (!assigned) return { error: 'NOT_ASSIGNED_EXPERT' };
      // TAB-SYNC-02 P2-1：scoped 平板只能进配对绑定项目的房间（读他项目实时流 = 越权面）
      const pairingPid = (client.data as any).pairingPid as string | undefined;
      if (pairingPid && projectId !== pairingPid) return { error: 'PAIRING_PROJECT_MISMATCH' };
      // T8 审查 Important：join 层配对存活复查——存活校验只在握手期，长连接经 leave→rejoin
      // 可绕回房间（吊销后 12h JWT 内 pid claim 不变）；fail closed（registry 缺失/异常拒绝）
      if (pairingPid) {
        let alive = false;
        try {
          alive = this.pairingRegistry
            ? await this.pairingRegistry.isAlive((client.data as any).pairingJti as string, userId)
            : false;
        } catch { alive = false; }
        if (!alive) return { error: 'PAIRING_REVOKED' };
      }
      if (this.closedDuringJoin(client)) return { error: 'SOCKET_CLOSED' };
      // B1（2026-11-12）：登记专家连接表——组长复议召集等定向投递按 expertId 寻址（镜像 supplier 分支）
      (client.data as any).expertId = assigned.id;
      let expertSet = this.expertSockets.get(assigned.id);
      if (!expertSet) { expertSet = new Set(); this.expertSockets.set(assigned.id, expertSet); }
      expertSet.add(client.id);
      this.socketProjects.set(client.id, projectId);
      client.join(`project:${projectId}`);
      client.join(`experts:${projectId}`);
      // 立即推送当前聚合进度快照（修复：专家进入时看不到专家组签到/进度信息）
      this.broadcastAggregatePresence(projectId).catch(() => {});
      return { ok: true };
    }

    // 显式角色白名单（C1）：host 角色进 project + host 房；
    // mall 等其余角色不进开标实时流（procurement_staff 分支已随角色删除，2026-08-20）。
    if (canJoinHostRoom(role)) {
      // P2-1（2026-09-09 审查）：REST 侧 BidCompanyScopeGuard 的 WS 镜像——内部角色
      // （leader/staff/bid_host）跨公司且未被指派时，不得进入他司项目的实时流（host 房含
      // 监督日志/异常/专家个体进度，project 房含解密进度/唱标公开表）。admin 全量放行；
      // :3007 现场执行权来自指派（含跨公司指派的运营决策）；其余按公司隔离。
      const scope = await this.assertHostProjectScope(client, projectId);
      if (!scope.ok) return { error: scope.error };
      if (this.closedDuringJoin(client)) return { error: 'SOCKET_CLOSED' };
      client.join(`project:${projectId}`);
      client.join(`host:${projectId}`);
      return { ok: true };
    }
    return { error: 'FORBIDDEN' };
  }

  @SubscribeMessage('leave:project')
  handleLeaveProject(client: Socket, projectId: string) {
    // R8：退房同时回收连接表——旧实现只退房不清 supplierSockets/socketProjects，离场后仍计
    // 在线、仍收私聊定向推送。Wave4a-M6：连接表清理一律以 socketProjects 登记为准（非 leave
    // 载荷）——恶意 emit leave('p1') 不得误清/漏清登记于 p2 的 socket。退房：载荷房+登记房去重
    // 后都退；presence 按涉及项目刷新。
    const supplierId: string | undefined = (client.data as any).supplierId;
    const registered: string | undefined = this.socketProjects.get(client.id);
    const requested: string | undefined = projectId || (client.data as any).projectId;
    if (supplierId && registered) {
      const set = this.supplierSockets.get(supplierId);
      if (set) {
        set.delete(client.id);
        if (set.size === 0) this.supplierSockets.delete(supplierId);
      }
    }
    // B1（2026-11-12）：专家连接表回收（以 socketProjects 登记为准，同上口径）
    const leavingExpertId: string | undefined = (client.data as any).expertId;
    if (leavingExpertId && registered) {
      const set = this.expertSockets.get(leavingExpertId);
      if (set) {
        set.delete(client.id);
        if (set.size === 0) this.expertSockets.delete(leavingExpertId);
      }
    }
    this.socketProjects.delete(client.id);
    const pids = new Set<string>();
    if (requested) pids.add(requested);
    if (registered) pids.add(registered);
    for (const pid of pids) {
      client.leave(`project:${pid}`);
      client.leave(`host:${pid}`);
      client.leave(`experts:${pid}`);
      this.broadcastHallPresence(pid).catch(() => {});
    }
  }

  /**
   * P2-1：host 域项目隔离（BidCompanyScopeGuard 的 WS 镜像，join:project host 分支调用）。
   * admin 放行；项目不存在放行（房间无事件可收，后续语义与 REST 一致）；
   * :3007（portal=bid）被指派主持人放行；其余内部角色须本公司项目，否则拒绝入房。
   */
  private async assertHostProjectScope(socket: Socket, projectId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const role = (socket.data as any).role as string;
    const userId = (socket.data as any).userId as string;
    if (role === 'admin') return { ok: true };
    const proj = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { companyId: true, assignedHostUserId: true },
    });
    if (!proj) return { ok: true };
    if (portalFromHandshake(socket) === 'bid' && proj.assignedHostUserId === userId) return { ok: true };
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { companyId: true } });
    if (me?.companyId && proj.companyId === me.companyId) return { ok: true };
    this.logger.warn(`WS join 拒绝（公司隔离）：role=${role} userId=${userId} project=${projectId}`);
    return { ok: false, error: 'COMPANY_SCOPE_FORBIDDEN' };
  }

  // ── Heartbeat ──

  @SubscribeMessage('ping')
  handlePing(client: Socket, ts: number) {
    client.emit('pong', ts);
  }

  // ── Process events (everyone): decrypt / stage / evaluation / clarification ──

  notifyDecryptStatus(projectId: string, supplierId: string, supplierName: string, decryptStatus: DecryptStatusPayload['decryptStatus']) {
    const payload: DecryptStatusPayload = { supplierId, supplierName, decryptStatus, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.DECRYPT_STATUS, payload);
  }

  notifyStageChange(projectId: string, from: string, to: string, actor: string) {
    const payload: StageChangePayload = { projectId, from, to, actor };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.STAGE_CHANGE, payload);
  }

  notifyEvaluationStarted(projectId: string) {
    const payload: EvaluationStartedPayload = { projectId, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.EVALUATION_STARTED, payload);
  }

  /** P2-9（中断审查）：评标时限延长——专家端陈旧「已截止/已锁定」态据此重拉解锁 */
  notifyEvaluationExtended(projectId: string, payload: EvaluationExtendedPayload) {
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.EVALUATION_EXTENDED, payload);
    this.server.to(`host:${projectId}`).emit(BID_EVENT.EVALUATION_EXTENDED, payload);
  }

  /** P2-10（中断审查）：评标室口令轮换——仅里程碑（口令本体绝不出现在载荷），
   *  在场专家刷新后口令门 UI 重现，不再只见 403 toast 须 F5 */
  notifyRoomCodeRotated(projectId: string, payload: RoomCodeRotatedPayload) {
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.ROOM_CODE_ROTATED, payload);
    this.server.to(`host:${projectId}`).emit(BID_EVENT.ROOM_CODE_ROTATED, payload);
  }

  /** P2-11（中断审查）：评审确认重开——专家端陈旧「已确认/已锁定」态据此重拉解锁 */
  notifyScoringReopened(projectId: string, payload: ScoringReopenedPayload) {
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.SCORING_REOPENED, payload);
    this.server.to(`host:${projectId}`).emit(BID_EVENT.SCORING_REOPENED, payload);
  }

  notifySubmissionOpened(projectId: string) {
    const payload: SubmissionOpenedPayload = { projectId, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.SUBMISSION_OPENED, payload);
  }

  notifyOpeningStarted(projectId: string, data: { host: string; supervisor: string | null }) {
    const payload: OpeningStartedPayload = { projectId, host: data.host, supervisor: data.supervisor, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.OPENING_STARTED, payload);
  }

  notifyOpeningCompleted(projectId: string, data: { handoverAt: string; handoverAssetId: string }) {
    const payload: OpeningCompletedPayload = { projectId, handoverAt: data.handoverAt, handoverAssetId: data.handoverAssetId, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.OPENING_COMPLETED, payload);
  }

  /** 唱标记录已录入/更新 → project 房广播，触发全体投标人刷新「唱标记录（全部投标人）」公开表。
   *  唱标信息自 OPENING 阶段起属公开信息（《电子招标投标办法》第30条 /《招标投标法》第36条），
   *  广播 payload 仅金额里程碑 + 名称，不含密封报价原文（评分/报价保密铁律）。
   *  计划约束：2026-08-17-supplier-opening-records-hall（WS/后端广播零改动，勿收口为定向推送）。 */
  notifyOpeningRecordUpdated(projectId: string, data: { supplierId: string; supplierName: string; recordId: string; customFields?: Record<string, string> | null }) {
    const payload: OpeningRecordUpdatedPayload = { projectId, ...data, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.OPENING_RECORD_UPDATED, payload);
  }

  notifyClarificationCreated(projectId: string, data: { id: string; issuer: string; issuerRole: string; supplierName: string; questionPreview: string; type?: 'question' | 'clarification'; supplierId?: string | null }) {
    const payload: ClarificationCreatedPayload = { ...data, timestamp: Date.now() };
    // P1-1（2026-09-09 审查）：评标澄清（type=clarification）法定保密——project 房含全体投标人，
    // 广播 supplierName+questionPreview 会把被询供应商的澄清内容泄露给竞争对手（实施条例第52条）。
    // 与 notifyClarificationReplied（2026-08-28 收口）同拓扑：host+experts 房 + 当事供应商定向；
    // type=question（答疑）为公开信息，维持 project 房广播（缺省按旧口径公开，兼容存量调用方）。
    if (data.type === 'clarification') {
      this.server.to(`host:${projectId}`).emit(BID_EVENT.CLARIFICATION_CREATED, payload);
      this.server.to(`experts:${projectId}`).emit(BID_EVENT.CLARIFICATION_CREATED, payload);
      if (data.supplierId) {
        for (const sid of this.supplierSocketsIn(data.supplierId, projectId)) {
          this.server.to(sid).emit(BID_EVENT.CLARIFICATION_CREATED, payload);
        }
      }
      return;
    }
    this.server.to(`project:${projectId}`).emit(BID_EVENT.CLARIFICATION_CREATED, payload);
  }

  /**
   * 答复事件：仅主持房 + 专家房（终审安全修复 2026-08-28）。
   * project 房含全体投标人（join:project 供应商成员门），而供应商门户 socket 恰在
   * EVALUATING 期间在线（round-quote/opening-hall/chat-panel 三页挂 useBidWebSocket），
   * 原先的 project 房广播会把被寻址供应商的答复文本（≤60 字预览）泄给竞争对手。
   * 供应商端本就不订阅该事件（supplier-portal-next 的 BidWsHandlers 无 onClarificationReplied），
   * 故改投 host/experts 房（与 EXPERT_PRESENCE_AGGREGATE 同拓扑）无功能回归。
   */
  notifyClarificationReplied(projectId: string, data: { id: string; replier: string; replyPreview: string }) {
    const payload: ClarificationRepliedPayload = { ...data, timestamp: Date.now() };
    this.server.to(`host:${projectId}`).emit(BID_EVENT.CLARIFICATION_REPLIED, payload);
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.CLARIFICATION_REPLIED, payload);
  }

  // ── Expert presence: aggregate snapshot to everyone; individual milestone to host only ──

  notifyExpertPresence(projectId: string, data: Omit<ExpertPresencePayload, 'timestamp'>) {
    const payload: ExpertPresencePayload = { ...data, timestamp: Date.now() };
    this.server.to(`host:${projectId}`).emit(BID_EVENT.EXPERT_PRESENCE, payload);
    // EXP-P2-02（2026-09-29 审查修复）：递补/互换转正（role_changed）补发专家房——
    // 候补专家停留的页面据此刷新解锁（此前只发 host 房，被转正者需手动重载才解除候补态）
    if (data.milestone === 'role_changed') {
      this.server.to(`experts:${projectId}`).emit(BID_EVENT.EXPERT_PRESENCE, payload);
    }
    this.broadcastAggregatePresence(projectId).catch(() => {});
  }

  async broadcastAggregatePresence(projectId: string) {
    const experts = await this.prisma.bidExpert.findMany({
      // P1-9（2026-09-21 审查）：与 getProject 聚合同口径——只算正选（候补未递补前非委员会成员）
      // 已婉拒正选不计数（2026-10-27）：与 S1 房间门控同口径，婉拒即退出评审
      where: { projectId, expertRole: '正选', invitationStatus: { not: 'declined' } },
      select: { signedIn: true, avoidanceConfirmed: true, reportConfirmed: true, progress: true },
    });
    const total = experts.length;
    const payload: ExpertPresenceAggregatePayload = {
      projectId, totalExperts: total,
      signedInCount: experts.filter(e => e.signedIn).length,
      avoidanceConfirmedCount: experts.filter(e => e.avoidanceConfirmed).length,
      reportConfirmedCount: experts.filter(e => e.reportConfirmed).length,
      averageProgressPercent: total > 0 ? Math.round(experts.reduce((s, e) => s + (e.progress ?? 0), 0) / total) : 0,
      timestamp: Date.now(),
    };
    // 设计 §4.3：供应商不可见（§4.3）；主持端 + 专家端可见
    this.server.to(`host:${projectId}`).emit(BID_EVENT.EXPERT_PRESENCE_AGGREGATE, payload);
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.EXPERT_PRESENCE_AGGREGATE, payload);
  }

  // ── Bid validity: broadcast to everyone in the project room (experts grey-out the supplier) ──

  notifyBidValidity(projectId: string, data: Omit<BidValidityChangePayload, 'timestamp'>) {
    const payload: BidValidityChangePayload = { ...data, timestamp: Date.now() };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.BID_VALIDITY_CHANGE, payload);
  }

  // ── B2/B3（2026-11-12）：废标复议召集——组长定向（含逐票理由，保密口径：仅组长+host 房）+ 动议发起广播 ──

  /** 过半废标瞬间定向推组长复议召集；host 房同步知情（监督/主持人视图）。 */
  notifyLeadReviewSuggested(projectId: string, leadExpertId: string, data: Omit<LeadReviewSuggestedPayload, 'timestamp'>) {
    const payload: LeadReviewSuggestedPayload = { ...data, timestamp: Date.now() };
    for (const sid of this.expertSocketsIn(leadExpertId, projectId)) {
      this.server.to(sid).emit(BID_EVENT.LEAD_REVIEW_SUGGESTED, payload);
    }
    this.server.to(`host:${projectId}`).emit(BID_EVENT.LEAD_REVIEW_SUGGESTED, payload);
  }

  /** 动议已发起——专家房轻载荷提醒（投票操作在既有待处理事项 UI）。 */
  notifyMotionCreated(projectId: string, data: Omit<MotionCreatedPayload, 'timestamp'>) {
    const payload: MotionCreatedPayload = { ...data, timestamp: Date.now() };
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.MOTION_CREATED, payload);
  }

  // ── Host-only events: supervision log, anomaly ──

  notifySupervisionLog(projectId: string, log: Omit<SupervisionLogPayload, 'time'> & { time?: number }) {
    const payload: SupervisionLogPayload = {
      role: log.role, action: log.action, target: log.target,
      result: log.result, riskFlag: log.riskFlag, time: log.time ?? Date.now(),
    };
    this.server.to(`host:${projectId}`).emit(BID_EVENT.SUPERVISION_LOG, payload);
  }

  notifyAnomaly(projectId: string, data: Omit<AnomalyDetectedPayload, 'timestamp'>) {
    const payload: AnomalyDetectedPayload = { ...data, timestamp: Date.now() };
    this.server.to(`host:${projectId}`).emit(BID_EVENT.ANOMALY_DETECTED, payload);
  }

  // ── 开标大厅（迭代一）：供应商可见事件走 project 房；私聊/定向事件按连接表投递 ──

  /**
   * R8：该供应商在指定项目内的 socket 列表（按 socketProjects 过滤项目）。
   * 旧实现遍历该供应商**全部** socket → 同一供应商跨项目 tab 互收私聊/确认/异议定向事件。
   */
  private supplierSocketsIn(supplierId: string, projectId: string): string[] {
    const ids = this.supplierSockets.get(supplierId);
    if (!ids) return [];
    return [...ids].filter(sid => this.socketProjects.get(sid) === projectId);
  }

  /** B1（2026-11-12）：该专家在指定项目内的 socket 列表（按 socketProjects 过滤，镜像 supplierSocketsIn）。 */
  private expertSocketsIn(expertId: string, projectId: string): string[] {
    const ids = this.expertSockets.get(expertId);
    if (!ids) return [];
    return [...ids].filter(sid => this.socketProjects.get(sid) === projectId);
  }

  /** 大厅消息：PUBLIC → project 房全员；PRIVATE → host 房 + 该供应商自己的连接。 */
  notifyHallMessage(projectId: string, payload: HallMessagePayload) {
    if (payload.roomType === 'PUBLIC') {
      this.server.to(`project:${projectId}`).emit(BID_EVENT.HALL_MESSAGE_NEW, payload);
      return;
    }
    this.server.to(`host:${projectId}`).emit(BID_EVENT.HALL_MESSAGE_NEW, payload);
    if (payload.supplierId) {
      for (const sid of this.supplierSocketsIn(payload.supplierId, projectId)) {
        this.server.to(sid).emit(BID_EVENT.HALL_MESSAGE_NEW, payload);
      }
    }
  }

  notifyHallCheckin(projectId: string, payload: HallCheckinPayload) {
    this.server.to(`project:${projectId}`).emit(BID_EVENT.HALL_CHECKIN, payload);
  }

  notifyExchangeControl(projectId: string, payload: HallExchangeControlPayload) {
    this.server.to(`project:${projectId}`).emit(BID_EVENT.HALL_EXCHANGE_CONTROL, payload);
  }

  /** 在场名单：合并内存连接表与 DB 签到状态，广播 project 房。 */
  async broadcastHallPresence(projectId: string) {
    // Wave4a-M2：在线口径与 getOnlineSupplierIds 一致（按项目过滤 socketProjects）——
    // 旧实现按 supplierSockets 全局 size>0 判定，供应商仅连 p2 时 p1 的在场名单仍列其在线。
    const online = this.getOnlineSupplierIds(projectId);
    const rows = await this.prisma.bidSupplier.findMany({
      where: { projectId },
      select: { supplierId: true, supplierName: true, checkInAt: true },
    });
    const onlineSuppliers = rows
      .filter(r => r.supplierId && online.has(r.supplierId))
      .map(r => ({ supplierId: r.supplierId as string, supplierName: r.supplierName, checkInAt: r.checkInAt?.toISOString() ?? null }));
    const payload: HallPresenceUpdatePayload = {
      projectId, onlineSuppliers, onlineCount: onlineSuppliers.length, timestamp: Date.now(),
    };
    this.server.to(`project:${projectId}`).emit(BID_EVENT.HALL_PRESENCE_UPDATE, payload);
  }

  getOnlineSupplierIds(projectId: string): Set<string> {
    const out = new Set<string>();
    for (const [supplierId, ids] of this.supplierSockets) {
      for (const sid of ids) if (this.socketProjects.get(sid) === projectId) { out.add(supplierId); break; }
    }
    return out;
  }

  // ── 确认/异议：host 房 + 当事供应商连接（设计 §6.3，不广播全 project 房）──

  notifyOpeningConfirmed(projectId: string, supplierId: string, payload: OpeningConfirmedPayload) {
    this.server.to(`host:${projectId}`).emit(BID_EVENT.OPENING_CONFIRMED, payload);
    for (const sid of this.supplierSocketsIn(supplierId, projectId)) {
      this.server.to(sid).emit(BID_EVENT.OPENING_CONFIRMED, payload);
    }
  }

  notifyOpeningDisputed(projectId: string, supplierId: string, payload: OpeningDisputedPayload) {
    this.server.to(`host:${projectId}`).emit(BID_EVENT.OPENING_DISPUTED, payload);
    for (const sid of this.supplierSocketsIn(supplierId, projectId)) {
      this.server.to(sid).emit(BID_EVENT.OPENING_DISPUTED, payload);
    }
  }

  notifyOpeningDisputeResolved(projectId: string, supplierId: string, payload: OpeningDisputeResolvedPayload) {
    this.server.to(`host:${projectId}`).emit(BID_EVENT.OPENING_DISPUTE_RESOLVED, payload);
    for (const sid of this.supplierSocketsIn(supplierId, projectId)) {
      this.server.to(sid).emit(BID_EVENT.OPENING_DISPUTE_RESOLVED, payload);
    }
  }

  // H2: 轮次状态变更广播——project 房间（所有参与者）
  notifyRoundStatusChange(projectId: string, payload: RoundStatusChangePayload) {
    this.server.to(`project:${projectId}`).emit(BID_EVENT.ROUND_STATUS_CHANGE, payload);
  }

  /** 评分提交里程碑：广播到专家房 + 主持房（:3007 现场进度实时化），不含分数值 */
  notifyScoresSubmitted(projectId: string, expertId: string, supplierId: string) {
    const payload: ScoresSubmittedPayload = { projectId, expertId, supplierId, timestamp: Date.now() };
    this.server.to(`experts:${projectId}`).emit(BID_EVENT.SCORES_SUBMITTED, payload);
    this.server.to(`host:${projectId}`).emit(BID_EVENT.SCORES_SUBMITTED, payload);
  }

  /** 草稿保存限流窗口（ms）——类字段便于测试缩短（终审 Fix1） */
  private DRAFT_SAVED_THROTTLE_MS = 3000;

  /** 草稿保存限流：键 `${projectId}:${expertId}` → 窗口起点 + 被压设备集 + 挂起的尾沿发射器 */
  private draftSavedThrottle = new Map<
    string,
    { last: number; timer?: ReturnType<typeof setTimeout>; pendingDevices?: Set<'tablet' | 'desktop'> }
  >();

  /** 草稿保存通知：广播到专家房（仅同项目其他专家），不含草稿内容。
   *  前沿节流 + 尾沿补发（终审 Fix1）：窗口内被压下的保存不再静默丢弃——若无尾沿补发，
   *  突发编辑的【末笔】被吞后，对端（仅凭 DRAFT_SAVED 拉取）永远看不到该笔，桌面可能
   *  漏掉平板最后一次微调就提交。发射时刻锚定窗口起点（last + 窗口），补发后窗口随之
   *  推进——≤1 发射/3s 窗口的节流语义不变；尾沿发射仅在确有被压下保存时存在。
   *  尾沿多设备（fix #2）：客户端按 device 自筛（桌面忽略 device==='desktop'），尾沿若只带
   *  最后被压那笔的设备，同窗双端各存一笔时另一端永远收不到通知（t0 桌面存→前沿发
   *  desktop；t1 平板存被压；t2 桌面存重挂尾沿(desktop)→补发只发 desktop，桌面自筛丢弃，
   *  平板侧始终不知桌面 t2 之外——另一端成通知盲区）。故窗口内累计【被压设备集】，尾沿
   *  对集内每个设备各发一枚——每设备每窗 ≤1 发射的节流语义不变。 */
  notifyDraftSaved(projectId: string, expertId: string, device: 'tablet' | 'desktop') {
    const key = `${projectId}:${expertId}`;
    const now = Date.now();
    const entry = this.draftSavedThrottle.get(key);
    const last = entry?.last ?? 0;
    const emit = (device2: 'tablet' | 'desktop') => {
      const payload: DraftSavedPayload = { projectId, expertId, device: device2, timestamp: Date.now() };
      this.server.to(`experts:${projectId}`).emit(BID_EVENT.DRAFT_SAVED, payload);
    };
    if (now - last < this.DRAFT_SAVED_THROTTLE_MS) {
      // 压下：累计被压设备集、重挂尾沿；delay 仍锚定窗口起点，不随补发顺延
      if (entry?.timer) clearTimeout(entry.timer);
      const pendingDevices = entry?.pendingDevices ?? new Set<'tablet' | 'desktop'>();
      pendingDevices.add(device);
      const timer = setTimeout(
        () => {
          this.draftSavedThrottle.set(key, { last: Date.now() }); // 窗口推进（防补发后紧邻笔连发）
          for (const d of pendingDevices) emit(d); // 被压设备各一枚（同设备连发仍只一枚）
        },
        Math.max(0, last + this.DRAFT_SAVED_THROTTLE_MS - now),
      );
      this.draftSavedThrottle.set(key, { last, timer, pendingDevices });
      return;
    }
    if (entry?.timer) clearTimeout(entry.timer); // 防御：新窗口首笔到达时清残留挂起（时钟边界竞态）
    this.draftSavedThrottle.set(key, { last: now });
    emit(device);
  }
}
