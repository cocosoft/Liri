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
 * 评测桩的**取流结局**判定（2026-12-14）
 *
 * 背景：供应商/网络层失败（如 `DNS 解析失败`）时后端**正常结束流**，只在终止帧给
 * `finish_reason: 'error'`。此前 `streamChat` 忽略该字段 ⇒ 这类基建故障被断言记成"模型答错"
 * ⇒ `--retry-on-infra` 不重试、门禁读成回归（实测：全量 51 题里 7 条 fix 题因此判 0%）。
 *
 * 这里用**假后端**锁住契约：结构化字段必须被采集到，且不依赖错误文案。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';

import { streamChat } from '@modules/evals/runner';

type Frame = {
  choices: Array<{
    index: number;
    delta: { content?: string };
    finish_reason: string | null;
  }>;
};

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    )
  );
});

/** 起一个只应答 `/v1/chat/completions` 的假后端（其余路径 404 ⇒ 工具调用序列为空） */
async function serveFrames(frames: Frame[]): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) {
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

describe('streamChat：终止帧的 finish_reason 必须被采集（结构化，不匹配文案）', () => {
  test("失败流：finish_reason='error' 被如实带回（含 provider 错误文案）", async () => {
    const baseUrl = await serveFrames([
      {
        choices: [
          {
            index: 0,
            delta: {
              content: 'OpenAI stream failed: DNS 解析失败（api.deepseek.com）',
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'error' }] },
    ]);

    const outcome = await streamChat(baseUrl, 'sess-1', 'n/a', 'hi', 5_000);

    expect(outcome.finishReason).toBe('error');
    expect(outcome.text).toContain('DNS 解析失败');
  });

  test("正常流：finish_reason='stop'（不得被误判为失败）", async () => {
    const baseUrl = await serveFrames([
      {
        choices: [
          { index: 0, delta: { content: '已完成' }, finish_reason: null },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);

    const outcome = await streamChat(baseUrl, 'sess-2', 'n/a', 'hi', 5_000);

    expect(outcome.finishReason).toBe('stop');
    expect(outcome.text).toContain('已完成');
  });
});
