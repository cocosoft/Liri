import { describe, expect, it } from 'bun:test';
import {
  CloudApiClient,
  CloudAuthClient,
  CloudResourceApi,
  MemoryTokenStore,
} from '../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function createResourceApi(fetchImpl: typeof fetch) {
  const now = 1_800_000_000_000;
  const store = new MemoryTokenStore();
  await store.save('cloud-account:liri-desktop', {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    tokenType: 'Bearer',
    expiresAt: now + 600_000,
    scope: 'cloud.api',
  });
  const auth = new CloudAuthClient({
    issuer: 'https://auth.test',
    clientId: 'liri-desktop',
    now: () => now,
    tokenStore: store,
    fetchImpl,
  });
  const api = new CloudApiClient(auth, {
    baseUrl: 'https://api.test',
    fetchImpl,
  });
  return new CloudResourceApi(api);
}

describe('CloudResourceApi', () => {
  it('wraps workspace/session CRUD with idempotency and version fields', async () => {
    const calls: Array<{
      method: string;
      url: string;
      body?: unknown;
      headers: Record<string, string>;
    }> = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        method: init?.method ?? 'GET',
        url,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        headers,
      });
      if (url.endsWith('/v1/workspaces') && init?.method === 'POST') {
        return jsonResponse({ workspace: { id: 'ws1', name: 'Docs' } }, 201);
      }
      if (url.includes('/v1/workspaces/ws1') && init?.method === 'PATCH') {
        return jsonResponse({ workspace: { id: 'ws1', version: 2 } });
      }
      if (url.endsWith('/v1/sessions') && init?.method === 'POST') {
        return jsonResponse({ session: { id: 's1', version: 1 } }, 201);
      }
      if (url.includes('/v1/sessions/s1') && init?.method === 'PATCH') {
        return jsonResponse({ session: { id: 's1', version: 2 } });
      }
      return jsonResponse({ deleted: true });
    }) as typeof fetch;
    const resources = await createResourceApi(fetchImpl);
    await resources.createWorkspace('Docs', 'ws-key');
    const updated = await resources.updateWorkspace('ws1', {
      name: 'Docs v2',
      version: 1,
      idempotencyKey: 'ws-update',
    });
    expect(updated.version).toBe(2);
    await resources.createSession({
      title: 'Chat',
      workspaceId: 'ws1',
      content: { text: 'hello' },
      idempotencyKey: 's-key',
    });
    await resources.updateSession('s1', {
      title: 'Chat v2',
      workspaceId: null,
      content: { text: 'v2' },
      version: 1,
    });
    await resources.deleteSession('s1');
    await resources.deleteWorkspace('ws1');

    const postWorkspace = calls[0];
    expect(postWorkspace?.method).toBe('POST');
    expect(postWorkspace?.url).toBe('https://api.test/v1/workspaces');
    expect(postWorkspace?.body).toEqual({ name: 'Docs' });
    expect(postWorkspace?.headers['idempotency-key']).toBe('ws-key');
    expect(calls[1]?.body).toEqual({ name: 'Docs v2', version: 1 });
    expect(calls[1]?.headers['idempotency-key']).toBe('ws-update');
    expect(calls[2]?.body).toEqual({
      title: 'Chat',
      workspace_id: 'ws1',
      content: { text: 'hello' },
    });
    expect(calls[3]?.body).toEqual({
      title: 'Chat v2',
      workspace_id: null,
      content: { text: 'v2' },
      version: 1,
    });
    expect(calls[4]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.test/v1/sessions/s1',
    });
    expect(calls[5]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.test/v1/workspaces/ws1',
    });
  });

  it('wraps billing invoice issue/list/pay calls', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown; headers: Record<string, string> }> = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        method: init?.method ?? 'GET',
        url,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        headers,
      });
      if (url.endsWith('/v1/billing/invoices') && init?.method === 'POST') {
        return jsonResponse({ invoice: { id: 'inv1', status: 'issued' } }, 201);
      }
      if (url.includes('/mark-paid')) {
        return jsonResponse({ invoice: { id: 'inv1', status: 'paid' } });
      }
      if (url.includes('/void')) {
        return jsonResponse({ invoice: { id: 'inv1', status: 'void' } });
      }
      if (url.endsWith('/refunds') && init?.method === 'POST') {
        return jsonResponse(
          {
            refund: { id: 'ref1' },
            refundedMicros: 40,
            remainingRefundableMicros: 60,
          },
          201
        );
      }
      if (url.includes('/refunds')) {
        return jsonResponse({ refunds: [], nextCursor: null });
      }
      return jsonResponse({ invoices: [], nextCursor: null });
    }) as typeof fetch;
    const resources = await createResourceApi(fetchImpl);
    const invoice = await resources.issueInvoice({
      periodStart: 10,
      periodEnd: 20,
      idempotencyKey: 'inv-key',
    });
    expect(invoice.id).toBe('inv1');
    expect(calls[0]?.headers['idempotency-key']).toBe('inv-key');
    expect(calls[0]?.body).toEqual({ period_start: 10, period_end: 20 });
    await resources.listInvoices({ limit: 5, cursor: 'next' });
    expect(calls[1]?.url).toBe(
      'https://api.test/v1/billing/invoices?limit=5&cursor=next'
    );
    const paid = await resources.markInvoicePaid('inv1');
    expect(paid.status).toBe('paid');
    expect(calls[2]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/v1/billing/invoices/inv1/mark-paid',
    });
    const voided = await resources.voidInvoice('inv1');
    expect(voided.status).toBe('void');
    expect(calls[3]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/v1/billing/invoices/inv1/void',
    });
    const refund = await resources.refundInvoice('inv1', {
      amountMicros: 40,
      reason: 'partial',
    });
    expect(refund.remainingRefundableMicros).toBe(60);
    expect(calls[4]?.body).toEqual({
      amount_micros: 40,
      reason: 'partial',
    });
    await resources.listInvoiceRefunds('inv1', { limit: 3 });
    expect(calls[5]?.url).toBe(
      'https://api.test/v1/billing/invoices/inv1/refunds?limit=3'
    );
  });

  it('wraps quota and usage query parameters and profile', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      urls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/v1/me')) {
        return jsonResponse({
          user: { email: 'alice@example.test' },
          activeTenantId: 't1',
          role: 'owner',
          memberships: [],
        });
      }
      if (url.endsWith('/v1/quota') && init?.method === 'PUT') {
        return jsonResponse({ quota: { monthlyTokenLimit: 100 } });
      }
      if (url.startsWith('https://api.test/v1/quota')) {
        return jsonResponse({ quota: { monthlyTokenLimit: 1000 } });
      }
      if (url.includes('/v1/usage/summary')) {
        return jsonResponse({
          summary: {
            tenantId: 't1',
            from: 1,
            to: 2,
            metrics: [],
            totalQuantity: 0,
            totalCostMicros: 0,
          },
        });
      }
      return jsonResponse({ events: [], nextCursor: null });
    }) as typeof fetch;
    const resources = await createResourceApi(fetchImpl);
    const profile = await resources.getMe();
    expect(profile.activeTenantId).toBe('t1');
    expect((await resources.getQuota()).monthlyTokenLimit).toBe(1000);
    expect((await resources.updateQuota(100)).monthlyTokenLimit).toBe(100);
    await resources.listUsage({ limit: 10, cursor: 'abc' });
    const summary = await resources.getUsageSummary({ from: 5, to: 6 });
    expect(summary.totalCostMicros).toBe(0);
    expect(urls).toContain('GET https://api.test/v1/usage?limit=10&cursor=abc');
    expect(urls).toContain(
      'GET https://api.test/v1/usage/summary?from=5&to=6'
    );
    expect(urls).toContain('PUT https://api.test/v1/quota');
  });
});
