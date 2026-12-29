'use client';

import type { CSSProperties, FocusEvent, KeyboardEvent } from 'react';
import {
  MONITORED_OPENING_ADDRESSES,
  isMonitoredOpeningAddress,
  suggestMonitoredOpeningAddress,
} from '@water-erp/shared';

/**
 * 开标地点输入 + 「视频监控」红标（2026-12-29 开标地点监控联动）。
 *
 * 识别「配备视频监控的开标地点」（清单在 @water-erp/shared 单源）：
 * - 值精确匹配内置地址 → 输入框旁常驻红色「视频监控」徽标；
 * - 相似不等        → 下一行提示「检测到相似地址，是否采用规范地址「…」？」+「采用」按钮，点击写入规范全称；
 * - 值为空          → 下一行列出可直接选用的内置地址（点击即填入）；
 * - 其余            → 不额外渲染。
 *
 * 徽标只认 isMonitoredOpeningAddress（与监控闸同一把尺）；模糊匹配只用于提示采用，
 * 相似说法换不来监控权限——这是 spec §11 的铁律，勿在此放宽。
 *
 * 纯受控、无内部状态。onFocus/onBlur/onKeyDown/disabled 原样透传到 <input>，
 * 宿主表单（样本保存、焦点跟踪、忙碌锁）的既有行为不受影响。
 * className 只落在 <input> 上；纵向间距请加在外层容器——徽标按输入框垂直居中对齐，
 * 输入框自带 margin-top 会让徽标偏移。
 */

/** 徽标文案（spec §11 用户裁定；与清单各条目的 badge 一致） */
const MONITORED_BADGE_TEXT = '视频监控';

/** 地址命中内置监控地点时渲染红色徽标，否则不渲染——供输入框旁与各处列表行共用 */
export function MonitoredAddressBadge({
  address,
  label = MONITORED_BADGE_TEXT,
}: {
  address: string;
  label?: string;
}) {
  if (!isMonitoredOpeningAddress(address)) return null;
  return (
    <span
      className="wb-status-pill shrink-0"
      style={{ '--tone': 'var(--danger)' } as CSSProperties}
    >
      <span className="wb-status-pill-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export function OpeningLocationInput({
  value,
  onChange,
  placeholder,
  id,
  className,
  disabled,
  onFocus,
  onBlur,
  onKeyDown,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  id?: string;
  /** 落在 <input> 上；缺省 :3005 标准表单输入框 */
  className?: string;
  disabled?: boolean;
  onFocus?: (event: FocusEvent<HTMLInputElement>) => void;
  onBlur?: (event: FocusEvent<HTMLInputElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const exact = isMonitoredOpeningAddress(value);
  const suggestion = exact ? null : suggestMonitoredOpeningAddress(value);
  const showCandidates = !value.trim();

  return (
    <div>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="text"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
          className={`${className ?? 'workbench-input w-full'} min-w-0 flex-1`}
        />
        {exact && <MonitoredAddressBadge address={value} />}
      </div>

      {showCandidates && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
          <span>可直接选用：</span>
          {MONITORED_OPENING_ADDRESSES.map((m) => (
            <button
              key={m.address}
              type="button"
              disabled={disabled}
              onClick={() => onChange(m.address)}
              className="neu-btn-xs"
            >
              {m.address}
              <MonitoredAddressBadge address={m.address} label={m.badge} />
            </button>
          ))}
        </div>
      )}

      {suggestion && (
        <div
          role="status"
          className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]"
        >
          <span>
            检测到相似地址，是否采用规范地址「
            <span className="font-medium text-[var(--foreground)]">{suggestion}</span>
            」？该地点配备视频监控
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange(suggestion)}
            className="neu-btn-xs"
          >
            采用
          </button>
        </div>
      )}
    </div>
  );
}
