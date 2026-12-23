'use client';

/**
 * 变更 / 补遗三步弹窗（2026-11-11 spec §3；UI 对齐 cgzxui 弹窗规范）：
 *  ① 选类型（变更=改已发布信息并登记轮次；补遗=追加说明留档）
 *  ② 分组表单——阶段闸门（未到达组禁用）+ 必填变更理由
 *  ③ 保存=登记轮次；涉及开标时间 → needsAnnouncement（接变更公告发布）
 * 字段控件分型（cgzxui）：采购类别=原生 select（7 项）；归属项目=SearchSelect（项目清单实体名单）。
 * 服务端为权威闸（白名单/阶段/开标锁/理由），前端禁用仅作引导。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCcw, FilePlus2, X, Sparkles, Loader2, ScrollText, ChevronRight, PenLine } from 'lucide-react';
// format-acquire-time 导入已随「文件获取时间」字段退役移除（2026-11-20）
import { toast } from 'sonner';
import { registerChange, listChanges, type ProjectChangeRecord } from '@/lib/api/project-changes';
import { CHANGE_FIELD_GROUPS, stageReached } from '@/lib/change-fields';
import { formalChangeLine, formalChangeContent } from '@/lib/change-content';
import { listAnnouncements } from '@/lib/api/announcement';
import { SearchSelect, type SearchSelectOption } from '@/components/workbench/search-select';
import { fetchProjectAttributions, extractTenderFields, optimizeInitiationFields } from '@/lib/api/project-management';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { NeuSelect , DatetimeInput } from '@/components/workbench';
import { BID_DEADLINE_BEFORE_OPENING_MS } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';

type Step = 'type' | 'form' | 'records';

/** PMI 中文开标时间（YYYY年M月D日 HH:mm，+08 墙钟）→ datetime-local 输入值 */
export function cnToDatetimeLocal(cn: string | null | undefined): string {
  const m = (cn ?? '').match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/);
  if (!m) return '';
  const p = (x: string) => x.padStart(2, '0');
  return `${m[1]}-${p(m[2])}-${p(m[3])}T${p(m[4])}:${m[5]}`;
}

/** datetime-local / date 输入值 → ISO（按 +08 墙钟构造，与后端解析同口径；
 *  纯日期（YYYY-MM-DD）按北京零点） */
export function localInputToIso(v: string): string {
  return new Date(v.length === 10 ? `${v}T00:00+08:00` : `${v}:00+08:00`).toISOString();
}

/** ISO（UTC，API 返回值）→ datetime-local 输入值（北京墙上时间，localInputToIso 互逆；
 *  供立项日期等 DateTime 字段回填控件——后端 parseInitiationDateInput 对裸
 *  datetime-local 串按服务器时区解释（生产 UTC 容器偏 8h），故提交须走 localInputToIso） */
export function isoToDatetimeLocal(iso: string | Date | null | undefined): string {
  if (iso == null || iso === '') return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 16);
}

/** datetime-local − 毫秒 → datetime-local（本地墙上时钟恒等往返；递交截止=开标−10 分钟，
 *  与向导 msBeforeOpenTime 同口径——公告「调整后递交截止」随补遗/变更开标时间调整推导） */
export function datetimeLocalMinusMs(dtLocal: string, ms: number): string {
  if (!dtLocal) return '';
  const d = new Date(dtLocal);
  if (Number.isNaN(d.getTime())) return '';
  d.setTime(d.getTime() - ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 纯日期的 DateTime 列字段（date 控件、北京零点落库、留痕不带时分）：立项日期、合同签订时间 */
const DATE_ONLY_PMI_FIELDS = new Set(['initiationDate', 'contractSignDate']);

/** 变更正文展示值：开标时间「YYYY-MM-DD HH:mm」、立项日期/签订时间「YYYY-MM-DD」（ISO 先转北京墙上） */
function datetimeDisplay(f: string, v: string): string {
  // 公告字段（2026-12-07）：datetime-local → 中文墙上（变更内容成文口径，字符串直解不穿时区）
  if (f === 'announcementStart' || f === 'announcementEnd' || f === 'procurementTime') {
    const m = (v ?? '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
    if (!m) return v ?? '';
    return `${m[1]}年${parseInt(m[2], 10)}月${parseInt(m[3], 10)}日${m[4] ? ` ${m[4]}:${m[5]}` : ''}`;
  }
  if (f !== 'bidOpeningTime' && !DATE_ONLY_PMI_FIELDS.has(f)) return v;
  const local = v.endsWith('Z') || v.includes('+') ? isoToDatetimeLocal(v) : v;
  return f === 'bidOpeningTime' ? local.replace('T', ' ') : local.slice(0, 10);
}

/** 变更内容正式表述（2026-12-07 用户裁定）：已抽至 lib/change-content——与 03 卡下
 *  「采购/招标公告」变更区共用同句式；此处不再本地定义。 */

export function ChangeModal({
  isOpen,
  onClose,
  item,
  currentValues,
  currentStage,
  bidOpened,
  tenderDocOptions,
  onRegistered,
}: {
  isOpen: boolean;
  onClose: () => void;
  item: ProjectManagementItem;
  /** 现值源（与左栏同源）：item + extractedInfoOverride 非空键合并 */
  currentValues?: Record<string, string | number | null> | null;
  currentStage: string | null;
  /** 开标确认（BidProject 进入 OPENING 起）——标段分区闸：开标后标前锁死、标后解锁 */
  bidOpened: boolean;
  /** 「采购文件」阶段附件清单（2026-11-20 变更采购文件）：tenderDocument 字段单选源；
   *  isCurrent=当前正式盖章版（选它=无变化跳过）；uploadedAt=上传时间——仅晚于当前
   *  正式版上传的附件视为新版本可选（2026-11-23 用户裁定） */
  tenderDocOptions?: Array<{ id: string; fileName: string; objectKey: string; mimeType?: string | null; uploadedAt?: string; isCurrent?: boolean }>;
  onRegistered: (
    result: { needsAnnouncement: boolean; recordId: string; category: 'change_notice' | 'addendum'; round: number; reason: string; changeContent: string; publishStart?: string; publishEnd?: string; patchExtra?: Record<string, string> },
    publish: boolean,
    /** 发布优先模式（2026-11-12 裁定）：尚未登记——公告发布成功后由面板补登记 */
    pending?: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> },
  ) => void;
}) {
  const [step, setStep] = useState<Step>('type');
  const [type, setType] = useState<'CHANGE' | 'ADDENDUM'>('CHANGE');
  const [values, setValues] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [projectOptions, setProjectOptions] = useState<SearchSelectOption[]>([]);
  const [aiBusy, setAiBusy] = useState<string | null>(null);
  // 记录视图（2026-11-12：并入本窗口第三步）
  const [records, setRecords] = useState<ProjectChangeRecord[] | null>(null);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // 登记前选择（2026-11-12 用户裁定）：是否先发布公告——发布优先模式未登记数据，
  // 公告发布成功才由面板补登记；取消发布=放弃本次修改
  const [awaitChoice, setAwaitChoice] = useState<{ type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> } | null>(null);
  // 发布配置（2026-11-12 借鉴公告向导发布步）：正文/公示期限——随向导注入预填
  const [pubStart, setPubStart] = useState('');
  const [pubEnd, setPubEnd] = useState('');
  const [pubContent, setPubContent] = useState('');
  // 公告字段取值源（2026-12-07 公告字段并入本弹窗）：已发布采购公告 metadata +
  // 变更流水按最新轮覆盖（最新生效值）。undefined=加载中；null=未发布公告（不显示公告组）
  const [annMeta, setAnnMeta] = useState<Record<string, unknown> | null | undefined>(undefined);
  const [annChanges, setAnnChanges] = useState<ProjectChangeRecord[]>([]);
  // 原文预填（2026-12-07 用户裁定，先公告组后推全组）：输入框直接带现值、在原文基础上改——
  // 修改后文字标红、未修改保持黑色。仅首次载入预填（不清用户已改内容）；弹窗重开重置。
  // 公告组须等公告载入（annMeta 非 undefined）一并预填；未发布公告（null）只预填项目字段
  const prefillRef = useRef(false);
  useEffect(() => { if (!isOpen) prefillRef.current = false; }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 弹窗打开按项目拉公告与变更流水（异步载入）；置空防换项目残留
    setAnnMeta(undefined);
    Promise.all([
      listAnnouncements({ type: 'BID_NOTICE', status: 'PUBLISHED', pageSize: 100 })
        .then(res => {
          const list = (res.items ?? []) as Array<{ relatedProjectCode?: string; publishDate?: string; metadata?: Record<string, unknown> }>;
          const src = list
            .filter(x => item.projectCode && x.relatedProjectCode === item.projectCode)
            .sort((x, y) => new Date(y.publishDate ?? 0).getTime() - new Date(x.publishDate ?? 0).getTime())[0];
          return src ? (src.metadata ?? {}) : null;
        })
        .catch(() => null as Record<string, unknown> | null),
      listChanges(item.id).catch(() => [] as ProjectChangeRecord[]),
    ])
      .then(([meta, changes]) => { if (alive) { setAnnMeta(meta); setAnnChanges(changes); } });
    return () => { alive = false; };
  }, [isOpen, item.id, item.projectCode]);

  // 归属项目候选：归属项目库（ProjectAttribution，公司隔离）——与新建弹窗/详情面板同源，
  // 选中写归属项目名称。2026-11-24 修正：原实现在办项目清单当候选，普通采购项目
  // （如「便携式全液压岩心钻机（800型）采购」）混入归属选项，且写入 projectCode 与
  // 详情面板按名称编辑的口径不一致
  useEffect(() => {
    if (!isOpen) return;
    fetchProjectAttributions()
      .then(list => setProjectOptions(
        list.map(a => ({ value: a.name, label: a.name, meta: a.contractNumber ?? undefined })),
      ))
      .catch(() => setProjectOptions([]));
  }, [isOpen]);

  const pm = { ...(item as unknown as Record<string, string | number | null>), ...(currentValues ?? {}) };
  /** 公告字段现值（2026-12-07）：最新生效值=已发布公告 metadata 按最新变更轮覆盖 */
  const annCurrentOf = (f: string): string => {
    for (const r of annChanges) { // listChanges 按 round 倒序
      const hit = (r.changeset ?? []).find((c: { field: string }) => c.field === f);
      if (hit) return String((hit as { to?: string }).to ?? '');
    }
    const meta = annMeta ?? {};
    // 采购时间（2026-12-07 用户裁定「没有正确引入」）：招标类公告表单无该键（直接采购专用），
    // 空值回落公告开标时间（openTime 同为 datetime-local），再回落项目开标时间——采购时刻与
    // 开标时刻同源；后端 ANN 分支 from 同口径
    if (f === 'procurementTime' && (meta[f] == null || String(meta[f]) === '')) {
      const open = meta.openTime ? String(meta.openTime) : cnToDatetimeLocal(pm.bidOpeningTime as string);
      if (open) return open;
    }
    const v = meta[f];
    return v == null ? '' : String(v);
  };
  const currentOf = (f: string): string => {
    if (f === 'bidOpeningTime') return cnToDatetimeLocal(pm.bidOpeningTime as string);
    // 立项日期 / 合同签订时间=DateTime 列（API 返 ISO UTC）→ 北京墙上日期（纯日期控件，不带时分）
    if (DATE_ONLY_PMI_FIELDS.has(f)) return isoToDatetimeLocal(pm[f] as string).slice(0, 10);
    // 公告字段组（target=ANN）——值源=已发布公告，不走 PMI
    if (CHANGE_FIELD_GROUPS.find(g => g.key === 'announcement')?.fields.some(x => x.field === f)) {
      return annCurrentOf(f);
    }
    const v = pm[f];
    return v == null ? '' : String(v);
  };

  // 原文预填（2026-12-07 用户裁定推广全组）：现值填进空输入框（不清用户已改内容），
  // 在原文基础上编辑；提交链不变——与现值相同的预填在 submit 按同值跳过，仍只提交
  // 真正改过的字段。tenderDocument 不预填（「替换为」选择器语义：留空=不替换）
  useEffect(() => {
    if (!isOpen || annMeta === undefined || prefillRef.current) return;
    prefillRef.current = true;
    setValues(prev => {
      const next = { ...prev };
      for (const g of CHANGE_FIELD_GROUPS) {
        for (const f of g.fields) {
          if (f.field === 'tenderDocument') continue;
          if ((next[f.field] ?? '') === '') next[f.field] = currentOf(f.field);
        }
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, annMeta, annChanges]);

  // 标段分区（2026-11-12 用户裁定）：标前开标确认后锁死（组内阶段闸仍适用）；
  // 标后开标确认前锁死、确认后解锁（不再看阶段指针）
  // announcement 组（2026-12-07 用户裁定改）：公告字段并入本弹窗编辑——仅在已发布
  // 采购公告后出现（未发布无公告内容可改；加载中不显示防闪锁）
  const groups = useMemo(
    () => CHANGE_FIELD_GROUPS.filter(g => g.key !== 'announcement' || annMeta != null).map(g => {
      if (g.zone === 'post') {
        return { ...g, unlocked: bidOpened, lockText: '开标确认前，不能编辑标后' };
      }
      const stageOk = stageReached(currentStage, g.stageKey);
      return {
        ...g,
        unlocked: stageOk && !bidOpened,
        lockText: bidOpened ? '开标后不可修改标前数据' : `未进入 ${g.stageLabel} 阶段，不可变更`,
      };
    }),
    [currentStage, bidOpened, annMeta],
  );
  const changedCount = groups.reduce(
    (n, g) => n + g.fields.filter(f => (values[f.field] ?? '') !== '' && values[f.field] !== currentOf(f.field)).length,
    0,
  );

  // AI 提取可能转后台、晚几分钟才回来（2026-11-25）。结果只属于发起它的那一次打开：关弹窗或换项目时
  // 作废。aiBusy 的收尾照常——弹窗关着时状态留着，不收会让重开后的按钮一直转
  const aiSeqRef = useRef(0);
  useEffect(() => {
    if (!isOpen) return;
    return () => { aiSeqRef.current += 1; };
  }, [isOpen, item.id]);
  // 表单当前值的实时镜像：提取结果回来时据此判断字段这期间有没有被改过
  const valuesRef = useRef(values);
  useEffect(() => { valuesRef.current = values; }, [values]);
  /** 提取值只填没动过的字段：当前值与请求发出时不同（用户已自己填了）就不写，也不提示「已提取」 */
  const applyAiValue = (field: string, valueAtRequest: string, v: string) => {
    setValues(prev => ((prev[field] ?? '') === valueAtRequest ? { ...prev, [field]: v } : prev));
    if ((valuesRef.current[field] ?? '') === valueAtRequest) toast.success('已提取，请核对后登记');
  };

  /** AI 预填（不落库）：提取值进表单由用户核对，登记时统一留痕 */
  const runAiAssist = async (field: string, source: 'tender-overview' | 'initiation') => {
    const seq = aiSeqRef.current;
    const valueAtRequest = values[field] ?? '';
    setAiBusy(field);
    try {
      if (source === 'tender-overview') {
        const r = await extractTenderFields(item.id, field, 150_000, true);
        if (seq !== aiSeqRef.current) return; // 弹窗已关或已换项目：结果不写、不提示
        let v = r?.[field];
        if (v && field === 'bidOpeningTime') v = cnToDatetimeLocal(v); // 提取值为中文格式 → 控件值
        if (v) applyAiValue(field, valueAtRequest, v);
        else toast.warning('AI 未能从采购文件中提取到该字段内容');
      } else {
        const r = await optimizeInitiationFields(item.id);
        if (seq !== aiSeqRef.current) return; // 弹窗已关或已换项目：结果不写、不提示
        const v = (r as Record<string, string>)?.[field]?.trim();
        if (v) applyAiValue(field, valueAtRequest, v);
        else toast.warning('AI 未能从采购需求/立项文件中提炼出相关内容');
      }
    } catch (e) {
      if (seq !== aiSeqRef.current) return; // 已作废：不提示
      toast.error(userFacingMessage(e, 'AI 提取失败'));
    } finally {
      setAiBusy(null);
    }
  };

  useEffect(() => {
    if (isOpen && step === 'records') {
      // 每次进入强制刷新（2026-11-12 审计修复）：登记新轮次后旧缓存不再复显
      setRecordsLoading(true);
      listChanges(item.id)
        .then(setRecords)
        .catch(() => setRecords([]))
        .finally(() => setRecordsLoading(false));
    }
  }, [isOpen, step, item.id]);

  if (!isOpen) return null;

  const submit = async () => {
    const trimmedReason = reason.trim();
    if (!trimmedReason) { toast.error('请填写变更理由'); return; }
    // 补遗开标时间调整（2026-12-08 用户裁定）：补遗常用于延后开标为供应商预留充足时间
    const openingLocal = (values.bidOpeningTime ?? '').trim();
    const openingTouched = type === 'ADDENDUM' && !!openingLocal && openingLocal !== currentOf('bidOpeningTime');
    if (type === 'CHANGE' && changedCount === 0) { toast.error('请至少修改一个字段'); return; }
    if (type === 'ADDENDUM' && !(values.changeContent ?? '').trim() && !openingTouched) {
      toast.error('请填写补遗内容或调整开标时间');
      return;
    }
    const fields: Record<string, string> = {};
    if (openingTouched) {
      // 与变更同口径：+08 墙钟转 ISO（后端按北京墙上时间解析入 PMI 中文格式）
      fields.bidOpeningTime = localInputToIso(openingLocal);
    }
    if (type === 'CHANGE') {
      for (const g of groups) {
        if (!g.unlocked) continue;
        for (const f of g.fields) {
          const v = values[f.field] ?? '';
          if (v === '' || v === currentOf(f.field)) continue;
          // DateTime 链字段（开标时间 / 立项日期 / 签订时间）统一 +08 墙钟转 ISO——后端对裸 datetime-local 串按服务器时区解释
          if (f.field === 'bidOpeningTime' || DATE_ONLY_PMI_FIELDS.has(f.field)) { fields[f.field] = localInputToIso(v); continue; }
          fields[f.field] = v;
        }
      }
    }
    // 补遗必须发公告（2026-11-12 用户裁定）：跳过选择步，直接进入公告发布（发布优先）；
    // 取消发布 = 放弃补遗（无登记留档的单独路径）
    if (type === 'ADDENDUM') {
      await doPublishFirst({ type, reason: trimmedReason, fields });
      return;
    }
    setAwaitChoice({ type, reason: trimmedReason, fields });
  };

  /** 直接登记（暂不发布路径） */
  const doRegister = async (payload: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> }) => {
    setSaving(true);
    try {
      const r = await registerChange(item.id, payload);
      toast.success(`已登记第 ${r.record.round} 轮${payload.type === 'CHANGE' ? '变更' : '补遗'}`);
      const cs = (r.record.changeset ?? []) as Array<{ label: string; from: string; to: string }>;
      const changeContent = cs.length > 0
        ? formalChangeContent(cs.map(c => formalChangeLine(c.label, c.from, c.to)))
        : (values.changeContent ?? payload.reason);
      // 变更采购文件（2026-11-20）：登记路径同样带文件引用键（后续发布公告时向导可直取）
      const tenderAttReg = (tenderDocOptions ?? []).find(o => o.id === payload.fields.tenderDocument);
      const patchExtraReg: Record<string, string> = tenderAttReg ? {
        selectedTenderObjectKey: tenderAttReg.objectKey,
        selectedTenderFileName: tenderAttReg.fileName,
        selectedTenderMimeType: tenderAttReg.mimeType ?? '',
        tenderDocumentAttachmentId: tenderAttReg.id,
      } : {};
      onRegistered({
        needsAnnouncement: r.needsAnnouncement,
        recordId: r.record.id,
        category: payload.type === 'CHANGE' ? 'change_notice' : 'addendum',
        round: r.record.round,
        reason: payload.reason,
        changeContent,
        patchExtra: patchExtraReg,
      }, false);
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '登记失败'));
    } finally {
      setSaving(false);
    }
  };

  /** 发布优先（2026-11-12 裁定）：不预登记——公告编辑与发布配置在向导完成，
   *  发布成功后由面板补登记；取消发布 = 放弃本次修改 */
  const doPublishFirst = async (payload: { type: 'CHANGE' | 'ADDENDUM'; reason: string; fields: Record<string, string> }) => {
    setSaving(true);
    try {
      const recs = await listChanges(item.id).catch(() => []);
      const nextRound = (recs[0]?.round ?? 0) + 1;
      const explainText = (values.changeContent ?? '').trim();
      // 开标时间调整成文行（2026-12-08 补遗/变更共用）：供应商最关心的变更置顶，补遗说明随后
      const openingLine = payload.fields.bidOpeningTime
        ? formalChangeLine('开标时间', datetimeDisplay('bidOpeningTime', currentOf('bidOpeningTime')), datetimeDisplay('bidOpeningTime', payload.fields.bidOpeningTime))
        : '';
      let changeContent: string;
      if (payload.type === 'ADDENDUM') {
        changeContent = [openingLine, explainText || payload.reason].filter(Boolean).join('\n');
      } else {
        const cs = Object.entries(payload.fields);
        changeContent = cs.length > 0
          ? formalChangeContent(cs.map(([f]) => {
              const def = CHANGE_FIELD_GROUPS.flatMap(g => g.fields).find(x => x.field === f);
              return formalChangeLine(def?.label ?? f, datetimeDisplay(f, currentOf(f)), datetimeDisplay(f, payload.fields[f]));
            }))
          : (values.changeContent ?? payload.reason);
      }
      // 开标时间调整注入向导（2026-12-08 用户裁定「多位一体」）：draft.bidOpeningTime=新值
      // ——公告全文推导/递交截止/预览关键时间均以新值为准（发布优先模式下 PMI 仍旧值，
      // 补丁值须在向导胜出）；补遗公告 metadata 落 newOpenTime/newDeadline（三门户补遗详情
      // 「调整后开标时间/调整后递交截止」行消费，公开投影白名单已含）
      const openingLocalIso = payload.fields.bidOpeningTime ? isoToDatetimeLocal(payload.fields.bidOpeningTime) : '';
      const openingPatch: Record<string, string> | null = openingLocalIso ? {
        bidOpeningTime: openingLocalIso,
        openTimeChanged: '1',
        newOpenTime: openingLocalIso,
        newDeadline: datetimeLocalMinusMs(openingLocalIso, BID_DEADLINE_BEFORE_OPENING_MS),
      } : null;
      // 补遗：公告表单值（正文/公示期/监督块/落款）随 patch 注入向导
      // 补遗只预填内容（2026-11-12 裁定）：名称/公示期/监督块/落款在公告发布页面填入
      const patchExtra: Record<string, string> = payload.type === 'ADDENDUM' ? {
        changeContent,
        ...(openingPatch ?? {}),
      } : { ...(openingPatch ?? {}) };
      // 变更采购文件（2026-11-20）：新文件引用键随 patch 注入公告向导（changeTender 消费）
      const tenderAtt = (tenderDocOptions ?? []).find(o => o.id === payload.fields.tenderDocument);
      if (payload.type === 'CHANGE' && tenderAtt) {
        patchExtra.selectedTenderObjectKey = tenderAtt.objectKey;
        patchExtra.selectedTenderFileName = tenderAtt.fileName;
        patchExtra.selectedTenderMimeType = tenderAtt.mimeType ?? '';
        patchExtra.tenderDocumentAttachmentId = tenderAtt.id;
      }
      onRegistered({
        // 开标时间与采购文件变更必须发公告（2026-11-20：tenderDocument 同入强制集）；
        // 公告字段（2026-12-07 铁律）改了必发——公告区内容变了即强制
        needsAnnouncement: 'bidOpeningTime' in payload.fields
          || 'tenderDocument' in payload.fields
          || Object.keys(payload.fields).some(k => CHANGE_FIELD_GROUPS.find(g => g.key === 'announcement')?.fields.some(x => x.field === k)),
        recordId: '',
        category: payload.type === 'CHANGE' ? 'change_notice' : 'addendum',
        round: nextRound,
        reason: payload.reason,
        changeContent,
        patchExtra,
      }, true, payload);
      onClose();
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[540] flex items-center justify-center">
      <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative flex max-h-[86vh] w-full max-w-[min(680px,92vw)] flex-col overflow-hidden wb-modal-shell"
        role="dialog"
      >
        {/* 标题 — A 版图标井头部（2026-11-16 全系统推广） */}
        <div className="flex shrink-0 items-start justify-between gap-4 px-6 pb-4 pt-6">
          <div className="flex min-w-0 items-start gap-3">
            <span className="neu-icon-well mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-[var(--accent)]">
              {type === 'CHANGE' ? <RefreshCcw size={14} /> : <FilePlus2 size={14} />}
            </span>
            <h2 className="text-lg font-bold tracking-[-0.02em] text-[var(--foreground)]">
              {step === 'type' ? '变更 / 补遗' : step === 'records' ? '变更 / 补遗记录' : type === 'CHANGE' ? '变更 · 修改信息' : '补遗 · 说明'}
            </h2>
          </div>
          <button type="button" onClick={onClose} className="neu-btn-xs"><X size={15} /></button>
        </div>

        <div className="mx-6 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-4">
          {step === 'type' && (
            <div className="mt-8 space-y-3">
              <button type="button" onClick={() => { setType('CHANGE'); setStep('form'); }} className="neu-card block w-full p-4 text-left">
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--foreground)]"><RefreshCcw size={15} className="text-[var(--warning)]" />变更</div>
                <p className="mt-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                  修改项目信息或已发布公告的内容，写明变更理由留档；改了公告内容的须发布变更公告。
                </p>
              </button>
              <button type="button" onClick={() => { setType('ADDENDUM'); setStep('form'); }} className="neu-card block w-full p-4 text-left">
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--foreground)]"><FilePlus2 size={15} className="text-[var(--accent)]" />补遗</div>
                <p className="mt-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                  不动原公告，另发一份补充说明；需要对外发布的登记后直接发布。
                </p>
              </button>
              <button type="button" onClick={() => setStep('records')} className="neu-card block w-full p-4 text-left">
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--foreground)]"><ScrollText size={15} className="text-[var(--muted-foreground)]" />变更 / 补遗记录</div>
                <p className="mt-1.5 text-xs leading-5 text-[var(--muted-foreground)]">查看本项目历次变更与补遗的轮次、理由与内容对照。</p>
              </button>
            </div>
          )}

          {step === 'records' && (
            <div className="mt-4 space-y-2">
              {recordsLoading && <p className="py-8 text-center text-sm text-[var(--muted-foreground)]">正在加载…</p>}
              {!recordsLoading && records && records.length === 0 && (
                <p className="py-10 text-center text-sm text-[var(--muted-foreground)]">本项目尚无变更 / 补遗记录</p>
              )}
              {!recordsLoading && records && records.length > 0 && records.map((r) => {
                const summary = r.changeset?.[0]
                  ? `${r.changeset[0].label}：${r.changeset[0].from} → ${r.changeset[0].to}${r.changeset.length > 1 ? ` 等 ${r.changeset.length} 项` : ''}`
                  : '补遗登记';
                const open = expandedId === r.id;
                return (
                  <div key={r.id} className="rounded-[12px] bg-[var(--surface)]">
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 px-4 py-3 text-left"
                      onClick={() => setExpandedId(open ? null : r.id)}
                    >
                      <span
                        className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-[7px] px-1.5 text-[11px] font-extrabold"
                        style={{
                          background: r.type === 'CHANGE' ? 'color-mix(in oklch, var(--warning) 16%, transparent)' : 'color-mix(in oklch, var(--accent) 14%, transparent)',
                          color: r.type === 'CHANGE' ? 'var(--warning)' : 'var(--accent)',
                        }}
                      >
                        {r.round}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-semibold text-[var(--foreground)]">
                          {r.type === 'CHANGE' ? '变更' : '补遗'} · {summary}
                        </span>
                        <span className="mt-0.5 block text-[11px] text-[var(--muted-foreground)]">
                          理由：{r.reason} · {r.operatorName} · {new Date(r.createdAt).toLocaleString('zh-CN', { hour12: false })}
                        </span>
                      </span>
                      {r.needsAnnouncement && !r.announcementId && (
                        <span className="shrink-0 rounded-[6px] bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--warning)]">
                          公告待发
                        </span>
                      )}
                      <ChevronRight size={15} className={`shrink-0 text-[var(--muted-foreground)] transition-transform ${open ? 'rotate-90' : ''}`} />
                    </button>
                    {open && r.changeset?.length > 0 && (
                      <div className="px-4 pb-3">
                        <table className="w-full text-[12px]">
                          <thead>
                            <tr className="text-left text-[10px] font-bold uppercase tracking-wide text-[var(--muted-foreground)]">
                              <th className="py-1 pr-2 font-bold">字段</th>
                              <th className="py-1 pr-2 font-bold">原值</th>
                              <th className="py-1 font-bold">新值</th>
                            </tr>
                          </thead>
                          <tbody>
                            {r.changeset.map((c) => (
                              <tr key={c.field} className="text-[var(--foreground)]">
                                <td className="border-t border-[var(--border)]/60 py-1.5 pr-2 font-semibold">{c.label}</td>
                                <td className="border-t border-[var(--border)]/60 py-1.5 pr-2 text-[var(--muted-foreground)]">{c.from || '（空）'}</td>
                                <td className="border-t border-[var(--border)]/60 py-1.5 font-semibold text-[var(--accent-strong)]">{c.to || '（空）'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {step === 'form' && (
            <div className="space-y-4">
              {type === 'CHANGE' && groups.map((g, gi) => (
                <div key={g.key} className="space-y-3">
                  {gi > 0 && <hr className="wb-section-rule" />}
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-[var(--foreground)]">{g.label}</span>
                    {!g.unlocked && (
                      <span className="text-[11px] font-medium text-[var(--danger)]">{g.lockText}</span>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {g.fields.map(f => (
                      // 勿把按钮放进 label：label 点击会转发给内部第一个可交互元素，
                      // AI 按钮会被字段区远处点击误触（2026-11-12 实录）——按钮只随自身命中
                      <div key={f.field} className={`flex flex-col gap-1${f.fullRow ? ' col-span-2' : ''}`}>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">
                            {f.label}
                            {g.unlocked && (values[f.field] ?? '') !== '' && (values[f.field] ?? '') !== currentOf(f.field) && <span className="ml-1 font-bold normal-case text-[var(--danger)]">已修改</span>}
                          </span>
                          {f.aiAssist && g.unlocked && (
                            <button
                              type="button"
                              className="neu-btn-xs !h-[22px] !px-2 !text-[10px] !font-semibold"
                              disabled={aiBusy != null}
                              onClick={() => void runAiAssist(f.field, f.aiAssist!)}
                            >
                              {aiBusy === f.field ? <Loader2 size={10} className="animate-spin" /> : <Sparkles size={10} />}
                              {f.field === 'bidOpeningTime' ? 'AI 提取' : 'AI 提取并优化'}
                            </button>
                          )}
                        </div>
                        {f.multiline ? (
                          <textarea
                            className="neu-input min-h-[110px] text-sm"
                            disabled={!g.unlocked}
                            placeholder={currentOf(f.field) || '（空）'}
                            value={values[f.field] ?? ''}
                            onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))}
                            /* 原文预填（2026-12-07 用户裁定，全组）：改后文字标红、未改保持黑 */
                            style={(values[f.field] ?? '') !== '' && values[f.field] !== currentOf(f.field)
                              ? { color: 'var(--danger)' }
                              : undefined}
                          />
                        /* 变更采购文件（2026-11-20；2026-11-23 排版简化 + 新版本判定）：
                           当前正式版独立一行，下接「替换为」单选——仅列晚于当前正式版上传的
                           附件（上传时间即新版本判据，2026-11-23 用户裁定） */
                        ) : f.widget === 'tender-doc' ? (
                          (() => {
                            const current = (tenderDocOptions ?? []).find(o => o.isCurrent);
                            // 新版本 = 上传时间晚于当前正式版；当前版缺时间戳（旧数据）则不设限
                            const newer = (tenderDocOptions ?? []).filter(o =>
                              !o.isCurrent && (!current?.uploadedAt || !o.uploadedAt || o.uploadedAt > current.uploadedAt),
                            );
                            if (!newer.length) {
                              return (
                                <div className="rounded-[10px] bg-[color-mix(in_oklch,var(--muted-foreground)_6%,transparent)] px-3 py-2.5 text-xs leading-relaxed text-[color:var(--muted-foreground)]">
                                  {current
                                    ? '暂无晚于当前正式版上传的新版本附件——请先在采购文件步骤上传新版本'
                                    : '「采购文件」阶段暂无附件——请先在采购文件步骤上传'}
                                </div>
                              );
                            }
                            return (
                              <div className="space-y-1.5">
                                {current && (
                                  <div className="flex min-w-0 items-center gap-1.5 text-xs" title={current.fileName}>
                                    <span className="shrink-0 text-[color:var(--muted-foreground)]">当前正式版</span>
                                    <span className="min-w-0 truncate font-medium text-[color:var(--foreground)]">{current.fileName}</span>
                                  </div>
                                )}
                                <div className="flex items-center gap-1.5">
                                  <span className="shrink-0 text-xs text-[color:var(--muted-foreground)]">替换为</span>
                                  <NeuSelect
                                    className="min-w-0 flex-1"
                                    disabled={!g.unlocked}
                                    value={values[f.field] ?? ''}
                                    onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))}
                                  >
                                    <option value="">不替换</option>
                                    {newer.map(o => (
                                      <option key={o.id} value={o.id}>{o.fileName}</option>
                                    ))}
                                  </NeuSelect>
                                </div>
                              </div>
                            );
                          })()
                        ) : f.widget === 'search-select' ? (
                          <SearchSelect
                            options={projectOptions}
                            value={values[f.field] ?? currentOf(f.field)}
                            onPick={opt => setValues(v => ({ ...v, [f.field]: opt.value }))}
                            placeholder="选择归属项目（可搜索）"
                            allowCustom
                            disabled={!g.unlocked}
                          />
                        ) : f.options ? (
                          /* 采购类别下拉（2026-11-24 用户裁定 UI 统一）：与「归属项目」同款
                             SearchSelect 瓷片下拉（7 项 ≤8 自动省搜索行），不再用原生 select */
                          <SearchSelect
                            options={(f.options.includes(currentOf(f.field)) ? f.options : [currentOf(f.field), ...f.options])
                              .filter(Boolean)
                              .map(opt => ({ value: opt, label: opt }))}
                            value={values[f.field] ?? currentOf(f.field)}
                            onPick={opt => setValues(v => ({ ...v, [f.field]: opt.value }))}
                            placeholder="请选择采购类别"
                            disabled={!g.unlocked}
                          />
                        ) : f.kind === 'datetime' ? (
                          <DatetimeInput
                            className="workbench-input"
                            disabled={!g.unlocked}
                            value={values[f.field] ?? currentOf(f.field)}
                            onChange={v => setValues(vs => ({ ...vs, [f.field]: v }))}
                          />
                        ) : f.kind === 'date' ? (
                          <input
                            type="date"
                            className="workbench-input"
                            disabled={!g.unlocked}
                            value={values[f.field] ?? currentOf(f.field)}
                            onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))}
                          />
                        ) : (
                          <input
                            type={f.kind === 'number' ? 'number' : 'text'}
                            className="workbench-input"
                            disabled={!g.unlocked}
                            placeholder={currentOf(f.field) || '（空）'}
                            value={values[f.field] ?? ''}
                            onChange={e => setValues(v => ({ ...v, [f.field]: e.target.value }))}
                            /* 原文预填（2026-12-07 用户裁定，全组）：改后文字标红、未改保持黑 */
                            style={(values[f.field] ?? '') !== '' && values[f.field] !== currentOf(f.field)
                              ? { color: 'var(--danger)' }
                              : undefined}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {type === 'ADDENDUM' && (
                <div className="space-y-3">
                  <p className="rounded-[12px] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-4 py-3 text-xs leading-5 text-[var(--muted-foreground)]">
                    补遗登记：填写补充说明与理由留档；名称、公示期、监督块等在公告发布页面填入。
                  </p>
                  {/* 开标时间调整（2026-12-08 用户裁定）：补遗常意味着变更开标时间为供应商
                      预留充足时间——开标时间多位一体，调整后随补遗登记联动投标项目、
                      投递截止与公告全文，不需另行多处修改 */}
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">开标时间调整</span>
                      <span className="text-[11px] text-[var(--muted-foreground)]">
                        现值 {currentOf('bidOpeningTime') || '未设定'}，留空为不调整
                      </span>
                    </div>
                    {stageReached(currentStage, 'TENDER_DOCUMENT') && !bidOpened ? (
                      <>
                        <DatetimeInput
                          className="workbench-input"
                          value={values.bidOpeningTime ?? ''}
                          onChange={v => setValues(vs => ({ ...vs, bidOpeningTime: v }))}
                        />
                        {(values.bidOpeningTime ?? '').trim() && (values.bidOpeningTime ?? '').trim() !== currentOf('bidOpeningTime') && (
                          <p className="text-[11px] leading-5 text-[var(--muted-foreground)]">
                            投递截止随新开标时间联动为其前 10 分钟（
                            {datetimeLocalMinusMs((values.bidOpeningTime ?? '').trim(), BID_DEADLINE_BEFORE_OPENING_MS).replace('T', ' ')}），随补遗公告发布一并生效。
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="rounded-[10px] bg-[color-mix(in_oklch,var(--muted-foreground)_6%,transparent)] px-3 py-2 text-[11px] leading-5 text-[var(--muted-foreground)]">
                        {bidOpened ? '开标已确认，开标时间不可调整。' : '进入「采购文件」阶段后可在此调整开标时间。'}
                      </p>
                    )}
                  </div>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">补遗内容</span>
                    <textarea className="neu-input min-h-[130px] text-sm" value={values.changeContent ?? ''} onChange={e => setValues(v => ({ ...v, changeContent: e.target.value }))} placeholder="补充说明正文（随公告发布）" />
                  </label>
                </div>
              )}

              {/* 变更理由（2026-11-12 用户裁定：凸显设计——警示色内凹面板+图标井，与常规字段区分） */}
              <div className="flex flex-col gap-2 rounded-[14px] bg-[color-mix(in_oklch,var(--warning)_7%,transparent)] p-3.5 shadow-[inset_1px_2px_5px_oklch(0.55_0.03_258_/_0.1),inset_-1px_-1px_3px_oklch(1_0_0_/_0.6)]">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] bg-[color-mix(in_oklch,var(--warning)_16%,transparent)] text-[var(--warning)] shadow-[inset_0_1px_0_oklch(1_0_0_/_0.55)]">
                    <PenLine size={12} />
                  </span>
                  <span className="text-xs font-bold tracking-[0.04em] text-[color:var(--foreground)]">变更理由</span>
                  <span className="rounded-full bg-[color-mix(in_oklch,var(--warning)_16%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--warning)]">必填 · 随轮次留档</span>
                </div>
                <textarea
                  className="neu-input min-h-[96px] text-sm"
                  maxLength={200}
                  placeholder="如：需求方要求调整供货范围"
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        {awaitChoice && (
          <>
            <hr className="wb-section-rule" />
            <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-3.5">
              <button type="button" className="neu-btn-soft" onClick={() => setAwaitChoice(null)}>
                返回修改
              </button>
              <div className="neu-btn-group">
                <button type="button" className="neu-btn-soft" disabled={saving} onClick={() => void doRegister(awaitChoice)}>
                  暂不发布，直接登记
                </button>
                <button
                  type="button"
                  className="neu-btn-primary !h-[38px]"
                  disabled={saving}
                  onClick={() => void doPublishFirst(awaitChoice)}
                >
                  发布公告
                </button>
              </div>
            </div>
          </>
        )}

        {step === 'records' && (
          <>
            <hr className="wb-section-rule" />
            <div className="flex shrink-0 items-center justify-end px-6 py-3.5">
              <button type="button" className="neu-btn-soft" onClick={() => setStep('type')}>返回</button>
            </div>
          </>
        )}

        {step === 'form' && !awaitChoice && (
          <>
            <hr className="wb-section-rule" />
            <div className="flex shrink-0 items-center justify-between gap-3 px-6 py-3.5">
              {type === 'CHANGE' ? (
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold ${
                    changedCount > 0
                      ? 'bg-[color-mix(in_oklch,var(--danger)_12%,transparent)] text-[var(--danger)]'
                      : 'bg-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)] text-[var(--muted-foreground)]'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${changedCount > 0 ? 'bg-[var(--danger)]' : 'bg-[var(--muted-foreground)]'}`} />
                  已修改 {changedCount} 个字段
                </span>
              ) : (
                <span />
              )}
              <div className="neu-btn-group">
                <button type="button" className="neu-btn-soft" onClick={() => setStep('type')}>上一步</button>
                <button
                  type="button"
                  className="neu-btn-primary !h-[38px]"
                  disabled={saving || (type === 'CHANGE' && changedCount === 0)}
                  title={type === 'CHANGE' && changedCount === 0 ? '请先修改至少一个字段' : undefined}
                  onClick={() => void submit()}
                >
                  {saving ? '登记中…' : '登记并留档'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
