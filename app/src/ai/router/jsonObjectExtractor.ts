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
 * 从 LLM 响应文本中提取首个合法 JSON 对象（Issue #660 / #678 共享实现）。
 *
 * 括号配平 + 字符串/转义感知，逐个 `{` 候选取 `JSON.parse` 成功的普通对象；
 * 指定 `requiredKey` 时仅接受包含该键的对象，避免被说明文字中的示例 JSON 干扰。
 */
export function extractJsonObject(
  content: string,
  requiredKey?: string
): Record<string, unknown> | null {
  for (
    let start = content.indexOf('{');
    start !== -1;
    start = content.indexOf('{', start + 1)
  ) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < content.length; i++) {
      const ch = content[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(content.slice(start, i + 1));
            if (
              parsed &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed) &&
              (!requiredKey ||
                requiredKey in (parsed as Record<string, unknown>))
            ) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            // 非合法 JSON 候选：继续尝试后续 `{`
          }
          break;
        }
      }
    }
  }
  return null;
}
