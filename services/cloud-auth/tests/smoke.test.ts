import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';
import { checkDeployment } from '../src/smoke';

describe('deployment smoke check', () => {
  it('passes against a healthy app and fails on a broken endpoint', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://smoke.test' },
    });
    const app = createHttpApp(core);
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => app.handle(new Request(String(input), init))) as typeof fetch;
    const healthy = await checkDeployment('https://smoke.test/', fetchImpl);
    expect(healthy.ok).toBe(true);
    expect(healthy.checks.map((check) => check.name)).toEqual([
      'health',
      'discovery',
      'jwks',
    ]);

    const broken = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response('down', { status: 503 });
      }
      return fetchImpl(input);
    }) as typeof fetch;
    const unhealthy = await checkDeployment('https://smoke.test', broken);
    expect(unhealthy.ok).toBe(false);
    expect(unhealthy.checks[0]?.ok).toBe(false);
  });
});
