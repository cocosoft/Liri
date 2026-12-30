/**
 * Issue #2371（2026-12-30 产品决策）推广：图像编辑 / 分析类工具**不下载**网络图片。
 *
 * 口径：本地文件一律用本地路径参数传入；只有**公网** http(s) 地址可由服务端访问。
 * 回环 / 私网 / 链路本地 / 云元数据地址必须在**发起任何网络请求之前** fail-closed
 * 拒绝，且文案给出可照抄的替代写法（改传本地文件路径）。
 *
 * 本套件锁三件事：
 *   1. `image_analysis` 的打点地址被拒且「请求 0 命中」；
 *   2. 编辑类工具（`image` / `media_image_*`）把 URL 当路径传入时给出**可行动**拒绝，
 *      而不是落到 `existsSync` 的「文件不存在」；
 *   3. 公网地址与本地路径仍放行（不误伤）。
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import {
  createMediaModuleTools,
  ImageAnalysisTool,
  ImageTool,
} from '@openliri/tool-media';
import { resolveReadablePath } from '@openliri/tool-media/MediaPathGuard';
import { describeBlockedRemoteImageUrl } from '@openliri/tool-media/remoteImageUrl';

interface TestServer {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  readonly hits: number;
  server: Server;
}

const servers: Server[] = [];

function startServer(
  handler: (res: ServerResponse) => void
): Promise<TestServer> {
  const state = { hits: 0 };
  const server = createServer((_req, res) => {
    state.hits += 1;
    res.on('error', () => undefined);
    handler(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('测试服务器端口分配失败'));
        return;
      }
      servers.push(server);
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        get hits() {
          return state.hits;
        },
        server,
      });
    });
  });
}

afterEach(async () => {
  const pending = servers.splice(0, servers.length);
  await Promise.all(
    pending.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

describe('image_analysis — 本机/内网 URL 不再下载', () => {
  test('回环地址：请求 0 命中，拒绝且提示改用 inputPath 传本地文件', async () => {
    const local = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('not-reached');
    });

    const result = await new ImageAnalysisTool().execute(
      { action: 'metadata', inputPath: `${local.origin}/a.png` },
      {} as never
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('inputPath');
    expect(String(result.error)).toMatch(/本机|内网/);
    // 关键断言：拒绝发生在任何请求之前
    expect(local.hits).toBe(0);
  });

  test('云元数据地址：拒绝且不发起连接', async () => {
    const result = await new ImageAnalysisTool().execute(
      {
        action: 'metadata',
        inputPath: 'http://169.254.169.254/latest/meta-data/',
      },
      {} as never
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('inputPath');
    expect(String(result.error)).toMatch(/本机|内网/);
  });
});

describe('图像编辑类工具 — URL 不再是合法路径', () => {
  test('image 工具：URL 入参给出可行动拒绝，且不发请求', async () => {
    const local = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('not-reached');
    });

    const result = await new ImageTool().execute(
      { action: 'info', inputPath: `${local.origin}/a.png` },
      {} as never
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('不接受网络地址');
    expect(String(result.error)).toContain('本地文件路径');
    expect(local.hits).toBe(0);
  });

  test('media_image_crop：URL 入参同样在路径判定处被拒', async () => {
    const tool = createMediaModuleTools().find(
      (item) => item.name === 'media_image_crop'
    );
    expect(tool).toBeDefined();

    const result = await tool!.execute(
      {
        input: 'https://example.com/cat.png',
        output: '/tmp/out.png',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      },
      {} as never
    );

    expect(result.status).toBe('failure');
    expect(String(result.error)).toContain('不接受网络地址');
  });

  test('只读守卫：本地路径仍放行，file:// 与 data: 被拒', () => {
    expect(resolveReadablePath('C:\\Users\\me\\Pictures\\a.png').valid).toBe(
      true
    );
    for (const remote of [
      'file:///C:/Windows/win.ini',
      'https://example.com/a.png',
      'data:image/png;base64,AAAA',
    ]) {
      const checked = resolveReadablePath(remote);
      expect(checked.valid, remote).toBe(false);
      expect(String(checked.error), remote).toContain('不接受网络地址');
    }
  });
});

describe('公网地址不被误伤', () => {
  test('公网 https 地址通过准入判定', async () => {
    expect(
      await describeBlockedRemoteImageUrl(
        'https://example.com/cat.png',
        'inputPath'
      )
    ).toBeNull();
  });

  test('非 http(s) 协议明确拒绝', async () => {
    expect(
      await describeBlockedRemoteImageUrl('file:///C:/a.png', 'inputPath')
    ).toContain('协议不被支持');
  });
});
