import { CloudApiClient, type CloudApiRequestInit } from './api';
import { CloudAuthClient } from './client';
import { MemoryTokenStore } from './tokenStore';
import type { CloudAuthClientOptions, CloudTokenStore } from './types';

export interface CloudAccountManagerOptions {
  issuer: string;
  clientId: string;
  redirectUri?: string;
  scopes?: string[];
  clientSecret?: string;
  apiBaseUrl?: string;
  storageKeyPrefix?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  tokenStore?: CloudTokenStore;
}

function abortError(): Error {
  const error = new Error('Account scope changed');
  error.name = 'AbortError';
  return error;
}

export class CloudAccountManager {
  private readonly tokenStore: CloudTokenStore;
  private readonly storageKeyPrefix: string;
  private readonly accounts = new Map<string, CloudAuthClient>();
  private activeAccountId: string | null = null;
  private scopeGeneration = 0;
  private scopeController = new AbortController();

  constructor(private readonly options: CloudAccountManagerOptions) {
    this.tokenStore = options.tokenStore ?? new MemoryTokenStore();
    this.storageKeyPrefix = options.storageKeyPrefix ?? 'cloud-account';
  }

  private createScopedFetch(
    scopeSignal: AbortSignal,
    generation: number
  ): typeof fetch {
    return (async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const callerSignal = init?.signal ?? null;
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (scopeSignal.aborted || callerSignal?.aborted) {
        controller.abort();
      } else {
        scopeSignal.addEventListener('abort', abort, { once: true });
        callerSignal?.addEventListener('abort', abort, { once: true });
      }
      try {
        const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
        const response = await fetchImpl(input, {
          ...init,
          signal: controller.signal,
        });
        if (
          generation !== this.scopeGeneration ||
          scopeSignal.aborted ||
          callerSignal?.aborted
        ) {
          throw abortError();
        }
        return response;
      } finally {
        scopeSignal.removeEventListener('abort', abort);
        callerSignal?.removeEventListener('abort', abort);
      }
    }) as unknown as typeof fetch;
  }

  private rotateScope(): void {
    this.scopeController.abort();
    this.scopeGeneration += 1;
    this.scopeController = new AbortController();
  }

  private getOrCreateAccount(accountId: string): CloudAuthClient {
    const existing = this.accounts.get(accountId);
    if (existing) return existing;
    const authOptions: CloudAuthClientOptions = {
      issuer: this.options.issuer,
      clientId: this.options.clientId,
      redirectUri: this.options.redirectUri,
      scopes: this.options.scopes,
      clientSecret: this.options.clientSecret,
      fetchImpl: this.options.fetchImpl,
      now: this.options.now,
      sleepImpl: this.options.sleepImpl,
      tokenStore: this.tokenStore,
      storageKey: `${this.storageKeyPrefix}:${accountId}`,
    };
    const client = new CloudAuthClient(authOptions);
    this.accounts.set(accountId, client);
    return client;
  }

  getActiveAccountId(): string | null {
    return this.activeAccountId;
  }

  switchTo(accountId: string): CloudAuthClient {
    if (!accountId) throw new Error('invalid_account_id');
    this.rotateScope();
    this.activeAccountId = accountId;
    return this.getOrCreateAccount(accountId);
  }

  getActiveAuthClient(): CloudAuthClient {
    if (!this.activeAccountId) {
      throw new Error('no_active_account');
    }
    return this.getOrCreateAccount(this.activeAccountId);
  }

  requestApi<T>(
    path: string,
    init: CloudApiRequestInit = {}
  ): Promise<T> {
    if (!this.activeAccountId) {
      return Promise.reject(new Error('no_active_account'));
    }
    const client = this.getOrCreateAccount(this.activeAccountId);
    const scopeController = this.scopeController;
    const generation = this.scopeGeneration;
    const api = new CloudApiClient(client, {
      baseUrl: this.options.apiBaseUrl ?? this.options.issuer,
      fetchImpl: this.createScopedFetch(
        scopeController.signal,
        generation
      ),
    });
    return api.request<T>(path, init);
  }

  async logoutActive(): Promise<void> {
    if (!this.activeAccountId) return;
    const accountId = this.activeAccountId;
    const client = this.getOrCreateAccount(accountId);
    this.rotateScope();
    await client.logout();
    this.activeAccountId = null;
  }

  async logoutAccount(accountId: string): Promise<void> {
    const client = this.getOrCreateAccount(accountId);
    if (this.activeAccountId === accountId) {
      this.rotateScope();
      await client.logout();
      this.activeAccountId = null;
      return;
    }
    await client.logout();
  }

  dispose(): void {
    this.scopeController.abort();
    this.scopeGeneration += 1;
  }
}
