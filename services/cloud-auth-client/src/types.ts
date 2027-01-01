export type CloudAuthState = 'anonymous' | 'authenticated';

export interface CloudTokens {
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  expiresAt: number;
  scope: string;
  idToken?: string;
  tenantId?: string;
}

export interface TokenResponseWire {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  tenant_id?: string;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

export interface CloudTokenStore {
  load(key: string): Promise<CloudTokens | null> | CloudTokens | null;
  save(key: string, tokens: CloudTokens): Promise<void> | void;
  clear(key: string): Promise<void> | void;
}

export interface CloudAuthClientOptions {
  issuer: string;
  clientId: string;
  redirectUri?: string;
  scopes?: string[];
  clientSecret?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  tokenStore?: CloudTokenStore;
  storageKey?: string;
}

export class CloudAuthError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'CloudAuthError';
  }
}

export class CloudApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message?: string,
    public readonly requestId?: string
  ) {
    super(message ?? code);
    this.name = 'CloudApiError';
  }
}
