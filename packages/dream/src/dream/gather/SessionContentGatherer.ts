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
 * SessionContentGatherer — 会话内容采集器
 *
 * 扫描上次梦境以来的新内核会话，生成 SessionDigest 摘要，
 * 并按双通道策略读取会话内容（首 N 条 + 尾 N 条）。
 *
 * v0.5.0：会话事实源统一为 `<dataDir>/session-kernel` 事件日志，
 * 不再读取旧 `sessions/<id>/session.json|messages.jsonl` 布局。
 */

import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { KERNEL_SESSIONS_DIR_NAME } from '@openliri/infra/constants';
import { resolveDataDir } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';
import { KERNEL_SESSIONS_DIR_NAME } from '@openliri/infra/constants';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import { projectKernelSessionById } from '@modules/session/kernel/SessionCatalogProjection';
import type { DerivedMessage } from '@modules/session/storage/EventMessageDeriver';
import type { SessionDigest } from '../types.js';

interface ReadSessionOpts {
  maxTokens?: number;
  strategy?: 'recent' | 'summary' | 'full';
}

function kernelRoot(): string {
  return join(resolveDataDir(), KERNEL_SESSIONS_DIR_NAME);
}

async function readKernelMessages(
  port: JsonlSessionPersistence,
  sessionId: string
): Promise<DerivedMessage[]> {
  const reader = await port.openReadOnly(sessionId);
  try {
    const events = [];
    for await (const event of reader.readAll()) {
      events.push(event);
    }
    return deriveSessionSurface(events).messages;
  } finally {
    await reader.close();
  }
}

export class SessionContentGatherer {
  /**
   * 扫描上次梦境以来的新会话
   * @param sinceMs 上次梦境完成时间戳
   * @param pendingDir 挂起会话目录（会话关闭时写入的标记文件）
   */
  async scanNewSessions(
    sinceMs: number,
    pendingDir?: string
  ): Promise<SessionDigest[]> {
    const digests: SessionDigest[] = [];
    const seen = new Set<string>();

    // 优先扫描 pending_sessions 目录
    if (pendingDir) {
      try {
        const pendingFiles = await readdir(pendingDir);
        for (const file of pendingFiles) {
          if (!file.endsWith('.json')) continue;
          try {
            const data = await readFile(join(pendingDir, file), 'utf-8');
            const pending = JSON.parse(data);
            if (pending.sessionId) {
              seen.add(pending.sessionId);
            }
          } catch {
            /* skip corrupted */
            void handleError(new Error('读取挂起会话失败'), {
              module: 'dream:gather',
              action: 'readPendingSession',
            });
          }
        }
      } catch (err) {
        // pending 目录不存在（ENOENT）= 无挂起会话的正常情况，不报 error
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          void handleError(err, {
            module: 'dream:gather',
            action: 'readPendingDir',
          });
        }
      }
    }

    const port = new JsonlSessionPersistence(kernelRoot());
    let listed: Awaited<ReturnType<JsonlSessionPersistence['list']>>;
    try {
      listed = await port.list();
    } catch (err) {
      void handleError(err, {
        module: 'dream:gather',
        action: 'listKernelSessions',
      });
      return digests;
    }

    for (const summary of listed) {
      const sessionId = summary.sessionId;
      try {
        const session = await projectKernelSessionById(port, sessionId);
        if (!session) continue;
        if (session.updatedAt <= sinceMs && !seen.has(sessionId)) continue;

        let messages: DerivedMessage[] = [];
        try {
          messages = await readKernelMessages(port, sessionId);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            void handleError(err, {
              module: 'dream:gather',
              action: 'readKernelMessages',
            });
          }
        }

        const hasToolCalls = messages.some(
          (message) =>
            (Array.isArray(message.tool_calls) &&
              message.tool_calls.length > 0) ||
            (Array.isArray(message.blocks) &&
              message.blocks.some(
                (block) =>
                  block &&
                  typeof block === 'object' &&
                  (block as { type?: unknown }).type === 'tool_call'
              ))
        );
        const hasCodeBlocks = messages.some(
          (message) =>
            typeof message.content === 'string' &&
            message.content.includes('```')
        );

        const messageCount =
          typeof session.metadata?.messageCount === 'number'
            ? session.metadata.messageCount
            : messages.length;
        digests.push({
          sessionId,
          title: session.title || sessionId,
          messageCount,
          firstMessageAt: session.createdAt,
          lastMessageAt: session.updatedAt,
          hasToolCalls,
          hasCodeBlocks,
        });
      } catch {
        void handleError(new Error('读取会话状态失败'), {
          module: 'dream:gather',
          action: 'buildDigest',
        });
      }
    }

    return digests;
  }

  /**
   * 读取指定会话的关键内容片段（双通道策略）
   * @param sessionId 会话 ID
   * @param opts 读取选项
   */
  async readSessionContent(
    sessionId: string,
    opts: ReadSessionOpts = {}
  ): Promise<string> {
    try {
      const port = new JsonlSessionPersistence(kernelRoot());
      const messages = await readKernelMessages(port, sessionId);
      if (messages.length === 0) return '';

      const records = messages.map((message) => ({
        role: message.role,
        content: message.content,
      }));

      const strategy = opts.strategy || 'recent';
      const maxTokens = opts.maxTokens || 4096;

      if (strategy === 'full' || records.length < 20) {
        return this.formatMessages(records, maxTokens);
      }

      // 双通道策略：首 N 条 + 尾 N 条
      if (strategy === 'recent') {
        const headCount = Math.min(5, Math.floor(records.length / 4));
        const tailCount = Math.min(10, Math.floor(records.length / 2));
        const head = records.slice(0, headCount);
        const tail = records.slice(-tailCount);

        let result = '=== 对话开头 ===\n';
        result += this.formatMessages(head, Math.floor(maxTokens / 3));
        result += '\n=== ... (中间省略) ... ===\n';
        result += this.formatMessages(tail, Math.floor((maxTokens * 2) / 3));
        return result;
      }

      return this.formatMessages(records.slice(-20), maxTokens);
    } catch {
      void handleError(new Error('读取会话内容失败'), {
        module: 'dream:gather',
        action: 'readSessionContent',
      });
      return '';
    }
  }

  /** 格式化消息为可读文本 */
  private formatMessages(
    messages: Record<string, unknown>[],
    maxTokens: number
  ): string {
    let result = '';
    let charCount = 0;
    const charLimit = maxTokens * 3; // rough estimate: 1 token ≈ 3 chars

    for (const msg of messages) {
      const role = msg.role || 'unknown';
      let content = '';

      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        content = (msg.content as Array<{ text?: string }>)
          .map((c) => c.text || '')
          .join('\n');
      } else {
        content = JSON.stringify(msg.content);
      }

      const line = `[${role}] ${content}\n`;
      if (charCount + line.length > charLimit) {
        result += `[${role}] ... (truncated)\n`;
        break;
      }
      result += line;
      charCount += line.length;
    }

    return result;
  }
}
