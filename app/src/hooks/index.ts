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
 * Hooks模块导出
 *
 * 2026-12-10（P1 拆包）：**运行时钩子链**（core / executors / managers / postSampling /
 * types / utils / cli）已下沉 `packages/hooks`（`@openliri/hooks`）。本文件保留
 * React hooks 与通知 hooks（UI 侧），并原样再导出引擎 ⇒ `@modules/hooks` 公开面不变。
 */

export * from '@openliri/hooks';

// ── React hooks（留 app：UI 侧状态/终端交互）──
export { useTerminalSize } from './useTerminalSize';
export {
  createInputBufferStore,
  getDefaultInputBuffer,
  type BufferEntry,
  type InputBufferState,
  type InputBufferActions,
  type InputBufferStore,
} from './useInputBuffer';

export {
  createElapsedTimeStore,
  getDefaultElapsedTime,
  type ElapsedTimeState,
  type ElapsedTimeActions,
  type ElapsedTimeStore,
} from './useElapsedTime';

export {
  createTimeoutStore,
  getDefaultTimeout,
  type TimeoutState,
  type TimeoutActions,
  type TimeoutStore,
} from './useTimeout';

export {
  createHistorySearchStore,
  getDefaultHistorySearch,
  type HistoryEntry,
  type HistorySearchState,
  type HistorySearchActions,
  type HistorySearchStore,
} from './useHistorySearch';

// 核心React Hooks
export { useSettings } from './useSettings';
export { useMergedTools, useTools, useToolByName } from './useMergedTools';
export { useTypeahead, useCommandCompletion } from './useTypeahead';
export { useReplBridge } from './useReplBridge';
export { useTextInput, useSingleLineInput } from './useTextInput';

// 成本相关Hook（React hook 属 app 层，故与 cost 数据面分离存放）
export {
  useCostSummary,
  useFormattedCostSummary,
  useTotalCost,
  useModelUsage,
} from './useCostSummary';

// 其他增强Hook
export { useVoice } from './useVoice';
export { usePrStatus, getPRCombinedStatus, canMergePR } from './usePrStatus';
export { useDiffData } from './useDiffData';
export { useMemoryUsage } from './useMemoryUsage';

// 通知Hooks
export {
  useStartupNotification,
  usePluginInstallationNotification,
  useTaskCompletionNotification,
} from './notifs';

// CLI 命令（依赖 commander/chalk，属 app 交互面）
export { initHooksCommand } from './cli/hooks';
