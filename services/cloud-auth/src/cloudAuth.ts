import { randomBytes } from 'node:crypto';
import {
  createDefaultConfig,
  type CloudAuthConfig,
  type CloudAuthConfigOverrides,
} from './config';
import { AuthService } from './authService';
import type { EmailSender } from './email';
import { JwtKeyRing } from './jwt';
import {
  FileSigningKeyStore,
  loadOrCreateDataKey,
  type SigningKeyStore,
} from './keyStore';
import { BillingService } from './billingService';
import { CloudResourceService } from './cloudResourceService';
import { ModelProxyService } from './modelProxyService';
import { QuotaService } from './quotaService';
import { CloudAuthStore } from './store';
import { TenantService } from './tenantService';

export interface CloudAuthOptions {
  config?: CloudAuthConfigOverrides;
  dbPath?: string;
  now?: () => number;
  keyRing?: JwtKeyRing;
  keyFilePath?: string;
  keyStore?: SigningKeyStore;
  emailSender?: EmailSender;
  mfaKey?: Buffer;
  mfaKeyFilePath?: string;
  modelProxyFetch?: typeof fetch;
}

export class CloudAuth {
  readonly config: CloudAuthConfig;
  readonly store: CloudAuthStore;
  readonly keyRing: JwtKeyRing;
  readonly tenantService: TenantService;
  readonly authService: AuthService;
  readonly resourceService: CloudResourceService;
  readonly quotaService: QuotaService;
  readonly billingService: BillingService;
  readonly modelProxyService: ModelProxyService;
  readonly now: () => number;
  readonly dataKey: Buffer;
  emailSender?: EmailSender;

  constructor(options: CloudAuthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.emailSender = options.emailSender;
    this.config = createDefaultConfig(options.config);
    this.dataKey =
      options.mfaKey ??
      (options.mfaKeyFilePath
        ? loadOrCreateDataKey(options.mfaKeyFilePath)
        : randomBytes(32));
    this.store = new CloudAuthStore(options.dbPath ?? ':memory:');
    const keyStore =
      options.keyStore ??
      (options.keyFilePath
        ? new FileSigningKeyStore(options.keyFilePath)
        : undefined);
    const initialKeys = keyStore ? keyStore.load() : [];
    const keyRetentionMs = Math.max(
      this.config.signingKeyRetentionSeconds * 1000,
      (this.config.accessTokenTtlSeconds + this.config.clockSkewSeconds) * 1000
    );
    this.keyRing =
      options.keyRing ??
      new JwtKeyRing({
        now: this.now,
        keyRetentionMs,
        initialKeys,
        ...(keyStore
          ? { onKeysChanged: (keys) => keyStore.save(keys) }
          : {}),
      });
    this.tenantService = new TenantService(this.store, {
      now: this.now,
      requireEmailVerification: this.config.requireEmailVerification,
    });
    this.authService = new AuthService(
      this.store,
      this.config,
      this.tenantService,
      this.keyRing,
      { now: this.now, mfaKey: this.dataKey }
    );
    this.resourceService = new CloudResourceService(this.store, this.now);
    this.quotaService = new QuotaService(this.store, {
      now: this.now,
      defaultMonthlyTokenLimit: this.config.defaultMonthlyTokenLimit,
      tokenPriceMicrosPer1K: this.config.tokenPriceMicrosPer1K,
    });
    this.billingService = new BillingService(
      this.store,
      this.quotaService,
      this.now
    );
    this.modelProxyService = new ModelProxyService(this.quotaService, {
      ...(this.config.modelUpstreamUrl
        ? { upstreamUrl: this.config.modelUpstreamUrl }
        : {}),
      ...(this.config.modelUpstreamApiKey
        ? { upstreamApiKey: this.config.modelUpstreamApiKey }
        : {}),
      timeoutMs: this.config.modelProxyTimeoutMs,
      ...(options.modelProxyFetch
        ? { fetchImpl: options.modelProxyFetch }
        : {}),
    });
  }

  close(): void {
    this.store.close();
  }
}
