// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0 L52（2026-12-20）：`approval:auto` 自动放行 → 会话事件 `permission/auto_allowed`（回放可见）。
 *
 * 锁三件事：
 * 1. 事件名已登记（shared 单一事实源 + `KNOWN_SESSION_EVENT_TYPES` 可读可写）；
 * 2. 载荷映射正确（log-only，字段 toolName/risk/rule/detail，不落明文参数）；
 * 3. 发射路径经组合根 `chatManager.appendStreamEvent` 落盘（`seq: 0`），空 sessionId 不写。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  emitPermissionAutoAllowed,
  toPermissionAutoAllowedSessionEvent,
} from '@openliri/service/runtime/api/approvalAuditSink';
import { registerRuntimeCoreApiProvider } from '@openliri/service/runtime/api/coreApiProvider';
import {
  assertEventWritable,
  KNOWN_SESSION_EVENT_TYPES,
} from '@modules/session/types/knownEventTypes';

const REPO_ROOT = join(import.meta.dir, '../../..');

afterEach(() => {
  registerRuntimeCoreApiProvider(undefined);
});

describe('permission/auto_allowed 事件契约（L52）', () => {
  it('已登记到已知事件清单，可读可写', () => {
    expect(KNOWN_SESSION_EVENT_TYPES.has('permission/auto_allowed')).toBe(true);
    expect(assertEventWritable({ type: 'permission/auto_allowed' })).toEqual({
      ok: true,
    });
  });

  it('映射：payload 与 envelope 正确（seq=0 由存储层原子分配；detail 可选）', () => {
    const ev = toPermissionAutoAllowedSessionEvent('s1', {
      toolName: 'file_write',
      risk: 'write_local',
      rule: 'approval:auto',
      detail: 'session auto-local: workspace-bounded write',
    });
    expect(ev.type).toBe('permission/auto_allowed');
    expect(ev.seq).toBe(0);
    expect(ev.sessionId).toBe('s1');
    expect(ev.schemaVersion).toBe(1);
    expect(ev.data).toEqual({
      toolName: 'file_write',
      risk: 'write_local',
      rule: 'approval:auto',
      detail: 'session auto-local: workspace-bounded write',
    });

    const noDetail = toPermissionAutoAllowedSessionEvent('s1', {
      toolName: 'file_write',
      risk: 'write_local',
      rule: 'approval:auto',
    });
    expect('detail' in noDetail.data).toBe(false);
  });

  it('发射：经 chatManager.appendStreamEvent 写会话事件；空 sessionId 不写', async () => {
    const calls: Array<{ sessionId: string; event: unknown }> = [];
    registerRuntimeCoreApiProvider(() => ({
      chatManager: {
        appendStreamEvent: async (sessionId, event) => {
          calls.push({ sessionId, event });
          return { ok: true };
        },
      },
    }));

    emitPermissionAutoAllowed('', {
      toolName: 'file_write',
      risk: 'write_local',
      rule: 'approval:auto',
    });
    emitPermissionAutoAllowed('sess-1', {
      toolName: 'file_write',
      risk: 'write_local',
      rule: 'approval:auto',
      detail: 'session auto-local: workspace-bounded write',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sessionId).toBe('sess-1');
    expect((calls[0]?.event as { type?: string }).type).toBe(
      'permission/auto_allowed'
    );
  });

  it('接线：入口 auditAutoAllow 仅在 rule=approval:auto 时落会话事件', () => {
    const initSrc = readFileSync(
      join(REPO_ROOT, 'app/src/entrypoints/init.ts'),
      'utf8'
    );
    expect(initSrc).toContain("e.rule === 'approval:auto'");
    expect(initSrc).toContain('emitPermissionAutoAllowed');
  });

  it('P2-13：权限运行时依赖在 init() 主流程注入（不留在延迟预加载内）', () => {
    const initSrc = readFileSync(
      join(REPO_ROOT, 'app/src/entrypoints/init.ts'),
      'utf8'
    );
    const deferredIdx = initSrc.indexOf(
      'async function startDeferredPrefetches'
    );
    const setIdx = initSrc.indexOf('setPermissionRuntimeDeps({');
    expect(setIdx).toBeGreaterThan(-1);
    expect(deferredIdx).toBeGreaterThan(-1);
    expect(setIdx).toBeLessThan(deferredIdx);
  });
});
