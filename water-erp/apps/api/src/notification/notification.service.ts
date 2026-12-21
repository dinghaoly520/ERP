import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { BID_PORTAL_NOTIFICATION_TYPES, NOTIFICATION_REGISTRY, NOTIFICATION_REGISTRY_MAP } from '@water-erp/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CreateNotificationDto } from './dto/create-notification.dto';
import { NotificationGateway, type NotificationPushPayload } from './notification.gateway';
import { EmailChannel } from './channels/email.channel';
import { SmsChannel } from './channels/sms.channel';
import { PhoneChannel } from './channels/phone.channel';
import { openPii } from '../common/crypto/sm-field-crypto';
import { shouldDispatch } from './channels/notification-channel.interface';
import { sweepStaleActionableNotifications } from './stale-sweep';

/** 可操作（待办类）类型集合——五段状态视图的 todo/done 判定依据（注册表派生） */
const ACTIONABLE_TYPES = NOTIFICATION_REGISTRY.filter(s => s.actionable).map(s => s.code);
const READONLY_TYPES = NOTIFICATION_REGISTRY.filter(s => !s.actionable).map(s => s.code);
/** 群发复核型待办集合（注册表派生）：办结语义=整组消解（同 type+link+content 的群发副本） */
const SHARED_RESOLVE_TYPES = NOTIFICATION_REGISTRY.filter(s => s.sharedResolve).map(s => s.code);

/** :3007 门户视野（2026-11-23 用户裁定）：开评标管理端只看 bid 域通知，其余门户不过滤。 */
function bidPortalScope(portal?: string): string[] | null {
  return portal === 'bid' ? BID_PORTAL_NOTIFICATION_TYPES : null;
}

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);
  /** 未知类型告警去重（每类型每进程一条，防刷屏） */
  private readonly warnedTypes = new Set<string>();

  /** 注册表校验：未登记类型 warn（2026-09-26 规范化）——不阻断投递，仅暴露漂移。 */
  private assertRegisteredType(type: string) {
    if (!NOTIFICATION_REGISTRY_MAP[type] && !this.warnedTypes.has(type)) {
      this.warnedTypes.add(type);
      this.logger.warn(`未登记的通知类型「${type}」——请补录 packages/shared/src/notification-registry.ts（继续投递）`);
    }
  }

  constructor(
    private prisma: PrismaService,
    private emailChannel: EmailChannel,
    private smsChannel: SmsChannel,
    private phoneChannel: PhoneChannel,
    // 站内信创建后 WS 即时推送（2026-09-22）；@Optional 防 e2e 测试环境无 gateway 时崩溃
    @Optional() private readonly gateway?: NotificationGateway,
  ) {}

  /** WS 实时推送：目标账号所有在线门户页面右下角弹窗（无 gateway/未连接时静默跳过）。 */
  private pushRealtime(userId: string, n: { id: string; type: string; title: string; content: string; link?: string | null; createdAt: Date | string }) {
    try {
      this.gateway?.pushToUser(userId, {
        id: n.id, type: n.type, title: n.title, content: n.content, link: n.link ?? null,
        createdAt: (n.createdAt instanceof Date ? n.createdAt : new Date(n.createdAt)).toISOString(),
      } satisfies NotificationPushPayload);
    } catch { /* 推送失败不影响通知落库 */ }
  }

  /** 写一条投递日志（Track A：多渠道投递可观测性）。失败不阻断主流程。 */
  private async logDelivery(
    userId: string,
    notificationId: string | null,
    channel: string,
    r: { status: string; error?: string; providerRef?: string; phoneMasked?: string },
  ) {
    await this.prisma.notificationDeliveryLog.create({
      data: {
        userId, notificationId, channel, status: r.status, error: r.error ?? null,
        // 短信对账字段（2026-11-10）：taskId + 掩码手机号随投递结果落库
        providerRef: r.providerRef ?? null,
        phoneMasked: r.phoneMasked ?? null,
      },
    }).catch(() => {});
  }

  /** 解析用户全部可用手机号（排序去重供各渠道取主联系人）：
   *  专家=ExpertProfile.phone 单值；供应商=全部联系人电话（密文拆封，去重，主联系人排序在前）。
   *  短信渠道只取首位（主联系人单条，2026-11-16 裁定）；email/电话渠道同取首位。
   *  无联系人 → 空数组（短信不投递，仅站内）。 */
  private async resolvePhones(userId: string): Promise<string[]> {
    const [profile, supplier] = await Promise.all([
      this.prisma.expertProfile.findUnique({ where: { userId }, select: { phone: true } }).catch(() => null),
      this.prisma.supplier.findUnique({
        where: { userId },
        select: { contacts: { orderBy: { isPrimary: 'desc' }, select: { phone: true } } },
      }).catch(() => null),
    ]);
    const raw = profile?.phone ? [profile.phone] : (supplier?.contacts ?? []).map(c => c.phone);
    const out: string[] = [];
    for (const p of raw) {
      const v = openPii(p);
      if (v && !out.includes(v)) out.push(v);
    }
    return out;
  }

  /** 站内信创建后，按用户联系方式异步分发到 Email/Phone（失败不阻断主流程；短信已移除——2026-11-05 裁定，见 dispatchExternal 注释）。 */
  private async dispatchExternal(userId: string, notificationId: string, payload: { type: string; title: string; content: string; link?: string | null }) {
    // 2026-11-05 用户裁定：站内通知不再隐式外发短信——此前 create()/sendToRole() 产生的任何通知，
    // 只要收件人有手机号就全联系人各发一条（资格预审结果/回执代变更/密码审批/公告广播等全在内），
    // 条数消耗失控。短信仅保留显式渠道（sendToUser 且 channels 含 sms：邀请/抽取/开标决策/催促）与验证码轨。
    // email/电话渠道仍用主联系人（phones[0]）。
    const [user, phones] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null),
      this.resolvePhones(userId),
    ]);
    const contact = {
      email: openPii(user?.email ?? null), // 密文列拆封（内部链路，非人视不入揭示审计）
      phone: phones[0] ?? null,
    };
    const tasks: Promise<unknown>[] = [];
    if (shouldDispatch('email', contact)) {
      tasks.push(
        this.emailChannel.send({ userId, ...contact, ...payload })
          .then(r => this.logDelivery(userId, notificationId, 'email', r)),
      );
    }
    if (shouldDispatch('phone', contact)) {
      tasks.push(
        this.phoneChannel.send({ userId, ...contact, ...payload })
          .then(r => this.logDelivery(userId, notificationId, 'phone', r)),
      );
    }
    await Promise.allSettled(tasks);
  }

  /** 指定渠道向单个用户发送通知 + 投递。短信=email/电话=主联系人（resolvePhones 首位，2026-11-16 裁定）。 */
  async sendToUser(
    userId: string,
    channels: string[],
    payload: { type: string; title: string; content: string; link?: string | null },
  ): Promise<{ userId: string; results: Record<string, string> }> {
    this.assertRegisteredType(payload.type);
    // 2026-11-16 用户裁定（推翻 2026-10-27 全联系人口径）：短信收窄为主联系人单条（phones[0]）；
    // email/电话渠道同用主联系人。号码去重由 resolvePhones 保证——每号恒只一条。
    const [user, phones] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null),
      this.resolvePhones(userId),
    ]);
    const contact = {
      email: openPii(user?.email ?? null), // 密文列拆封（内部链路，非人视不入揭示审计）
      phone: phones[0] ?? null, // 主联系人优先（resolvePhones 已按 isPrimary 排序）
    };

    // 站内信
    let notificationId: string | null = null;
    if (channels.includes('in_app')) {
      const n = await this.prisma.notification.create({
        data: { userId, type: payload.type, title: payload.title, content: payload.content, link: payload.link },
      });
      notificationId = n.id;
      this.pushRealtime(userId, n);
      await this.logDelivery(userId, notificationId, 'in_app', { status: 'sent' });
    }

    const results: Record<string, string> = {};
    const tasks: Promise<void>[] = [];

    if (channels.includes('email') && shouldDispatch('email', contact)) {
      tasks.push(
        this.emailChannel.send({ userId, ...contact, ...payload }).then(r => {
          results.email = r.status;
          return this.logDelivery(userId, notificationId, 'email', r);
        }),
      );
    }
    if (channels.includes('sms')) {
      if (phones.length === 0) {
        // 无联系人手机号：仅站内，留痕一条 skipped（2026-10-27 用户口径）
        results.sms = 'skipped';
        tasks.push(
          this.logDelivery(userId, notificationId, 'sms', { status: 'skipped', error: '无联系人手机号' }),
        );
      } else {
        // 主联系人单条（2026-11-16 用户裁定「每一个号码只发送一次，收窄为主联系人」）：
        // resolvePhones 首位即主联系人（isPrimary 排序+去重）——此前逐联系人各发一条，
        // 多联系人供应商一次入库审批即 2-N 条（11-10/11-12 测试计费 20 条实录）。
        tasks.push(
          this.smsChannel.send({ userId, phone: phones[0], email: contact.email, ...payload }).then(r => {
            results.sms = r.status;
            return this.logDelivery(userId, notificationId, 'sms', r);
          }),
        );
      }
    }
    if (channels.includes('phone') && shouldDispatch('phone', contact)) {
      tasks.push(
        this.phoneChannel.send({ userId, ...contact, ...payload }).then(r => {
          results.phone = r.status;
          return this.logDelivery(userId, notificationId, 'phone', r);
        }),
      );
    }

    await Promise.allSettled(tasks);
    if (channels.includes('in_app')) results.in_app = 'sent';
    return { userId, results };
  }

  async create(dto: CreateNotificationDto) {
    this.assertRegisteredType(dto.type);
    const n = await this.prisma.notification.create({
      data: {
        userId: dto.userId,
        type: dto.type,
        title: dto.title,
        content: dto.content,
        link: dto.link,
      },
    });
    // 站内信视为已投递；记录 in_app 投递日志后异步分发外部渠道
    await this.logDelivery(dto.userId, n.id, 'in_app', { status: 'sent' });
    this.pushRealtime(dto.userId, n);
    void this.dispatchExternal(dto.userId, n.id, { type: dto.type, title: dto.title, content: dto.content, link: dto.link });
    return n;
  }

  async sendToRole(role: string, dto: Omit<CreateNotificationDto, 'userId'>) {
    this.assertRegisteredType(dto.type);
    const users = await this.prisma.user.findMany({
      where: { role, isActive: true },
      select: { id: true },
    });

    // 为每个用户创建通知
    const notifications = await Promise.all(
      users.map(user =>
        this.prisma.notification.create({
          data: {
            userId: user.id,
            type: dto.type,
            title: dto.title,
            content: dto.content,
            link: dto.link,
          },
        }),
      ),
    );

    // 多渠道异步分发（失败不阻断）；每条站内信先记 in_app 投递日志
    for (const n of notifications) this.pushRealtime(n.userId, n);
    void Promise.allSettled(
      notifications.map(n =>
        (async () => {
          await this.logDelivery(n.userId, n.id, 'in_app', { status: 'sent' });
          await this.dispatchExternal(n.userId, n.id, { type: dto.type, title: dto.title, content: dto.content, link: dto.link });
        })(),
      ),
    );

    return notifications;
  }

  /**
   * 只建站内信、不走外部渠道分发（2026-12-18 用户裁定「备份失败告警：只做站内通知」；每日备份的告警用，
   * 产生点在 scheduler/backup-status-monitor.service.ts）。
   * 与 sendToRole 的区别：不查联系方式，邮件、短信、电话一律不碰——生产配没配邮件服务，都只有站内这一条。
   */
  async sendInAppToRole(role: string, dto: Omit<CreateNotificationDto, 'userId'>) {
    this.assertRegisteredType(dto.type);
    const users = await this.prisma.user.findMany({
      where: { role, isActive: true },
      select: { id: true },
    });
    const notifications = await Promise.all(
      users.map(user =>
        this.prisma.notification.create({
          data: {
            userId: user.id,
            type: dto.type,
            title: dto.title,
            content: dto.content,
            link: dto.link,
          },
        }),
      ),
    );
    for (const n of notifications) {
      this.pushRealtime(n.userId, n);
      await this.logDelivery(n.userId, n.id, 'in_app', { status: 'sent' });
    }
    return notifications;
  }

  async list(
    userId: string,
    page: number = 1,
    pageSize: number = 20,
    tab: 'all' | 'todo' | 'done' | 'toread' | 'read' = 'all',
    types: string[] = [],
    countTypes: string[] = [],
    portal?: string,
  ) {
    const skip = (page - 1) * pageSize;

    // :3007 门户视野：类型集合先按门户收窄，tab/types 筛选在收窄集上叠加
    const portalTypes = bidPortalScope(portal);
    const scopedActionable = portalTypes ? ACTIONABLE_TYPES.filter(t => portalTypes.includes(t)) : ACTIONABLE_TYPES;
    const scopedReadonly = portalTypes ? READONLY_TYPES.filter(t => portalTypes.includes(t)) : READONLY_TYPES;
    const kpiScope = portalTypes ? { type: { in: portalTypes } } : {};

    const where: any = { userId };
    // 五段状态（2026-09-26）：待办/已办=可操作类型（resolvedAt 分界，已读兜底归已办）；
    // 待阅/已阅=知会类型（isRead 分界）。tab=all 不过滤。
    if (tab === 'todo') {
      where.type = { in: scopedActionable };
      where.resolvedAt = null;
      where.isRead = false;
    } else if (tab === 'done') {
      where.type = { in: scopedActionable };
      where.OR = [{ resolvedAt: { not: null } }, { isRead: true }];
    } else if (tab === 'toread') {
      where.type = { in: scopedReadonly };
      where.isRead = false;
    } else if (tab === 'read') {
      where.type = { in: scopedReadonly };
      where.isRead = true;
    }
    if (types.length > 0) {
      where.type = { in: portalTypes ? types.filter(t => portalTypes.includes(t)) : types };
    } else if (portalTypes && !where.type) {
      where.type = { in: portalTypes };
    }

    // 类型计数基底：与列表同 tab，但不受单类型筛选影响——
    // 使筛选条的类型 chip 在选中任意一个后保持稳定（不随过滤结果消失）
    const countWhere: any = { userId };
    if (tab === 'todo') {
      countWhere.type = { in: scopedActionable };
      countWhere.resolvedAt = null;
      countWhere.isRead = false;
    }
    if (countTypes.length > 0) {
      countWhere.type = { in: portalTypes ? countTypes.filter(t => portalTypes.includes(t)) : countTypes };
    } else if (portalTypes && !countWhere.type) {
      countWhere.type = { in: portalTypes };
    }

    const [total, items, unreadCount, todoCount, typeGroups, segAll, segTodo, segDone, segToread, segRead] = await Promise.all([
      this.prisma.notification.count({ where }),
      this.prisma.notification.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
      }),
      // KPI 元信息：服务端口径，前端不再用当前页 items 估算
      this.prisma.notification.count({ where: { userId, isRead: false, ...kpiScope } }),
      this.prisma.notification.count({ where: { userId, isRead: false, resolvedAt: null, ...kpiScope } }),
      this.prisma.notification.groupBy({
        by: ['type'],
        where: countWhere,
        _count: { type: true },
      }),
      // 五段计数（2026-09-27）：分段按钮红色/灰色数量角标数据源
      this.prisma.notification.count({ where: { userId, ...kpiScope } }),
      this.prisma.notification.count({ where: { userId, type: { in: scopedActionable }, resolvedAt: null, isRead: false } }),
      this.prisma.notification.count({ where: { userId, type: { in: scopedActionable }, OR: [{ resolvedAt: { not: null } }, { isRead: true }] } }),
      this.prisma.notification.count({ where: { userId, type: { in: scopedReadonly }, isRead: false } }),
      this.prisma.notification.count({ where: { userId, type: { in: scopedReadonly }, isRead: true } }),
    ]);

    const typeCounts = typeGroups
      .map((g) => ({ type: g.type, count: g._count.type }))
      .sort((a, b) => b.count - a.count);

    const segmentCounts = { all: segAll, todo: segTodo, done: segDone, toread: segToread, read: segRead };

    return { total, page, pageSize, items, unreadCount, todoCount, typeCounts, segmentCounts };
  }

  /** 将某 type+link 对应的未 resolve 通知标记为已处理（待办清零）。 */
  async resolveActionable(type: string, link: string) {
    return this.prisma.notification.updateMany({
      where: { type, link, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });
  }

  /** 仅完成某个用户的某个精确业务待办，避免同类型通知被批量误处理。 */
  async resolveActionableForUser(userId: string, type: string, link: string) {
    return this.prisma.notification.updateMany({
      where: { userId, type, link, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });
  }

  /**
   * 按类型办结全部没办结的通知，不看链接（2026-12-18，备份告警恢复时用——告警不带链接）。
   * 带 `createdBefore` 时只办结这之前建的：报新的告警时先发、再办结旧的，发送失败旧的还在。
   */
  async resolveAllOfType(type: string, createdBefore?: Date) {
    return this.prisma.notification.updateMany({
      where: { type, resolvedAt: null, ...(createdBefore ? { createdAt: { lt: createdBefore } } : {}) },
      data: { resolvedAt: new Date() },
    });
  }

  /** 这个类型没办结的条数（备份告警恢复时先数一下，没有就不去写库）。 */
  async countOpenOfType(type: string) {
    return this.prisma.notification.count({ where: { type, resolvedAt: null } });
  }

  /**
   * 按业务实体归属公司发送站内信（2026-11-02 跨公司错发系统修复）：
   * 发该公司的指定角色；实体无归属/该公司无人 → 兜底平台 admin（不跨公司扩散）。
   * 业务实体有公司归属的通知一律走此入口，禁用 sendToRole 全平台广播
   * （专家/供应商连拒预警、归档提醒、评标超时等同族错发实录见各调用点注释）。
   */
  async sendToCompanyRoles(
    companyId: string | null | undefined,
    roles: Array<'leader' | 'staff'>,
    payload: { type: string; title: string; content: string; link?: string | null },
  ): Promise<{ sent: number; fallbackAdmin: boolean; userIds: string[] }> {
    let userIds: string[] = [];
    if (companyId) {
      const users = await this.prisma.user.findMany({
        where: { role: { in: roles }, isActive: true, companyId },
        select: { id: true },
      });
      userIds = users.map((u) => u.id);
    }
    let fallbackAdmin = false;
    if (userIds.length === 0) {
      fallbackAdmin = true;
      const admins = await this.prisma.user.findMany({
        where: { role: 'admin', isActive: true },
        select: { id: true },
      });
      userIds = admins.map((u) => u.id);
    }
    await Promise.allSettled(userIds.map((id) => this.sendToUser(id, ['in_app'], payload)));
    // userIds（2026-11-12）：实际收件人 id 集——调用方的「取代旧批」按收件人圈旧通知，
    // 避免全库清吞掉他司仍挂着的待办（专家退库批报实录）。
    return { sent: userIds.length, fallbackAdmin, userIds };
  }

  /**
   * 仅消解 content 含指定供应商名的广播型待办（2026-11-02 评审 P2）：
   * 变更审批通知按供应商名精确归因——甲办结只清甲的待办，并行在审的乙不受牵连
   * （与 stale-sweep 按 content 名单放行同口径；supplierName 缺失时不动，宁留勿杀）。
   */
  async resolveActionableBySupplierName(type: string, link: string, supplierName: string | null | undefined) {
    const name = supplierName?.trim();
    if (!name) return { count: 0 };
    return this.prisma.notification.updateMany({
      where: { type, link, resolvedAt: null, content: { contains: name } },
      data: { resolvedAt: new Date() },
    });
  }

  /** 幽灵待办对账消解（见 stale-sweep.ts 头注）——Scheduler 每日 / seed 装载后调用。 */
  async sweepStaleActionable() {
    return sweepStaleActionableNotifications(this.prisma);
  }

  /**
   * 按 link 含 token 精确消音（2026-10-14 邀请回执闭环）：RSVP 短链 token 每家每邀请唯一，
   * contains 圈定该次邀请的站内通知（重发批次复用同 token 一并消音），不误伤其他项目邀请。
   */
  async resolveByLinkToken(userId: string | null | undefined, type: string, token: string) {
    if (!userId || !token) return;
    return this.prisma.notification.updateMany({
      where: { userId, type, resolvedAt: null, link: { contains: token } },
      data: { resolvedAt: new Date() },
    });
  }

  async getUnreadCount(userId: string, portal?: string) {
    const portalTypes = bidPortalScope(portal);
    return this.prisma.notification.count({
      where: { userId, isRead: false, ...(portalTypes ? { type: { in: portalTypes } } : {}) },
    });
  }

  async markAsRead(notificationId: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });

    if (!notification || notification.userId !== userId) {
      throw new Error('通知不存在或不属于此用户');
    }

    // 2026-09-29 对齐 markAllAsRead 语义（2026-09-27 修复时单条路径漏网）：
    // actionable 且未办结的待办不落 isRead——五段模型里"已读兜底归已办"，点开查看
    // 会让待办凭空跳进已办段（工作台/统计弹窗/实时弹窗三入口同害）。点开≠办结，
    // 待办只在业务动作 resolveActionable 后离开待办段。
    if (ACTIONABLE_TYPES.includes(notification.type) && !notification.resolvedAt) {
      return notification;
    }

    return this.prisma.notification.update({
      where: { id: notificationId },
      data: { isRead: true, readAt: new Date() },
    });
  }

  async markAllAsRead(userId: string, portal?: string) {
    // 2026-09-27 修复：仅置「知会类」已读，不动 actionable 待办——
    // 否则「全部标已读」会因"已读兜底归已办"把待办瞬间清空（语义陷阱）。
    // 2026-11-17 口径修正：豁免面从「READONLY_TYPES 白名单」改为「actionable 且未办结」
    // （与单条 markAsRead 同语义）——白名单制会漏掉未注册进注册表的历史类型
    // （SUPPLIER_LINK_WITHDRAWN/BID_OPENING 等），mark-all 永远清不到它们、角标到不了 0。
    // :3007 门户视野（2026-11-23）：只清本端可见的 bid 域知会，不殃及 :3005 的管理域通知。
    const portalTypes = bidPortalScope(portal);
    return this.prisma.notification.updateMany({
      where: {
        userId,
        isRead: false,
        ...(portalTypes ? { type: { in: portalTypes } } : {}),
        OR: [{ type: { notIn: ACTIONABLE_TYPES } }, { resolvedAt: { not: null } }],
      },
      data: { isRead: true, readAt: new Date() },
    });
  }

  /**
   * 用户显式办结自己的待办（2026-11-04）：处理窗「标记已办」的真实落库路径。
   * 此前按钮误调 markAsRead——其对 actionable 未办结通知按 2026-09-29 守卫是
   * no-op（点开≠办结），toast 谎报成功、刷新后仍滞留待办段。办结同时置已读：
   * 已办必然已阅，未读角标与五段计数同步消减。复核型待办（预警类，无业务
   * resolveActionable 调用点）此前无任何消解路径，这是唯一出口。2026-11-12 起分两档：
   * sharedResolve 群发复核型任一人办结=整组消解，个人待办仍只动本人行。
   */
  async resolveOwn(notificationId: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });
    if (!notification || notification.userId !== userId) {
      throw new NotFoundException({ error: '通知不存在或不属于此用户', code: 'NOTIFICATION_NOT_FOUND' });
    }
    if (!ACTIONABLE_TYPES.includes(notification.type)) {
      throw new BadRequestException({ error: '知会类通知无需办结', code: 'NOT_ACTIONABLE' });
    }
    if (notification.resolvedAt) return notification; // 幂等：已办结不重置时间
    const now = new Date();
    // 两写同事务（2026-11-12 举一反三）：本人行与整组副本行同生共死——裸写中途失败
    // 会留下「半消解组」僵尸（一人已办、他人仍挂），正是整组口径要消灭的形态。
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.notification.update({
        where: { id: notificationId },
        data: { resolvedAt: now, isRead: true, readAt: now },
      });
      // 群发复核型（连拒预警对，2026-11-12 实录：02 办结后 01 仍挂待办）：预警群发给归属
      // 公司全体 leader/staff 每人一行，复核却是一次性共享工作——任一人办结即整组消解。
      // 按 type+link+content 逐字匹配同批副本（sendToCompanyRoles/sendToRole 同 payload 群发、
      // 副本逐字相同）；link 无实体 id 的类型靠 content 锁定实体。同签名=同一工作项是入列
      // 铁律（注册表 sharedResolve 注释），事件性重复通知禁标。
      if (SHARED_RESOLVE_TYPES.includes(notification.type)) {
        await tx.notification.updateMany({
          where: {
            type: notification.type, link: notification.link, content: notification.content,
            resolvedAt: null,
          },
          data: { resolvedAt: now, isRead: true, readAt: now },
        });
      }
      return updated;
    });
  }
}
