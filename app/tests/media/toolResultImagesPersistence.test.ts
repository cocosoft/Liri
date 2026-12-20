// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * T-11 Phase B2（2026-12-18）：工具结果图片持久化与生命周期
 *
 * 锁定：
 * - 受管 temp 图片复制到持久化根（会话/批次命名空间），原文件保留，引用元信息保留；
 * - 越权路径 / 非图片 / 缺失文件被拒绝（不落任意文件）；
 * - 清理只删目标会话目录下未被 keepPaths 引用的文件，其余会话目录不受影响；
 * - 会话删除级联清理保留其余会话（如 fork）仍引用的图片。
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';
import {
  cleanupToolResultImagesForSession,
  persistToolResultImages,
  resolveSessionToolResultImagesDir,
} from '@openliri/infra/media/toolResultImages';
import { ChatSessionTeardown } from '../../src/chat/manager/sessionTeardown.js';
import type { ChatSessionTeardownDeps } from '../../src/chat/manager/sessionTeardown.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
  'base64'
);

let rootDir = '';
let sourceDir = '';
let sourcePng = '';

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tool-result-images-root-'));
  sourceDir = resolveTempDir();
  mkdirSync(sourceDir, { recursive: true });
  sourcePng = join(sourceDir, `b2-persist-${process.pid}-${Date.now()}.png`);
  writeFileSync(sourcePng, TINY_PNG);
});

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
  rmSync(sourcePng, { force: true });
});

describe('persistToolResultImages', () => {
  it('把受管 temp 图片复制到会话/批次持久目录，并保留元信息', async () => {
    const res = await persistToolResultImages(
      [
        {
          path: sourcePng,
          mimeType: 'image/png',
          width: 1,
          height: 1,
          caption: 'page 1',
        },
      ],
      { rootDir, sessionId: 'sess-A', batchId: 'batch-1' }
    );
    expect(res.copied).toBe(1);
    expect(res.rejected).toBe(0);
    const image = res.images[0]!;
    const expectedDir = resolveSessionToolResultImagesDir('sess-A', {
      rootDir,
    });
    expect(image.path).toBe(join(expectedDir, 'batch-1', 'image-1.png'));
    expect(res.mapping.get(sourcePng)).toBe(image.path);
    expect(image.mimeType).toBe('image/png');
    expect(image.width).toBe(1);
    expect(image.caption).toBe('page 1');
    expect(existsSync(image.path)).toBe(true);
    expect(existsSync(sourcePng)).toBe(true); // 源文件保留
  });

  it('已在持久化根内的路径幂等保留（不重复复制）', async () => {
    const first = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'sess-idem',
      batchId: 'b1',
    });
    const durablePath = first.images[0]!.path;
    const second = await persistToolResultImages(
      [{ path: durablePath, width: 10 }],
      { rootDir, sessionId: 'sess-idem', batchId: 'b2' }
    );
    expect(second.copied).toBe(0);
    expect(second.images[0]!.path).toBe(durablePath);
    expect(second.images[0]!.width).toBe(10);
  });

  it('越权路径 / 非图片 / 缺失文件被拒绝，不落任意文件', async () => {
    const outside = join(tmpdir(), 'b2-outside.png');
    writeFileSync(outside, TINY_PNG);
    const notImage = join(sourceDir, `b2-not-image-${process.pid}.txt`);
    writeFileSync(notImage, 'hello');
    const missing = join(sourceDir, `b2-missing-${process.pid}.png`);

    const res = await persistToolResultImages(
      [{ path: outside }, { path: notImage }, { path: missing }],
      { rootDir, sessionId: 'sess-reject', batchId: 'b1' }
    );
    expect(res.images).toHaveLength(0);
    expect(res.rejected).toBe(3);
    expect(
      existsSync(resolveSessionToolResultImagesDir('sess-reject', { rootDir }))
    ).toBe(false);
    rmSync(outside, { force: true });
    rmSync(notImage, { force: true });
  });

  it('allowExternalSource=true（file_read 已完成读取权限校验）⇒ 允许复制外部图片', async () => {
    const outside = join(tmpdir(), `b2-external-ok-${process.pid}.png`);
    writeFileSync(outside, TINY_PNG);
    const res = await persistToolResultImages(
      [{ path: outside, mimeType: 'image/png' }],
      {
        rootDir,
        sessionId: 'sess-external',
        batchId: 'b1',
        allowExternalSource: true,
      }
    );
    expect(res.images).toHaveLength(1);
    expect(res.copied).toBe(1);
    expect(res.images[0]?.mimeType).toBe('image/png');
    rmSync(outside, { force: true });
  });
});

describe('cleanupToolResultImagesForSession', () => {
  it('只删目标会话目录下未被引用的文件，保留 keepPaths 与其余会话目录', async () => {
    const a = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'clean-A',
      batchId: 'b1',
    });
    const b = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'clean-A',
      batchId: 'b2',
    });
    const other = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'clean-B',
      batchId: 'b1',
    });
    const keep = a.images[0]!.path;
    const drop = b.images[0]!.path;

    const res = await cleanupToolResultImagesForSession('clean-A', {
      rootDir,
      keepPaths: new Set([keep]),
    });
    expect(res.deleted).toBe(1);
    expect(res.kept).toBe(1);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drop)).toBe(false);
    expect(existsSync(other.images[0]!.path)).toBe(true);
  });

  it('keepPaths 为空 ⇒ 删除整个会话目录（其余会话不受影响）', async () => {
    const a = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'purge-A',
      batchId: 'b1',
    });
    const other = await persistToolResultImages([{ path: sourcePng }], {
      rootDir,
      sessionId: 'purge-B',
      batchId: 'b1',
    });
    const dirA = resolveSessionToolResultImagesDir('purge-A', { rootDir });
    const res = await cleanupToolResultImagesForSession('purge-A', { rootDir });
    expect(res.deleted).toBe(1);
    expect(res.kept).toBe(0);
    expect(existsSync(a.images[0]!.path)).toBe(false);
    expect(existsSync(dirA)).toBe(false);
    expect(existsSync(other.images[0]!.path)).toBe(true);
  });

  it('会话目录不存在 ⇒ 幂等返回 0', async () => {
    const res = await cleanupToolResultImagesForSession('no-such-session', {
      rootDir,
    });
    expect(res).toEqual({ deleted: 0, kept: 0 });
  });
});

describe('会话删除级联清理（保留仍被引用图片）', () => {
  async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it('deleteSession 删除未被引用图片，保留其余会话（fork）仍引用的图片', async () => {
    const sessionId = `b2-teardown-${process.pid}-${Date.now()}`;
    const forkId = `${sessionId}-fork`;
    const persisted = await persistToolResultImages(
      [{ path: sourcePng }, { path: sourcePng }],
      { sessionId, batchId: 'b1' }
    );
    // 持久化路径由 document_render 默认根写入；用当前进程根目录定位清理目标
    const keptPath = persisted.images[0]!.path;
    const droppedPath = persisted.images[1]!.path;
    expect(existsSync(keptPath)).toBe(true);

    const deps = {
      getSessionLifecycle: () => ({
        deleteSession: async () => {},
        clearAllSessions: async () => {},
      }),
      getSessionGateway: () => ({
        listSessions: async () => [{ id: forkId }],
        getMessages: async () => [
          {
            metadata: {
              toolResultImages: [{ path: keptPath, mimeType: 'image/png' }],
            },
          },
        ],
      }),
      getCheckpointService: () => ({
        listCheckpoints: async () => [],
        deleteSessionCheckpoints: async () => {},
      }),
      dropEventLogSession: () => {},
      clearToolRound: () => {},
    } as unknown as ChatSessionTeardownDeps;

    const teardown = new ChatSessionTeardown(deps);
    const internals = teardown as unknown as {
      closeSessionPdca: () => void;
      dismissSessionInboxItems: () => Promise<void>;
      clearSessionTaorCheckpoints: () => void;
      disposeToolSessionScope: () => Promise<void>;
      clearApprovedCommands: () => void;
    };
    internals.closeSessionPdca = () => {};
    internals.dismissSessionInboxItems = async () => {};
    internals.clearSessionTaorCheckpoints = () => {};
    internals.disposeToolSessionScope = async () => {};
    internals.clearApprovedCommands = () => {};

    await teardown.deleteSession(sessionId);
    await waitFor(() => !existsSync(droppedPath));
    expect(existsSync(keptPath)).toBe(true);
    // 清理本用例产物
    await cleanupToolResultImagesForSession(sessionId);
    const leftoverDir = resolveSessionToolResultImagesDir(sessionId);
    expect(existsSync(leftoverDir)).toBe(false);
  });

  it('P2-9：其他会话仅内存（未落盘）引用的图片同样保留', async () => {
    const sessionId = `p2-memory-${process.pid}-${Date.now()}`;
    const memSessionId = `${sessionId}-mem`;
    const persisted = await persistToolResultImages(
      [{ path: sourcePng }, { path: sourcePng }],
      { sessionId, batchId: 'b1' }
    );
    const keptPath = persisted.images[0]!.path;
    const droppedPath = persisted.images[1]!.path;

    const deps = {
      getSessionLifecycle: () => ({
        deleteSession: async () => {},
        clearAllSessions: async () => {},
        getSessions: () => [
          {
            id: memSessionId,
            messages: [
              {
                metadata: {
                  toolResultImages: [{ path: keptPath, mimeType: 'image/png' }],
                },
              },
            ],
          },
        ],
      }),
      getSessionGateway: () => ({
        listSessions: async () => [{ id: memSessionId }],
        // 磁盘投影尚无该消息（仅内存持有引用）
        getMessages: async () => [],
      }),
      getCheckpointService: () => ({
        listCheckpoints: async () => [],
        deleteSessionCheckpoints: async () => {},
      }),
      dropEventLogSession: () => {},
      clearToolRound: () => {},
    } as unknown as ChatSessionTeardownDeps;

    const teardown = new ChatSessionTeardown(deps);
    const internals = teardown as unknown as {
      closeSessionPdca: () => void;
      dismissSessionInboxItems: () => Promise<void>;
      clearSessionTaorCheckpoints: () => void;
      disposeToolSessionScope: () => Promise<void>;
      clearApprovedCommands: () => void;
    };
    internals.closeSessionPdca = () => {};
    internals.dismissSessionInboxItems = async () => {};
    internals.clearSessionTaorCheckpoints = () => {};
    internals.disposeToolSessionScope = async () => {};
    internals.clearApprovedCommands = () => {};

    await teardown.deleteSession(sessionId);
    await waitFor(() => !existsSync(droppedPath));
    expect(existsSync(keptPath)).toBe(true);
    await cleanupToolResultImagesForSession(sessionId);
    expect(existsSync(resolveSessionToolResultImagesDir(sessionId))).toBe(
      false
    );
  });
});
