import type { CloudApiClient } from './api';

export interface CloudWorkspace {
  id: string;
  tenantId: string;
  name: string;
  createdBy: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface CloudSession {
  id: string;
  tenantId: string;
  userId: string;
  workspaceId: string | null;
  title: string;
  content: unknown;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface QuotaSummary {
  tenantId: string;
  monthlyTokenLimit: number;
  usedTokens: number;
  remainingTokens: number | null;
  windowStartedAt: number;
  windowEndsAt: number;
}

export interface UsageEvent {
  id: string;
  tenantId: string;
  userId: string | null;
  workspaceId: string | null;
  sessionId: string | null;
  metric: string;
  quantity: number;
  costMicros: number;
  createdAt: number;
}

export interface UsageSummary {
  tenantId: string;
  from: number;
  to: number;
  metrics: Array<{
    metric: string;
    quantity: number;
    costMicros: number;
    events: number;
  }>;
  totalQuantity: number;
  totalCostMicros: number;
}

export interface BillingInvoice {
  id: string;
  tenantId: string;
  periodStart: number;
  periodEnd: number;
  totalQuantity: number;
  totalCostMicros: number;
  status: 'issued' | 'paid' | 'void';
  issuedBy: string | null;
  createdAt: number;
  paidAt: number | null;
}

export interface BillingRefund {
  id: string;
  invoiceId: string;
  tenantId: string;
  amountMicros: number;
  reason: string | null;
  createdBy: string | null;
  createdAt: number;
}

export interface CloudProfile {
  user: Record<string, unknown>;
  activeTenantId: string;
  role: string;
  memberships: Array<Record<string, unknown>>;
}

function queryString(
  params: Record<string, string | number | undefined>
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

export class CloudResourceApi {
  constructor(private readonly api: CloudApiClient) {}

  getMe(): Promise<CloudProfile> {
    return this.api.request<CloudProfile>('/v1/me');
  }

  listWorkspaces(options: { limit?: number; cursor?: string } = {}): Promise<{
    workspaces: CloudWorkspace[];
    nextCursor: string | null;
  }> {
    return this.api.request(
      `/v1/workspaces${queryString(options)}`
    );
  }

  async createWorkspace(
    name: string,
    idempotencyKey?: string
  ): Promise<CloudWorkspace> {
    const result = await this.api.request<{ workspace: CloudWorkspace }>(
      '/v1/workspaces',
      {
        method: 'POST',
        body: { name },
        ...(idempotencyKey
          ? { headers: { 'idempotency-key': idempotencyKey } }
          : {}),
      }
    );
    return result.workspace;
  }

  async updateWorkspace(
    workspaceId: string,
    input: { name: string; version: number; idempotencyKey?: string }
  ): Promise<CloudWorkspace> {
    const result = await this.api.request<{ workspace: CloudWorkspace }>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        method: 'PATCH',
        body: { name: input.name, version: input.version },
        ...(input.idempotencyKey
          ? { headers: { 'idempotency-key': input.idempotencyKey } }
          : {}),
      }
    );
    return result.workspace;
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.api.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: 'DELETE' }
    );
  }

  listSessions(options: { limit?: number; cursor?: string } = {}): Promise<{
    sessions: CloudSession[];
    nextCursor: string | null;
  }> {
    return this.api.request(`/v1/sessions${queryString(options)}`);
  }

  async createSession(input: {
    title: string;
    workspaceId?: string;
    content?: unknown;
    idempotencyKey?: string;
  }): Promise<CloudSession> {
    const result = await this.api.request<{ session: CloudSession }>(
      '/v1/sessions',
      {
        method: 'POST',
        body: {
          title: input.title,
          ...(input.workspaceId !== undefined
            ? { workspace_id: input.workspaceId }
            : {}),
          ...(input.content !== undefined
            ? { content: input.content }
            : {}),
        },
        ...(input.idempotencyKey
          ? { headers: { 'idempotency-key': input.idempotencyKey } }
          : {}),
      }
    );
    return result.session;
  }

  async updateSession(
    sessionId: string,
    input: {
      title?: string;
      workspaceId?: string | null;
      content?: unknown;
      version: number;
      idempotencyKey?: string;
    }
  ): Promise<CloudSession> {
    const result = await this.api.request<{ session: CloudSession }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'PATCH',
        body: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.workspaceId !== undefined
            ? { workspace_id: input.workspaceId }
            : {}),
          ...(input.content !== undefined
            ? { content: input.content }
            : {}),
          version: input.version,
        },
        ...(input.idempotencyKey
          ? { headers: { 'idempotency-key': input.idempotencyKey } }
          : {}),
      }
    );
    return result.session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.api.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
  }

  async getQuota(): Promise<QuotaSummary> {
    const result = await this.api.request<{ quota: QuotaSummary }>(
      '/v1/quota'
    );
    return result.quota;
  }

  async updateQuota(monthlyTokenLimit: number): Promise<QuotaSummary> {
    const result = await this.api.request<{ quota: QuotaSummary }>(
      '/v1/quota',
      {
        method: 'PUT',
        body: { monthly_token_limit: monthlyTokenLimit },
      }
    );
    return result.quota;
  }

  listUsage(
    options: { limit?: number; cursor?: string } = {}
  ): Promise<{ events: UsageEvent[]; nextCursor: string | null }> {
    return this.api.request(`/v1/usage${queryString(options)}`);
  }

  async getUsageSummary(
    options: { from?: number; to?: number } = {}
  ): Promise<UsageSummary> {
    const result = await this.api.request<{ summary: UsageSummary }>(
      `/v1/usage/summary${queryString(options)}`
    );
    return result.summary;
  }

  async issueInvoice(
    input: {
      periodStart: number;
      periodEnd: number;
      idempotencyKey?: string;
    }
  ): Promise<BillingInvoice> {
    const result = await this.api.request<{ invoice: BillingInvoice }>(
      '/v1/billing/invoices',
      {
        method: 'POST',
        body: {
          period_start: input.periodStart,
          period_end: input.periodEnd,
        },
        ...(input.idempotencyKey
          ? { headers: { 'idempotency-key': input.idempotencyKey } }
          : {}),
      }
    );
    return result.invoice;
  }

  listInvoices(
    options: { limit?: number; cursor?: string } = {}
  ): Promise<{ invoices: BillingInvoice[]; nextCursor: string | null }> {
    return this.api.request(
      `/v1/billing/invoices${queryString(options)}`
    );
  }

  async markInvoicePaid(invoiceId: string): Promise<BillingInvoice> {
    const result = await this.api.request<{ invoice: BillingInvoice }>(
      `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/mark-paid`,
      { method: 'POST' }
    );
    return result.invoice;
  }

  async voidInvoice(invoiceId: string): Promise<BillingInvoice> {
    const result = await this.api.request<{ invoice: BillingInvoice }>(
      `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/void`,
      { method: 'POST' }
    );
    return result.invoice;
  }

  refundInvoice(
    invoiceId: string,
    input: { amountMicros: number; reason?: string }
  ): Promise<{
    refund: BillingRefund;
    refundedMicros: number;
    remainingRefundableMicros: number;
  }> {
    return this.api.request(
      `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/refunds`,
      {
        method: 'POST',
        body: {
          amount_micros: input.amountMicros,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
      }
    );
  }

  listInvoiceRefunds(
    invoiceId: string,
    options: { limit?: number; cursor?: string } = {}
  ): Promise<{ refunds: BillingRefund[]; nextCursor: string | null }> {
    return this.api.request(
      `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/refunds${queryString(options)}`
    );
  }
}
