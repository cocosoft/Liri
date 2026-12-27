/**
 * 2026-12-05（会话工作目录显示与修改）：CoreAPI 端口的行为守卫。
 *
 * 覆盖：
 *   - `getSessionWorkspaceInfo`：返回与工具面同源的生效目录 + 流式态；
 *   - `updateSessionWorkspace`：成功写 metadata 并落 `session/workspace_changed` 事件；
 *   - fail-closed：流式中 / 严格边界会话拒绝（409 语义）、会话不存在（404 语义）。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import type { ChatManager } from '@modules/chat';
import {
  CoreAPIImpl,
  setCoreApiAppDeps,
} from '../../src/runtime/api/CoreAPIImpl.js';
import { createWorkspaceSessionInfoOpsFacade } from '../../src/entrypoints/coreApiAppDepsFacades';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';
import { setBroadcastHandler } from '@openliri/infra/utils/eventBroadcast';

// 2026-12-27（P1-2 切片 10）：工作目录解析经组合根门面 ⇒ 装配最小依赖
setCoreApiAppDeps(
  minimalCoreApiAppDeps({
    workspaceSessionInfoOps: createWorkspaceSessionInfoOpsFacade(),
  })
);

const base = join(tmpdir(), `session-workspace-ops-${randomUUID()}`);
const live = join(base, 'live');
const next = join(base, 'next');

beforeAll(() => {
  mkdirSync(live, { recursive: true });
  mkdirSync(next, { recursive: true });
});

afterAll(() => {
  setBroadcastHandler(() => {});
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

function setup(options: {
  metadata?: Record<string, unknown> | null;
  streaming?: boolean;
}) {
  const metadata = options.metadata === null ? null : (options.metadata ?? {});
  const memorySession = metadata ? { id: 'sess-1', metadata } : undefined;
  const persisted = metadata ? { id: 'sess-1', metadata } : null;
  const appendStreamEvent = vi.fn(async () => undefined);
  const updateSession = vi.fn(async () => undefined);
  const chatManager = {
    getSessions: () => (memorySession ? [memorySession] : []),
    getSessionGateway: () => ({
      getSession: async () => persisted,
      updateSession,
    }),
    isSessionStreaming: () => options.streaming === true,
    appendStreamEvent,
  } as unknown as ChatManager;
  const api = new CoreAPIImpl({ chatManager });
  return { api, metadata, appendStreamEvent, updateSession };
}

describe('getSessionWorkspaceInfo', () => {
  it('会话自定义目录 ⇒ source=session + 生效目录 + 流式态', async () => {
    const { api } = setup({ metadata: { workspacePath: live } });
    const info = await api.getSessionWorkspaceInfo('sess-1');
    expect(info?.effectiveCwd).toBe(live);
    expect(info?.source).toBe('session');
    expect(info?.configuredWorkspace).toBe(live);
    expect(info?.status).toBe('ok');
    expect(info?.isStreaming).toBe(false);
  });

  it('会话不存在 ⇒ undefined（handler 映射 404）', async () => {
    const { api } = setup({ metadata: null });
    expect(await api.getSessionWorkspaceInfo('sess-1')).toBeUndefined();
  });
});

describe('updateSessionWorkspace', () => {
  it('成功 ⇒ 写 metadata、重算快照并落审计事件', async () => {
    const { api, metadata, appendStreamEvent, updateSession } = setup({
      metadata: { workspacePath: live },
    });
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.workspace.effectiveCwd).toBe(next);
      expect(result.workspace.source).toBe('session');
    }
    expect(metadata?.workspacePath).toBe(next);
    expect(updateSession).toHaveBeenCalled();
    expect(appendStreamEvent).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({
        type: 'session/workspace_changed',
        data: expect.objectContaining({
          workspacePath: next,
          source: 'session',
          effectiveCwd: next,
        }),
      })
    );
  });

  it('null ⇒ 清除会话覆盖（回落裸会话兜底）', async () => {
    const { api, metadata } = setup({ metadata: { workspacePath: live } });
    const result = await api.updateSessionWorkspace('sess-1', null);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.workspace.configuredWorkspace).toBeNull();
      expect(result.workspace.source).toBe('bare-default');
    }
    expect(metadata && 'workspacePath' in metadata).toBe(false);
  });

  it('流式中 ⇒ 拒绝（不写 metadata、不落事件）', async () => {
    const { api, metadata, appendStreamEvent } = setup({
      metadata: { workspacePath: live },
      streaming: true,
    });
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result).toEqual({ ok: false, reason: 'turn_in_progress' });
    expect(metadata?.workspacePath).toBe(live);
    expect(appendStreamEvent).not.toHaveBeenCalled();
  });

  it('流式中 allowDuringTurn ⇒ 允许切换（供 create_worktree 工具在轮次内切换 cwd）', async () => {
    const { api, metadata } = setup({
      metadata: { workspacePath: live },
      streaming: true,
    });
    const result = await api.updateSessionWorkspace('sess-1', next, {
      allowDuringTurn: true,
    });
    expect(result.ok).toBe(true);
    expect(metadata?.workspacePath).toBe(next);
  });

  it('Issue #1307 空 metadata 更新不提升 revision/不写盘；失配 expected 仍抛错', async () => {
    const { api, metadata, updateSession } = setup({
      metadata: { workspacePath: live, metadataRevision: 2 },
    });
    await api.updateSessionMeta('sess-1', {});
    expect(metadata?.metadataRevision).toBe(2);
    expect(updateSession).not.toHaveBeenCalled();

    await api.updateSessionMeta('sess-1', { expectedMetadataRevision: 2 });
    expect(metadata?.metadataRevision).toBe(2);
    expect(updateSession).not.toHaveBeenCalled();

    await expect(
      api.updateSessionMeta('sess-1', { expectedMetadataRevision: 99 })
    ).rejects.toThrow();
    expect(metadata?.metadataRevision).toBe(2);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('Issue #1250 expectedMetadataRevision 冲突 ⇒ 不写 workspace_changed 事件、metadata 不变', async () => {
    const { api, metadata, appendStreamEvent, updateSession } = setup({
      metadata: { workspacePath: live, metadataRevision: 2 },
    });
    await expect(
      api.updateSessionWorkspace('sess-1', next, {
        expectedMetadataRevision: 1,
      })
    ).rejects.toThrow();
    expect(appendStreamEvent).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
    expect(metadata?.workspacePath).toBe(live);
  });

  it('suppressMetaBroadcast 时不广播；expectedMetadataRevision 透传校验', async () => {
    const broadcasts: Array<[string, Record<string, unknown> | undefined]> = [];
    setBroadcastHandler((event, data) => {
      broadcasts.push([event, data]);
    });
    try {
      const { api } = setup({ metadata: { workspacePath: live } });
      const result = await api.updateSessionWorkspace('sess-1', next, {
        suppressMetaBroadcast: true,
        expectedMetadataRevision: 0,
      });
      expect(result.ok).toBe(true);
      expect(broadcasts).toEqual([]);

      const mismatched = setup({ metadata: { workspacePath: live } });
      await expect(
        mismatched.api.updateSessionWorkspace('sess-1', next, {
          expectedMetadataRevision: 99,
        })
      ).rejects.toThrow();
    } finally {
      setBroadcastHandler(() => {});
    }
  });

  it('成功切换（含轮次内 allowDuringTurn）广播 session:meta_updated；失败不广播', async () => {
    const broadcasts: Array<[string, Record<string, unknown> | undefined]> = [];
    setBroadcastHandler((event, data) => {
      broadcasts.push([event, data]);
    });
    try {
      const { api } = setup({
        metadata: { workspacePath: live },
        streaming: true,
      });
      const result = await api.updateSessionWorkspace('sess-1', next, {
        allowDuringTurn: true,
      });
      expect(result.ok).toBe(true);
      expect(broadcasts).toContainEqual([
        'session:meta_updated',
        { id: 'sess-1', workspacePath: next },
      ]);

      broadcasts.length = 0;
      const failed = setup({ metadata: { workspacePath: live } });
      const bad = await failed.api.updateSessionWorkspace(
        'sess-1',
        join(base, 'missing-dir')
      );
      expect(bad.ok).toBe(false);
      expect(broadcasts).toEqual([]);
    } finally {
      setBroadcastHandler(() => {});
    }
  });

  it('严格边界会话 ⇒ 拒绝（任务隔离区管理）', async () => {
    const { api, metadata } = setup({
      metadata: { workspacePath: live, workspaceStrict: true },
    });
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result).toEqual({ ok: false, reason: 'strict' });
    expect(metadata?.workspacePath).toBe(live);
  });

  it('会话不存在 ⇒ not_found', async () => {
    const { api } = setup({ metadata: null });
    expect(await api.updateSessionWorkspace('sess-1', next)).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('不存在/文件路径 ⇒ invalid_path，且不写 metadata/事件', async () => {
    const missing = join(base, 'missing-dir');
    const filePath = join(base, 'plain-file.txt');
    const { writeFileSync } = await import('fs');
    writeFileSync(filePath, 'x');
    for (const badPath of [missing, filePath]) {
      const { api, metadata, appendStreamEvent, updateSession } = setup({
        metadata: { workspacePath: live },
      });
      const result = await api.updateSessionWorkspace('sess-1', badPath);
      expect(result).toEqual({ ok: false, reason: 'invalid_path' });
      expect(metadata?.workspacePath).toBe(live);
      expect(appendStreamEvent).not.toHaveBeenCalled();
      expect(updateSession).not.toHaveBeenCalled();
    }
  });

  it('正常变更先写事件再更新 metadata', async () => {
    const order: string[] = [];
    const { api, metadata, appendStreamEvent, updateSession } = setup({
      metadata: { workspacePath: live },
    });
    appendStreamEvent.mockImplementation(async () => {
      order.push('event');
    });
    updateSession.mockImplementation(async () => {
      order.push('metadata');
    });
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result.ok).toBe(true);
    expect(order).toEqual(['event', 'metadata', 'event']);
    expect(metadata?.workspacePath).toBe(next);
    const calls = appendStreamEvent.mock.calls as Array<
      [string, { type: string; data: Record<string, unknown> }]
    >;
    expect(calls[0][1].type).toBe('session/workspace_changed');
    expect(calls[1][1].type).toBe('context/steering');
    expect(calls[1][1].data).toMatchObject({
      source: 'workspace',
      status: 'queued',
    });
    expect(String(calls[1][1].data.inputId)).toMatch(/^workspace_notice_/);
    expect(String(calls[1][1].data.message)).toContain(next);
  });

  it('清除目录（null）也追加工作目录模型通知', async () => {
    const { api, appendStreamEvent } = setup({
      metadata: { workspacePath: live },
    });
    const result = await api.updateSessionWorkspace('sess-1', null);
    expect(result.ok).toBe(true);
    const calls = appendStreamEvent.mock.calls as Array<
      [string, { type: string; data: Record<string, unknown> }]
    >;
    expect(calls).toHaveLength(2);
    expect(calls[1][1].data).toMatchObject({
      source: 'workspace',
      status: 'queued',
    });
    expect(String(calls[1][1].data.message)).toContain('清除');
  });

  it('模型通知写入失败不回滚成功目录变更，但记录告警', async () => {
    const { api, metadata, appendStreamEvent, updateSession } = setup({
      metadata: { workspacePath: live },
    });
    let call = 0;
    appendStreamEvent.mockImplementation(async () => {
      call += 1;
      if (call === 2) throw new Error('notice write failed');
      return undefined;
    });
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result.ok).toBe(true);
    expect(metadata?.workspacePath).toBe(next);
    expect(updateSession).toHaveBeenCalled();
    expect(appendStreamEvent).toHaveBeenCalledTimes(2);
  });

  it('事件写入失败 ⇒ event_write_failed，不更新 metadata', async () => {
    const { api, metadata, appendStreamEvent, updateSession } = setup({
      metadata: { workspacePath: live },
    });
    appendStreamEvent.mockRejectedValue(new Error('disk full'));
    const result = await api.updateSessionWorkspace('sess-1', next);
    expect(result).toEqual({ ok: false, reason: 'event_write_failed' });
    expect(metadata?.workspacePath).toBe(live);
    expect(updateSession).not.toHaveBeenCalled();
  });
});
