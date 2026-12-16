"use client";

import { useEffect, useRef, useState } from "react";
import { FileCheck2, ShieldCheck, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { bidDocumentLabel } from "@water-erp/shared";
import { SpDialog, SpButton } from "./ui";
import { cn } from "@/lib/utils";
import {
  bidApi,
  type BidIntentState,
  type ClauseAckInput,
  type QualificationClauseCheckResult,
  type QualificationClauseItem,
} from "@/lib/api/bid";
import {
  CLAUSES_ENDPOINT_MISSING_STATUSES,
  allClausesChecked,
  buildClauseAcks,
  clauseCheckById,
  clauseFlagClass,
  loadIntentClauses,
  type ClauseCheckResults,
} from "@/lib/bid-intent-clauses";

type IntentState = BidIntentState & { confirmedAt: string };

type BidIntentDialogProps = {
  open: boolean;
  projectId: string;
  projectName?: string | null;
  procurementMethod?: string | null;
  onClose: () => void;
  onConfirmed: (state: IntentState) => void;
};

/** 确认参与意向弹窗（2026-11-12 履约闭环；列表/详情共用），两阶段（2026-12-11 资格条款流）。
 *  阶段一是原来的红色警示 + 取消窗口说明，文案与按钮没动。点「确认参与」先读公告的资格条件条款：
 *  公告没带条款照旧直接确认；带了就进阶段二逐条勾选，全部勾选才能完成确认。
 *  确认成功 toast + onConfirmed（带服务端返回的意向状态，调用方就地改按钮，不整页重读）；
 *  失败由接口层全局提示（后端的中文说明直接提示）。
 *  关着不渲染：每次打开都是新的一次，阶段、勾选、检验结论都不带上一次的，上一回没回来的检验也写不进来。 */
export function BidIntentDialog(props: BidIntentDialogProps) {
  if (!props.open) return null;
  return <BidIntentDialogSession {...props} />;
}

function BidIntentDialogSession({ projectId, projectName, procurementMethod, onClose, onConfirmed }: BidIntentDialogProps) {
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<"warn" | "clause">("warn");
  const [clauses, setClauses] = useState<QualificationClauseItem[]>([]);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set());
  const [check, setCheck] = useState<QualificationClauseCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const bidDoc = bidDocumentLabel(procurementMethod);

  async function finalConfirm(acks?: ClauseAckInput[]) {
    const r = await bidApi.confirmIntent(projectId, acks);
    toast.success("已确认参与");
    onConfirmed(r);
    onClose();
  }

  /** 阶段一的「确认参与」：先读条款集，再定走哪条路。
   *  公告没带条款照旧直接确认；接口还没有「读条款集」这一项时（门户先于接口上线、接口回退）也按没带条款走——
   *  那版接口的确认同样不认条款。其余读不到的情形接口层已提示，留在这一步 */
  async function doConfirm() {
    setBusy(true);
    try {
      const list = await loadIntentClauses(() =>
        bidApi.getQualificationClauses(projectId, { silentStatuses: CLAUSES_ENDPOINT_MISSING_STATUSES }));
      if (list.length === 0) {
        await finalConfirm();
        return;
      }
      setClauses(list);
      setStage("clause");
      if (check === null) void runCheck();
    } catch {
      /* 接口层已全局错误提示（条款集读不到、邀请制项目 / 已开标 / 已截标等） */
    } finally {
      setBusy(false);
    }
  }

  /** AI 检验只作提示：任何失败都按「暂不可用」处理，不弹全局提示。上一次没回来不叠加（接口每分钟只收三次） */
  async function runCheck() {
    if (checking) return;
    setChecking(true);
    try {
      setCheck(await bidApi.checkQualificationClauses(projectId, { silent: true }));
    } catch {
      setCheck({ degraded: true });
    } finally {
      setChecking(false);
    }
  }

  async function doClauseConfirm() {
    setBusy(true);
    try {
      await finalConfirm(buildClauseAcks(clauses, check));
    } catch {
      /* 接口层已全局错误提示（含勾选不齐时后端的中文说明） */
    } finally {
      setBusy(false);
    }
  }

  return (
    <SpDialog
      open
      onClose={onClose}
      title={stage === "warn" ? "确认拟参与" : "资格条件确认"}
      subtitle={projectName ?? undefined}
      icon={stage === "warn" ? FileCheck2 : ShieldCheck}
      width={stage === "warn" ? 440 : 520}
      footer={
        stage === "warn" ? (
          <>
            <SpButton variant="soft" onClick={onClose}>取消</SpButton>
            <SpButton variant="primary" loading={busy} onClick={doConfirm}>确认参与</SpButton>
          </>
        ) : (
          <>
            <SpButton variant="soft" onClick={() => setStage("warn")}>返回</SpButton>
            <SpButton
              variant="primary"
              loading={busy}
              disabled={!allClausesChecked(clauses, checkedIds)}
              onClick={doClauseConfirm}
            >确认参与</SpButton>
          </>
        )
      }
    >
      {stage === "warn" ? (
        <>
          <p className="sp-intent-warn">若多次确认拟参与却未参与，则可能会被移入黑名单。</p>
          <p className="sp-intent-warn">请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递{bidDoc}，将可能被移入黑名单。</p>
          <p className="sp-intent-note">开标前 24 小时前可随时取消参与，此后不可取消；确认拟参与后方可投递{bidDoc}。</p>
        </>
      ) : (
        <BidIntentClauseStage
          clauses={clauses}
          checkedIds={checkedIds}
          results={clauseCheckById(check)}
          checking={checking}
          degraded={check?.degraded === true}
          onToggle={(clauseId, checked) =>
            setCheckedIds((prev) => {
              const next = new Set(prev);
              if (checked) next.add(clauseId);
              else next.delete(clauseId);
              return next;
            })
          }
          onRecheck={() => void runCheck()}
        />
      )}
    </SpDialog>
  );
}

/** 资格条件确认阶段的内容区：逐条勾选 + AI 检验标注。AI 结论只是提示——「不符合」标红并给一句理由，
 *  「待核实」给一句中性说明，「符合」不标；三种都照常能勾（裁定 3 / 7）。导出供用例按各状态渲染核对。 */
export function BidIntentClauseStage({ clauses, checkedIds, results, checking, degraded, onToggle, onRecheck }: {
  clauses: QualificationClauseItem[];
  checkedIds: ReadonlySet<string>;
  /** 检验结论按条款编号；没检验、检验降级为 null */
  results: ClauseCheckResults | null;
  checking: boolean;
  /** 检验没做成（模型不可用、超时等）：出一行说明和「重新检验」，不标红 */
  degraded: boolean;
  onToggle: (clauseId: string, checked: boolean) => void;
  onRecheck: () => void;
}) {
  const firstCheckboxRef = useRef<HTMLInputElement>(null);
  // 进到这一步时底下的「确认参与」还是灰的（一条都没勾），焦点会从它上面掉下去——落到第一条条款的复选框上
  useEffect(() => {
    firstCheckboxRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div className="sp-clause-wrap">
      <p className="sp-clause-hint">
        请根据贵单位真实情况逐条勾选确认；若存在不满足的条件，可到
        <a href="/profile" target="_blank" rel="noopener noreferrer" className="sp-clause-link">资料信息</a>
        中补充材料，否则可能存在资格审查不通过的情况。
      </p>
      {(checking || degraded) && (
        <div className="sp-clause-ai">
          <span role="status">{checking ? "正在进行 AI 检验…" : "AI 检验暂不可用，请自行逐条核对。"}</span>
          {!checking && <SpButton variant="xs" onClick={onRecheck}>重新检验</SpButton>}
        </div>
      )}
      <ul className="sp-clause-list" aria-label="资格条件条款">
        {clauses.map((c, i) => {
          const r = results?.get(c.id);
          return (
            <li key={c.id} className={cn("sp-clause-item", clauseFlagClass(r?.status))}>
              <label className="sp-clause-label">
                <input
                  ref={i === 0 ? firstCheckboxRef : undefined}
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                  checked={checkedIds.has(c.id)}
                  onChange={(e) => onToggle(c.id, e.target.checked)}
                />
                <span className="sp-clause-text">{c.content}</span>
              </label>
              {r?.status === "不符合" && <p className="sp-clause-flag">AI 检验：不符合{r.note ? `——${r.note}` : ""}</p>}
              {r?.status === "待核实" && <p className="sp-clause-pending">资料不足以判定，请自行核对或到资料信息补充材料</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 取消参与意向弹窗（2026-12-09 允许取消、2026-12-11 窗口改为开标前 24 小时）。说清取消后的去向——
 *  截标时间前可以重新确认，已截标就不能了。成功后 toast + onCancelled（带服务端返回的意向状态）。 */
export function BidIntentCancelDialog({
  open, projectId, projectName, procurementMethod, deadlinePassed, onClose, onCancelled,
}: {
  open: boolean;
  projectId: string;
  projectName?: string | null;
  procurementMethod?: string | null;
  /** 投标截止时间已过：取消后不能再重新确认（提示语随之改） */
  deadlinePassed: boolean;
  onClose: () => void;
  onCancelled: (state: BidIntentState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const bidDoc = bidDocumentLabel(procurementMethod);

  async function doCancel() {
    setBusy(true);
    try {
      const r = await bidApi.cancelIntent(projectId);
      toast.success("已取消参与");
      onCancelled(r);
      onClose();
    } catch {
      /* API 层已全局错误 toast（距开标不足 24 小时 / 已开标 / 已投递标书等） */
    } finally {
      setBusy(false);
    }
  }

  return (
    <SpDialog
      open={open}
      onClose={onClose}
      title="取消参与"
      subtitle={projectName ?? undefined}
      icon={Undo2}
      width={440}
      footer={
        <>
          <SpButton variant="soft" onClick={onClose}>暂不取消</SpButton>
          <SpButton variant="primary" loading={busy} onClick={doCancel}>确认取消</SpButton>
        </>
      }
    >
      <p className="sp-intent-warn">
        取消后不能投递{bidDoc}；{deadlinePassed ? "投标截止时间已过，不能再重新确认拟参与。" : "如需继续参与，请在投标截止时间前重新确认拟参与。"}
      </p>
    </SpDialog>
  );
}
