'use client';

import { useEffect, useState } from 'react';
import { Crown, Building2 } from 'lucide-react';
import { StatusBadge } from '@/components/workbench';
import { getProjectInvitations } from '@/lib/api/expert';
import { fetchPmBidProjectRefs } from '@/lib/api/project-management';

/**
 * 项目名册展示件（2026-11-16 自 project-detail-panel 抽出共用）：评审专家名单表 +
 * 参与供应商名单列表——纯展示（2026-11-13 用户裁定：项目基本信息两处不允许编辑）。
 * 消费方：项目管理详情面板、采购台账详情展开区（统一两处呈现）。
 */

export const cleanMulti = (v?: string | null): string => {
  if (!v?.trim()) return '—';
  const seen = new Set<string>();
  const items: string[] = [];
  for (const raw of v.replace(/[（）()]/g, '').split(/[、，,;；]/)) {
    const t = raw.trim();
    if (t && !seen.has(t)) { seen.add(t); items.push(t); }
  }
  return items.length ? items.join('、') : '—';
};

type LiveExpertRow = {
  id: string; expertName: string; major: string; expertRole: string; invitationStatus: string;
  isLead?: boolean; source?: string | null; createdAt?: string;
  title?: string | null; employer?: string | null;
  rsvpRespondedAt?: string | null; invitationActorType?: string | null;
};

export function ExpertInfoField({ value, bidProjectId, pmItemId }: { value: string | null | undefined; bidProjectId?: string | null; /** 无显式投标项目 id 时按项目管理 id 只读解析（最高轮）——台账展开区用 */ pmItemId?: string | null }) {
  // 2026-11-12 用户裁定：项目基本信息·评审专家名单不允许编辑——纯展示名单表（名单维护走
  // 专家抽取/替换/补抽流程）。2026-12-04 起 bidProjectId 存在时改实时名册（邀请接口同源，
  // 与开标确认「专家确认情况」同口径：全名册原位、婉拒=无法到场/已婉拒、补抽/组长徽章）——
  // 此前渲染 expertInfo 文本快照，仅替换时重建，代回应/补抽/婉拒全部滞后。
  const [liveExperts, setLiveExperts] = useState<LiveExpertRow[] | null>(null);
  const [liveSeats, setLiveSeats] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    // 数据源解析（A2 2026-12-04）：优先显式 bidProjectId；否则凭 pmItemId 只读解析各轮引用
    // （fetchPmBidProjectRefs 只查不建），取最高轮（=当前轮）——台账展开区与详情面板同源实时。
    const resolve = async (): Promise<string | null> => {
      if (bidProjectId) return bidProjectId;
      if (!pmItemId) return null;
      try {
        const refs = await fetchPmBidProjectRefs(pmItemId);
        if (!alive || refs.length === 0) return null;
        return refs.reduce((a, b) => (b.round > a.round ? b : a)).id;
      } catch { return null; }
    };
    void resolve().then(bpId => {
      if (!alive || !bpId) { setLiveExperts(null); return; }
      getProjectInvitations(bpId)
        .then(d => { if (alive) { setLiveExperts(d.experts ?? []); setLiveSeats(d.committeeSeats ?? null); } })
        .catch(() => { if (alive) setLiveExperts(null); });
    });
    return () => { alive = false; };
  }, [bidProjectId, pmItemId]);
  const hasValue = value !== null && value !== undefined && value !== '';

  // Parse experts from a pipe-delimited string: "姓名|公司|专业|职称|角色" per line（第二列
  // 2026-11-26 用户裁定=所属公司，写入端 User.company 快照优先/部门回退）。续行合并
  //（2026-10-27 实录：存量多值专业含换行拆出假行）——不足 4 竖线的行与下一行顿号续接凑齐 5
  // 字段才出记录；写入侧已清杀字段内换行，此为存量兜底。
  const parseExperts = (raw: string | null | undefined) => {
    if (!raw || !raw.trim()) return [];
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    const records: string[] = [];
    let buf = '';
    for (let i = 0; i < lines.length; i++) {
      buf = buf ? `${buf}、${lines[i]}` : lines[i];
      if ((buf.match(/\|/g) || []).length >= 4 || i === lines.length - 1) { records.push(buf); buf = ''; }
    }
    if (buf) records.push(buf);
    return records.map(line => {
      const parts = line.split('|');
      return {
        name: (parts[0] ?? '').trim(),
        company: (parts[1] ?? '').trim(),
        specialty: (parts[2] ?? '').trim(),
        title: (parts[3] ?? '').trim(),
        role: (parts[4] ?? '').trim(),
      };
    });
  };

  const experts = parseExperts(hasValue ? String(value) : null);

  // 实时名册行（2026-12-04 用户口径：只显示最终的正选和候补——婉拒/无法到场者不列）：
  // 正选在前（行创建序）、候补在后；角色含补抽；状态列=确认参加/待回复(待命)
  const liveSorted = liveExperts
    ? liveExperts
        .filter(e => e.invitationStatus !== 'declined')
        .sort((a, b) =>
          (a.expertRole === '正选' ? 0 : 1) - (b.expertRole === '正选' ? 0 : 1)
          || new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime())
    : null;

  return (
    <div>
      <div className="flex items-center gap-3 mb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">评审专家名单</span>
        {liveSorted && (
          <span className="ml-auto text-[10px] font-semibold text-[color:var(--muted-foreground)]">
            在册 {liveSorted.filter(e => e.expertRole === '正选').length}{liveSeats != null ? ` / 席位 ${liveSeats}` : ''}
          </span>
        )}
      </div>
      {liveSorted ? (
        <div className="overflow-x-auto rounded-[10px]" style={{ background: 'oklch(1 0 0 / 0.3)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
          <table className="neu-table w-full min-w-[560px]">
            <thead>
              <tr>
                <th className="text-center" style={{ width: 24 }}>#</th>
                <th className="text-center" style={{ width: '20%', minWidth: 110 }}>专家</th>
                <th className="text-center">公司</th>
                <th className="text-center">专业</th>
                <th className="text-center">职称</th>
                <th className="text-center" style={{ width: 84 }}>角色</th>
                <th className="text-center" style={{ width: 84 }}>状态</th>
              </tr>
            </thead>
            <tbody>
              {liveSorted.map((e, i) => (
                <tr key={e.id} style={e.invitationStatus === 'declined' ? { opacity: 0.72 } : undefined}>
                  <td className="text-center tabular-nums" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{i + 1}</td>
                  <td className="font-medium text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--foreground)', verticalAlign: 'top' }}>
                    <span className="inline-flex items-center gap-1">{e.expertName}{e.isLead ? <span title="评审组长"><Crown size={12} className="text-[#7c3aed]" aria-label="评审组长" /></span> : null}</span>
                  </td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(e.employer)}</td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(e.major)}</td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(e.title)}</td>
                  <td style={{ paddingTop: 6, paddingBottom: 6, verticalAlign: 'top' }}>
                    {e.source === 'RE_EXTRACT' ? <StatusBadge tone="purple">补抽</StatusBadge>
                      : e.expertRole === '候补' ? <StatusBadge tone="orange">候补</StatusBadge>
                      : <StatusBadge tone="blue">正选</StatusBadge>}
                  </td>
                  <td style={{ paddingTop: 6, paddingBottom: 6, verticalAlign: 'top' }}>
                    <div className="flex flex-col items-center gap-0.5">
                      {e.invitationStatus === 'confirmed' ? <StatusBadge tone="green">确认参加</StatusBadge>
                        : e.invitationStatus === 'declined' ? (e.expertRole === '候补' ? <StatusBadge tone="gray">已婉拒</StatusBadge> : <StatusBadge tone="red">无法到场</StatusBadge>)
                        : <StatusBadge tone="blue">{e.expertRole === '候补' ? '待命' : '待回复'}</StatusBadge>}
                      {e.rsvpRespondedAt && (
                        <span className="text-[10px] leading-4 text-[color:var(--muted-foreground)] tabular-nums">
                          {e.invitationActorType === 'STAFF' ? '代回应于' : e.invitationActorType === 'SYSTEM' ? '系统于' : '回执于'}{' '}
                          {new Date(e.rsvpRespondedAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : hasValue && experts.length > 0 ? (
        <div className="overflow-x-auto rounded-[10px]" style={{ background: 'oklch(1 0 0 / 0.3)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
          <table className="neu-table w-full min-w-[500px]">
            <thead>
              <tr>
                <th className="text-center" style={{ width: 24 }}>#</th>
                <th className="text-center" style={{ width: '22%', minWidth: 120 }}>专家</th>
                <th className="text-center">公司</th>
                <th className="text-center">专业</th>
                <th className="text-center">职称</th>
                <th className="text-center" style={{ width: 80 }}>角色</th>
              </tr>
            </thead>
            <tbody>
              {experts.map((expert, i) => (
                <tr key={i}>
                  <td className="text-center tabular-nums" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{i + 1}</td>
                  <td className="font-medium text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--foreground)', verticalAlign: 'top' }}>
                    <span className="inline-flex items-center gap-1">{expert.name}{(expert as any).role?.includes('组长') ? <span title="评审组长"><Crown size={12} className="text-[#7c3aed]" aria-label="评审组长" /></span> : null}</span>
                  </td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(expert.company)}</td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(expert.specialty)}</td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, fontSize: 13, color: 'var(--muted-foreground)', verticalAlign: 'top' }}>{cleanMulti(expert.title)}</td>
                  <td className="text-center" style={{ paddingTop: 6, paddingBottom: 6, verticalAlign: 'top' }}>{((expert as any).role === '候补' || (expert as any).role === '补选') ? <StatusBadge tone="orange">候补</StatusBadge> : ((expert as any).role ? <StatusBadge tone="blue">正选</StatusBadge> : null)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-sm text-[color:var(--muted-foreground)]/50">待补充</div>
      )}
    </div>
  );
}

export function BiddingUnitsField({ label, value, rows, emptyText }: {
  label: string;
  value: string | number | null | undefined;
  /** 结构化行（2026-11-26 公告型供应商参与）：提供时优先生效——供应商名 + 右侧状态徽章
   *  （确认参与/已投递标书）；null=未加载回落 value 字符串路径，空数组=已加载无符合者 */
  rows?: { name: string; status?: string; tone?: 'blue' | 'green' }[] | null;
  /** rows 为空数组时的空态文案（默认「待补充」） */
  emptyText?: string;
}) {
  // 2026-11-12 用户裁定：项目基本信息·供应商参与/邀请不允许编辑——编辑弹窗与增删行机器
  // 整体移除，纯展示名单（参与名单=公告自动收集∪项目登记；邀请名单走供应商邀请流程卡）
  const hasValue = value !== null && value !== undefined && value !== '';
  const units = hasValue ? String(value).split(/[、,\n]/).filter(u => u.trim()) : [];
  // 行数与序号以生效路径为准：rows 优先，否则按 value 拆分
  const effective: { name: string; status?: string; tone?: 'blue' | 'green' }[] =
    rows ?? units.map((unit) => ({ name: unit.trim() }));
  const useRows = rows != null;

  return (
    <div>
      <div className="flex items-center gap-3 mb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">{label}</span>
      </div>
      {effective.length > 0 ? (
        <div className="space-y-1.5">
          {effective.map((unit, i) => (
            <div
              key={i}
              className="flex items-center gap-2 rounded-[10px] px-3 py-2 text-sm text-[color:var(--foreground)]"
              style={{
                background: 'color-mix(in oklch, var(--accent) 4%, oklch(1 0 0 / 0.5))',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.55), 1px 1px 2px oklch(0.55 0.03 258 / 0.06)',
              }}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[9px] font-bold text-white tabular-nums"
                style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' }}>
                {i + 1}
              </span>
              <Building2 size={13} className="shrink-0 text-[color:var(--accent)]" />
              <span className="min-w-0 truncate">{unit.name}</span>
              {useRows && unit.status && (
                <span className="ml-auto shrink-0"><StatusBadge tone={unit.tone ?? 'blue'}>{unit.status}</StatusBadge></span>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="text-sm text-[color:var(--muted-foreground)]/50">{useRows ? (emptyText ?? '待补充') : '待补充'}</div>
      )}
    </div>
  );
}
