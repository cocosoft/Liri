// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 知识库运行时端口（AI / 广播）
 *
 * 2026-12-08 迁包时引入：`packages/knowledge` **不再 import `@modules/ai`** 与
 * `@modules/infrastructure`，改由 app 组合根（`entrypoints/spiWiring.ts`）注入实现；
 * 测试期由 `app/tests/setupKnowledgeRuntimePorts.ts` 做同一映射。
 *
 * 约定：
 * - 端口**只覆盖知识库实际消费面**（方法级最小投影），不转出 app 类型；
 * - 未注册 ⇒ `getKnowledgeRuntime()` **fail-closed 抛错**（不静默降级，CS03/AR-3）。
 */

/** 嵌入提供者（知识库只读 `isAvailable()`） */
export interface KnowledgeEmbeddingProvider {
  isAvailable(): Promise<boolean>;
}

/** 嵌入管理器（知识库实际调用面：initialize / embedOne / getProvider） */
export interface KnowledgeEmbeddingManager {
  initialize(): Promise<void>;
  embedOne(text: string): Promise<number[]>;
  getProvider(id?: string): Promise<KnowledgeEmbeddingProvider>;
}

/** max_output 重试状态（KnowledgeCompiler 只读/回填字段） */
export interface KnowledgeRetryState {
  currentMaxTokens: number;
  retryCount?: number;
}

/** max_output 重试推进结果（KnowledgeCompiler 读 3 个字段） */
export interface KnowledgeRetryAdvance {
  shouldRetry: boolean;
  currentMaxTokens: number;
  retryCount: number;
}

/** OCR 子进程守卫（知识库只调用 `requestResult`） */
export interface KnowledgeWorkerGuard {
  requestResult<T>(
    channel: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T | undefined>;
}

/** LLM 调用性能记录（映射到 app `LLMPerformanceMonitor.recordRequest`） */
export interface KnowledgeLlmMetrics {
  model: string;
  inputTokens: number;
  outputTokens: number;
  latency: number;
  success: boolean;
  cost: number;
  error?: string;
}

/** 知识库运行时端口 */
export interface KnowledgeRuntimePort {
  /** `modelRouter.resolve(task)` */
  resolveModel(task: string): string | undefined;
  /** `modelRouter.resolveAsync(task)` */
  resolveModelAsync(task: string): Promise<string | undefined>;
  /** `providerRegistry.size` */
  providerCount(): number;
  /** `providerRegistry.getByModel(modelKey)`（不透明句柄，调用方自行做能力守卫） */
  getProviderByModel(modelKey: string): unknown;
  /** `globalEmbeddingManager` */
  getEmbeddingManager(): KnowledgeEmbeddingManager;
  /** `LLMPerformanceMonitor.getInstance().recordRequest(metrics)` */
  recordLlmRequest(metrics: KnowledgeLlmMetrics): void;
  /** `createMaxOutputRetryState(maxTokens)` */
  createMaxOutputRetryState(maxTokens: number): KnowledgeRetryState;
  /** `advanceMaxOutputRetry(reason, state)` */
  advanceMaxOutputRetry(
    reason: string,
    state: KnowledgeRetryState
  ): KnowledgeRetryAdvance;
  /** `isInsufficientBalanceError(error)` */
  isInsufficientBalanceError(error: unknown): boolean;
  /** `new WorkerGuard()`（OCR 懒加载单例） */
  createWorkerGuard(): KnowledgeWorkerGuard;
  /** `modelPricingService.getPricing(model)?.maxOutputTokens` */
  getMaxOutputTokens(model: string): Promise<number | undefined>;
  /** `broadcastEvent(event, data)`（SSE 实时广播） */
  broadcastEvent(event: string, data: Record<string, unknown>): void;
}

let runtime: KnowledgeRuntimePort | null = null;

/** 注册运行时实现（app 组合根 / 测试 preload；幂等覆盖） */
export function registerKnowledgeRuntime(next: KnowledgeRuntimePort): void {
  runtime = next;
}

/**
 * 取运行时实现。
 * @throws 未注册（fail-closed，禁止静默 no-op）
 */
export function getKnowledgeRuntime(): KnowledgeRuntimePort {
  if (!runtime) {
    throw new Error(
      'KnowledgeRuntime 未注册：请在 app 组合根调用 registerKnowledgeRuntime()（测试期见 tests/setupKnowledgeRuntimePorts.ts）'
    );
  }
  return runtime;
}
