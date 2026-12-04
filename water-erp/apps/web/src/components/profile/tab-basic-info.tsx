'use client';

import {
  Loader2, Mail, Phone, MapPin, Building2, UserRound, Building,
  AlertTriangle, Check, Camera, Upload, KeyRound, Clock, Eye, EyeOff, X,
} from 'lucide-react';
import { useState, useRef, useEffect, useMemo } from 'react';
import { submitProfileChange, requestPasswordChange, findOrCreateDepartment } from '@/lib/api/auth';
import { UnitSearchSelect } from '@/components/login/unit-search-select';
import { DepartmentCombobox } from '@/components/profile/department-combobox';
import type { AuthUser, DepartmentItem, ProfileChangePayload } from '@/lib/api/auth';
import { api } from '@/lib/api';
import { NeuSelect } from '@/components/workbench';
import { userFacingMessage } from '@water-erp/client';
import {
  isPasswordAcceptable,
  passwordLevel,
  PASSWORD_LEVEL_LABEL,
  PASSWORD_LEVEL_ORDER,
  PASSWORD_POLICY_MESSAGE,
  type PasswordLevel,
} from '@water-erp/shared';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function daysAgo(iso: string): number {
  try { return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000); }
  catch { return 0; }
}

// 口令强度档配色与判定（2026-12-04 口令策略升级：≥8 位且大写/小写/数字/特殊字符 ≥3 类，
// 「中」及以上可用——档位函数在 @water-erp/shared 单源，与后端 DTO 闸同口径）
const PWD_LEVEL_COLOR: Record<PasswordLevel, string> = {
  weak: 'var(--danger)',
  medium: '#d4a017',
  strong: 'var(--success)',
};

const STRENGTH_CHECKS = [
  { key: 'length', label: '至少8位', test: (p: string) => p.length >= 8 },
  { key: 'upper', label: '大写字母', test: (p: string) => /[A-Z]/.test(p) },
  { key: 'lower', label: '小写字母', test: (p: string) => /[a-z]/.test(p) },
  { key: 'digit', label: '数字', test: (p: string) => /[0-9]/.test(p) },
  { key: 'special', label: '特殊字符', test: (p: string) => /[^A-Za-z0-9]/.test(p) },
];

interface OperationLogItem { id: string; statusCode: number; ipAddress: string | null; userAgent: string | null; createdAt: string; }

interface TabBasicInfoProps {
  user: AuthUser;
  departments: DepartmentItem[];
}

export function TabBasicInfo({ user, departments }: TabBasicInfoProps) {
  // 资料编辑
  const [displayName, setDisplayName] = useState(user.displayName);
  const [email, setEmail] = useState(user.email ?? '');
  const [phone, setPhone] = useState(user.phone ?? '');
  const [officeLocation, setOfficeLocation] = useState(user.officeLocation ?? '');
  const [company, setCompany] = useState(user.company ?? '');
  // 部门走名字轨（2026-11-02 公司隔离 combobox）：输入名字，提交时找/建本公司部门
  const [departmentInput, setDepartmentInput] = useState(user.department?.name ?? '');
  const [avatar, setAvatar] = useState(user.avatar ?? '');
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // 密码修改
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [pwdSubmitting, setPwdSubmitting] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [pwdSuccess, setPwdSuccess] = useState<string | null>(null);
  const [lastPasswordChangeAt, setLastPasswordChangeAt] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.get<{ items: OperationLogItem[] }>('/operation-log/my?path=/auth/password-change-requests&limit=1&statusClass=success')
      .then(res => { if (!cancelled && res.items?.[0]) setLastPasswordChangeAt(res.items[0].createdAt); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const hasChanges = displayName !== user.displayName || email !== (user.email ?? '') ||
    phone !== (user.phone ?? '') || officeLocation !== (user.officeLocation ?? '') ||
    company !== (user.company ?? '') ||
    departmentInput.trim() !== (user.department?.name ?? '') || avatar !== (user.avatar ?? '');

  // 所有资料修改一律提交审批，审批通过前当前资料保持不变
  const handleSave = async () => {
    setError(null); setSuccess(null);
    if (!displayName.trim()) { setError('姓名不能为空'); return; }
    if (displayName.trim().length > 32) { setError('姓名不能超过 32 个字符'); return; }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setError('邮箱格式不正确'); return; }
    // 只校验「用户实际修改过」的手机号：预填值可能是存量掩码/密文回显（如 173****0762），
    // 未改动时随其他字段一起提交不应被拦（2026-10-15 卡死修复）；改动过才做格式校验
    if (phone !== (user.phone ?? '') && !/^[\d\-+() ]{7,20}$/.test(phone)) { setError('手机号码格式不正确'); return; }
    setSaving(true);
    try {
      const payload: ProfileChangePayload = {};
      if (displayName !== user.displayName) payload.displayName = displayName.trim();
      if (email !== (user.email ?? '')) payload.email = email.trim() || null;
      if (phone !== (user.phone ?? '')) payload.phone = phone.trim() || null;
      if (officeLocation !== (user.officeLocation ?? '')) payload.officeLocation = officeLocation.trim() || null;
      if (company !== (user.company ?? '')) payload.company = company.trim() || null;
      // 部门：名字有变化 → 找/建本公司部门拿 id（公司隔离下拉 + 手输自建，2026-11-02）
      if (departmentInput.trim() !== (user.department?.name ?? '')) {
        const trimmed = departmentInput.trim();
        if (!trimmed) {
          payload.departmentId = null;
        } else {
          const dept = await findOrCreateDepartment(trimmed);
          payload.departmentId = dept.id;
        }
      }
      if (avatar !== (user.avatar ?? '')) payload.avatar = avatar.trim() || null;
      await submitProfileChange(payload);
      // 未生效：表单回滚到当前资料，避免误以为已保存
      setDisplayName(user.displayName);
      setEmail(user.email ?? '');
      setPhone(user.phone ?? '');
      setOfficeLocation(user.officeLocation ?? '');
      setCompany(user.company ?? '');
      setDepartmentInput(user.department?.name ?? '');
      setAvatar(user.avatar ?? '');
      setSuccess('资料变更申请已提交，等待管理员审批后生效'); setTimeout(() => setSuccess(null), 4000);
    } catch (err) { setError(userFacingMessage(err, '提交失败')); }
    finally { setSaving(false); }
  };

  const handlePasswordSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setPwdError(null); setPwdSuccess(null);
    if (!currentPassword) { setPwdError('请输入当前密码'); return; }
    if (!newPassword) { setPwdError('请输入新密码'); return; }
    if (!isPasswordAcceptable(newPassword)) { setPwdError(`新${PASSWORD_POLICY_MESSAGE}`); return; }
    if (newPassword !== confirmPassword) { setPwdError('两次输入的新密码不一致'); return; }
    setPwdSubmitting(true);
    try {
      await requestPasswordChange({ currentPassword, newPassword });
      setPwdSuccess('申请已提交，等待管理员审批通过后新密码才会生效。');
      setCurrentPassword(''); setNewPassword(''); setConfirmPassword('');
    } catch (err) { setPwdError(userFacingMessage(err, '提交失败')); }
    finally { setPwdSubmitting(false); }
  };

  const pwdStrength = useMemo(() => passwordLevel(newPassword), [newPassword]);

  // 资料字段定义
  const profileFields = [
    { label: '姓名', icon: UserRound, val: displayName, set: setDisplayName, type: 'text', placeholder: '请输入姓名', maxLen: 32 },
    { label: '公司', icon: Building, val: company, set: setCompany, type: 'company', placeholder: '请选择或输入公司名称' },
    { label: '部门', icon: Building2, val: departmentInput, set: setDepartmentInput, type: 'department', placeholder: '输入或选择部门', options: departments },
    { label: '邮箱', icon: Mail, val: email, set: setEmail, type: 'email', placeholder: '请输入邮箱' },
    { label: '手机', icon: Phone, val: phone, set: setPhone, type: 'tel', placeholder: '请输入手机号' },
    { label: '办公位置', icon: MapPin, val: officeLocation, set: setOfficeLocation, type: 'text', placeholder: '如：12楼1205室' },
  ];

  return (
    <div className="flex flex-col gap-4">
      {/* ═══ 左栏：编辑资料 ═══ */}
      <div className="wb-panel flex flex-col p-5">
        <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
          <UserRound size={12} strokeWidth={1.8} className="text-[var(--accent)]" />编辑资料
        </h3>
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
          <Clock size={11} strokeWidth={1.6} />
          所有资料修改均需管理员审批后生效
        </div>

        {/* 头像 — 紧凑水平布局 */}
        <div className="mt-4 flex items-center gap-4">
          <div className="shrink-0">
            {avatar ? (
              <div className="h-[60px] w-[60px] overflow-hidden rounded-[14px]">
                <img src={avatar} alt="头像" className="h-full w-full object-cover" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
              </div>
            ) : (
              <div className="neu-icon-well flex h-[60px] w-[60px] items-center justify-center rounded-[14px]">
                <Camera size={22} className="text-[var(--muted-foreground)] opacity-40" />
              </div>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/*" className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0]; if (!file) return;
              if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { setError('仅支持 JPG/PNG/WebP'); return; }
              if (file.size > 2 * 1024 * 1024) { setError('头像不能超过 2MB'); return; }
              setAvatarUploading(true); setError(null);
              try { setAvatar(await fileToBase64(file)); } catch { setError('图片处理失败'); }
              finally { setAvatarUploading(false); }
            }} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={avatarUploading} className="neu-btn-xs">
            {avatarUploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
            {avatar ? '更换' : '上传'}
          </button>
        </div>

        <hr className="wb-section-rule mt-4" />

        {/* 表单 — 紧凑水平 label-input 布局 */}
        <div className="flex flex-col">
          {profileFields.map((f: any, idx) => (
            <div key={f.label}>
              {idx > 0 && <hr className="wb-section-rule" />}
              <div className="flex items-center gap-3 py-2.5">
                <div className="flex w-[88px] shrink-0 items-center gap-1.5 text-[12px] font-semibold text-[var(--muted-foreground)]">
                  <f.icon size={12} strokeWidth={1.7} />{f.label}
                </div>
                {f.type === 'company' ? (
                  <div className="flex-1">
                    <UnitSearchSelect value={f.val} onChange={f.set} placeholder={f.placeholder} />
                  </div>
                ) : f.type === 'department' ? (
                  // 部门联想输入（2026-11-02 typeahead）：触发器即输入框——workbench-input
                  // 单框与表单其他字段一致（用户裁定去框内嵌套）；聚焦浮出本公司部门
                  // 候选面板，可打字过滤/键盘选/自由输入新部门（提交时找/建）
                  <DepartmentCombobox
                    value={f.val}
                    onChange={f.set}
                    options={f.options}
                    placeholder={f.placeholder}
                  />
                ) : f.type === 'select' ? (
                  <NeuSelect value={f.val} onChange={e => f.set(e.target.value)} className="h-[36px] flex-1 text-[13px]">
                    <option value="">未设置</option>
                    {f.options.map((d: any) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </NeuSelect>
                ) : (
                  <input type={f.type} value={f.val} onChange={e => f.set(e.target.value)} placeholder={f.placeholder} maxLength={f.maxLen} className="neu-input h-[36px] flex-1 py-0 text-[13px]" />
                )}
              </div>
            </div>
          ))}
        </div>

        {/* 提示 + 保存按钮 */}
        {error && <div className="mt-3 rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: 'oklch(0.6 0.18 25 / 0.06)', color: 'var(--danger)' }}><AlertTriangle size={12} className="mr-1.5 inline" />{error}</div>}
        {success && <div className="mt-3 rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: 'oklch(0.7 0.15 155 / 0.08)', color: 'var(--success)' }}><Check size={12} className="mr-1.5 inline" />{success}</div>}

        <div className="mt-4 flex justify-end">
          <button type="button" onClick={handleSave} disabled={saving || !hasChanges} className="neu-btn-primary !h-[36px] !text-[13px]">
            {saving ? <><Loader2 size={14} className="animate-spin" />提交中</> : '提交审批'}
          </button>
        </div>
      </div>

      {/* ═══ 右栏：修改密码 ═══ */}
      <div className="wb-panel flex flex-col p-5">
        <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
          <KeyRound size={12} strokeWidth={1.8} className="text-[var(--accent)]" />修改密码
        </h3>

        <div className="mt-3 flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
          <Clock size={11} strokeWidth={1.6} />
          上次修改：{lastPasswordChangeAt ? `${daysAgo(lastPasswordChangeAt)} 天前` : '暂无记录'}
          <span className="ml-2 text-[var(--muted-foreground)]/60">· 需管理员审批</span>
        </div>

        <hr className="wb-section-rule mt-3" />

        <form id="pwd-form" onSubmit={handlePasswordSubmit} noValidate className="mt-1 flex flex-col">
          {[
            { label: '当前密码', val: currentPassword, set: setCurrentPassword, show: showCurrent, toggle: setShowCurrent, placeholder: '请输入当前密码', auto: 'current-password' as const },
            { label: '新密码', val: newPassword, set: setNewPassword, show: showNew, toggle: setShowNew, placeholder: '至少 8 位，含大写、小写、数字、特殊字符中的 3 种', auto: 'new-password' as const },
            { label: '确认密码', val: confirmPassword, set: setConfirmPassword, show: showConfirm, toggle: setShowConfirm, placeholder: '再次输入新密码', auto: 'new-password' as const },
          ].map((f, idx) => (
            <div key={f.label}>
              {idx > 0 && <hr className="wb-section-rule" />}
              <div className="flex items-center gap-3 py-2.5">
                <div className="flex w-[88px] shrink-0 items-center gap-1.5 text-[12px] font-semibold text-[var(--muted-foreground)]">
                  {f.label}
                </div>
                <div className="relative flex-1">
                  <input type={f.show ? 'text' : 'password'} value={f.val} onChange={e => f.set(e.target.value)} placeholder={f.placeholder} autoComplete={f.auto} className="neu-input h-[36px] w-full py-0 pr-9 text-[13px]" />
                  <button type="button" onClick={() => f.toggle(!f.show)} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] hover:text-[var(--foreground)]" tabIndex={-1}>
                    {f.show ? <EyeOff size={13} strokeWidth={1.5} /> : <Eye size={13} strokeWidth={1.5} />}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </form>

        {/* 密码强度指示器 — 紧凑 */}
        {newPassword && (
          <div className="mt-2 rounded-lg p-3" style={{ backgroundColor: 'oklch(0.55 0.03 258 / 0.04)' }}>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[var(--foreground)]">强度</span>
              <span className="text-[11px] font-bold" style={{ color: PWD_LEVEL_COLOR[pwdStrength] }}>{PASSWORD_LEVEL_LABEL[pwdStrength]}</span>
            </div>
            <div className="mb-2 flex gap-1">
              {PASSWORD_LEVEL_ORDER.map((lv, i) => <div key={lv} className="h-1 flex-1 rounded-full transition-colors duration-200" style={{ backgroundColor: i <= PASSWORD_LEVEL_ORDER.indexOf(pwdStrength) ? PWD_LEVEL_COLOR[pwdStrength] : 'oklch(0.55 0.01 258 / 0.08)' }} />)}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5">
              {STRENGTH_CHECKS.map(c => {
                const passed = c.test(newPassword);
                return <span key={c.key} className="inline-flex items-center gap-1 text-[10px]" style={{ color: passed ? 'var(--success)' : 'var(--muted-foreground)' }}>{passed ? <Check size={9} strokeWidth={2.5} /> : <X size={9} strokeWidth={2} />}{c.label}</span>;
              })}
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold" style={{ color: isPasswordAcceptable(newPassword) ? 'var(--success)' : 'var(--danger)' }}>
                {isPasswordAcceptable(newPassword) ? <Check size={9} strokeWidth={2.5} /> : <X size={9} strokeWidth={2} />}须达「中」及以上
              </span>
            </div>
          </div>
        )}

        {pwdError && <div className="mt-3 rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: 'oklch(0.6 0.18 25 / 0.06)', color: 'var(--danger)' }}><AlertTriangle size={12} className="mr-1.5 inline" />{pwdError}</div>}
        {pwdSuccess && <div className="mt-3 rounded-lg px-3 py-2 text-[12px]" style={{ backgroundColor: 'oklch(0.7 0.15 155 / 0.08)', color: 'var(--success)' }}><Check size={12} className="mr-1.5 inline" />{pwdSuccess}</div>}

        <div className="mt-4 flex justify-end">
          {/* 与左栏「提交审批」一致：无内容（任一项未填）时置灰，避免点击后才报「请输入…」 */}
          <button type="submit" form="pwd-form" disabled={pwdSubmitting || !currentPassword || !newPassword || !confirmPassword} className="neu-btn-primary !h-[36px] !text-[13px]">
            {pwdSubmitting ? <><Loader2 size={14} className="animate-spin" />提交中</> : '提交审批'}
          </button>
        </div>
      </div>
    </div>
  );
}
