/**
 * 现场监控管理接口封装（:3005 /site-monitor 页面专用）。
 * 后端：apps/api/src/site-monitor/site-monitor-admin.controller.ts（登录 + 内部角色 staff/leader/admin；
 * 签发面按登录人公司隔离、摄像机为平台级资源）。契约由 e2e test/site-monitor.e2e-spec.ts 钉住。
 * spec：docs/superpowers/specs/2026-12-29-site-monitor-design.md §6.1 / §7.3
 */
import { api } from '../api';

export interface MonitorCameraRow {
  id: string; name: string; host: string; username: string;
  channelMain: number; channelSub: number; enabled: boolean; sortOrder: number; createdAt: string;
}
/** 项目行：monitorable=开标地点在内置监控场所（服务端按公告值/公司默认条目判定，spec §11.3）——可签发、观看端有画面 */
export interface MonitorProjectOption { id: string; projectCode: string; name: string; stage: string; monitorable: boolean }
export interface MonitorTokenRow {
  id: string; projectId: string; projectCode: string | null; projectName: string | null; note: string;
  createdByName: string; expiresAt: string; revokedAt: string | null; lastViewAt: string | null; viewCount: number;
}
export interface IssueResult { id: string; path: string; expiresAt: string }
export interface AccessLogRow { id: string; cameraId: string | null; action: string; ip: string; createdAt: string }

export type CameraFormValues = {
  name: string; host: string; username: string; password?: string;
  channelMain?: number; channelSub?: number; sortOrder?: number;
};

export const siteMonitorApi = {
  listCameras: () => api.get<MonitorCameraRow[]>('/site-monitor/cameras'),
  createCamera: (data: CameraFormValues) => api.post<MonitorCameraRow>('/site-monitor/cameras', data),
  updateCamera: (id: string, data: Partial<CameraFormValues> & { enabled?: boolean }) => api.patch<MonitorCameraRow>(`/site-monitor/cameras/${id}`, data),
  deleteCamera: (id: string) => api.delete<{ ok: boolean }>(`/site-monitor/cameras/${id}`),
  testCamera: (id: string) => api.post<{ ok: boolean; contentType: string; sizeBytes: number }>(`/site-monitor/cameras/${id}/test`, {}),
  /** 关键词按编号/名称包含匹配（服务端搜索，最近 50 条）；不传 = 最近更新的 50 条 */
  listProjects: (keyword?: string) => api.get<MonitorProjectOption[]>(`/site-monitor/projects${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''}`),
  issueToken: (data: { projectId: string; note: string; ttlHours: number }) => api.post<IssueResult>('/site-monitor/tokens', data),
  listTokens: () => api.get<MonitorTokenRow[]>('/site-monitor/tokens'),
  revokeToken: (id: string) => api.post<{ ok: boolean }>(`/site-monitor/tokens/${id}/revoke`, {}),
  accessLog: (id: string) => api.get<AccessLogRow[]>(`/site-monitor/tokens/${id}/access-log`),
};
