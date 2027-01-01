import { newId } from './crypto';
import { HttpError } from './errors';
import { hasTenantPermission, type TenantPermission } from './policy';
import type { CloudAuthStore } from './store';
import type {
  MembershipRole,
  TenantQuotaRecord,
  UsageEventRecord,
} from './types';

const QUOTA_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface QuotaSummary {
  tenantId: string;
  monthlyTokenLimit: number;
  usedTokens: number;
  remainingTokens: number | null;
  windowStartedAt: number;
  windowEndsAt: number;
}

export interface RecordUsageInput {
  tenantId: string;
  userId?: string;
  workspaceId?: string;
  sessionId?: string;
  metric?: string;
  quantity: number;
  costMicros?: number;
  requestId?: string;
  allowOverQuota?: boolean;
}

export class QuotaService {
  private readonly now: () => number;
  private readonly defaultMonthlyTokenLimit: number;
  private readonly tokenPriceMicrosPer1K: number;

  constructor(
    private readonly store: CloudAuthStore,
    options: {
      now?: () => number;
      defaultMonthlyTokenLimit?: number;
      tokenPriceMicrosPer1K?: number;
    } = {}
  ) {
    this.now = options.now ?? Date.now;
    this.defaultMonthlyTokenLimit =
      options.defaultMonthlyTokenLimit ?? 1_000_000;
    this.tokenPriceMicrosPer1K = options.tokenPriceMicrosPer1K ?? 0;
  }

  private assertPermission(
    role: MembershipRole,
    permission: TenantPermission
  ): void {
    if (!hasTenantPermission(role, permission)) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
  }

  private loadOrCreateQuota(tenantId: string): TenantQuotaRecord {
    const now = this.now();
    let quota = this.store.findTenantQuota(tenantId);
    if (!quota) {
      quota = {
        tenantId,
        monthlyTokenLimit: this.defaultMonthlyTokenLimit,
        usedTokens: 0,
        windowStartedAt: now,
        windowEndsAt: now + QUOTA_WINDOW_MS,
        updatedAt: now,
      };
      this.store.insertTenantQuota(quota);
      return quota;
    }
    if (now >= quota.windowEndsAt) {
      quota = {
        ...quota,
        usedTokens: 0,
        windowStartedAt: now,
        windowEndsAt: now + QUOTA_WINDOW_MS,
        updatedAt: now,
      };
      this.store.updateTenantQuota(quota);
    }
    return quota;
  }

  private summarize(quota: TenantQuotaRecord): QuotaSummary {
    return {
      tenantId: quota.tenantId,
      monthlyTokenLimit: quota.monthlyTokenLimit,
      usedTokens: quota.usedTokens,
      remainingTokens:
        quota.monthlyTokenLimit > 0
          ? Math.max(0, quota.monthlyTokenLimit - quota.usedTokens)
          : null,
      windowStartedAt: quota.windowStartedAt,
      windowEndsAt: quota.windowEndsAt,
    };
  }

  getQuota(tenantId: string, role: MembershipRole): QuotaSummary {
    this.assertPermission(role, 'viewQuota');
    return this.summarize(this.loadOrCreateQuota(tenantId));
  }

  setQuotaLimit(
    tenantId: string,
    actorId: string,
    role: MembershipRole,
    monthlyTokenLimit: number,
    requestId?: string
  ): QuotaSummary {
    this.assertPermission(role, 'manageQuota');
    if (!Number.isInteger(monthlyTokenLimit) || monthlyTokenLimit < 0) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'monthly_token_limit must be a non-negative integer'
      );
    }
    const now = this.now();
    const quota = this.loadOrCreateQuota(tenantId);
    const updated: TenantQuotaRecord = {
      ...quota,
      monthlyTokenLimit,
      updatedAt: now,
    };
    this.store.updateTenantQuota(updated);
    this.store.insertAuditEvent({
      id: newId('audit'),
      occurredAt: now,
      actorType: 'user',
      actorId,
      tenantId,
      action: 'quota.update',
      resourceType: 'quota',
      resourceId: tenantId,
      result: 'success',
      requestId: requestId ?? null,
      clientId: null,
      reasonCode: null,
    });
    return this.summarize(updated);
  }

  assertWithinQuota(tenantId: string): QuotaSummary {
    const quota = this.loadOrCreateQuota(tenantId);
    if (
      quota.monthlyTokenLimit > 0 &&
      quota.usedTokens >= quota.monthlyTokenLimit
    ) {
      throw new HttpError(
        429,
        'QUOTA_EXCEEDED',
        'Tenant token quota exceeded'
      );
    }
    return this.summarize(quota);
  }

  recordUsage(input: RecordUsageInput): {
    quota: QuotaSummary;
    event: UsageEventRecord;
  } {
    if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Usage quantity must be a positive integer'
      );
    }
    const now = this.now();
    let result: { quota: QuotaSummary; event: UsageEventRecord } | null = null;
    this.store.transaction(() => {
      const quota = this.loadOrCreateQuota(input.tenantId);
      if (
        !input.allowOverQuota &&
        quota.monthlyTokenLimit > 0 &&
        quota.usedTokens + input.quantity > quota.monthlyTokenLimit
      ) {
        throw new HttpError(
          429,
          'QUOTA_EXCEEDED',
          'Tenant token quota exceeded'
        );
      }
      const updated: TenantQuotaRecord = {
        ...quota,
        usedTokens: quota.usedTokens + input.quantity,
        updatedAt: now,
      };
      this.store.updateTenantQuota(updated);
      const metric = input.metric ?? 'tokens';
      const costMicros =
        input.costMicros !== undefined
          ? input.costMicros
          : metric === 'tokens'
            ? Math.round(
                (input.quantity * this.tokenPriceMicrosPer1K) / 1000
              )
            : 0;
      const event: UsageEventRecord = {
        id: newId('usage'),
        tenantId: input.tenantId,
        userId: input.userId ?? null,
        workspaceId: input.workspaceId ?? null,
        sessionId: input.sessionId ?? null,
        metric,
        quantity: input.quantity,
        costMicros,
        createdAt: now,
      };
      this.store.insertUsageEvent(event);
      result = { quota: this.summarize(updated), event };
    });
    if (!result) {
      throw new HttpError(500, 'INTERNAL_ERROR', 'Usage recording failed');
    }
    return result;
  }

  listUsage(
    tenantId: string,
    role: MembershipRole,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): UsageEventRecord[] {
    this.assertPermission(role, 'viewQuota');
    return this.store.listUsageEventsPage(tenantId, limit, cursor);
  }

  summarizeUsage(
    tenantId: string,
    role: MembershipRole,
    options: { from?: number; to?: number } = {}
  ): {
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
  } {
    this.assertPermission(role, 'viewQuota');
    const to = options.to ?? this.now();
    const from = options.from ?? to - QUOTA_WINDOW_MS;
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from > to
    ) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Invalid usage summary range'
      );
    }
    const metrics = this.store.summarizeUsageEvents(
      tenantId,
      from,
      to
    );
    return {
      tenantId,
      from,
      to,
      metrics,
      totalQuantity: metrics.reduce(
        (sum, entry) => sum + entry.quantity,
        0
      ),
      totalCostMicros: metrics.reduce(
        (sum, entry) => sum + entry.costMicros,
        0
      ),
    };
  }
}
