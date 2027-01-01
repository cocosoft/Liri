import type { CloudAuthClient } from './client';
import { CloudApiError } from './types';

export interface CloudApiClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface CloudApiRequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class CloudApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly auth: CloudAuthClient,
    options: CloudApiClientOptions
  ) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async send<T>(
    path: string,
    token: string,
    init: CloudApiRequestInit
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(init.body !== undefined
        ? { 'content-type': 'application/json' }
        : {}),
      ...(init.headers ?? {}),
      authorization: `Bearer ${token}`,
    };
    const response = await this.fetchImpl(
      `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`,
      {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined
          ? { body: JSON.stringify(init.body) }
          : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      }
    );
    const requestId = response.headers.get('x-request-id') ?? undefined;
    if (response.status === 204) {
      return undefined as T;
    }
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const envelope =
        data && typeof data === 'object' && 'error' in data
          ? (data as { error?: Record<string, unknown> }).error ?? {}
          : {};
      const code =
        typeof envelope.code === 'string' ? envelope.code : 'API_ERROR';
      const message =
        typeof envelope.message === 'string'
          ? envelope.message
          : `Request failed with status ${response.status}`;
      throw new CloudApiError(code, response.status, message, requestId);
    }
    return data as T;
  }

  async request<T>(
    path: string,
    init: CloudApiRequestInit = {}
  ): Promise<T> {
    const token = await this.auth.getAccessToken();
    try {
      return await this.send<T>(path, token, init);
    } catch (error) {
      if (error instanceof CloudApiError && error.status === 401) {
        const refreshed = await this.auth.refresh();
        return this.send<T>(path, refreshed.accessToken, init);
      }
      throw error;
    }
  }
}
