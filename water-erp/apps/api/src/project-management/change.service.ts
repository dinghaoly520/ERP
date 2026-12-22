import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { FORBIDDEN_FIELDS, findFieldGroup, stageReached } from './change-fields';
import { ProjectManagementService } from './project-management.service';

/** 项目变更登记服务（2026-11-11 spec §3/§4）——项目基本信息唯一人工编辑通道。
 *  每次变更/补遗一条 ProjectChangeRecord：轮次项目内自增（两类共序）、字段级 diff、必填理由。
 *  例外（spec §2）：供应商/专家名单不在白名单；系统提取写入走既有端点不经此。 */
@Injectable()
export class ProjectChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pmiService: ProjectManagementService,
  ) {}

  /** Date → PMI 中文开标时间（固定 +08 墙钟——beijing-wallclock 裁定，禁本地时区构造） */
  private static formatBeijingCn(d: Date): string {
    const p = (x: number) => String(x).padStart(2, '0');
    const bj = new Date(d.getTime() + 8 * 3600_000);
    return `${bj.getUTCFullYear()}年${bj.getUTCMonth() + 1}月${bj.getUTCDate()}日 ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
  }

  /** Date → 中文纯日期（立项日期等无时分字段留痕用，同 +08 墙钟口径） */
  private static formatBeijingDate(d: Date): string {
    const bj = new Date(d.getTime() + 8 * 3600_000);
    return `${bj.getUTCFullYear()}年${bj.getUTCMonth() + 1}月${bj.getUTCDate()}日`;
  }

  /** 公告字段留痕格式（2026-12-07 公告区）：datetime-local（YYYY-MM-DDTHH:mm）/ ISO → 中文墙上
   *  「YYYY年M月D日 HH:mm」（无时分省略）；解析失败原样返回（保留文字形态值不误杀）。
   *  无时区标记串按 +08 墙钟解释（beijing-wallclock 裁定——生产 UTC 容器本地解释偏 8h） */
  private static formatFlexibleCn(raw: string): string {
    if (!raw) return raw;
    const local = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(raw)
      ? `${raw}${raw.length === 10 ? '' : ':00'}+08:00`
      : raw;
    const d = new Date(local);
    if (Number.isNaN(d.getTime())) return raw;
    const p = (x: number) => String(x).padStart(2, '0');
    const bj = new Date(d.getTime() + 8 * 3600_000);
    const date = `${bj.getUTCFullYear()}年${bj.getUTCMonth() + 1}月${bj.getUTCDate()}日`;
    return /\d{2}:\d{2}/.test(raw) ? `${date} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}` : date;
  }

  async register(
    projectId: string,
    operatorId: string,
    operatorName: string,
    dto: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string | number | null> },
  ): Promise<{ record: { id: string; round: number; type: string; changeset: unknown }; needsAnnouncement: boolean }> {
    const reason = (dto.reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException({ error: '请填写变更理由', code: 'REASON_REQUIRED' });
    }

    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectId },
    });
    if (!pmi) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    // 终局项目不可变更（2026-11-12 审计修复）：归档/终止/回收站数据不可扰动——
    // 与 PMI 写端点群 assertPmiMutable 同口径；否则终止项目 bp 已 ABORTED 被排除、
    // 分区闸误判为「未开标」→ 标前组反而可改
    if (pmi.status !== 'ACTIVE') {
      throw new BadRequestException({
        error: pmi.status === 'ARCHIVED' ? '项目已归档，不可变更' : pmi.status === 'TERMINATED' ? '项目已终止，不可变更' : '项目已移除，不可变更',
        code: 'PMI_NOT_ACTIVE',
      });
    }

    // 当前轮未终局的 BidProject（标段分区闸判定依据，2026-11-12 用户裁定：
    // 开标确认前标后锁死；开标确认后标前锁死）
    const bp = await this.prisma.bidProject.findFirst({
      where: { projectManagementItemId: projectId, stage: { notIn: ['ABORTED'] } },
      orderBy: { round: 'desc' },
      select: { id: true, stage: true },
    });
    const bidOpened = !!bp && ['OPENING', 'EVALUATING', 'ARCHIVED'].includes(bp.stage);

    const pmiData: Record<string, unknown> = {};
    const diffs: Array<{ field: string; label: string; from: string; to: string; stageKey: string }> = [];
    let needsAnnouncement = false;
    // 公告字段变更（2026-12-07 公告区）：from 取最新已发布采购公告 metadata 同键值——
    // 按需查一次，无公告字段提交则不查
    let publishedAnnMeta: Record<string, unknown> | null | undefined;

    // 补遗开标时间调整（2026-12-08 用户裁定：补遗常意味着变更开标时间为供应商预留充足
    // 时间——开标时间多位一体，登记后经 PMI→BidProject 联动同步 openTime+投递截止）。
    // 补遗仅支持这一个字段；纯说明补遗（无字段）保持合法，其余信息修改仍走「变更」。
    if (dto.type === 'ADDENDUM') {
      const extras = Object.keys(dto.fields ?? {}).filter((f) => f !== 'bidOpeningTime');
      if (extras.length > 0) {
        throw new BadRequestException({
          error: '补遗仅支持调整开标时间，其他信息修改请走「变更」',
          code: 'FIELD_NOT_ALLOWED',
        });
      }
    }

    {
      for (const [field, raw] of Object.entries(dto.fields ?? {})) {
        if ((FORBIDDEN_FIELDS as readonly string[]).includes(field)) {
          throw new BadRequestException({
            error: `「${field}」属供应商/专家名单，请在对应流程卡（供应商邀请/专家抽取）中维护，不走变更`,
            code: 'FIELD_NOT_ALLOWED',
          });
        }
        const group = findFieldGroup(field);
        if (!group) {
          throw new BadRequestException({ error: `字段「${field}」不在可变更范围`, code: 'FIELD_NOT_ALLOWED' });
        }
        const def = group.fields.find(f => f.field === field)!;
        // 标段分区闸：标前（basic/采购文件）开标确认后锁死；标后（定标/合同）开标确认前锁死
        if (group.zone === 'pre' && bidOpened) {
          throw new BadRequestException({ error: '开标后不可修改标前数据', code: 'BID_LOCKED' });
        }
        if (group.zone === 'post' && !bidOpened) {
          throw new BadRequestException({ error: '开标确认前，不能编辑标后', code: 'POST_BID_LOCKED' });
        }
        if (group.zone === 'pre' && !stageReached(pmi.currentStage, group.stageKey)) {
          throw new BadRequestException({
            error: `未进入 ${group.label} 阶段，不可变更`,
            code: 'STAGE_LOCKED',
          });
        }

        // 现值与目标值归一比对（开标时间统一中文格式；数值统一 Number）
        let from: string;
        let to: string;
        if (def.target === 'ANN') {
          // 公告字段（2026-12-07 03 卡下「采购/招标公告」变更区）：不写任何业务表——
          // 原公告数据永不动（法定：变更以变更公告形式发布）；留痕 from/to 即生效值的
          // 事实来源（公告区展示「原发布值 + 已生效变更」按最新轮 changeset 覆盖）。
          // 铁律：公告区改了必发变更公告。
          if (publishedAnnMeta === undefined) {
            if (!pmi.projectCode) {
              throw new BadRequestException({ error: '项目无编号，无法定位已发布采购公告', code: 'ANN_CHANGE_NO_SOURCE' });
            }
            const ann = await this.prisma.announcement.findFirst({
              where: { relatedProjectCode: pmi.projectCode, type: 'BID_NOTICE', status: 'PUBLISHED' },
              orderBy: { publishDate: 'desc' },
              select: { metadata: true },
            });
            publishedAnnMeta = (ann?.metadata as Record<string, unknown> | null) ?? null;
          }
          if (publishedAnnMeta === null) {
            throw new BadRequestException({ error: '尚未发布采购公告，无公告内容可变更', code: 'ANN_CHANGE_NO_SOURCE' });
          }
          let rawFrom = publishedAnnMeta[field];
          // 采购时间（2026-12-07 用户裁定「没有正确引入」）：招标类公告 metadata 无该键
          // （直接采购专用），空值回落公告开标时间——与前端 annCurrentOf 同口径
          if (field === 'procurementTime' && (rawFrom == null || String(rawFrom) === '')) {
            rawFrom = publishedAnnMeta.openTime ?? '';
          }
          let from = rawFrom == null ? '' : String(rawFrom);
          let to: string;
          if (def.kind === 'number') {
            const n = Number(raw);
            if (!Number.isFinite(n)) {
              throw new BadRequestException({ error: `「${def.label}」格式不正确`, code: 'BAD_FIELD_VALUE' });
            }
            from = rawFrom == null || rawFrom === '' ? '' : String(Number(rawFrom));
            to = String(n);
          } else if (def.kind === 'datetime') {
            // 双侧统一中文墙上格式留痕（datetime-local / ISO 均可解析；解析失败原样）
            to = ProjectChangeService.formatFlexibleCn(String(raw ?? ''));
            from = from ? ProjectChangeService.formatFlexibleCn(from) : '';
          } else {
            to = String(raw ?? '');
          }
          if (from === to) continue;
          diffs.push({ field, label: def.label, from, to, stageKey: group.stageKey });
          needsAnnouncement = true;
          continue;
        }
        if (field === 'tenderDocument') {
          // 变更采购文件（2026-11-20 用户裁定）：值=「采购文件」阶段附件 id；不写 PMI 标量——
          // 换文件联动发生在变更公告发布时（建新 BidDocument + 旧采购公告文件禁下载 +
          // 项目机会换源 + 03 步正式文件指针切换），登记仅留痕并强制发布公告
          const attachmentId = String(raw ?? '');
          const stage = await this.prisma.projectManagementStage.findFirst({
            where: { projectManagementItemId: projectId, stageKey: 'TENDER_DOCUMENT' },
            orderBy: { round: 'desc' },
            select: { officialTenderAttachmentId: true, attachments: { select: { id: true, fileName: true } } },
          });
          const target = stage?.attachments.find((a) => a.id === attachmentId);
          if (!target) {
            throw new BadRequestException({ error: '新采购文件不存在——请先在「采购文件」阶段上传', code: 'BAD_FIELD_VALUE' });
          }
          if (stage?.officialTenderAttachmentId === attachmentId) continue; // 与当前正式文件同值跳过
          const current = stage?.attachments.find((a) => a.id === stage.officialTenderAttachmentId);
          diffs.push({ field, label: def.label, from: current?.fileName ?? '', to: target.fileName, stageKey: group.stageKey });
          needsAnnouncement = true;
          continue;
        }
        if (field === 'bidOpeningTime') {
          const d = new Date(String(raw));
          if (Number.isNaN(d.getTime())) {
            throw new BadRequestException({ error: '开标时间格式不正确', code: 'BAD_FIELD_VALUE' });
          }
          from = (pmi as Record<string, unknown>).bidOpeningTime as string ?? '';
          to = ProjectChangeService.formatBeijingCn(d);
        } else if (field === 'initiationDate' || field === 'contractSignDate') {
          // DateTime 列（立项日期 / 合同签订时间）：值须为 ISO（前端 localInputToIso 产，北京零点）——
          // 裸日期串会被按服务器时区解释（生产 UTC 容器偏 8h）；留痕/同值比对统一北京墙上中文纯日期
          const d = new Date(String(raw ?? ''));
          if (Number.isNaN(d.getTime())) {
            throw new BadRequestException({ error: `${def.label}格式不正确`, code: 'BAD_FIELD_VALUE' });
          }
          const cur = (pmi as Record<string, unknown>)[field] as Date | null | undefined;
          from = cur ? ProjectChangeService.formatBeijingDate(cur) : '';
          to = ProjectChangeService.formatBeijingDate(d);
          (pmiData as Record<string, unknown>)[field] = d;
        } else {
          from = String((pmi as Record<string, unknown>)[field] ?? '');
          to = def.kind === 'number' ? String(Number(raw)) : String(raw ?? '');
          (pmiData as Record<string, unknown>)[field] = def.kind === 'number' ? Number(raw) : to;
        }
        if (from === to) continue; // 同值跳过；全表无差异 → NO_CHANGE
        // 开标时间写入与公告强制标记后置到同值闸之后——补遗带同值开标时间=纯说明补遗，
        // 不触发 PMI 写与 sync（2026-12-08；此前同值也会置 needsAnnouncement 并空转 sync）
        if (field === 'bidOpeningTime') {
          pmiData.bidOpeningTime = to;
          needsAnnouncement = true;
        }
        diffs.push({ field, label: def.label, from, to, stageKey: group.stageKey });
      }
      // 同值跳过后全表无差异：变更必须有实改；补遗允许纯说明（无字段差异也登记留档）
      if (dto.type === 'CHANGE' && diffs.length === 0) {
        throw new BadRequestException({ error: '所填内容与当前值一致，无变更可登记', code: 'NO_CHANGE' });
      }
    }

    // 操作人留痕：displayName 优先（调用方传名缺省时回查）
    const operator = operatorName || (await this.prisma.user.findUnique({
      where: { id: operatorId },
      select: { displayName: true },
    }))?.displayName || operatorId;

    // 业务表写入与登记同事务（留痕与数据一致）；轮次聚合移入事务收窄并发窗口
    // （无 (project,round) 唯一约束下的残余竞态：极端并发可能同轮次两条——见审计记录，加约束需迁移）
    // 开标时间同步在事务外走既有 sync（幂等、失败不阻断）
    const record = await this.prisma.$transaction(async (tx) => {
      const maxRound = await tx.projectChangeRecord.aggregate({
        where: { projectManagementItemId: projectId },
        _max: { round: true },
      });
      const round = (maxRound._max.round ?? 0) + 1;
      if (Object.keys(pmiData).length > 0) {
        await tx.projectManagementItem.update({ where: { id: projectId }, data: pmiData });
      }
      return tx.projectChangeRecord.create({
        data: {
          projectManagementItemId: projectId,
          round,
          type: dto.type,
          reason,
          changeset: diffs as unknown as object[],
          needsAnnouncement,
          operatorId,
          operatorName: operator,
        },
      });
    });

    if (pmiData.bidOpeningTime) {
      await this.pmiService.syncBidProjectOpeningFromPmi(projectId, pmiData.bidOpeningTime as string);
    }

    return { record, needsAnnouncement };
  }

  /** 变更流水（round 倒序；弹窗记录视图数据源） */
  async list(projectId: string) {
    return this.prisma.projectChangeRecord.findMany({
      where: { projectManagementItemId: projectId },
      orderBy: { round: 'desc' },
      take: 100,
    });
  }

  /** 变更公告发布后回填关联（闭环「公告待发」状态） */
  async bindAnnouncement(recordId: string, announcementId: string) {
    await this.prisma.projectChangeRecord.update({
      where: { id: recordId },
      data: { announcementId },
    });
  }
}
