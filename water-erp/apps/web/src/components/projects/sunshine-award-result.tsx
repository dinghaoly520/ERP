'use client';

/**
 * 阳光采购平台中标结果（SCM0005）——中标通知书区块的三件套（2026-12-07）
 *
 * 中标结果与公告不同：定标事实由系统解析（标段 / 中标人 / 中标金额 / 统一社会信用代码，只读核对），
 * 经办只补「结果公示内容 / 发布人 / 是否对外发布公示」。公告发布向导的阳光配置弹窗
 *（sunshine-platform-dialog）面向公告类目、字段三十余项，本处按弹窗规范 A 版另起一份小弹窗。
 * 报文与公告推送同构：先推招标基础信息（SCM0001，取本项目最近一次同步发布时确认过的值，标段阶段落
 * 「招标完成」）再推中标结果（SCM0005）——平台侧阶段靠基础信息推进，只推结果标段会停在「公示已发布」。
 *   - SunshineAwardResultSyncRow：发出前的「同步中标结果」勾选行（与向导 SunshineSyncRow 同款）
 *   - SunshineAwardResultDialog：配置弹窗（保存 = 只存配置、随通知书发出；推送 = 存并立即推送）
 *   - SunshineAwardResultStatusLine：通知书已发出后的推送结果行 + 推送 / 重新推送入口
 */

import { useId, useMemo, useState, type ReactNode } from 'react';
import { Building2, CloudUpload, FileText, Trophy, type LucideIcon } from 'lucide-react';
import { Modal } from '@/components/workbench';
import type {
  SunshineAwardResultConfig,
  SunshineAwardResultRecord,
  SunshineAwardResultStatus,
  SunshineBaseInfo,
} from '@/lib/api/bid';
import { PROCTYPE_OPTIONS } from './sunshine-platform-dialog';
import {
  SUNSHINE_RESULT_CONTENT_MAX,
  defaultSunshineResultConfig,
  describeSunshineResultRecord,
  validateSunshineResultConfig,
} from '@/lib/sunshine-award-result';

/* ── 发出前：同步勾选行 ── */

export function SunshineAwardResultSyncRow({
  id,
  sunshineOn,
  configured,
  disabled = false,
  onToggle,
  onOpenConfig,
}: {
  /** 复选框元素 id 前缀（同页多实例不撞） */
  id: string;
  sunshineOn: boolean;
  /** 已保存过配置 */
  configured: boolean;
  disabled?: boolean;
  onToggle: (on: boolean) => void;
  onOpenConfig: () => void;
}) {
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[oklch(0.6_0.04_258_/_0.1)] pt-3">
        <input
          type="checkbox"
          id={`${id}-sunshine-result`}
          className="neu-checkbox shrink-0"
          checked={sunshineOn}
          disabled={disabled}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <label htmlFor={`${id}-sunshine-result`} className="cursor-pointer text-xs">
          同步中标结果至阳光采购平台
        </label>
        <span
          className={[
            'rounded-[6px] px-2 py-0.5 text-[10px] font-bold',
            sunshineOn
              ? configured
                ? 'bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]'
                : 'bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] text-[var(--warning)]'
              : 'bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)] text-[var(--muted-foreground)]',
          ].join(' ')}
        >
          {sunshineOn ? (configured ? '已配置' : '待配置') : '未启用'}
        </span>
        <button type="button" onClick={onOpenConfig} disabled={disabled} className="neu-btn-xs ml-auto shrink-0">
          <CloudUpload size={11} />配置发布内容
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--muted-foreground)]">
        发出中标通知书时，同步推送中标结果至天府阳光采购平台。
      </p>
    </>
  );
}

/* ── 已发出后：推送结果行 ── */

export function SunshineAwardResultStatusLine({
  record,
  busy = false,
  onPush,
}: {
  record: SunshineAwardResultRecord | null;
  busy?: boolean;
  /** 缺省=只读展示（旧轮只读回看 2026-12-07）：推送按钮不渲染 */
  onPush?: () => void;
}) {
  const tone = !record
    ? 'text-[var(--muted-foreground)]'
    : record.ok
      ? 'font-semibold text-[var(--success)]'
      : 'font-semibold text-[var(--warning)]';
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[var(--muted)]/45 px-2.5 py-2 text-[11px]">
      <span className="font-medium text-[var(--foreground)]">阳光采购平台中标结果</span>
      <span className={tone}>{record ? describeSunshineResultRecord(record) : '未推送'}</span>
      {onPush && (
        <button type="button" onClick={onPush} disabled={busy} className="neu-btn-xs ml-auto shrink-0">
          <CloudUpload size={11} />{record ? '重新推送' : '推送中标结果'}
        </button>
      )}
    </div>
  );
}

/* ── 配置弹窗 ── */

export type SunshineAwardResultDialogProps = {
  open: boolean;
  onClose: () => void;
  /** save = 只保存配置（随中标通知书发出时推送）；push = 保存并立即推送 */
  mode: 'save' | 'push';
  /** 提交中：主按钮转圈、蒙层与 Esc 不关 */
  busy?: boolean;
  /** 区块预填数据（系统解析的定标事实）；null = 尚在加载 */
  status: SunshineAwardResultStatus | null;
  /** 当前登录人姓名（发布人预填） */
  operatorName: string;
  /** 既有配置（重新推送时带出上次内容，缺键按默认稿补）；缺省按预填数据重建默认稿 */
  initialConfig?: Partial<SunshineAwardResultConfig> | null;
  /** 提交失败原因（显示在弹窗内；推送模式下失败不关窗） */
  error?: string | null;
  onSave: (config: SunshineAwardResultConfig) => void;
};

export function SunshineAwardResultDialog(props: SunshineAwardResultDialogProps) {
  if (!props.open) return null;
  // 预填数据未到先出壳等待：表单在数据齐后才挂载，useState 初值即完整默认稿（不在效果里补写）
  if (!props.status) {
    return (
      <Modal
        open
        onClose={props.onClose}
        size="md"
        icon={<CloudUpload size={14} strokeWidth={1.5} />}
        title="阳光采购平台中标结果"
      >
        <div className="py-6 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
      </Modal>
    );
  }
  return <ResultFormModal {...props} status={props.status} />;
}

function ResultFormModal({
  onClose,
  mode,
  busy = false,
  status,
  operatorName,
  initialConfig,
  onSave,
  error = null,
}: SunshineAwardResultDialogProps & { status: SunshineAwardResultStatus }) {
  const [config, setConfig] = useState<SunshineAwardResultConfig>(
    () => ({ ...defaultSunshineResultConfig(status, operatorName), ...(initialConfig ?? {}) }),
  );
  const fieldId = useId();
  const invalid = validateSunshineResultConfig(config);
  const contentLength = config.content.trim().length;
  const winner = status.winner;

  // 推送报文预览（按文档字段组织，与后端实际报文同形状）：identity 由后端按平台分配值注入、
  // 时间取推送时刻；本项目有招标基础信息时先推 SCM0001（阶段落「招标完成」），没有则只有 SCM0005
  const payloadPreview = useMemo(() => {
    const IDENTITY = '<平台分配，推送时注入>';
    const base = status.baseInfo;
    const scm0001 = base ? {
      identity: IDENTITY,
      unique: status.planUnique,
      type: base.config.type,
      phase: 10,
      proctype: base.config.proctype,
      issueType: base.issueType,
      isExternal: base.isExternal,
      planCode: base.config.planCode,
      planName: base.config.planName,
      projectCode: base.config.projectCode,
      projectName: base.config.projectName,
      organizationCode: base.config.organizationCode,
      organizationName: base.config.organizationName,
      organizationUnique: base.config.organizationUnique,
      parentOrganization: base.config.parentOrganization,
      handUserName: base.config.handUserName,
      handOrganizationName: base.config.handOrganizationName,
      contacts: base.config.contacts,
      phone: base.config.phone,
      email: base.config.email,
      tenderAmount: base.config.tenderAmount,
      createTime: '<推送时刻>',
      centralized: base.config.centralized,
      procuringentity: base.config.procuringentity,
      standardQuota: base.config.standardQuota,
      publicQuota: base.config.publicQuota,
      tenderPackage: [{ unique: status.planUnique, name: base.config.packageName }],
    } : null;
    const scm0005 = {
      identity: IDENTITY,
      planUnique: status.planUnique,
      unique: `${status.planUnique}-result`,
      publishTime: '<推送时刻>',
      content: config.content,
      issueUserName: config.issueUserName,
      isPublicityPublish: config.isPublicityPublish,
      winnings: [{
        packageName: status.packageName,
        packageUnique: status.planUnique,
        supplierName: winner?.supplierName ?? '',
        supplierCode: winner?.creditCode ?? '',
        winningAmount: winner?.winningAmount ?? null,
        companyUnique: config.companyUnique,
      }],
    };
    return JSON.stringify(
      scm0001 ? { 'SCM0001 招标基础信息': scm0001, 'SCM0005 中标结果': scm0005 } : { 'SCM0005 中标结果': scm0005 },
      null, 2,
    );
  }, [config, status, winner]);

  const set = <K extends keyof SunshineAwardResultConfig>(key: K, value: SunshineAwardResultConfig[K]) =>
    setConfig((prev) => ({ ...prev, [key]: value }));

  const submit = () => {
    if (invalid || busy) return;
    onSave({
      ...config,
      content: config.content.trim(),
      issueUserName: config.issueUserName.trim(),
      companyUnique: config.companyUnique.trim(),
    });
  };

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose(); }}
      closeOnBackdrop={!busy}
      closeOnEsc={!busy}
      size="lg"
      icon={<CloudUpload size={14} strokeWidth={1.5} />}
      title="阳光采购平台中标结果"
      description={mode === 'push'
        ? '核对后推送至天府阳光采购平台'
        : '保存后随中标通知书发出时同步推送至天府阳光采购平台'}
      footer={
        <div className="neu-btn-group">
          <button type="button" onClick={onClose} disabled={busy} className="neu-btn-soft">取消</button>
          <button type="button" onClick={submit} disabled={busy || Boolean(invalid)} className="neu-btn-primary is-water">
            <CloudUpload size={14} />
            {busy ? (mode === 'push' ? '推送中…' : '保存中…') : mode === 'push' ? '推送' : '保存'}
          </button>
        </div>
      }
    >
      {/* 招标基础信息：只读核对——取本项目最近一次同步发布时确认过的值，随中标结果一并重推 */}
      <Section icon={Building2} title="招标基础信息" tag="SCM0001">
        {status.baseInfo ? (
          <>
            <dl className="grid grid-cols-1 gap-x-5 gap-y-2.5 text-xs sm:grid-cols-2">
              <BaseInfoFacts config={status.baseInfo.config} />
            </dl>
            <p className="text-[11px] leading-relaxed text-[var(--muted-foreground)]">
              随中标结果一并更新，标段阶段落为「招标完成」。取自本项目最近一次同步发布：
              {status.baseInfo.source}（{new Date(status.baseInfo.sourceAt).toLocaleString('zh-CN', { hour12: false })}）。
            </p>
          </>
        ) : (
          <Notice>阳光采购平台上没有本项目的招标基础信息（此前没有同步发布过公告）——本次只推送中标结果，可能被平台以「主体数据缺失」拒收。</Notice>
        )}
      </Section>

      <Section icon={Trophy} title="中标结果" tag="SCM0005">
        <dl className="grid grid-cols-1 gap-x-5 gap-y-2.5 text-xs sm:grid-cols-2">
          <Fact label="标段标识" value={status.planUnique} mono />
          <Fact label="标包名称" value={status.packageName} />
          <Fact label="中标人" value={(status.winners ?? (winner ? [winner] : [])).map((w) => w.supplierName).join('、') || '—'} />
          <Fact label="中标金额（万元）" value={winner?.winningAmount != null ? String(+winner.winningAmount.toFixed(4)) : '—'} mono />
          <Fact label="统一社会信用代码" value={winner?.creditCode ?? '未登记'} mono={Boolean(winner?.creditCode)} />
        </dl>
        {!winner && <Notice>缺少中标候选人推荐记录，暂不能推送中标结果。</Notice>}
        {winner && !winner.creditCode && (
          <Notice>中标人档案未登记统一社会信用代码，推送前请先在供应商档案补全。</Notice>
        )}
        {winner && winner.winningAmount == null && (
          <Notice>评标结果缺少中标金额，推送前请先在开评标管理端核对。</Notice>
        )}
      </Section>

      <Section icon={FileText} title="公示内容">
        <div>
          <label htmlFor={`${fieldId}-content`} className={LABEL_CLS}>
            结果公示内容 <span className="font-normal text-[var(--danger)]">*</span>
          </label>
          <textarea
            id={`${fieldId}-content`}
            rows={5}
            className="neu-input text-sm"
            value={config.content}
            onChange={(e) => set('content', e.target.value)}
            aria-describedby={`${fieldId}-content-count`}
          />
          <div id={`${fieldId}-content-count`} className={`mt-1 text-right text-[10px] tabular-nums ${contentLength > SUNSHINE_RESULT_CONTENT_MAX ? 'text-[var(--danger)]' : 'text-[var(--muted-foreground)]'}`}>
            {contentLength}/{SUNSHINE_RESULT_CONTENT_MAX}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`${fieldId}-issuer`} className={LABEL_CLS}>
              发布人 <span className="font-normal text-[var(--danger)]">*</span>
            </label>
            <input
              id={`${fieldId}-issuer`}
              type="text"
              className="workbench-input mt-1.5 w-full"
              value={config.issueUserName}
              onChange={(e) => set('issueUserName', e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-public`} className={LABEL_CLS}>是否对外发布公示</label>
            {/* 是/否两项固定枚举：原生下拉 */}
            <select
              id={`${fieldId}-public`}
              className="workbench-input mt-1.5 w-full"
              value={config.isPublicityPublish}
              onChange={(e) => set('isPublicityPublish', Number(e.target.value) as 0 | 1)}
            >
              <option value={1}>是</option>
              <option value={0}>否</option>
            </select>
          </div>
        </div>
        <div>
          <label htmlFor={`${fieldId}-company`} className={LABEL_CLS}>
            供应商标识 <span className="font-normal text-[var(--danger)]">*</span>
          </label>
          <input
            id={`${fieldId}-company`}
            type="text"
            className="workbench-input mt-1.5 w-full"
            value={config.companyUnique}
            onChange={(e) => set('companyUnique', e.target.value)}
            aria-describedby={`${fieldId}-company-help`}
          />
          <p id={`${fieldId}-company-help`} className="mt-1 text-[11px] text-[var(--muted-foreground)]">
            供应商唯一标识，供平台查询供应商信息；默认取中标人的统一社会信用代码。
          </p>
        </div>
      </Section>

      <Section icon={CloudUpload} title="推送报文预览">
        <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[oklch(0.97_0.005_258)] p-3 text-[10px] leading-4 text-[var(--foreground)]">
          {payloadPreview}
        </pre>
      </Section>

      {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}
      {invalid && !error && <p className="text-xs font-medium text-[var(--danger)]">{invalid}</p>}
    </Modal>
  );
}

/* ── 局部小件 ── */

/** 招标方式文档码 → 下拉同款文案（如「24-谈判采购」）；表外码值原样显示 */
export function proctypeLabel(code: number): string {
  return PROCTYPE_OPTIONS.find((o) => o.value === code)?.label ?? String(code);
}

/** 招标基础信息只读核对项（与发布弹窗「招标基础信息」区块同源，挑经办需要过目的） */
function BaseInfoFacts({ config: c }: { config: SunshineBaseInfo }) {
  const wan = (v: number | null) => (v != null ? String(+v.toFixed(4)) : '—');
  return (
    <>
      <Fact label="招标计划编码" value={c.planCode} mono />
      <Fact label="招标计划名称" value={c.planName} />
      <Fact label="项目名称" value={c.projectName} />
      <Fact label="招标方式" value={proctypeLabel(c.proctype)} />
      <Fact label="招标金额（万元）" value={wan(c.tenderAmount)} mono />
      <Fact label="标包名称" value={c.packageName} />
      <Fact label="组织名称" value={c.organizationName} />
      <Fact label="招标经办人" value={c.handUserName} />
      <Fact label="联系人" value={c.contacts} />
      <Fact label="联系电话" value={c.phone} mono />
      <Fact label="采购主体 ID" value={c.procuringentity} mono />
      <Fact label="是否集中采购" value={c.centralized === 1 ? '是' : '否'} />
    </>
  );
}

const LABEL_CLS = 'block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]';

function Section({ icon: Icon, title, tag, children }: { icon: LucideIcon; title: string; tag?: string; children: ReactNode }) {
  return (
    <section className="wb-note p-4">
      <div className="mb-3 flex items-center gap-2">
        <Icon size={15} strokeWidth={1.5} className="text-[var(--accent)]" />
        <h3 className="text-[0.85rem] font-bold text-[var(--foreground)]">{title}</h3>
        {tag && (
          <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--accent)]">
            {tag}
          </span>
        )}
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className={LABEL_CLS}>{label}</dt>
      <dd className={`mt-0.5 break-all text-xs text-[var(--foreground)] ${mono ? 'font-mono tabular-nums' : ''}`}>{value}</dd>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="wb-alert wb-alert--warning !p-2.5 text-[11px] font-medium">
      {children}
    </p>
  );
}
