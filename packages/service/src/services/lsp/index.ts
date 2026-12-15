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
 * @deprecated A6-2c 评估（2026-12-15）：全仓零外部消费者，属未接线残留
 * （`ModuleDefinition.lsp` 无生命周期钩子）；保留观察、禁止新增依赖。
 * 后续清理须按 code-deletion CD01–CD06 先摘入口（模块定义/动态发现）再删实现。
 */
export {
  DiagnosticRegistry,
  globalDiagnosticRegistry,
  mapSeverity,
  formatDiagnosticsForFile,
  type DiagnosticSeverity,
  type DiagnosticFile,
  type DiagnosticEntry,
  type PendingDiagnostic,
} from './DiagnosticRegistry';

export {
  PassiveFeedback,
  globalPassiveFeedback,
  type FeedbackEvent,
  type FeedbackListener,
  type DiagnosticSummary,
} from './PassiveFeedback';
