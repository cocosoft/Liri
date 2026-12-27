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
 * 工作区信任根解析（2026-12-27，自 `inboxApproval.ts` 抽出以守 R04-001 2000 行上限；
 * P1-6 原始口径保持不变，公开出口由 `inboxApproval.ts` 再导出，调用方零改动）。
 */

/**
 * P1-6（2026-12-05）：解析「本工作区永久信任」要写入的作用域根。
 *
 * 优先级：会话**生效 cwd**（与工具执行同源）→ 会话工作区根 → `process.cwd()` 兜底。
 * 修复前恒用 `process.cwd()` ⇒ 编译版把安装目录写成信任根，匹配用的会话根永远不命中。
 */
export function resolveWorkspaceTrustRoot(input: {
  effectiveCwd?: string;
  workspaceRoots?: readonly string[];
}): string {
  const primary = input.effectiveCwd?.trim();
  if (primary) return primary;
  const root = input.workspaceRoots?.find((r) => r.trim().length > 0)?.trim();
  return root || process.cwd();
}
