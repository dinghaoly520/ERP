'use client';

import { ChevronDown, ChevronRight } from 'lucide-react';
import type { OperationLogRow } from '@/lib/api/operation-log';
import {
  OPERATION_LOG_COLUMNS, handlerLabelOf, operationLabelOf, portalNameOf, projectFilterKey, projectOf, projectText, roleLabelOf,
} from '@/lib/operation-log-view';
import { CopyIconButton } from '@/components/copy-icon-button';

/**
 * 操作日志行（任务 11 六列布局）：主行 = 展开箭头 + 操作/用户/来源/状态/耗时/时间，
 * 展开行 = 查询串/处理位置/请求号/Referer/UA/错误 + 参数。行组件不持有展开状态，
 * 由 tab 传入（expandedId 与分页同生命周期，翻页即收起）。
 * 操作列里动作与方法之间多一行项目（设计稿 2026-12-08-log-project-label 5.6）：
 * 网址里带项目主键的请求，日志行里存了项目的编号与名称；点编号按它筛（onFilterProject），不带动行的展开。
 */
export function OperationLogTableRow({ row, expanded, onToggle, onFilterProject }: {
  row: OperationLogRow;
  expanded: boolean;
  onToggle: () => void;
  onFilterProject: (keyword: string) => void;
}) {
  const actionLabel = operationLabelOf(row);
  // 无中文动作时退回处理位置（灰色弱化），两者皆无则只渲染方法+路径行
  const primary = actionLabel ?? handlerLabelOf(row);
  const requestId = row.meta?.requestId;
  const project = projectOf(row);

  return (
    <>
      <tr
        className="row-clickable"
        onClick={onToggle}
        title={expanded ? '收起详情' : '展开详情（参数 / UA / 错误）'}
      >
        <td>
          {expanded
            ? <ChevronDown size={13} className="text-[var(--muted-foreground)]" />
            : <ChevronRight size={13} className="text-[var(--muted-foreground)]" />}
        </td>
        <td>
          <div className="flex flex-col gap-0.5">
            {primary && (
              <div className={`text-[0.78rem] font-semibold ${actionLabel ? '' : 'text-[var(--muted-foreground)]'}`}>
                {primary}
              </div>
            )}
            {project && (
              // 这一行有上限（与下面路径的上限相同）：这张表是自动布局，没有上限的话长名称会把「操作」列撑宽，省略号永远出不来
              <div className="flex max-w-[280px] min-w-0 items-center gap-1.5">
                {/* 名称先缩：放不下的末尾打省略号，悬浮看全称。编号不跟着缩，但旁边有名称时至多 184 像素——给名称留出位置 */}
                <button
                  type="button"
                  className={`shrink-0 cursor-pointer truncate text-left font-mono text-[0.7rem] font-bold text-[var(--foreground)] transition-colors hover:text-[var(--accent)] hover:underline ${project.code && project.name ? 'max-w-[184px]' : 'max-w-[280px]'}`}
                  title="只看这个项目的记录"
                  onClick={(e) => { e.stopPropagation(); onFilterProject(projectFilterKey(project)); }}
                >
                  {projectFilterKey(project)}
                </button>
                {project.code && project.name && (
                  <span className="min-w-0 truncate text-[0.72rem]" title={project.name}>{project.name}</span>
                )}
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 rounded-md border px-1 py-px font-mono text-[0.68rem] font-bold">
                {row.method}
              </span>
              <span
                className="inline-block max-w-[280px] truncate align-baseline font-mono text-[0.72rem]"
                title={`${row.path}${row.query ? `?${row.query}` : ''}`}
              >
                {row.path}
              </span>
            </div>
          </div>
        </td>
        <td>
          <div className="flex flex-col gap-0.5">
            <span className="text-[0.78rem] font-semibold">{row.displayName || row.username || '匿名'}</span>
            {row.username && (
              <span className="text-[0.72rem] text-[var(--muted-foreground)]">{row.username} · {roleLabelOf(row.role)}</span>
            )}
          </div>
        </td>
        <td>
          <div className="flex flex-col gap-0.5">
            <span className="text-[0.75rem]">{portalNameOf(row) ?? '—'}</span>
            <span className="font-mono text-[0.7rem] text-[var(--muted-foreground)]">{row.ipAddress ?? '—'}</span>
          </div>
        </td>
        <td>
          <div className="flex flex-col gap-0.5">
            <span className={`font-mono text-[0.75rem] font-bold tabular-nums ${statusColor(row.statusCode)}`}>
              {row.statusCode}
            </span>
            {requestId ? (
              <span className="flex items-center gap-1">
                <span className="font-mono text-[0.7rem] text-[var(--muted-foreground)]">{requestId}</span>
                <CopyIconButton value={requestId} label="请求号" successHint="可到控制台按此号搜索" />
              </span>
            ) : (
              <span className="text-[0.7rem] text-[var(--muted-foreground)]">—</span>
            )}
          </div>
        </td>
        <td>
          <span className={`font-mono text-[0.72rem] tabular-nums ${row.durationMs > 1000 ? 'text-[var(--warning)]' : 'text-[var(--muted-foreground)]'}`}>
            {row.durationMs}ms
          </span>
        </td>
        <td className="font-mono text-[0.72rem] tabular-nums">{fmtTime(row.createdAt)}</td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={OPERATION_LOG_COLUMNS}>
            <div className="grid gap-2 px-1 py-2 text-left sm:grid-cols-2">
              <div className="space-y-2">
                {project && <DetailItem label="项目" value={projectText(project) ?? '—'} />}
                <DetailItem label="查询串" value={row.query || '—'} mono />
                <DetailItem label="处理位置" value={[handlerLabelOf(row), row.meta?.route].filter(Boolean).join(' · ') || '—'} mono />
                <DetailItem label="请求号" value={requestId || '—'} mono />
                <DetailItem label="Referer" value={row.referer || '—'} mono />
                <DetailItem label="User-Agent" value={row.userAgent || '—'} mono />
                {row.error && (
                  <DetailItem label="错误信息" value={row.error} mono danger />
                )}
              </div>
              <div className="space-y-2">
                <div>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">
                    参数（密码、令牌、验证码已隐藏）
                  </div>
                  <pre className="neu-pre max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-[12px] p-3 font-mono text-[0.68rem] leading-relaxed text-[var(--foreground)]">
{row.body == null ? '—' : JSON.stringify(row.body, null, 2)}
                  </pre>
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/** 状态码着色（自旧 operation-log-tab 原样搬入，口径不变） */
function statusColor(code: number): string {
  if (code >= 500) return 'text-[var(--danger)]';
  if (code >= 400) return 'text-[var(--warning)]';
  return 'text-[var(--success)]';
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function DetailItem({ label, value, mono, danger }: { label: string; value: string; mono?: boolean; danger?: boolean }) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">{label}</div>
      <div className={`break-all text-[0.72rem] ${mono ? 'font-mono' : ''} ${danger ? 'text-[var(--danger)]' : 'text-[var(--foreground)]'}`}>
        {value}
      </div>
    </div>
  );
}
