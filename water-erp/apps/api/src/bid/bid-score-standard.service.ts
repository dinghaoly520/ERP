import { Injectable, Optional, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { Prisma, ScoreCategory } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { assertBidProjectNotPastRound } from './bid-past-round.util';
import { ScoreStandardValidator } from './score-standard-validator.service';
import { getScoreTemplate } from './evaluation-method.config';
import { BidGateway } from './bid.gateway';
import { CreateScoreItemDto } from './dto/create-score-item.dto';
import { UpdateScoreItemDto } from './dto/update-score-item.dto';
import { CreateScorePointDto } from './dto/create-score-point.dto';
import { UpdateScorePointDto } from './dto/update-score-point.dto';
import { BatchCreateScorePointsDto } from './dto/batch-create-score-points.dto';
import { type BidStage } from './bid-state';

/**
 * 评分标准编制（评标办法）子服务 —— 从 bid.service 抽离（2026-08 审计 P1：拆上帝服务）。
 *
 * 职责：评分项/评分点 CRUD、批量建点、关联采购需求、应用/发布评分标准、评分模板管理。
 * 依赖：PrismaService（@Global）、ScoreStandardValidator、BidGateway（发布后 WS 广播，可选）。
 *
 * 说明：BidService 保留同名转发方法（委托到本服务），故 controller/其他 service 的调用
 * 点零改动。后续若彻底去除委托，把 controller 注入改为本服务即可。
 */
@Injectable()
export class BidScoreStandardService {
  constructor(
    private prisma: PrismaService,
    private readonly scoreStandardValidator: ScoreStandardValidator,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  /* ── 评分标准编制（评标办法）──
   * 评分项是评标段的前置条件：无评分项则专家无法打分、无法确认报告、无法生成结果。
   * 一旦开标（OPENING），评分标准锁定，禁止增删改。发布不再锁定——发布后开标前仍可修改，
   * 任何修改都会作废已发布状态（scoreStandardPublishedAt 置空），需重新发布。 */

  private async logScoreStdOp(
    tx: Prisma.TransactionClient,
    projectId: string,
    projectName: string,
    actor: { userId: string; role: string },
    action: string,
    result: string,
  ) {
    await tx.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '开标主持人',
        operatorId: actor.userId, operatorRole: actor.role,
        target: projectName, action, result, riskFlag: '无',
      },
    });
  }

  /** 评分标准仅在开标前（DOWNLOAD/SUBMIT）可编辑；开标（OPENING）/评标/归档阶段锁定（409）。
   *  旧轮写闸（2026-12-07 审查 Important-2）：ABORTED 不在阶段锁内是「流标重启前修正」窗口——
   *  仅指当前轮；再采后旧轮行同拦（本方法是评分标准全家唯一阶段锁 choke point，含 tx 复查径）。 */
  private async assertScoreItemsEditable(projectId: string, stage: BidStage) {
    await assertBidProjectNotPastRound(this.prisma, projectId);
    if (stage === 'OPENING' || stage === 'EVALUATING' || stage === 'ARCHIVED') {
      throw new ConflictException({
        error: '项目已开标,评分标准已锁定,不可修改',
        code: 'SCORE_ITEMS_LOCKED',
      });
    }
  }

  /**
   * P1-17：事务内锁定项目行（SELECT ... FOR UPDATE）并复查评分标准可编辑性。
   * 与 startEvaluation（同样 FOR UPDATE 后置 EVALUATING）互斥，消除「事务外校验通过后阶段被并发流转」的 TOCTOU。
   */
  private async reassertScoreItemsEditableInTx(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
    const p = await tx.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!p) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, p.stage as BidStage);
  }

  listScoreItems(projectId: string) {
    return this.prisma.bidScoreItem.findMany({
      where: { projectId },
      orderBy: [{ category: 'asc' }, { createdAt: 'asc' }],
      include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
    });
  }

  async createScoreItem(projectId: string, dto: CreateScoreItemDto, actor: { userId: string; role: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);
    this.scoreStandardValidator.assertPassFailMaxScore(dto.category, dto.maxScore);

    const result = `新增评分项「${dto.name}」（满分 ${dto.maxScore}）`;
    const created = await this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      const item = await tx.bidScoreItem.create({
        data: {
          projectId,
          category: dto.category,
          name: dto.name,
          maxScore: dto.maxScore,
          ...(dto.scoringCriteria !== undefined && dto.scoringCriteria !== '' && { scoringCriteria: dto.scoringCriteria }),
          ...(dto.evidenceHint !== undefined && dto.evidenceHint !== '' && { evidenceHint: dto.evidenceHint }),
        },
        // 返回体含 points（与 listScoreItems 同序）——前端编辑后直接以响应替换 state，
        // 缺关系会令行内「N 个得分点」与校验预检失真（2026-09-28 修）
        include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
      });
      await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', result);
      return item;
    });

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '编制评分标准', target: project.name, result, riskFlag: '无' });
    return created;
  }

  async updateScoreItem(projectId: string, itemId: string, dto: UpdateScoreItemDto, actor: { userId: string; role: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);

    const existing = await this.prisma.bidScoreItem.findFirst({ where: { id: itemId, projectId } });
    if (!existing) throw new BadRequestException({ error: '评分项不存在', code: 'NOT_FOUND' });

    // Task 3: 通过性审查类别(QUALIFICATION/RESPONSIVE) 满分必须为 0
    if (dto.category !== undefined || dto.maxScore !== undefined) {
      const nextCategory = dto.category ?? existing.category;
      const nextMaxScore = dto.maxScore ?? Number(existing.maxScore);
      this.scoreStandardValidator.assertPassFailMaxScore(nextCategory, nextMaxScore);
    }

    const diffs: string[] = [];
    if (dto.category !== undefined && dto.category !== existing.category) diffs.push(`category ${existing.category}→${dto.category}`);
    if (dto.name !== undefined && dto.name !== existing.name) diffs.push(`name ${existing.name}→${dto.name}`);
    if (dto.maxScore !== undefined && Number(dto.maxScore) !== Number(existing.maxScore)) diffs.push(`maxScore ${existing.maxScore}→${dto.maxScore}`);
    if (dto.scoringCriteria !== undefined && dto.scoringCriteria !== existing.scoringCriteria) diffs.push('评分细则已更新');
    if (dto.evidenceHint !== undefined && dto.evidenceHint !== existing.evidenceHint) diffs.push('评审要点已更新');

    return this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      const updated = await tx.bidScoreItem.update({
        where: { id: itemId },
        data: {
          ...(dto.category !== undefined && { category: dto.category }),
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.maxScore !== undefined && { maxScore: dto.maxScore }),
          ...(dto.scoringCriteria !== undefined && dto.scoringCriteria !== '' && { scoringCriteria: dto.scoringCriteria }),
          ...(dto.evidenceHint !== undefined && dto.evidenceHint !== '' && { evidenceHint: dto.evidenceHint }),
        },
        // 返回体含 points（与 listScoreItems 同序）——updateScoreItem 不动 points，
        // 前端以响应替换 state 时须带回存量关系，否则「N 个得分点」行内计数与
        // 校验预检（每打分项≥1 得分点）在编辑后立即失真（2026-09-28 修，存量隐 bug）
        include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
      });
      // P0-A：（降）满分后复查 Σ得分点满分 ≤ 新满分，违反不变量则整体回滚
      const newMax = dto.maxScore !== undefined ? Number(dto.maxScore) : Number(existing.maxScore);
      await this.scoreStandardValidator.assertPointsSumWithinMax(tx, itemId, newMax, 0);
      if (diffs.length > 0) {
        await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', `修改评分项「${existing.name}」:${diffs.join(', ')}`);
      }
      return updated;
    });
  }

  async deleteScoreItem(projectId: string, itemId: string, actor: { userId: string; role: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);

    const existing = await this.prisma.bidScoreItem.findFirst({ where: { id: itemId, projectId } });
    if (!existing) throw new BadRequestException({ error: '评分项不存在', code: 'NOT_FOUND' });

    const result = `删除评分项「${existing.name}」`;
    await this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', result);
      await tx.bidScoreItem.delete({ where: { id: itemId } });
    });

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '编制评分标准', target: project.name, result, riskFlag: '无' });
    return { deleted: true };
  }

  // ── 得分点（checklist 子项）CRUD ──

  private async assertScoreItemInProject(projectId: string, itemId: string) {
    const item = await this.prisma.bidScoreItem.findFirst({
      where: { id: itemId, projectId },
      include: { project: { select: { stage: true } } },
    });
    if (!item) {
      throw new BadRequestException({ error: '评分项不存在', code: 'NOT_FOUND' });
    }
    await this.assertScoreItemsEditable(projectId, item.project.stage as BidStage);
    return item;
  }

  listScorePoints(projectId: string, itemId: string) {
    return this.prisma.bidScorePoint.findMany({
      where: { scoreItemId: itemId, scoreItem: { projectId } },
      orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async createScorePoint(projectId: string, itemId: string, dto: CreateScorePointDto) {
    const item = await this.assertScoreItemInProject(projectId, itemId);
    return this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      await this.scoreStandardValidator.assertPointsSumWithinMax(tx, itemId, Number(item.maxScore), Number(dto.fullScore));
      return tx.bidScorePoint.create({
        data: {
          scoreItemId: itemId,
          name: dto.name,
          fullScore: dto.fullScore,
          seq: dto.seq ?? 0,
          evidenceHint: dto.evidenceHint ?? null,
          remark: dto.remark ?? null,
          objective: dto.objective ?? true,
          ...(dto.linkedRequirementIds !== undefined && { linkedRequirementIds: dto.linkedRequirementIds }),
        },
      });
    });
  }

  async updateScorePoint(projectId: string, itemId: string, pointId: string, dto: UpdateScorePointDto) {
    const item = await this.assertScoreItemInProject(projectId, itemId);
    const existing = await this.prisma.bidScorePoint.findFirst({ where: { id: pointId, scoreItemId: itemId } });
    if (!existing) {
      throw new BadRequestException({ error: '得分点不存在', code: 'NOT_FOUND' });
    }
    const delta = dto.fullScore !== undefined ? Number(dto.fullScore) - Number(existing.fullScore) : 0;
    return this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      if (delta !== 0) {
        await this.scoreStandardValidator.assertPointsSumWithinMax(tx, itemId, Number(item.maxScore), delta);
      }
      return tx.bidScorePoint.update({
        where: { id: pointId },
        data: {
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.fullScore !== undefined && { fullScore: dto.fullScore }),
          ...(dto.seq !== undefined && { seq: dto.seq }),
          ...(dto.evidenceHint !== undefined && { evidenceHint: dto.evidenceHint }),
          ...(dto.remark !== undefined && { remark: dto.remark }),
          ...(dto.objective !== undefined && { objective: dto.objective }),
          ...(dto.linkedRequirementIds !== undefined && { linkedRequirementIds: dto.linkedRequirementIds }),
        },
      });
    });
  }

  async deleteScorePoint(projectId: string, itemId: string, pointId: string) {
    await this.assertScoreItemInProject(projectId, itemId);
    const existing = await this.prisma.bidScorePoint.findFirst({ where: { id: pointId, scoreItemId: itemId } });
    if (!existing) {
      throw new BadRequestException({ error: '得分点不存在', code: 'NOT_FOUND' });
    }
    return this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      return tx.bidScorePoint.delete({ where: { id: pointId } });
    });
  }

  /** 批量导入得分点（管理员审核 AI 建议后）。复用 assertScoreItemInProject 做归属 + 阶段锁校验。 */
  async batchCreateScorePoints(projectId: string, itemId: string, dto: BatchCreateScorePointsDto) {
    const item = await this.assertScoreItemInProject(projectId, itemId);
    const delta = dto.points.reduce((s, p) => s + Number(p.fullScore), 0);
    return this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      // 修改作废已发布状态（开标前可改，需重新发布）
      await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
      await this.scoreStandardValidator.assertPointsSumWithinMax(tx, itemId, Number(item.maxScore), delta);
      return tx.bidScorePoint.createMany({
        data: dto.points.map((p) => ({
          scoreItemId: itemId,
          name: p.name,
          fullScore: p.fullScore,
          evidenceHint: p.evidenceHint ?? null,
          remark: p.remark ?? null,
          evidenceSection: p.evidenceSection ?? null,
          confidence: p.confidence ?? null,
          objective: p.objective ?? true,
          ...(p.linkedRequirementIds !== undefined && { linkedRequirementIds: p.linkedRequirementIds }),
        })),
      });
    });
  }

  /**
   * 得分点↔招标条款映射（独立于发布锁）。
   * 仅 linkedRequirementIds 指引元数据，不参与评分计算；管理端即便评分标准已发布、
   * 专家已开始打分，仍可维护映射。
   */
  async updateLinkedRequirements(projectId: string, itemId: string, pointId: string, linkedRequirementIds: string[]) {
    const point = await this.prisma.bidScorePoint.findFirst({
      where: { id: pointId, scoreItem: { id: itemId, projectId } },
    });
    if (!point) throw new BadRequestException({ error: '得分点不存在', code: 'NOT_FOUND' });
    return this.prisma.bidScorePoint.update({
      where: { id: pointId },
      data: { linkedRequirementIds },
    });
  }

  /**
   * Phase 1：列出本项目招标条款（来源 AiBidAnalysisTask.requirements，与条款响应核对同源）。
   * 返回扁平化 [{requirementId, category, tenderContent, isStarred}] 供管理端映射多选。
   */
  async getTenderRequirements(projectId: string) {
    const task = await this.prisma.aiBidAnalysisTask.findUnique({
      where: { projectId },
      select: { requirements: true },
    });
    const req = (task?.requirements ?? null) as
      | {
          qualificationRequirements?: Array<{ id: string; content: string }>;
          technicalRequirements?: Array<{ id: string; content: string; isStarred?: boolean }>;
          commercialRequirements?: Array<{ id: string; content: string }>;
        }
      | null;
    if (!req) return [];
    const out: Array<{ requirementId: string; category: 'qualification' | 'technical' | 'commercial'; tenderContent: string; isStarred: boolean }> = [];
    const seen = new Set<string>();
    for (const r of req.qualificationRequirements ?? []) {
      if (r.id && !seen.has(r.id)) { seen.add(r.id); out.push({ requirementId: r.id, category: 'qualification', tenderContent: r.content ?? '', isStarred: false }); }
    }
    for (const r of req.technicalRequirements ?? []) {
      if (r.id && !seen.has(r.id)) { seen.add(r.id); out.push({ requirementId: r.id, category: 'technical', tenderContent: r.content ?? '', isStarred: !!r.isStarred }); }
    }
    for (const r of req.commercialRequirements ?? []) {
      if (r.id && !seen.has(r.id)) { seen.add(r.id); out.push({ requirementId: r.id, category: 'commercial', tenderContent: r.content ?? '', isStarred: false }); }
    }
    return out;
  }

  /** 应用标准评分模板（幂等：按 name 去重，已存在的项不重复创建）。立即解除新建项目的评标死锁。 */
  async applyScoreItemTemplate(projectId: string, actor: { userId: string; role: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true, evaluationMethod: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);

    // P2: 按评标办法选择模板(默认综合评估法)
    const evalMethod = (project.evaluationMethod as any) || 'comprehensive';
    const templateRaw = getScoreTemplate(evalMethod);
    const TEMPLATE: Array<{ category: ScoreCategory; name: string; maxScore: number }> = templateRaw.map(t => ({
      category: t.category as ScoreCategory,
      name: t.name,
      maxScore: t.maxScore,
    }));

    const existing = await this.prisma.bidScoreItem.findMany({ where: { projectId }, select: { name: true } });
    const existingNames = new Set(existing.map(e => e.name));
    const toCreate = TEMPLATE.filter(t => !existingNames.has(t.name));

    if (toCreate.length > 0) {
      const result = `应用标准模板，新增 ${toCreate.length} 项`;
      await this.prisma.$transaction(async (tx) => {
        await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
        // 修改作废已发布状态（开标前可改，需重新发布）
        await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
        await tx.bidScoreItem.createMany({
          data: toCreate.map(t => ({ projectId, category: t.category, name: t.name, maxScore: t.maxScore })),
        });
        await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', result);
      });
      this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '编制评分标准', target: project.name, result, riskFlag: '无' });
    }
    return this.listScoreItems(projectId);
  }

  /** 发布评分标准:校验完整性 → 置 publishedAt（定稿标记；开标前仍可修改，修改即作废发布）。 */
  async publishScoreStandard(projectId: string, actor: { userId: string; role: string; username: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, scoreStandardPublishedAt: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);
    if (project.scoreStandardPublishedAt) {
      throw new ConflictException({ error: '评分标准已发布,不可重复发布', code: 'SCORE_STANDARD_ALREADY_PUBLISHED' });
    }
    await this.scoreStandardValidator.assertScoreStandardComplete(projectId);

    const updated = await this.prisma.$transaction(async (tx) => {
      // P2：行锁 + 事务内复查 publishedAt，消除并发双发布竞态
      await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
      const locked = await tx.bidProject.findUnique({ where: { id: projectId }, select: { scoreStandardPublishedAt: true } });
      if (locked?.scoreStandardPublishedAt) {
        throw new ConflictException({ error: '评分标准已发布,不可重复发布', code: 'SCORE_STANDARD_ALREADY_PUBLISHED' });
      }
      const result = await tx.bidProject.update({
        where: { id: projectId },
        data: { scoreStandardPublishedAt: new Date() },
      });
      await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', '发布评分标准');
      return result;
    });
    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '编制评分标准', target: project.name, result: '发布评分标准', riskFlag: '无' });
    return updated;
  }

  /* ── 评分模板（用户保存的整套评分标准，跨项目复用）── */

  async saveScoreTemplate(projectId: string, name: string, userId?: string, username?: string) {
    // U6（2026-11-23）：同名同创建者（公共模板 createdById=null 同判）→ 409，防模板列表重名堆积
    const dup = await this.prisma.scoreTemplate.findFirst({
      where: { name, createdById: userId ?? null },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({
        error: '同名评分模板已存在，请更换名称或先删除旧模板',
        code: 'TEMPLATE_NAME_EXISTS',
      });
    }
    const items = await this.prisma.bidScoreItem.findMany({
      where: { projectId },
      include: { points: { orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }] } },
      orderBy: { createdAt: 'asc' },
    });
    if (items.length === 0) {
      throw new BadRequestException({ error: '当前项目尚无评分项，无法保存为模板', code: 'EMPTY' });
    }
    // A-147：维度服务端自动快照（防篡改，不让用户填）——采购方式取 BidProject，
    // 项目类型经 projectManagementItem 关联取 PMI.procurementCategory；无关联/无项目时为 null（通用模板）
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { procurementMethod: true, projectManagementItem: { select: { procurementCategory: true } } },
    });
    const payload = {
      items: items.map((it) => ({
        category: it.category,
        name: it.name,
        maxScore: Number(it.maxScore),
        scoringCriteria: it.scoringCriteria,
        evidenceHint: it.evidenceHint,
        points: it.points.map((p) => ({
          name: p.name,
          fullScore: Number(p.fullScore),
          evidenceHint: p.evidenceHint,
          remark: p.remark,
          objective: p.objective,
        })),
      })),
    };
    return this.prisma.scoreTemplate.create({

      data: {
        name, payload: payload as any, createdById: userId ?? null, createdByName: username ?? null,
        procurementMethod: project?.procurementMethod ?? null,
        projectCategory: project?.projectManagementItem?.procurementCategory ?? null,
      },
    });
  }

  /**
   * A-147：维度可选过滤——传任一维度时该维度上「通用（null）+ 精确匹配」都放行（跨方式复用合法，
   * 选择器过滤只是控制面）；不传任何维度 = 现状全量。与 userId 归属过滤（OR 我的+公共）AND 组合。
   */
  async listScoreTemplates(userId?: string, procurementMethod?: string, projectCategory?: string) {
    const where: Prisma.ScoreTemplateWhereInput = {};
    if (userId) {
      where.OR = [{ createdById: userId }, { createdById: null }];
    }
    const pm = procurementMethod || undefined;
    const pc = projectCategory || undefined;
    if (pm || pc) {
      where.AND = [
        ...(pm ? [{ OR: [{ procurementMethod: null }, { procurementMethod: pm }] }] : []),
        ...(pc ? [{ OR: [{ projectCategory: null }, { projectCategory: pc }] }] : []),
      ];
    }
    return this.prisma.scoreTemplate.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, name: true, createdById: true, createdByName: true, createdAt: true,
        procurementMethod: true, projectCategory: true,
        // Task 11：列表连带载荷（模板 JSON 很小）——local 草稿侧应用模板直接用 payload 合入，
        // 免去逐模板取详情的端点
        payload: true,
      },
    });
  }

  async applyScoreTemplateById(projectId: string, templateId: string, actor: { userId: string; role: string }) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.assertScoreItemsEditable(projectId, project.stage);

    const tpl = await this.prisma.scoreTemplate.findUnique({ where: { id: templateId } });
    if (!tpl) throw new BadRequestException({ error: '模板不存在', code: 'NOT_FOUND' });

    const payload = tpl.payload as {
      items: Array<{
        category: ScoreCategory;
        name: string;
        maxScore: number;
        scoringCriteria?: string | null;
        evidenceHint?: string | null;
        points?: Array<{ name: string; fullScore: number; evidenceHint?: string | null; remark?: string | null; objective?: boolean }>;
      }>;
    };
    // B1: 通过性类别 maxScore 必须为 0
    for (const it of payload.items) {
      this.scoreStandardValidator.assertPassFailMaxScore(it.category, it.maxScore);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await this.reassertScoreItemsEditableInTx(tx, projectId); // P1-17：事务内复查
      const existing = await tx.bidScoreItem.findMany({ where: { projectId }, select: { name: true } });
      const existingNames = new Set(existing.map((e) => e.name));
      const toCreate = payload.items.filter((it) => !existingNames.has(it.name));

      for (const it of toCreate) {
        const item = await tx.bidScoreItem.create({
          data: {
            projectId, category: it.category, name: it.name, maxScore: it.maxScore,
            // Task 11：模板载荷的项级细则/要点随行落库（此前静默丢弃）
            scoringCriteria: it.scoringCriteria ?? null,
            evidenceHint: it.evidenceHint ?? null,
          },
        });
        if (it.points && it.points.length > 0) {
          await tx.bidScorePoint.createMany({
            data: it.points.map((p) => ({
              scoreItemId: item.id,
              name: p.name,
              fullScore: p.fullScore,
              evidenceHint: p.evidenceHint ?? null,
              remark: p.remark ?? null,
              objective: p.objective ?? true,
            })),
          });
        }
        // P0-A：模板得分点 ΣfullScore 不得超过该项满分（不变量），违反则整体回滚
        await this.scoreStandardValidator.assertPointsSumWithinMax(tx, item.id, Number(it.maxScore), 0);
      }

      if (toCreate.length > 0) {
        // 修改作废已发布状态（开标前可改，需重新发布）
        await tx.bidProject.update({ where: { id: projectId }, data: { scoreStandardPublishedAt: null } });
        await this.logScoreStdOp(tx, projectId, project.name, actor, '编制评分标准', `应用模板「${tpl.name}」新增 ${toCreate.length} 项`);
      }
      return toCreate.length;
    });

    this.gateway?.notifySupervisionLog(projectId, { role: '开标主持人', action: '编制评分标准', target: project.name, result: `应用模板「${tpl.name}」`, riskFlag: '无' });
    return this.listScoreItems(projectId);
  }

  async deleteScoreTemplate(templateId: string, userId?: string, role?: string) {
    const tpl = await this.prisma.scoreTemplate.findUnique({
      where: { id: templateId },
      select: { id: true, createdById: true },
    });
    if (!tpl) throw new BadRequestException({ error: '模板不存在', code: 'NOT_FOUND' });
    // P2：公共模板（createdById=null）仅管理员可删；私有模板仅创建者或管理员可删
    const isAdmin = role === 'admin' || role === 'bid_host';
    if (tpl.createdById === null) {
      if (!isAdmin) throw new ForbiddenException({ error: '公共模板仅管理员可删除', code: 'FORBIDDEN' });
    } else if (tpl.createdById !== userId && !isAdmin) {
      throw new ForbiddenException({ error: '只能删除自己保存的模板', code: 'FORBIDDEN' });
    }
    await this.prisma.scoreTemplate.delete({ where: { id: templateId } });
    return { deleted: true };
  }
}
