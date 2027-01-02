/**
 * AI 运行时端口（infra 层，2026-12-10，S3 期 2）
 *
 * **为什么需要**：`packages/*`（tool-media / tool-agent / tool-runtime / tool-browser 等）
 * 需要 `resolveModelRoute`、provider 查询与用量记账，但实现依赖 app 的 AI 装配与 DB 配置
 * ⇒ 直接 import 会让包反向依赖 `app/src`（R00-001 / package-independence）。
 *
 * **注入方式**：由 app 组合根在启动期推送注册
 * （`app/src/entrypoints/spiWiring.ts`；测试由 `app/tests/setupProjectWorkspacePorts.ts`）。
 * 本文件只保留结构契约与注册表，不 import 任何 app 值。
 *
 * **未注册时** {@link getAiRuntimePort} **抛错**（fail-closed）；调用点如属可选能力面，
 * 应先经 {@link hasAiRuntimePort} 判断。
 */
import type { AIProvider } from './provider';
import type { AIService } from './types';
import type { RouteKey } from './routes';

export interface AiRouteOptions {
  message?: string;
  sessionId?: string;
  skipJudge?: boolean;
}

/** 文本兜底解析出的工具调用（与 app `parsers/types` 的 `ParsedToolCall` 同构） */
export interface AiFallbackToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

/** `parseFallbackText` 的结果（无匹配时 `toolCalls` 为 `null`） */
export interface AiFallbackParseResult {
  content: string | null;
  toolCalls: AiFallbackToolCall[] | null;
}

/** provider 注册表的最小投影（app 的 `providerRegistry` 直接满足） */
export interface AiProviderRegistryLike {
  /** 按注册 ID 取 Provider；不存在时**抛错**（沿用 app `ProviderRegistry.get` 语义） */
  get(id: string): AIProvider;
  getByModel(model: string): AIProvider | undefined;
  getDefaultProvider(): AIProvider;
  getProviderTypeById?(id: string): string | undefined;
  /** 模型归属的供应商类型（用于「有映射但供应商不可用」的 fail-fast 判据） */
  resolveModelToProviderId?(model: string): string | undefined;
  /** 模型归属供应商的显示名（仅用于可读报错） */
  getModelProviderLabel?(model: string): string | undefined;
}

export interface AiRuntimePort {
  /** 解析指定 route 的模型名（app 的 `resolveModelRoute` 直接满足） */
  resolveModelRoute(route: RouteKey, options?: AiRouteOptions): Promise<string>;
  /** provider 查询面 */
  readonly providerRegistry: AiProviderRegistryLike;
  /** 用量记账（app 的 `trackUsage` 直接满足）；返回本次实际计费金额（美元） */
  trackUsage(raw: unknown, meta?: unknown): number | Promise<number>;
  /**
   * AI 服务门面（app 的默认导出 `aiService` 直接满足）。
   *
   * 供 `packages/agent` 的策略层做 `generate` / `stream`；契约是
   * `AIService`（`aiContract/types`），实现与装配仍留 app。
   */
  readonly aiService: AIService;
  /**
   * 文本兜底解析（模型未返回结构化 tool_calls 时，遍历已注册解析器提取）。
   *
   * 实现 = app 的 `parserRegistry.parseFallback`；供 `packages/query` 的 TAOR 降级路径使用。
   */
  parseFallbackText(text: string): AiFallbackParseResult;
}

let port: AiRuntimePort | null = null;

/** 注册实现（组合根调用；重复注册以最后一次为准，便于测试替换） */
export function registerAiRuntimePort(next: AiRuntimePort): void {
  port = next;
}

/** 取实现；未注册 ⇒ 抛错（fail-closed，不静默降级） */
export function getAiRuntimePort(): AiRuntimePort {
  if (!port) {
    throw new Error(
      'AiRuntimePort 未注册：请在 app 组合根（entrypoints/spiWiring.ts）' +
        '或测试 setup 中调用 registerAiRuntimePort()。'
    );
  }
  return port;
}

/** 只读探测（不抛错；供可选能力面判断） */
export function hasAiRuntimePort(): boolean {
  return port !== null;
}
