// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话投影一致性检查（P1-4，2026-12-21）
 *
 * 契约：
 * - 事件回放派生消息与 messages.jsonl 一致时无告警；
 * - 内容/ID/seq 不一致时报告具体 mismatch；
 * - 目录级诊断输出 PROJECTION_MISMATCH 违规。
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  checkProjectionParity,
  diagnoseSessionDirectory,
} from '../../scripts/session-doctor';

const SESSION_ID = 'session_projection_fixture';

const EVENTS = [
  {
    type: 'user/message',
    schemaVersion: 1,
    seq: 1,
    time: 1000,
    sessionId: SESSION_ID,
    data: { messageId: 'm1', content: 'hello' },
  },
  {
    type: 'assistant/text',
    schemaVersion: 1,
    seq: 2,
    time: 2000,
    sessionId: SESSION_ID,
    data: { messageId: 'm2', content: 'hi' },
  },
];

function writeSession(
  root: string,
  messages: Array<Record<string, unknown>>
): string {
  const dir = join(root, SESSION_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'events.jsonl'),
    EVENTS.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );
  writeFileSync(
    join(dir, 'messages.jsonl'),
    messages.map((m) => JSON.stringify(m)).join('\n') + '\n',
    'utf8'
  );
  return dir;
}

const LEGAL_MESSAGES = [
  { id: 'm1', role: 'user', content: 'hello', lastEventSeq: 1 },
  { id: 'm2', role: 'assistant', content: 'hi', lastEventSeq: 2 },
];

describe('checkProjectionParity / diagnoseSessionDirectory', () => {
  test('事件派生与投影一致 ⇒ ok，无 PROJECTION_MISMATCH', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-projection-parity-'));
    try {
      const dir = writeSession(root, LEGAL_MESSAGES);
      const parity = checkProjectionParity(dir);
      expect(parity.ok).toBe(true);
      expect(parity.mismatches).toEqual([]);
      const diagnostic = diagnoseSessionDirectory(dir, SESSION_ID);
      expect(
        diagnostic.violations.filter((v) => v.code === 'PROJECTION_MISMATCH')
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('投影正文被改写 ⇒ 报具体 mismatch 且诊断输出 PROJECTION_MISMATCH', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-projection-parity-'));
    try {
      const dir = writeSession(root, [
        { id: 'm1', role: 'user', content: 'tampered', lastEventSeq: 1 },
        { id: 'm2', role: 'assistant', content: 'hi', lastEventSeq: 2 },
      ]);
      const parity = checkProjectionParity(dir);
      expect(parity.ok).toBe(false);
      expect(parity.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'm1',
            kind: 'content_mismatch',
          }),
        ])
      );
      const diagnostic = diagnoseSessionDirectory(dir, SESSION_ID);
      expect(diagnostic.violations.map((v) => v.code)).toContain(
        'PROJECTION_MISMATCH'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('投影缺少消息 / 多出消息均报 mismatch', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-projection-parity-'));
    try {
      const dir = writeSession(root, [
        { id: 'm1', role: 'user', content: 'hello', lastEventSeq: 1 },
        { id: 'ghost', role: 'assistant', content: 'ghost', lastEventSeq: 99 },
      ]);
      const parity = checkProjectionParity(dir);
      expect(parity.ok).toBe(false);
      expect(parity.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'm2', kind: 'missing_in_projection' }),
          expect.objectContaining({ id: 'ghost', kind: 'missing_in_events' }),
        ])
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
