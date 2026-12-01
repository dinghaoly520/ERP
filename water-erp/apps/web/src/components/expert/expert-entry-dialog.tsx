'use client';

import { useState, useEffect } from 'react';
import { toast } from 'sonner';
import { createExpert, listSpecialties, fetchExpertDepartmentOptions, ocrIntake } from '@/lib/api/expert';
import { Modal } from '@/components/workbench';
import { UnitSearchSelect } from '@/components/login/unit-search-select';
import { ExpertCsvActions } from './expert-csv-actions';
import { UserPlus, ScanLine, RefreshCw } from 'lucide-react';
import { TypeaheadCombobox } from '@/components/workbench/typeahead-combobox';

import { EXPERT_TITLES as TITLES, EXPERT_QUALIFICATIONS as QUALIFICATIONS } from '@/lib/expert-standard-options';
import { userFacingMessage } from '@water-erp/client';

const EDUCATIONS = ['博士','硕士','本科','大专','其他'];
const ETHNICITIES = ['汉族','蒙古族','回族','藏族','维吾尔族','苗族','彝族','壮族','布依族','朝鲜族','满族','侗族','瑶族','白族','土家族','其他'];

type FormFields = { displayName: string; specialty: string; title: string; qualifications: string; employer: string; departmentName: string; phone: string; idNumber: string; email: string; notes: string; ethnicity: string; education: string; licenseNo: string; };
const INITIAL: FormFields = { displayName: '', specialty: '', title: '', qualifications: '', employer: '', departmentName: '', phone: '', idNumber: '', email: '', notes: '', ethnicity: '', education: '', licenseNo: '' };

interface ExpertEntryDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmitted?: () => void;
}

export function ExpertEntryDialog({ open, onClose, onSubmitted }: ExpertEntryDialogProps) {
  const [specialties, setSpecialties] = useState<string[]>([]);
  // 所属部门联想（2026-11-09 同专业/职称下拉设计；2026-11-10 裁定：必须先选工作单位——
  // 选项按公司级联（本公司专家在用部门），未选公司禁用部门框，换公司级联清空）
  const [departments, setDepartments] = useState<string[]>([]);
  const [form, setForm] = useState<FormFields>(INITIAL);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');
  const [ocrLoading, setOcrLoading] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<keyof FormFields, string>>>({});

  useEffect(() => {
    if (open) {
      listSpecialties().then(setSpecialties).catch(() => toast.warning('加载专业列表失败，可手动输入'));
      setDepartments([]);
      // 重置表单
      setForm(INITIAL);
      setErrors({});
      setServerError('');
    }
  }, [open]);

  // 部门选项随工作单位级联（300ms 防抖，同 :3005 注册页口径）；外部单位/接口失败静默降级为空表
  useEffect(() => {
    const company = form.employer.trim();
    if (!company) {
      setDepartments([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchExpertDepartmentOptions(company)
        .then((rows) => { if (!cancelled) setDepartments(rows.map(r => r.name)); })
        .catch(() => { if (!cancelled) setDepartments([]); });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [form.employer]);

  const handleEmployerChange = (v: string) => {
    // 换公司后原部门大概率不属于新公司：级联清空（部门选项随 effect 刷新）
    if (v !== form.employer) {
      set('employer', v);
      if (form.departmentName) set('departmentName', '');
    }
  };

  const set = (k: keyof FormFields, v: string) => {
    setForm(prev => ({ ...prev, [k]: v }));
    if (errors[k]) setErrors(prev => { const n = { ...prev }; delete n[k]; return n; });
    if (serverError) setServerError('');
  };

  const validatePhone = (v: string) => /^1[3-9]\d{9}$/.test(v.trim());
  const validateIdNumber = (v: string) => /^\d{17}[\dXx]$/.test(v.trim());
  const validateEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

  // 全字段必填（2026-10-15 用户裁定）——唯一例外：执业资格证号选填
  const validate = (): boolean => {
    const e: Partial<Record<keyof FormFields, string>> = {};
    if (!form.displayName.trim()) e.displayName = '请输入专家姓名';
    if (!form.specialty.trim()) e.specialty = '请输入专业';
    if (!form.title.trim()) e.title = '请输入职称';
    if (!form.employer.trim()) e.employer = '请选择工作单位';
    if (!form.departmentName.trim()) e.departmentName = '请输入所属部门';
    if (!form.phone.trim()) e.phone = '请输入联系电话';
    else if (!validatePhone(form.phone)) e.phone = '手机号格式不正确（11位数字）';
    if (!form.email.trim()) e.email = '请输入电子邮箱';
    else if (!validateEmail(form.email)) e.email = '邮箱格式不正确';
    if (!form.idNumber.trim()) e.idNumber = '请输入身份证号';
    else if (!validateIdNumber(form.idNumber)) e.idNumber = '身份证号格式不正确（18位）';
    if (!form.ethnicity.trim()) e.ethnicity = '请选择民族';
    if (!form.education.trim()) e.education = '请选择学历';
    if (!form.notes.trim()) e.notes = '请输入备注';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const submit = async () => {
    setServerError('');
    if (!validate()) return;
    setSaving(true);
    try {
      await createExpert(form);
      toast.success('专家录入成功');
      onSubmitted?.();
      onClose();
    } catch (e: any) {
      setServerError(userFacingMessage(e, '录入失败'));
    }
    setSaving(false);
  };

  const handleOcr = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/') && file.type !== 'application/pdf') { toast.error('请选择图片文件或 PDF（证件/证书扫描件）'); e.target.value = ''; return; }
    // PDF 上限 7MB：base64 膨胀 ×4/3 后约 9.3MB，须低于 API JSON body 上限 10mb
    // （main.ts HTTP_BODY_LIMIT）——原 10MB 上限会产生 13.3MB 请求体，被 body-parser
    // 拒收报 413/500（2026-11-02 生产实录：证件 PDF >7.5MB → 「请求失败 (500)」）
    const maxSize = file.type === 'application/pdf' ? 7 * 1024 * 1024 : 4 * 1024 * 1024;
    if (file.size > maxSize) { toast.error(`文件过大，请压缩至 ${maxSize / 1024 / 1024}MB 以内后再识别`); e.target.value = ''; return; }
    setOcrLoading(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const { fields } = await ocrIntake({ imageBase64: base64, mimeType: file.type, filename: file.name });
      const map: Partial<FormFields> = {};
      (['displayName', 'specialty', 'title', 'employer', 'idNumber', 'phone', 'licenseNo', 'education', 'ethnicity'] as (keyof FormFields)[]).forEach(k => {
        const v = fields[k];
        if (v && String(v).trim()) map[k] = String(v).trim();
      });
      const filled = Object.keys(map).length;
      if (filled === 0) toast.warning('未识别到有效字段，请手动填写');
      else { setForm(prev => ({ ...prev, ...map })); toast.success(`已识别并填充 ${filled} 个字段，请核对后保存`); }
    } catch (err: any) {
      const msg = err?.message || '';
      // 识别服务不可用（OCR_UNAVAILABLE）不在这里另写一句：后端那句已是给操作人看的话
      // （2026-11-30 起），走最后的原文显示——两处各写一句曾各说各的
      if (msg.includes('未识别到文字') || msg.includes('OCR_EMPTY')) {
        toast.error('未识别到文字：请确认图片清晰、完整且为证件/证书照');
      } else if (msg.includes('识别失败') || msg.includes('OCR_FAILED')) {
        toast.error('识别失败：图片模糊或格式不支持，请更换图片或手动填写');
      } else {
        toast.error(msg || '识别失败，请手动填写');
      }
    }
    setOcrLoading(false);
    e.target.value = '';
  };

  if (!open) return null;

  const inputCls = (field: keyof FormFields) => `neu-input w-full text-sm ${errors[field] ? '!border-[var(--danger)]' : ''}`;
  const FieldError = ({ field }: { field: keyof FormFields }) => errors[field] ? <p className="text-xs font-medium text-[var(--danger)] mt-0.5">{errors[field]}</p> : null;
  const Step = ({ n }: { n: number }) => <span className="flex h-[18px] w-[18px] items-center justify-center rounded-md text-[10px] font-extrabold bg-[var(--accent)] text-white">{n}</span>;

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title="录入专家"
      description="录入评审专家基础资料、专业方向和可用状态，录入后专家即可参与项目评审抽取"
      footer={
        <div className="flex items-center justify-between gap-3 w-full">
          <p className="text-xs text-[var(--muted-foreground)]"><span className="text-[var(--danger)]">*</span> 为必填项</p>
          <div className="flex gap-3">
            <button onClick={onClose} className="neu-btn-soft">取消</button>
            <button onClick={submit} disabled={saving} className="neu-btn-soft is-info">
              {saving ? '保存中...' : <><UserPlus size={14} />录入专家</>}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        {serverError && (
          <div className="rounded-xl bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--danger)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)]">{serverError}</div>
        )}

        {/* AI 资质 OCR 自动录入 */}
        <label className="neu-drop-zone">
          {ocrLoading ? <RefreshCw size={16} className="animate-spin text-[var(--muted-foreground)] mb-1" /> : <ScanLine size={16} className="text-[var(--muted-foreground)] mb-1" />}
          <span className="text-[0.75rem] font-medium text-[var(--muted-foreground)]">{ocrLoading ? '正在识别证件…' : '上传证件/证书照片或 PDF，AI 识别自动填充'}</span>
          <span className="mt-0.5 text-[0.65rem] text-[var(--muted-foreground)]/60">支持 JPG/PNG/PDF · 自动识别姓名、专业、职称、身份证、手机号等</span>
          <input type="file" accept="image/*,.pdf" className="hidden" onChange={handleOcr} disabled={ocrLoading} />
        </label>

        {/* CSV 导入 + 模板下载 */}
        <ExpertCsvActions onImported={onSubmitted} />

        {/* ① 基本信息（2026-11-09 用户裁定：登录账号/初始密码字段删除——专家默认
            以姓名+身份证号登录，账号=姓名、初始口令=身份证号由后端自动生成） */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><Step n={1} />基本信息</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">专家姓名 <span className="text-[var(--danger)]">*</span></span><input value={form.displayName} onChange={e => set('displayName', e.target.value)} placeholder="真实姓名" className={inputCls('displayName')} /><FieldError field="displayName" /></label>
            <div className="flex items-end pb-1 text-[10px] leading-relaxed text-[var(--muted-foreground)]/70">登录凭证自动生成：账号=姓名，初始口令=身份证号（未填身份证号时为默认口令）</div>
          </div>
        </fieldset>
        <hr className="wb-section-rule" />

        {/* ② 专业资质 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><Step n={2} />专业资质</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">专业 <span className="text-[var(--danger)]">*</span></span><TypeaheadCombobox value={form.specialty} onChange={v => set('specialty', v)} options={specialties} allowCustom placeholder="输入或选择专业" emptyText="无匹配专业" triggerClassName={errors.specialty ? '!border-[var(--danger)]' : ''} /><FieldError field="specialty" /></label>
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">职称 <span className="text-[var(--danger)]">*</span></span><TypeaheadCombobox value={form.title} onChange={v => set('title', v)} options={[...TITLES]} allowCustom placeholder="输入或选择职称" emptyText="无匹配职称" triggerClassName={errors.title ? '!border-[var(--danger)]' : ''} /><FieldError field="title" /></label>
            {/* 工作单位+所属部门同排（2026-11-10 裁定）：单位与 :3005 注册「公司」选择同款同源
                （UnitSearchSelect：62 家全级次企业名单 + 搜索 + 可手输），后端按名称命中公司主数据落归属；
                部门选项随单位级联（本公司专家在用部门），未选单位禁用部门框 */}
            <div className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">工作单位 <span className="text-[var(--danger)]">*</span></span>
              <UnitSearchSelect value={form.employer} onChange={handleEmployerChange} />
              <FieldError field="employer" />
            </div>
            <div className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">所属部门 <span className="text-[var(--danger)]">*</span></span>
              <TypeaheadCombobox
                value={form.departmentName}
                onChange={v => set('departmentName', v)}
                options={departments}
                allowCustom
                placeholder="选择或输入部门"
                emptyText={form.employer.trim() ? '该公司暂无部门记录，可直接输入' : '请先选择工作单位，或直接输入部门'}
                customHint="直接使用"
                triggerClassName={`!h-[38px] ${errors.departmentName ? '!border-[var(--danger)]' : ''}`}
              />
              <FieldError field="departmentName" />
            </div>
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">执业资格</span><input value={form.qualifications} onChange={e => set('qualifications', e.target.value)} list="entry-qual-list" placeholder="如 一级建造师、监理工程师（顿号分隔）" className={inputCls('qualifications')} /><datalist id="entry-qual-list">{QUALIFICATIONS.map(q => <option key={q} value={q} />)}</datalist></label>
          </div>
        </fieldset>
        <hr className="wb-section-rule" />

        {/* ③ 联系信息 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><Step n={3} />联系信息</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">联系电话 <span className="text-[var(--danger)]">*</span></span><input value={form.phone} onChange={e => set('phone', e.target.value)} className={inputCls('phone')} /><FieldError field="phone" /></label>
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">电子邮箱 <span className="text-[var(--danger)]">*</span></span><input value={form.email} onChange={e => set('email', e.target.value)} placeholder="example@domain.com" className={inputCls('email')} /><FieldError field="email" /></label>
            <label className="space-y-1 md:col-span-2"><span className="text-xs font-semibold text-[var(--muted-foreground)]">身份证号 <span className="text-[var(--danger)]">*</span></span><input value={form.idNumber} onChange={e => set('idNumber', e.target.value)} className={inputCls('idNumber') + ' font-mono'} /><FieldError field="idNumber" /></label>
          </div>
        </fieldset>
        <hr className="wb-section-rule" />

        {/* ④ 档案信息（平铺不折叠，2026-10-15 用户裁定；民族/学历必填，执业资格证号选填） */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><Step n={4} />档案信息</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">民族 <span className="text-[var(--danger)]">*</span></span><input value={form.ethnicity} onChange={e => set('ethnicity', e.target.value)} list="entry-ethnicity-list" placeholder="如 汉族" className={inputCls('ethnicity')} /><datalist id="entry-ethnicity-list">{ETHNICITIES.map(t => <option key={t} value={t} />)}</datalist><FieldError field="ethnicity" /></label>
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">学历 <span className="text-[var(--danger)]">*</span></span><input value={form.education} onChange={e => set('education', e.target.value)} list="entry-edu-list" placeholder="如 硕士" className={inputCls('education')} /><datalist id="entry-edu-list">{EDUCATIONS.map(t => <option key={t} value={t} />)}</datalist><FieldError field="education" /></label>
            <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">执业资格证号</span><input value={form.licenseNo} onChange={e => set('licenseNo', e.target.value)} placeholder="选填" className={inputCls('licenseNo') + ' font-mono'} /></label>
          </div>
        </fieldset>
        <hr className="wb-section-rule" />

        {/* ⑤ 补充信息 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><Step n={5} />补充信息</legend>
          <label className="space-y-1"><span className="text-xs font-semibold text-[var(--muted-foreground)]">备注 <span className="text-[var(--danger)]">*</span></span><textarea value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="补充说明、特殊资质说明、回避事项等" rows={3} className={inputCls('notes') + ' resize-y'} /><FieldError field="notes" /></label>
        </fieldset>
      </div>
    </Modal>
  );
}
