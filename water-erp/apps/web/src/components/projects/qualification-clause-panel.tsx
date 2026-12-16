"use client";

/**
 * 资格条件条款面板（2026-12-11 资格条款流）——公告发布向导「预览确认」步右栏，只有采购公告带。
 * 进入即从 03 步标记的正式盖章版里提取资格条件条款，逐条可改、可删、可加；经办勾选确认后「确认发布」才可用
 * （发布闸与发布载荷是纯函数，在 lib/qualification-clause-gate）。草稿和确认勾选存在向导里，
 * 预览步与发布配置步之间来回不丢。
 * 未标记正式盖章版、未识别到资格条件、提取失败——这三种终态不拦发布，各出一句说明，公告照常发；
 * 正式盖章版提取在途时经 onExtractingChange 通知向导禁用发布，结束或超时转失败态后放行（2026-12-14 裁定）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FileSearch, Loader2, Plus, RotateCw, Trash2 } from "lucide-react";
import { userFacingMessage } from "@water-erp/client";
import { extractQualificationClauses } from "@/lib/api/project-management";
import {
  isClauseDraftStale,
  withClauseRowContent,
  type QualificationClauseDraft,
  type QualificationClauseRow,
} from "@/lib/qualification-clause-gate";

type Phase = "extracting" | "ok" | "no_source" | "not_found" | "failed";

/** 「重新提取」的二次确认保留这么久：第一下只亮出确认提示，这段时间里再点才真重提 */
const RECONFIRM_ARM_MS = 3000;

export function QualificationClausePanel({
  projectId,
  sourceAttachmentId,
  tenderLabel,
  draft,
  setDraft,
  confirmed,
  setConfirmed,
  onExtractingChange,
}: {
  projectId: string;
  /** 03 步正式盖章版附件；null＝还没标记——面板只出说明，不提取 */
  sourceAttachmentId: string | null;
  /** 采购人发出的那份文件的称谓（按采购方式是「采购文件」或「招标文件」），与向导其余文案同口径 */
  tenderLabel: string;
  draft: QualificationClauseDraft | null;
  setDraft: (d: QualificationClauseDraft | null) => void;
  confirmed: boolean;
  setConfirmed: (v: boolean) => void;
  /** 提取在途态回调（2026-12-14 用户裁定）：提取中禁用发布，结束或卸载时置 false */
  onExtractingChange?: (extracting: boolean) => void;
}) {
  // 带着已有草稿进来（预览步与发布配置步之间来回）时不再提取，直接展示；没有草稿才在挂载后自动提取。
  // 初值直接落到各自的形态，不经过渡态——未标记的进来就看到说明，不会先闪一下「正在提取」。
  // 正式盖章版的标记已被取消时手上的草稿不作数，同样按「未标记」出说明（发布闸与载荷一个口径）
  const [phase, setPhase] = useState<Phase>(() => (draft && sourceAttachmentId ? "ok" : sourceAttachmentId ? "extracting" : "no_source"));
  const [failReason, setFailReason] = useState("");
  const [reconfirmArmed, setReconfirmArmed] = useState(false);
  // 每次提取一个序号：晚到的旧结果（已被新一轮顶掉、或面板已卸载）不写
  const runToken = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const reconfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 发一次提取，结果回来以后才写状态。向导按正式盖章版附件给面板加了 key，面板在位期间提取源不会变
  const extract = useCallback(async () => {
    if (!sourceAttachmentId) return;
    const token = ++runToken.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const r = await extractQualificationClauses(projectId, sourceAttachmentId, { signal: controller.signal });
      if (runToken.current !== token) return;
      if (r.status === "ok" && r.clauses?.length) {
        setDraft({
          sourceAttachmentId: r.sourceAttachmentId ?? sourceAttachmentId,
          sourceFileName: r.sourceFileName ?? null,
          rows: r.clauses.map<QualificationClauseRow>((c) => ({
            content: c.content, origin: "ai", isEdited: false,
            ...(c.sourceExcerpt ? { sourceExcerpt: c.sourceExcerpt } : {}),
            ...(c.sourcePage != null ? { sourcePage: c.sourcePage } : {}),
            verified: c.verified,
          })),
          provenance: r.provenance ?? null,
        });
        setPhase("ok");
      } else if (r.status === "ok") {
        setDraft(null);
        setFailReason("未能从采购文件提取出资格条件，请重试");
        setPhase("failed");
      } else {
        setDraft(null); setPhase(r.status);
      }
    } catch (e) {
      if (runToken.current !== token) return;
      setDraft(null);
      setFailReason(userFacingMessage(e, "资格条件提取失败，请重试"));
      setPhase("failed");
    }
  }, [projectId, sourceAttachmentId, setDraft]);

  // 挂载后自动提取（用户裁定 6）。写成异步自调函数：直接在效果里调 extract()，lint 会报「效果里同步写状态」
  // （它是异步的，状态写在第一个 await 之后）。提取失败由 extract 自己接住、写进面板，这里不用再接
  useEffect(() => {
    if (phase !== "extracting") return;
    void (async () => {
      await extract();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 离开预览步、或正式盖章版换了（向导按附件整块重建）即作废：在途的提取中止，结果不写回——
  // 回来时带着草稿就不重提，没草稿再提。提取接口限 3 次/分钟，不停掉的话来回切步会把次数用光
  useEffect(() => () => {
    runToken.current += 1;
    abortRef.current?.abort();
    if (reconfirmTimer.current) clearTimeout(reconfirmTimer.current);
  }, []);

  // 提取在途态同步给向导（2026-12-14 用户裁定）：有正式盖章版且提取中时禁用「确认发布」；
  // 离开预览步、换文件重建或提取结束时还原为 false，避免发布按钮滞留禁用态
  useEffect(() => {
    onExtractingChange?.(phase === "extracting");
    return () => onExtractingChange?.(false);
  }, [phase, onExtractingChange]);

  // 带着旧文件的草稿进来（离开预览步期间，03 步的正式盖章版被重新标记）：确认针对的已是旧文件，
  // 勾选作废，发布闸同样不放行，须重新提取
  const stale = phase === "ok" && isClauseDraftStale(draft, sourceAttachmentId);

  // 改、删、加任一条款，确认即失效——勾选确认的是最终留下的这一份
  function replaceRows(rows: QualificationClauseRow[]) {
    if (!draft) return;
    setDraft({ ...draft, rows });
    setConfirmed(false);
  }
  function updateRow(i: number, content: string) {
    if (!draft) return;
    replaceRows(draft.rows.map((r, j) => (j === i ? withClauseRowContent(r, content) : r)));
  }
  function removeRow(i: number) {
    if (!draft) return;
    replaceRows(draft.rows.filter((_, j) => j !== i));
  }
  function addRow() {
    if (!draft) return;
    replaceRows([...draft.rows, { content: "", origin: "manual", isEdited: false }]);
  }
  /** 重新提取：确认作废、转提取中，再发一次。失败后的那一个按钮直接走这里；已出条款时先经两下确认 */
  function reextract() {
    if (reconfirmTimer.current) { clearTimeout(reconfirmTimer.current); reconfirmTimer.current = null; }
    setReconfirmArmed(false);
    setConfirmed(false);
    setPhase("extracting");
    void extract();
  }
  function handleReextractClick() {
    if (!reconfirmArmed) {
      setReconfirmArmed(true);
      reconfirmTimer.current = setTimeout(() => setReconfirmArmed(false), RECONFIRM_ARM_MS);
      return;
    }
    reextract();
  }

  return (
    <section className="neu-surface space-y-3 p-4">
      <div className="flex items-center gap-2">
        <FileSearch size={13} className="shrink-0 text-[var(--accent)]" />
        <span className="text-[13px] font-semibold text-[var(--foreground)]">资格条件条款</span>
      </div>

      {phase === "extracting" && (
        <p className="flex items-center gap-2 text-xs leading-relaxed text-[var(--muted-foreground)]">
          <Loader2 size={13} className="shrink-0 animate-spin" />
          正在从{tenderLabel}提取资格条件…
        </p>
      )}
      {phase === "no_source" && (
        <p className="text-xs leading-relaxed text-[var(--muted-foreground)]">
          03「{tenderLabel}」步骤未标记正式盖章版，本公告不携带资格条件条款。
        </p>
      )}
      {phase === "not_found" && (
        <p className="text-xs leading-relaxed text-[var(--muted-foreground)]">
          未在{tenderLabel}中识别到资格条件部分，本公告不携带资格条件条款。
        </p>
      )}
      {phase === "failed" && (
        <div className="space-y-2">
          <p className="wb-alert wb-alert--danger" role="alert">{failReason}</p>
          <button type="button" className="neu-btn-xs" onClick={reextract}>
            <RotateCw size={13} /> 重新提取
          </button>
        </div>
      )}
      {stale && (
        <p className="wb-alert wb-alert--warning flex items-center gap-1.5">
          <AlertTriangle size={13} className="shrink-0" />
          正式盖章版{tenderLabel}已变化，请重新提取后核对。
        </p>
      )}

      {phase === "ok" && draft && (
        <>
          {draft.rows.length === 0 ? (
            <p className="text-xs leading-relaxed text-[var(--muted-foreground)]">未保留任何资格条件条款，本公告不携带条款。</p>
          ) : (
            <div className="space-y-2">
              <div className="space-y-0.5">
                <p className="text-xs leading-relaxed text-[var(--muted-foreground)]">
                  以下条款提取自正式盖章版{tenderLabel}，请逐条核对，可编辑。
                </p>
                {draft.sourceFileName && (
                  <p className="break-all text-[11px] leading-relaxed text-[var(--muted-foreground)]">来源文件：{draft.sourceFileName}</p>
                )}
              </div>
              {draft.rows.map((r, i) => (
                <div key={i} className="space-y-1.5">
                  <div className="flex items-start gap-2">
                    <span className="mt-2.5 w-5 shrink-0 text-right text-xs tabular-nums text-[var(--muted-foreground)]">{i + 1}</span>
                    <textarea
                      className="neu-input min-w-0 flex-1"
                      value={r.content}
                      onChange={(e) => updateRow(i, e.target.value)}
                      aria-label={`第 ${i + 1} 条资格条件条款`}
                    />
                    <button type="button" className="neu-btn-xs is-danger mt-1.5 shrink-0" onClick={() => removeRow(i)} aria-label={`删除第 ${i + 1} 条`}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                  {r.verified === false && (
                    <p className="wb-alert wb-alert--warning flex items-center gap-1.5">
                      <AlertTriangle size={13} className="shrink-0" />
                      未在原文核对到此条，请人工核对
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="neu-btn-xs" onClick={addRow}>
              <Plus size={13} /> 新增条款
            </button>
            <button type="button" className={`neu-btn-xs shrink-0${reconfirmArmed ? " is-warning" : ""}`} onClick={handleReextractClick}>
              <RotateCw size={13} /> {reconfirmArmed ? "确认重新提取？将覆盖已编辑内容" : "重新提取"}
            </button>
          </div>

          {draft.rows.length > 0 && (
            <label className="flex cursor-pointer items-start gap-2 text-xs leading-relaxed text-[var(--foreground)]">
              <input
                type="checkbox"
                checked={confirmed && !stale}
                disabled={stale}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 accent-[var(--accent)]"
              />
              <span>已逐条核对资格条件条款，确认与{tenderLabel}一致</span>
            </label>
          )}
        </>
      )}
    </section>
  );
}
