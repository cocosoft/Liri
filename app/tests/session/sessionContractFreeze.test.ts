/**
 * 阶段 P1 契约冻结守卫：事件 surface/log-only 分类穷尽 + 持久化端口失败语义稳定。
 */
import { describe, expect, test } from 'bun:test';
import { LIRI_EVENT_NAMES } from '@shared/events/eventNames';
import {
  EVENT_SURFACE_CLASS,
  SESSION_EVENT_SURFACE,
  isLogOnlyEvent,
  isMessageSurfaceEvent,
} from '@modules/session/contracts/eventSurface';
import {
  SESSION_FORMAT_GENERATION,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionNotFoundError,
  SessionReadOnlyError,
} from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEventType } from '@modules/session/types/events';

describe('会话事件 surface/log-only 分类（P1 冻结）', () => {
  test('所有事件名恰好分类一次，且无多余键', () => {
    const names = [...LIRI_EVENT_NAMES].sort();
    const classified = Object.keys(SESSION_EVENT_SURFACE).sort();
    expect(classified).toEqual(names);
  });

  test('分类值只允许 surface / log-only', () => {
    for (const value of Object.values(SESSION_EVENT_SURFACE)) {
      expect([
        EVENT_SURFACE_CLASS.surface,
        EVENT_SURFACE_CLASS.logOnly,
      ]).toContain(value);
    }
  });

  test('核心消息事件为 surface，审计/遥测事件为 log-only', () => {
    const surface: LiriEventType[] = [
      'user/message',
      'assistant/text',
      'assistant/text-batch',
      'assistant/tool_call',
      'tool/result',
      'turn/end',
    ];
    const logOnly: LiriEventType[] = [
      'context/steering',
      'validation/output_guard_applied',
      'agent/recovery',
      'session/suspension',
      'execution/status_changed',
      'state/transition',
      'approval/decided',
      'turn/quality',
    ];
    for (const t of surface) {
      expect(isMessageSurfaceEvent(t)).toBe(true);
      expect(isLogOnlyEvent(t)).toBe(false);
    }
    for (const t of logOnly) {
      expect(isLogOnlyEvent(t)).toBe(true);
      expect(isMessageSurfaceEvent(t)).toBe(false);
    }
  });
});

describe('会话持久化端口契约（P1 冻结）', () => {
  test('格式代次常量与错误码稳定', () => {
    expect(SESSION_FORMAT_GENERATION).toBe(1);
    const a = new SessionAlreadyOwnedError('s1');
    expect(a.code).toBe('SESSION_ALREADY_OWNED');
    expect(a.sessionId).toBe('s1');
    const r = new SessionReadOnlyError('s1');
    expect(r.code).toBe('SESSION_READ_ONLY');
    const f = new SessionFormatUnsupportedError('unknown event x');
    expect(f.code).toBe('SESSION_FORMAT_UNSUPPORTED');
    expect(f.reason).toBe('unknown event x');
    const nf = new SessionNotFoundError('s1');
    expect(nf.code).toBe('SESSION_NOT_FOUND');
  });
});
