export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ModelResponse {
  text: string;
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
}

export abstract class AssistantModelProvider {
  abstract chat(
    messages: ChatMessage[],
    options?: {
      temperature?: number;
      maxTokens?: number;
      /** 调用方取消（2026-12-29 五层约束：L0 分型 3 秒超时后取消底层请求） */
      signal?: AbortSignal;
      tools?: Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
      }>;
    },
  ): Promise<ModelResponse>;
}
