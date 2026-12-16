import { Injectable, Optional, Inject, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BidGateway } from '../bid/bid.gateway';
import { NotificationService } from '../notification/notification.service';
import { bidDocumentLabel, type OpeningHallRoomType, type OpeningHallSenderRole, type HallMessagePayload } from '@water-erp/shared';

export const HOST_ROLES_SET = new Set(['admin', 'bid_host', 'leader', 'staff']);

export interface HallActor {
  userId: string;
  role: string;
  supplierId?: string;   // Supplier.id（supplier 角色必有）
  supplierName?: string;
  /** 请求门户（portalFromRequest；P2-1 host 域闸用——:3007 被指派主持人豁免镜像 WS 口径） */
  portal?: string;
}

@Injectable()
export class OpeningHallService {
  constructor(
    private readonly prisma: PrismaService,
    // 联合类型 `BidGateway | undefined` 会让 TS 发射 Object 作 paramtype，
    // 必须用 @Inject(BidGateway) 固定 token，否则 @Optional 静默注入 undefined。
    @Optional() @Inject(BidGateway) private readonly gateway: BidGateway | undefined,
    private readonly notification: NotificationService,
  ) {}

  private assertHost(actor: HallActor) {
    if (!HOST_ROLES_SET.has(actor.role)) throw new ForbiddenException({ error: '仅主持人可执行此操作', code: 'HOST_ONLY' });
  }

  /** P3-9（2026-11-20）：供应商成员门——须已提交投标的名册家（受邀未投递/已撤回非投标人，
   *  不得读大厅公聊/收未读/发言；对照 WS 入房门与 checkIn 既有「已提交」闸）。 */
  private async assertSupplierMember(actor: HallActor, projectId: string) {
    const member = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId: actor.supplierId, submitStatus: '已提交' },
    });
    if (!member) throw new BadRequestException({ error: '您未参与该项目投标（或投标已撤回）', code: 'NOT_PROJECT_MEMBER' });
    return member;
  }

  /**
   * P2-1（2026-11-20 全链路审查）：host 面项目域闸——REST 镜像 bid.gateway.assertHostProjectScope
   * （WS join:project host 分支同款）。原裸 assertHost 只查角色，跨公司 leader/staff 可读他司
   * 开标现场全部私聊转录（PRIVATE room）、禁言/关闭他司会场、以 HOST 身份发言——同一数据的
   * WS 面有公司隔离而 REST 面裸奔。判定：admin 放行；:3007（portal=bid）被指派主持人放行；
   * 其余内部角色须本公司项目。项目不存在放行（与 WS 口径一致，后续语义自然 404/空）。
   */
  private async assertHostProjectScope(actor: HallActor, projectId: string) {
    this.assertHost(actor);
    if (actor.role === 'admin') return;
    const proj = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { companyId: true, assignedHostUserId: true },
    });
    if (!proj) return;
    if (actor.portal === 'bid' && proj.assignedHostUserId === actor.userId) return;
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { companyId: true } });
    if (me?.companyId && proj.companyId === me.companyId) return;
    throw new ForbiddenException({ error: '该项目归属其他公司，无权访问开标大厅主持人视图', code: 'COMPANY_SCOPE_FORBIDDEN' });
  }

  private async loadGate(projectId: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    return { project, session };
  }

  async sendMessage(actor: HallActor, projectId: string, dto: { roomType: OpeningHallRoomType; supplierId?: string; content: string }) {
    // S4/S5：大厅是纯文本频道（两端转义渲染：Vue `{{ }}` / React `{}`），与异议原因/澄清等口径
    // 一致——原文落库，不复用公告富文本消毒器（旧实现把 `A & B` 存成 `A &amp; B`）。DTO
    // @IsNotEmpty 只挡空串，纯空白在此拒绝；码点安全截断（[...str]）防切 emoji 代理对——超长已由
    // @MaxLength(2000)（UTF-16 码元计）拦截，此处为防御纵深。
    const content = dto.content.trim();
    if (!content) throw new BadRequestException({ error: '消息内容不能为空', code: 'MESSAGE_EMPTY' });
    const clipped = [...content].slice(0, 2000).join('');

    const { project, session } = await this.loadGate(projectId);
    if (project.stage !== 'OPENING') throw new ForbiddenException({ error: '大厅仅在开标阶段开放', code: 'HALL_CLOSED' });
    // 会话未组建即拦截：阶段在 :3005「按时开标」即转 OPENING，早于 :3007 组建开标会话——
    // 此前 session?.exchangeControl ?? 'OPEN' 把无会话视为开放，窗口期内主持人/供应商均可互发
    if (!session) throw new ForbiddenException({ error: '尚未组建开标会话，会场交流暂未开放', code: 'SESSION_NOT_CREATED' });
    const control = session.exchangeControl;
    if (control === 'CLOSED') throw new ForbiddenException({ error: '主持人已关闭互动', code: 'EXCHANGE_CLOSED' });
    const isSupplier = actor.role === 'supplier';
    if (control === 'MUTED' && isSupplier) throw new ForbiddenException({ error: '主持人已开启全员禁言', code: 'EXCHANGE_MUTED' });

    // 授权收口：非供应商角色仅主持人可以 HOST 身份发言（防其他角色冒充主持人留痕）；
    // 供应商须参投本项目（PUBLIC/PRIVATE 均门控，PRIVATE 分支内对主持发送方的目标成员校验保持不变）。
    if (!isSupplier) {
      await this.assertHostProjectScope(actor, projectId); // P2-1：host 面项目域闸（跨公司 403）
    } else {
      await this.assertSupplierMember(actor, projectId); // P3-9：已提交口径
    }

    let supplierId: string | null = null;
    let supplierName: string | null = null;
    if (dto.roomType === 'PRIVATE') {
      if (!dto.supplierId) throw new BadRequestException({ error: '私聊须指定 supplierId', code: 'MISSING_SUPPLIER' });
      if (isSupplier && dto.supplierId !== actor.supplierId) {
        throw new ForbiddenException({ error: '只能在自己的私聊会话发言', code: 'PRIVATE_ROOM_MISMATCH' });
      }
      const member = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId: dto.supplierId } });
      if (!member) throw new BadRequestException({ error: '对方未参与本项目', code: 'NOT_PROJECT_MEMBER' });
      supplierId = dto.supplierId;
      supplierName = member.supplierName;
    }

    const senderRole: OpeningHallSenderRole = isSupplier ? 'SUPPLIER' : 'HOST';
    const senderName = isSupplier ? (actor.supplierName ?? '供应商') : (actor.supplierName ?? actor.userId);
    // 注：OpeningHallMessage 模型无 supplierName 列（供应商名走 BidSupplier 快照，不在消息行冗余）；
    // supplierName 仅用于下方 WS payload。
    const msg = await this.prisma.openingHallMessage.create({
      data: {
        projectId, roomType: dto.roomType, supplierId,
        senderId: actor.userId, senderRole, senderName,
        content: clipped,
      },
    });

    const payload: HallMessagePayload = {
      id: msg.id, projectId, roomType: msg.roomType,
      supplierId: msg.supplierId, supplierName,
      senderId: msg.senderId, senderRole: msg.senderRole, senderName: msg.senderName,
      content: msg.content, createdAt: msg.createdAt.toISOString(), timestamp: Date.now(),
    };
    this.gateway?.notifyHallMessage(projectId, payload);

    // 主持人私聊回复且供应商离线 → 站内信兜底
    if (dto.roomType === 'PRIVATE' && !isSupplier && supplierId) {
      const online = this.gateway?.getOnlineSupplierIds(projectId) ?? new Set<string>();
      if (!online.has(supplierId)) {
        const supplierUser = await this.prisma.supplier.findFirst({ where: { id: supplierId }, select: { userId: true, name: true } });
        if (supplierUser?.userId) {
          await this.notification.create({
            userId: supplierUser.userId, type: 'HALL_MESSAGE',
            title: '开标大厅：主持人回复', content: msg.content.slice(0, 100),
            link: `/my-bids/${projectId}/opening-hall`,
          }).catch(() => {});
        }
      }
    }
    return msg;
  }

  async listMessages(actor: HallActor, projectId: string, q: { roomType: OpeningHallRoomType; supplierId?: string; cursor?: string; limit?: number }) {
    if (actor.role !== 'supplier') await this.assertHostProjectScope(actor, projectId); // P2-1 域闸 + 仅主持人可读大厅消息（含私聊转录）
    else await this.assertSupplierMember(actor, projectId); // P3-9：未投递/已撤回名册家不得读公聊
    // S6：limit 健壮化——NaN/非有限值（limit=abc / Infinity）回落默认 50，再夹取 [1,100]
    const limit = Number.isFinite(q.limit) ? Math.min(Math.max(Math.trunc(q.limit as number), 1), 100) : 50;
    // S6：cursor 先校验再进 Prisma——非法值 400（旧实现让 Invalid Date 进 SQL → 500）。
    // 复合游标格式 `<createdAt-ISO>|<id>`；无 `|` 的旧格式游标按纯时间处理（cursorId='' →
    // `id < ''` 恒不命中，退化到 createdAt lt 分支，向后兼容）。
    let cursorTime: Date | undefined;
    let cursorId = '';
    if (q.cursor) {
      const sep = q.cursor.indexOf('|');
      const iso = sep < 0 ? q.cursor : q.cursor.slice(0, sep);
      cursorId = sep < 0 ? '' : q.cursor.slice(sep + 1);
      const t = new Date(iso);
      if (isNaN(t.getTime())) throw new BadRequestException({ error: 'cursor 非法', code: 'INVALID_CURSOR' });
      cursorTime = t;
    }
    if (q.roomType === 'PRIVATE') {
      if (actor.role === 'supplier' && q.supplierId !== actor.supplierId) {
        throw new ForbiddenException({ error: '只能查看自己的私聊', code: 'PRIVATE_ROOM_MISMATCH' });
      }
      if (!q.supplierId) throw new BadRequestException({ error: '私聊查询须指定 supplierId', code: 'MISSING_SUPPLIER' });
    }
    const items = await this.prisma.openingHallMessage.findMany({
      where: {
        projectId, roomType: q.roomType,
        ...(q.roomType === 'PRIVATE' ? { supplierId: q.supplierId } : {}),
        // S6：(createdAt, id) 复合游标翻页——同毫秒多条消息不再被 `createdAt < t` 跳过
        ...(cursorTime ? { OR: [
          { createdAt: { lt: cursorTime } },
          { createdAt: { equals: cursorTime }, id: { lt: cursorId } },
        ] } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page[page.length - 1];
    return { items: page.reverse(), nextCursor: hasMore ? `${last.createdAt.toISOString()}|${last.id}` : null };
  }

  private roomKeyFor(roomType: OpeningHallRoomType, supplierId?: string) {
    return roomType === 'PUBLIC' ? 'public' : `supplier:${supplierId}`;
  }

  async unreadCounts(actor: HallActor, projectId: string) {
    if (actor.role !== 'supplier') await this.assertHostProjectScope(actor, projectId); // P2-1 域闸 + 仅主持人可读未读分布
    else await this.assertSupplierMember(actor, projectId); // P3-9：供应商成员门
    const countSince = async (roomKey: string, where: any) => {
      const cursor = await this.prisma.openingHallReadCursor.findUnique({
        where: { projectId_userId_roomKey: { projectId, userId: actor.userId, roomKey } },
      });
      return this.prisma.openingHallMessage.count({
        where: { ...where, ...(cursor ? { createdAt: { gt: cursor.lastReadAt } } : {}) },
      });
    };
    const publicUnread = await countSince('public', { projectId, roomType: 'PUBLIC' });
    if (actor.role === 'supplier') {
      const privateUnread = await countSince(`supplier:${actor.supplierId}`, { projectId, roomType: 'PRIVATE', supplierId: actor.supplierId });
      return { public: publicUnread, private: privateUnread, sessions: [] as any[] };
    }
    // 主持端：按供应商分组统计私聊未读
    const members = await this.prisma.bidSupplier.findMany({
      where: { projectId, supplierId: { not: null } },
      select: { supplierId: true, supplierName: true, checkInAt: true },
    });
    const sessions: Array<{ supplierId: string; supplierName: string; checkInAt: Date | null; unread: number }> = [];
    for (const m of members) {
      if (!m.supplierId) continue;
      const n = await countSince(`supplier:${m.supplierId}`, { projectId, roomType: 'PRIVATE', supplierId: m.supplierId });
      sessions.push({ supplierId: m.supplierId, supplierName: m.supplierName, checkInAt: m.checkInAt, unread: n });
    }
    return { public: publicUnread, private: sessions.reduce((s, x) => s + x.unread, 0), sessions };
  }

  async markRead(actor: HallActor, projectId: string, roomKey: string, lastMessageId?: string) {
    // S7 归属门：项目必须存在；roomKey 只能落在自己的会话上（防游标表无界增长/写 dangling 项目）
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (actor.role === 'supplier') {
      if (roomKey !== 'public' && roomKey !== `supplier:${actor.supplierId}`) {
        throw new ForbiddenException({ error: '无权操作该会话', code: 'ROOM_KEY_FORBIDDEN' });
      }
    } else if (HOST_ROLES_SET.has(actor.role)) {
      await this.assertHostProjectScope(actor, projectId); // P2-1 域闸（host 写已读游标同属 host 面）
      if (roomKey !== 'public') {
        const target = roomKey.slice('supplier:'.length);
        const member = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId: target } });
        if (!member) throw new BadRequestException({ error: '会话对象未参与该项目', code: 'NOT_PROJECT_MEMBER' });
      }
    } else {
      this.assertHost(actor); // → 403 HOST_ONLY
    }
    // R5：游标定在客户端上报的"已读末条"消息上——"拉历史→markRead"窗口内到达的消息不再被
    // 服务端 now() 误判已读。id 必须命中本项目本会话（防跨项目/跨会话乱报他人消息的 createdAt）；
    // 未上报（旧前端兼容）或未命中 → 回退 now()。
    let lastReadAt = new Date();
    if (lastMessageId) {
      const isPrivate = roomKey.startsWith('supplier:');
      const msg = await this.prisma.openingHallMessage.findFirst({
        where: {
          id: lastMessageId, projectId,
          roomType: isPrivate ? 'PRIVATE' : 'PUBLIC',
          ...(isPrivate ? { supplierId: roomKey.slice('supplier:'.length) } : {}),
        },
      });
      if (msg) lastReadAt = msg.createdAt;
    }
    // Wave4a-M3：游标单调——上报更旧的"已读末条"不得使游标倒退（防假未读/角标虚高）
    const existing = await this.prisma.openingHallReadCursor.findUnique({
      where: { projectId_userId_roomKey: { projectId, userId: actor.userId, roomKey } },
    });
    if (existing && existing.lastReadAt > lastReadAt) lastReadAt = existing.lastReadAt;
    return this.prisma.openingHallReadCursor.upsert({
      where: { projectId_userId_roomKey: { projectId, userId: actor.userId, roomKey } },
      create: { projectId, userId: actor.userId, roomKey, lastReadAt },
      update: { lastReadAt },
    });
  }

  async checkIn(actor: HallActor, projectId: string, meta: { ip?: string; ua?: string }) {
    if (actor.role !== 'supplier' || !actor.supplierId) throw new ForbiddenException({ error: '仅供应商可签到', code: 'SUPPLIER_ONLY' });
    const { project } = await this.loadGate(projectId);
    if (project.stage !== 'OPENING') throw new ForbiddenException({ error: '大厅仅在开标阶段开放', code: 'HALL_CLOSED' });
    const member = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId: actor.supplierId } });
    if (!member) throw new BadRequestException({ error: '您未参与该项目投标', code: 'NOT_PROJECT_MEMBER' });
    // A-106：签到前置——须已成功递交（受邀未投递/已撤回者不得签到；递交事实与解密结果解耦）
    if (member.submitStatus !== '已提交') {
      throw new BadRequestException({
        error: `签到前须成功投递${bidDocumentLabel(project.procurementMethod)}（当前状态：${member.submitStatus ?? '未投递'}）`,
        code: 'CHECKIN_SUBMIT_REQUIRED',
      });
    }
    if (member.checkInAt) return { checkInAt: member.checkInAt, already: true };

    // R6：原子抢占——updateMany({ where: { id, checkInAt: null } }) 仅首签命中一行；
    // 签到写入与监督日志同一事务，杜绝旧实现事务外两步的两个缺口：
    // ① 并发双签到都读到 checkInAt=null → 重复监督日志；
    // ② update 成功而 log.create 失败 → 重试命中 already → 监督日志永久丢失（存证缺口）。
    const now = new Date();
    const affected = await this.prisma.$transaction(async (tx) => {
      const res = await tx.bidSupplier.updateMany({
        where: { id: member.id, checkInAt: null },
        data: { checkInAt: now, checkInMeta: JSON.stringify(meta) },
      });
      if (res.count === 0) return 0;
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: now, role: '供应商', target: member.supplierName,
          action: '在线签到', result: '供应商进入开标大厅并签到', riskFlag: '无',
        },
      });
      return res.count;
    });
    if (affected === 0) {
      // 并发第二签到：回读首签时间，幂等返回（不再写日志/广播）
      const fresh = await this.prisma.bidSupplier.findUnique({ where: { id: member.id }, select: { checkInAt: true } });
      return { checkInAt: fresh?.checkInAt ?? now, already: true };
    }
    this.gateway?.notifyHallCheckin(projectId, {
      projectId, supplierId: actor.supplierId, supplierName: member.supplierName,
      checkInAt: now.toISOString(), timestamp: Date.now(),
    });
    this.gateway?.broadcastHallPresence(projectId)?.catch(() => {});
    // 签到完成 → 开标临近待办消音（fire-and-forget：任何失败不阻塞签到主流程）
    try {
      if (actor.supplierId) {
        const sup = await this.prisma.supplier?.findUnique({ where: { id: actor.supplierId }, select: { userId: true } }).catch(() => null);
        if (sup?.userId) {
          await this.notification?.resolveActionableForUser?.(sup.userId, 'BID_OPENING_SOON', `/my-bids/${projectId}/opening-hall`);
        }
      }
    } catch { /* 消音失败不影响签到 */ }
    return { checkInAt: now, already: false };
  }

  async presence(projectId: string, actor: HallActor) {
    if (actor.role !== 'supplier') await this.assertHostProjectScope(actor, projectId); // P2-1 域闸 + 仅主持人可查完整在场名单
    const online = this.gateway?.getOnlineSupplierIds(projectId) ?? new Set<string>();
    const rows = await this.prisma.bidSupplier.findMany({
      where: { projectId, supplierId: { not: null } },
      select: { supplierId: true, supplierName: true, checkInAt: true, lastSeenAt: true },
    });
    const list = rows.map(r => ({
      supplierId: r.supplierId as string, supplierName: r.supplierName,
      checkInAt: r.checkInAt, online: online.has(r.supplierId as string),
    }));
    if (actor.role === 'supplier') {
      // B4-1（2026-09-30）：下发本人签到时间——此前只回 onlineCount，供应商刷新/重进大厅后
      // 「已签到」徽标丢失、签到按钮重现（签到状态实际持久在 BidSupplier.checkInAt）
      const mine = actor.supplierId ? list.find(x => x.supplierId === actor.supplierId) : undefined;
      return { onlineCount: list.filter(x => x.online).length, myCheckInAt: mine?.checkInAt ?? null };
    }
    return { suppliers: list, onlineCount: list.filter(x => x.online).length };
  }

  async setExchangeControl(projectId: string, control: 'OPEN' | 'MUTED' | 'CLOSED', byName: string, actorUserId: string, actor?: HallActor) {
    // P2-1：host 面项目域闸（禁言/关闭会场是对他司会场的实质干预，不得跨公司）
    if (actor) await this.assertHostProjectScope(actor, projectId);
    // 无会话时 update where 命不中会 P2025 → 500；统一 409 引导先组建会话（与 sendMessage 同族闸）
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) throw new ConflictException({ error: '尚未组建开标会话，无法切换交流控制', code: 'SESSION_NOT_CREATED' });
    await this.prisma.bidOpeningSession.update({ where: { projectId }, data: { exchangeControl: control } });
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '开标主持人', target: '开标大厅',
        action: '切换交流控制', result: control, riskFlag: '无',
      },
    });
    this.gateway?.notifyExchangeControl(projectId, { projectId, control, by: byName, timestamp: Date.now() });
    // 控制变更留痕进聊天流：SYSTEM 消息落 PUBLIC 房 → 双端气泡层居中提示条，
    // 持久化（重载后 listMessages 仍返回）、私聊视图由前端归并 publicMsgs 的 SYSTEM 行。
    const controlText =
      control === 'MUTED' ? '主持人已开启全员禁言'
      : control === 'CLOSED' ? '主持人已关闭聊天大厅'
      : '主持人已恢复自由发言';
    const sys = await this.prisma.openingHallMessage.create({
      data: {
        projectId, roomType: 'PUBLIC', supplierId: null,
        senderId: actorUserId, senderRole: 'SYSTEM', senderName: '系统',
        content: controlText,
      },
    });
    const sysPayload: HallMessagePayload = {
      id: sys.id, projectId, roomType: sys.roomType,
      supplierId: sys.supplierId, supplierName: null,
      senderId: sys.senderId, senderRole: sys.senderRole, senderName: sys.senderName,
      content: sys.content, createdAt: sys.createdAt.toISOString(), timestamp: Date.now(),
    };
    this.gateway?.notifyHallMessage(projectId, sysPayload);
    return { exchangeControl: control };
  }
}
