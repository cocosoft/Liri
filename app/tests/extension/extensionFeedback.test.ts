/**
 * W6：扩展 Badcase 反馈包构建（脱敏敏感值/用户路径 + 事件截断）。
 */
import { describe, expect, it } from 'bun:test';

import {
  buildExtensionFeedbackBundle,
  redactExtensionFeedbackJson,
} from '../../src/extension/ExtensionFeedback';

describe('ExtensionFeedback（W6）', () => {
  it('脱敏密钥、键值凭据与用户 home 路径，保留事件结构与终止归因', () => {
    const raw = JSON.stringify({
      message:
        'failed with api_key=supersecret and sk-proj-123456789012345678901234',
      path: 'C:\\Users\\alice\\project\\secret.txt',
      nested: { token: 'abc123', terminationReason: 'error' },
    });
    const result = redactExtensionFeedbackJson(raw);
    expect(result.hit).toBe(true);
    expect(result.json).not.toContain('supersecret');
    expect(result.json).not.toContain('sk-proj-123456789012345678901234');
    expect(result.json).not.toContain('alice');
    expect(result.json).toContain('[REDACTED]');
    expect(result.json).toContain('terminationReason');
    expect(result.json).toContain('error');
  });

  it('构建反馈包时截断事件数量并附带扩展诊断快照', () => {
    const events = Array.from({ length: 5 }, (_, index) => ({
      seq: index + 1,
      type: 'tool/call',
      input: { apiKey: `secret-${index}` },
    }));
    const result = buildExtensionFeedbackBundle({
      extensionDiagnostics: {
        extensionCount: 1,
        loaded: [],
        auditEvents: 2,
        extensions: [],
      },
      events,
      maxEvents: 2,
      generatedAt: '2026-12-31T00:00:00.000Z',
      note: 'user feedback',
    });
    expect(result.eventCount).toBe(2);
    const parsed = JSON.parse(result.json) as {
      version: number;
      generatedAt: string;
      eventCount: number;
      events: Array<{ seq: number }>;
      extensionDiagnostics: { extensionCount: number };
    };
    expect(parsed.version).toBe(1);
    expect(parsed.generatedAt).toBe('2026-12-31T00:00:00.000Z');
    expect(parsed.eventCount).toBe(2);
    expect(parsed.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(parsed.extensionDiagnostics.extensionCount).toBe(1);
    expect(result.json).not.toContain('secret-');
  });
});
