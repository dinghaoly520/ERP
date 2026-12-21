"use client";

/**
 * 注册申请资料分节（2026-11-20 用户裁定：审批展示与注册填报同构——企业信息→法人信息→公司联系方式→
 * 业务标签→联系人→银行账户→资质证照→企业信用→主体业绩；材料图片直接平铺，点击放大/旋转）。
 * 两个消费面共用同一份：注册审批的右栏详情，以及「资料变更」审批里临时转正申请的资料查看
 * （2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」——转正载荷映射成同一形状后走这里，
 * 审批人看到的与注册审批一模一样，不另写一套）。
 */
import type { Supplier } from '@/lib/types';
import { normalizeEnterpriseType } from '@/lib/utils/enterprise-type';
import { MediaThumb } from './media-thumb';

export type SupplierWithParts = Supplier & {
  contacts?: Array<{ id: string; name: string; phone: string; position?: string | null; isPrimary?: boolean }>;
  qualifications?: Array<{ id: string; type: string; name: string; fileUrl?: string | null; validFrom?: string | null; validTo?: string | null; attachments?: Array<{ name?: string; url: string } | null> | null }>;
  /** 代审件标记（2026-11-20 admin 禁代审后仅两源）：后端展开查询时落标——
   *  admin 展开（ADMIN 级 OR 未归属孤儿件）对 LEADER/STAFF 级孤儿落标；leader 展开
   *  （LEADER 级 OR 本公司无 staff 的 STAFF 级）仅对 STAFF 级落标 */
  delegatedReview?: boolean;
};

/** 企业信用材料类型（2026-12-10 注册第 5 步「企业信用」）：这五类资质行从「资质证照」拆出到独立
 *  「企业信用」节（与「法定代表人身份证」拆出归法人信息节同款）；前三类注册必传、后两类选传。
 *  2026-12-18 起导出共用：供应商详情页（/supplier/[id]）的「资质材料／企业信用」两 tab 拆分同源 */
export const CREDIT_QUAL_TYPES = ['信用中国截图', '纳税证明', '社保缴纳证明', '失信及严重违法查询截图', '无重大违法承诺书'];

/** 业绩证明文件的兜底标签（2026-12-09 注册业绩大改联动）：注册端三张必传页与汇款/发票带
    kind 且文件名自带页别前缀，文件名缺失时按 kind 给名；旧数据无 kind 一律「证明材料」 */
function perfFileLabel(f: { name?: string | null; kind?: string | null }): string {
  if (f.name) return f.name;
  if (f.kind === 'payment') return '汇款凭证 / 发票';
  if (f.kind === 'contract_first') return '合同首页';
  if (f.kind === 'contract_toc') return '目录页';
  if (f.kind === 'contract_sign') return '盖章签字页';
  return '证明材料';
}

/** 资料字段：短字段单行 ellipsis；full=长文本整行换行（经营范围/简介等） */
function RCField({ k, v, full }: { k: string; v?: string | null; full?: boolean }) {
  const empty = !v || !v.trim();
  if (full) {
    return (
      <div className="rc-field col-span-full" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 2 }}>
        <dt>{k}</dt>
        <dd style={{ whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip' }}>{empty ? '—' : v}</dd>
      </div>
    );
  }
  return (
    <div className="rc-field">
      <dt>{k}</dt>
      <dd title={v ?? ''}>{empty ? '—' : v}</dd>
    </div>
  );
}

/** 注册申请资料分节：w = 供应商主档 + 联系人/资质/银行账户/业绩等子表 */
export function RegistrationMaterialSections({ w }: { w: SupplierWithParts }) {
  const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString('zh-CN') : null);
  // 身份证行拆出归「法人信息」节（注册时在法人信息区上传），企业信用材料拆出归
  // 「企业信用」节（2026-12-10 注册第 5 步），其余资质按原序留在「资质证照」
  const quals = w.qualifications ?? [];
  const legalIdQual = quals.find(q => q.type === '法定代表人身份证');
  const creditQuals = quals.filter(q => CREDIT_QUAL_TYPES.includes(q.type));
  const otherQuals = quals.filter(q => q !== legalIdQual && !CREDIT_QUAL_TYPES.includes(q.type));
  const legalIdBack = (legalIdQual?.attachments ?? []).find(a => a?.url);
  const contacts = w.contacts ?? [];
  const banks = w.bankAccounts ?? [];
  const perfs = w.performances ?? [];
  const tags = w.tags ?? [];
  return (<>
    {/* 企业信息（对应注册「企业与业务 · 企业信息」） */}
    <div className="rc-section">
      <div className="rc-section-label">企业信息</div>
      <dl className="rc-field-grid">
        <RCField k="国别 / 所属行政区域" v={[w.country, w.region].filter(Boolean).join(' · ')} />
        <RCField k="公司体制类型" v={normalizeEnterpriseType(w.enterpriseType || '')} />
        <RCField k="所属的国民经济行业" v={w.industry} />
        <RCField k="注册资金（万元）" v={w.registeredCapital} />
        <RCField k="企业注册成立日期" v={fmtDate(w.establishedDate)} />
        <RCField k="归属公司" v={w.companyName} />
        <RCField k="注册地址" v={w.registeredAddress} full />
        <RCField k="详细地址" v={w.detailedAddress} full />
        <RCField k="主要经营业务范围" v={w.businessScope} full />
        <RCField k="企业简介" v={w.companyProfile} full />
      </dl>
      {w.logoUrl && (
        <div className="mt-2.5">
          <div className="mb-1 text-[10px] font-bold text-[var(--muted-foreground)]">公司标志</div>
          <MediaThumb url={w.logoUrl} name="公司标志" caption="公司标志" />
        </div>
      )}
    </div>

    {/* 法人信息（对应注册「法人信息」：身份证正反面平铺展示） */}
    <div className="rc-section">
      <div className="rc-section-label">法人信息</div>
      <dl className="rc-field-grid">
        <RCField k="法人姓名" v={w.legalPerson} />
        <RCField k="身份证号" v={w.legalPersonIdCard} />
        <RCField k="联系电话" v={w.legalPersonPhone} />
      </dl>
      <div className="mt-2.5">
        <div className="mb-1 text-[10px] font-bold text-[var(--muted-foreground)]">法定代表人身份证（正反面）</div>
        <div className="flex flex-wrap gap-2.5">
          {legalIdQual?.fileUrl
            && <MediaThumb url={legalIdQual.fileUrl} name={legalIdQual.name} caption="正面 · 人像面" />}
          {legalIdBack
            && <MediaThumb url={legalIdBack.url} name={legalIdBack.name} caption="反面 · 国徽面" />}
          {!legalIdQual?.fileUrl && !legalIdBack
            && <span className="text-[10px] text-[var(--muted-foreground)]">未提交身份证扫描件</span>}
        </div>
      </div>
    </div>

    {/* 公司联系方式 */}
    <div className="rc-section">
      <div className="rc-section-label">公司联系方式</div>
      <dl className="rc-field-grid">
        <RCField k="公司邮箱" v={w.companyEmail} />
        <RCField k="公司官网地址" v={w.companyWebsite} />
      </dl>
    </div>

    {/* 业务标签 */}
    <div className="rc-section">
      <div className="rc-section-label">业务标签</div>
      {tags.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">{tags.map((t, i) => <span key={`${t}-${i}`} className="biz-tag">{t}</span>)}</div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未选择业务标签</span>}
    </div>

    {/* 联系人（注册第 3 部分全字段） */}
    <div className="rc-section">
      <div className="rc-section-label">联系人</div>
      {contacts.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[560px]">
            <thead><tr><th>姓名</th><th>性别</th><th>联系电话</th><th>身份证号</th><th>邮箱</th><th>部门职务</th><th>类型</th></tr></thead>
            <tbody>
              {contacts.map(c => (
                <tr key={c.id}>
                  <td className="font-semibold text-[var(--foreground)]">{c.name}</td>
                  <td>{c.gender || '—'}</td>
                  <td className="font-mono tabular-nums">{c.phone}</td>
                  <td className="font-mono tabular-nums">{c.idCard || '—'}</td>
                  <td>{c.email || '—'}</td>
                  <td>{c.position || '—'}</td>
                  <td>{c.isPrimary ? <span className="font-bold text-[var(--accent)]">主要联系人</span> : '普通联系人'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记联系人</span>}
    </div>

    {/* 银行账户（注册第 4 部分） */}
    <div className="rc-section">
      <div className="rc-section-label">银行账户</div>
      {banks.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[520px]">
            <thead><tr><th>户名</th><th>开户银行</th><th>开户支行</th><th>银行账号</th><th>默认账户</th></tr></thead>
            <tbody>
              {banks.map(b => (
                <tr key={b.id}>
                  <td className="font-semibold text-[var(--foreground)]">{b.accountName}</td>
                  <td>{b.bankName}</td>
                  <td>{b.bankBranch || '—'}</td>
                  <td className="font-mono tabular-nums">{b.accountNo}</td>
                  <td>{b.isDefault ? <span className="font-bold text-[var(--success)]">默认</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记银行账户（注册时选填）</span>}
    </div>

    {/* 资质证照（注册第 4 部分：材料原件平铺） */}
    <div className="rc-section">
      <div className="rc-section-label">资质证照</div>
      {otherQuals.length > 0 ? (
        <div className="flex flex-col gap-2">
          {otherQuals.map(q => (
            <div key={q.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4">
                <span className="rc-stage-chip" style={{ '--rc-accent': 'var(--accent)' } as React.CSSProperties}>{q.type}</span>
                <span className="font-semibold text-[var(--foreground)]">{q.name}</span>
                {(q.validFrom || q.validTo) && (
                  <span className="font-mono tabular-nums text-[var(--muted-foreground)]">
                    {q.validFrom ? new Date(q.validFrom).toLocaleDateString('zh-CN') : ''} ~ {q.validTo ? new Date(q.validTo).toLocaleDateString('zh-CN') : '长期'}
                  </span>
                )}
              </div>
              {(q.fileUrl || (q.attachments ?? []).some(a => a?.url)) && (
                <div className="mt-2 flex flex-wrap gap-2.5">
                  {q.fileUrl && <MediaThumb url={q.fileUrl} name={q.name} caption="证照原件" />}
                  {(q.attachments ?? []).filter(a => a?.url).map((a, ai) => (
                    <MediaThumb key={`${q.id}-att-${ai}`} url={a.url} name={a.name || `附加材料${ai + 1}`} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未提交其他资质证照</span>}
    </div>

    {/* 企业信用（注册第 5 步，2026-12-10 新增：信用/纳税/社保材料与参保人数独立成节，结构同「资质证照」） */}
    <div className="rc-section">
      <div className="rc-section-label">企业信用
        <span className="ml-1.5 font-normal normal-case tracking-normal">信用中国截图、纳税证明、社保缴纳证明为注册必传项</span>
      </div>
      {/* 社保参保人数随材料出在本节：注册填报时它就在企业信用这一步（审批展示与填报同构） */}
      <dl className="rc-field-grid">
        <RCField k="社保参保人数" v={w.socialInsuranceHeadcount != null ? String(w.socialInsuranceHeadcount) : undefined} />
      </dl>
      {creditQuals.length > 0 ? (
        <div className="flex flex-col gap-2">
          {creditQuals.map(q => (
            <div key={q.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4">
                <span className="rc-stage-chip" style={{ '--rc-accent': 'var(--accent)' } as React.CSSProperties}>{q.type}</span>
                <span className="font-semibold text-[var(--foreground)]">{q.name}</span>
              </div>
              {(q.fileUrl || (q.attachments ?? []).some(a => a?.url)) && (
                <div className="mt-2 flex flex-wrap gap-2.5">
                  {q.fileUrl && <MediaThumb url={q.fileUrl} name={q.name} caption="材料原件" />}
                  {(q.attachments ?? []).filter(a => a?.url).map((a, ai) => (
                    <MediaThumb key={`${q.id}-att-${ai}`} url={a.url} name={a.name || `附加材料${ai + 1}`} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未提交企业信用材料</span>}
    </div>

    {/* 主体业绩（注册第 4 部分：证明材料平铺） */}
    <div className="rc-section">
      <div className="rc-section-label">主体业绩</div>
      {perfs.length > 0 ? (
        <div className="flex flex-col gap-2">
          {perfs.map(p => (
            <div key={p.id} className="rounded-xl p-2.5" style={{ background: 'oklch(0.965 0.012 258 / 0.55)' }}>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[10px] leading-4">
                <span className="font-bold text-[var(--foreground)]">{p.projectName}</span>
                {p.clientName && <span className="text-[var(--muted-foreground)]">业主：{p.clientName}</span>}
                {p.contractAmount && <span className="tabular-nums text-[var(--muted-foreground)]">合同金额 {p.contractAmount}</span>}
                {p.signDate && <span className="font-mono tabular-nums text-[var(--muted-foreground)]">{new Date(p.signDate).toLocaleDateString('zh-CN')} 签订</span>}
              </div>
              {p.description && <p className="mt-0.5 text-[10px] leading-4 text-[var(--muted-foreground)]">{p.description}</p>}
              {(p.proofFiles ?? []).filter(f => f?.url).length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2.5">
                  {(p.proofFiles ?? []).filter(f => f?.url).map((f, fi) => (
                    <MediaThumb key={`${p.id}-proof-${fi}`} url={f.url} name={perfFileLabel(f)} caption={perfFileLabel(f)} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : <span className="text-[10px] text-[var(--muted-foreground)]">未登记主体业绩</span>}
    </div>
  </>);
}
