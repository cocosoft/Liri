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
 * ChatMessage 小工具（2026-12-07 从 `ChatMessage.tsx` 外移）。
 *
 * 拆分原因：`ChatMessage.tsx` 因新增回合信号/证据透传达到 2031 行，触发
 * R04-001（>2000 行阻塞合并）。外移两个**纯函数**后回到 2000 行以内，行为逐字不变。
 */
import type { Message } from "../../types";

/** R-L 修复：字符求和哈希（用于头像颜色等按字符串取色的场景），替代 id.length 哈希 */
export function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

/**
 * 提取消息正文（仅 content + text 块，不含 thinking/tool_call）
 * 用于 HTML/Word 导出——思考过程与工具调用不进文档，只导出最终正文
 */
export function getBodyContent(message: Message): string {
  const parts: string[] = [];

  if (message.content) {
    parts.push(message.content);
  }

  if (message.blocks && message.blocks.length > 0) {
    for (const block of message.blocks) {
      if (block.type === "text" && block.content) {
        if (!message.content || !message.content.includes(block.content)) {
          parts.push(block.content);
        }
      }
    }
  }

  return parts.join("\n\n").trim();
}
