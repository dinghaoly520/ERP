// apps/expert-portal/src/lib/assist-gate.ts
// 专家门户「合规门」的几个判断（2026-12-02 抽成纯函数，便于单测）。
// 资格审查、响应性审查各是一道门；2026-12-02 起结论有三值，多出「待核对」这一态：
// 有待核对的那道门不算过、也不算败，横幅用提示色。只取类型，不从 shared 引运行时的东西。
import type { AssistData } from '@water-erp/shared';

export interface AssistGateFlags {
  /** 资格审查通过：状态是通过，且资格类没有待核对的审查结论 */
  qualOk: boolean;
  qualFail: boolean;
  /** 响应性审查通过：★条款全部响应，且没有需人工核对的★条款、响应类没有待核对的审查结论 */
  responsiveOk: boolean;
  responsiveFail: boolean;
  allOk: boolean;
  anyFail: boolean;
  /** ★条款需人工核对的清单（响应不完整、未找到、没有比对结果） */
  pendingStarred: string[];
  /** 资格、响应两类审查项里结论为待核对的个数 */
  pendingVerdictCount: number;
}

export function deriveAssistGate(
  data: Pick<AssistData, 'qualificationStatus' | 'starredResponse' | 'scoreItems'>,
): AssistGateFlags {
  const pendingIn = (category: string): number =>
    (data.scoreItems ?? []).filter((item) => item?.category === category && item.pass === null).length;
  const qualPending = pendingIn('QUALIFICATION');
  const responsivePending = pendingIn('RESPONSIVE');
  const pendingStarred = data.starredResponse?.pending ?? [];

  const qualFail = data.qualificationStatus === '不通过';
  const qualOk = data.qualificationStatus === '通过' && qualPending === 0;
  const responsiveFail = data.starredResponse?.allMet === false;
  const responsiveOk =
    data.starredResponse?.allMet === true && pendingStarred.length === 0 && responsivePending === 0;

  return {
    qualOk,
    qualFail,
    responsiveOk,
    responsiveFail,
    allOk: qualOk && responsiveOk,
    anyFail: qualFail || responsiveFail,
    pendingStarred,
    pendingVerdictCount: qualPending + responsivePending,
  };
}
