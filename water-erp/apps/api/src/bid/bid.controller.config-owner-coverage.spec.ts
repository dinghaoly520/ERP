import 'reflect-metadata';
import { RequestMethod, Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { BidProjectConfigOwnerGuard } from './bid-project-config-owner.guard';
import { BidController } from './bid.controller';
import { WorkTemplateController } from './work-template.controller';

/**
 * 投标项目「项目配置」仅立项创建人可写——路由归类锁（2026-12-15 用户裁定「只做项目配置这一族」）。
 *
 * BidController 里 projects/:id 下的写路由分两类，每一条都必须在下面两张清单里：
 *  - 项目配置（基本信息 / 最高限价与评标办法 / 廱标字段配置 / 评分标准及其得分点）→ 必须挂
 *    BidProjectConfigOwnerGuard（立项创建人放行，其余 403 PMI_READ_ONLY）；
 *  - 过程动作（指派与催促、按时开标、开评标现场、澄清、归档、通知书等）→ 不挂——现场执行权来自
 *    主持人指派，收尾动作归经办，都不在这道闸里；要收紧须先改裁定、再来改这张清单。
 * 另有一类不在 projects/:id 写路由之列、但属于评分标准编辑面的接口：
 *  - 只出建议（AI 生成得分点建议，同步、不落库）→ 不挂，闸只管「写」。
 * 新增 projects/:id 下的写路由时在此归类，防「只给旧面加闸、新路由裸奔」。
 * 模板套用入口在 WorkTemplateController（参数是模板编号 + 项目编号），同样在这里锁。
 */

type Route = { handler: string; method: string; path: string; guarded: boolean };

const VERB_OF = new Map<number, string>(
  (Object.keys(RequestMethod) as (keyof typeof RequestMethod)[])
    .filter((key) => Number.isNaN(Number(key)))
    .map((key) => [RequestMethod[key], key as string]),
);

function routesOf(controller: Type<unknown>): Route[] {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && typeof proto[name] === 'function')
    .flatMap((handler) => {
      const fn = proto[handler] as object;
      const paths = [Reflect.getMetadata(PATH_METADATA, fn) as unknown].flat();
      const methods = [Reflect.getMetadata(METHOD_METADATA, fn) as unknown].flat() as number[];
      const guards = (Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[] | undefined) ?? [];
      const guarded = guards.some((g) => g === BidProjectConfigOwnerGuard);
      return paths.flatMap((path, i) =>
        typeof path === 'string' ? [{ handler, method: VERB_OF.get(methods[i] ?? methods[0]) ?? '?', path, guarded }] : [],
      );
    });
}

const CONFIG_FAMILY = [
  'updateProject', // 项目基本信息（含开标时间——延时开标也走它）
  'updatePriceConfig', // 最高限价与评标办法
  'setOpeningFieldConfig', // 唱标字段配置
  'createScoreItem', // 评分标准
  'applyScoreItemTemplate',
  'publishScoreStandard',
  'updateScoreItem',
  'deleteScoreItem',
  'applyScoreTemplate',
  'createScorePoint', // 得分点
  'updateScorePoint',
  'deleteScorePoint',
  'batchCreateScorePoints',
  'updateLinkedRequirements',
];

/** 只出建议、不落库（score-point-extractor.service 无写库调用）——不挂，闸只管写 */
const SUGGESTION_ONLY = ['extractScorePoints', 'extractAllScorePoints'];

const PROCESS_ACTIONS = [
  // 评标前准备与知会
  'assignHost', 'inviteSuppliers', 'openSubmission', 'startOpening', 'abortBidProject', 'reopenBidProject',
  'nudgeSuppliers', 'sendSupplierNudge', 'scheduleSupplierNudge', 'cancelSupplierNudge', 'nudgeExperts',
  'notifyScheduleChange', 'notifyOpeningDecision',
  // 开评标现场
  'pauseOpening', 'resumeOpening', 'decryptOuter', 'adjudicateDecryptFault', 'enterOpeningRecord',
  'resolveOpeningDispute', 'overrideDispute', 'acceptSupplierDanger', 'manualMarkInvalidBid', 'revokeInvalidBid',
  'revokeManualInvalidBid', 'startEvaluation', 'completeOpening', 'generateEvaluationResults', 'setEvaluationWinner',
  'createRound', 'sealRound', 'publishRound', 'closeRound', 'resolveExpertDispute', 'createClarification',
  'replyClarification', 'verifyClarificationReply', 'summarizeClarification', 'setReportNotes',
  'upsertSupervisionAnnotation', 'deleteSupervisionAnnotation', 'swapExpert', 'extendEvaluation', 'reopenExpertScoring',
  'rerunAiAnalysis', 'regenerateAiReport', 'retryAiBidders',
  'verifyExpertIdentity', 'unverifyExpertIdentity', 'rejectExpertVerification', 'retractExpertVerification',
  'manualConfirmExpertVerification', 'confirmPairingPhotoExemption', 'releaseLoginLock', 'rotateRoomCode',
  // 保证金、归档与收尾
  'markBondReturned', 'markSupplierBondReturned', 'upsertBondLedger', 'removeBondLedger', 'registerQualificationReview',
  'registerArchiveTransfer', 'registerManualArchiveItem', 'archiveAll', 'deliverAwardLetter', 'pushSunshineAwardResult',
];

describe('BidController — 项目配置仅立项创建人可写（路由归类锁）', () => {
  const mutatingProjectRoutes = () =>
    routesOf(BidController).filter((r) => r.method !== 'GET' && r.method !== 'HEAD' && /^projects\/:id(\/|$)/.test(r.path));

  it.each(CONFIG_FAMILY)('%s（项目配置）→ 已挂 BidProjectConfigOwnerGuard', (handler) => {
    const routes = mutatingProjectRoutes().filter((r) => r.handler === handler);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((r) => !r.guarded).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it.each(PROCESS_ACTIONS)('%s（过程动作）→ 不挂这道闸', (handler) => {
    const routes = mutatingProjectRoutes().filter((r) => r.handler === handler);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((r) => r.guarded).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it.each(SUGGESTION_ONLY)('%s（只出建议、不落库）→ 不挂这道闸', (handler) => {
    const routes = mutatingProjectRoutes().filter((r) => r.handler === handler);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((r) => r.guarded).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it('projects/:id 下的写路由都在三张清单里——新增写路由须回来归类；清单里的名字都得是真实路由', () => {
    const handlers = new Set(mutatingProjectRoutes().map((r) => r.handler));
    const listed = [...CONFIG_FAMILY, ...PROCESS_ACTIONS, ...SUGGESTION_ONLY];
    const unclassified = [...handlers].filter((h) => !listed.includes(h));
    expect(unclassified).toEqual([]);
    const stale = listed.filter((h) => !handlers.has(h));
    expect(stale).toEqual([]);
  });

  it('守卫没有提升到 BidController 类级（否则过程动作也会被拦）', () => {
    const classGuards = (Reflect.getMetadata(GUARDS_METADATA, BidController) as unknown[] | undefined) ?? [];
    expect(classGuards).not.toContain(BidProjectConfigOwnerGuard);
  });

  it('模板套用入口（开标记录模板的唱标字段配置应用到项目）同样挂闸；模板库自身的增删改不挂', () => {
    const routes = routesOf(WorkTemplateController);
    const apply = routes.find((r) => r.handler === 'apply');
    expect(apply).toMatchObject({ method: 'POST', path: ':id/apply/:projectId', guarded: true });
    expect(routes.filter((x) => x !== apply && x.guarded).map((r) => `${r.method} ${r.path}`)).toEqual([]);
    const classGuards = (Reflect.getMetadata(GUARDS_METADATA, WorkTemplateController) as unknown[] | undefined) ?? [];
    expect(classGuards).not.toContain(BidProjectConfigOwnerGuard);
  });
});
