import { createCodeChallenge, createCodeVerifier, randomToken } from './pkce';
import { MemoryTokenStore } from './tokenStore';
import {
  CloudAuthError,
  type CloudAuthClientOptions,
  type CloudAuthState,
  type CloudTokenStore,
  type CloudTokens,
  type DeviceAuthorization,
  type TokenResponseWire,
} from './types';

const DEFAULT_SCOPES = ['openid', 'profile', 'offline_access', 'cloud.api'];

export interface LoginRequest {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
}

export class CloudAuthClient {
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly tokenStore: CloudTokenStore;
  private readonly storageKey: string;
  private refreshPromise: Promise<CloudTokens> | null = null;
  private mutation: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: CloudAuthClientOptions) {
    this.issuer = options.issuer.replace(/\/+$/, '');
    this.clientId = options.clientId;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleepImpl =
      options.sleepImpl ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.tokenStore = options.tokenStore ?? new MemoryTokenStore();
    this.storageKey =
      options.storageKey ?? `cloud-account:${options.clientId}`;
  }

  private scopes(scopes?: string[]): string[] {
    return scopes ?? this.options.scopes ?? DEFAULT_SCOPES;
  }

  private requireRedirectUri(redirectUri?: string): string {
    const resolved = redirectUri ?? this.options.redirectUri;
    if (!resolved) {
      throw new Error('redirect_uri_required');
    }
    return resolved;
  }

  private clientParams(): Record<string, string> {
    return this.options.clientSecret
      ? {
          client_id: this.clientId,
          client_secret: this.options.clientSecret,
        }
      : { client_id: this.clientId };
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(task, task);
    this.mutation = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  createLoginRequest(input?: {
    redirectUri?: string;
    scopes?: string[];
  }): LoginRequest {
    const redirectUri = this.requireRedirectUri(input?.redirectUri);
    const codeVerifier = createCodeVerifier();
    const state = randomToken(16);
    const nonce = randomToken(16);
    const url = new URL(`${this.issuer}/oauth/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', this.scopes(input?.scopes).join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', createCodeChallenge(codeVerifier));
    url.searchParams.set('code_challenge_method', 'S256');
    return {
      url: url.toString(),
      state,
      nonce,
      codeVerifier,
      redirectUri,
    };
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri?: string;
  }): Promise<CloudTokens> {
    const data = await this.postForm<TokenResponseWire>('/oauth/token', {
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: this.requireRedirectUri(input.redirectUri),
      code_verifier: input.codeVerifier,
      ...this.clientParams(),
    });
    return this.storeTokenResponse(data, null);
  }

  async getTokens(): Promise<CloudTokens | null> {
    return this.tokenStore.load(this.storageKey);
  }

  async getAuthState(): Promise<CloudAuthState> {
    const tokens = await this.getTokens();
    if (!tokens) return 'anonymous';
    if (tokens.refreshToken || tokens.expiresAt > this.now()) {
      return 'authenticated';
    }
    return 'anonymous';
  }

  async getAccessToken(options?: {
    refreshSkewMs?: number;
  }): Promise<string> {
    const tokens = await this.tokenStore.load(this.storageKey);
    if (!tokens) {
      throw new CloudAuthError(
        'NOT_AUTHENTICATED',
        401,
        'Not authenticated'
      );
    }
    const skew = options?.refreshSkewMs ?? 30_000;
    if (tokens.expiresAt - this.now() > skew) {
      return tokens.accessToken;
    }
    if (tokens.refreshToken) {
      const refreshed = await this.refresh();
      return refreshed.accessToken;
    }
    if (tokens.expiresAt > this.now()) {
      return tokens.accessToken;
    }
    await this.tokenStore.clear(this.storageKey);
    throw new CloudAuthError(
      'NOT_AUTHENTICATED',
      401,
      'Session expired and no refresh token is available'
    );
  }

  refresh(): Promise<CloudTokens> {
    if (this.refreshPromise) return this.refreshPromise;
    const operation = this.serialize(async () => {
      const current = await this.tokenStore.load(this.storageKey);
      if (!current || !current.refreshToken) {
        await this.tokenStore.clear(this.storageKey);
        throw new CloudAuthError(
          'NOT_AUTHENTICATED',
          401,
          'No refresh token available'
        );
      }
      let data: TokenResponseWire;
      try {
        data = await this.postForm<TokenResponseWire>('/oauth/token', {
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
          ...this.clientParams(),
        });
      } catch (error) {
        if (
          error instanceof CloudAuthError &&
          (error.code === 'invalid_grant' || error.code === 'invalid_token')
        ) {
          await this.tokenStore.clear(this.storageKey);
        }
        throw error;
      }
      return this.storeTokenResponse(data, current);
    });
    this.refreshPromise = operation.finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  switchTenant(tenantId: string): Promise<CloudTokens> {
    return this.serialize(async () => {
      const current = await this.tokenStore.load(this.storageKey);
      if (!current || !current.refreshToken) {
        throw new CloudAuthError(
          'NOT_AUTHENTICATED',
          401,
          'No refresh token available for tenant switch'
        );
      }
      const data = await this.postForm<TokenResponseWire>(
        '/oauth/tenant/switch',
        {
          refresh_token: current.refreshToken,
          tenant_id: tenantId,
          ...this.clientParams(),
        }
      );
      return this.storeTokenResponse(data, current);
    });
  }

  async logout(): Promise<void> {
    const tokens = await this.tokenStore.load(this.storageKey);
    const token = tokens?.refreshToken ?? tokens?.accessToken;
    if (token) {
      try {
        await this.postForm<Record<string, unknown>>('/oauth/revoke', {
          token,
          token_type_hint: tokens?.refreshToken ? 'refresh_token' : 'access_token',
          ...this.clientParams(),
        });
      } catch {
        // 撤销远端失败也应清除本地凭据；调用方可据此提示用户。
      }
    }
    await this.tokenStore.clear(this.storageKey);
  }

  async startDeviceAuthorization(input?: {
    scope?: string;
  }): Promise<DeviceAuthorization> {
    const scope = input?.scope ?? this.scopes().join(' ');
    const data = await this.postForm<Record<string, unknown>>(
      '/oauth/device_authorization',
      {
        ...this.clientParams(),
        ...(scope ? { scope } : {}),
      }
    );
    if (
      typeof data.device_code !== 'string' ||
      typeof data.user_code !== 'string' ||
      typeof data.verification_uri !== 'string'
    ) {
      throw new CloudAuthError(
        'invalid_response',
        502,
        'Invalid device authorization response'
      );
    }
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      ...(typeof data.verification_uri_complete === 'string'
        ? { verificationUriComplete: data.verification_uri_complete }
        : {}),
      expiresIn:
        typeof data.expires_in === 'number' ? data.expires_in : 600,
      interval: typeof data.interval === 'number' ? data.interval : 5,
    };
  }

  async pollDeviceToken(input: {
    deviceCode: string;
    intervalSeconds?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<CloudTokens> {
    const startedAt = this.now();
    let intervalMs = (input.intervalSeconds ?? 5) * 1000;
    const timeoutMs = input.timeoutMs ?? 300_000;
    while (this.now() - startedAt < timeoutMs) {
      if (input.signal?.aborted) {
        throw new CloudAuthError('aborted', 0, 'Device flow was aborted');
      }
      try {
        const data = await this.postForm<TokenResponseWire>('/oauth/token', {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: input.deviceCode,
          ...this.clientParams(),
        });
        return await this.storeTokenResponse(data, null);
      } catch (error) {
        if (error instanceof CloudAuthError) {
          if (error.code === 'authorization_pending') {
            await this.sleepImpl(intervalMs);
            continue;
          }
          if (error.code === 'slow_down') {
            intervalMs += 5_000;
            await this.sleepImpl(intervalMs);
            continue;
          }
        }
        throw error;
      }
    }
    throw new CloudAuthError(
      'expired_token',
      400,
      'Device authorization timed out'
    );
  }

  private async storeTokenResponse(
    data: TokenResponseWire,
    previous: CloudTokens | null
  ): Promise<CloudTokens> {
    if (typeof data.access_token !== 'string' || !data.access_token) {
      throw new CloudAuthError(
        'invalid_response',
        502,
        'Missing access token in response'
      );
    }
    const expiresIn =
      typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 0;
    const tokens: CloudTokens = {
      accessToken: data.access_token,
      refreshToken:
        typeof data.refresh_token === 'string' && data.refresh_token
          ? data.refresh_token
          : previous?.refreshToken ?? null,
      tokenType:
        typeof data.token_type === 'string' ? data.token_type : 'Bearer',
      expiresAt: this.now() + expiresIn * 1000,
      scope:
        typeof data.scope === 'string'
          ? data.scope
          : previous?.scope ?? '',
      ...(typeof data.id_token === 'string'
        ? { idToken: data.id_token }
        : previous?.idToken
          ? { idToken: previous.idToken }
          : {}),
      ...(typeof data.tenant_id === 'string'
        ? { tenantId: data.tenant_id }
        : previous?.tenantId
          ? { tenantId: previous.tenantId }
          : {}),
    };
    await this.tokenStore.save(this.storageKey, tokens);
    return tokens;
  }

  private async postForm<T>(
    path: string,
    params: Record<string, string>
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.issuer}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
    });
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const record =
        data && typeof data === 'object'
          ? (data as Record<string, unknown>)
          : {};
      const code =
        typeof record.error === 'string' ? record.error : 'oauth_error';
      const description =
        typeof record.error_description === 'string'
          ? record.error_description
          : undefined;
      throw new CloudAuthError(code, response.status, description);
    }
    if (!data || typeof data !== 'object') {
      throw new CloudAuthError(
        'invalid_response',
        response.status,
        'Invalid OAuth response'
      );
    }
    return data as T;
  }
}
