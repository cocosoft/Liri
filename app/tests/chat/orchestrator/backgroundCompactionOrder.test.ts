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
 * 后台压缩启动顺序回归锁（2026-12-02，真机 `session_mwq5ookl21aa28ea96`）。
 *
 * 缺陷：`compactSessionInBackground` 在 `_finalizeStreamMessage` **之前**启动 ⇒ 压缩快照
 * 的是流式中间态；finalize 落盘改写最后一条 assistant 后，内容指纹与快照不一致 ⇒
 * CAS 守卫误判"并发修改" ⇒ 同一快照被完整 Tier3 重压一遍。
 * 真机实测：384 条消息压了两遍（7+7 次摘要调用，约 108s）。
 *
 * 本用例只验证**顺序**：finalize 先完成，后台压缩再启动。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { compactionOrchestrator } from '@modules/context';
import { runStreamMessage } from '../../../src/chat/orchestrator/streamMessageFlow.js';
import { createTestHost } from './helpers';

const ORIGINAL = compactionOrchestrator.compactSessionInBackground;

describe('后台压缩启动顺序', () => {
  afterEach(() => {
    compactionOrchestrator.compactSessionInBackground = ORIGINAL;
  });

  it('在 _finalizeStreamMessage 之后启动（快照即终态，避免 CAS 误判重压）', async () => {
    const host = createTestHost({ llmChunks: [{ content: '你好' }] });
    const order: string[] = [];

    (
      host as unknown as { _finalizeStreamMessage: unknown }
    )._finalizeStreamMessage = async () => {
      order.push('finalize');
      return { content: '你好' } as never;
    };

    compactionOrchestrator.compactSessionInBackground = (async () => {
      order.push('compact');
      return true;
    }) as unknown as typeof ORIGINAL;

    for await (const _chunk of runStreamMessage(host, '测试', {})) {
      // 消费流
    }

    expect(order).toEqual(['finalize', 'compact']);
  });
});
