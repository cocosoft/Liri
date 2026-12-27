/**
 * MCPOAuthProvider.revokeToken 透传 accessToken 回归（issue #287）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMCPOAuthProvider } from '@openliri/mcp/auth/MCPOAuthProvider';

describe('MCPOAuthProvider.revokeToken（issue #287）', () => {
  it('非空 token 发送到 /revoke；空 token 不发请求', async () => {
    const captured: Array<{ path: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({
          path: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const provider = createMCPOAuthProvider('srv', {
        authorizeUrl: `${baseUrl}/authorize`,
        tokenUrl: `${baseUrl}/token`,
        profileUrl: `${baseUrl}/user`,
        clientId: 'cid',
        clientSecret: 'sec',
        redirectUri: 'http://localhost/cb',
      } as never);

      await provider.revokeToken('access-123');
      expect(captured).toHaveLength(1);
      expect(captured[0]!.path).toBe('/revoke');
      const params = new URLSearchParams(captured[0]!.body);
      expect(params.get('token')).toBe('access-123');
      expect(params.get('token_type_hint')).toBe('access_token');

      captured.length = 0;
      await provider.revokeToken();
      await provider.revokeToken('   ');
      expect(captured).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
