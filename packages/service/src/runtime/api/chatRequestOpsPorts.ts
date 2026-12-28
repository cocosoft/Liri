// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 聊天请求归一化端口（service 层，2026-12-27 P1-2 切片 7）
 *
 * `infrastructure/http/handlers/chat-handlers.ts` 原直接动态导入 `@modules/ai` /
 * `@modules/chat` 做请求模型解析与 work_mode/chat_mode/autonomy 边界校验。
 * 现由入口层组合根经 `CoreApiAppDeps.chatRequestOps` 注入本窄端口，
 * service 侧不再动态跨层访问 app。
 *
 * 约束：仅最小 DTO / 标量，不引用 app 类型；未注入时 CoreAPI fail-closed。
 */

/** 聊天请求归一化能力端口 */
export interface ChatRequestOpsPort {
  /** 解析请求模型标识（UUID → modelId；非 UUID 原样返回） */
  resolveModelIdentifier(
    model: string | undefined | null
  ): Promise<{ model?: string }>;
  /** 校验 work_mode 是否合法 */
  isWorkMode(value: unknown): boolean;
  /** 将 work_mode 语义应用到 system prompt（plan 模式追加规划要求） */
  applyWorkModeToSystemPrompt(
    systemPrompt: string | undefined,
    mode: unknown,
    options?: { planArtifact?: unknown }
  ): string | undefined;
  /** 校验 chat_mode 是否合法 */
  isChatMode(value: unknown): boolean;
  /** 归一化 chat_mode */
  resolveChatMode(raw: unknown): string;
  /** 校验 autonomy 是否合法（保留类型守卫以收窄请求字段） */
  isAutonomyMode(value: unknown): value is 'interactive' | 'demand';
}
