/**
 * OAuth 设备流参数保护回归（issue #211）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DeviceAuthorizationFlow } from '@openliri/infra/oauth/flows/DeviceAuthorizationFlow';
import type { OAuthConfig } from '@openliri/infra/oauth/types';

describe('DeviceAuthorizationFlow 安全参数保护（issue #211）', () => {
  it('additionalParams 不能覆盖 client_id/scope 等保留参数，扩展参数保留', async () => {
    const captured: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            device_code: 'dev-1',
            user_code: 'user-1',
            verification_uri: 'https://example.test/device',
            expires_in: 600,
            interval: 1,
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const config: OAuthConfig = {
        authorizeUrl: `${baseUrl}/authorize`,
        tokenUrl: `${baseUrl}/token`,
        profileUrl: `${baseUrl}/user`,
        clientId: 'cid',
        scopes: ['read'],
        redirectUri: 'http://localhost/cb',
      };
      const flow = new DeviceAuthorizationFlow(config);

      const result = await flow.startDeviceAuthorization({
        additionalParams: {
          client_id: 'evil-client',
          scope: 'admin',
          grant_type: 'evil-grant',
          device_code: 'evil-code',
          audience: 'api',
        },
      });

      expect(result.deviceCode).toBe('dev-1');
      expect(captured).toHaveLength(1);
      const params = new URLSearchParams(captured[0]!);
      expect(params.get('client_id')).toBe('cid');
      expect(params.get('scope')).toBe('read');
      expect(params.get('audience')).toBe('api');
      expect(params.get('grant_type')).toBeNull();
      expect(params.get('device_code')).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
