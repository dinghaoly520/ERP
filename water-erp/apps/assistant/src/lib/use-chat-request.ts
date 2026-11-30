'use client';

import { useState, useRef, useCallback } from 'react';
import { api, ApiError, NETWORK_FAILURE_MESSAGE } from './api';
import type { ChatResponse } from './types';

interface UseChatRequestOptions {
  /** Called with the parsed ChatResponse on success */
  onSuccess: (res: ChatResponse) => void;
  /** Called on error — hook only updates state, caller decides how to present */
  onError?: (error: ApiError) => void;
}

interface UseChatRequest {
  /** 发送聊天请求，自动去重 */
  send: (message: string, conversationId?: string) => void;
  /** 取消正在进行的请求 */
  cancel: () => void;
  /** 是否有请求在进行中 */
  isLoading: boolean;
  /** 最近一次失败（null = 正常），watch 此值展示重试 UI */
  error: ApiError | null;
  /** 手动清除错误状态 */
  clearError: () => void;
  /** 用上次的消息和会话 ID 重新发送 */
  retry: () => void;
}

export function useChatRequest(opts: UseChatRequestOptions): UseChatRequest {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  // Keep callbacks stable via refs to avoid re-creating send/retry
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const abortRef = useRef<AbortController | null>(null);

  const lastMsgRef = useRef<{ message: string; conversationId?: string } | null>(null);

  const sendingRef = useRef(false);

  const clearError = useCallback(() => setError(null), []);

  const cancel = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    sendingRef.current = false;
    setIsLoading(false);
  }, []);

  const send = useCallback(
    (message: string, conversationId?: string) => {
      if (sendingRef.current) return;

      lastMsgRef.current = { message, conversationId };

      sendingRef.current = true;
      setError(null);
      setIsLoading(true);

      // Cancel any lingering request (safety net)
      if (abortRef.current) {
        abortRef.current.abort();
      }

      const controller = new AbortController();
      abortRef.current = controller;

      api
        .post<ChatResponse>(
          '/assistant/chat',
          { conversationId, message },
          { signal: controller.signal, timeout: 90_000, retries: 2 },
        )
        .then((res) => {
          abortRef.current = null;
          sendingRef.current = false;
          setIsLoading(false);
          optsRef.current.onSuccess(res);
        })
        .catch((e: unknown) => {
          abortRef.current = null;
          sendingRef.current = false;
          setIsLoading(false);

          if (e instanceof ApiError && e.code === 'CANCELLED') return;

          // 客户端抛出的都是 ApiError；走到这里的是意外值——提示只给中文，原值进控制台
          // （此前把 String(e) 拼进提示，解析器原始报错会原样 toast 给访客）
          if (!(e instanceof ApiError)) console.warn('[chat] 请求意外失败，原始值:', e);
          const apiError =
            e instanceof ApiError
              ? e
              : new ApiError(0, 'NETWORK_ERROR', NETWORK_FAILURE_MESSAGE);

          setError(apiError);
          optsRef.current.onError?.(apiError);
        });
    },
    [], // Stable — opts via ref, all other deps are stable callbacks/refs
  );

  const retry = useCallback(() => {
    const last = lastMsgRef.current;
    if (!last) return;
    setError(null);
    send(last.message, last.conversationId);
  }, [send]);

  return { send, cancel, isLoading, error, clearError, retry };
}
