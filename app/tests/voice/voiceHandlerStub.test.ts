/**
 * HTTP 桩接口语义回归（P1-09）
 */
import { describe, it, expect } from 'bun:test';
import type http from 'http';
import { handleVoiceUpload } from '../../src/infrastructure/http/handlers/voice-handlers';

describe('voice HTTP stubs', () => {
  it('/v1/voice/upload 返回 501 而不是伪造 200 空结果', async () => {
    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        body = chunk ?? '';
      },
    } as unknown as http.ServerResponse;

    await handleVoiceUpload({} as http.IncomingMessage, res);

    expect(status).toBe(501);
    const parsed = JSON.parse(body) as { error?: { code?: string } };
    expect(parsed.error?.code).toBe('not_implemented');
  });
});
