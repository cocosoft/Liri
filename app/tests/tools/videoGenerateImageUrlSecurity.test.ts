/**
 * Issue #2371（2026-12-30 产品决策）：`video_generate` **不再**下载 imageUrl。
 *
 * 历史缺陷：`normalizeImageUrlToPath()` 用 `imageUrl.includes('localhost')` 这类子串判断
 * 区分「外网 URL 交给 Provider」与「本机下载」，后者的裸 `fetch` 无 SSRF / 逐跳重定向 /
 * 大小 / 图片魔数校验 ⇒ 可被用来探测本机与内网端口。
 *
 * 现口径：`imageUrl` 只接受 Provider 能自己访问的**公网** http(s) 地址；回环 / 私网 /
 * 链路本地 / 云元数据 / 内部域名在生成前 fail-closed 拒绝，并提示本地图片改用 `imagePath`。
 * 本套件锁的就是「拒绝发生在任何网络请求之前」与「替代写法可照抄」。
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { VideoGenerationResult } from '@openliri/infra/utils/aiContract';
import { VideoGenerateTool } from '@openliri/tool-media';
import { tempMediaManager } from '@openliri/infra/media/temp/TempMediaManager';

type RunFn = (
  params: Record<string, unknown>
) => Promise<VideoGenerationResult>;

const tool = new VideoGenerateTool();

/** 直调 private 生成入口（工具公开参数/schema 不变） */
async function run(
  params: Record<string, unknown>
): Promise<
  | { result: VideoGenerationResult; thrown: null }
  | { result: null; thrown: string }
> {
  try {
    const result = await (
      tool as unknown as Record<'runVideoGeneration', RunFn>
    )['runVideoGeneration']({
      prompt: 'a cat',
      ...params,
    });
    return { result, thrown: null };
  } catch (error) {
    // 通过守卫后进入 provider 解析路径时可能抛错 —— 只要不是守卫拒绝即可
    return {
      result: null,
      thrown: error instanceof Error ? error.message : String(error),
    };
  }
}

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

function snapshotTempFiles(): Set<string> {
  return new Set(tempMediaManager.listFiles());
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

describe('video_generate imageUrl — 本机/内网地址不再下载', () => {
  test('回环地址：请求 0 命中，拒绝且提示改用 imagePath', async () => {
    const local = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('not-reached');
    });
    const before = snapshotTempFiles();

    const { result } = await run({ imageUrl: `${local.origin}/a.png` });

    expect(result?.success).toBe(false);
    expect(String(result?.error)).toContain('imagePath');
    expect(String(result?.error)).toMatch(/本机|内网/);
    // 关键断言：拒绝发生在任何请求之前
    expect(local.hits).toBe(0);
    expect(tempMediaManager.listFiles()).toEqual([...before]);
  });

  test('云元数据地址：拒绝且不发起连接', async () => {
    const { result } = await run({
      imageUrl: 'http://169.254.169.254/latest/meta-data/',
    });

    expect(result?.success).toBe(false);
    expect(String(result?.error)).toContain('imagePath');
    expect(String(result?.error)).toMatch(/本机|内网/);
  });

  test('内部域名（.internal）同样拒绝', async () => {
    const { result } = await run({
      imageUrl: 'https://metadata.google.internal/computeMetadata/v1/',
    });

    expect(result?.success).toBe(false);
    expect(String(result?.error)).toContain('imagePath');
  });
});

describe('video_generate imageUrl — 非法输入与合法公网 URL', () => {
  test('非 http/https 协议与非法 URL 明确拒绝', async () => {
    for (const imageUrl of ['file:///C:/Windows/win.ini', 'not-a-url']) {
      const { result } = await run({ imageUrl });
      expect(result?.success, imageUrl).toBe(false);
      expect(String(result?.error)).toMatch(/协议|合法 URL/);
    }
  });

  test('公网 https URL 通过守卫（不被当作本机下载/拒绝）', async () => {
    const before = snapshotTempFiles();
    const outcome = await run({ imageUrl: 'https://example.com/cat.png' });

    // 守卫放行后进入 provider 解析：允许返回失败或抛错，但**不得**是守卫拒绝文案
    const message = outcome.result?.error ?? outcome.thrown ?? '';
    expect(message).not.toContain('本地图片请改用 imagePath');
    // 放行路径不会产生任何下载临时文件
    expect(tempMediaManager.listFiles()).toEqual([...before]);
  });
});
