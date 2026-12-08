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
 * knowledge 运行时端口装配（app 组合根）
 *
 * 2026-12-08：`packages/knowledge` 迁包后不再 import `@modules/ai` /
 * `@modules/infrastructure`；本文件把 app 侧实现按**同一映射**注入
 * （生产：`entrypoints/init.ts`；测试：`tests/setupKnowledgeRuntimePorts.ts` preload）。
 *
 * 行为与迁移前逐字一致：调用点、参数、降级语义均未改，只把"直接 import 单例"
 * 换成"经端口取同一单例"。
 */

import {
  advanceMaxOutputRetry,
  createMaxOutputRetryState,
  LLMPerformanceMonitor,
  modelRouter,
  providerRegistry,
  globalEmbeddingManager,
  WorkerGuard,
  isInsufficientBalanceError,
} from '@modules/ai';
import { modelPricingService } from '@modules/ai/models/ModelPricingService.js';
import { broadcastEvent } from '@modules/infrastructure';
import {
  registerKnowledgeRuntime,
  type KnowledgeRetryAdvance,
  type KnowledgeRetryState,
  type KnowledgeWorkerGuard,
} from '@openliri/knowledge/runtime';

/** 注册知识库运行时实现（幂等；重复调用覆盖为同一实现） */
export function registerKnowledgeRuntimePorts(): void {
  registerKnowledgeRuntime({
    resolveModel: (task) => modelRouter.resolve(task as never),
    resolveModelAsync: (task) => modelRouter.resolveAsync(task as never),
    providerCount: () => providerRegistry.size,
    getProviderByModel: (modelKey) => providerRegistry.getByModel(modelKey),
    getEmbeddingManager: () => globalEmbeddingManager,
    recordLlmRequest: (metrics) =>
      LLMPerformanceMonitor.getInstance().recordRequest(metrics as never),
    createMaxOutputRetryState: (maxTokens): KnowledgeRetryState =>
      createMaxOutputRetryState(maxTokens),
    advanceMaxOutputRetry: (
      reason: string,
      state: KnowledgeRetryState
    ): KnowledgeRetryAdvance => advanceMaxOutputRetry(reason, state as never),
    isInsufficientBalanceError: (error) => isInsufficientBalanceError(error),
    createWorkerGuard: () =>
      new WorkerGuard() as unknown as KnowledgeWorkerGuard,
    getMaxOutputTokens: async (model) => {
      await modelPricingService.initialize();
      const record = await modelPricingService.getPricing(model);
      return typeof record?.maxOutputTokens === 'number'
        ? record.maxOutputTokens
        : undefined;
    },
    broadcastEvent: (event, data) => broadcastEvent(event, data),
  });
}
