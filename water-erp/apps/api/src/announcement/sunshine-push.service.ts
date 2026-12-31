import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
// sanitize-html 是 CJS（export = function）——项目未开 esModuleInterop，默认 import 会取到 undefined，
// 与 common/html-sanitize.util.ts 同款用 import = require（见 CLAUDE.md TS import 约定）
import sanitizeHtml = require('sanitize-html');

/**
 * 阳光采购平台推送服务（2026-10-28 测试环境联调版）
 *
 * 消费公告 metadata.sunshinePublish 快照（发布向导按《天府阳光采购平台招标数据接口文档 V2.0.5》
 * 组织的配置），在公告发布后推送两类报文：
 *   1. SCM0001 招标基础信息 → POST {base}/dataService/import/information（公告数据依赖基础信息先行，status=4 即未先推）
 *   2. 公告侧接口按类目 → SCM0002 /announcement（采购公告）/ SCM0004 /publicity（中标公示）/ SCM0006 /termination
 *      （平台把 SCM0006 叫「终止招标信息」、未单设流标接口——系统里这类公告只有流标公告一种，走的就是它）
 *   3. SCM0003 /announcementChanges（变更公告，单接口直发）
 *
 * 另承接中标结果 SCM0005 /result（2026-12-07）：不走公告快照——中标通知书发出时随发，或事后在
 * 中标通知书区块手动推送（bid.service 解析既成事实后调 onAwardResult）。
 *
 * env（未配置或未启用 → 跳过，公告照常发布，结果记 skipped）：
 *   SUNSHINE_PUSH_ENABLED（默认 false；true 才外发）
 *   SUNSHINE_API_URL（环境基址，如测试 http://platformtest.scjzy.net（V2.0.6.1 起，旧 preplatform2 已废）/ 生产 https://platform.hxyc.com.cn）
 *   SUNSHINE_IDENTITY（平台方分配的身份识别编码）
 *
 * 结果留痕：公告推送写 metadata.sunshinePushResult（at/baseUrl/ok/results[{iface,path,status,message}]）；
 * 中标结果推送写 SystemConfig `sunshine:award-result:<projectId>`（中标通知书行会被供应商门户整行
 * 透出，留痕不落 AwardLetterDelivery）。发布不因推送失败回滚（联调期观察留痕即可）；
 * 重发=同 unique 重复推送=覆盖已存在数据（2026-12-31 文档核定：接口文档「接口信息」节明文
 * 「推送相同的unique可对已存在的数据进行覆盖」，原「联调确认点」已销）。
 *
 * 2026-12-31 按接口文档 V2.0.6.1 原件逐字段核对：六接口字段名/路径/时间格式/phase 值域全部一致
 * （含平台自身拼写 pubequire）；SCM0002/0003 的 content 文档标「公告内容(html)」无限长——推 HTML
 * 正文正确；SCM0004 content 为 String(100) 必传且未标 html（必填限长、不回退正文）、SCM0005 为
 * String(5000)、SCM0006 为 String(2000)。本地必传校验兜底即据此加（见 onPublish 内注释）。
 */

/** 接口编码 → 平台路径（文档「接口地址」列） */
const SCM_PATHS: Record<string, string> = {
  SCM0001: '/dataService/import/information',
  SCM0002: '/dataService/import/announcement',
  SCM0003: '/dataService/import/announcementChanges',
  SCM0004: '/dataService/import/publicity',
  SCM0005: '/dataService/import/result',
  SCM0006: '/dataService/import/termination',
};

/** 中标结果推送配置（中标通知书区块「同步中标结果至阳光采购平台」弹窗提交的内容，前后端同名镜像） */
export interface SunshineAwardResultConfigDto {
  /** 结果公示内容（文档必传，≤5000 字） */
  content: string;
  /** 发布人名称（文档必传；缺省回落操作人姓名） */
  issueUserName?: string;
  /** 是否对外发布公示（文档选填；缺省 1） */
  isPublicityPublish?: 0 | 1;
  /** 供应商唯一标识（文档必传；缺省取统一社会信用代码） */
  companyUnique?: string;
}

/** 中标结果（SCM0005）推送输入——中标通知书发出链路解析好的既成事实 */
export interface SunshineAwardResultInput {
  projectId: string;
  /** 招标计划（标段）唯一标识 = SCM0001 的 unique（首发公告按项目管理项 id 推送，此处同键） */
  planUnique: string;
  packageName: string;
  supplierName: string;
  /** 统一社会信用代码（winnings.supplierCode，文档必传；档案缺失则不外发） */
  creditCode: string | null;
  /** 中标金额（万元，4 位小数；缺失则不外发） */
  winningAmount: number | null;
  /** 供应商唯一标识（winnings.companyUnique，文档必传） */
  companyUnique: string;
  /** 多家中标（2026-12-08，spec 2026-12-08-multi-winner-design）：winnings 数组逐家中标人——
   *  缺省回退单家三字段（supplierName/creditCode/winningAmount/companyUnique）。
   *  任一家缺信用代码/金额 → 整条 blocked（不推部分家，防平台侧口径残缺） */
  winners?: Array<{
    supplierName: string;
    creditCode: string | null;
    winningAmount: number | null;
    companyUnique: string;
  }>;
  content: string;
  issueUserName: string;
  isPublicityPublish: 0 | 1;
  /** 本项目最近一次同步发布快照里的招标基础信息——有则随中标结果先重推 SCM0001（标段阶段落
   *  「招标完成」，与公告推送「基础信息先行、带落点阶段」同口径）；无则只推 SCM0005 */
  baseInfo?: { config: SunshineBaseInfoConfig; issueType: 1 | 2; isExternal: 0 | 1 } | null;
}

/** 中标结果推送留痕（SystemConfig sunshine:award-result:<projectId> 的值） */
export interface SunshineAwardResultRecord {
  at: string;
  baseUrl: string;
  ok: boolean;
  /** 推送未启用或未配置——未外发 */
  skipped?: boolean;
  /** 本地前置校验未过（信用代码/中标金额缺失）——未外发 */
  blocked?: boolean;
  config: { content: string; issueUserName: string; isPublicityPublish: 0 | 1 };
  results: Array<{ iface: string; path: string; status: number; message: string }>;
}

const awardResultKey = (projectId: string) => `sunshine:award-result:${projectId}`;

/** 发布向导写入的快照（sunshine-platform-dialog SunshinePublishConfig 镜像——字段以文档为准） */
interface SunshineSnapshot {
  enabled: boolean;
  interfaceCode: 'SCM0002' | 'SCM0004' | 'SCM0006' | 'SCM0003';
  /** 发布时项目 id（unique/planUnique/tenderPackage 溯源键，2026-10-28 补入快照） */
  projectId?: string;
  /** 变更/补遗轮次（SCM0003 专用，2026-11-11 变更体系）——对齐 ProjectChangeRecord.round */
  round?: number;
  issueType: 1 | 2;
  isExternal: 0 | 1;
  config: {
    planCode: string;
    planName: string;
    projectCode: string;
    projectName: string;
    proctype: number;
    type: number;
    tenderAmount: number | null;
    centralized: 0 | 1;
    handUserName: string;
    handOrganizationName: string;
    contacts: string;
    phone: string;
    email: string;
    organizationCode: string;
    organizationName: string;
    organizationUnique: string;
    parentOrganization: string;
    standardQuota: number | null;
    publicQuota: number | null;
    procuringentity: string;
    packageName: string;
    publishTime: string;
    deadline: string;
    annrequire: 0 | 1;
    annreason: string;
    startTime: string;
    endTime: string;
    issueUserName: string;
    content: string;
    candidates: Array<{
      packageName: string;
      packageUnique: string;
      supplierName: string;
      ranking: number;
      companyUnique: string;
      bidAmount: number | null;
    }>;
    /** 中标公示变更轮次（SCM0004 changes 集合，2026-12-07 补齐）：缺省/null=首发无变更传空集合；
     *  ≥1=本次为中标候选人变更，按轮次带上变更后的候选名单 */
    publicityChangeRound?: number | null;
  };
}

/** SCM0001 招标基础信息字段（发布弹窗「招标基础信息」区块的镜像）。中标结果推送前重推基础信息时，
 *  复用本项目最近一次同步发布快照里的这一组值——标段级事实不随公告类型变 */
export type SunshineBaseInfoConfig = Pick<
  SunshineSnapshot['config'],
  | 'planCode' | 'planName' | 'projectCode' | 'projectName' | 'proctype' | 'type' | 'tenderAmount' | 'centralized'
  | 'handUserName' | 'handOrganizationName' | 'contacts' | 'phone' | 'email'
  | 'organizationCode' | 'organizationName' | 'organizationUnique' | 'parentOrganization'
  | 'standardQuota' | 'publicQuota' | 'procuringentity' | 'packageName'
>;

/** 标段阶段落点（SCM0001.phase 文档值域节选——我方推送用到的四个）：
 *  4 公告已发布 / 9 公示已发布 / 10 招标完成 / -1 流标。
 *  流标公告落 -1 而非 -2 终止招标（2026-12-07 用户裁定）：系统里这类公告只可能是流标——项目终止
 *  走另一条路且有发布闸（关联项目已终止的公告发不出去），与水利厅报送「投标项目流标报流标」同口径 */
const PHASE = { ANNOUNCED: 4, PUBLICITY: 9, COMPLETED: 10, FAILED: -1 } as const;

/** 时刻 → 文档时间格式 yyyy-MM-dd HH:mm:ss，**恒按北京时间**（固定 +8，无夏令时）——与宿主时区解耦：
 *  生产容器在 2026-11-10 时区对齐前是 UTC（对齐设置 TZ=Asia/Shanghai 在服务器侧的 env/compose 里、不在仓库，
 *  回滚或换机器即失效），按宿主本地取值差过 8 小时（2026-11-09 生产 +8h 实录） */
function beijingApiTime(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

/** 当前时刻（北京时间）→ 文档时间格式：SCM0001.createTime / SCM0005.publishTime 用 */
function beijingNow(): string {
  return beijingApiTime(new Date());
}

/** datetime-local（YYYY-MM-DDTHH:mm）→ 文档时间格式 yyyy-MM-dd HH:mm:ss（与弹窗 toApiTime 同口径） */
function apiTime(v: string | undefined | null): string {
  if (!v) return '';
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}:00` : String(v);
}

/** 公告 HTML 正文 → 纯文本摘录（剥标签 + 解码实体 + 折叠空白，截 max 字）。SCM0006 的 content 是
 *  String(2000) 且文档未标 html——「公示内容留空随正文」回退时不能把整篇带标签正文原样外发
 *  （2026-12-31 按接口文档 V2.0.6.1 原件核定：SCM0002/0003 的 content 才标「公告内容(html)」） */
function htmlExcerpt(html: string, max: number): string {
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {}, disallowedTagsMode: 'discard' })
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

@Injectable()
export class SunshinePushService {
  private readonly logger = new Logger(SunshinePushService.name);

  constructor(@Optional() private prisma?: PrismaService) {}

  /** 公告发布后触发（fire-and-forget；内部全捕获，永不抛出） */
  async onPublish(announcement: { id: string; content: string; metadata: unknown }): Promise<void> {
    try {
      const meta = (announcement.metadata as Record<string, unknown>) || {};
      const snap = meta.sunshinePublish as SunshineSnapshot | undefined;
      if (!snap?.enabled) return;

      const enabled = process.env.SUNSHINE_PUSH_ENABLED === 'true';
      const base = process.env.SUNSHINE_API_URL?.trim().replace(/\/+$/, '');
      const identity = process.env.SUNSHINE_IDENTITY?.trim();
      if (!enabled || !base || !identity) {
        await this.record(announcement.id, meta, {
          at: new Date().toISOString(), baseUrl: base ?? '', ok: false, skipped: true,
          results: [{ iface: '-', path: '-', status: -1, message: '推送未启用或未配置，请联系管理员' }],
        });
        return;
      }

      // SCM0003 变更公告（2026-11-11 变更体系）：单接口直发 changes 集合——不带 SCM0001
      // 前缀（招标计划已由首发公告建立），round=变更/补遗轮次；发布时间缺省当前时刻。
      if (snap.interfaceCode === 'SCM0003') {
        // 溯源键：项目 id，缺省回落编号（与 SCM0002/0004/0006 同一回落链）
        const snapConfig = (snap.config ?? {}) as SunshineSnapshot['config'];
        const planUnique = snap.projectId || snapConfig.projectCode || snapConfig.planCode || '';
        const round = snap.round ?? 1;
        // 平台期望北京墙钟。快照时间两种形态，都不随宿主时区变：弹窗里填的 datetime-local（本身就是
        // 北京墙上时间，原样格式化——不能用 new Date() 解，宿主是 UTC 时会被当成 UTC 再 +8）；
        // 带时区的 ISO（瞬间值，转北京墙上时间）。空值取当前时刻（beijing-wallclock 裁定）
        const rawPt = String((snapConfig as { publishTime?: string }).publishTime || '').trim();
        const publishTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(rawPt)
          ? apiTime(rawPt)
          : rawPt && !Number.isNaN(new Date(rawPt).getTime())
            ? beijingApiTime(new Date(rawPt))
            : rawPt ? apiTime(rawPt) : beijingNow();
        const changeContent = announcement.content || (snapConfig as { content?: string }).content || '';
        const r3 = await this.post(`${base}${SCM_PATHS.SCM0003}`, {
          identity,
          planUnique,
          changes: [{ unique: `${planUnique}-change-${round}`, publishTime, round, content: changeContent }],
        });
        await this.record(announcement.id, meta, {
          at: new Date().toISOString(), baseUrl: base, ok: r3.status === 0,
          results: [{ iface: 'SCM0003', path: SCM_PATHS.SCM0003, ...r3 }],
        });
        if (r3.status !== 0) this.logger.warn(`阳光采购变更公告推送失败 (announcementId=${announcement.id}): ${r3.message}`);
        else this.logger.log(`阳光采购变更公告推送完成 (announcementId=${announcement.id}): SCM0003=${r3.status}`);
        return;
      }

      const c = snap.config;
      const unique = snap.projectId || c.projectCode || c.planCode; // 溯源键：项目 id，缺省回落编号

      // ── 本地必传校验兜底（2026-12-31 按接口文档 V2.0.6.1 原件逐字段核定后加）────────────
      // 弹窗必传自检已拦（validateSunshineConfig），这里防旧快照/直发 API 绕过：违规报文推出去必被
      // 平台 status=1 打回，且公告侧没有补推入口（首发失败即漏推），宁可 blocked 留痕不外发。
      const localBlocked = async (message: string) => {
        await this.record(announcement.id, meta, {
          at: new Date().toISOString(), baseUrl: base, ok: false, blocked: true,
          results: [{ iface: snap.interfaceCode, path: SCM_PATHS[snap.interfaceCode] ?? '-', status: -1, message }],
        });
        this.logger.warn(`阳光采购推送未外发（本地校验未过，announcementId=${announcement.id}）：${message}`);
      };
      // SCM0001 三个必传 double（文档「必传=是」；类型可空——预算/限额缺失时为 null，推 null 必被打回）
      const missingNums = ([
        ['招标金额', c.tenderAmount], ['招标采购限额', c.standardQuota], ['公开采购限额', c.publicQuota],
      ] as Array<[string, number | null]>).filter(([, v]) => v == null).map(([label]) => label);
      if (missingNums.length) { await localBlocked(`快照缺少必传数值字段：${missingNums.join('、')}`); return; }
      const publicityContent = (c.content ?? '').trim();
      if (snap.interfaceCode === 'SCM0004') {
        // content 文档 String(100) 必传且未标 html：必填限长，不再回退公告正文（回退必超限且带标签）
        if (!publicityContent) { await localBlocked('公示内容未填写（限 100 字）'); return; }
        if (publicityContent.length > 100) { await localBlocked('公示内容超过 100 字，未推送'); return; }
        const noBid = c.candidates.filter(x => x.bidAmount == null);
        if (noBid.length) { await localBlocked(`候选单位缺少投标金额：${noBid.map(x => x.supplierName).join('、')}`); return; }
      }
      if (snap.interfaceCode === 'SCM0006' && publicityContent.length > 2000) {
        await localBlocked('公示内容超过 2000 字，未推送'); return;
      }
      // 阶段落点：本次推送后标段在平台上的状态（中标公示→公示已发布；流标公告→流标）
      const phase = snap.interfaceCode === 'SCM0002'
        ? PHASE.ANNOUNCED : snap.interfaceCode === 'SCM0004' ? PHASE.PUBLICITY : PHASE.FAILED;

      const scm0001 = this.buildScm0001({
        identity, unique, config: c, phase, issueType: snap.issueType, isExternal: snap.isExternal, createTime: beijingNow(),
      });

      let announcementPayload: Record<string, unknown>;
      const scm0004Candidates = c.candidates.map(x => ({
        packageName: x.packageName, packageUnique: x.packageUnique,
        supplierName: x.supplierName, ranking: x.ranking,
        companyUnique: x.companyUnique, bidAmount: x.bidAmount,
      }));
      const publicityChangeRound = Number(c.publicityChangeRound ?? 0) || 0;
      if (snap.interfaceCode === 'SCM0002') {
        announcementPayload = {
          identity, unique: `${unique}-ann`, planUnique: unique,
          publishTime: apiTime(c.publishTime), deadline: apiTime(c.deadline),
          content: announcement.content || '', // 公告正文 HTML（发布向导已生成）
          annrequire: c.annrequire,
          ...(c.annrequire === 0 && c.annreason ? { annreason: c.annreason } : {}),
        };
      } else if (snap.interfaceCode === 'SCM0004') {
        announcementPayload = {
          identity, unique: `${unique}-publicity`, planUnique: unique,
          publishTime: apiTime(c.publishTime || c.startTime),
          // 公示内容：必填限 100 字（文档 String(100) 且未标 html）——空/超长在上方本地校验拦截，不再回退正文
          issueUserName: c.issueUserName, content: publicityContent,
          startTime: apiTime(c.startTime), endTime: apiTime(c.endTime),
          isPublicityPublish: snap.isExternal,
          pubequire: c.annrequire,
          ...(c.annrequire === 0 && c.annreason ? { pubreason: c.annreason } : {}),
          candidates: scm0004Candidates,
          // changes 变更集合（文档标必传）：首发无变更传空集合（空数组语义为联调确认点）；中标候选人变更时
          // 按轮次带上变更后的候选名单——名次填 0 的候选人门户不显示（被替换下来的置 0 留在名单里）
          changes: publicityChangeRound > 0
            ? [{
                round: publicityChangeRound,
                candidates: scm0004Candidates.map(({ packageName, packageUnique, supplierName, ranking }) =>
                  ({ packageName, packageUnique, supplierName, ranking })),
              }]
            : [],
        };
      } else {
        announcementPayload = {
          identity, unique: `${unique}-termination`, planUnique: unique,
          publishTime: apiTime(c.publishTime || c.startTime),
          // 公示内容：填了用填的（≤2000 已拦）；留空回退公告正文纯文本摘录（String(2000) 未标 html，剥标签截长）
          issueUserName: c.issueUserName, content: publicityContent || htmlExcerpt(announcement.content || '', 2000),
          startTime: apiTime(c.startTime), endTime: apiTime(c.endTime),
        };
      }

      // 基础信息先行（status=4=主体缺失），公告侧随后；任一失败即止并留痕
      const results: Array<{ iface: string; path: string; status: number; message: string }> = [];
      let ok = true;
      for (const [iface, payload] of [['SCM0001', scm0001], [snap.interfaceCode, announcementPayload]] as const) {
        const path = SCM_PATHS[iface];
        if (!path) { results.push({ iface, path: '-', status: -1, message: `未知接口编码 ${iface}` }); ok = false; break; }
        const r = await this.post(`${base}${path}`, payload);
        results.push({ iface, path, ...r });
        if (r.status !== 0) { ok = false; break; }
      }

      await this.record(announcement.id, meta, { at: new Date().toISOString(), baseUrl: base, ok, results });
      if (!ok) this.logger.warn(`阳光采购推送失败 (announcementId=${announcement.id}): ${JSON.stringify(results)}`);
      else this.logger.log(`阳光采购推送完成 (announcementId=${announcement.id}): ${results.map(r => `${r.iface}=${r.status}`).join(', ')}`);
    } catch (e) {
      this.logger.error(`阳光采购推送异常 (announcementId=${announcement.id}): ${(e as Error).message}`);
    }
  }

  /** 单接口 POST；status 取返回体 status 字段（文档 0 成功/1 格式/2 IP/3 身份/4 主体缺失），异常体归一为 -1 */
  private async post(url: string, payload: unknown): Promise<{ status: number; message: string }> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { status?: unknown; message?: unknown; msg?: unknown };
      const status = Number(data.status);
      if (!res.ok && !Number.isFinite(status)) {
        return { status: -1, message: `HTTP ${res.status}` };
      }
      return { status: Number.isFinite(status) ? status : -1, message: String(data.message ?? data.msg ?? '') };
    } catch (e) {
      return { status: -1, message: (e as Error).message };
    }
  }

  /** SCM0001 招标基础信息报文（文档 26 个字段）；phase=本次推送后的标段落点状态 */
  private buildScm0001(args: {
    identity: string; unique: string; config: SunshineBaseInfoConfig;
    phase: number; issueType: 1 | 2; isExternal: 0 | 1; createTime: string;
  }) {
    const { identity, unique, config: c, phase, issueType, isExternal, createTime } = args;
    return {
      identity, unique, type: c.type, phase,
      proctype: c.proctype, issueType, isExternal,
      planCode: c.planCode, planName: c.planName, projectCode: c.projectCode, projectName: c.projectName,
      organizationCode: c.organizationCode, organizationName: c.organizationName,
      organizationUnique: c.organizationUnique, parentOrganization: c.parentOrganization,
      handUserName: c.handUserName, handOrganizationName: c.handOrganizationName,
      contacts: c.contacts, phone: c.phone, email: c.email,
      tenderAmount: c.tenderAmount,
      createTime, // 文档必传（联调实录：漏此字段 → status=1 must not be null）
      centralized: c.centralized,
      procuringentity: c.procuringentity,
      standardQuota: c.standardQuota, publicQuota: c.publicQuota,
      tenderPackage: [{ unique, name: c.packageName }],
    };
  }

  /** 中标结果（SCM0005）推送——中标通知书发出时随发，或事后在中标通知书区块手动推送（bid.service 调用）。
   *  单接口直发：招标基础信息已由首发公告建立，不前置 SCM0001。全程不抛——结果写
   *  SystemConfig `sunshine:award-result:<projectId>` 并返回，供接口回显与区块展示。 */
  async onAwardResult(input: SunshineAwardResultInput): Promise<SunshineAwardResultRecord> {
    const path = SCM_PATHS.SCM0005;
    const config = { content: input.content, issueUserName: input.issueUserName, isPublicityPublish: input.isPublicityPublish };
    const enabled = process.env.SUNSHINE_PUSH_ENABLED === 'true';
    const base = process.env.SUNSHINE_API_URL?.trim().replace(/\/+$/, '') ?? '';
    const identity = process.env.SUNSHINE_IDENTITY?.trim();
    const build = (patch: Partial<SunshineAwardResultRecord>): SunshineAwardResultRecord => ({
      at: new Date().toISOString(), baseUrl: base, ok: false, config, results: [], ...patch,
    });

    // SCM0005 报文（同标段重复推送=覆盖上一版，平台重发语义）
    const awardResultPayload = {
      identity: identity ?? '',
      planUnique: input.planUnique,
      unique: `${input.planUnique}-result`,
      content: input.content,
      publishTime: beijingNow(),
      issueUserName: input.issueUserName,
      isPublicityPublish: input.isPublicityPublish,
      winnings: (input.winners ?? [{
        supplierName: input.supplierName,
        creditCode: input.creditCode,
        winningAmount: input.winningAmount,
        companyUnique: input.companyUnique,
      }]).map((w) => ({
        packageName: input.packageName,
        packageUnique: input.planUnique,
        supplierName: w.supplierName,
        supplierCode: w.creditCode ?? '',
        winningAmount: w.winningAmount ?? 0,
        companyUnique: w.companyUnique,
      })),
    };
    let record: SunshineAwardResultRecord;
    if (!enabled || !base || !identity) {
      record = build({ skipped: true, results: [{ iface: 'SCM0005', path, status: -1, message: '推送未启用或未配置，请联系管理员' }] });
    } else if ((input.winners ?? [input]).some((w) => !w.creditCode)) {
      const who = (input.winners ?? [input]).filter((w) => !w.creditCode).map((w) => w.supplierName).join('、');
      record = build({ blocked: true, results: [{ iface: 'SCM0005', path, status: -1, message: `中标人档案缺少统一社会信用代码（${who}），未推送` }] });
    } else if ((input.winners ?? [input]).some((w) => w.winningAmount == null)) {
      const who = (input.winners ?? [input]).filter((w) => w.winningAmount == null).map((w) => w.supplierName).join('、');
      record = build({ blocked: true, results: [{ iface: 'SCM0005', path, status: -1, message: `中标金额缺失（${who}），未推送` }] });
    } else if (input.baseInfo) {
      // 基础信息先行（status=4=主体缺失）：中标结果前把标段阶段推到「招标完成」；基础信息失败即止
      const r1 = await this.post(`${base}${SCM_PATHS.SCM0001}`, this.buildScm0001({
        identity, unique: input.planUnique, config: input.baseInfo.config, phase: PHASE.COMPLETED,
        issueType: input.baseInfo.issueType, isExternal: input.baseInfo.isExternal, createTime: beijingNow(),
      }));
      if (r1.status !== 0) {
        record = build({ results: [{ iface: 'SCM0001', path: SCM_PATHS.SCM0001, ...r1 }] });
      } else {
        const r = await this.post(`${base}${path}`, awardResultPayload);
        record = build({
          ok: r.status === 0,
          results: [{ iface: 'SCM0001', path: SCM_PATHS.SCM0001, ...r1 }, { iface: 'SCM0005', path, ...r }],
        });
      }
    } else {
      const r = await this.post(`${base}${path}`, awardResultPayload);
      record = build({ ok: r.status === 0, results: [{ iface: 'SCM0005', path, ...r }] });
    }

    await this.recordAwardResult(input.projectId, record);
    if (record.ok) this.logger.log(`阳光采购中标结果推送完成 (projectId=${input.projectId}): SCM0005=0`);
    else this.logger.warn(`阳光采购中标结果推送未成功 (projectId=${input.projectId}): ${record.results[0]?.message ?? ''}`);
    return record;
  }

  /** 最近一次中标结果推送留痕（无记录/读取失败 → null，不阻断状态查询） */
  async getAwardResult(projectId: string): Promise<SunshineAwardResultRecord | null> {
    if (!this.prisma) return null;
    try {
      const row = await this.prisma.systemConfig.findUnique({ where: { key: awardResultKey(projectId) } });
      if (!row) return null;
      const parsed = JSON.parse(row.value) as SunshineAwardResultRecord;
      return parsed && Array.isArray(parsed.results) ? parsed : null;
    } catch (e) {
      this.logger.warn(`阳光采购中标结果留痕读取失败 (projectId=${projectId}): ${(e as Error).message}`);
      return null;
    }
  }

  /** 中标结果留痕落 SystemConfig（整条覆盖=只留最近一次；失败不抛——推送留痕尽力而为） */
  private async recordAwardResult(projectId: string, record: SunshineAwardResultRecord): Promise<void> {
    if (!this.prisma) return;
    try {
      await this.prisma.systemConfig.upsert({
        where: { key: awardResultKey(projectId) },
        update: { value: JSON.stringify(record) },
        create: { key: awardResultKey(projectId), value: JSON.stringify(record) },
      });
    } catch (e) {
      this.logger.warn(`阳光采购中标结果留痕写入失败 (projectId=${projectId}): ${(e as Error).message}`);
    }
  }

  /** 结果写回公告 metadata（读改写合并；失败不抛——推送留痕尽力而为） */
  private async record(announcementId: string, meta: Record<string, unknown>, result: unknown): Promise<void> {
    if (!this.prisma) return;
    try {
      await this.prisma.announcement.update({
        where: { id: announcementId },
        data: { metadata: { ...meta, sunshinePushResult: result } as object },
      });
    } catch (e) {
      this.logger.warn(`阳光采购推送留痕写入失败 (announcementId=${announcementId}): ${(e as Error).message}`);
    }
  }
}
