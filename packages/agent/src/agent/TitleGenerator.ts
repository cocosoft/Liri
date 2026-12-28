/**
 * 对话标题自动生成器
 * 对标 Hermes agent/title_generator.py
 * 在首轮对话完成后异步生成简短标题
 */

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('agent:titleGenerator');

const TITLE_PROMPT =
  '请根据以下会话内容（可能包含多条用户提示词）生成一个简短、有描述性的标题（3–7 个词）。' +
  '标题应抓住主要话题或意图。' +
  '只返回标题文本，不要任何其它内容：不要引号、结尾不要标点、不要任何前缀。';

const MAX_TITLE_LENGTH = 80;
const MAX_USER_SNIPPET_CHARS = 2000;
const MAX_ASSISTANT_SNIPPET_CHARS = 500;

export interface TitleGeneratorConfig {
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
}

const DEFAULT_CONFIG: TitleGeneratorConfig = {
  timeoutMs: 30000,
  maxTokens: 50,
  temperature: 0.3,
};

export type TitleGenerationCallback = (
  title: string | null,
  error?: Error
) => void;

/**
 * 标题生成用的极简消息（2026-10-01 数据契约专项 U2 #1：原名 `Message`，
 * 与规范来源 `session/types/message.ts` 同名不同物 ⇒ 依 §9.2 原则 2 改名 `TitleGenMessage`）
 */
export interface TitleGenMessage {
  role: string;
  content: string;
}

export class TitleGenerator {
  private config: TitleGeneratorConfig;
  private pendingGenerations: Map<string, Promise<string | null>> = new Map();

  constructor(config: Partial<TitleGeneratorConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 生成对话标题（从消息列表提取首轮对话）
   * @param messages 对话消息列表（至少包含一条用户消息和一条助手回复）
   * @param callLLM LLM 调用函数（注入依赖，避免耦合具体模型）
   * @returns 标题文本或 null
   */
  async generateTitle(
    messages: TitleGenMessage[],
    callLLM: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>
  ): Promise<string | null>;

  /**
   * 生成对话标题（直接提供首轮对话文本）
   * @param userMessage 用户首条消息（截取前500字符）
   * @param assistantResponse 助手的首条回复（截取前500字符）
   * @param callLLM LLM 调用函数（注入依赖，避免耦合具体模型）
   * @returns 标题文本或 null
   */
  async generateTitle(
    userMessage: string,
    assistantResponse: string,
    callLLM: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>
  ): Promise<string | null>;

  /**
   * 生成对话标题（实现体）
   */
  async generateTitle(
    userMessageOrMessages: string | TitleGenMessage[],
    assistantResponseOrCallLLM:
      | string
      | ((
          messages: Array<{ role: string; content: string }>
        ) => Promise<string | null>),
    callLLM?: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>
  ): Promise<string | null> {
    let userSnippet: string;
    let assistantSnippet: string;
    let llmFn: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>;

    if (Array.isArray(userMessageOrMessages)) {
      const messages = userMessageOrMessages;
      // Issue #1725：all-prompts 汇总全部用户内容，助手取最后一条非空回复
      const userParts = messages
        .filter((m) => m.role === 'user' && m.content)
        .map((m) => m.content);
      const assistantMsg = [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && m.content);
      userSnippet = userParts
        .join('\n\n')
        .slice(0, MAX_USER_SNIPPET_CHARS);
      assistantSnippet = (assistantMsg?.content || '').slice(
        0,
        MAX_ASSISTANT_SNIPPET_CHARS
      );
      llmFn = assistantResponseOrCallLLM as (
        messages: Array<{ role: string; content: string }>
      ) => Promise<string | null>;
    } else {
      userSnippet = (userMessageOrMessages || '').slice(
        0,
        MAX_USER_SNIPPET_CHARS
      );
      assistantSnippet = ((assistantResponseOrCallLLM as string) || '').slice(
        0,
        MAX_ASSISTANT_SNIPPET_CHARS
      );
      llmFn = callLLM!;
    }

    try {
      const raw = await llmFn([
        { role: 'system', content: TITLE_PROMPT },
        {
          role: 'user',
          content: `User: ${userSnippet}\n\nAssistant: ${assistantSnippet}`,
        },
      ]);

      if (!raw) return null;

      return this.cleanTitle(raw);
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      logger.warning('Title generation failed', e);
      return null;
    }
  }

  /**
   * 异步生成标题（从消息列表，后台执行）
   * @param sessionId 会话ID
   * @param messages 对话消息列表
   * @param callLLM LLM调用函数
   * @param callback 结果回调
   */
  async generateTitleAsync(
    sessionId: string,
    messages: TitleGenMessage[],
    callLLM: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>,
    callback?: TitleGenerationCallback
  ): Promise<void>;

  /**
   * 异步生成标题（直接提供首轮对话文本，后台执行）
   * @param sessionId 会话ID
   * @param userMessage 用户消息
   * @param assistantResponse 助手回复
   * @param callLLM LLM调用函数
   * @param callback 结果回调
   */
  async generateTitleAsync(
    sessionId: string,
    userMessage: string,
    assistantResponse: string,
    callLLM: (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>,
    callback?: TitleGenerationCallback
  ): Promise<void>;

  /**
   * 异步生成标题（后台执行，实现体）
   * @param sessionId 会话ID
   * @param userMessageOrMessages 用户消息或消息列表
   * @param assistantResponseOrCallLLM 助手回复或LLM调用函数
   * @param callLLMOrCallback LLM调用函数或回调
   * @param callback 结果回调
   */
  async generateTitleAsync(
    sessionId: string,
    userMessageOrMessages: string | TitleGenMessage[],
    assistantResponseOrCallLLM:
      | string
      | ((
          messages: Array<{ role: string; content: string }>
        ) => Promise<string | null>),
    callLLMOrCallback?:
      | ((
          messages: Array<{ role: string; content: string }>
        ) => Promise<string | null>)
      | TitleGenerationCallback,
    callback?: TitleGenerationCallback
  ): Promise<void> {
    let promise: Promise<string | null>;

    if (Array.isArray(userMessageOrMessages)) {
      promise = this.generateTitle(
        userMessageOrMessages,
        assistantResponseOrCallLLM as (
          messages: Array<{ role: string; content: string }>
        ) => Promise<string | null>
      );
      this.pendingGenerations.set(sessionId, promise);
      try {
        const title = await promise;
        (callLLMOrCallback as TitleGenerationCallback)?.(title);
      } catch (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        (callLLMOrCallback as TitleGenerationCallback)?.(null, e);
      } finally {
        this.pendingGenerations.delete(sessionId);
      }
      return;
    }

    const userMessage = userMessageOrMessages as string;
    const assistantResponse = assistantResponseOrCallLLM as string;
    const callLLM = callLLMOrCallback as (
      messages: Array<{ role: string; content: string }>
    ) => Promise<string | null>;

    promise = this.generateTitle(userMessage, assistantResponse, callLLM);
    this.pendingGenerations.set(sessionId, promise);

    try {
      const title = await promise;
      callback?.(title);
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      callback?.(null, e);
    } finally {
      this.pendingGenerations.delete(sessionId);
    }
  }

  /**
   * 清理标题文本
   * @param raw 原始标题
   * @returns 清理后的标题
   */
  private cleanTitle(raw: string): string | null {
    let title = raw.trim();

    title = title.replace(/^["']|["']$/g, '');

    if (title.toLowerCase().startsWith('title:')) {
      title = title.slice(6).trim();
    }

    title = title.replace(/[.!。,，]$/, '');

    if (title.length > MAX_TITLE_LENGTH) {
      title = title.slice(0, MAX_TITLE_LENGTH - 3) + '...';
    }

    return title || null;
  }

  getPendingCount(): number {
    return this.pendingGenerations.size;
  }
}

let globalTitleGenerator: TitleGenerator | null = null;

export function getTitleGenerator(
  config?: Partial<TitleGeneratorConfig>
): TitleGenerator {
  if (!globalTitleGenerator) {
    globalTitleGenerator = new TitleGenerator(config);
  }
  return globalTitleGenerator;
}

export function resetTitleGenerator(): void {
  globalTitleGenerator = null;
}
