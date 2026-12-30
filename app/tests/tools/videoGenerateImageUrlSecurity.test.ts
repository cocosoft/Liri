/**
 * Issue #2371：`VideoGenerateTool.normalizeImageUrlToPath()` 的 imageUrl 安全校验
 *
 * 历史缺陷：
 *  - 用 `imageUrl.includes('localhost')` / `includes('127.0.0.1')` 的**子串**判断区分
 *    「外网 https 交给 Provider」与「本机下载」，`https://example.com/?localhost=1` 被误判；
 *  - 「本机」分支直接 `fetch(imageUrl)`：无 SSRF 校验、无逐跳重定向校验、无大小上限、
 *    无 content-type / 图片魔数校验。
 *
 * 本套件用本地 `node:http` 服务器（端口 0 由系统分配，Windows 友好）验证修复后的口径。
 * `normalizeImageUrlToPath` 是 private（公开参数/schema 不变），故按
 * `(tool as unknown as Record<'normalizeImageUrlToPath', NormalizeFn>)[...]` 直调，
 * 隔离 provider / 模型路由。
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import { VideoGenerateTool } from '@openliri/tool-media';
import { tempMediaManager } from '@openliri/infra/media/temp/TempMediaManager';
import { checkSsrf } from '@openliri/tool-web';

/** 与 `ImageDownloader` 的 `IMAGE_DOWNLOAD_MAX_SIZE_MB` 默认值同口径（50MB） */
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

/** 真实最小 PNG（1x1 灰度，67 字节；签名 + IHDR + IDAT + IEND，可被图像库解码） */
const MIN_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64'
);

type NormalizeFn = (imageUrl: string) => Promise<string | null>;

const tool = new VideoGenerateTool();

/** 直调 private 方法（产品要求不改工具公开参数/schema） */
const normalize = (imageUrl: string): Promise<string | null> =>
  (tool as unknown as Record<'normalizeImageUrlToPath', NormalizeFn>)[
    'normalizeImageUrlToPath'
  ](imageUrl);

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
    // 客户端（本工具）可能主动断开（超限中止），避免未处理的 'error' 事件打挂测试进程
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

/** 返回指定 bytes 的图片响应（content-type 可指定） */
function respondImage(
  res: ServerResponse,
  body: Buffer,
  contentType = 'image/png'
): void {
  res.writeHead(200, { 'content-type': contentType });
  res.end(body);
}

/** 逐块写超限响应体（不设 content-length，走分块传输） */
function respondOversized(res: ServerResponse, totalBytes: number): void {
  res.writeHead(200, { 'content-type': 'image/png' });
  const chunk = Buffer.alloc(64 * 1024);
  let sent = 0;

  const pump = (): void => {
    while (sent < totalBytes) {
      const size = Math.min(chunk.length, totalBytes - sent);
      sent += size;
      const payload = size === chunk.length ? chunk : chunk.subarray(0, size);
      if (!res.write(payload)) {
        res.once('drain', pump);
        return;
      }
    }
    res.end();
  };

  pump();
}

function snapshotTempFiles(): Set<string> {
  return new Set(tempMediaManager.listFiles());
}

function newTempFiles(before: Set<string>): string[] {
  return tempMediaManager.listFiles().filter((file) => !before.has(file));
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

describe('VideoGenerateTool.normalizeImageUrlToPath — 地址分类', () => {
  test('hostname 非本机：即使 query 里含 localhost 也不进入下载分支', async () => {
    // 旧实现：includes('localhost') 命中 ⇒ 误入下载分支并发起请求
    const started = Date.now();
    const filePath = await normalize('https://example.com/?localhost=1');

    expect(filePath).toBeNull();
    // 修复后走「交给 Provider」分支，不做任何网络请求 ⇒ 立即返回
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('非 http/https 协议一律不进入下载分支', async () => {
    expect(await normalize('file:///C:/Windows/win.ini')).toBeNull();
    expect(await normalize('not-a-url')).toBeNull();
  });
});

describe('VideoGenerateTool.normalizeImageUrlToPath — 重定向逐跳校验', () => {
  test('重定向到本机另一端口 ⇒ 目标端口 0 命中', async () => {
    const target = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('secret');
    });
    const redirector = await startServer((res) => {
      res.writeHead(302, { location: `${target.origin}/secret` });
      res.end();
    });

    const filePath = await normalize(`${redirector.origin}/img.png`);

    expect(filePath).toBeNull();
    // 关键断言：重定向目标在**发请求之前**就被拦下
    expect(target.hits).toBe(0);
    expect(redirector.hits).toBe(1);
  });

  test('重定向到云元数据地址 ⇒ 拦截且不发起连接', async () => {
    const metadataUrl = 'http://169.254.169.254/latest/meta-data/';
    // 前置事实：本仓 SSRF 判据把云元数据地址判为 blocked
    expect((await checkSsrf(metadataUrl)).blocked).toBe(true);

    const redirector = await startServer((res) => {
      res.writeHead(307, { location: metadataUrl });
      res.end();
    });

    const started = Date.now();
    const filePath = await normalize(`${redirector.origin}/img.png`);

    expect(filePath).toBeNull();
    // 被拦 ⇒ 秒级失败（若真发请求，会卡在链路本地地址的连接超时）
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('自指重定向不挂死（有限时间内失败）', async () => {
    const loop = await startServer((res) => {
      res.writeHead(302, { location: '/loop' });
      res.end();
    });

    const started = Date.now();
    const filePath = await normalize(`${loop.origin}/loop`);

    expect(filePath).toBeNull();
    expect(loop.hits).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('VideoGenerateTool.normalizeImageUrlToPath — 本机地址的实际口径', () => {
  test('checkSsrf 判回环 blocked；本机下载分支对非图片内容拒绝', async () => {
    const plain = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('secret');
    });

    // 口径记录：本仓 `checkSsrf` 把 127.0.0.1 判为 loopback_ip ⇒ blocked（未改动该判据）
    expect((await checkSsrf(`${plain.origin}/secret`)).blocked).toBe(true);

    // 但本工具下载分支的产品语义就是「下载本机图片服务」⇒ 入口 host 按白名单豁免 SSRF，
    // 请求确实到达，随后被 content-type / 魔数校验拒绝
    const before = snapshotTempFiles();
    const filePath = await normalize(`${plain.origin}/secret`);

    expect(filePath).toBeNull();
    expect(plain.hits).toBe(1);
    expect(newTempFiles(before)).toEqual([]);
  });
});

describe('VideoGenerateTool.normalizeImageUrlToPath — 内容校验', () => {
  test('content-type 非图片 ⇒ 拒绝，且不产生临时文件', async () => {
    const html = await startServer((res) => {
      respondImage(res, Buffer.from('<html>hi</html>'), 'text/html');
    });

    const before = snapshotTempFiles();
    const filePath = await normalize(`${html.origin}/page.png`);

    expect(filePath).toBeNull();
    expect(newTempFiles(before)).toEqual([]);
  });

  test('声明 image/png 但内容不是图片（魔数校验失败）⇒ 拒绝，且不产生临时文件', async () => {
    const fake = await startServer((res) => {
      respondImage(
        res,
        Buffer.from('this is definitely not a png'),
        'image/png'
      );
    });

    const before = snapshotTempFiles();
    const filePath = await normalize(`${fake.origin}/fake.png`);

    expect(filePath).toBeNull();
    expect(newTempFiles(before)).toEqual([]);
  });

  test('响应体超过大小上限 ⇒ 中止下载，且不产生临时文件', async () => {
    const oversized = await startServer((res) => {
      respondOversized(res, MAX_IMAGE_BYTES + 64 * 1024);
    });

    const before = snapshotTempFiles();
    const started = Date.now();
    const filePath = await normalize(`${oversized.origin}/big.png`);

    expect(filePath).toBeNull();
    expect(Date.now() - started).toBeLessThan(30000);
    expect(newTempFiles(before)).toEqual([]);
  }, 60000);
});

describe('VideoGenerateTool.normalizeImageUrlToPath — 负向对照', () => {
  test('本机服务返回真实最小 PNG ⇒ 成功返回临时文件，内容一致', async () => {
    const image = await startServer((res) => {
      respondImage(res, MIN_PNG, 'image/png');
    });

    const before = snapshotTempFiles();
    const filePath = await normalize(`${image.origin}/a.png`);

    expect(filePath).not.toBeNull();
    const saved = fs.readFileSync(filePath as string);
    expect(saved.equals(MIN_PNG)).toBe(true);
    expect(image.hits).toBe(1);
    expect(newTempFiles(before)).toContain(filePath as string);

    fs.rmSync(filePath as string, { force: true });
  });
});
