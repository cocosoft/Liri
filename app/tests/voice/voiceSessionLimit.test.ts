/**
 * HTTP 语音会话上限回归（P1-09）
 */
import { describe, it, expect } from 'bun:test';
import type http from 'http';
import {
  handleStartVoiceSession,
  MAX_VOICE_SESSIONS,
} from '../../src/infrastructure/http/handlers/voice-handlers';

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

describe('voice session limit', () => {
  it('超过最大会话数时返回 429 而不是无限增长', async () => {
    for (let i = 0; i < MAX_VOICE_SESSIONS; i++) {
      const { res, read } = createRes();
      await handleStartVoiceSession({} as http.IncomingMessage, res);
      expect(read().status).toBe(200);
    }

    const overflow = createRes();
    await handleStartVoiceSession(
      {} as http.IncomingMessage,
      overflow.res
    );

    expect(overflow.read().status).toBe(429);
    const parsed = JSON.parse(overflow.read().body) as {
      error?: { message?: string };
    };
    expect(parsed.error?.message).toContain('会话');
  });
});
