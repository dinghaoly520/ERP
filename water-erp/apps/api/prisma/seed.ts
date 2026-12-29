/**
 * Seed —— 从 prisma/seed-data/*.json 重建数据库到一个固定快照状态。
 *
 * 工作方式
 *   1. 先 `TRUNCATE ... RESTART IDENTITY CASCADE` 清空全部业务表（与 _prisma_migrations 无关）；
 *   2. 再按外键依赖顺序 `createMany` 把 JSON 快照写回（空快照 `[]` 即空操作）。
 * 由此 seed 是幂等的：多次运行结果一致，始终复现同一份数据快照。
 *
 * 数据来源
 *   `npx tsx prisma/scripts/dump-seed.ts`  从真实库导出全部 28 张业务表为 seed-data/*.json。
 *   需要更新快照时：先改库，再重跑 dump-seed.ts，最后提交新的 JSON 文件即可。
 *
 * 账号说明
 *   seed 直接写回库中真实的 bcrypt 口令哈希；常用演示账号口令沿用 `<用户名>@2026`（见下方输出）。
 *   评审专家例外：seed 末尾会把用户名重置为专家姓名、口令置为身份证号（R2 2026-09-18；档案缺 idNumber 回退 `expert@2026`）。
 *
 * 注意（2026-11-16 快照瘦身裁定）
 *   业务演示数据（公告/投标项目/进度/评审/通知/工作安排等）已全部移出快照——
 *   种子只保留「账号 + 供应商 + 专家」基础库，重灌后业务面为空库起步、从零积累。
 *
 * 生产保护
 *   NODE_ENV=production 下默认拒绝执行（避免再次误清生产数据）；
 *   如确需执行，须显式设置 ALLOW_PROD_SEED=1。
 */
import { PrismaClient } from '@prisma/client';
import { SASAC_UNITS } from '@water-erp/shared';
import { readFileSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { hashSync } from 'bcryptjs';
import { GbCodeService } from '../src/common/gb-code.service';
import { backfillGbCodes } from '../src/common/gb-code.backfill';
import { sealPii, openPii, blindIndexPii } from '../src/common/crypto/sm-field-crypto';
import { sweepStaleActionableNotifications } from '../src/notification/stale-sweep';

const prisma = new PrismaClient();
const dataDir = join(__dirname, 'seed-data');

/** 读取一张表的 JSON 快照。 */
function load<T = Record<string, unknown>[]>(name: string): T {
  return JSON.parse(readFileSync(join(dataDir, `${name}.json`), 'utf-8')) as T;
}

// 所有业务表名（共 101 张，不含 Prisma 内部的 _prisma_migrations）。
const ALL_TABLES = [
  'Announcement', 'AnnouncementAttachment',
  'Attachment', 'AuditLog',
  'BidArchiveItem', 'BidClarification', 'BidDocument', 'BidDocumentAccess',
  'BidEvaluationResult', 'BidExpert', 'BidOpeningRecord', 'BidOpeningSession',
  'BidProject', 'BidScoreItem', 'BidScorePoint', 'BidScoreRecord',
  'BidSupervisionAnnotation', 'BidSupervisionLog', 'BidSupplier',

  'CaCertificate', 'CaSigningCertificateClaim',

  'ComplianceRule', 'Contact',
  'Department', 'DocumentChunk',
  'ExpertEvaluation', 'ExpertProfile', 'ExtractionTask',
  'FileAsset', 'ImportBatch',
  'KnowledgeBase', 'KnowledgeFile',
  'MonitorCamera', 'MonitorAccessToken', 'MonitorAccessLog', // 现场监控（种子不灌数据，登记只为重灌清库一致）
  'Notification', 'NotificationDeliveryLog',
  'PasswordChangeRequest', 'PasswordResetRequest',

  'ProcurementProject', 'ProcurementRound', 'Project',
  'ProjectManagementItem', 'ProjectManagementStage',
  'ReviewTask', 'RoundParticipant',
  'Supplier', 'SupplierBidSubmission',
  'SupplierBidIntent', 'SupplierBidNoShow',
  'SupplierCert', 'SupplierChangeRecord', 'SupplierClassification', 'SupplierContact',
  'SupplierEvaluation', 'SupplierQualification',
  'SystemConfig',
  'TenderDocumentHistory', 'TenderFieldSample',
  'User', 'UserSettings',
  'WorkArrangement', 'WorkArrangementDailyPlanCache',
  'WorkArrangementDependency', 'WorkArrangementNote', 'WorkArrangementTemplate',
  // @@map 表名（与模型名不同，TRUNCATE 需要实际 DB 表名）
  'ai_bid_analysis_tasks', 'ai_bid_reports',
  'ai_bidder_results', 'ai_concordance_results',
  'assistant_alerts', 'assistant_conversations', 'assistant_messages',
  'bid_requirement_reviews', 'bid_score_deltas',
  'ScoreTemplate',
  'OpeningHallMessage',
  'OpeningHallReadCursor',
  // 补录：迁移新增、此前未纳入 TRUNCATE 的业务表（2026-08-13 对齐 pg_tables 全量）
  'AttachmentVersion',
  'AwardLetterDelivery',
  'BidFileBackup',
  'BidInvalidBid',
  'BidMotion',
  'BidQuote',
  'BidRound',
  'BidScorePointDecision',
  'BidScoreRecordHistory',
  'BidScoreReview',
  'BidSignPacket',
  'BidSupplierNudge',
  'BidVote',
  'ChatMessage',
  'ExpertDispute',
  'ExpertMemo',
  'InvitationRsvp',
  'OperationLog',
  'QualificationAlertAck',
  'SupplierClassificationLink',
  'SupplierDocument',
  'SupplierFavorite',
  'SupplierInvitation',
  'SupplierSelectionHistory',
  // 资格条件条款流（2026-12-11）：公告的条款确认稿与供应商拟参与勾选留痕。两张都显式登记——
  // 留痕有意不挂外键（取消意向后须保留），级联清不到；漏登记则重灌种子后旧条款、旧留痕还在
  'AnnouncementQualificationClause',
  'SupplierIntentClauseAck',
] as const;

// 按外键依赖分层写入（父表在前）。空快照 createMany 等价于空操作。
const SEED_ORDER: ReadonlyArray<[tableName: string, delegate: keyof PrismaClient]> = [
  // Level 0 —— 无外键 / 独立表
  ['Department', 'department'],
  ['CaCertificate', 'caCertificate'],
  ['Announcement', 'announcement'],
  ['ScoreTemplate', 'scoreTemplate'],
  ['SystemConfig', 'systemConfig'],
  // Level 1 —— 依赖 Level 0
  ['User', 'user'],
  ['ProcurementProject', 'procurementProject'],
  ['FileAsset', 'fileAsset'],
  ['ExpertProfile', 'expertProfile'],
  ['Notification', 'notification'],
  ['Supplier', 'supplier'],
  ['SupplierCert', 'supplierCert'],
  ['BidSupplier', 'bidSupplier'],
  ['BidExpert', 'bidExpert'],
  ['BidScoreItem', 'bidScoreItem'],
  ['BidScorePoint', 'bidScorePoint'],
  ['BidOpeningSession', 'bidOpeningSession'],
  ['BidArchiveItem', 'bidArchiveItem'],
  ['ImportBatch', 'importBatch'],
  ['Project', 'project'],
  ['ProjectManagementItem', 'projectManagementItem'],
  // BidProject 依赖 ProjectManagementItem（projectManagementItemId）+ User（leaderUserId），须在其后
  ['BidProject', 'bidProject'],
  ['ProcurementRound', 'procurementRound'],
  ['KnowledgeBase', 'knowledgeBase'],
  // Level 2 —— 依赖 Level 1
  ['UserSettings', 'userSettings'],
  ['PasswordChangeRequest', 'passwordChangeRequest'],
  ['PasswordResetRequest', 'passwordResetRequest'],
  ['SupplierContact', 'supplierContact'],
  ['SupplierQualification', 'supplierQualification'],
  // 大岷管业固化（2026-10-19）：审批留痕/银行账户无旧快照文件，随供应商账号体系一并重灌；
  // TRUNCATE CASCADE 经 FK(→Supplier) 会清空，须显式入序（announcement_histories 无 FK 不在 CASCADE 波及面）
  ['SupplierApprovalRecord', 'supplierApprovalRecord'],
  ['SupplierBankAccount', 'supplierBankAccount'],
  ['SupplierEvaluation', 'supplierEvaluation'],
  ['SupplierChangeRecord', 'supplierChangeRecord'],
  ['SupplierBidSubmission', 'supplierBidSubmission'],
  ['BidScoreRecord', 'bidScoreRecord'],
  ['BidScoreDelta', 'bidScoreDelta'],
  ['BidOpeningRecord', 'bidOpeningRecord'],
  ['OpeningHallMessage', 'openingHallMessage'],
  ['OpeningHallReadCursor', 'openingHallReadCursor'],
  ['BidClarification', 'bidClarification'],
  ['BidSupervisionLog', 'bidSupervisionLog'],
  ['BidSupervisionAnnotation', 'bidSupervisionAnnotation'],
  ['BidDocument', 'bidDocument'],
  ['BidDocumentAccess', 'bidDocumentAccess'],
  ['BidRequirementReview', 'bidRequirementReview'],
  ['BidEvaluationResult', 'bidEvaluationResult'],
  ['AnnouncementAttachment', 'announcementAttachment'],
  ['NotificationDeliveryLog', 'notificationDeliveryLog'],
  ['AuditLog', 'auditLog'],
  ['AssistantConversation', 'assistantConversation'],
  ['AssistantAlert', 'assistantAlert'],
  ['AssistantMessage', 'assistantMessage'],
  ['ExpertEvaluation', 'expertEvaluation'],
  ['RoundParticipant', 'roundParticipant'],
  ['ProjectManagementStage', 'projectManagementStage'],
  ['WorkArrangement', 'workArrangement'],
  ['WorkArrangementTemplate', 'workArrangementTemplate'],
  ['Attachment', 'attachment'],
  ['KnowledgeFile', 'knowledgeFile'],
  ['ComplianceRule', 'complianceRule'],
  ['ReviewTask', 'reviewTask'],
  ['TenderFieldSample', 'tenderFieldSample'],
  ['TenderDocumentHistory', 'tenderDocumentHistory'],
  ['ExtractionTask', 'extractionTask'],
  ['DocumentChunk', 'documentChunk'],
  ['AiBidAnalysisTask', 'aiBidAnalysisTask'],
  // Level 3 —— 依赖 Level 2
  ['WorkArrangementDailyPlanCache', 'workArrangementDailyPlanCache'],
  ['WorkArrangementDependency', 'workArrangementDependency'],
  ['WorkArrangementNote', 'workArrangementNote'],
  ['AiBidderResult', 'aiBidderResult'],
  ['AiBidReport', 'aiBidReport'],
  ['AiConcordanceResult', 'aiConcordanceResult'],
];

async function main() {
  // 生产环境保护闸门：seed 会 TRUNCATE 全部业务表（已在历史上造成过一次误清事故），
  // 在 NODE_ENV=production 下必须显式设 ALLOW_PROD_SEED=1 才放行。
  // 开发环境（默认）不受影响。
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PROD_SEED !== '1') {
    throw new Error(
      '⛔ seed 脚本拒绝在生产环境执行（会 TRUNCATE 全部业务表）。\n' +
      '   如确需在生产环境重置数据，请显式设置 ALLOW_PROD_SEED=1 后重试。',
    );
  }
  console.log('▶ 清空业务表（TRUNCATE … RESTART IDENTITY CASCADE）');
  // 先探测数据库中实际存在的表，避免 schema 中有但迁移未创建导致 fail-fast
  const existingTables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename != '_prisma_migrations'`,
  );
  // pg_catalog 返回混合大小写的表名（Prisma 引号标识符），统一转小写再匹配
  const existingNames = new Set(existingTables.map((r) => r.tablename.toLowerCase()));
  const tablesToTruncate = ALL_TABLES.filter((t) => existingNames.has(t.toLowerCase()));
  const missing = ALL_TABLES.filter((t) => !existingNames.has(t.toLowerCase()));
  if (missing.length > 0) console.log(`  跳过 ${missing.length} 张未建表: ${missing.join(', ')}`);
  if (tablesToTruncate.length > 0) {
    const tableList = tablesToTruncate.map((t) => `"${t}"`).join(', ');
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE;`);
    console.log(`  已 TRUNCATE ${tablesToTruncate.length} 张表`);
  }

  // 种子快照存在循环外键（ProcurementProject ↔ BidProject 互相引用），
  // 无法纯拓扑排序。会话内切到 replica 角色 = 禁用所有 FK 触发器，允许任意顺序写入。
  // session 级别，连接释放自动恢复，无需手动 RESET。
  console.log('▶ 禁用外键检查（session_replication_role = replica）');
  await prisma.$executeRawUnsafe(`SET session_replication_role = replica;`);

  // ═══ PII 国密密封（等保+密评，2026-10-09）═══
  // 种子 JSON 的 PII 字段在 createMany 前统一密封落库 + 回填盲索引列，
  // 重建后库内即全密文（存量清除裁定：无明文兼容路径）。合成化 PII 见 seed-data（零号段显假）。
  const PII_SEAL_MAP: Record<string, Array<{ field: string; idx?: string }>> = {
    User: [{ field: 'email' }, { field: 'phone', idx: 'phoneIdx' }],
    ExpertProfile: [{ field: 'phone' }, { field: 'idNumber' }, { field: 'licenseNo' }],
    Supplier: [{ field: 'legalPersonIdCard', idx: 'legalPersonIdCardIdx' }, { field: 'legalPersonPhone' }],
    SupplierContact: [{ field: 'phone' }, { field: 'idCard', idx: 'idCardIdx' }, { field: 'email' }],
  };
  const sealSeedRows = (tableName: string, rows: Record<string, unknown>[]) => {
    const map = PII_SEAL_MAP[tableName];
    if (!map) return rows;
    for (const row of rows) {
      for (const { field, idx } of map) {
        const v = row[field];
        if (typeof v === 'string' && v !== '') {
          row[field] = sealPii(v);
          if (idx) row[idx] = blindIndexPii(v);
        }
      }
    }
    return rows;
  };

  console.log('▶ 按外键依赖顺序写入快照');
  for (const [tableName, delegate] of SEED_ORDER) {
    // 跳过数据库中不存在的表（Prisma schema 新增但迁移未建）
    if (!existingNames.has(tableName.toLowerCase())) {
      const rows = load(tableName) as Record<string, unknown>[];
      if (rows.length > 0) console.log(`    跳过 ${tableName}: ${rows.length} 行（表未建）`);
      continue;
    }
    const rows = sealSeedRows(tableName, load(tableName) as Record<string, unknown>[]);
    if (rows.length === 0) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (prisma[delegate] as any).createMany({ data: rows });
    console.log(`    ${tableName}: ${rows.length}`);
  }

  // ═══ 供应商编号序列对齐（CI/全新库） ═══
  // Supplier.json 灌入固定 SUP-00000N 编号但序列 supplier_no_seq 从 1 起——
  // 不对齐则新注册 nextval 撞已占编号（DUPLICATE_RECORD supplierNo）。
  // dev 库当年手工 setval 过；这里幂等自动对齐（任何全新环境一次到位）。
  try {
    await prisma.$executeRaw`
      SELECT setval('supplier_no_seq',
        GREATEST(
          (SELECT COALESCE(MAX(CAST(SUBSTRING("supplierNo" FROM 5) AS INTEGER)), 0) FROM "Supplier" WHERE "supplierNo" LIKE 'SUP-%')::INTEGER,
          (SELECT last_value::INTEGER FROM supplier_no_seq)
        )::INTEGER, true)
    `;
    console.log('    供应商编号序列已对齐（supplier_no_seq）');
  } catch (e) {
    console.warn(`    ⚠ 供应商编号序列对齐失败（不阻塞）: ${(e as Error).message}`);
  }

  // ═══ 评审专家凭据规整 ═══
  // 真实库导出的专家用户名是编号（如 a000912）、口令为真实库哈希（本地不知明文）。
  // 统一重置为：用户名 = 专家姓名（displayName），口令 = 身份证号（R2，2026-09-18 身份核验设计）；
  // 档案无身份证号时回退 expert@2026（存量 ExpertProfile 导出暂无 idNumber，回退为主）。
  // 幂等：每次 seed 后专家凭据恒为此状态，即便从真实库重新 dump 也能自动修复。
  console.log('▶ 规整评审专家凭据（用户名=姓名，口令=身份证号；缺失回退 expert@2026）');
  const FALLBACK_EXPERT_PW = 'expert@2026';
  const pwHashCache = new Map<string, string>();
  const hashOf = (pw: string) => {
    let h = pwHashCache.get(pw);
    if (!h) { h = hashSync(pw, 10); pwHashCache.set(pw, h); }
    return h;
  };
  const experts = await prisma.user.findMany({
    where: { role: 'bid_expert' },
    include: { expertProfile: { select: { idNumber: true } } },
  });
  let renamed = 0;
  let passwordOnly = 0;
  let conflictSkipped = 0;
  let idNumberPw = 0;
  let fallbackPw = 0;
  for (const u of experts) {
    // idNumber 密文落库 → 口令源取拆封明文（占位串 111111111111111111 = 演示口令）
    const idNumber = openPii(u.expertProfile?.idNumber ?? '')?.trim() ?? '';
    const password = idNumber || FALLBACK_EXPERT_PW;
    if (idNumber) idNumberPw++; else fallbackPw++;
    const pwHash = hashOf(password);
    const targetUsername = (u.displayName ?? '').trim() || u.username;
    if (targetUsername === u.username) {
      await prisma.user.update({ where: { id: u.id }, data: { passwordHash: pwHash } });
      passwordOnly++;
      continue;
    }
    const occupied = await prisma.user.findFirst({ where: { username: targetUsername } });
    if (occupied && occupied.id !== u.id) {
      console.warn(`  ⚠ 「${targetUsername}」已被占用，专家 ${u.username} 保留原用户名，仅重置口令`);
      await prisma.user.update({ where: { id: u.id }, data: { passwordHash: pwHash } });
      conflictSkipped++;
      continue;
    }
    await prisma.user.update({
      where: { id: u.id },
      data: { username: targetUsername, passwordHash: pwHash },
    });
    renamed++;
  }
  console.log(`    专家 ${experts.length} 名：重命名 ${renamed}、仅改口令 ${passwordOnly}、冲突跳过 ${conflictSkipped}`);
  console.log(`    口令来源：身份证号 ${idNumberPw} 名、回退 ${FALLBACK_EXPERT_PW} ${fallbackPw} 名（档案缺 idNumber——:3005 专家库待补录）`);

  // ═══ 供应商凭据规整 ═══
  // 与专家规整同理：供应商用户名原始为统一社会信用代码/短码（如 s9151…、supplier1、huaxi），不便演示。
  // 统一重置为：用户名 = 关联 Supplier.name（公司名），口令 = supplier@2026。
  // 幂等：每次 seed 后供应商凭据恒为此状态，即便从真实库重新 dump 也能自动修复。
  console.log('▶ 规整供应商凭据（用户名=公司名，口令 supplier@2026）');
  const supplierHash = hashSync('supplier@2026', 10);
  const supplierNameByUserId = new Map(
    (await prisma.supplier.findMany({ select: { userId: true, name: true } })).map((s) => [s.userId, s.name]),
  );
  const supplierUsers = await prisma.user.findMany({ where: { role: 'supplier' } });
  let supRenamed = 0;
  let supPasswordOnly = 0;
  let supConflictSkipped = 0;
  let supNoCompany = 0;
  for (const u of supplierUsers) {
    const companyName = supplierNameByUserId.get(u.id);
    if (!companyName) {
      supNoCompany++;
      continue;
    }
    const targetUsername = companyName.trim();
    if (targetUsername === u.username) {
      await prisma.user.update({ where: { id: u.id }, data: { passwordHash: supplierHash } });
      supPasswordOnly++;
      continue;
    }
    const occupied = await prisma.user.findFirst({
      where: { username: targetUsername, role: 'supplier', NOT: { id: u.id } },
    });
    if (occupied) {
      console.warn(`  ⚠ 「${targetUsername}」已被占用，供应商 ${u.username} 保留原用户名，仅重置口令`);
      await prisma.user.update({ where: { id: u.id }, data: { passwordHash: supplierHash } });
      supConflictSkipped++;
      continue;
    }
    await prisma.user.update({
      where: { id: u.id },
      data: { username: targetUsername, passwordHash: supplierHash },
    });
    supRenamed++;
  }
  console.log(`    供应商 ${supplierUsers.length} 名：重命名 ${supRenamed}、仅改口令 ${supPasswordOnly}、冲突跳过 ${supConflictSkipped}、无公司名跳过 ${supNoCompany}`);

  // ═══ 「陈源远」账号口令规整（冗余保护）═══
  // User.json 的 passwordHash 已修正为「陈源远@2026」的正确 bcrypt。
  // 此 override 保留作 belt-and-suspenders：防止有人误改 User.json hash 时 seed 仍能保证可登录。
  console.log('▶ 规整「陈源远」账号口令（陈源远@2026）');
  const staffHash = hashSync('陈源远@2026', 10);
  const staffUsers = await prisma.user.findMany({ where: { username: '陈源远' } });
  for (const u of staffUsers) {
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: staffHash } });
  }
  console.log(`    陈源远 ${staffUsers.length} 个账号口令已重置`);

  // ═══ 内部管理账号口令规整（与 ACCOUNTS.md「<用户名>@2026」约定一致，使 :3005 有可登录的 leader/staff）═══
  console.log('▶ 规整内部管理账号口令（Swhi-CGZX-00~10 + admin）');
  for (let i = 0; i <= 10; i++) {
    const uname = `Swhi-CGZX-${String(i).padStart(2, '0')}`;
    await prisma.user.updateMany({
      where: { username: uname },
      data: { passwordHash: hashSync(`${uname}@2026`, 10) },
    });
  }
  // admin 亦在列：tender-review 规则管理（AdminGuard）需 admin 角色
  await prisma.user.updateMany({
    where: { username: 'Swhi-CGZX-admin' },
    data: { passwordHash: hashSync('Swhi-CGZX-admin@2026', 10) },
  });
  // 招标文档专项账号（workbench-profiles.ts 配置其落地页与导航，需可登录演示）
  await prisma.user.updateMany({
    where: { username: 'SWDG-01' },
    data: { passwordHash: hashSync('SWDG-01@2026', 10) },
  });

  // ═══ 新增「开标主持人」bid_host 账号（演示 :3007 硬分流，与陈源远形成两个可指派对象）═══
  console.log('▶ 创建「开标主持人」bid_host 账号（口令 开标主持人@2026）');
  const hostAssgnHash = hashSync('开标主持人@2026', 10);
  await prisma.user.upsert({
    where: { username_role: { username: '开标主持人', role: 'bid_host' } },
    update: { passwordHash: hostAssgnHash, isActive: true, displayName: '开标主持人' },
    create: {
      username: '开标主持人',
      displayName: '开标主持人',
      role: 'bid_host',
      isActive: true,
      passwordHash: hostAssgnHash,
    },
  });

  // ═══ 移动驾驶舱门户（:3011）演示账号：admin/admin123，role=admin（全部公司视角）═══
  console.log('▶ 创建移动驾驶舱演示账号（admin / admin123）');
  await prisma.user.upsert({
    where: { username_role: { username: 'admin', role: 'admin' } },
    update: { passwordHash: hashSync('admin123', 10), isActive: true, displayName: '王华董事长' },
    create: {
      username: 'admin',
      displayName: '王华董事长',
      role: 'admin',
      isActive: true,
      passwordHash: hashSync('admin123', 10),
    },
  });

  // ═══ admin 加密证书 bootstrap（口径同步：src/common/crypto/admin-keystore.service.ts）═══
  // 全新库 seed 后无 active 证书；运行中 API 不重启则供应商取 admin-cert 409
  // （ensureBootstrap 仅在 API 启动时执行）。seed 内不引 Nest service——内联同一口径：
  // SM2 生成 → create(active:true, certDn 与 ADMIN_CERT_DN 一致) → 私钥写 keystore/<id>（0600）。
  // 已有 active 则跳过（幂等）。keystore 默认目录 <api>/.data/admin-keystore（本文件位于
  // <api>/prisma，'../' 与 service 的 '../../../' 解析同归 <api> 包根；dir 权限/写盘参数同 service）。
  console.log('▶ admin 加密证书 bootstrap');
  const adminCertCount = await prisma.adminEncryptionCert.count({ where: { active: true } });
  if (adminCertCount === 0) {
    const { sm2 } = require('sm-crypto');
    const kp = sm2.generateKeyPairHex();
    const cert = await prisma.adminEncryptionCert.create({
      data: { publicKey: kp.publicKey, certDn: 'CN=蜀水云采-管理方加密证书', active: true },
    });
    const keystoreDir = process.env.ADMIN_KEYSTORE_DIR ?? join(__dirname, '../.data/admin-keystore');
    mkdirSync(keystoreDir, { recursive: true, mode: 0o700 });
    const certFile = join(keystoreDir, cert.id);
    writeFileSync(certFile, kp.privateKey, { mode: 0o600 });
    chmodSync(certFile, 0o600);
    console.log(`    生成 active 证书 ${cert.id}，私钥 → ${certFile}`);
  } else {
    console.log(`    已有 ${adminCertCount} 张 active 证书，跳过（幂等）`);
  }

  // ═══ 重建公司归属（公司级数据隔离，2026-08-20）═══
  // TRUNCATE+JSON 重载会清空 companyId（快照无此字段）——重种子后必须重建，否则隔离体系塌掉：
  // 有主数据按创建人回填；种子演示数据（公告等无作者）统一归设计院本部，保证演示门户不空。
  {
    const SEED_COMPANIES = [
      { id: 'co-swhi-sjy', name: '四川水发勘测设计研究有限公司', shortName: '设计院', code: 'SWHI' },
      { id: 'co-swhi-js', name: '四川水发建设有限公司', shortName: '建设', code: 'SFJS' },
      { id: 'co-swhi-tz', name: '四川水发投资有限公司', shortName: '投资', code: 'SFTZ' },
      { id: 'co-swdg-jt', name: '四川省水利发展集团有限公司', shortName: '集团本部', code: 'SWDG' },
      // 专家库 180 名单的后 4 家公司（2026-10-19 换血；2026-10-21 固化——1.45 专家重建依赖其 companyId）
      { id: 'co-swhi-ny', name: '四川水发能源开发有限公司', shortName: '能源', code: 'SFNY' },
      { id: 'co-swhi-tzk', name: '四川省亭子口灌区建设开发有限公司', shortName: '亭子口', code: 'TZK' },
      { id: 'co-swhi-xjb', name: '四川省向家坝灌区建设开发有限责任公司', shortName: '向家坝', code: 'XJB' },
      { id: 'co-swhi-ydm', name: '四川省引大济岷水资源开发有限公司', shortName: '引大', code: 'YDJM' },
      // 大岷管业（2026-10-19 固化）：供应商快照 companyId 指向此 id，全新库须先 upsert
      // 否则 SupplierCompanyLink 回填 FK 违反（companies 表不在 TRUNCATE 清单、全新库为空）
      { id: 'cmumahxdp05tpuuz5nqqr75p8', name: '四川水网大岷管业有限公司', shortName: '大岷', code: 'DMGY' },
    ] as const;
    for (const c of SEED_COMPANIES) {
      await prisma.company.upsert({ where: { name: c.name }, update: { shortName: c.shortName, code: c.code }, create: { ...c } });
    }
    // 集团全级次企业名单（62 家）全量入主数据（2026-11-10）：注册页名单与 Company 表对齐——
    // 专家导入归属面板/公司选择器读 DB 主数据，缺档公司无从选择。置于 SEED_COMPANIES 之后：
    // 8 家 curated 公司（shortName/项目编号前缀 code）先建档，此处 update:{} 只补缺不覆盖
    for (const u of SASAC_UNITS) {
      await prisma.company.upsert({ where: { name: u.name }, update: {}, create: { name: u.name } });
    }
    const sjy = await prisma.company.findUniqueOrThrow({ where: { id: 'co-swhi-sjy' } });

    // 1) User：按 company 文本挂 id
    const users = await prisma.user.findMany({ select: { id: true, company: true } });
    const companyByName = new Map((await prisma.company.findMany()).map((c) => [c.name, c.id]));
    let userLinked = 0;
    for (const u of users) {
      const cid = u.company ? companyByName.get(u.company) ?? null : null;
      if (cid) { await prisma.user.update({ where: { id: u.id }, data: { companyId: cid } }); userLinked++; }
    }

    // 1.45) 评审专家库整体重建（2026-10-19 换血；2026-10-21 固化入 seed——此前仅直插 dev 库，重灌即回退）
    //   唯一来源 seed-data/ExpertLibrary.json（180 名、8 家公司）；User.json/ExpertProfile.json 快照的
    //   旧 187 名专家不再是专家来源（此处清空后按名单重建，勿再从快照恢复专家——CLAUDE.md 口径）：
    //   用户名=姓名、口令=身份证号、entryStatus=ACTIVE、公司直挂 companyId、职务建 Department、
    //   原表单位入 employer、PII（email/phone/idNumber）同 PII_SEAL_MAP 口径密封。
    {
      console.log('▶ 重建评审专家库（ExpertLibrary.json 名单；清空旧快照专家）');
      // 子表先清（BidExpert 级联链上的评分/条款评审/备忘）；ExpertProfile/Notification 须显式删——
      // seed 会话 session_replication_role=replica 禁用 FK 触发器，User deleteMany 的级联不会生效，
      // 不显式删会留孤儿（旧 187 档案+其通知，userId 指向已删用户）
      await prisma.bidScorePointDecision.deleteMany({});
      await prisma.bidScoreRecord.deleteMany({});
      await prisma.bidScoreReview.deleteMany({});
      await prisma.bidRequirementReview.deleteMany({});
      await prisma.expertMemo.deleteMany({});
      await prisma.bidExpert.deleteMany({});
      await prisma.expertProfile.deleteMany({ where: { user: { role: 'bid_expert' } } });
      await prisma.notification.deleteMany({ where: { user: { role: 'bid_expert' } } });
      const oldExperts = await prisma.user.deleteMany({ where: { role: 'bid_expert' } });
      interface ExpertLibEntry {
        seq: number; name: string; gender: string; education: string; specialty: string;
        title: string; qualifications?: string; employer: string; company: string; department: string;
        phone: string; idNumber: string; email: string; entryDate: string;
      }
      const library = load<ExpertLibEntry[]>('ExpertLibrary');
      const companyAll = new Map((await prisma.company.findMany({ select: { id: true, name: true } })).map((c) => [c.name, c.id]));
      const deptByName = new Map((await prisma.department.findMany({ select: { id: true, name: true } })).map((d) => [d.name, d.id]));
      let rebuilt = 0;
      for (const e of library) {
        const companyId = companyAll.get(e.company);
        if (!companyId) throw new Error(`ExpertLibrary 公司未在 SEED_COMPANIES 建档：${e.company}`);
        let departmentId = e.department ? deptByName.get(e.department) : undefined;
        if (e.department && !departmentId) {
          const d = await prisma.department.create({ data: { name: e.department } });
          deptByName.set(d.name, d.id);
          departmentId = d.id;
        }
        const u = await prisma.user.create({
          data: {
            username: e.name,
            displayName: e.name,
            role: 'bid_expert',
            passwordHash: hashOf(e.idNumber),
            email: e.email ? sealPii(e.email) : null,
            company: e.company,
            companyId,
            departmentId: departmentId ?? null,
            departmentName: e.department ?? null,
            isActive: true,
          },
        });
        await prisma.expertProfile.create({
          data: {
            userId: u.id,
            specialty: e.specialty,
            title: e.title || null,
            qualifications: e.qualifications || null,
            employer: e.employer,
            education: e.education,
            phone: e.phone ? sealPii(e.phone) : null,
            idNumber: sealPii(e.idNumber),
            entryStatus: 'ACTIVE',
            availability: '可用',
            // notes 不再写「原表单位」——employer 已承载（2026-11-04：notes 让位人工备注，
            // AI 综合评价走独立字段 aiEvaluation，重跑 seed 不回流旧文案）
          },
        });
        rebuilt++;
      }
      console.log(`    旧快照专家清空 ${oldExperts.count} 名；ExpertLibrary 重建 ${rebuilt} 名`);
    }

    // 1.45b) 内部员工部门按专家归属分发（2026-11-02 部门公司隔离初始数据）：
    //   专家名录携带的组织部门（原表单位/部门列）是各公司唯一可得的真实部门来源——
    //   按专家归属公司分发出 companyId 部门行（专家引用的 null 行保持不动，专家域自治）；
    //   职务杂糅名（以 部长/副部长/主任/副主任/岗 等结尾）不是部门，跳过。
    {
      const POSITION_SUFFIX = /(部长|副部长|主任|副主任|岗|总经理|经理|书记|主席|总工程师)$/;
      const expertDepts = await prisma.user.findMany({
        where: { role: 'bid_expert', companyId: { not: null }, departmentId: { not: null } },
        select: { companyId: true, department: { select: { name: true } } },
      });
      const pairs = new Set<string>();
      for (const e of expertDepts) {
        const name = e.department?.name?.trim();
        if (!name || !e.companyId || POSITION_SUFFIX.test(name)) continue;
        pairs.add(`${e.companyId}\u0000${name}`);
      }
      let distributed = 0;
      for (const pair of pairs) {
        const [companyId, name] = pair.split('\u0000');
        const existing = await prisma.department.findFirst({ where: { companyId, name }, select: { id: true } });
        if (existing) continue;
        await prisma.department.create({ data: { name, companyId } });
        distributed++;
      }
      console.log(`    内部员工部门按专家归属分发：${distributed} 条（职务杂糅名已过滤）`);
    }

    // 1.5) 专家（bid_expert）：快照无公司归属——统一归设计院本部（专家库公司隔离 2026-09-24，
    //      与存量回填脚本 scripts/backfill-expert-company.ts 同口径；后续新增专家由录入链路自操作人快照）
    const expertBackfill = await prisma.user.updateMany({
      where: { role: 'bid_expert', companyId: null },
      data: { companyId: sjy.id, company: sjy.name },
    });
    console.log(`    专家归属重建：${expertBackfill.count} 名 → 设计院本部`);

    // 1.55) 供应商：快照无公司归属（Supplier.json 早于归属必填语义）——统一归设计院本部
    //       （供应商库公司隔离 2026-09-26 与专家库同口径；注册链路 resolveSupplierCompany
    //        已强制归属，后续新增不受此段影响；否则非 admin 的供应商库/KPI 全为空集）
    const supplierBackfill = await prisma.supplier.updateMany({
      where: { companyId: null },
      data: { companyId: sjy.id, companyName: sjy.name },
    });
    console.log(`    供应商归属重建：${supplierBackfill.count} 家 → 设计院本部`);

    // ── 供应商多公司归属 link 回填（2026-10-16，幂等）──
    {
      const anchored = await prisma.supplier.findMany({
        where: { companyId: { not: null } },
        select: { id: true, companyId: true, createdAt: true },
      });
      for (const s of anchored) {
        await prisma.supplierCompanyLink.upsert({
          where: { supplierId_companyId: { supplierId: s.id, companyId: s.companyId! } },
          create: {
            supplierId: s.id, companyId: s.companyId!,
            status: 'APPROVED', appliedAt: s.createdAt,
          },
          update: {},
        });
      }
      console.log(`供应商归属 link 回填 ${anchored.length} 条`);
    }

    // 2) 四张业务表：按创建人回填；无主的种子演示数据归设计院
    const userCompany = new Map(users.map((u) => [u.id, companyByName.get(u.company ?? '') ?? sjy.id]));
    const tables = [
      { delegate: 'projectManagementItem', ownerField: 'createdById' },
      { delegate: 'procurementProject', ownerField: 'creatorId' },
      { delegate: 'procurementRound', ownerField: 'createdById' },
      { delegate: 'announcement', ownerField: 'authorId' },
    ] as const;
    for (const tb of tables) {
      const rows = await (prisma as any)[tb.delegate].findMany({ select: { id: true, [tb.ownerField]: true, companyId: true } });
      for (const r of rows) {
        if (r.companyId) continue;
        const owner = r[tb.ownerField];
        const cid = owner ? userCompany.get(owner) ?? sjy.id : sjy.id;
        const c = cid === sjy.id ? sjy : { id: cid, name: [...companyByName.entries()].find(([, id]) => id === cid)?.[0] ?? sjy.name };
        await (prisma as any)[tb.delegate].update({ where: { id: r.id }, data: { companyId: cid, companyName: c.name } });
      }
    }
    // 3) BidProject：无创建人字段——先经关联 PMI 推导，再归设计院兜底
    const bpRows = await prisma.bidProject.findMany({ select: { id: true, projectManagementItemId: true, companyId: true } });
    for (const b of bpRows) {
      if (b.companyId) continue;
      let cid = sjy.id, cname = sjy.name;
      if (b.projectManagementItemId) {
        const m = await prisma.projectManagementItem.findUnique({ where: { id: b.projectManagementItemId }, select: { companyId: true, companyName: true } });
        if (m?.companyId) { cid = m.companyId; cname = m.companyName ?? sjy.name; }
      }
      await prisma.bidProject.update({ where: { id: b.id }, data: { companyId: cid, companyName: cname } });
    }

    console.log(`▶ 公司归属重建: User ${userLinked}/${users.length} 挂靠；业务表全量归属（无主种子归设计院）`);
  }

  const counts = {
    用户: await prisma.user.count(),
    供应商: await prisma.supplier.count(),
    供应商联系人: await prisma.supplierContact.count(),
    供应商资质: await prisma.supplierQualification.count(),
    公告: await prisma.announcement.count(),
    招标项目: await prisma.bidProject.count(),
    通知: await prisma.notification.count(),
    专家档案: await prisma.expertProfile.count(),
  };
  console.log('\n✔ Seed 完成，关键表行数：');
  for (const [k, v] of Object.entries(counts)) console.log(`    ${k}: ${v}`);

  // ▶ 幽灵待办对账（2026-10-22）：快照通知含大量历史"待审"（底层事项早已办结），
  //    装载后立即消解——否则 admin 角标/「通知待办」长期显示有待审而点进去为空。
  //    对账失败不阻断 seed 收尾（后续国标码回填等步骤不受影响，次日 cron 会兜底）
  try {
    const swept = await sweepStaleActionableNotifications(prisma);
    for (const r of swept) console.log(`    幽灵待办消解 ${r.type}（${r.rule}）：${r.resolved} 条`);
  } catch (e) {
    console.warn('    幽灵待办对账失败（不影响 seed，次日 cron 兜底）：', e);
  }

  // ▶ 国标编码回填（2026-10-19）：种子直载绕过 GbCodeService 分配，发布赋码闸
  //    （announcement.assertGbCodeIfLinked）会拦下所有关联项目公告发布——重灌后
  //    此处自动补齐（幂等，已有码跳过）；PMI 18 位基码 ↔ BidProject 21 位（宿主复用）
  const gbPrisma = prisma as unknown as ConstructorParameters<typeof GbCodeService>[0];
  const gbRows = await backfillGbCodes(gbPrisma, new GbCodeService(gbPrisma));
  if (gbRows.length > 0) {
    const pmi = gbRows.filter(r => r.scope === 'PMI').length;
    const bid = gbRows.filter(r => r.scope === 'BidProject').length;
    console.log(`▶ 国标编码回填: PMI ${pmi} + BidProject ${bid}（发布赋码闸不再拦截存量项目）`);
  }

  console.log('\n  各门户独立账号（每端口需单独登录，口令沿用 <用户名>@2026）：');
  console.log('    [信息门户   :3002]  公开访问，无需登录');
  console.log('    [供应商端   :3004]  公司名登录 / 口令 supplier@2026（例：四川水发建设有限公司 / supplier@2026）');
  console.log('    [采购管理端 :3005]  陈源远 / 陈源远@2026');
  console.log('    [专家评标   :3006]  专家库任意专家（用户名=专家姓名）/ 口令=身份证号（档案缺失者 expert@2026）');
  console.log('    [开评标管理端 :3007]  陈源远 / 陈源远@2026');
  console.log('    [开评标管理端 :3007]  开标主持人 / 开标主持人@2026（演示硬分流）');
}

main()
  .catch((e) => {
    console.error('Seed 失败：', e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
