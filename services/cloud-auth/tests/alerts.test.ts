import { describe, expect, it } from 'bun:test';
import { sendWebhookAlert } from '../src/alerts';

describe('outbox failure alert', () => {
  it('posts a minimal failure summary with optional bearer token', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    await sendWebhookAlert(
      'https://alerts.test/hook',
      {
        type: 'email_outbox.failed',
        failedCount: 2,
        timestamp: 1_800_000_000_000,
      },
      { token: 'alert-secret', fetchImpl }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://alerts.test/hook');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer alert-secret');
    const body = JSON.parse(String(calls[0]?.init.body)) as any;
    expect(body).toEqual({
      type: 'email_outbox.failed',
      failedCount: 2,
      timestamp: 1_800_000_000_000,
    });
    expect(String(calls[0]?.init.body)).not.toContain('@');
  });
});
