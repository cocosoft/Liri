import { HttpError } from './errors';
import { hasTenantPermission } from './policy';
import type { QuotaService } from './quotaService';
import type { MembershipRole } from './types';

export interface ModelProxyServiceOptions {
  upstreamUrl?: string;
  upstreamApiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ModelProxyCallInput {
  tenantId: string;
  userId: string;
  role: MembershipRole;
  body: Record<string, unknown>;
  requestId?: string;
}

function extractUsageTokens(data: unknown): number {
  if (!data || typeof data !== 'object') return 0;
  const usage = (data as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return 0;
  const record = usage as Record<string, unknown>;
  if (
    typeof record.total_tokens === 'number' &&
    Number.isFinite(record.total_tokens) &&
    record.total_tokens > 0
  ) {
    return Math.floor(record.total_tokens);
  }
  const prompt =
    typeof record.prompt_tokens === 'number' &&
    Number.isFinite(record.prompt_tokens)
      ? record.prompt_tokens
      : 0;
  const completion =
    typeof record.completion_tokens === 'number' &&
    Number.isFinite(record.completion_tokens)
      ? record.completion_tokens
      : 0;
  const total = Math.floor(prompt + completion);
  return total > 0 ? total : 0;
}

export class ModelProxyService {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly quotaService: QuotaService,
    private readonly options: ModelProxyServiceOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async chatCompletion(input: ModelProxyCallInput): Promise<unknown> {
    if (!hasTenantPermission(input.role, 'useModel')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    if (!this.options.upstreamUrl) {
      throw new HttpError(
        503,
        'MODEL_PROXY_NOT_CONFIGURED',
        'Model proxy upstream is not configured'
      );
    }
    this.quotaService.assertWithinQuota(input.tenantId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.upstreamUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(this.options.upstreamApiKey
            ? { authorization: `Bearer ${this.options.upstreamApiKey}` }
            : {}),
        },
        body: JSON.stringify(input.body),
        signal: controller.signal,
      });
    } catch {
      throw new HttpError(
        502,
        'MODEL_UPSTREAM_ERROR',
        'Model upstream request failed'
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new HttpError(
        502,
        'MODEL_UPSTREAM_ERROR',
        'Model upstream returned an error'
      );
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new HttpError(
        502,
        'MODEL_UPSTREAM_ERROR',
        'Invalid model upstream response'
      );
    }
    const tokens = extractUsageTokens(data);
    if (tokens > 0) {
      this.quotaService.recordUsage({
        tenantId: input.tenantId,
        userId: input.userId,
        metric: 'tokens',
        quantity: tokens,
        // 上游调用已真实消耗 token，必须记账；超额由下一次调用前的 assertWithinQuota 拦截。
        allowOverQuota: true,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      });
    }
    return data;
  }
}
