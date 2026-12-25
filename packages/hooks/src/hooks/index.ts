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
 * 钩子引擎统一导出（2026-12-10，P1：由 `app/src/hooks` 引擎部分下沉）
 *
 * React hooks（`use*.ts`）与通知 hooks 仍留在 app（UI 侧），app 的
 * `app/src/hooks/index.ts` 会把本包再导出，保持 `@modules/hooks` 公开面不变。
 */
export * from './types/index.js';
export { HookExecutor } from './executors/HookExecutor.js';
export { CommandHookExecutor } from './executors/CommandHookExecutor.js';
export { PromptHookExecutor } from './executors/PromptHookExecutor.js';
export { HttpHookExecutor } from './executors/HttpHookExecutor.js';
export { AgentHookExecutor } from './executors/AgentHookExecutor.js';
export { StopHookExecutor } from './executors/StopHookExecutor.js';
export { HookChain } from './core/HookChain.js';
export { HookChainManager } from './core/HookChainManager.js';

export {
  createCancelRequestStore,
  getDefaultCancelRequest,
  resetCancelRequestCache,
  type CancelRequestHandle,
} from './CancelRequest.js';

export { ToolHookManager } from './managers/ToolHookManager.js';
export {
  PostSamplingHookManager,
  createPostSamplingHookManager,
} from './managers/PostSamplingHookManager.js';
export { createPostCallSummaryHook } from './postSampling/PostCallSummaryHook.js';
// P2-2（2026-11-25）：轮末自动提取入口（默认关闭，`memory.autoExtract.enabled` 开启）
export { maybeExtractTurnMemories } from './postSampling/MemoryExtractionHook.js';
export {
  captureTurnNote,
  maybeCaptureTurnNotes,
} from './postSampling/NoteCaptureHook.js';
export type {
  NoteCaptureDeps,
  NoteCaptureInput,
  NoteCaptureResult,
  NoteExtractor,
  NoteExtractorCandidate,
} from './postSampling/NoteCaptureHook.js';
