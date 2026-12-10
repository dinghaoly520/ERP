"use client";

/**
 * 供应商资料向导（注册与转正共用，2026-12-10）：
 * 1 身份与账号  2 企业与业务  3 联系人  4 资质与履历  5 企业信用  6 确认提交
 *
 * mode="register"：游客正式注册（/register），六步全走。
 * mode="convert"：临时供应商转为正式（/convert，用户裁定「转为正式供应商就必须提供完整数据」）——
 *   账号已在，去掉第 1 步，其余五步与注册同一套界面、同一套校验；用临时注册时已有的企业信息、
 *   联系人、标签起底；上传走登录态接口；提交到转正审批。内部步骤序号与注册保持一致（只是不显示、
 *   不可达第 0 步），校验与各步面板不用各写一套。
 *
 * useAutoSave 本机草稿：登录用户按 userId 键、游客按固定匿名键（register:anonymous），
 * 提交成功即清；登录态切回时匿名草稿由隐私清理 effect 移除（SUP-P2-07）。转正草稿另用 convert:<userId> 键。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import dayjs from "dayjs";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight, Building2, CheckCircle2, Download, Eye, FileWarning, ImagePlus, Info, KeyRound, Mail, Paperclip, Plus, ShieldCheck, Tags, Trash2, Upload, X } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { authApi } from "@/lib/api/auth";
import { supplierApi, type ConvertToRegularPayload } from "@/lib/api/supplier";
import { uploadFile, uploadRegistrationFile, type RegistrationUploadCredentials } from "@/lib/api/upload";
import { useAutoSave, useDismissRecoveryWhenDataChanges } from "@/hooks/use-auto-save";
import { getErrorMessage, getRegistrationDraftKey } from "@/lib/registration-validation";
import { replaceObjectUrlPreview, revokeObjectUrlPreview } from "@/lib/object-url-preview";
import { RegisterAgreement } from "@/components/register-agreement";
import { BusinessTagField } from "@/components/registration/business-tag-field";
import { RegSearchSelect, UnitSearchSelect } from "@/components/registration/unit-search-select";
import { SUPPLIER_WITHDRAW_LIMIT, isPasswordAcceptable, PASSWORD_POLICY_MESSAGE } from "@water-erp/shared";
import { PasswordField } from "@/components/registration/password-field";
import { RegistrationField, RegistrationSection, RegistrationShell, type RegistrationStep } from "@/components/registration/registration-shell";
import { SpButton, SpDialog, SpSwitch } from "@/components/ui";
import { ENTERPRISE_TYPES, INDUSTRY_GROUPS, COMPANY_PROFILE_MAX, qualTypeSelectOptions, CREDIT_REQUIRED_QUAL_TYPES, CREDIT_OPTIONAL_QUAL_TYPES, CONVERT_PAYLOAD_VERSION } from "@/constants/supplier";
import { FilePreviewModal, type FilePreviewTarget } from "@/components/registration/file-preview-modal";
import { formatCNYCaps, shiftDecimal } from "@/lib/currency-caps";
import { sanitizePhoneInput } from "@/lib/phone-input";
import "@/styles/pages/register2.css";
import { NeuSelect } from '@/components/neu-select';

interface ContactRow { name: string; gender: string; phone: string; idCard: string; email: string; position: string; isPrimary: boolean }
interface BankRow { accountName: string; bankName: string; bankBranch: string; accountNo: string; isDefault: boolean }
interface QualRow { type: string; name: string; fileUrl: string; attachments: { name: string; url: string }[]; validFrom: string; validTo: string; permanent?: boolean }
interface PerfRow { projectName: string; clientName: string; contractAmount: string; signDate: string; description: string; contractFirstPage: { name: string; url: string } | null; contractTocPage: { name: string; url: string } | null; contractSignPage: { name: string; url: string } | null; extraProofs: { name: string; url: string }[]; paymentProofs: { name: string; url: string }[] }
interface FileAsset { url: string; originalName: string }
/** 转正起底用的临时供应商资料（资料接口回包，只列这里读到的字段） */
interface ConvertProfile { isTemporary?: boolean; name?: string; contacts?: { isPrimary?: boolean; phone?: string }[] }

const STEPS = [
  { label: "身份与账号", description: "验证登录身份" },
  { label: "企业与业务", description: "登记主体与业务方向" },
  { label: "联系人", description: "维护业务联系人" },
  { label: "资质与履历", description: "补充账户、证照与业绩" },
  { label: "企业信用", description: "信用与合规材料" },
  { label: "确认提交", description: "核对资料并提交审核" },
] satisfies RegistrationStep[];

/* 企业信用步材料说明（2026-12-10 用户裁定）：每个上传块的一行说明文案，键=CREDIT_*_QUAL_TYPES 材料名 */
const CREDIT_QUAL_HINTS: Record<string, string> = {
  信用中国截图: "creditchina.gov.cn 查询结果的截图",
  纳税证明: "近一年纳税证明",
  社保缴纳证明: "社保经办机构出具的缴纳证明（与所填参保人数互为印证）",
  失信及严重违法查询截图: "失信被执行人与政府采购严重违法失信查询结果",
  无重大违法承诺书: "企业盖章的无重大违法记录承诺函",
};
// B3-1：词表收敛至 constants/supplier 单一来源（旧本地表把「职业健康安全管理体系认证」
// 误写为「职业健康管理体系认证」入库）；营业执照为首行 type 固定的必填资质行，下拉不重复提供
// （候选构造见 qualTypeSelectOptions——注册经 excludeLicense 排除营业执照）

/* 注册会话 token 暂存键（tab 级；与密码同级的凭据不进 localStorage 草稿） */
const REG_SESSION_KEY = "register:reg-session";

/* 材料上传入口（注册与转正共用一个形状）：注册走带凭证的注册上传口，转正走登录态上传口 */
type UploadFn = (file: File) => Promise<FileAsset>;
/** 登录态上传自带失败提示——用它包一层，上传小组件不再二次弹「上传失败，请重试」 */
class SilentUploadError extends Error {
  constructor(cause: unknown) { super(cause instanceof Error ? cause.message : "上传失败"); }
}

/* ── 主体业绩（2026-12-09 用户裁定大改）：至少 2 项、各项信息均必填；证明材料须含
   合同首页/目录页/盖章签字页三张必传页；银行汇款凭证或发票至少 1 份。
   入库仍并进 proofFiles（kind 标记用途、三张页名称带页别前缀），读取端平铺展示不受影响 ── */
/** 业绩整行全空判定（提交时过滤；填了任意一项则整行按必填校验） */
function isPerfRowEmpty(p: PerfRow) {
  return !p.projectName.trim() && !p.clientName.trim() && !p.contractAmount.trim() && !p.signDate && !p.description.trim()
    && !p.contractFirstPage && !p.contractTocPage && !p.contractSignPage && p.extraProofs.length === 0 && p.paymentProofs.length === 0;
}
/** 表单行 → 入库载荷：三张必传页 + 其他证明 + 汇款/发票，kind 标记用途（注册与补正两条提交路共用） */
function perfProofFilesOf(p: PerfRow) {
  return [
    ...(p.contractFirstPage ? [{ ...p.contractFirstPage, kind: "contract_first" }] : []),
    ...(p.contractTocPage ? [{ ...p.contractTocPage, kind: "contract_toc" }] : []),
    ...(p.contractSignPage ? [{ ...p.contractSignPage, kind: "contract_sign" }] : []),
    ...p.extraProofs.map((f) => ({ ...f, kind: "proof" })),
    ...p.paymentProofs.map((f) => ({ ...f, kind: "payment" })),
  ];
}
/** 入库载荷 → 表单行（补正/撤回回填）：按 kind 拆回三张页/其他证明/汇款发票；无 kind 的旧数据归入其他证明 */
function perfRowFromStored(p: any): PerfRow {
  const files: { name?: string; url: string; kind?: string }[] = p.proofFiles ?? [];
  const page = (kind: string) => {
    const f = files.find((x) => x.kind === kind);
    return f ? { name: f.name ?? "", url: f.url } : null;
  };
  return {
    projectName: p.projectName ?? "", clientName: p.clientName ?? "", contractAmount: p.contractAmount ?? "",
    signDate: p.signDate ? String(p.signDate).slice(0, 10) : "", description: p.description ?? "",
    contractFirstPage: page("contract_first"), contractTocPage: page("contract_toc"), contractSignPage: page("contract_sign"),
    extraProofs: files.filter((f) => !f.kind || f.kind === "proof").map((f) => ({ name: f.name ?? "", url: f.url })),
    paymentProofs: files.filter((f) => f.kind === "payment").map((f) => ({ name: f.name ?? "", url: f.url })),
  };
}

/* 多文件上传（附加材料 / 业绩证明） */
function MultiFiles({ value, onChange, label = "上传附件", upload, onPreview }: {
  value: { name: string; url: string }[];
  onChange: (v: { name: string; url: string }[]) => void;
  label?: string;
  upload: UploadFn;
  /** 窗口预览回调（2026-10-09）：注册页未登录无法回看服务器文件，预览基于本地 File 副本 */
  onPreview?: (p: { src: string; name: string }) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [localPreviews, setLocalPreviews] = useState<Record<string, string>>({});
  // 稳健性（2026-10-09 复查）：cleanup 挂整个 map 会在每次新增上传时把仍在引用的旧预览
  // URL 一并 revoke（先前附件预览点开白图）。改为 ref 快照 + 卸载统一回收；移除条目即时回收。
  const previewsRef = useRef(localPreviews);
  previewsRef.current = localPreviews;
  useEffect(() => () => { Object.values(previewsRef.current).forEach((u) => URL.revokeObjectURL(u)); }, []);

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { toast.warning("注册附件不能超过10MB"); return; }
    setBusy(true);
    try {
      const asset: FileAsset = await upload(file);
      onChange([...value, { name: asset.originalName || file.name, url: asset.url }]);
      if (onPreview) setLocalPreviews((m) => ({ ...m, [asset.url]: URL.createObjectURL(file) }));
    } catch (error: unknown) {
      if (!(error instanceof SilentUploadError)) toast.error(getErrorMessage(error, "上传失败，请重试"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="reg-files">
      {value.map((f, i) => (
        <span key={`${f.url}-${i}`} className="reg-file-chip">
          <Paperclip size={11} />
          <span>{f.name}</span>
          {onPreview && localPreviews[f.url] && (
            <button type="button" className="reg-file-x" aria-label={`预览 ${f.name}`} title="窗口预览"
              onClick={() => onPreview({ src: localPreviews[f.url], name: f.name })}>
              <Eye size={11} />
            </button>
          )}
          <button type="button" className="reg-file-x" aria-label="移除附件" onClick={() => {
            const removedUrl = value[i].url;
            onChange(value.filter((_, j) => j !== i));
            setLocalPreviews((m) => {
              if (!m[removedUrl]) return m;
              const next = { ...m };
              URL.revokeObjectURL(next[removedUrl]);
              delete next[removedUrl];
              return next;
            });
          }}>
            <X size={11} />
          </button>
        </span>
      ))}
      <button type="button" className="reg-add-file" disabled={busy} onClick={() => inputRef.current?.click()}>
        <Plus size={11} />
        {busy ? "上传中…" : label}
      </button>
      <input ref={inputRef} type="file" hidden accept=".pdf,.jpg,.jpeg,.png" onChange={pick} />
    </div>
  );
}

/* 单文件上传按钮（资质主文件） */
function SingleFile({ url, onPicked, upload, onPreview }: {
  url: string;
  onPicked: (a: FileAsset | null) => void;
  upload: UploadFn;
  onPreview?: (p: { src: string; name: string }) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [localPreview, setLocalPreview] = useState<{ src: string; name: string } | null>(null);
  useEffect(() => () => { if (localPreview) URL.revokeObjectURL(localPreview.src); }, [localPreview]);
  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { toast.warning("注册附件不能超过10MB"); return; }
    setBusy(true);
    try {
      onPicked(await upload(file));
      if (onPreview) setLocalPreview({ src: URL.createObjectURL(file), name: file.name });
    } catch (error: unknown) {
      onPicked(null);
      if (!(error instanceof SilentUploadError)) toast.error(getErrorMessage(error, "上传失败，请重试"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        <button type="button" className="reg-btn reg-btn--file" disabled={busy} onClick={() => inputRef.current?.click()}>
          <Upload size={13} />
          {busy ? "上传中…" : url ? "已上传 · 重新上传" : "上传文件"}
        </button>
        {onPreview && (
          <button type="button" className="reg-btn reg-btn--file" disabled={busy || !localPreview}
            title={localPreview ? "窗口预览" : "重新上传后可预览（注册完成前服务器文件需登录查看）"}
            onClick={() => localPreview && onPreview(localPreview)}>
            <Eye size={13} /> 预览
          </button>
        )}
      </span>
      <input ref={inputRef} type="file" hidden accept=".pdf,.jpg,.jpeg,.png" onChange={pick} />
    </>
  );
}

export function RegistrationWizard({ mode = "register" }: { mode?: "register" | "convert" }) {
  const router = useRouter();
  const { user } = useAuth();
  const isConvert = mode === "convert";
  // 转正没有「身份与账号」步（账号已在）：从第 2 步起走。内部步骤序号与注册保持一致，
  // 步骤条显示时再换算——校验与各步面板不用按模式各写一套序号
  const FIRST_STEP = isConvert ? 1 : 0;

  const [step, setStep] = useState(FIRST_STEP);
  const [maxVisitedStep, setMaxVisitedStep] = useState(FIRST_STEP);
  /* 转正模式（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：
     - convertProfile：临时注册时已有的资料，用来起底；非临时供应商进了转正页不许提交；
     - convertAccountPhone：账号手机号（取现有主要联系人）——转正时主要联系人手机号须与它一致，
       后端同闸（换主联系人手机号须走资料变更，不随转正改账号）；
     - convertFilledRef：起底只做一次（有未完成草稿时先让用户选「继续填写 / 重新开始」）。 */
  const [convertProfile, setConvertProfile] = useState<ConvertProfile | null>(null);
  const [convertAccountPhone, setConvertAccountPhone] = useState("");
  const convertFilledRef = useRef(false);
  const convertTypedRef = useRef(false); // 没理恢复提示直接开填：起底不得覆盖他刚输入的内容
  const convertIneligible = isConvert && !!convertProfile && !convertProfile.isTemporary;
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submissionError, setSubmissionError] = useState("");

  /* 第 1 部分：账号 + 基本信息 */
  // 用户名固定取「机构代码」、联系人/邮箱在第二步维护，故此处仅保留密码
  const [account, setAccount] = useState({ password: "", confirmPassword: "" });
  const [basic, setBasic] = useState({
    logoUrl: "", name: "", creditCode: "", country: "中国", region: "",
    detailedAddress: "", registeredAddress: "", registeredCapital: "", enterpriseType: "", industry: "",
    establishedDate: "", companyProfile: "",
    businessScope: "", legalPerson: "", legalPersonIdCard: "", legalPersonPhone: "", companyEmail: "", companyWebsite: "",
  });
  const [logoPreviewUrl, setLogoPreviewUrl] = useState("");
  const logoPreviewUrlRef = useRef("");
  // 法定代表人身份证扫描件（2026-09-29）：必传支撑材料，随资质列表落库（type=法定代表人身份证）
  // 身份证正反面（2026-10-09）：正面=人像面（fileUrl 落库），反面=国徽面（attachments 落库，审核端两条均可见）
  const [legalIdFront, setLegalIdFront] = useState("");
  const [legalIdBack, setLegalIdBack] = useState("");
  const [filePreview, setFilePreview] = useState<FilePreviewTarget>(null);
  // 业务标签：以标签库选择为主（自创标签提交后进入待审核，审核通过入池）
  const [tags, setTags] = useState<string[]>([]);
  const [tagOptions, setTagOptions] = useState<{ id: string; name: string }[]>([]);
  // 注册手机验证码（后端必填）
  const [registrationPhone, setRegistrationPhone] = useState("");
  const [registrationCode, setRegistrationCode] = useState("");
  const [codeSending, setCodeSending] = useState(false);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [codeStatus, setCodeStatus] = useState<"idle" | "checking" | "ok" | "bad">("idle");
  // 注册会话（2026-10-09）：步骤 0 验证消费验证码后服务端签发的 token，向导上传/最终提交凭它
  // 走完全程——验证码使命在步骤 0 即完成，后续步骤不再受 5 分钟验证码时效约束
  const [regSession, setRegSession] = useState<{ token: string; phone: string; code: string } | null>(null);
  const [verifying, setVerifying] = useState(false);
  // 归属公司（账号管理按公司分组）：注册时选择
  const [companyOptions, setCompanyOptions] = useState<{ id: string; name: string }[]>([]);
  const [belongCompany, setBelongCompany] = useState(""); // 归属公司名称（62 家名单选择；提交时随 companyId 传后端自动建档）

  /* 第 2-5 部分 */
  const [contacts, setContacts] = useState<ContactRow[]>([{ name: "", gender: "", phone: "", idCard: "", email: "", position: "", isPrimary: true }]);
  const [banks, setBanks] = useState<BankRow[]>([]);
  const [quals, setQuals] = useState<QualRow[]>([{ type: "营业执照", name: "", fileUrl: "", attachments: [], validFrom: "", validTo: "", permanent: true }]);
  const [perfs, setPerfs] = useState<PerfRow[]>([]);

  /* 第 5 部分：企业信用（2026-12-10 用户裁定）——必传三样材料+社保参保人数必填，两样选传；
     材料随资质列表落库（type=材料名，与法定代表人身份证同款轨），人数走 socialInsuranceHeadcount */
  const [creditUploads, setCreditUploads] = useState<Record<string, string>>({});
  const [headcount, setHeadcount] = useState("");

  const [agree, setAgree] = useState(false);
  const [creditCodeDuplicate, setCreditCodeDuplicate] = useState(false);
  // 信用代码命中状态快照（2026-10-16）：REJECTED=驳回壳重开模式——手机号查重的「自命中」豁免依据
  //（存量壳 User.phoneIdx 可能残存，前端盲索引查重分不清「壳自己」还是「他人」，放行交后端 F1 自排除裁决）
  const [creditCodeHitStatus, setCreditCodeHitStatus] = useState<string | null>(null);
  const [legalIdCardDuplicate, setLegalIdCardDuplicate] = useState(false);
  const [phoneDuplicate, setPhoneDuplicate] = useState(false); // 注册手机号失焦查重（2026-10-16）
  // 退回补正 / 驳回重注册 / 撤回壳回填 检测（2026-10-14 / 2026-11-25）：公司名失焦查公开状态——
  // RETURNED→横幅引导进入补正（主联系人短信验证→回填→原位重提）；REJECTED→提示可正常重注册（后端壳重开）；
  // PENDING→审核中提示（撤销入口在登录页进度查询，2026-11-30 用户裁定）；WITHDRAWN→已撤回（可加载撤回前数据重报）
  const [correction, setCorrection] = useState<{
    status: "RETURNED" | "REJECTED" | "PENDING" | "WITHDRAWN" | null;
    reason?: string;
    name?: string;
    creditCode?: string;
    maskedPhone?: string;
    token?: string;
    withdrawCount?: number;
    withdrawToken?: string;
    withdrawMaskedPhone?: string;
  }>({ status: null });
  const [correctionCode, setCorrectionCode] = useState("");
  const [correctionSending, setCorrectionSending] = useState(false);
  const [correctionCooldown, setCorrectionCooldown] = useState(0);
  const [correctionLoading, setCorrectionLoading] = useState(false);
  // 撤回壳回填小流：填注册手机号→发码→输码→验证并回填（与登录页撤销申请共用发码端点，手机号须与主联系人一致）
  const [withdrawCode, setWithdrawCode] = useState("");
  const [withdrawPhone, setWithdrawPhone] = useState("");
  const [withdrawSending, setWithdrawSending] = useState(false);
  const [withdrawCooldown, setWithdrawCooldown] = useState(0);
  const [withdrawLoading, setWithdrawLoading] = useState(false);
  const [withdrawFormOpen, setWithdrawFormOpen] = useState(false);
  // 回填小流在途守卫：同步 ref 挡状态更新前的连点；correctionKeyRef 跟踪当前目标（信用代码）——
  // 途中公司名失焦换了目标（checkNameForCorrection 重建 correction）后到达的响应一律丢弃，
  // 否则旧申请的「验证码已发送至」会挂到新目标上
  const withdrawSendInFlight = useRef(false);
  const withdrawLoadInFlight = useRef(false);
  const correctionKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => { correctionKeyRef.current = correction.creditCode; }, [correction.creditCode]);
  // 撤回壳回填会话激活（回填后查重必命中自身撤回壳行，豁免同补正）
  const inWithdrawReload = correction.status === "WITHDRAWN" && !!correction.withdrawToken;

  /* 本机注册草稿暂存与恢复（localStorage） */
  const draftData = useMemo(() => ({
    step,
    registrationPhone,
    basic, tags, contacts, banks, quals, perfs,
    legalIdFront, legalIdBack,
    creditUploads, headcount, // 企业信用步（2026-12-10）：漏存会导致恢复后静默丢失
    belongCompany, // 步骤 0 必填（B1-3，2026-09-30）：漏存会导致恢复后静默丢失、须自查重选
  }), [step, registrationPhone, basic, tags, contacts, banks, quals, perfs, legalIdFront, legalIdBack, creditUploads, headcount, belongCompany]);
  const recoverableDraftKey = getRegistrationDraftKey(user?.id);
  const [showRecovery, setShowRecovery] = useState(false);
  // SUP-P2-07：游客（未登录）也启用本机草稿——固定匿名键；登录态切回时既有隐私清理
  // effect 会移除匿名草稿。此前 enabled 仅登录用户可享，页头注释与恢复横幅承诺的
  // 能力对主流程（游客注册，六步长表单）不可达，误关/崩溃即全丢。
  // 恢复提示还开着（用户还没选「继续填写」或「重新开始」）时先不自动保存：不然用户直接开始填，旧草稿 0.8 秒后就被新内容盖掉。
  // 草稿内容一变（用户直接开始填）就把提示收起——等于替用户选了不恢复，之后照常自动保存（与提交页同一口径）
  // 转正草稿另用一套键（按用户编号），不与注册草稿串；转正页等登录态就绪后才挂本向导，user 在挂载时已在
  const draftKey = isConvert ? `convert:${user?.id}` : (recoverableDraftKey ?? "register:anonymous");
  const draft = useAutoSave(draftKey, draftData, { enabled: true, paused: showRecovery });
  useDismissRecoveryWhenDataChanges(showRecovery, draftData, () => { convertTypedRef.current = true; setShowRecovery(false); });
  const draftTimeLabel = draft.storedAt ? dayjs(draft.storedAt).format("MM月DD日 HH:mm") : "";
  const { restoreDraft } = draft;
  const restoreRegistrationDraft = useCallback(
    () => restoreDraft() as Partial<typeof draftData> | null,
    [restoreDraft],
  );
  // 隐私清理（B1-3 修正，2026-09-30）：仅登录态访问 /register 时移除匿名草稿（登录用户
  // 不该残留游客期草稿）。此前条件写反（未登录才删）——/register 是游客路由 user 恒
  // null，等于每次挂载/刷新先删掉草稿，SUP-P2-07 的游客草稿保障完全失效。
  useEffect(() => {
    if (!user?.id || isConvert) return; // 转正页虽是登录态，但与游客注册草稿无关——不动它
    try {
      localStorage.removeItem("supplier_draft:register:anonymous");
    } catch {
      // 隐私清理不应阻塞注册流程。
    }
  }, [user?.id]);
  useEffect(() => () => {
    revokeObjectUrlPreview(logoPreviewUrlRef.current);
    logoPreviewUrlRef.current = "";
  }, []);
  // 归属公司选项（拉取失败不阻塞注册——留空即未归属，admin 可后补）
  useEffect(() => {
    authApi.companyOptions()
      .then(setCompanyOptions)
      .catch(() => setCompanyOptions([]));
  }, []);
  // 恢复检测（B1-3 修正，2026-09-30）：游客键同样要检测——此前 recoverableDraftKey 为
  // null（游客）时提前 return，恢复横幅对主流程（游客注册）是死代码；restoreDraft 绑定
  // 的就是上方 useAutoSave 实例（游客=匿名键），直接调用即可。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const recovered = restoreRegistrationDraft();
      if (recovered && (recovered.basic?.name || recovered.basic?.creditCode)) {
        setShowRecovery(true);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [restoreRegistrationDraft]);

  function acceptRecovery() {
    const d = restoreRegistrationDraft();
    if (!d) return;
    setBasic((b) => ({ ...b, ...d.basic }));
    setTags(Array.isArray(d.tags) ? d.tags.filter(Boolean) : []);
    if (d.registrationPhone) setRegistrationPhone(d.registrationPhone);
    setContacts(d.contacts?.length ? d.contacts.map((c: ContactRow) => ({ ...c })) : contacts);
    setBanks(d.banks?.length ? d.banks.map((b: BankRow) => ({ ...b })) : []);
    setQuals(d.quals?.length ? d.quals.map((q: QualRow) => ({ ...q, attachments: q.attachments ?? [] })) : quals);
    setPerfs(d.perfs?.length ? d.perfs.map((p: PerfRow) => {
      const legacy = p as PerfRow & { proofFiles?: { name: string; url: string }[] };
      return {
        ...p,
        contractFirstPage: p.contractFirstPage ?? null,
        contractTocPage: p.contractTocPage ?? null,
        contractSignPage: p.contractSignPage ?? null,
        extraProofs: p.extraProofs ?? legacy.proofFiles ?? [], // 旧草稿的平铺证明材料归入其他证明
        paymentProofs: p.paymentProofs ?? [],
      };
    }) : []);
    if (d.legalIdFront) setLegalIdFront(d.legalIdFront);
    if (d.legalIdBack) setLegalIdBack(d.legalIdBack);
    const legacyLegalId = (d as { legalIdFile?: string }).legalIdFile; // 旧草稿兼容：单文件视为正面
    if (!d.legalIdFront && legacyLegalId) setLegalIdFront(legacyLegalId);
    if (d.creditUploads) setCreditUploads(d.creditUploads); // 企业信用步（2026-12-10）：材料上传映射一并恢复
    if (d.headcount) setHeadcount(d.headcount);
    if (d.belongCompany) setBelongCompany(d.belongCompany); // B1-3：归属公司一并恢复
    // 下限取起始步：转正模式没有第 0 步（身份与账号），草稿里缺步骤号时不能落到不渲染的面板上
    const recoveredStep = Math.max(FIRST_STEP, Math.min(Number(d.step) || FIRST_STEP, STEPS.length - 1));
    setStep(recoveredStep);
    setMaxVisitedStep(recoveredStep);
    draft.markClean();
    convertFilledRef.current = true; // 选了「继续填写」：表单由草稿恢复，转正不再拿资料起底覆盖
    setShowRecovery(false);
    toast.success(isConvert ? "已恢复本机草稿" : "已恢复本机草稿（密码需重新输入）");
  }
  // 「重新开始」只丢读到的那份旧草稿，表单和用户这次填的内容不动（与提交页「丢弃」同一口径）
  function discardRecovery() { draft.discardDraft(); setShowRecovery(false); }

  /* 标签库（公开接口，注册页可用） */
  useEffect(() => {
    authApi.listBusinessTags().then(setTagOptions).catch(() => setTagOptions([]));
  }, []);
  const inTagPool = useCallback((t: string) => tagOptions.some((o) => o.name === t), [tagOptions]);

  /* 验证码输满 6 位 → 400ms 防抖预检（不消费），即时反馈 ✓/✗ */
  useEffect(() => {
    setCodeStatus("idle");
    const code = registrationCode.trim();
    if (code.length !== 6 || !/^1[3-9]\d{9}$/.test(registrationPhone.trim())) return;
    setCodeStatus("checking");
    const timer = setTimeout(() => {
      authApi.checkRegistrationCode(registrationPhone.trim(), code)
        .then(() => setCodeStatus("ok"))
        .catch(() => setCodeStatus("bad"));
    }, 400);
    return () => clearTimeout(timer);
  }, [registrationCode, registrationPhone]);

  /* 注册会话：持久化（tab 级）/ 恢复 / 防陈旧失效 */
  const persistRegSession = useCallback((s: { token: string; phone: string; code: string } | null) => {
    setRegSession(s);
    try {
      if (s) sessionStorage.setItem(REG_SESSION_KEY, JSON.stringify({ token: s.token, phone: s.phone }));
      else sessionStorage.removeItem(REG_SESSION_KEY);
    } catch { /* 存储失败不阻塞注册 */ }
  }, []);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(REG_SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as { token?: string; phone?: string };
      if (saved.token && saved.phone) setRegSession({ token: saved.token, phone: saved.phone, code: "" });
    } catch { /* 会话恢复失败不阻塞注册 */ }
  }, []);
  // 防陈旧：验证后改动手机号/验证码 → 会话作废，须回步骤 0 重新验证
  //（空值=刷新/草稿恢复后未重输，不作废——sessionStorage 恢复的就是原会话）
  useEffect(() => {
    if (!regSession) return;
    const phoneChanged = registrationPhone.trim() !== "" && registrationPhone.trim() !== regSession.phone;
    const codeChanged = registrationCode.trim() !== "" && registrationCode.trim() !== regSession.code;
    if (phoneChanged || codeChanged) persistRegSession(null);
  }, [registrationPhone, registrationCode, regSession, persistRegSession]);
  /* 上传凭证：会话 token 优先；未验证（步骤 0 传 logo）回落 phone+code（码新鲜可用） */
  const regUploadCredentials = useCallback(
    (): RegistrationUploadCredentials =>
      regSession ? { token: regSession.token } : { phone: registrationPhone, code: registrationCode },
    [regSession, registrationPhone, registrationCode],
  );
  /* 材料上传入口（注册与转正共用）：注册走带凭证的注册上传口；转正是登录态，走通用上传口
     （它自带失败提示——包成 SilentUploadError，上传小组件不再二次弹「上传失败」） */
  const uploadMaterial = useCallback(
    async (file: File, category: "qualification" | "general" = "qualification"): Promise<FileAsset> => {
      if (!isConvert) return uploadRegistrationFile(file, category, regUploadCredentials());
      try {
        return await uploadFile(file, category);
      } catch (error) {
        throw new SilentUploadError(error);
      }
    },
    [isConvert, regUploadCredentials],
  );

  /* 转正起底（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：读临时注册时已有的
     资料（企业信息/联系人/标签）填进表单，其余按正式注册口径补全。有未完成的转正草稿时先让用户选
     「继续填写 / 重新开始」——提示收起（选了重新开始）后再起底；否则起底的内容会把草稿恢复顶掉 */
  useEffect(() => {
    if (!isConvert) return;
    supplierApi.getProfile().then(setConvertProfile).catch(() => { /* 读不到资料：表单留空由用户完整填写 */ });
  }, [isConvert]);

  /* 注册短信验证码 */
  async function sendRegCode() {
    // 发码前 DOM 兜底（2026-10-19 第四轮）：长驻标签页跨多轮 HMR/Fast Refresh 后，
    // 按钮闭包可能停在旧渲染——状态读旧值而输入框显示新值（实测框内 11 位仍误报无效）。
    // 以输入框实际值为最终事实源对齐后再校验，旧闭包无论成因均无法再误报。
    const el = document.getElementById("register-registrationPhone") as HTMLInputElement | null;
    const phone = el ? sanitizePhoneInput(el.value) : registrationPhone.trim();
    if (phone !== registrationPhone) {
      console.warn("[register] 手机号状态与输入框不一致，已按输入框对齐", { state: registrationPhone, dom: phone });
      setRegistrationPhone(phone);
    }
    if (!/^1[3-9]\d{9}$/.test(phone)) { toast.warning("请先输入有效的注册手机号"); return; }
    // 手机号查重前置（2026-10-16）：已绑定的手机号先拦在发码前，避免白烧一条短信。
    // 驳回壳重开豁免（见 checkRegistrationPhoneDuplicate 注释）：壳残存 phoneIdx 自命中不拦发码。
    if (creditCodeHitStatus !== "REJECTED") {
      try {
        const res = await authApi.checkDuplicate({ phone });
        if (res.phone) { setPhoneDuplicate(true); toast.error("该手机号已绑定其他供应商账号，请更换后再获取验证码"); return; }
        setPhoneDuplicate(false);
      } catch { /* 查重失败不阻塞发码 */ }
    }
    setCodeSending(true);
    try {
      await authApi.sendRegistrationCode(phone);
      toast.success("验证码已发送");
      setCodeCooldown(60);
      const timer = setInterval(() => {
        setCodeCooldown((c) => { if (c <= 1) { clearInterval(timer); return 0; } return c - 1; });
      }, 1000);
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, "验证码发送失败，请稍后重试"));
    } finally {
      setCodeSending(false);
    }
  }

  /* 查重 */
  async function checkCreditCode() {
    // 补正/回填会话激活：查重必命中自身 RETURNED/撤回壳行，不做检测/置标志（2026-10-14 review）
    if ((correction.status === "RETURNED" && correction.token) || inWithdrawReload) return;
    setCreditCodeDuplicate(false);
    setCreditCodeHitStatus(null);
    const code = basic.creditCode.trim();
    if (!/^[0-9A-Z]{18}$/.test(code)) return;
    try {
      const res = await authApi.checkDuplicate({
        creditCode: code,
        // 多公司归属（2026-10-16）：带本公司名区分「本公司重复」vs「他司已注册」（后端只读解析）；
        // 无公司上下文时 registeredElsewhere 恒 true，已知公司必须传，否则会误弹引导 toast
        companyName: belongCompany || undefined,
      });
      // 多公司归属（2026-10-16）：他司已有在库账号且本公司未入 → 不拦死，引导登录原账号
      // 在「个人中心 → 公司归属管理」申请加入贵公司（早于下方阻塞计算，REJECTED/RETURNED 壳口径不受影响）
      if (res.registeredElsewhere) {
        setCreditCodeDuplicate(true);
        toast.info("该企业已有平台账号：请直接登录原账号，在「个人中心 → 公司归属管理」申请加入贵公司");
        return;
      }
      // 2026-10-14：REJECTED=驳回壳可重注册（后端 register 原位覆盖）、RETURNED=退回补正流程接管——均不作阻塞重复
      // 2026-11-30：WITHDRAWN=撤回壳同 REJECTED 可重注册（撤回=没注册成功）
      const blocking = res.creditCode && !["REJECTED", "RETURNED", "WITHDRAWN"].includes(res.creditCodeStatus ?? "");
      setCreditCodeDuplicate(blocking);
      setCreditCodeHitStatus(res.creditCode ? res.creditCodeStatus : null);
      if (res.creditCodeStatus === "RETURNED") toast.info("该统一社会信用代码有退回补正中的申请，请在企业信息步通过「进入补正」完成验证后重新提交");
      // 2026-10-16：临时过期不改 status（仍 APPROVED），命中时优先给续期出路而非「请核对后重试」
      else if (blocking && res.creditCodeIsTemporary && res.creditCodeTemporaryExpired) {
        toast.warning("该企业临时供应商资格已过期，请到登录页凭新邀请码续期", {
          action: { label: "去续期", onClick: () => router.push("/login?reactivate=1") },
        });
      }
      else if (blocking) toast.warning("该统一社会信用代码已被注册，请核对后重试");
    } catch { /* 查重失败不阻塞 */ }
  }
  /* 注册手机号失焦查重（2026-10-16）：对齐法人证失焦预检口径。
     驳回/撤回壳重开豁免：后端查重已按壳状态排除壳 User（撤回=没注册成功，不占用手机号，2026-11-30），
     此处对已知壳状态双保险不置阻断标志；真被他人账号占用仍在后端 400 拦截。 */
  async function checkRegistrationPhoneDuplicate() {
    setPhoneDuplicate(false);
    const p = registrationPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(p)) return;
    try {
      const res = await authApi.checkDuplicate({ phone: p });
      if (res.phone && ["REJECTED", "WITHDRAWN"].includes(creditCodeHitStatus ?? "")) return;
      setPhoneDuplicate(res.phone);
      if (res.phone) toast.warning("该手机号已绑定其他供应商账号，请更换");
    } catch { /* 查重失败不阻塞 */ }
  }
  async function checkLegalIdCard() {
    // 补正/回填会话激活：法人证号查重必命中自身 RETURNED/撤回壳行（非他人占用），不做检测/置标志
    if ((correction.status === "RETURNED" && correction.token) || inWithdrawReload) return;
    setLegalIdCardDuplicate(false);
    const id = basic.legalPersonIdCard.trim();
    if (!/^\d{17}[\dXx]$/.test(id)) return;
    // 壳（撤回/驳回）保留资料时法人证号必自命中：只要信用代码已填就一并带上，后端仅在命中壳时自排除壳行
    //（普通注册零影响）；公司名已识别为撤回壳但信用代码未填则无从自排除，跳过（2026-11-30）
    const ownCreditCode = basic.creditCode.trim();
    const hasCreditCode = /^[0-9A-Z]{18}$/.test(ownCreditCode);
    if (correction.status === "WITHDRAWN" && !hasCreditCode) return;
    try {
      const res = await authApi.checkDuplicate({ legalPersonIdCard: id, creditCode: hasCreditCode ? ownCreditCode : undefined });
      setLegalIdCardDuplicate(res.legalPersonIdCard);
      if (res.legalPersonIdCard) toast.warning("该法定代表人身份证号已用于其他供应商注册，请核对");
    } catch { /* 不阻塞 */ }
  }

  /* 退回补正 / 驳回重注册 / 撤销申请（2026-10-14 / 2026-11-25）：公司名失焦检测 → 横幅 → 发码 → 验证 */
  async function checkNameForCorrection() {
    // 补正/回填会话激活时不检测/不清空：后端按信用代码匹配对应状态，改名合法；
    // token 已在手即免检——否则改完名失焦 → 整态清空（含 token），横幅/模式静默失效。
    if (correction.token || correction.withdrawToken) return;
    const name = basic.name.trim();
    if (!name) return;
    try {
      const res = await authApi.getRegisterStatusPublic(undefined, name);
      if (res.found && res.status === "RETURNED") {
        // 补正中重复失焦：保留已验证的 token/maskedPhone（补正允许改名，不能因失焦刷新而丢 token）
        setCorrection((c) => ({ ...c, status: "RETURNED", reason: res.reason ?? undefined, name: res.name, creditCode: res.creditCode ?? undefined, withdrawCount: res.withdrawCount }));
      } else if (res.found && res.status === "PENDING") {
        setCorrection((c) => ({ ...c, status: "PENDING", reason: undefined, name: res.name, creditCode: res.creditCode ?? undefined, withdrawCount: res.withdrawCount }));
      } else if (res.found && res.status === "WITHDRAWN") {
        setCorrection({ status: "WITHDRAWN", name: res.name, creditCode: res.creditCode ?? undefined, withdrawCount: res.withdrawCount });
      } else if (res.found && res.status === "REJECTED") {
        setCorrection({ status: "REJECTED", name: res.name, creditCode: res.creditCode ?? undefined });
      } else {
        setCorrection({ status: null });
      }
    } catch { /* 查询失败不阻塞 */ }
  }

  async function startCorrection() {
    if (!correction.name || !correction.creditCode) { toast.warning("请先填写完整的公司名称与统一社会信用代码"); return; }
    setCorrectionSending(true);
    try {
      const res = await authApi.requestCorrection(correction.name, correction.creditCode);
      if (!res.maskedPhone) { toast.error("未找到待补正的申请，请核对公司名称与信用代码"); return; }
      setCorrection((c) => ({ ...c, maskedPhone: res.maskedPhone }));
      toast.success("验证码已发送至注册时验证的手机号");
      setCorrectionCooldown(60);
      const timer = setInterval(() => {
        setCorrectionCooldown((n) => { if (n <= 1) { clearInterval(timer); return 0; } return n - 1; });
      }, 1000);
    } catch (e) {
      toast.error(getErrorMessage(e, "验证码发送失败"));
    } finally {
      setCorrectionSending(false);
    }
  }

  async function confirmCorrection() {
    if (!correction.name || !correction.creditCode) return;
    setCorrectionLoading(true);
    try {
      const v = await authApi.verifyCorrection(correction.name, correction.creditCode, correctionCode.trim());
      setCorrection((c) => ({ ...c, token: v.correctionToken }));
      const draftRes = await authApi.getCorrectionDraft(v.correctionToken, correction.name, correction.creditCode);
      applyCorrectionDraft(draftRes);
      // 清除进入补正前失焦查重留下的自身命中标志，避免 nextStep 误拦
      setCreditCodeDuplicate(false);
      setLegalIdCardDuplicate(false);
      toast.success("已填入此前填写的资料，请核对后修改并重新提交");
    } catch (e) {
      toast.error(getErrorMessage(e, "验证失败，请核对验证码"));
    } finally {
      setCorrectionLoading(false);
    }
  }

  /* 撤回壳回填发码（2026-11-25 spec / 2026-11-30 修订）：撤销申请入口已迁至登录页进度查询；
     此处只服务已撤回壳的数据回填——供应商填注册手机号，与主联系人一致才发码 */
  async function startWithdrawCode() {
    if (!correction.name || !correction.creditCode) { toast.warning("请先填写完整的公司名称与统一社会信用代码"); return; }
    const phone = withdrawPhone.trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) { toast.warning("请输入注册时的 11 位手机号"); return; }
    if (withdrawSendInFlight.current) return;
    withdrawSendInFlight.current = true;
    const target = { name: correction.name, creditCode: correction.creditCode };
    setWithdrawSending(true);
    try {
      const res = await authApi.requestWithdraw(target.name, target.creditCode, phone);
      if (correctionKeyRef.current !== target.creditCode) return; // 途中已换目标：响应作废
      // 不符/未命中同形返回（防枚举主联系人手机号），提示不区分是哪一种
      if (!res.maskedPhone) { toast.error("手机号与申请主联系人不一致，或未找到对应的申请，请核对后重试；如有疑问请联系采购中心"); return; }
      setCorrection((c) => (c.creditCode === target.creditCode ? { ...c, withdrawMaskedPhone: res.maskedPhone } : c));
      toast.success("验证码已发送至注册时的手机号");
      setWithdrawCooldown(60);
      const timer = setInterval(() => {
        setWithdrawCooldown((n) => { if (n <= 1) { clearInterval(timer); return 0; } return n - 1; });
      }, 1000);
    } catch (e) {
      if (correctionKeyRef.current === target.creditCode) toast.error(getErrorMessage(e, "验证码发送失败"));
    } finally {
      withdrawSendInFlight.current = false;
      setWithdrawSending(false);
    }
  }

  async function loadWithdrawDraft() {
    if (!correction.name || !correction.creditCode) return;
    if (withdrawLoadInFlight.current) return;
    withdrawLoadInFlight.current = true;
    const target = { name: correction.name, creditCode: correction.creditCode };
    setWithdrawLoading(true);
    try {
      const v = await authApi.verifyWithdraw(target.name, target.creditCode, withdrawCode.trim());
      if (correctionKeyRef.current !== target.creditCode) return;
      const draftRes = await authApi.getWithdrawDraft(v.withdrawToken, target.name, target.creditCode);
      if (correctionKeyRef.current !== target.creditCode) return;
      setCorrection((c) => (c.creditCode === target.creditCode ? { ...c, withdrawToken: v.withdrawToken } : c));
      applyCorrectionDraft(draftRes);
      setCreditCodeDuplicate(false);
      setLegalIdCardDuplicate(false);
      toast.success("已填入撤回前填写的资料，请核对修改后提交");
    } catch (e) {
      if (correctionKeyRef.current === target.creditCode) toast.error(getErrorMessage(e, "验证失败，请核对验证码"));
    } finally {
      withdrawLoadInFlight.current = false;
      setWithdrawLoading(false);
    }
  }

  /** 补正草稿回填（映射风格对齐 acceptRecovery；法定身份证材料单列，营业执照行置首） */
  function applyCorrectionDraft(d: any) {
    setBasic((b) => ({
      ...b,
      name: d.name ?? b.name, creditCode: d.creditCode ?? b.creditCode,
      enterpriseType: d.enterpriseType ?? "", legalPerson: d.legalPerson ?? "",
      legalPersonIdCard: d.legalPersonIdCard ?? "", legalPersonPhone: d.legalPersonPhone ?? "",
      registeredAddress: d.registeredAddress ?? "", businessScope: d.businessScope ?? "",
      detailedAddress: d.detailedAddress ?? "", country: d.country ?? b.country,
      region: d.region ?? "", registeredCapital: d.registeredCapital ? String(d.registeredCapital).replace(/万元$/, "") : "",
      industry: d.industry ?? "", establishedDate: d.establishedDate ? String(d.establishedDate).slice(0, 10) : "", // 取日期段：转正起底读到的是完整时间
      companyProfile: d.companyProfile ?? "", companyEmail: d.companyEmail ?? "",
      companyWebsite: d.companyWebsite ?? "",
    }));
    setTags(Array.isArray(d.tags) ? d.tags.filter(Boolean) : []);
    setContacts(d.contacts?.length ? d.contacts.map((c: any) => ({ name: c.name ?? "", gender: c.gender ?? "", phone: c.phone ?? "", idCard: c.idCard ?? "", email: c.email ?? "", position: c.position ?? "", isPrimary: !!c.isPrimary })) : contacts);
    setBanks((d.bankAccounts ?? []).map((b: any) => ({ accountName: b.accountName ?? "", bankName: b.bankName ?? "", bankBranch: b.bankBranch ?? "", accountNo: b.accountNo ?? "", isDefault: !!b.isDefault })));
    // 资质：法定代表人身份证条目拆出（fileUrl→人像面、attachments[0]→国徽面），营业执照行置首（UI 首行 type 锁定），其余按原序
    const qualRows: QualRow[] = (d.qualifications ?? []).map((q: any) => ({
      type: q.type ?? "", name: q.name ?? "", fileUrl: q.fileUrl ?? "",
      attachments: Array.isArray(q.attachments) ? q.attachments : [],
      validFrom: q.validFrom ? String(q.validFrom).slice(0, 10) : "", validTo: q.validTo ? String(q.validTo).slice(0, 10) : "",
      permanent: !q.validTo, // 撤回/补正壳未填有效期止 = 长期有效（与既有口径一致）
    }));
    const legalQual = qualRows.find((q) => q.type === "法定代表人身份证");
    if (legalQual?.fileUrl) setLegalIdFront(legalQual.fileUrl);
    if (legalQual?.attachments?.[0]?.url) setLegalIdBack(legalQual.attachments[0].url);
    // 企业信用材料（2026-12-10）：信用类型拆进企业信用步上传口回填，资质行列表不再重复成行
    const CREDIT_ALL: string[] = [...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES];
    CREDIT_ALL.forEach((t) => { const q = qualRows.find((r) => r.type === t); if (q?.fileUrl) setCreditUploads((m) => ({ ...m, [t]: q.fileUrl })); });
    const rest = qualRows.filter((q) => q !== legalQual && !CREDIT_ALL.includes(q.type));
    const license = rest.find((q) => q.type === "营业执照");
    setQuals([license ?? { type: "营业执照", name: "", fileUrl: "", attachments: [], validFrom: "", validTo: "" }, ...rest.filter((q) => q !== license)]);
    // 业绩证明材料按 kind 拆回三张必传页/其他证明/汇款发票（提交时再合并）
    setPerfs((d.performances ?? []).map((p: any) => perfRowFromStored(p)));
    if (d.socialInsuranceHeadcount != null) setHeadcount(String(d.socialInsuranceHeadcount)); // 企业信用步（2026-12-10）
    if (d.companyName) setBelongCompany(d.companyName);
    draft.clearDraft(); // 补正覆盖本机草稿
  }

  /* 转正起底（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：用临时注册时已有的资料
     （企业信息/联系人/标签）填进表单，其余按正式注册口径补全。有未完成的转正草稿时先让用户选
     「继续填写 / 重新开始」——提示收起（选了重新开始）后再起底；否则起底的内容会把草稿恢复顶掉。
     只做一次（convertFilledRef）：回填函数每次渲染都是新引用，靠它挡住重复起底。 */
  useEffect(() => {
    if (!isConvert || !convertProfile || showRecovery || convertFilledRef.current) return;
    convertFilledRef.current = true;
    setConvertAccountPhone((convertProfile.contacts ?? []).find((c) => c.isPrimary)?.phone ?? "");
    if (convertTypedRef.current) {
      // 没理提示直接开填：不拿资料覆盖他刚输入的内容，只补上只读的企业名称（其余由他完整填写）
      setBasic((b) => ({ ...b, name: b.name || convertProfile.name || "" }));
      return;
    }
    applyCorrectionDraft(convertProfile); // 与补正回填同一套映射
  }, [isConvert, convertProfile, showRecovery, applyCorrectionDraft]);

  /* 分步校验 */
  function focusFirstError() {
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(
        ".reg-step-pane:not([hidden]) [aria-invalid='true'], .reg-step-pane:not([hidden]) .is-err",
      )?.focus();
    });
  }

  function validate(targetStep = step): boolean {
    const e: Record<string, string> = {};
    if (targetStep === 0) {
      if (!account.password) e.password = "请输入密码";
      // 2026-12-04 口令策略升级：≥8 位且大写/小写/数字/特殊字符 ≥3 类（中及以上；shared 单源与后端同口径）
      else if (!isPasswordAcceptable(account.password)) e.password = PASSWORD_POLICY_MESSAGE;
      if (account.confirmPassword !== account.password) e.confirmPassword = "两次输入的密码不一致";
      if (!registrationPhone.trim()) e.registrationPhone = "请输入注册手机号";
      else if (!/^1[3-9]\d{9}$/.test(registrationPhone.trim())) e.registrationPhone = "注册手机号格式不正确";
      if (!registrationCode.trim()) e.registrationCode = "请输入短信验证码";
      else if (!/^\d{6}$/.test(registrationCode.trim())) e.registrationCode = "请输入 6 位短信验证码";
      if (!belongCompany) e.belongCompany = "请选择归属公司：须正确选择，否则将影响投标";
    }
    if (targetStep === 1) {
      if (!basic.name.trim()) e.name = "请输入企业名称";
      if (!basic.creditCode.trim()) e.creditCode = "请输入统一社会信用代码";
      else if (!/^[0-9A-Z]{18}$/.test(basic.creditCode.trim())) e.creditCode = "请输入18位统一社会信用代码";
      // 2026-12-09 用户裁定：国别/所属行政区域/详细地址由选填改必填
      if (!basic.country.trim()) e.country = "请输入国别";
      if (!basic.region.trim()) e.region = "请输入所属行政区域";
      if (!basic.detailedAddress.trim()) e.detailedAddress = "请输入详细地址";
      if (!basic.enterpriseType) e.enterpriseType = "请选择公司体制类型";
      if (!basic.registeredAddress.trim()) e.registeredAddress = "请输入注册地址";
      if (!basic.establishedDate) e.establishedDate = "请选择企业注册成立日期";
      if (!basic.industry) e.industry = "请选择所属的国民经济行业";
      if (!basic.registeredCapital.trim()) e.registeredCapital = "请输入注册资金（万元，数字）";
      else if (!/^\d+(\.\d{1,2})?$/.test(basic.registeredCapital.trim()) || Number(basic.registeredCapital) <= 0) e.registeredCapital = "注册资金须为正数字（最多两位小数）";
      if (!basic.companyProfile.trim()) e.companyProfile = "请输入企业简介";
      else if (basic.companyProfile.length > COMPANY_PROFILE_MAX) e.companyProfile = `企业简介不能超过 ${COMPANY_PROFILE_MAX} 字`;
      if (!basic.businessScope.trim()) e.businessScope = "请输入主要经营业务范围";
      if (!basic.legalPerson.trim()) e.legalPerson = "请输入法定代表人姓名";
      if (!basic.legalPersonIdCard.trim()) e.legalPersonIdCard = "请输入法定代表人身份证号";
      else if (!/^\d{17}[\dXx]$/.test(basic.legalPersonIdCard.trim())) e.legalPersonIdCard = "请输入18位身份证号";
      if (!legalIdFront) e.legalIdFront = "请上传法定代表人身份证正面（人像面）";
      if (!legalIdBack) e.legalIdBack = "请上传法定代表人身份证反面（国徽面）";
      if (basic.legalPersonPhone && !/^1[3-9]\d{9}$/.test(basic.legalPersonPhone.trim())) e.legalPersonPhone = "法人电话须为11位手机号";
      if (basic.companyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(basic.companyEmail.trim())) e.companyEmail = "公司邮箱格式不正确";
      const normalizedTags = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
      if (normalizedTags.length < 2) e.tags = "请至少选择 2 个业务标签";
      else if (normalizedTags.length > 8) e.tags = "最多选择 8 个业务标签";
    }
    if (targetStep === 2) {
      const contactEmptyRow = (c: ContactRow) => !c.name.trim() && !c.gender && !c.phone.trim() && !c.idCard.trim() && !c.email.trim() && !c.position.trim();
      const ok = contacts.some((c) => c.name.trim() && /^1[3-9]\d{9}$/.test(c.phone.trim()) && /^\d{17}[\dXx]$/.test(c.idCard.trim()));
      if (!ok) e.contacts = "请至少完整填写 1 个联系人（各项信息均必填）";
      const primaryContacts = contacts.filter((contact) => contact.isPrimary);
      if (primaryContacts.length !== 1) e.contacts = "请指定且只能指定 1 名主要联系人";
      else {
        // 比对基准按模式取：注册 = 注册验证手机号；转正 = 账号手机号（现有主要联系人），
        // 取不到账号手机号时不硬拦、交后端判（后端同闸：换主联系人手机号须走资料变更）
        const accountPhone = isConvert ? convertAccountPhone : registrationPhone.trim();
        if (!isConvert || accountPhone) { if (primaryContacts[0].phone.trim() !== accountPhone) {
          e.contacts = isConvert ? "主要联系人手机号须与账号手机号一致" : "主要联系人手机号须与注册验证手机号一致";
        } }
      }
      contacts.forEach((c, i) => {
        if (contactEmptyRow(c)) return; // 全空行提交时过滤
        // 2026-12-09 用户裁定：联系人各项信息全部必填（性别/邮箱/部门职务由选填改必填）
        if (!c.name.trim()) e[`contact-${i}-name`] = "请输入姓名";
        if (!c.gender) e[`contact-${i}-gender`] = "请选择性别";
        if (!c.phone.trim()) e[`contact-${i}-phone`] = "请输入手机号";
        else if (!/^1[3-9]\d{9}$/.test(c.phone.trim())) e[`contact-${i}-phone`] = "手机号格式不正确";
        if (!c.idCard.trim()) e[`contact-${i}-idCard`] = "请输入身份证号";
        else if (!/^\d{17}[\dXx]$/.test(c.idCard.trim())) e[`contact-${i}-idCard`] = "身份证号须为18位";
        if (!c.email.trim()) e[`contact-${i}-email`] = "请输入邮箱";
        else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email.trim())) e[`contact-${i}-email`] = "邮箱格式不正确";
        if (!c.position.trim()) e[`contact-${i}-position`] = "请输入部门职务";
      });
    }
    if (targetStep === 3) {
      banks.forEach((b, i) => {
        if (!b.accountName.trim() && !b.bankName.trim() && !b.bankBranch.trim() && !b.accountNo.trim()) return; // 全空行提交时过滤
        if (!b.accountName.trim()) e[`bank-${i}-accountName`] = "请输入户名";
        if (!b.bankName.trim()) e[`bank-${i}-bankName`] = "请输入开户银行";
        if (!b.accountNo.trim()) e[`bank-${i}-accountNo`] = "请输入银行账号";
      });
      const lic = quals[0];
      if (!lic?.name.trim() || !lic.fileUrl) e.license = "营业执照为必填资质，请填写名称并上传文件";
      if (lic?.validFrom && lic?.validTo && lic.validFrom > lic.validTo) e[`qual-0-validTo`] = "有效期止须晚于有效期起";
      quals.forEach((q, i) => {
        if (i === 0) return;
        if (!q.type && !q.name.trim() && !q.fileUrl && !q.validFrom && !q.validTo && q.attachments.length === 0) return; // 全空行提交时过滤
        if (!q.type) e[`qual-${i}-type`] = "请选择资质类型";
        if (!q.name.trim()) e[`qual-${i}-name`] = "请输入资质名称";
        if (!q.fileUrl) e[`qual-${i}-fileUrl`] = "请上传资质文件";
        if (q.validFrom && q.validTo && q.validFrom > q.validTo) e[`qual-${i}-validTo`] = "有效期止须晚于有效期起";
      });
      // 2026-12-09 用户裁定：业绩大改——至少 2 项、各项信息均必填；证明材料须含合同首页/目录页/盖章签字页；银行汇款凭证或发票至少 1 份
      if (perfs.filter((p) => !isPerfRowEmpty(p)).length < 2) e.perfs = "请至少填写 2 项业绩";
      perfs.forEach((p, i) => {
        if (isPerfRowEmpty(p)) return; // 全空行提交时过滤
        if (!p.projectName.trim()) e[`perf-${i}-projectName`] = "请输入项目名称";
        if (!p.clientName.trim()) e[`perf-x-${i}-client`] = "请输入业主/客户";
        if (!p.contractAmount.trim()) e[`perf-x-${i}-amount`] = "请输入合同金额";
        if (!p.signDate) e[`perf-x-${i}-date`] = "请选择签订日期";
        if (!p.description.trim()) e[`perf-x-${i}-desc`] = "请输入业绩描述";
        if (!p.contractFirstPage) e[`perf-${i}-contractFirst`] = "请上传合同首页";
        if (!p.contractTocPage) e[`perf-${i}-contractToc`] = "请上传合同目录页";
        if (!p.contractSignPage) e[`perf-${i}-contractSign`] = "请上传合同盖章签字页";
        if (p.paymentProofs.length === 0) e[`perf-${i}-paymentProofs`] = "请至少上传 1 份银行汇款凭证或发票";
      });
    }
    if (targetStep === 4) {
      // 企业信用（2026-12-10 用户裁定）：必传三样材料 + 社保参保人数必填正整数（选传两样不设闸）
      CREDIT_REQUIRED_QUAL_TYPES.forEach((t) => { if (!creditUploads[t]) e[`credit-${t}`] = `请上传${t}`; });
      if (!headcount.trim()) e.headcount = "请填写社保参保人数";
      else if (!/^\d+$/.test(headcount.trim()) || Number(headcount) < 1) e.headcount = "社保参保人数须为正整数";
    }
    setErrors(e);
    const first = Object.values(e)[0];
    if (first) { toast.warning(first); focusFirstError(); return false; }
    return true;
  }

  async function nextStep() {
    if (step === 1) {
      // 补正/回填模式：信用代码/法人证号/手机号命中自身 RETURNED/撤回壳行，不作重复拦截（2026-10-14 / 2026-11-25）
      const inCorrection = (correction.status === "RETURNED" && !!correction.token) || inWithdrawReload;
      if (creditCodeDuplicate && !inCorrection) { toast.error("统一社会信用代码重复，无法进入下一步"); return; }
      if (legalIdCardDuplicate && !inCorrection) { toast.warning("法定代表人身份证号已存在，请核对"); return; }
      // 补正豁免：补正中手机号本就绑在自身账号（回填草稿必自命中），不阻断步进
      if (phoneDuplicate && !inCorrection) { toast.warning("该手机号已绑定其他供应商账号，请更换"); return; }
    }
    if (!validate()) return;
    // 步骤 0 门槛（2026-10-09）：服务端消费验证码并换发注册会话 token——后续步骤不再要求验证码
    if (step === 0 && !regSession) {
      setVerifying(true);
      try {
        const res = await authApi.verifyRegistrationCode(registrationPhone.trim(), registrationCode.trim());
        persistRegSession({ token: res.token, phone: registrationPhone.trim(), code: registrationCode.trim() });
      } catch (error: unknown) {
        const message = getErrorMessage(error, "验证码校验失败，请稍后重试");
        setErrors((e) => ({ ...e, registrationCode: message }));
        toast.error(message);
        return;
      } finally {
        setVerifying(false);
      }
    }
    setErrors({});
    setStep((current) => {
      const next = Math.min(current + 1, STEPS.length - 1);
      setMaxVisitedStep((visited) => Math.max(visited, next));
      return next;
    });
  }
  function prevStep() { setStep((s) => Math.max(s - 1, FIRST_STEP)); }

  /* 资质材料软提醒（2026-12-10 用户裁定）：供应商常只上传营业执照、其余资质不上传，
     影响数据完整性——提交时若除营业执照外没有任何资质材料，先弹确认提醒，不硬拦：
     「仍要提交」放行继续提交流程，「去补充资质」跳回资质与履历步；关窗/遮罩视为不提交 */
  const [qualReminderOpen, setQualReminderOpen] = useState(false);
  const qualReminderResolve = useRef<((v: boolean) => void) | null>(null);
  function settleQualReminder(v: boolean) {
    qualReminderResolve.current?.(v);
    qualReminderResolve.current = null;
    setQualReminderOpen(false);
  }
  function askQualReminder(): Promise<boolean> {
    return new Promise((resolve) => {
      qualReminderResolve.current?.(false); // 二次提交：先结算上一个为不提交
      qualReminderResolve.current = resolve;
      setQualReminderOpen(true);
    });
  }

  /* 转正载荷（2026-12-10）：与正式注册六步去掉「身份与账号」后同构——企业信息全字段、联系人六项、
     资质（法定代表人身份证行与信用材料随行）、银行账户、业绩（三张必传页 + 汇款/发票）、参保人数 */
  function buildConvertPayload(): ConvertToRegularPayload {
    const filledContacts = contacts.filter((c) => c.name.trim() || c.phone.trim() || c.idCard.trim());
    return {
      schemaVersion: CONVERT_PAYLOAD_VERSION,
      enterpriseType: basic.enterpriseType,
      legalPerson: basic.legalPerson.trim(),
      legalPersonIdCard: basic.legalPersonIdCard.trim(),
      registeredAddress: basic.registeredAddress.trim(),
      businessScope: basic.businessScope.trim(),
      creditCode: basic.creditCode.trim(),
      country: basic.country.trim(),
      region: basic.region.trim(),
      detailedAddress: basic.detailedAddress.trim(),
      industry: basic.industry.trim(),
      establishedDate: basic.establishedDate,
      registeredCapital: basic.registeredCapital.trim(),
      companyProfile: basic.companyProfile.trim(),
      ...(basic.logoUrl ? { logoUrl: basic.logoUrl } : {}),
      ...(basic.legalPersonPhone.trim() ? { legalPersonPhone: basic.legalPersonPhone.trim() } : {}),
      ...(basic.companyEmail.trim() ? { companyEmail: basic.companyEmail.trim() } : {}),
      ...(basic.companyWebsite.trim() ? { companyWebsite: basic.companyWebsite.trim() } : {}),
      socialInsuranceHeadcount: Number(headcount.trim()),
      tags: [...new Set(tags.map((t) => t.trim()).filter(Boolean))],
      contacts: filledContacts.map((c) => ({ name: c.name.trim(), gender: c.gender, phone: c.phone.trim(), idCard: c.idCard.trim(), email: c.email.trim(), position: c.position.trim(), isPrimary: c.isPrimary })),
      qualifications: [
        { type: "法定代表人身份证", name: `${basic.legalPerson.trim()}·身份证扫描件（人像面）`, fileUrl: legalIdFront, attachments: legalIdBack ? [{ name: `${basic.legalPerson.trim()}·身份证国徽面（反面）`, url: legalIdBack }] : [] },
        ...[...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES].filter((t) => creditUploads[t]).map((t) => ({ type: t, name: t, fileUrl: creditUploads[t] })),
        ...quals.filter((q, i) => i === 0 || q.type || q.name.trim() || q.fileUrl || q.validFrom || q.validTo || q.attachments.length > 0).map((q) => ({
          type: q.type, name: q.name.trim(), fileUrl: q.fileUrl,
          ...(q.attachments.length ? { attachments: q.attachments } : {}),
          ...(q.validFrom ? { validFrom: q.validFrom } : {}),
          ...(q.validTo ? { validTo: q.validTo } : {}),
        })),
      ],
      bankAccounts: banks.filter((b) => b.accountName.trim() || b.bankName.trim() || b.bankBranch.trim() || b.accountNo.trim()).map((b) => ({ accountName: b.accountName.trim(), bankName: b.bankName.trim(), ...(b.bankBranch.trim() ? { bankBranch: b.bankBranch.trim() } : {}), accountNo: b.accountNo.trim(), isDefault: b.isDefault })),
      performances: perfs.filter((p) => !isPerfRowEmpty(p)).map((p) => ({ projectName: p.projectName.trim(), clientName: p.clientName.trim(), contractAmount: p.contractAmount.trim(), signDate: p.signDate, description: p.description.trim(), proofFiles: perfProofFilesOf(p) })),
    };
  }

  /* 提交 */
  async function submit() {
    setSubmissionError("");
    if (convertIneligible) { toast.warning("当前账号已是正式供应商，无需转正"); return; }
    for (let targetStep = FIRST_STEP; targetStep < STEPS.length - 1; targetStep += 1) {
      if (!validate(targetStep)) {
        setStep(targetStep);
        return;
      }
    }
    if (!agree) {
      const message = "请先阅读并同意《供应商注册入驻协议》";
      setSubmissionError(message);
      toast.warning(message);
      return;
    }
    // 资质软提醒（2026-12-10 用户裁定）：仅营业执照时先确认再提交（仍要提交=放行、去补充资质=跳回资质步），不硬拦
    const extraQuals = quals.filter((q, i) => i > 0 && (q.type || q.name.trim() || q.fileUrl || q.validFrom || q.validTo || q.attachments.length > 0));
    if (!extraQuals.length && !(await askQualReminder())) return;
    // 转正提交（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：五步校验与资质软提醒同上；
    // 查重与材料文件归属由服务端在提交时点校验——转正填的信用代码/法人证号必然命中自身，不走注册那套失焦与提交查重
    if (isConvert) {
      setLoading(true);
      try {
        await supplierApi.convertToRegular(buildConvertPayload());
        draft.clearDraft();
        toast.success("转正申请已提交，请等待审核");
        router.push("/dashboard");
      } catch (error: unknown) {
        const message = getErrorMessage(error, "转正申请提交失败，请稍后重试");
        setSubmissionError(message);
        toast.error(message);
      } finally {
        setLoading(false);
      }
      return;
    }
    // 退回补正重提（2026-10-14）：凭一次性补正 token 原位更新 RETURNED 申请。
    // 分支置于注册查重之前——自身 RETURNED 行的信用代码/法人证号/联系人证号必然命中查重；
    // 补正验证链（主联系人短信 token）独立于步骤 0 注册验证，其余校验（资质/联系人/协议）与注册共用。
    if (correction.status === "RETURNED" && correction.token) {
      setLoading(true);
      try {
        await authApi.submitCorrection({
          token: correction.token,
          name: basic.name.trim(),
          creditCode: basic.creditCode.trim(),
          enterpriseType: basic.enterpriseType,
          legalPerson: basic.legalPerson.trim(),
          legalPersonIdCard: basic.legalPersonIdCard.trim(),
          legalPersonPhone: basic.legalPersonPhone.trim() || undefined,
          registeredAddress: basic.registeredAddress.trim(),
          businessScope: basic.businessScope.trim(),
          logoUrl: basic.logoUrl || undefined,
          country: basic.country.trim() || undefined,
          region: basic.region.trim() || undefined,
          detailedAddress: basic.detailedAddress.trim() || undefined,
          registeredCapital: basic.registeredCapital.trim() ? `${basic.registeredCapital.trim()}万元` : undefined,
          industry: basic.industry.trim() || undefined,
          establishedDate: basic.establishedDate || undefined,
          companyProfile: basic.companyProfile.trim() || undefined,
          companyEmail: basic.companyEmail.trim() || undefined,
          companyWebsite: basic.companyWebsite.trim() || undefined,
          socialInsuranceHeadcount: headcount.trim() ? Number(headcount.trim()) : undefined, // 企业信用步（2026-12-10）：留空不带该字段
          companyName: belongCompany || undefined,
          tags: [...new Set(tags.map((t) => t.trim()).filter(Boolean))],
          contacts: contacts.filter((c) => c.name.trim() || c.phone.trim() || c.idCard.trim()).map((c) => ({ name: c.name.trim(), gender: c.gender || undefined, phone: c.phone.trim(), idCard: c.idCard.trim(), email: c.email || undefined, position: c.position || undefined, isPrimary: c.isPrimary })),
          qualifications: [
            { type: "法定代表人身份证", name: `${basic.legalPerson.trim()}·身份证扫描件（人像面）`, fileUrl: legalIdFront, attachments: legalIdBack ? [{ name: `${basic.legalPerson.trim()}·身份证国徽面（反面）`, url: legalIdBack }] : undefined },
            // 企业信用材料（2026-12-10 用户裁定）：必传三样+选传两样，随资质列表落库（type=材料名，与法定代表人身份证同款轨）
            ...[...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES].filter((t) => creditUploads[t]).map((t) => ({ type: t, name: t, fileUrl: creditUploads[t] })),
            ...quals.filter((q) => q.type || q.name.trim() || q.fileUrl).map((q) => ({ type: q.type, name: q.name.trim(), fileUrl: q.fileUrl, attachments: q.attachments.length ? q.attachments : undefined, validFrom: q.validFrom || undefined, validTo: q.validTo || undefined })),
          ],
          bankAccounts: banks.filter((b) => b.accountName.trim() || b.accountNo.trim()).map((b) => ({ accountName: b.accountName.trim(), bankName: b.bankName.trim(), bankBranch: b.bankBranch.trim() || undefined, accountNo: b.accountNo.trim(), isDefault: b.isDefault })),
          performances: perfs.filter((p) => !isPerfRowEmpty(p)).map((p) => ({ projectName: p.projectName.trim(), clientName: p.clientName.trim() || undefined, contractAmount: p.contractAmount.trim() || undefined, signDate: p.signDate || undefined, description: p.description.trim() || undefined, proofFiles: perfProofFilesOf(p) })),
        });
        draft.clearDraft();
        toast.success("补正已重新提交，请等待审核");
        router.push(`/login?registered=1&creditCode=${encodeURIComponent(basic.creditCode)}`);
      } catch (error: unknown) {
        const errCode = (error as { code?: string })?.code;
        if (errCode === "CORRECTION_NOT_FOUND" || errCode === "CORRECTION_PHONE_MISMATCH" || errCode === "REGISTRATION_SESSION_EXPIRED") {
          setSubmissionError("补正验证已失效，请重新进入补正流程");
          toast.error("补正验证已失效，请重新进入补正流程");
          // 退回横幅的验证态（token/maskedPhone 作废），用户可就地重发验证码
          setCorrection((c) => ({ ...c, token: undefined, maskedPhone: undefined }));
        } else {
          toast.error(getErrorMessage(error, "补正提交失败，请稍后重试"));
        }
      } finally {
        setLoading(false);
      }
      return;
    }
    const contactIdCards = contacts.map((c) => c.idCard.trim()).filter(Boolean);
    try {
      const dup = await authApi.checkDuplicate({
        creditCode: basic.creditCode.trim(),
        legalPersonIdCard: basic.legalPersonIdCard.trim(),
        contactIdCard: contactIdCards[0],
        phone: registrationPhone.trim(),
      });
      if (dup.creditCode) {
        // RETURNED 必须走补正流程（后端 register 对非 REJECTED 壳硬拦截）
        if (dup.creditCodeStatus === "RETURNED") {
          toast.error("该统一社会信用代码有退回补正中的申请，请返回「企业与业务」步骤通过「进入补正」完成验证后重新提交");
          return;
        }
        // REJECTED=驳回壳放行（2026-10-14 review）：交后端 register 壳重开原位覆盖重新建档——
        // 与横幅「可继续正常注册，提交时将重新建档」及失焦查重的放行口径一致
        // 2026-11-30：WITHDRAWN=撤回壳同待遇（撤回=没注册成功）；法人证/联系人证查重后端已按信用代码自排除壳行
        // 2026-10-16：临时已过期（status 仍 APPROVED）→ 续期出路优先于「请核对后重试」
        if (!["REJECTED", "WITHDRAWN"].includes(dup.creditCodeStatus ?? "")) {
          if (dup.creditCodeIsTemporary && dup.creditCodeTemporaryExpired) {
            toast.error("该企业临时供应商资格已过期，请到登录页凭新邀请码续期", {
              action: { label: "去续期", onClick: () => router.push("/login?reactivate=1") },
            });
          } else {
            toast.error("统一社会信用代码重复，无法注册，请核对后重试");
          }
          return;
        }
      }
      if (dup.legalPersonIdCard) { toast.warning("法定代表人身份证号已存在，请核对"); return; }
      if (dup.contactIdCard) { toast.warning("联系人身份证号已存在，请核对"); return; }
      // 驳回/撤回壳重开豁免：壳自身残存 phoneIdx 自命中放行（后端 register 按 F1 自排除壳 User 裁决；
      // 若确为他人账号占用，后端 400 DUPLICATE_PHONE 兜底拦截）
      if (dup.phone && !["REJECTED", "WITHDRAWN"].includes(dup.creditCodeStatus ?? "")) { setPhoneDuplicate(true); toast.error("该手机号已绑定其他供应商账号，无法注册，请更换"); return; }
    } catch { /* 不阻塞 */ }

    setLoading(true);
    try {
      await authApi.register({
        username: basic.creditCode.trim(), // 用户名 = 统一社会信用代码（机构代码）
        companyId: companyOptions.find((c) => c.name === belongCompany)?.id, // 主数据已有则传 id
        companyName: belongCompany || undefined, // 未命中主数据 → 后端按名称建档
        registrationPhone: registrationPhone.trim(),
        registrationCode: registrationCode.trim(), // 兼容轨兜底；token 轨时服务端优先 registrationToken
        registrationToken: regSession?.token,
        // 账号展示名取主要联系人（第二步），邮箱同
        displayName: (contacts.find((c) => c.isPrimary && c.name.trim()) || contacts.find((c) => c.name.trim()))?.name.trim() || basic.legalPerson.trim(),
        password: account.password,
        email: (contacts.find((c) => c.isPrimary && c.email.trim()) || contacts.find((c) => c.email.trim()))?.email.trim() || undefined,
        name: basic.name.trim(),
        creditCode: basic.creditCode.trim(),
        enterpriseType: basic.enterpriseType,
        legalPerson: basic.legalPerson.trim(),
        legalPersonIdCard: basic.legalPersonIdCard.trim(),
        registeredAddress: basic.registeredAddress.trim(),
        businessScope: basic.businessScope.trim(),
        logoUrl: basic.logoUrl || undefined,
        country: basic.country.trim() || undefined,
        region: basic.region.trim() || undefined,
        detailedAddress: basic.detailedAddress.trim() || undefined,
        registeredCapital: basic.registeredCapital.trim() ? `${basic.registeredCapital.trim()}万元` : undefined, // 数字入参 + 单位拼接（DTO 为自由文本）
        industry: basic.industry.trim() || undefined,
        establishedDate: basic.establishedDate || undefined,
        companyProfile: basic.companyProfile.trim() || undefined,
        legalPersonPhone: basic.legalPersonPhone.trim() || undefined,
        companyEmail: basic.companyEmail.trim() || undefined,
        companyWebsite: basic.companyWebsite.trim() || undefined,
        socialInsuranceHeadcount: Number(headcount.trim()), // 企业信用步必填（2026-12-10）：提交前已过第 4 步校验，恒为正整数
        tags: [...new Set(tags.map((t) => t.trim()).filter(Boolean))],
        contacts: contacts
          .filter((c) => c.name.trim() || c.gender || c.phone.trim() || c.idCard.trim() || c.email.trim() || c.position.trim())
          .map((c) => ({
            name: c.name.trim(), gender: c.gender || undefined, phone: c.phone.trim(),
            idCard: c.idCard.trim(), email: c.email || undefined, position: c.position || undefined, isPrimary: c.isPrimary,
          })),
        qualifications: [
          // 法人身份证扫描件（2026-09-29 必传）：作为一条材料随资质列表落库，审核端按材料清单直接可见
          { type: "法定代表人身份证", name: `${basic.legalPerson.trim()}·身份证扫描件（人像面）`, fileUrl: legalIdFront,
            attachments: legalIdBack ? [{ name: `${basic.legalPerson.trim()}·身份证国徽面（反面）`, url: legalIdBack }] : undefined },
          // 企业信用材料（2026-12-10 用户裁定）：必传三样+选传两样，随资质列表落库（type=材料名，与法定代表人身份证同款轨）
          ...[...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES].filter((t) => creditUploads[t]).map((t) => ({ type: t, name: t, fileUrl: creditUploads[t] })),
          ...quals.filter((q, i) => i === 0 || q.type || q.name.trim() || q.fileUrl || q.validFrom || q.validTo || q.attachments.length > 0).map((q) => ({
            type: q.type, name: q.name.trim(), fileUrl: q.fileUrl,
            attachments: q.attachments.length ? q.attachments : undefined,
            validFrom: q.validFrom || undefined, validTo: q.validTo || undefined,
          })),
        ],
        bankAccounts: banks.filter((b) => b.accountName.trim() || b.bankName.trim() || b.bankBranch.trim() || b.accountNo.trim()).map((b) => ({
          accountName: b.accountName.trim(), bankName: b.bankName.trim(), bankBranch: b.bankBranch.trim() || undefined,
          accountNo: b.accountNo.trim(), isDefault: b.isDefault,
        })),
        performances: perfs.filter((p) => !isPerfRowEmpty(p)).map((p) => ({
          projectName: p.projectName.trim(), clientName: p.clientName.trim() || undefined,
          contractAmount: p.contractAmount.trim() || undefined, signDate: p.signDate || undefined,
          description: p.description.trim() || undefined,
          // 证明材料（三张必传页+其他）与银行汇款凭证/发票合并存 proofFiles，kind 标记区分（读取端按 name/url 渲染，kind 为增强字段向后兼容）
          proofFiles: perfProofFilesOf(p),
        })),
      });
      draft.clearDraft();
      persistRegSession(null); // 会话已随注册消费，tab 内不留 token
      toast.success("注册申请已提交，请耐心等待采购中心审核（通常 3 个工作日内）");
      router.push(`/login?registered=1&creditCode=${encodeURIComponent(basic.creditCode)}`);
    } catch (error: unknown) {
      // 验证凭据失效（会话过期/验证码过期）→ 引导回步骤 0 重新验证，其余错误就地展示
      const errCode = (error as { code?: string })?.code;
      if (errCode === "REGISTRATION_SESSION_EXPIRED" || errCode === "CODE_EXPIRED" || errCode === "REGISTRATION_CODE_REQUIRED") {
        setSubmissionError("手机验证已失效，请返回第一步重新验证后提交");
        toast.error("手机验证已失效，请返回第一步重新验证后提交");
        setStep(0);
        return;
      }
      const message = getErrorMessage(error, "注册失败，请检查信息后重试");
      setSubmissionError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }

  /* logo 上传 */
  const logoInputRef = useRef<HTMLInputElement>(null);
  async function pickLogo(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.warning("logo 图片不能超过5MB"); return; }
    try {
      const asset = await uploadMaterial(file, "general");
      const nextPreviewUrl = replaceObjectUrlPreview(file, logoPreviewUrlRef.current);
      logoPreviewUrlRef.current = nextPreviewUrl;
      setLogoPreviewUrl(nextPreviewUrl);
      setBasic((b) => ({ ...b, logoUrl: asset.url }));
      toast.success("logo 已上传");
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, "logo 上传失败"));
    }
  }

  const item = (prop: string, label: string, node: React.ReactNode, required = false) => (
    <RegistrationField id={`register-${prop}`} label={label} error={errors[prop]} required={required}>
      {node}
    </RegistrationField>
  );
  const inp = (v: string, set: (s: string) => void, ph: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input className="reg-inp" value={v} placeholder={ph} onChange={(e) => set(e.target.value)} {...extra} />
  );
  const errCls = (key: string) => (errors[key] ? " is-err" : "");
  const rowErrText = (prefix: string, i: number) =>
    Object.entries(errors).filter(([k]) => k.startsWith(`${prefix}${i}-`)).map(([, v]) => v).join("；");

  /* 资质类型候选（2026-12-10 用户裁定）：单源 qualTypeSelectOptions——行业相关顶前、
     行尾标「推荐」（不用分组头），其余按词表原序（仅排序不裁剪）；注册首行营业执照固定，下拉不重复提供 */
  const qualTypeOptions = useMemo(() => qualTypeSelectOptions(basic.industry, { excludeLicense: true }), [basic.industry]);

  const filledTags = tags.filter((t) => t.trim());

  const recoveryNotice = showRecovery ? (
    <div className="reg-recovery" role="status">
      <div className="reg-recovery-icon" aria-hidden="true"><Download size={20} strokeWidth={1.6} /></div>
      <div className="reg-recovery-body">
        <p className="reg-recovery-title">检测到 {draftTimeLabel} 有未完成的{isConvert ? "转正" : "注册"}草稿</p>
        <p className="reg-recovery-hint">草稿仅存于本机浏览器，恢复不会读取他人内容</p>
      </div>
      <div className="reg-recovery-actions">
        <button type="button" className="reg-btn reg-btn--ghost" onClick={discardRecovery}>重新开始</button>
        <button type="button" className="reg-btn reg-btn--primary-sm" onClick={acceptRecovery}>继续填写</button>
      </div>
    </div>
  ) : undefined;

  const registrationActions = (
    <>
      {step > FIRST_STEP && (
        <button type="button" className="reg-btn reg-btn--back" onClick={prevStep}>
          <ArrowLeft size={16} aria-hidden="true" />上一步
        </button>
      )}
      <span className="reg-actions-spacer" />
      {step < STEPS.length - 1 && (
        <button type="button" className="reg-btn reg-btn--primary" disabled={verifying} onClick={nextStep}>
          {verifying ? "验证中…" : "下一步"}<ArrowRight size={16} aria-hidden="true" />
        </button>
      )}
      {step === STEPS.length - 1 && (
        <button type="button" className="reg-btn reg-btn--primary" disabled={loading} onClick={submit}>
          {!loading && <CheckCircle2 size={16} aria-hidden="true" />}
          {loading ? "提交中…" : correction.status === "RETURNED" && correction.token ? "补正后重新提交" : isConvert ? "提交转正申请" : "提交注册申请"}
        </button>
      )}
    </>
  );

  return (
    <RegistrationShell
      title={isConvert ? "转为正式供应商" : "供应商正式注册"}
      subtitle={isConvert ? "按正式注册口径补全完整资料，提交后由采购中心审核" : "分六步完成完整资料入库，提交后由采购中心审核"}
      formLabel={isConvert ? "转为正式供应商表单" : "供应商正式注册表单"}
      steps={isConvert ? STEPS.slice(1) : STEPS}
      currentStep={step - FIRST_STEP}
      maxVisitedStep={maxVisitedStep - FIRST_STEP}
      onStepChange={(nextStep) => { setStep(nextStep + FIRST_STEP); setErrors({}); }}
      footExtra={isConvert ? <Link href="/dashboard" className="reg-foot-link">返回工作台</Link> : undefined}
      notice={recoveryNotice}
      actions={registrationActions}
    >
      {/* 1 · 身份与账号（转正模式不渲染：账号已在，从第 2 步起） */}
      {!isConvert && (
      <div className="reg-step-pane" hidden={step !== 0}>
        <div className="reg-form">
          <RegistrationSection icon={KeyRound} title="身份与账号" hint="手机号验证后设置登录密码">
            <div className="reg-form-grid">
              {item("registrationPhone", "注册手机号", (
                <div className="reg-code-row">
                  <input id="register-registrationPhone" className="reg-inp" value={registrationPhone} placeholder="本人手机号，用于接收注册验证码" inputMode="numeric" autoComplete="tel"
                    onChange={(e) => setRegistrationPhone(sanitizePhoneInput(e.target.value))}
                    onBlur={(e) => {
                      // DOM 兜底回同步（2026-10-19 二轮实录）：自动填充/输入法组合等旁路
                      // onChange 时状态会落后于显示值（框里 11 位、状态空串 → 发码误报无效）。
                      // 点击按钮必先失焦，React 保证失焦更新先于 click 提交，此处以 DOM 为准对齐。
                      setRegistrationPhone(sanitizePhoneInput(e.target.value));
                      checkRegistrationPhoneDuplicate();
                    }} />
                  <button type="button" className="reg-btn reg-btn--ghost-sm reg-code-btn" disabled={codeSending || codeCooldown > 0} onClick={sendRegCode}>
                    {codeSending ? "发送中…" : codeCooldown > 0 ? `${codeCooldown}s` : "获取验证码"}
                  </button>
                </div>
              ), true)}
              {item("registrationCode", "短信验证码", (
                <div className="reg-code-row">
                  <input id="register-registrationCode" className="reg-inp" value={registrationCode} placeholder="6 位验证码" maxLength={6} inputMode="numeric" autoComplete="one-time-code"
                    onChange={(e) => setRegistrationCode(e.target.value.replace(/\D/g, ""))} />
                  <span className="reg-code-check" data-status={codeStatus} aria-hidden="true">
                    {codeStatus === "checking" ? "…" : codeStatus === "ok" ? <CheckCircle2 size={16} strokeWidth={2.25} /> : codeStatus === "bad" ? <X size={16} strokeWidth={2.25} /> : null}
                  </span>
                </div>
              ), true)}
              <PasswordField
                label="登录密码"
                value={account.password}
                onChange={(password) => setAccount((current) => ({ ...current, password }))}
                error={errors.password}
                placeholder="至少 8 位，含大写、小写、数字、特殊字符中的 3 种"
                showStrength
                required
              />
              <PasswordField
                label="确认密码"
                value={account.confirmPassword}
                onChange={(confirmPassword) => setAccount((current) => ({ ...current, confirmPassword }))}
                error={errors.confirmPassword}
                placeholder="请再次输入登录密码"
                required
              />
            </div>
            {/* 归属公司：步骤 1 底部整行（网格外块级，独占一行） */}
            {item("belongCompany", "归属公司", (
              <UnitSearchSelect value={belongCompany} onChange={setBelongCompany} />
            ), true)}
          </RegistrationSection>
        </div>
      </div>
      )}

      {/* 2 · 企业与业务 */}
      <div className="reg-step-pane" hidden={step !== 1}>
        <div className="reg-form">
          {/* 退回补正 / 驳回重注册 横幅（2026-10-14）：公司名称失焦检测触发 */}
          {correction.status === "RETURNED" && (
            <div className="reg-correction-banner warning" role="status">
              <strong>检测到贵司有退回补正中的注册申请</strong>
              {correction.reason && <p>退回原因：{correction.reason}</p>}
              {!correction.token && (
                <button type="button" className="neu-btn-soft"
                  disabled={correctionSending || (!!correction.maskedPhone && correctionCooldown > 0)}
                  onClick={startCorrection}>
                  {correctionSending ? "发送中…" : correction.maskedPhone ? (correctionCooldown > 0 ? `重发(${correctionCooldown}s)` : "重新发送验证码") : "进入补正"}
                </button>
              )}
              {correction.maskedPhone && !correction.token && (
                <div className="reg-correction-verify">
                  <span>验证码已发至 {correction.maskedPhone}</span>
                  <input className="reg-inp" value={correctionCode} onChange={(e) => setCorrectionCode(e.target.value)} placeholder="6 位验证码" maxLength={6} />
                  <button type="button" className="neu-btn-soft" disabled={correctionLoading} onClick={confirmCorrection}>
                    {correctionLoading ? "验证中…" : "验证并回填"}
                  </button>
                </div>
              )}
              {correction.token && (
                <p>已进入补正模式：资料已回填，统一社会信用代码锁定不可修改；请核对修改后在最后一步「补正后重新提交」。</p>
              )}
            </div>
          )}
          {correction.status === "REJECTED" && (
            <div className="reg-correction-banner" role="status">
              <strong>贵司曾有一笔被驳回的注册申请（资料已按数据最小化清除）</strong>
              <p>可继续正常注册，提交时将重新建档。</p>
            </div>
          )}
          {/* 审核中提示（2026-11-30）：撤销申请入口在登录页「查询审核进度」（须填注册手机号 + 短信验证码确认本人） */}
          {(correction.status === "PENDING" || correction.status === "RETURNED") && (
            <div className="reg-correction-banner" role="status">
              <span>
                {correction.status === "PENDING" ? "您的申请正在审核中。" : "您的申请处于退回补正中。"}
                不想继续本次申请？请到
                <Link href="/login" className="mx-1 underline underline-offset-2">登录页「查询审核进度」</Link>
                中撤销后重新填报。
              </span>
            </div>
          )}
          {/* 已撤回：重新申请引导 + 填注册手机号验证后回填撤回前数据 */}
          {correction.status === "WITHDRAWN" && (
            <div className="reg-correction-banner" role="status">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  本次申请已撤回（已撤回 {correction.withdrawCount ?? 0}/{SUPPLIER_WITHDRAW_LIMIT}）。可在下方重新填报提交；
                  {!correction.withdrawToken && "也可加载撤回前填写的数据，修改后提交。"}
                </span>
                {!correction.withdrawToken && (
                  <button type="button" className="neu-btn-xs" aria-expanded={withdrawFormOpen} onClick={() => setWithdrawFormOpen((v) => !v)}>
                    加载之前填写的数据
                  </button>
                )}
              </div>
              {!correction.withdrawToken && withdrawFormOpen && (
                <div className="reg-correction-verify">
                  <input value={withdrawPhone} maxLength={11} inputMode="tel" autoComplete="tel" disabled={!!correction.withdrawMaskedPhone}
                    onChange={(e) => { setWithdrawPhone(e.target.value.replace(/\D/g, "")); setCorrection((c) => ({ ...c, withdrawMaskedPhone: undefined })); setWithdrawCode(""); }}
                    placeholder="注册时的手机号" aria-label="注册时的手机号"
                    className="reg-inp rounded-[10px] border border-[color-mix(in_oklch,var(--foreground)_10%,transparent)] bg-[var(--surface)] px-2 py-1 text-[13px] outline-none focus:border-[var(--accent)]" />
                  <button type="button" className="neu-btn-xs" disabled={withdrawSending || withdrawCooldown > 0} onClick={() => void startWithdrawCode()}>
                    {withdrawSending ? "发送中…" : withdrawCooldown > 0 ? `重新发送（${withdrawCooldown}s）` : correction.withdrawMaskedPhone ? "重新发送验证码" : "发送验证码"}
                  </button>
                  {correction.withdrawMaskedPhone && (
                    <>
                      <span className="text-xs opacity-80">验证码已发送至 {correction.withdrawMaskedPhone}</span>
                      <input value={withdrawCode} onChange={(e) => setWithdrawCode(e.target.value)} maxLength={6}
                        placeholder="6 位验证码" inputMode="numeric" aria-label="回填验证码"
                        className="reg-inp rounded-[10px] border border-[color-mix(in_oklch,var(--foreground)_10%,transparent)] bg-[var(--surface)] px-2 py-1 text-[13px] outline-none focus:border-[var(--accent)]" />
                      <button type="button" disabled={withdrawLoading || withdrawCode.trim().length !== 6}
                        className="neu-btn-xs" onClick={() => void loadWithdrawDraft()}>验证并回填</button>
                    </>
                  )}
                </div>
              )}
              {!correction.withdrawToken && !withdrawFormOpen && (
                <span className="text-[11px] opacity-70">加载须验证注册时的手机号</span>
              )}
            </div>
          )}
          <RegistrationSection icon={Building2} title="企业信息" hint="请按营业执照如实填写">
                <div className="reg-item">
                  <label className="reg-label">公司标志</label>
                  <button type="button" className="reg-logo-drop" onClick={() => logoInputRef.current?.click()}
                    aria-label={basic.logoUrl ? "更换公司标志" : "上传公司标志"}>
                    {logoPreviewUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={logoPreviewUrl} alt="公司 logo 本地预览" className="reg-logo-preview" />
                    ) : (
                      <span className="reg-logo-ph"><ImagePlus size={22} strokeWidth={1.75} /></span>
                    )}
                    <span className="reg-logo-meta">
                      <strong>{basic.logoUrl ? "已上传，点击更换" : "点击上传公司标志"}</strong>
                      <span>支持 JPG / PNG，≤5MB</span>
                    </span>
                  </button>
                  <input ref={logoInputRef} type="file" hidden accept=".png,.jpg,.jpeg" onChange={pickLogo} />
                </div>

                <div className="reg-form-grid">
                  {/* 转正模式：企业名称取自临时注册信息、只读（更名走转正后的资料变更）；退回/驳回等状态检测也不走 */}
                  {item("name", "公司名称", isConvert ? (
                    <>
                      {inp(basic.name, () => {}, "营业执照上的企业全称", { disabled: true })}
                      <p className="reg-field-helper">企业名称取自临时注册信息，如需更正请在转正后通过资料变更</p>
                    </>
                  ) : (
                    inp(basic.name, (s) => setBasic((b) => ({ ...b, name: s })), "营业执照上的企业全称", { onBlur: isConvert ? undefined : checkNameForCorrection })
                  ), true)}
                  {item("creditCode", "统一社会信用代码", inp(basic.creditCode, (s) => setBasic((b) => ({ ...b, creditCode: s.toUpperCase() })), "18 位代码，注册后与公司名称均可用于登录", { maxLength: 18, onBlur: isConvert ? undefined : checkCreditCode, disabled: correction.status === "RETURNED" && !!correction.token }), true)}
                  {item("country", "国别", inp(basic.country, (s) => setBasic((b) => ({ ...b, country: s })), "中国"), true)}
                  {item("region", "所属行政区域", inp(basic.region, (s) => setBasic((b) => ({ ...b, region: s })), "如：四川省/成都市/双流区"), true)}
                  {item("enterpriseType", "公司体制类型", (
                    <RegSearchSelect value={basic.enterpriseType} onChange={(v) => setBasic((b) => ({ ...b, enterpriseType: v }))}
                      placeholder="请选择公司体制类型" searchPlaceholder="搜索体制类型…" ariaLabel="选择公司体制类型"
                      options={ENTERPRISE_TYPES.map((t) => ({ label: t }))} />
                  ), true)}
                  {item("industry", "所属的国民经济行业", (
                    <RegSearchSelect value={basic.industry} onChange={(v) => setBasic((b) => ({ ...b, industry: v }))}
                      placeholder="请选择国民经济行业大类（GB/T 4754）" searchPlaceholder="搜索行业（如：土木）…" ariaLabel="选择国民经济行业"
                      options={INDUSTRY_GROUPS.flatMap((g) => g.items.map((it) => ({ label: it, group: g.category })))} />
                  ), true)}
                  {item("registeredAddress", "注册地址", inp(basic.registeredAddress, (s) => setBasic((b) => ({ ...b, registeredAddress: s })), "营业执照登记地址"), true)}
                  {item("establishedDate", "企业注册成立日期", (
                    <input type="date" className="reg-date" value={basic.establishedDate}
                      max={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)}
                      onChange={(e) => setBasic((b) => ({ ...b, establishedDate: e.target.value }))} />
                  ), true)}
                  {item("registeredCapital", "注册资金（万元）", (
                    <div>
                      <input className="reg-inp" inputMode="decimal" autoComplete="off" value={basic.registeredCapital}
                        placeholder="请输入数字，如：5000"
                        aria-describedby="register-registeredCapital-caps"
                        onChange={(e) => {
                          // 仅数字 + 首个小数点 + 至多两位小数（用户裁定 2026-10-09）
                          let v = e.target.value.replace(/[^\d.]/g, "");
                          const dot = v.indexOf(".");
                          if (dot >= 0) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, "");
                          const [i, d] = v.split(".");
                          v = (i ?? "").replace(/^0+(?=\d)/, "").slice(0, 12) + (d !== undefined ? "." + d.slice(0, 2) : "");
                          setBasic((b) => ({ ...b, registeredCapital: v }));
                        }} />
                      {basic.registeredCapital && /^\d+(\.\d{1,2})?$/.test(basic.registeredCapital) && Number(basic.registeredCapital) > 0 && (
                        <p id="register-registeredCapital-caps" className="mt-1 text-[11px] font-semibold"
                          style={{ color: "var(--sp-primary, #064ea2)" }}>
                          大写：{formatCNYCaps(shiftDecimal(basic.registeredCapital, 4))}
                        </p>
                      )}
                    </div>
                  ), true)}
                </div>
                {item("detailedAddress", "详细地址", inp(basic.detailedAddress, (s) => setBasic((b) => ({ ...b, detailedAddress: s })), "实际办公/经营详细地址"), true)}
                {item("businessScope", "主要经营业务范围", (
                  <textarea className="reg-inp" rows={3} value={basic.businessScope} placeholder="请按营业执照填写主要经营业务范围" onChange={(e) => setBasic((b) => ({ ...b, businessScope: e.target.value }))} />
                ), true)}
                {item("companyProfile", "企业简介", (
                  <>
                    <textarea className="reg-inp" rows={4} maxLength={COMPANY_PROFILE_MAX} value={basic.companyProfile}
                      placeholder="简介企业基本情况、主营业务、生产能力、资质荣誉等（1000 字以内）"
                      onChange={(e) => setBasic((b) => ({ ...b, companyProfile: e.target.value }))} />
                    <span className="reg-char-count">{basic.companyProfile.length}/{COMPANY_PROFILE_MAX}</span>
                  </>
                ), true)}
          </RegistrationSection>

          <RegistrationSection icon={ShieldCheck} title="法人信息" hint="须与营业执照登记一致">
                <div className="reg-grid-3">
                  {item("legalPerson", "法人姓名", inp(basic.legalPerson, (s) => setBasic((b) => ({ ...b, legalPerson: s })), "法定代表人姓名"), true)}
                  {item("legalPersonIdCard", "身份证号", inp(basic.legalPersonIdCard, (s) => setBasic((b) => ({ ...b, legalPersonIdCard: s })), "18位身份证号", { maxLength: 18, onBlur: isConvert ? undefined : checkLegalIdCard }), true)}
                  {item("legalPersonPhone", "联系电话", inp(basic.legalPersonPhone, (s) => setBasic((b) => ({ ...b, legalPersonPhone: sanitizePhoneInput(s) })), "11位手机号"))}
                </div>
                {/* 身份证扫描件（2026-09-29 必传）：与身份证号配套的主体核验材料，随资质列表落库 */}
                <div className={`reg-item${errors.legalIdFront || errors.legalIdBack ? " has-error" : ""}`}>
                  <label className="reg-label">法定代表人身份证（正反面均须上传） <i className="not-italic text-danger">*</i></label>
                  <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
                    <div>
                      <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>正面 · 人像面 <i className="not-italic text-danger">*</i></p>
                      <SingleFile
                        url={legalIdFront}
                        upload={uploadMaterial}
                        onPicked={(a) => setLegalIdFront(a?.url || "")}
                        onPreview={(t) => setFilePreview(t)}
                      />
                      {errors.legalIdFront && <span className="reg-error-text" role="alert">{errors.legalIdFront}</span>}
                    </div>
                    <div>
                      <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>反面 · 国徽面 <i className="not-italic text-danger">*</i></p>
                      <SingleFile
                        url={legalIdBack}
                        upload={uploadMaterial}
                        onPicked={(a) => setLegalIdBack(a?.url || "")}
                        onPreview={(t) => setFilePreview(t)}
                      />
                      {errors.legalIdBack && <span className="reg-error-text" role="alert">{errors.legalIdBack}</span>}
                    </div>
                  </div>
                </div>
          </RegistrationSection>

          <RegistrationSection icon={Mail} title="公司联系方式" hint="选填，用于平台沟通">
                <div className="reg-form-grid">
                  {item("companyEmail", "公司邮箱", inp(basic.companyEmail, (s) => setBasic((b) => ({ ...b, companyEmail: s })), "如：service@company.cn"))}
                  {item("companyWebsite", "公司官网地址", inp(basic.companyWebsite, (s) => setBasic((b) => ({ ...b, companyWebsite: s })), "如：https://www.company.cn"))}
                </div>
          </RegistrationSection>

          <RegistrationSection icon={Tags} title="业务标签" hint="用于采购需求与供应商能力匹配">
            <BusinessTagField value={tags} options={tagOptions} onChange={setTags} error={errors.tags} />
          </RegistrationSection>
        </div>
      </div>

            {/* 3 · 联系人 */}
            <div className="reg-step-pane" hidden={step !== 2}>
              <div className="reg-form">
              <section className="reg-block">
                <div className="reg-block-head">
                  <h2 className="reg-block-title">联系人信息</h2>
                  <span className="reg-hint">至少 1 个联系人，各项信息均必填</span>
                  <button type="button" className="reg-btn reg-btn--ghost-sm"
                    onClick={() => setContacts((cs) => [...cs, { name: "", gender: "", phone: "", idCard: "", email: "", position: "", isPrimary: false }])}>
                    <Plus size={13} />添加联系人
                  </button>
                </div>
                {contacts.map((c, i) => (
                  <div key={i} className="reg-row">
                    <span className="reg-row-idx">{i + 1}</span>
                    <div className="reg-row-fields reg-row-fields--qual">
                      <input id={`contact-${i}-name`} className={`reg-inp reg-row-input${errCls(`contact-${i}-name`)}`} aria-label={`联系人 ${i + 1} 姓名`} aria-invalid={Boolean(errors[`contact-${i}-name`])} aria-describedby={errors[`contact-${i}-name`] ? `contact-${i}-errors` : undefined} placeholder="姓名" value={c.name} onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                      <NeuSelect className="reg-row-gender" value={c.gender} aria-label="性别" onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, gender: e.target.value } : x)))}>
                        <option value="">性别</option>
                        <option value="男">男</option>
                        <option value="女">女</option>
                      </NeuSelect>
                      <input id={`contact-${i}-phone`} className={`reg-inp reg-row-input${errCls(`contact-${i}-phone`)}`} aria-label={`联系人 ${i + 1} 电话`} aria-invalid={Boolean(errors[`contact-${i}-phone`])} aria-describedby={errors[`contact-${i}-phone`] ? `contact-${i}-errors` : undefined} placeholder="联系电话" inputMode="tel" value={c.phone} onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, phone: sanitizePhoneInput(e.target.value) } : x)))} />
                      <input id={`contact-${i}-idCard`} className={`reg-inp reg-row-input${errCls(`contact-${i}-idCard`)}`} aria-label={`联系人 ${i + 1} 身份证号`} aria-invalid={Boolean(errors[`contact-${i}-idCard`])} aria-describedby={errors[`contact-${i}-idCard`] ? `contact-${i}-errors` : undefined} placeholder="身份证号" maxLength={18} value={c.idCard} onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, idCard: e.target.value } : x)))} />
                      <input id={`contact-${i}-email`} className={`reg-inp reg-row-input${errCls(`contact-${i}-email`)}`} aria-label={`联系人 ${i + 1} 邮箱`} aria-invalid={Boolean(errors[`contact-${i}-email`])} aria-describedby={errors[`contact-${i}-email`] ? `contact-${i}-errors` : undefined} placeholder="邮箱" type="email" value={c.email} onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, email: e.target.value } : x)))} />
                      <input className="reg-inp reg-row-input" aria-label={`联系人 ${i + 1} 部门职务`} placeholder="部门职务" value={c.position} onChange={(e) => setContacts((cs) => cs.map((x, j) => (j === i ? { ...x, position: e.target.value } : x)))} />
                      <label className="reg-row-switch">
                        <span className="reg-row-switch-label">主要联系人</span>
                        <SpSwitch checked={c.isPrimary} onChange={(v) => setContacts((cs) => cs.map((x, j) => ({
                          ...x,
                          isPrimary: j === i ? v : v ? false : x.isPrimary,
                        })))} ariaLabel={`设联系人 ${i + 1} 为主要联系人`} />
                      </label>
                      {rowErrText("contact-", i) && <div id={`contact-${i}-errors`} className="reg-row-errors" role="alert">{rowErrText("contact-", i)}</div>}
                    </div>
                    <button type="button" className="reg-row-remove" disabled={contacts.length <= 1} onClick={() => setContacts((cs) => cs.filter((_, j) => j !== i))} aria-label="删除联系人">
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                {errors.contacts && <span className="reg-error-text" role="alert">{errors.contacts}</span>}
              </section>
              </div>
            </div>

            {/* 4 · 资质与履历 */}
            <div className="reg-step-pane" hidden={step !== 3}>
              <div className="reg-form reg-stage-stack">
              <section className="reg-block">
                <div className="reg-block-head">
                  <h2 className="reg-block-title">银行账户信息</h2>
                  <span className="reg-hint">选填；填写账户名/开户银行/账号必填</span>
                  <button type="button" className="reg-btn reg-btn--ghost-sm"
                    onClick={() => setBanks((bs) => [...bs, { accountName: basic.name, bankName: "", bankBranch: "", accountNo: "", isDefault: bs.length === 0 }])}>
                    <Plus size={13} />添加账户
                  </button>
                </div>
                {banks.length === 0 && (
                  <div className="sp-empty-panel">
                    <div className="sp-empty-icon"><Building2 size={22} strokeWidth={1.75} /></div>
                    <div className="sp-empty-text">暂无银行账户</div>
                    <div className="sp-empty-desc">可点击“添加账户”填写对公账户信息</div>
                  </div>
                )}
                {banks.map((b, i) => (
                  <div key={i} className="reg-row">
                    <span className="reg-row-idx">{i + 1}</span>
                    <div className="reg-row-fields reg-row-fields--qual">
                      <input id={`bank-${i}-accountName`} className={`reg-inp reg-row-input${errCls(`bank-${i}-accountName`)}`} aria-label={`账户 ${i + 1} 户名`} aria-invalid={Boolean(errors[`bank-${i}-accountName`])} aria-describedby={errors[`bank-${i}-accountName`] ? `bank-${i}-errors` : undefined} placeholder="户名" value={b.accountName} onChange={(e) => setBanks((bs) => bs.map((x, j) => (j === i ? { ...x, accountName: e.target.value } : x)))} />
                      <input id={`bank-${i}-bankName`} className={`reg-inp reg-row-input${errCls(`bank-${i}-bankName`)}`} aria-label={`账户 ${i + 1} 开户银行`} aria-invalid={Boolean(errors[`bank-${i}-bankName`])} aria-describedby={errors[`bank-${i}-bankName`] ? `bank-${i}-errors` : undefined} placeholder="开户银行" value={b.bankName} onChange={(e) => setBanks((bs) => bs.map((x, j) => (j === i ? { ...x, bankName: e.target.value } : x)))} />
                      <input className="reg-inp reg-row-input" aria-label={`账户 ${i + 1} 开户支行`} placeholder="开户支行（选填）" value={b.bankBranch} onChange={(e) => setBanks((bs) => bs.map((x, j) => (j === i ? { ...x, bankBranch: e.target.value } : x)))} />
                      <input id={`bank-${i}-accountNo`} className={`reg-inp reg-row-input${errCls(`bank-${i}-accountNo`)}`} aria-label={`账户 ${i + 1} 银行账号`} aria-invalid={Boolean(errors[`bank-${i}-accountNo`])} aria-describedby={errors[`bank-${i}-accountNo`] ? `bank-${i}-errors` : undefined} placeholder="银行账号" inputMode="numeric" value={b.accountNo} onChange={(e) => setBanks((bs) => bs.map((x, j) => (j === i ? { ...x, accountNo: e.target.value } : x)))} />
                      <label className="reg-row-switch">
                        <span className="reg-row-switch-label">默认账户</span>
                        <SpSwitch checked={b.isDefault} onChange={(v) => setBanks((bs) => bs.map((x, j) => (j === i ? { ...x, isDefault: v } : x)))} ariaLabel={`设账户 ${i + 1} 为默认账户`} />
                      </label>
                      {rowErrText("bank-", i) && <div id={`bank-${i}-errors`} className="reg-row-errors" role="alert">{rowErrText("bank-", i)}</div>}
                    </div>
                    <button type="button" className="reg-row-remove" onClick={() => setBanks((bs) => bs.filter((_, j) => j !== i))} aria-label="删除账户">
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </section>

            {/* 资质 / 代理证书等材料（2026-09-29）：类型放开 + 每项必传文件 */}
              <section className="reg-block">
                <div className="reg-block-head">
                  <h2 className="reg-block-title">资质 / 代理证书等材料</h2>
                  <span className="reg-hint">营业执照必填；其余材料建议尽量上传（资质证书、体系认证、代理证书等），资质越全越有利于采购匹配与审核；每项均须上传文件</span>
                  <button type="button" className="reg-btn reg-btn--ghost-sm"
                    onClick={() => setQuals((qs) => [...qs, { type: "", name: "", fileUrl: "", attachments: [], validFrom: "", validTo: "", permanent: false }])}>
                    <Plus size={13} />添加材料
                  </button>
                </div>
                {quals.map((q, i) => (
                  <div key={i} className="reg-row reg-row--stack">
                    <div className="reg-row-line">
                    <span className="reg-row-idx">{i + 1}</span>
                    <div className="reg-row-fields reg-row-fields--qual">
                      {i === 0 ? (
                        <NeuSelect id={`qual-${i}-type`} className="reg-row-sel" value={q.type} disabled aria-label="资质 1 类型"
                          onChange={(e) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))}>
                          <option value="营业执照">营业执照</option>
                        </NeuSelect>
                      ) : (
                        <div className={`reg-row-sel${errCls(`qual-${i}-type`)}`}>
                          <RegSearchSelect value={q.type} onChange={(v) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, type: v } : x)))}
                            placeholder="请选择资质类型" searchPlaceholder="搜索资质类型…" ariaLabel={`选择资质 ${i + 1} 类型`} options={qualTypeOptions} />
                        </div>
                      )}
                      <input id={`qual-${i}-name`} className={`reg-inp reg-row-input${errCls(`qual-${i}-name`)}`} aria-label={`材料 ${i + 1} 名称`} aria-invalid={Boolean(errors[`qual-${i}-name`])} aria-describedby={errors[`qual-${i}-name`] || (i === 0 && errors.license) ? `qual-${i}-errors` : undefined} placeholder={i === 0 ? "营业执照名称（必填）" : "材料名称（如：XX品牌代理证书）"} value={q.name}
                        onChange={(e) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                      <input type="date" className="reg-date reg-row-date" value={q.validFrom} aria-label="有效期起" onChange={(e) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, validFrom: e.target.value } : x)))} />
                      <input id={`qual-${i}-validTo`} type="date" className={`reg-date reg-row-date${errCls(`qual-${i}-validTo`)}`} value={q.validTo} aria-label="有效期止" aria-invalid={Boolean(errors[`qual-${i}-validTo`])} aria-describedby={errors[`qual-${i}-validTo`] ? `qual-${i}-errors` : undefined} disabled={!!q.permanent} onChange={(e) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, validTo: e.target.value } : x)))} />
                      <span className="reg-permanent-cell inline-flex items-center gap-1 whitespace-nowrap text-xs" title="若非永久填写为永久，则可能会被停用">
                        <input id={`qual-${i}-permanent`} type="checkbox" checked={!!q.permanent} onChange={(e) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, permanent: e.target.checked, validTo: e.target.checked ? "" : x.validTo } : x)))} />
                        <label htmlFor={`qual-${i}-permanent`} className="cursor-pointer select-none">长期有效</label>
                        <Info size={12} className="opacity-60" aria-label="提示：若非永久填写为永久，则可能会被停用" />
                      </span>
                      <span className={errors[`qual-${i}-fileUrl`] || (i === 0 && errors.license) ? "reg-file-err" : undefined}>
                        <SingleFile
                          url={q.fileUrl}
                          upload={uploadMaterial}
                          onPicked={(a) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, fileUrl: a?.url || "" } : x)))}
                          onPreview={(t) => setFilePreview(t)}
                        />
                      </span>
                    </div>
                    <button type="button" className="reg-row-remove" disabled={i === 0}
                      onClick={() => { if (i === 0) return; setQuals((qs) => qs.filter((_, j) => j !== i)); }} aria-label="删除资质">
                      <Trash2 size={14} />
                    </button>
                    </div>
                    <div className="reg-attach-wrap">
                      <MultiFiles
                        value={q.attachments}
                        upload={uploadMaterial}
                        onChange={(v) => setQuals((qs) => qs.map((x, j) => (j === i ? { ...x, attachments: v } : x)))}
                        label="附加材料"
                        onPreview={(t) => setFilePreview(t)}
                      />
                    </div>
                    {(i === 0 && errors.license || rowErrText("qual-", i)) && (
                      <span id={`qual-${i}-errors`} className="reg-error-text" role="alert">{[i === 0 ? errors.license : "", rowErrText("qual-", i)].filter(Boolean).join("；")}</span>
                    )}
                  </div>
                ))}
              </section>

            {/* 主体业绩（2026-12-09 用户裁定大改：至少 2 项、各项信息均必填，三张必传页 + 汇款/发票至少 1 份） */}
              <section className="reg-block">
                <div className="reg-block-head">
                  <h2 className="reg-block-title">主体业绩</h2>
                  <span className="reg-hint">须至少填写 2 项业绩，各项信息均必填；证明材料须上传合同首页、目录页、盖章签字页，银行汇款凭证或发票至少 1 份</span>
                  <button type="button" className="reg-btn reg-btn--ghost-sm"
                    onClick={() => setPerfs((ps) => [...ps, { projectName: "", clientName: "", contractAmount: "", signDate: "", description: "", contractFirstPage: null, contractTocPage: null, contractSignPage: null, extraProofs: [], paymentProofs: [] }])}>
                    <Plus size={13} />添加业绩
                  </button>
                </div>
                {perfs.length === 0 && (
                  <div className="sp-empty-panel">
                    <div className="sp-empty-icon"><Building2 size={22} strokeWidth={1.75} /></div>
                    <div className="sp-empty-text">暂无业绩</div>
                    <div className="sp-empty-desc">点击“添加业绩”填写代表性项目，须至少填写 2 项</div>
                  </div>
                )}
                {perfs.map((p, i) => (
                  <div key={i} className="reg-perf-card">
                    <div className="reg-perf-head">
                      <span className="reg-perf-idx">业绩 {i + 1}</span>
                      <button type="button" className="reg-row-remove" onClick={() => setPerfs((ps) => ps.filter((_, j) => j !== i))} aria-label="删除业绩">
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <div className="reg-form-grid">
                      {item(`perf-${i}-projectName`, "项目名称", inp(p.projectName, (s) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, projectName: s } : x))), "如：XX水库泵站设备供货项目"), true)}
                      {item(`perf-x-${i}-client`, "业主/客户", inp(p.clientName, (s) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, clientName: s } : x))), "业主/客户名称"), true)}
                      {item(`perf-x-${i}-amount`, "合同金额", inp(p.contractAmount, (s) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, contractAmount: s } : x))), "如：940 万元"), true)}
                      {item(`perf-x-${i}-date`, "签订日期", <input type="date" className="reg-inp" value={p.signDate} onChange={(e) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, signDate: e.target.value } : x)))} />, true)}
                    </div>
                    {item(`perf-x-${i}-desc`, "业绩描述", (
                      <textarea className="reg-inp" rows={2} value={p.description} placeholder="供货范围/工程内容等"
                        onChange={(e) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
                    ), true)}
                    {/* 证明材料三张必传页（2026-12-09 用户裁定）：独立上传口，页别前缀进文件名（审核端平铺展示可辨认） */}
                    <div className={`reg-item${errors[`perf-${i}-contractFirst`] || errors[`perf-${i}-contractToc`] || errors[`perf-${i}-contractSign`] ? " has-error" : ""}`}>
                      <label className="reg-label">证明材料（合同首页、目录页、盖章签字页均须上传） <i className="not-italic text-danger">*</i></label>
                      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
                        <div>
                          <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>合同首页 <i className="not-italic text-danger">*</i></p>
                          <SingleFile
                            url={p.contractFirstPage?.url ?? ""}
                            upload={uploadMaterial}
                            onPicked={(a) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, contractFirstPage: a ? { name: `合同首页·${a.originalName}`, url: a.url } : null } : x)))}
                            onPreview={(t) => setFilePreview(t)}
                          />
                          {errors[`perf-${i}-contractFirst`] && <span className="reg-error-text" role="alert">{errors[`perf-${i}-contractFirst`]}</span>}
                        </div>
                        <div>
                          <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>目录页 <i className="not-italic text-danger">*</i></p>
                          <SingleFile
                            url={p.contractTocPage?.url ?? ""}
                            upload={uploadMaterial}
                            onPicked={(a) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, contractTocPage: a ? { name: `目录页·${a.originalName}`, url: a.url } : null } : x)))}
                            onPreview={(t) => setFilePreview(t)}
                          />
                          {errors[`perf-${i}-contractToc`] && <span className="reg-error-text" role="alert">{errors[`perf-${i}-contractToc`]}</span>}
                        </div>
                        <div>
                          <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>盖章签字页 <i className="not-italic text-danger">*</i></p>
                          <SingleFile
                            url={p.contractSignPage?.url ?? ""}
                            upload={uploadMaterial}
                            onPicked={(a) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, contractSignPage: a ? { name: `盖章签字页·${a.originalName}`, url: a.url } : null } : x)))}
                            onPreview={(t) => setFilePreview(t)}
                          />
                          {errors[`perf-${i}-contractSign`] && <span className="reg-error-text" role="alert">{errors[`perf-${i}-contractSign`]}</span>}
                        </div>
                      </div>
                    </div>
                    {/* 其他证明材料（选填）：三张必传页之外的佐证（如中标通知书） */}
                    <div className="reg-item">
                      <label className="reg-label">其他证明材料</label>
                      <MultiFiles
                        value={p.extraProofs}
                        upload={uploadMaterial}
                        onChange={(v) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, extraProofs: v } : x)))}
                        label="上传其他证明材料"
                        onPreview={(t) => setFilePreview(t)}
                      />
                    </div>
                    {/* 银行汇款凭证/发票（2026-12-09 用户裁定必填：至少 1 份）：佐证合同履行，存 proofFiles 并带 kind 标记 */}
                    <div className={`reg-item${errors[`perf-${i}-paymentProofs`] ? " has-error" : ""}`}>
                      <label className="reg-label">银行汇款凭证 / 发票（至少上传 1 份） <i className="not-italic text-danger">*</i></label>
                      <MultiFiles
                        value={p.paymentProofs}
                        upload={uploadMaterial}
                        onChange={(v) => setPerfs((ps) => ps.map((x, j) => (j === i ? { ...x, paymentProofs: v } : x)))}
                        label="上传汇款凭证或发票"
                        onPreview={(t) => setFilePreview(t)}
                      />
                      {errors[`perf-${i}-paymentProofs`] && <span className="reg-error-text" role="alert">{errors[`perf-${i}-paymentProofs`]}</span>}
                    </div>
                  </div>
                ))}
                {errors.perfs && <span className="reg-error-text" role="alert">{errors.perfs}</span>}
              </section>
              </div>
            </div>

            {/* 5 · 企业信用（2026-12-10 用户裁定）：必传三样材料 + 社保参保人数必填，两样选传；
                材料随资质列表落库（type=材料名，与法定代表人身份证同款轨），人数走 socialInsuranceHeadcount */}
            <div className="reg-step-pane" hidden={step !== 4}>
              <div className="reg-form">
                <RegistrationSection icon={ShieldCheck} title="企业信用" hint="三项材料与参保人数必传，另两项材料选传">
                  <div className={`reg-item${CREDIT_REQUIRED_QUAL_TYPES.some((t) => errors[`credit-${t}`]) ? " has-error" : ""}`}>
                    <label className="reg-label">信用与合规材料（以下三项必传） <i className="not-italic text-danger">*</i></label>
                    <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
                      {CREDIT_REQUIRED_QUAL_TYPES.map((t) => (
                        <div key={t}>
                          <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>{t} <i className="not-italic text-danger">*</i></p>
                          <p className="mb-1 text-[11px] opacity-70">{CREDIT_QUAL_HINTS[t]}</p>
                          <SingleFile
                            url={creditUploads[t] ?? ""}
                            upload={uploadMaterial}
                            onPicked={(a) => setCreditUploads((m) => ({ ...m, [t]: a?.url || "" }))}
                            onPreview={(t2) => setFilePreview(t2)}
                          />
                          {errors[`credit-${t}`] && <span className="reg-error-text" role="alert">{errors[`credit-${t}`]}</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="reg-item">
                    <label className="reg-label">信用与合规材料（以下两项选传）</label>
                    <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
                      {CREDIT_OPTIONAL_QUAL_TYPES.map((t) => (
                        <div key={t}>
                          <p className="mb-1 text-[11px] font-semibold" style={{ color: "var(--reg-ink, #1e293b)" }}>{t}</p>
                          <p className="mb-1 text-[11px] opacity-70">{CREDIT_QUAL_HINTS[t]}</p>
                          <SingleFile
                            url={creditUploads[t] ?? ""}
                            upload={uploadMaterial}
                            onPicked={(a) => setCreditUploads((m) => ({ ...m, [t]: a?.url || "" }))}
                            onPreview={(t2) => setFilePreview(t2)}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="reg-form-grid">
                    {item("headcount", "社保参保人数", (
                      <input className="reg-inp" inputMode="numeric" value={headcount} placeholder="请输入社保参保人数（正整数）"
                        onChange={(e) => setHeadcount(e.target.value.replace(/\D/g, "").slice(0, 7))} />
                    ), true)}
                  </div>
                </RegistrationSection>
              </div>
            </div>

            {/* 6 · 确认提交 */}
            <div className="reg-step-pane" hidden={step !== 5}>
              <div className="reg-ov-sec">
                <h4>身份与账号</h4>
                <dl className="reg-ov-grid">
                  <div className="reg-ov-item"><dt>注册手机号</dt><dd>{registrationPhone || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>登录用户名（统一社会信用代码）</dt><dd className="reg-mono">{basic.creditCode || "未填写"}</dd></div>
                </dl>
              </div>
              <div className="reg-ov-sec">
                <h4>企业与业务</h4>
                {logoPreviewUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={logoPreviewUrl} alt="公司 logo 本地预览" className="reg-logo-preview reg-ov-logo" />
                )}
                <dl className="reg-ov-grid">
                  <div className="reg-ov-item"><dt>公司名称</dt><dd>{basic.name || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>统一社会信用代码</dt><dd className="reg-mono">{basic.creditCode || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>国别 / 行政区域</dt><dd>{basic.country || "未填写"} / {basic.region || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>注册地址</dt><dd>{basic.registeredAddress || "未填写"}{basic.detailedAddress ? `（${basic.detailedAddress}）` : ""}</dd></div>
                  <div className="reg-ov-item"><dt>注册资金 / 国民经济行业</dt><dd>{basic.registeredCapital ? `${basic.registeredCapital}万元` : "未填写"} / {basic.industry || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>体制类型</dt><dd>{basic.enterpriseType || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>法人</dt><dd>{basic.legalPerson || "未填写"}{basic.legalPersonPhone ? ` · ${basic.legalPersonPhone}` : ""}</dd></div>
                  <div className="reg-ov-item"><dt>公司邮箱 / 官网</dt><dd>{basic.companyEmail || "未填写"} / {basic.companyWebsite || "未填写"}</dd></div>
                  <div className="reg-ov-item"><dt>业务标签</dt><dd>{filledTags.length ? filledTags.map((t) => (inTagPool(t) ? t : `${t}（待审核）`)).join("、") : "未选择"}</dd></div>
                </dl>
              </div>
              <div className="reg-ov-sec">
                <h4>联系人（{contacts.filter((c) => c.name.trim() || c.gender || c.phone.trim() || c.idCard.trim() || c.email.trim() || c.position.trim()).length}）</h4>
                {contacts.filter((c) => c.name.trim() || c.gender || c.phone.trim() || c.idCard.trim() || c.email.trim() || c.position.trim()).map((c, i) => (
                  <p key={i} className="reg-ov-line">{c.name || "未填写"}{c.gender ? ` · ${c.gender}` : ""} · {c.phone || "未填写"}{c.idCard ? ` · 身份证 ${c.idCard}` : ""}{c.position ? ` · ${c.position}` : ""}{c.email ? ` · ${c.email}` : ""}{c.isPrimary ? " · 主要" : ""}</p>
                ))}
              </div>
              <div className="reg-ov-sec">
                <h4>资质与履历 · 银行账户（{banks.length}）</h4>
                {banks.length === 0 ? <p className="reg-ov-line">未填写</p> : banks.map((b, i) => (
                  <p key={i} className="reg-ov-line">{b.accountName} · {b.bankName}{b.bankBranch ? ` ${b.bankBranch}` : ""} · {b.accountNo}{b.isDefault ? " · 默认" : ""}</p>
                ))}
              </div>
              <div className="reg-ov-sec">
                <h4>资质与履历 · 资质/代理证书等材料（{quals.filter((q) => q.name.trim()).length}）</h4>
                <p className="reg-ov-line">法定代表人身份证（正/反）{legalIdFront && legalIdBack ? " · 均已上传" : legalIdFront || legalIdBack ? " · 缺一面" : " · 未上传"}</p>
                {quals.filter((q) => q.name.trim()).map((q, i) => (
                  <p key={i} className="reg-ov-line">{q.type} · {q.name}{q.fileUrl ? " · 已上传" : ""}{q.attachments.length ? ` · 附加 ${q.attachments.length} 份` : ""}</p>
                ))}
              </div>
              <div className="reg-ov-sec">
                <h4>资质与履历 · 主体业绩（{perfs.filter((p) => p.projectName.trim()).length}）</h4>
                {perfs.length === 0 ? <p className="reg-ov-line">未填写</p> : perfs.filter((p) => p.projectName.trim()).map((p, i) => (
                  <p key={i} className="reg-ov-line">{p.projectName}{p.clientName ? ` · ${p.clientName}` : ""}{p.contractAmount ? ` · ${p.contractAmount}` : ""} · 证明 {[p.contractFirstPage, p.contractTocPage, p.contractSignPage].filter(Boolean).length + p.extraProofs.length} 份 · 汇款/发票 {p.paymentProofs.length} 份</p>
                ))}
              </div>
              <div className="reg-ov-sec">
                <h4>企业信用</h4>
                <dl className="reg-ov-grid">
                  <div className="reg-ov-item"><dt>社保参保人数</dt><dd>{headcount || "未填写"}</dd></div>
                </dl>
                {[...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES].map((t) => (
                  <p key={t} className="reg-ov-line">{t}{creditUploads[t] ? " · 已上传" : " · 未上传"}</p>
                ))}
              </div>

              <div className="reg-notice">
                <Info size={18} strokeWidth={1.7} aria-hidden="true" />
                <span>提交注册后，系统将自动进入审核流程。审核通过后您将获得完整的使用权限。</span>
              </div>
              <RegisterAgreement value={agree} onChange={setAgree} />
            </div>
            {submissionError && <p className="reg-submit-error" role="alert">{submissionError}</p>}
      {/* 注册全流程文件窗口预览（2026-10-09）：本地 objectURL，图片/PDF 内嵌渲染 */}
      <FilePreviewModal target={filePreview} onClose={() => setFilePreview(null)} />
      {/* 资质材料软提醒（2026-12-10）：仅营业执照时提交前确认——仍要提交放行、去补充资质跳回资质步 */}
      <SpDialog
        open={qualReminderOpen}
        onClose={() => settleQualReminder(false)}
        title="资质材料提醒"
        icon={FileWarning}
        width={440}
        footer={(
          <>
            <SpButton variant="soft" onClick={() => settleQualReminder(true)}>仍要提交</SpButton>
            <SpButton variant="primary" onClick={() => { setStep(3); settleQualReminder(false); }}>去补充资质</SpButton>
          </>
        )}
      >
        <p className="text-sm leading-relaxed text-[var(--muted-foreground)]">资质材料目前仅有营业执照，资质不全将影响数据完整性与后续匹配。</p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--muted-foreground)]">建议在「资质与履历」中补充：资质证书、体系认证、代理证书、检验检测报告等材料。</p>
      </SpDialog>
    </RegistrationShell>
  );
}
