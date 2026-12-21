"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  FileDown,
  Upload,
  FileText,
  Loader2,
  UserCircle,
  Users,
  Table,
  FileTextIcon,
  Wand2,
  ShieldCheck,
  Send,
  CheckCircle2,
  Clock,
  ChevronRight,
  Mail,
  X,
  Info,
  Download,
} from "lucide-react";
import type { ReadyTenderDraft, ReadyTenderDocumentType } from "@/lib/types/tender-write";
import { numberToChineseAmount } from "@/lib/tender-write/announcement-templates";
import {
  exportNotificationLetter,
  exportNotificationLedger,
  uploadFile,
  type NotificationLetterDraft,
} from "@/lib/api/announcement";
import { fetchProjectAttributions, updateProjectExtractedInfo, getPmBidProject, uploadProjectStageAttachment, type ProjectAttribution } from "@/lib/api/project-management";
import { getBidProjectDetail, getPublicityStatus, deliverAwardLetter, getAwardLetterStatus, validateAwardLetterFile, type PublicityStatus } from "@/lib/api/bid";
import { mergeDeliveryState, type WinnerOptionRow } from "@/lib/notification-letter-batch";
import type { ProjectManagementItem } from "@/lib/types/project-management";
import { ANNOUNCEMENT_TYPE_LABELS } from "@water-erp/shared";
import { PurchaserPickerDialog } from "./purchaser-picker-dialog";
import { fetchCurrentUser } from "@/lib/api/auth";
import { userFacingMessage } from '@water-erp/client';

/** 公示载体类型名（publicity-status.announcement.type 展示用；系统实际只有中标公告一轨）——
 *  shared 单一来源标签表（2026-11-09：本地残缺映射致载体裸出英文枚举） */
const PUBLICITY_CARRIER_LABEL: Record<string, string> = { ...ANNOUNCEMENT_TYPE_LABELS };

function downloadBlobFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function saveFileWithPicker(
  blob: Blob,
  suggestedName: string,
  extensions: string[],
): Promise<boolean> {
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: "Spreadsheet",
            accept: {
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
                extensions,
            },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return false;
      downloadBlobFile(blob, suggestedName);
      return true;
    }
  }
  downloadBlobFile(blob, suggestedName);
  return true;
}

/** 成交通知卡的结构化中标金额（供应商门户按文本原样显示）：批量与单家两路同一格式——¥ + 千分位。
 *  认不出数字的（独立入口手填带千分位/单位，或识别件带杂质）原样给出，不出「¥NaN」。 */
function formatWinnerPriceContent(raw: string | number): string {
  const text = String(raw).trim();
  const n = text ? Number(text) : NaN;
  return Number.isFinite(n) ? `¥${n.toLocaleString('zh-CN')}` : text;
}

type Step = "upload" | "edit" | "publish" | "deliver";
type PreviewMode = "letter" | "table";

const CATEGORY_OPTIONS = [
  "生产技术类采购",
  "EPC项目采购",
  "EPC管理采购",
  "公用集中采购",
  "科技研发类采购",
  "信息化采购",
  "其他",
];

const PROCUREMENT_METHOD_OPTIONS = [
  "公开招标",
  "邀请招标",
  "竞价采购",
  "谈判采购",
  "询比采购",
  "单一来源采购",
  "框架协议采购",
  "直接签订合同",
];

const EMPTY_DRAFT: NotificationLetterDraft = {
  projectName: "",
  winnerName: "",
  winnerPrice: "",
  winnerPriceChinese: "",
  contactName: "",
  contactPhone: "",
  contactEmail: "",
  signatureDate: "",
  department: "",
  controlPrice: "",
  category: "",
  project: "",
  procurementMethod: "",
  remark: "",
};

export function NotificationLetterDialog({
  isOpen,
  tenderType,
  tenderDraft,
  project,
  onClose,
  onPublished,
}: {
  isOpen: boolean;
  tenderType: ReadyTenderDocumentType;
  tenderDraft: ReadyTenderDraft;
  /** 定标回填 + 自动填入数据源：完整项目管理项（含 companyName/awardedSupplier/contractAmount/requesterDepartment） */
  project?: ProjectManagementItem | null;
  onClose: () => void;
  /** 通知书发出成功后回调（刷新项目/开标面板） */
  onPublished?: () => void;
}) {
  const [step, setStep] = useState<Step>("upload");
  const [previewMode, setPreviewMode] = useState<PreviewMode>("letter");
  const [exporting, setExporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [contactPickerOpen, setContactPickerOpen] = useState(false);
  // 落款（采购人）：项目归属公司优先，没有项目时用登录人公司。预览在这里取 project.companyName；
  // 导出与发出的文档由服务端解析，顺序相同——调用接口时把当前项目的编号带过去（pmiProjectId），
  // 服务端据此取项目归属公司，取不到再回退登录人公司。两边的取值顺序要一起改。
  const [companyName, setCompanyName] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetchCurrentUser()
      .then((u) => {
        if (alive) setCompanyName(u.company?.trim() || null);
      })
      .catch(() => {
        /* 取不到回退平台主公司口径 */
      });
    return () => {
      alive = false;
    };
  }, []);
  const [projectOptions, setProjectOptions] = useState<ProjectAttribution[]>([]);
  const [projectSearch, setProjectSearch] = useState("");
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const [draft, setDraft] = useState<NotificationLetterDraft>({ ...EMPTY_DRAFT });

  // ── 独立编制入口（无项目关联）：终点动作 = 导出落盘——不经发布链（发布须项目定标锚点；
  //    2026-10-23 用户裁定：该入口下「下一步：发布配置」改为「导出通知书」）──
  const handleExportOnly = async () => {
    setExporting(true);
    setErrorMessage(null);
    try {
      // 独立入口没有 project：不带项目编号，服务端按登录人公司出落款
      const { blob, fileName } = await exportNotificationLetter(draft, { pmiProjectId: project?.id || undefined });
      await saveFileWithPicker(blob, fileName, ["docx"]);
    } catch (e) {
      setErrorMessage(userFacingMessage(e, "导出失败，请稍后重试"));
    } finally {
      setExporting(false);
    }
  };

  // ── 多家中标（2026-12-08）：定标事实 winner 集合——通知书每家一份，选择器切换当前编制家 ──
  const [winnerOptions, setWinnerOptions] = useState<Array<{ supplierId: string; supplierName: string; bidPrice?: string | null }>>([]);
  /** winner 集合是否已完成一次加载（含失败）——文件递送空态区分「读取中」与「确无定标记录」，防加载窗口误报 */
  const [winnersLoaded, setWinnersLoaded] = useState(false);
  /** 公告优先（2026-12-21，spec §4）：公示载体已发布且带 winners → 公告公示口径的中标人全集；
   *  否则回退评标结果 filter(winner)（现行口径）。选择器与批量清单共用。 */
  const loadWinnerOptions = async (bpId: string): Promise<{
    rows: Array<{ supplierId: string; supplierName: string; bidPrice?: string | null }>;
    source: 'notice' | 'evaluation';
  }> => {
    try {
      const st = await getPublicityStatus(bpId);
      if (st.hasPublicity && st.winners && st.winners.length > 0) {
        return {
          rows: st.winners.map((w) => ({ supplierId: w.supplierId, supplierName: w.supplierName, bidPrice: w.bidPrice != null ? String(w.bidPrice) : null })),
          source: 'notice',
        };
      }
    } catch {
      /* 公示状态读不到 → 回退评标结果 */
    }
    const detail = await getBidProjectDetail(bpId);
    const rows = (detail.evaluationResults ?? [])
      .filter((r) => r.winner)
      .sort((a, b) => a.rank - b.rank)
      .map((r) => ({ supplierId: r.supplierId, supplierName: r.supplierName, bidPrice: r.bidPrice }));
    return { rows, source: 'evaluation' };
  };

  useEffect(() => {
    if (!isOpen || !project?.id) { setWinnerOptions([]); setWinnersLoaded(false); return; }
    let alive = true;
    const p = project as ProjectManagementItem;
    getPmBidProject(project.id, p.currentRound ?? 1)
      .then((bp) => loadWinnerOptions(bp.id))
      .then(({ rows }) => { if (alive) { setWinnerOptions(rows); setWinnersLoaded(true); } })
      .catch(() => { if (alive) { setWinnerOptions([]); setWinnersLoaded(true); } });
    return () => { alive = false; };
  }, [isOpen, project]);

  /** 选一家中标人 → 回填中标单位/金额（大小写）——每家各出一份通知书 */
  const pickWinner = (w: { supplierName: string; bidPrice?: string | null }) => {
    setDraft((prev) => ({
      ...prev,
      winnerName: w.supplierName,
      winnerPrice: w.bidPrice != null ? String(w.bidPrice) : prev.winnerPrice,
      winnerPriceChinese: w.bidPrice != null ? numberToChineseAmount(String(w.bidPrice)) : prev.winnerPriceChinese,
    }));
  };

  // ── 模式1 自动填入：从项目数据 + 评标结果直接填入（无 PDF 也可发通知书）──
  const [autoFilling, setAutoFilling] = useState(false);
  const handleAutoFill = async () => {
    if (!project?.id) return;
    setAutoFilling(true);
    setErrorMessage(null);
    try {
      const p = project as ProjectManagementItem;
      const bp = await getPmBidProject(project.id, p.currentRound ?? 1);
      // 公告优先带入（2026-12-21）：公示载体已发布按其 winners，否则评标结果；默认选中集合首位
      const { rows: winnerRows, source } = await loadWinnerOptions(bp.id);
      const winner = winnerRows[0];
      const price = winner?.bidPrice ?? (p.contractAmount != null ? String(p.contractAmount) : '');
      const today = new Date();
      setDraft((prev) => ({
        ...prev,
        projectName: prev.projectName?.trim() || p.title || '',
        winnerName: winner?.supplierName || p.awardedSupplier || prev.winnerName || '',
        winnerPrice: price || prev.winnerPrice,
        winnerPriceChinese: price ? numberToChineseAmount(price) : prev.winnerPriceChinese,
        department: p.requesterDepartment || prev.department || '',
        controlPrice: p.budgetAmount != null ? String(p.budgetAmount) : prev.controlPrice || '',
        category: p.procurementCategory || prev.category || '',
        procurementMethod: p.procurementMethod || prev.procurementMethod || '',
        project: p.demandProject || prev.project || '',
        contactName: prev.contactName || p.requesterName || '',
        signatureDate: prev.signatureDate
          || `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`,
      }));
      setFileName(source === 'notice'
        ? `已按项目数据与中标公告自动填入（中标人 ${winnerRows.length} 家，默认选中第一家）`
        : '已按项目数据与评标结果自动填入');
      setStep('edit');
    } catch (error) {
      setErrorMessage(userFacingMessage(error, '系统录入失败，请重试或改用文件递送'));
    } finally {
      setAutoFilling(false);
    }
  };

  // ── 发布步骤：公示状态检查 + 生成 docx → 上传 → 定向发出（门户成交通知 + 站内信）──
  const [publishing, setPublishing] = useState(false);
  const [docxUpPct, setDocxUpPct] = useState(0); // 通知书 docx 上传字节进度（2026-11-06；生成件小，进度以按钮内百分比呈现）
  const [publicity, setPublicity] = useState<PublicityStatus | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);

  // 批量连发（2026-12-21，spec §3）：逐家勾选清单（送达/签收记录拉取后经 mergeDeliveryState 合并进行 batchRows）
  const [batchChecks, setBatchChecks] = useState<Record<string, boolean>>({});
  const [batchRows, setBatchRows] = useState<Array<WinnerOptionRow & { status: 'undelivered' | 'delivered' | 'signed'; checked: boolean; disabled: boolean }>>([]);

  /** 刷新清单：拉当前项目的送达/签收记录，与 winner 集合按 mergeDeliveryState 默认规则合并（已签收置灰、
   *  已发不勾、未发全勾）。进发布步的 effect 与「失败后留在发布步」的循环收尾共用——后者借此让重试只命中失败家；
   *  isAlive 供 effect 防依赖变更后的陈旧写入。useCallback 只随 winnerOptions 变——它本身已在 effect 依赖里，
   *  故列入依赖不会多跑 effect。 */
  const refreshBatch = useCallback(async (bpId: string, isAlive: () => boolean = () => true): Promise<void> => {
    const rows = await getAwardLetterStatus(bpId);
    if (!isAlive()) return;
    const merged = mergeDeliveryState(winnerOptions, rows);
    setBatchRows(merged);
    setBatchChecks(Object.fromEntries(merged.map((r) => [r.supplierId, r.checked])));
  }, [winnerOptions]);

  // 文件递送（2026-12-21 两轨改造，spec 2026-12-21-notification-letter-delivery-modes-design）：
  // 逐家行级忙碌与报错
  const [deliverBusyId, setDeliverBusyId] = useState<string | null>(null);
  const [deliverErrors, setDeliverErrors] = useState<Record<string, string | null>>({});

  /** 文件递送：行内「选文件→校验→登记 FileAsset→挂定标步骤→定向发出→刷新行」。
   *  每家一份、逐家独立；已签收行入口置灰不可达。 */
  const deliverFile = async (w: typeof batchRows[number], e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = '';
    if (!file) return;
    const validationError = validateAwardLetterFile(file);
    if (validationError) {
      setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: validationError }));
      return;
    }
    if (!project?.id) return;
    const p = project as ProjectManagementItem;
    setDeliverBusyId(w.supplierId);
    setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: null }));
    try {
      const bp = await getPmBidProject(p.id, p.currentRound ?? 1);
      const asset = await uploadFile(file, 'contract_document');
      try {
        await uploadProjectStageAttachment(p.id, 'AWARD_DECISION', file, p.currentRound ?? 1);
      } catch {
        /* 挂定标步骤失败不阻断发出（门户发出为主；可手动补挂） */
      }
      await deliverAwardLetter(bp.id, {
        winnerName: w.supplierName,
        winnerSupplierId: w.supplierId,
        letterAssetId: asset.id,
        content: {
          winnerName: w.supplierName,
          ...(w.bidPrice != null ? { winnerPrice: formatWinnerPriceContent(String(w.bidPrice)) } : {}),
        },
      });
      await refreshBatch(bp.id);
    } catch (err) {
      setDeliverErrors((prev) => ({ ...prev, [w.supplierId]: userFacingMessage(err, '发出失败，请重试') }));
    } finally {
      setDeliverBusyId(null);
    }
  };

  useEffect(() => {
    if ((step !== 'publish' && step !== 'deliver') || !project?.id || winnerOptions.length === 0) { setBatchRows([]); setBatchChecks({}); return; }
    let alive = true;
    const p = project as ProjectManagementItem;
    getPmBidProject(project.id, p.currentRound ?? 1)
      .then((bp) => refreshBatch(bp.id, () => alive))
      .catch(() => {
        if (!alive) return;
        // 读取失败回填：按「无送达记录」出清单（只算一次，行与勾选共用同一份）
        const fallback = mergeDeliveryState(winnerOptions, []);
        setBatchRows(fallback);
        setBatchChecks(Object.fromEntries(fallback.map((r) => [r.supplierId, r.checked])));
      });
    return () => { alive = false; };
  }, [step, project, winnerOptions, refreshBatch]);

  useEffect(() => {
    if ((step !== 'publish' && step !== 'deliver') || !project?.id) return;
    setPublishError(null);
    getPmBidProject(project.id, (project as ProjectManagementItem).currentRound ?? 1)
      .then((bp) => getPublicityStatus(bp.id))
      .then(setPublicity)
      .catch(() => setPublicity(null));
  }, [step, project]);

  /** 逐家发出（2026-12-21，spec §3）：克隆当前草稿、覆盖该家中标人三字段（金额取集合该家价），
   *  生成 docx → 上传 → 定向发出 → 回传定标附件（非阻塞：失败只记入 attachNotes，由调用方汇总提示）。
   *  只由批量循环调用——调用方已对 bidPrice 缺失的家记失败跳过，这里不再判空（2026-12-21 终审）。 */
  const deliverOne = async (w: WinnerOptionRow, bpId: string, attachNotes: string[]): Promise<void> => {
    const price = String(w.bidPrice);
    const perDraft = {
      ...draft,
      winnerName: w.supplierName,
      winnerPrice: price,
      winnerPriceChinese: numberToChineseAmount(price),
    };
    const docxResult = await exportNotificationLetter(perDraft, { pmiProjectId: project?.id || undefined });
    // 文件名带该家中标人（2026-12-21 终审）：多份同名 docx 落盘、挂到定标附件后无从区分——
    // 服务端命名 {项目编号}-{项目名称}-中标通知书-{日期}.docx，在扩展名前插「-{中标人}」
    const docxFileName = `${docxResult.fileName.replace(/\.docx$/i, '')}-${w.supplierName}.docx`;
    const file = new File([docxResult.blob], docxFileName, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const asset = await uploadFile(file, 'contract_document', {
      onProgress: (l, t) => setDocxUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
    });
    await deliverAwardLetter(bpId, {
      winnerName: w.supplierName,
      winnerSupplierId: w.supplierId,
      letterAssetId: asset.id,
      content: {
        winnerName: w.supplierName,
        winnerPrice: formatWinnerPriceContent(price),
      },
    });
    try {
      await uploadProjectStageAttachment((project as ProjectManagementItem).id, 'AWARD_DECISION', file, (project as ProjectManagementItem).currentRound ?? 1);
    } catch {
      /* 回传失败不阻断（门户发出已成事实）——记一条非致命记录，由调用方在汇总/提示里带出 */
      attachNotes.push(`${w.supplierName}：回传定标附件失败`);
    }
  };

  const handlePublish = async () => {
    // R6-8①（2026-09-30 审计①）：独立页无项目上下文——此前静默 return（按钮点了无反应）
    if (!project?.id) {
      setPublishError('当前为独立编制入口，未关联项目。中标通知书请从项目「定标」步骤发起，以自动回填项目信息与公示状态。');
      return;
    }
    setPublishing(true);
    setPublishError(null);
    try {
      const p = project as ProjectManagementItem;
      const bp = await getPmBidProject(project.id, p.currentRound ?? 1);
      // 批量连发（2026-12-21）：有 winner 集合走清单循环；无集合维持原单家链（含手输名校验）
      // 每家各出一份通知书（抬头/金额各自；勾选清单逐家定向发出）
      if (winnerOptions.length > 0) {
        const targets = batchRows.filter((r) => batchChecks[r.supplierId] && !r.disabled);
        if (targets.length === 0) {
          // 清单为空＝仍在读取送达状态（读取失败会回填 fallback 行，不会留空），不能误报成「全部已签收」
          if (batchRows.length === 0) throw new Error('正在读取送达状态，请稍候再试');
          throw new Error(batchRows.some((r) => !r.disabled) ? '请至少勾选一家中标人' : '全部中标人已签收，不可重发');
        }
        const failures: Array<{ name: string; reason: string }> = [];
        const attachNotes: string[] = []; // 回传定标附件失败的非致命记录（门户发出已成事实，不阻断）
        const succeededIds = new Set<string>();
        for (const t of targets) {
          // 金额缺失（用户裁定 2026-12-21）：该家记失败跳过，不生成金额错错的法定文书
          if (t.bidPrice == null) {
            failures.push({ name: t.supplierName, reason: '该家中标金额缺失，请先补全评标结果' });
            continue;
          }
          try {
            await deliverOne(t, bp.id, attachNotes);
            succeededIds.add(t.supplierId);
          } catch (e) {
            failures.push({ name: t.supplierName, reason: userFacingMessage(e, '发出失败') }); // 失败续发：该家记原因，继续下一家（已成功的不回滚）
          }
        }
        const attachTail = attachNotes.length > 0 ? `；另：${attachNotes.length} 家回传定标附件失败，请手动补传` : '';
        if (failures.length > 0) {
          // 留在发布步：刷新清单，让「失败家可重试」只命中失败家（已成功家按最新送达记录置为已发·不勾）
          try {
            await refreshBatch(bp.id);
          } catch {
            // 刷新失败本地兜底：本轮已成功的家置「已发·不勾」，失败家保持原勾选可直接重试
            setBatchRows((prev) => prev.map((r) => (succeededIds.has(r.supplierId) ? { ...r, status: 'delivered' as const, checked: false, disabled: false } : r)));
            setBatchChecks((prev) => {
              const next = { ...prev };
              for (const id of succeededIds) next[id] = false;
              return next;
            });
          }
          throw new Error(`成功 ${succeededIds.size} 家，失败 ${failures.length} 家：${failures.map((f) => `${f.name}（${f.reason}）`).join('；')}——失败家可重试${attachTail}`);
        }
        if (attachNotes.length > 0) {
          // 与单家路径同条件同级别：「请手动补传」是需要动作的失败，按 error 提示（2026-12-21 终审）
          toast.error(`通知书已向 ${succeededIds.size} 家发出，但 ${attachNotes.length} 家回传「定标」阶段附件失败，请手动补传`);
        }
        try { await exportNotificationLedger(draft); } catch {}
        onPublished?.();
        onClose();
        return;
      }
      const detail = await getBidProjectDetail(bp.id);
      // 2026-12-08 多家中标：定标事实 winner 集合（生成默认 rank1，并列经 :3007 标记）——
      // 当前编制家按名称在集合内匹配；每家一份，逐家发出
      const winnerSet = (detail.evaluationResults ?? []).filter(r => r.winner).sort((a, b) => a.rank - b.rank);
      if (winnerSet.length === 0) throw new Error('缺少定标记录（中标人），无法定向发出；请先在开评标管理端生成评标结果');
      const winner = (draft.winnerName?.trim() ? winnerSet.find(w => w.supplierName === draft.winnerName.trim()) : undefined) ?? winnerSet[0];
      if (draft.winnerName?.trim() && draft.winnerName.trim() !== winner.supplierName) {
        throw new Error(`通知书中标人（${draft.winnerName}）与定标中标人（${winnerSet.map(w => w.supplierName).join('、')}）不一致，请修正`);
      }
      // 1. 生成通知书 docx（后端模板渲染；落款由服务端按项目归属公司解析，与预览同口径）
      const docxResult = await exportNotificationLetter(draft, { pmiProjectId: project?.id || undefined });
      // 2. 上传为 FileAsset（与开标确认「中标通知书发出」同款 category）
      const file = new File([docxResult.blob], docxResult.fileName, {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      const asset = await uploadFile(file, 'contract_document', {
        onProgress: (l, t) => setDocxUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
      });
      // 3. 定向发出：后端公示硬闸 + 中标人一致性校验 + AwardLetterDelivery + 站内信 + 门户成交通知
      await deliverAwardLetter(bp.id, {
        winnerName: winner.supplierName,
        winnerSupplierId: winner.supplierId,
        letterAssetId: asset.id,
        // 结构化内容随发（供应商门户成交通知卡按文本展示中标单位/金额）：draft.winnerPrice 是元的裸数字串，
        // 展示格式与批量路径同一个函数（¥ + 千分位，2026-12-21 终审统一）
        content: {
          winnerName: winner.supplierName,
          ...(draft.winnerPrice ? { winnerPrice: formatWinnerPriceContent(draft.winnerPrice) } : {}),
        },
      });
      // 3.5 回传本步骤（2026-10-30）：通知书 docx 自动挂到定标阶段附件——此前只发供应商门户，
      //     定标步骤的附件列表空缺需手动补传（与公告向导 PUBLIC_ANNOUNCEMENT 回传同款）。
      //     非阻塞：门户发出已成事实，回传失败仅提示、不回滚不发。
      try {
        await uploadProjectStageAttachment(project.id, 'AWARD_DECISION', file, p.currentRound ?? 1);
      } catch (e) {
        toast.error(`通知书已发出供应商门户，但回传「定标」阶段附件失败：${userFacingMessage(e, '请手动补传')}`);
      }
      // 4. 台账导出留档（R6-8②：后端仅内存加工模板返回下载流、不回写——此前此处
      // 连返回的 blob 都丢弃，是纯浪费调用且"写入台账"承诺失实；真持久化待产品拍板后做）
      try { await exportNotificationLedger(draft); } catch {}
      onPublished?.();
      onClose();
    } catch (error) {
      setPublishError(userFacingMessage(error, '发出失败，请重试'));
    } finally {
      setPublishing(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchProjectAttributions()
        .then(setProjectOptions)
        .catch(() => setProjectOptions([]));
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      setStep("upload");
      setPreviewMode("letter");
      setErrorMessage(null);
      setSuccessMessage(null);
      setFileName("");
      setExporting(false);
      setProjectSearch("");
      setAutoFilling(false);
      setPublishing(false);
      setPublicity(null);
      setPublishError(null);
      setDeliverBusyId(null);
      setDeliverErrors({});

      const td = tenderDraft as Record<string, string>;
      setDraft({
        ...EMPTY_DRAFT,
        projectName: td.projectName ?? "",
        contactName: td.contactName ?? "",
        contactPhone: td.contactPhone ?? "",
        contactEmail: td.contactEmail ?? "",
      });
    }
  }, [isOpen, tenderDraft]);

  const handleFieldChange = (
    key: keyof NotificationLetterDraft,
    value: string,
  ) => {
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      if (key === "winnerPrice") {
        next.winnerPriceChinese = value.trim()
          ? numberToChineseAmount(value)
          : "";
      }
      return next;
    });
  };

  const handleContactSelect = (contact: { name: string; email: string; phone: string }) => {
    setDraft((prev) => ({
      ...prev,
      contactName: contact.name,
      contactPhone: contact.phone,
      contactEmail: contact.email,
    }));
  };

  const handleProjectSelect = (name: string) => {
    handleFieldChange("project", name);
    setProjectSearch("");
    setProjectDropdownOpen(false);
  };

  const filteredProjects = useMemo(() => {
    if (!projectSearch.trim()) return projectOptions.slice(0, 20);
    const q = projectSearch.toLowerCase();
    return projectOptions.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 20);
  }, [projectOptions, projectSearch]);

  const fields = useMemo(() => [
    { key: "category" as const, label: "类别", type: "select" as const, options: CATEGORY_OPTIONS },
    { key: "project" as const, label: "项目", type: "combo" as const },
    { key: "procurementMethod" as const, label: "采购方式", type: "select" as const, options: PROCUREMENT_METHOD_OPTIONS },
    { key: "projectName" as const, label: "项目名称", placeholder: "项目名称" },
    // 选择化（2026-12-21，spec §2）：有 winner 集合时为原生 select（单家也显示、选中回填金额）；
    // 无集合（独立编制入口/无评标结果）回退文本输入
    winnerOptions.length > 0
      ? { key: "winnerName" as const, label: "中标人名称", type: "select" as const, options: winnerOptions.map((w) => w.supplierName) }
      : { key: "winnerName" as const, label: "中标人名称", placeholder: "中标人名称" },
    { key: "department" as const, label: "需求部门", placeholder: "需求部门" },
    { key: "controlPrice" as const, label: "最高限价（元）", placeholder: "最高限价" },
    // 金额锁定（2026-12-21 终审用户裁定 a）：有 winner 集合时随下拉选中回填、集合价是权威——批量发出取的就是
    // 集合各家金额，可编辑只会造成「改了、预览可见、实际被丢弃」；readOnly 走与大写同款渲染路径。
    // 无集合（独立编制入口/无评标结果）保持可编辑
    winnerOptions.length > 0
      ? { key: "winnerPrice" as const, label: "中标金额（元）", placeholder: "中标金额（元）", readOnly: true }
      : { key: "winnerPrice" as const, label: "中标金额（元）", placeholder: "中标金额（元）" },
    { key: "winnerPriceChinese" as const, label: "中标金额（大写）", placeholder: "自动生成", readOnly: true },
    { key: "contactName" as const, label: "联系人", placeholder: "联系人", isContact: true },
    { key: "contactPhone" as const, label: "联系电话", placeholder: "联系电话" },
    { key: "contactEmail" as const, label: "联系邮箱", placeholder: "联系邮箱" },
    { key: "signatureDate" as const, label: "落款日期", placeholder: "选择日期", type: "date" as const },
    { key: "remark" as const, label: "备注", placeholder: "备注（选填）" },
  ], [winnerOptions]);

  const filledCount = fields.filter((f) => draft[f.key]?.trim()).length;
  const totalCount = fields.length;
  const remainingFields = totalCount - filledCount;
  const progressPercent = totalCount > 0 ? Math.round((filledCount / totalCount) * 100) : 0;
  // R6 终审 P2-7：无项目上下文时打开即提示（此前只在 publish 步按钮拦截，前期产出白做）
  const noProjectBanner = !project?.id ? (
    <div className="mb-3 flex items-start gap-2 rounded-lg bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-3 py-2 text-xs text-[var(--warning)]">
      <Info size={13} className="mt-0.5 shrink-0" />
      <span>当前为独立编制入口，未关联项目：可完成起草与导出留档，但公示状态查询与正式发布需从项目「定标」步骤发起。</span>
    </div>
  ) : null;
  // 批量清单读取中（发布步 + 有项目 + 有 winner 集合 + 行尚未到位）：与批量 effect 的拉取条件同口径——
  // 读取失败会回填 fallback 行，故行数为空只可能是仍在读取；此时「生成并发出」禁点，避免误报「全部已签收」
  const batchLoading = step === "publish" && winnerOptions.length > 0 && !!project?.id && batchRows.length === 0;
  // 接收方卡（发布步）：多家时主行改为「向下方勾选的 N 家逐家发出」的总述、说明句只留发出方式——
  // 校验承诺只对单家说（单家/无集合沿用现行文案；2026-12-21 终审）
  const multiWinnerCard = winnerOptions.length > 1;

  const commonInputClass =
    "mt-2 w-full rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] focus:shadow-[0_0_0_4px_rgba(113,152,242,0.08)] hover:border-[oklch(0.6_0.04_258_/_0.35)]";

  if (!isOpen) return null;

  const footerBar = (
          step === "deliver" ? (
            <>
              <button
                type="button"
                onClick={() => { setStep("upload"); setDeliverErrors({}); }}
                className="neu-btn-soft !h-[34px]"
              >
                ← 返回选择方式
              </button>
            </>
          ) : step === "publish" ? (
            <>
        {noProjectBanner}
              <button
                type="button"
                onClick={() => { setStep("edit"); setPublishError(null); }}
                disabled={publishing}
                className="neu-btn-soft !h-[34px]"
              >
                ← 返回编辑
              </button>
              <button
                type="button"
                onClick={() => void handlePublish()}
                disabled={publishing || !draft.winnerName?.trim() || batchLoading}
                title={batchLoading ? '正在读取送达状态，请稍候再试' : undefined}
                className="neu-btn-primary !h-[34px] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {publishing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                {publishing ? `发出中${docxUpPct > 0 ? ` ${docxUpPct}%` : '…'}` : "生成并发出通知书"}
              </button>
            </>
          ) : step === "edit" ? (
            <>
              <div className="flex items-center rounded-[14px] border border-[oklch(0.6_0.04_258_/_0.22)] bg-[oklch(1_0_0_/_0.4)] p-0.5 mr-auto">
                <button
                  type="button"
                  onClick={() => setPreviewMode("letter")}
                  className={[
                    "flex items-center gap-1.5 rounded-[12px] px-3 py-1.5 text-xs font-medium transition-all",
                    previewMode === "letter"
                      ? "bg-[rgba(107,149,240,0.12)] text-[rgba(75,110,200,1)]"
                      : "text-[color:var(--muted-foreground)] hover:text-[color:var(--foreground)]",
                  ].join(" ")}
                >
                  <FileTextIcon size={12} />
                  通知书
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode("table")}
                  className={[
                    "flex items-center gap-1.5 rounded-[12px] px-3 py-1.5 text-xs font-medium transition-all",
                    previewMode === "table"
                      ? "bg-[rgba(107,149,240,0.12)] text-[rgba(75,110,200,1)]"
                      : "text-[color:var(--muted-foreground)] hover:text-[color:var(--foreground)]",
                  ].join(" ")}
                >
                  <Table size={12} />
                  台账
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStep("upload");
                  setErrorMessage(null);
                }}
                className="neu-btn-soft !h-[34px]"
              >
                ← 返回选择方式
              </button>
              {project?.id ? (
                <button
                  type="button"
                  onClick={() => { setStep("publish"); setPublishError(null); }}
                  disabled={!draft.winnerName?.trim()}
                  title={!draft.winnerName?.trim() ? '请先填写中标人名称' : undefined}
                  className="neu-btn-primary !h-[34px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  下一步：发布配置 <ChevronRight size={14} />
                </button>
              ) : (
                /* 独立编制入口（采购文件编写 → 通知书中心）：无项目锚点不可发布——终点改为导出 docx 落盘 */
                <button
                  type="button"
                  onClick={() => void handleExportOnly()}
                  disabled={!draft.winnerName?.trim() || exporting}
                  title={!draft.winnerName?.trim() ? '请先填写中标人名称' : '导出通知书 docx 到本地（独立编制不发布）'}
                  className="neu-btn-primary !h-[34px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                  {exporting ? '导出中…' : '导出通知书'}
                </button>
              )}
            </>
          ) : undefined
  );

  /** 向导壳（2026-12-21，spec 2026-12-21-notification-letter-wizard-shell-design）：
   *  与公告发布向导同款近全屏大壳——头部图标井＋标题＋步骤指示＋X、内凹浅底滚动体、底栏动作区。 */
  const deliverTrack: boolean = step === "deliver";
  const stepSub = deliverTrack
    ? "文件递送 · 上传线下文书，按中标人定向发出"
    : step === "upload" ? "选择编制方式"
    : step === "edit" ? (project?.id ? "系统录入 · 内容编辑" : "内容编辑")
    : "发布配置";
  const stepChip = (label: string, active: boolean) => (
    <span className={["text-xs font-semibold", active ? "text-[var(--accent)]" : "text-[var(--muted-foreground)]"].join(" ")}>
      ○ {label}
    </span>
  );

  return (
    <>
      <div className="fixed inset-0 z-[500] flex flex-col">
        {/* 蒙层 */}
        <div
          className="absolute inset-0"
          style={{ background: "oklch(0.975 0.012 258 / 0.72)", backdropFilter: "blur(5px)" }}
          onClick={onClose}
        />
        {/* 瓷面大面板 */}
        <div
          className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]"
          style={{
            background: "linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))",
            boxShadow: "inset 0 1px 0 oklch(1 0 0 / 0.88), 3px 4px 16px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)",
          }}
        >
          {/* Header */}
          <div
            className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
            style={{
              background: "linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)",
              borderBottom: "1px solid oklch(0.6 0.04 258 / 0.14)",
            }}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
                style={{
                  background: "color-mix(in oklch, var(--accent-soft) 45%, transparent)",
                  boxShadow: "inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.1)",
                }}
              >
                <Mail size={17} className="text-[var(--accent)]" />
              </div>
              <div className="min-w-0">
                <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">中标通知书</div>
                <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">{stepSub}</div>
              </div>
            </div>
            <div className="flex items-center gap-3">
              {deliverTrack ? (
                <>
                  {stepChip("选择方式", step === "upload")}
                  <span className="text-[var(--muted-foreground)]">→</span>
                  {stepChip("文件递送", true)}
                </>
              ) : (
                <>
                  {stepChip("选择方式", step === "upload")}
                  <span className="text-[var(--muted-foreground)]">→</span>
                  {stepChip("内容编辑", step === "edit")}
                  <span className="text-[var(--muted-foreground)]">→</span>
                  {stepChip("发布配置", step === "publish")}
                </>
              )}
              <button type="button" onClick={onClose} className="neu-btn-soft !p-2">
                <X size={16} />
              </button>
            </div>
          </div>
          {/* Body（内凹浅底滚动区，向导同款） */}
          <div
            className="flex-1 min-h-0 overflow-y-auto px-6 py-5"
            style={{
              background: "oklch(0.975 0.012 258 / 0.32)",
              boxShadow: "inset 2px 3px 8px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)",
            }}
          >
        {step === "deliver" ? (
          <div className="mx-auto w-full max-w-3xl space-y-4 py-2">
            {/* 公示期状态（紧凑状态条；发出仍受后端 PUBLICITY_NOT_ENDED 硬闸，先行亮出避免死点） */}
            <div
              className="flex items-center gap-2.5 rounded-[14px] px-4 py-2.5"
              style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}
            >
              <Clock size={14} className={publicity?.canIssueAward ? 'text-[color:var(--success)]' : 'text-[color:var(--warning)]'} />
              <span className="text-xs font-semibold text-[color:var(--muted-foreground)]">公示期状态</span>
              <span className="min-w-0 flex-1 truncate text-sm">
                {publicity?.canIssueAward
                  ? <span className="font-semibold text-[color:var(--success)]">公示期已满，可发出中标通知书</span>
                  : publicity?.hasPublicity
                    ? <span className="text-[color:var(--warning)]">公示期未满（截止 {publicity.publicityEnd ? new Date(publicity.publicityEnd).toLocaleString('zh-CN') : '—'}），期满后方可发出</span>
                    : <span className="text-[color:var(--warning)]">{project?.id ? '尚未发布中标公告，发布并公示期满后方可发出中标通知书' : '未关联项目，无法查询公示状态'}</span>}
              </span>
            </div>
            {/* 逐家中标人列表（2026-12-21 优化）：单容器＋表头＋hairline 行；每家一份、已签收置灰、已发未签收可重发覆盖 */}
            <div
              className="overflow-hidden rounded-[18px]"
              style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.8)' }}
            >
              <div className="grid grid-cols-[minmax(0,1fr)_7rem_11rem_auto] items-center gap-3 border-b border-[oklch(0.6_0.04_258_/_0.12)] px-5 py-2.5 text-[12px] font-semibold text-[color:var(--muted-foreground)]">
                <span>中标人</span>
                <span className="text-right">中标金额</span>
                <span>送达状态</span>
                <span className="text-right">操作</span>
              </div>
              {batchRows.map((r) => (
                <div
                  key={r.supplierId}
                  className={`grid grid-cols-[minmax(0,1fr)_7rem_11rem_auto] items-center gap-3 border-b border-[oklch(0.6_0.04_258_/_0.08)] px-5 py-3 transition-colors duration-200 last:border-b-0 ${r.disabled ? 'opacity-55' : 'hover:bg-[oklch(1_0_0_/_0.4)]'}`}
                >
                  <span className="min-w-0 truncate text-sm font-semibold text-[color:var(--foreground)]">{r.supplierName}</span>
                  <span className="text-right text-xs tabular-nums text-[color:var(--foreground)]">
                    {r.bidPrice != null ? `¥${Number(r.bidPrice).toLocaleString('zh-CN')}` : '—'}
                  </span>
                  <span>
                    <span
                      className={[
                        'inline-flex items-center rounded-[5px] px-2 py-0.5 text-[11px] font-semibold',
                        r.status === 'signed'
                          ? 'bg-[oklch(0.55_0.03_258_/_0.1)] text-[color:var(--muted-foreground)]'
                          : r.status === 'delivered'
                            ? 'bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] text-[color:var(--warning)]'
                            : 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent)]',
                      ].join(' ')}
                      title={r.status === 'delivered' ? '再传文件＝重发覆盖（清回执）' : undefined}
                    >
                      {r.status === 'signed' ? '已签收，不可重发' : r.status === 'delivered' ? '已发未签收' : '未发'}
                    </span>
                  </span>
                  <label className={`flex justify-end ${r.disabled ? 'pointer-events-none' : ''}`}>
                    <input
                      type="file"
                      className="hidden"
                      accept=".pdf,.doc,.docx"
                      disabled={r.disabled || deliverBusyId !== null}
                      onChange={(e) => void deliverFile(r, e)}
                    />
                    <span className={`neu-btn-xs ${r.disabled || deliverBusyId !== null ? 'cursor-not-allowed opacity-60' : ''}`}>
                      {deliverBusyId === r.supplierId ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                      {deliverBusyId === r.supplierId ? '发出中…' : '选择文件并发出'}
                    </span>
                  </label>
                  {deliverErrors[r.supplierId] && (
                    <span className="col-span-4 -mt-1 text-xs text-[color:var(--danger)]">{deliverErrors[r.supplierId]}</span>
                  )}
                </div>
              ))}
              {batchRows.length === 0 && (
                <div className="py-5 text-center text-xs text-[color:var(--muted-foreground)]">
                  {winnerOptions.length === 0 && project?.id && winnersLoaded ? '缺少定标记录（中标人），请先在开评标管理端生成评标结果' : '正在读取中标人与送达状态…'}
                </div>
              )}
            </div>
            <p className="px-1 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">
              上传的文件将同步挂到「定标」步骤附件，并定向发出至对应中标人的供应商门户（每家一份、抬头与金额各自）；某家失败不影响其他家。
            </p>
          </div>
        ) : step === "upload" ? (
          <div className="flex flex-col items-center justify-center gap-5 py-4">
            <div className="grid w-full max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
              {/* ── 模式1：系统录入（2026-12-21 两轨改造，原「自动填入」）── */}
              <button
                type="button"
                onClick={() => void handleAutoFill()}
                disabled={autoFilling || !project?.id}
                className="group flex flex-col items-center gap-3 rounded-[16px] border-2 border-[color-mix(in_oklch,var(--success)_22%,transparent)] bg-[color-mix(in_oklch,var(--success)_4%,oklch(0.985_0.005_258))] px-6 py-9 text-center transition-all duration-300 hover:bg-[color-mix(in_oklch,var(--success)_8%,oklch(0.975_0.008_258))] disabled:opacity-50"
                style={{ boxShadow: "inset 2px 2px 6px oklch(0.55 0.03 258 / 0.1), inset -2px -2px 6px oklch(1 0 0 / 0.7)" }}
              >
                {autoFilling ? (
                  <>
                    <Loader2 size={22} className="animate-spin text-[color:var(--success)]" />
                    <div className="text-sm font-semibold text-[color:var(--foreground)]">正在读取项目与评标结果…</div>
                  </>
                ) : (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-[12px] text-[color:var(--success)]"
                      style={{ background: 'color-mix(in oklch, var(--success) 12%, transparent)' }}>
                      <Wand2 size={20} />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-[color:var(--foreground)]">系统录入</div>
                      <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">按项目数据与评标结果（第一中标候选人）直接生成，无需上传文件</div>
                    </div>
                  </>
                )}
              </button>

              {/* ── 模式2：文件递送（2026-12-21，spec 2026-12-21-notification-letter-delivery-modes-design）：
                  线下现成文书上传后按中标人逐家定向发出 ── */}
              <button
                type="button"
                onClick={() => { setDeliverErrors({}); setStep("deliver"); }}
                disabled={autoFilling || !project?.id}
                className="group flex flex-col items-center gap-3 rounded-[16px] border-2 border-dashed border-[oklch(0.55_0.05_258_/_0.18)] bg-[oklch(0.985_0.005_258)] px-6 py-9 text-center transition-all duration-300 hover:bg-[oklch(0.975_0.008_258)] disabled:opacity-50"
                style={{ boxShadow: "inset 2px 2px 6px oklch(0.55 0.03 258 / 0.1), inset -2px -2px 6px oklch(1 0 0 / 0.7)" }}
              >
                <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-[12px] text-[color:var(--accent)]">
                  <Upload size={20} />
                </div>
                <div>
                  <div className="text-sm font-semibold text-[color:var(--foreground)]">文件递送</div>
                  <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">上传线下制作的中标通知书文件，按中标人逐家定向发出至其供应商门户</div>
                </div>
              </button>
            </div>
            {fileName && !autoFilling && (
              <div className="flex max-w-2xl w-full items-center gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--success)_8%,transparent)] px-4 py-2">
                <FileText size={14} className="text-[color:var(--success)]" />
                <span className="text-sm text-[color:var(--foreground)]">{fileName}</span>
              </div>
            )}
          </div>
        ) : step === "publish" ? (
          /* ── 发布步骤：公示闸状态 + 定向发出 ── */
          <div className="flex flex-col items-center justify-center py-6">
            <div className="w-full max-w-lg space-y-4">
              {/* 接收方确认 */}
              <div className="rounded-[16px] px-5 py-4" style={{ background: 'color-mix(in oklch, var(--success) 5%, oklch(1 0 0 / 0.48))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                <div className="flex items-center gap-2">
                  <ShieldCheck size={15} className="text-[color:var(--success)]" />
                  <span className="text-xs font-bold text-[color:var(--muted-foreground)] uppercase tracking-[0.1em]">接收方</span>
                </div>
                <div className="mt-2 text-sm font-bold text-[color:var(--foreground)]">
                  {multiWinnerCard
                    ? `通知书将向下方勾选的 ${winnerOptions.length} 家中标人逐家发出（每家一份、抬头与金额各自）`
                    : draft.winnerName || '（未填中标人）'}
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">
                  {multiWinnerCard
                    ? '每家自动写入其门户「成交履约 · 成交通知」，并发送站内通知。'
                    : '通知书将定向发出至该中标人：自动写入其门户「成交履约 · 成交通知」，并发送站内通知；发出前会校验与定标中标人一致。'}
                </p>
              </div>
              {/* 公示闸状态 */}
              <div className="rounded-[16px] px-5 py-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                <div className="flex items-center gap-2">
                  <Clock size={15} className="text-[color:var(--warning)]" />
                  <span className="text-xs font-bold text-[color:var(--muted-foreground)] uppercase tracking-[0.1em]">公示期状态</span>
                </div>
                {publicity === null ? (
                  // R6-8①：无项目时显式空态，不再永久转圈（project 缺失时 effect 恒 return）
                  <div className="mt-2 flex items-center gap-2 text-sm text-[color:var(--muted-foreground)]">
                    {!project?.id
                      ? <><Info size={13} /> 独立编制入口未关联项目，无法查询公示状态</>
                      : <><Loader2 size={13} className="animate-spin" /> 正在查询公示状态…</>}
                  </div>
                ) : publicity.canIssueAward ? (
                  <div className="mt-2 flex items-center gap-2 text-sm font-semibold text-[color:var(--success)]">
                    <CheckCircle2 size={14} /> 公示期已满，可发出中标通知书
                  </div>
                ) : (
                  <div className="mt-2 text-sm text-[color:var(--warning)]">
                    {publicity.hasPublicity
                      ? `中标候选人公示期未满（截止 ${publicity.publicityEnd ? new Date(publicity.publicityEnd).toLocaleString('zh-CN') : '—'}），期满后方可发出`
                      : '尚未发布中标公告，发布并公示期满后方可发出中标通知书'}
                  </div>
                )}
                {/* 公示载体 + 已确认中标候选人（中标公告发布即链接/确认 rank1 推荐，2026-10-19） */}
                {publicity?.hasPublicity && (
                  <div className="mt-2 space-y-1 border-t border-[oklch(0.6_0.04_258_/_0.12)] pt-2 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">
                    {publicity.announcement && (
                      <div>
                        公示载体：{PUBLICITY_CARRIER_LABEL[publicity.announcement.type] ?? publicity.announcement.type}
                        《{publicity.announcement.title}》
                      </div>
                    )}
                    {publicity.winner && (
                      <div>
                        中标候选人：<span className="font-semibold text-[color:var(--foreground)]">{publicity.winner.supplierName}</span>
                        （评标第 1 名·已随公告确认）
                        {publicity.winner.bidPrice != null && ` · 中标金额 ¥${Number(publicity.winner.bidPrice).toLocaleString('zh-CN')}`}
                      </div>
                    )}
                  </div>
                )}
              </div>
              {/* 逐家发出清单（2026-12-21，spec §3）：每家一份、金额各自；已签收置灰、已发默认不勾（手勾=重发）、未发默认全勾 */}
              {winnerOptions.length > 0 && (
                <div className="rounded-[16px] px-5 py-4" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7)' }}>
                  <div className="flex items-center gap-2">
                    <Users size={15} className="text-[color:var(--accent)]" />
                    <span className="text-xs font-bold text-[color:var(--muted-foreground)] uppercase tracking-[0.1em]">逐家发出（{winnerOptions.length} 家中标人）</span>
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {batchRows.map((r) => (
                      <label key={r.supplierId} className={`flex items-center gap-2 rounded-[10px] px-3 py-2 text-sm ${r.disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                        <input
                          type="checkbox"
                          className="neu-checkbox"
                          checked={batchChecks[r.supplierId] ?? false}
                          disabled={r.disabled || publishing}
                          onChange={(e) => setBatchChecks((prev) => ({ ...prev, [r.supplierId]: e.target.checked }))}
                        />
                        <span className="flex-1 text-[color:var(--foreground)]">{r.supplierName}</span>
                        {r.bidPrice != null && <span className="text-xs text-[color:var(--muted-foreground)]">¥{Number(r.bidPrice).toLocaleString('zh-CN')}</span>}
                        <span className="text-[11px] text-[color:var(--muted-foreground)]">
                          {r.status === 'signed' ? '已签收，不可重发' : r.status === 'delivered' ? '已发未签收（勾选=重发换文件）' : '未发'}
                        </span>
                      </label>
                    ))}
                    {batchRows.length === 0 && <div className="text-xs text-[color:var(--muted-foreground)]">正在读取送达状态…</div>}
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">勾选多家将逐家生成并定向发出（每家一份、抬头与金额各自）；某家失败会继续下一家，结束后汇总。</p>
                </div>
              )}
              {publishError && (
                <div className="rounded-[10px] px-4 py-3 text-sm text-[color:var(--danger)]" style={{ background: 'color-mix(in oklch, var(--danger) 7%, transparent)' }}>
                  {publishError}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* Edit + Preview step */
          <div className="flex flex-row gap-4">
            {/* Editor (left) */}
            <section className="flex min-h-0 flex-1 flex-col rounded-[20px] wb-panel">
              <div className="shrink-0 border-b border-[oklch(0.6_0.04_258_/_0.16)] px-5 py-3">
                <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[color-mix(in_oklch,var(--accent)_50%,transparent)]">编辑区</div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[color:var(--muted-foreground)]">
                  <span className="tabular-nums">{filledCount}/{totalCount} 项已填写</span>
                  {remainingFields > 0 && (
                    <span className="text-[10px]">还差 {remainingFields} 项即可完成通知书填写</span>
                  )}
                  {fileName && <span className="text-[rgba(78,150,124,1)]">· {fileName}</span>}
                </div>
                {/* 填写进度条（与公告编辑器头部样式一致，2026-12-21 对齐裁定） */}
                <div className="mt-2 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[oklch(0.55_0.03_258_/_0.1)]">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${progressPercent}%`,
                        background: progressPercent === 100
                          ? 'oklch(0.6 0.13 164)'
                          : 'linear-gradient(90deg, oklch(0.5 0.16 258 / 0.9), oklch(0.6 0.1 258 / 0.7))',
                      }}
                    />
                  </div>
                  <span className="text-[11px] font-semibold tabular-nums text-[color:var(--muted-foreground)]">
                    {progressPercent}%
                  </span>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-5 tender-scroll">
                <div className="grid gap-3">
                  {fields.map((field) => {
                    const hasValue = draft[field.key]?.trim().length > 0;
                    const isAutoGenerated = field.readOnly;
                    const isContactField = field.isContact;

                    return (
                      <label
                        key={field.key}
                        className="block border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium text-[color:var(--foreground)]">{field.label}</span>
                          <div className="flex items-center gap-1.5">
                            {isContactField && (
                              <button
                                type="button"
                                onClick={() => setContactPickerOpen(true)}
                                className="flex h-6 w-6 items-center justify-center rounded-[10px] border border-[rgba(107,149,240,0.2)] bg-[rgba(107,149,240,0.06)] text-[rgba(75,110,200,1)] transition-all hover:bg-[rgba(107,149,240,0.12)]"
                                title="从联系人选择"
                              >
                                <UserCircle size={13} />
                              </button>
                            )}
                            <span
                              className={[
                                "rounded-[5px] px-2 py-0.5 text-[10px] font-semibold transition-all duration-200",
                                hasValue
                                  ? "bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]"
                                  : "bg-[color-mix(in_oklch,var(--danger)_10%,transparent)] text-[var(--danger)]",
                              ].join(" ")}
                            >
                              {hasValue ? (isAutoGenerated ? "已生成" : "已填写") : "待补充"}
                            </span>
                          </div>
                        </div>

                        {/* Select dropdown */}
                        {field.type === "select" ? (
                          <div className="relative mt-2">
                            <select
                              value={draft[field.key]}
                              onChange={(e) => {
                                handleFieldChange(field.key, e.target.value);
                                if (field.key === "winnerName") {
                                  const w = winnerOptions.find((o) => o.supplierName === e.target.value);
                                  if (w) pickWinner(w);
                                }
                              }}
                              className="w-full appearance-none rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 pr-10 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] focus:shadow-[0_0_0_4px_rgba(113,152,242,0.08)] hover:border-[oklch(0.6_0.04_258_/_0.35)]"
                            >
                              <option value="" disabled>请选择</option>
                              {field.options!.map((opt) => (
                                <option key={opt} value={opt}>{opt}</option>
                              ))}
                            </select>
                            <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-4">
                              <svg className="h-4 w-4 text-[color:var(--muted-foreground)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                              </svg>
                            </div>
                          </div>
                        ) : field.type === "combo" ? (
                          /* Combo dropdown + input */
                          <div className="relative mt-2">
                            <input
                              type="text"
                              value={projectDropdownOpen ? projectSearch : (draft[field.key] || "")}
                              onChange={(e) => {
                                setProjectSearch(e.target.value);
                                setProjectDropdownOpen(true);
                                handleFieldChange("project", e.target.value);
                              }}
                              onFocus={() => {
                                setProjectSearch(draft.project || "");
                                setProjectDropdownOpen(true);
                              }}
                              onBlur={() => {
                                // Delay to allow click on dropdown item
                                setTimeout(() => setProjectDropdownOpen(false), 200);
                              }}
                              placeholder="选择或输入项目名称"
                              className={commonInputClass}
                            />
                            {projectDropdownOpen && filteredProjects.length > 0 && (
                              <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto neu-pop rounded-[14px]">
                                {filteredProjects.map((p) => (
                                  <button
                                    key={p.name}
                                    type="button"
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() => handleProjectSelect(p.name)}
                                    className="w-full px-4 py-2 text-left text-sm text-[color:var(--foreground)] transition-colors hover:bg-[rgba(107,149,240,0.06)]"
                                  >
                                    {p.name}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : (
                          /* Regular input */
                          <div>
                            <input
                              type={field.type ?? "text"}
                              value={draft[field.key]}
                              onChange={(e) => handleFieldChange(field.key, e.target.value)}
                              placeholder={field.placeholder}
                              readOnly={isAutoGenerated}
                              className={[
                                commonInputClass,
                                isAutoGenerated ? "cursor-default bg-[oklch(1_0_0_/_0.3)] opacity-80" : "",
                              ].join(" ")}
                            />
                            {field.key === "signatureDate" && draft.signatureDate.trim() && (
                              <div className="mt-1 text-xs text-[color:var(--muted-foreground)] pl-1">
                                落款格式：{toChineseDate(draft.signatureDate)}
                              </div>
                            )}
                          </div>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Preview (right) */}
            <aside className="flex min-h-0 flex-[1.1] flex-col overflow-hidden rounded-[24px] wb-panel">
              <div className="shrink-0 border-b border-[oklch(0.6_0.04_258_/_0.16)] px-5 py-3">
                <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[color-mix(in_oklch,var(--accent)_50%,transparent)]">
                  预览区
                </div>
                <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">
                  {previewMode === "letter" ? "中标通知书 · 实时预览" : "台账记录 · 实时预览"}
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto tender-scroll">
                <div className="mx-3 my-2 px-2 py-2">
                  {previewMode === "letter" ? (
                    <NotificationPreview draft={draft} companyName={(project as ProjectManagementItem | null)?.companyName?.trim() || companyName || undefined} />
                  ) : (
                    <LedgerPreview draft={draft} />
                  )}
                </div>
              </div>
            </aside>
          </div>
        )}

        {errorMessage && (
          <div className="text-sm text-[color:var(--danger)]">
            {errorMessage}
          </div>
        )}

        {successMessage && (
          <div className="rounded-[10px] border border-[color-mix(in_oklch,var(--success)_28%,transparent)] bg-[var(--success)] px-5 py-3 text-sm font-medium text-white">
            {successMessage}
          </div>
        )}
          </div>
          {/* Footer（向导同款：渐变＋上 hairline＋34px 按钮组） */}
          <div
            className={["flex shrink-0 items-center gap-3 px-6 py-3.5", step === "edit" ? "" : "justify-end"].join(" ")}
            style={{
              background: "linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)",
              borderTop: "1px solid oklch(0.6 0.04 258 / 0.14)",
            }}
          >
            {footerBar}
          </div>
        </div>
      </div>

      {/* Contact picker（2026-10-21 改源公司信息管理·采购人条目） */}
      {contactPickerOpen && (
        <PurchaserPickerDialog
          isOpen={contactPickerOpen}
          onSelect={handleContactSelect}
          onClose={() => setContactPickerOpen(false)}
        />
      )}
    </>
  );
}

/** Convert YYYY-MM-DD date input to Chinese date format: 2026年6月10日 */
function toChineseDate(dateStr: string): string {
  if (!dateStr) return "";
  const match = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) {
    return `${parseInt(match[1], 10)}年${parseInt(match[2], 10)}月${parseInt(match[3], 10)}日`;
  }
  return dateStr;
}

function NotificationPreview({ draft, companyName }: { draft: NotificationLetterDraft; companyName?: string }) {
  return (
    <div className="space-y-5 text-sm leading-7 text-[color:var(--foreground)]">
      <h3 className="text-center text-lg font-semibold tracking-wide">中标通知书</h3>
      <p>
        <PreviewField value={draft.winnerName} placeholder="中标人名称" />：
      </p>
      <p className="text-indent-[2em]">
        我方组织的<PreviewField value={draft.projectName} placeholder="项目名称" />项目评标工作已结束，现确定贵单位为中标人。
      </p>
      <p className="text-indent-[2em]">
        中标金额为人民币：<PreviewField value={draft.winnerPrice} placeholder="中标金额" />
        元（大写：<PreviewField value={draft.winnerPriceChinese} placeholder="大写金额" />）。
      </p>
      <p className="text-indent-[2em]">
        请贵单位在收到中标通知书后，于一个工作日内以书面方式回复，确认中标通知书已被接受。
      </p>
      <p className="text-indent-[2em]">特此通知。</p>
      <div className="space-y-1 pl-[2em]">
        <p>联系人：<PreviewField value={draft.contactName} placeholder="联系人" /></p>
        <p>联系电话：<PreviewField value={draft.contactPhone} placeholder="联系电话" /></p>
        <p>电子邮箱：<PreviewField value={draft.contactEmail} placeholder="联系邮箱" /></p>
      </div>
      <div className="pt-8 text-right">
        <p>{companyName ?? "（采购人名称）"}</p>
        <p><PreviewField value={toChineseDate(draft.signatureDate)} placeholder="落款日期" /></p>
      </div>
    </div>
  );
}

/** Table preview showing the ledger row */
function LedgerPreview({ draft }: { draft: NotificationLetterDraft }) {
  const formatDate = (dateStr: string) => {
    if (!dateStr) return "";
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
  };

  const headers = ["时间", "类别", "项目", "项目名称", "中标人", "需求部门", "最高限价", "中标金额（元）", "采购方式", "备注"];
  const values = [
    formatDate(draft.signatureDate),
    draft.category,
    draft.project,
    draft.projectName,
    draft.winnerName,
    draft.department,
    draft.controlPrice,
    draft.winnerPrice,
    draft.procurementMethod,
    draft.remark,
  ];

  return (
    <div>
      <div className="mb-4 text-xs text-[color:var(--muted-foreground)]">新增台账记录预览：</div>
      <div className="overflow-x-auto rounded-[14px] border border-[rgba(230,236,248,0.82)]">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-[rgba(230,236,248,0.82)] bg-[rgba(244,248,255,0.6)]">
              {headers.map((h, i) => (
                <th key={i} className="whitespace-nowrap px-3 py-2.5 text-left font-semibold text-[color:var(--foreground)]">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {values.map((v, i) => (
                <td key={i} className="whitespace-nowrap border-b border-white/40 px-3 py-2.5 text-[color:var(--foreground)]">
                  {v ? (
                    <span>{v}</span>
                  ) : (
                    <span className="text-[color-mix(in_oklch,var(--danger)_50%,transparent)]">—</span>
                  )}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PreviewField({ value, placeholder }: { value: string; placeholder: string }) {
  if (value.trim()) {
    return <span className="border-b border-[color-mix(in_oklch,var(--success)_25%,transparent)]">{value}</span>;
  }
  return (
    <span className="border-b border-dashed border-[color-mix(in_oklch,var(--danger)_25%,transparent)] text-[color-mix(in_oklch,var(--danger)_55%,transparent)]">
      {placeholder}
    </span>
  );
}
