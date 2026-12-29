/**
 * #1779/#1780：LocalHTTPService WS upgrade 路由与最小握手响应回归。
 */
import { describe, expect, it } from 'bun:test';
import {
  createUpgradeResponse,
  VOICE_WS_PATHS,
} from '../../src/infrastructure/http/LocalHTTPService';

describe('LocalHTTPService voice/wake upgrade', () => {
  it('upgrade 白名单包含 /v1/voice/stt、/voice、/wake', () => {
    expect(VOICE_WS_PATHS.has('/v1/voice/stt')).toBe(true);
    expect(VOICE_WS_PATHS.has('/voice')).toBe(true);
    expect(VOICE_WS_PATHS.has('/wake')).toBe(true);
  });

  it('createUpgradeResponse 将 101 握手头直接写入 socket', () => {
    const chunks: string[] = [];
    const res = createUpgradeResponse({
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    });
    res.writeHead(101, {
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Accept': 'abc',
    });
    expect(chunks.join('')).toContain('HTTP/1.1 101 Switching Protocols');
    expect(chunks.join('')).toContain('Upgrade: websocket');
    expect(chunks.join('')).toContain('Sec-WebSocket-Accept: abc');
  });
});
