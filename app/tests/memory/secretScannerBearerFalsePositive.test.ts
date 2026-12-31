/** #2769：Bearer/Basic 规则不误伤文档/代码里的普通短语 */
import { describe, expect, it } from 'bun:test';
import { redactSecretsFully } from '@openliri/infra/security/scanner/secret';

describe('#2769 redactSecretsFully Bearer/Basic 误报', () => {
  it('Bearer auth / Basic auth / Bearer token 等普通短语保持原样', () => {
    const input = [
      'Shared MCP Streamable HTTP transport (Bearer auth, /healthz, stateful sessions)',
      '# Streamable HTTP + Bearer auth + /healthz + 会话清理',
      'Authorization: Bearer token',
      'Basic auth is required for this API',
      'Bearer functionality should remain in docs',
      'Basic authentication is required for this API',
    ].join('\n');
    const result = redactSecretsFully(input);
    expect(result.hit).toBe(false);
    expect(result.text).toBe(input);
  });

  it('真实 Bearer/Basic 凭据仍完整脱敏', () => {
    const secrets = [
      'eyJhbGciOiJIUzI1NiJ9.secretpayload',
      'abc123def456',
      'dXNlcjpwYXNz',
      'bearer-token-abc',
    ];
    for (const secret of secrets) {
      const result = redactSecretsFully(`Authorization: Bearer ${secret}`);
      expect(result.hit).toBe(true);
      expect(result.text).not.toContain(secret);
      expect(result.text).toContain('[REDACTED]');
    }
  });
});
