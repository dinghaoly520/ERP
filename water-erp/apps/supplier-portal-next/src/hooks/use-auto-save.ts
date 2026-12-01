"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 表单本地自动保存（localStorage 草稿）— 移植自 Vue useAutoSave composable。
 * key：草稿键（通常含 projectId）；data：被监听的表单对象（每次渲染传入最新引用）。
 * 深比较走 JSON.stringify，无变化不落盘；debounce 后写入 { v:1, ts, data }。
 * 哪些变化算「新改动」由 judgeAutoSave 判：自动保存刚启用（挂载后第一次，或停用后恢复）时
 * 的内容是读来的，记作基线，不落盘。
 */
const PREFIX = "supplier_draft:";

interface Blob<T> {
  v: 1;
  ts: number;
  data: T;
}

function readBlob<T>(key: string): Blob<T> | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.ts === "number" && parsed.data) return parsed as Blob<T>;
    return null;
  } catch {
    return null;
  }
}

/** 落盘判定用的状态（每个 useAutoSave 实例一份） */
export interface AutoSaveBaseline {
  /** 上一次判过的表单内容（JSON）；null = 还没记过 */
  lastJson: string | null;
  /** 上一次判定时自动保存是否启用 */
  wasEnabled: boolean;
  /** 清除草稿后置真：吞掉紧接着的第一次变化 */
  suppressNext: boolean;
}

/** off = 自动保存未启用；baseline = 刚启用，记基线；swallowed = 清除草稿后的第一次变化；unchanged = 内容没变；save = 落盘 */
export type AutoSaveVerdict = "off" | "baseline" | "swallowed" | "unchanged" | "save";

/** 自动保存每次重跑时的判定——纯函数，不依赖 React，便于单测。
 *  未启用期间什么都不记，下一次启用以当时的内容为基线：页面把读来的表单文字回填之后
 *  再启用自动保存，回填的内容就不会被当成新改动存成本地草稿。 */
export function judgeAutoSave(b: AutoSaveBaseline, enabled: boolean, json: string): AutoSaveVerdict {
  if (!enabled) {
    b.wasEnabled = false;
    return "off";
  }
  if (!b.wasEnabled) {
    b.wasEnabled = true;
    b.lastJson = json;
    return "baseline";
  }
  if (b.suppressNext) {
    b.suppressNext = false;
    b.lastJson = json;
    return "swallowed";
  }
  if (json === b.lastJson) return "unchanged";
  b.lastJson = json;
  return "save";
}

export interface UseAutoSaveReturn {
  lastSavedAt: number | null;
  storedAt: number | null;
  hasDraft: boolean;
  dirty: boolean;
  restoreDraft: () => unknown | null;
  clearDraft: () => void;
  markClean: () => void;
}

export function useAutoSave<T extends object>(
  key: string,
  data: T,
  options: { debounce?: number; enabled?: boolean } = {},
): UseAutoSaveReturn {
  const debounce = options.debounce ?? 800;
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [storedAt, setStoredAt] = useState<number | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [dirty, setDirty] = useState(false);

  // 初次挂载：检查已有草稿
  useEffect(() => {
    const existing = readBlob<T>(key);
    if (existing) {
      setStoredAt(existing.ts);
      setHasDraft(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const baseline = useRef<AutoSaveBaseline>({ lastJson: null, wasEnabled: false, suppressNext: false });

  useEffect(() => {
    const json = JSON.stringify(data);
    if (judgeAutoSave(baseline.current, options.enabled !== false, json) !== "save") return;
    setDirty(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const ts = Date.now();
      try {
        localStorage.setItem(PREFIX + key, JSON.stringify({ v: 1, ts, data: JSON.parse(json) }));
      } catch { /* 存储满等异常静默 */ }
      setLastSavedAt(ts);
      setStoredAt(ts);
      setHasDraft(true);
    }, debounce);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, JSON.stringify(data), options.enabled, debounce]);

  const restoreDraft = useCallback((): unknown | null => {
    const blob = readBlob<T>(key);
    return blob ? blob.data : null;
  }, [key]);

  const clearDraft = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    baseline.current.suppressNext = true; // 清除后表单清空的回写不制造幻影草稿
    try {
      localStorage.removeItem(PREFIX + key);
    } catch { /* ignore */ }
    setHasDraft(false);
    setStoredAt(null);
    setDirty(false);
  }, [key]);

  const markClean = useCallback(() => setDirty(false), []);

  return { lastSavedAt, storedAt, hasDraft, dirty, restoreDraft, clearDraft, markClean };
}
