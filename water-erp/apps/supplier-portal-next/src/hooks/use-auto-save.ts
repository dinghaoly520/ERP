"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 表单本地自动保存（localStorage 草稿）— 移植自 Vue useAutoSave composable。
 * key：草稿键（通常含 projectId）；data：被监听的表单对象（每次渲染传入最新引用）。
 * 深比较走 JSON.stringify，无变化不落盘；debounce 后写入 { v:1, ts, data }。
 * 哪些变化算「新改动」由 judgeAutoSave 判：自动保存刚启用（挂载后第一次，或停用后恢复）时
 * 的内容是读来的，记作基线，不落盘。
 *
 * 两个「不要这份草稿」的动作别混用（本地票 136f）：
 *  · discardDraft——恢复提示上的「丢弃」：表单不动，只丢打开页面时读到的那一份；
 *  · clearDraft——调用方随后会清空表单（删除草稿）、回填表单（补正）或离开页面（提交成功）：清空、回填的那一下不存。
 *    清空（回填）表单要和它在同一段同步代码里——中间隔一次等待，那一下会被当成新改动存起来。
 *
 * 恢复提示还开着的时候（「检测到本地草稿，是否恢复？」）先不自动保存（暂停落盘）：
 * 不然用户没点「恢复草稿」「丢弃」、直接开始填，0.8 秒后旧草稿就被新内容盖掉，提示条上还挂着旧时间。
 * 用户一开始填，页面就把提示收起（useDismissRecoveryWhenDataChanges）——等于替用户选了不恢复，之后照常自动保存。
 * 两个页面（提交页、注册页）同一口径：自动保存传 paused: 提示开没开，再挂上那个收起的副作用，两处看同一份表单内容。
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
  /** 清除草稿后置真：调用方清空表单的那一下不存；表单没被清空，下一次判定就撤掉 */
  suppressNext: boolean;
}

/** off = 自动保存未启用；baseline = 刚启用，记基线；paused = 恢复提示还开着，暂停落盘；swallowed = 清除草稿后表单被清空的那一下；unchanged = 内容没变；save = 落盘 */
export type AutoSaveVerdict = "off" | "baseline" | "paused" | "swallowed" | "unchanged" | "save";

/** 自动保存每次重跑时的判定——纯函数，不依赖 React，便于单测。
 *  未启用期间什么都不记，下一次启用以当时的内容为基线：页面把读来的表单文字回填之后
 *  再启用自动保存，回填的内容就不会被当成新改动存成本地草稿。
 *  paused（恢复提示还开着）：这期间不判、「上一次判过的内容」也不动——提示收起之后，比提示出现之前变了的那一下才是新改动。
 *  只用在恢复提示上（提示只在页面读内容的时候出现，那时没有保存在途）。 */
export function judgeAutoSave(b: AutoSaveBaseline, enabled: boolean, json: string, paused = false): AutoSaveVerdict {
  if (!enabled) {
    b.wasEnabled = false;
    return "off";
  }
  if (!b.wasEnabled) {
    b.wasEnabled = true;
    b.lastJson = json;
    b.suppressNext = false; // 基线是启用时的内容，之后的变化都是用户的：之前留下的「吞掉下一次」作废
    return "baseline";
  }
  // 恢复提示还开着（用户还没选「恢复草稿」或「丢弃」）：先不判，基线不动。
  // 排在记基线之后：刚启用就处在暂停中（页面读完内容才出提示、才启用），启用时的内容先记作基线
  if (paused) return "paused";
  if (b.suppressNext) {
    b.suppressNext = false;
    if (json === b.lastJson) return "unchanged"; // 清除草稿时表单没被清空：没什么可吞的，标记当场撤掉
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
  /** 恢复提示上的「丢弃」：丢掉打开页面时读到的那份草稿。表单、在途的保存、未保存标记都不动 */
  discardDraft: () => void;
  /** 清除草稿。调用方随后会清空表单（删除草稿）、回填表单（补正）或离开页面（提交成功）——清空、回填的那一下不会被存成新草稿，
   *  但要和它在同一段同步代码里（中间不能有等待）；未保存标记和「已自动保存」一并清掉 */
  clearDraft: () => void;
  markClean: () => void;
}

export function useAutoSave<T extends object>(
  key: string,
  data: T,
  options: {
    debounce?: number;
    /** false = 停用：这期间什么都不记，再启用时以当时的内容为基线 */
    enabled?: boolean;
    /** true = 暂停落盘（恢复提示还开着）：这期间不存、不标未保存；提示收起之后，比暂停之前变了的那一下才算新改动 */
    paused?: boolean;
  } = {},
): UseAutoSaveReturn {
  const debounce = options.debounce ?? 800;
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [storedAt, setStoredAt] = useState<number | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [dirty, setDirty] = useState(false);
  // 清除草稿的次数：清除草稿时加一，落盘副作用跟着重跑一次，才知道表单有没有被清空
  const [clearTick, setClearTick] = useState(0);

  // 打开页面时读到的那一份草稿的存储时间——之后自动保存写过，浏览器里存着的就不是它了
  const foundTsRef = useRef<number | null>(null);

  // 初次挂载：检查已有草稿
  useEffect(() => {
    const existing = readBlob<T>(key);
    foundTsRef.current = existing ? existing.ts : null;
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
    if (judgeAutoSave(baseline.current, options.enabled !== false, json, options.paused === true) !== "save") return;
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
  }, [key, JSON.stringify(data), options.enabled, debounce, clearTick, options.paused]);

  const restoreDraft = useCallback((): unknown | null => {
    const blob = readBlob<T>(key);
    return blob ? blob.data : null;
  }, [key]);

  /** 只丢打开页面时读到的那一份。之后自动保存已经写过的话，浏览器里存的是用户这次填的内容，不删；
   *  有保存在途的话照常落盘。表单、未保存标记、「已自动保存」都不动——和读到的那份旧草稿无关 */
  const discardDraft = useCallback(() => {
    const current = readBlob<T>(key);
    if (!current || current.ts !== foundTsRef.current) return;
    try {
      localStorage.removeItem(PREFIX + key);
    } catch { /* ignore */ }
    setHasDraft(false);
    setStoredAt(null);
  }, [key]);

  const clearDraft = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    baseline.current.suppressNext = true; // 清除后表单清空的回写不制造幻影草稿
    foundTsRef.current = null;
    try {
      localStorage.removeItem(PREFIX + key);
    } catch { /* ignore */ }
    setHasDraft(false);
    setStoredAt(null);
    setDirty(false);
    setLastSavedAt(null); // 草稿清掉了，「已自动保存」跟着清掉
    // 让落盘副作用在这一次提交里重跑：调用方清空了表单，那一下被吞掉；没清空的话，上面那个标记当场撤掉
    setClearTick((t) => t + 1);
  }, [key]);

  const markClean = useCallback(() => setDirty(false), []);

  return { lastSavedAt, storedAt, hasDraft, dirty, restoreDraft, discardDraft, clearDraft, markClean };
}

/** 恢复提示用的状态（每个 useDismissRecoveryWhenDataChanges 实例一份） */
export interface RecoveryPromptBaseline {
  /** 恢复提示刚出来时表单的内容（JSON）；null = 提示没开着 */
  jsonAtShown: string | null;
}

/** closed = 提示没开着；shown = 提示刚出来，记下这时候的内容；keep = 内容没变，提示留着；dismiss = 内容变了，把提示收起 */
export type RecoveryPromptVerdict = "closed" | "shown" | "keep" | "dismiss";

/** 恢复提示还开着的时候，表单内容变没变——纯函数，不依赖 React，便于单测。
 *  用户没点「恢复草稿」「丢弃」、直接开始填：把提示收起（等于替用户选了不恢复），自动保存接着存他填的内容。
 *  提示刚出来那一下不算——那时候的内容是读来、回填的。提示收了之后再出来，重新记。 */
export function judgeRecoveryPrompt(b: RecoveryPromptBaseline, open: boolean, json: string): RecoveryPromptVerdict {
  if (!open) {
    b.jsonAtShown = null;
    return "closed";
  }
  if (b.jsonAtShown === null) {
    b.jsonAtShown = json;
    return "shown";
  }
  return b.jsonAtShown === json ? "keep" : "dismiss";
}

/** 恢复提示还开着的时候，表单内容一变，就把提示收起。和 useAutoSave 的「暂停落盘」配套：
 *  提示开着时不落盘；内容一变先在这里把提示收起，自动保存下一次判到「提示已经收起」才落盘。
 *  data 要和交给 useAutoSave 的是同一份——少看一个字段，在那个字段里输入提示不收起、自动保存一直停着 */
export function useDismissRecoveryWhenDataChanges(open: boolean, data: unknown, dismiss: () => void): void {
  const json = JSON.stringify(data);
  const shown = useRef<RecoveryPromptBaseline>({ jsonAtShown: null });
  // dismiss 是调用方每次渲染新传的函数：副作用跟着每次渲染重跑，判出来多半是「内容没变」，没什么开销
  useEffect(() => {
    if (judgeRecoveryPrompt(shown.current, open, json) === "dismiss") dismiss();
  }, [open, json, dismiss]);
}
