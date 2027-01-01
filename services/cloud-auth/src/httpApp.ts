import { isIP } from 'node:net';
import { CloudAuth } from './cloudAuth';
import {
  newId,
  randomToken,
  sha256Hex,
  timingSafeStringEqual,
} from './crypto';
import { HttpError, isHttpError } from './errors';
import {
  FixedWindowRateLimiter,
  type RateLimiter,
} from './rateLimit';
import { decodeCursor, encodeCursor, parseLimit } from './pagination';
import { accountPageScript } from './accountPage';
import {
  forgotPasswordPageScript,
  registerPageScript,
} from './authPages';
import {
  resetPasswordPageScript,
  verifyEmailPageScript,
} from './emailPages';
import { passkeyLoginScript, passkeyMfaScript } from './passkeyBrowser';
import type { AccessTokenPrincipal } from './types';

const WEB_SESSION_COOKIE = 'liri_web_session';
const LOGIN_CSRF_COOKIE = 'liri_login_csrf';

const OAUTH_ERROR_CODE_MAP: Record<string, string> = {
  INVALID_REQUEST: 'invalid_request',
  VALIDATION_FAILED: 'invalid_request',
  INVALID_CSRF: 'invalid_request',
  PAYLOAD_TOO_LARGE: 'invalid_request',
  TENANT_FORBIDDEN: 'access_denied',
  FORBIDDEN: 'access_denied',
  UNAUTHENTICATED: 'access_denied',
  RATE_LIMITED: 'temporarily_unavailable',
  NOT_FOUND: 'invalid_request',
};

export interface HttpApp {
  handle(request: Request, clientIp?: string): Promise<Response>;
}

interface RouteContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  clientIp: string;
}

type RouteHandler = (ctx: RouteContext) => Promise<Response> | Response;

interface Route {
  method: string;
  regex: RegExp;
  handler: RouteHandler;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeReturnTo(value: string | null | undefined): string {
  if (!value) return '/';
  if (value === '/device') return '/device';
  if (value === '/account') return '/account';
  if (value === '/oauth/authorize' || value.startsWith('/oauth/authorize?')) {
    return value;
  }
  return '/';
}

function parseCookies(request: Request): Map<string, string> {
  const result = new Map<string, string>();
  const header = request.headers.get('cookie');
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || result.has(key)) continue;
    try {
      result.set(key, decodeURIComponent(value));
    } catch {
      result.set(key, value);
    }
  }
  return result;
}

async function readBodyText(
  request: Request,
  maxBodyBytes: number
): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors after limit exceeded
        }
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已取消/释放的 reader 再次释放可忽略。
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
    'utf8'
  );
}

async function parseBody(
  request: Request,
  maxBodyBytes: number
): Promise<Record<string, unknown>> {
  const contentType = (
    request.headers.get('content-type') ?? ''
  ).toLowerCase();
  const isJson = contentType.includes('application/json');
  const isForm =
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.length === 0;
  if (!isJson && !isForm) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported content type');
  }
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (!Number.isFinite(declaredLength) || declaredLength < 0) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Invalid content length');
    }
    if (declaredLength > maxBodyBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
    }
  }
  const text = await readBodyText(request, maxBodyBytes);
  if (isJson) {
    if (!text.trim()) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid_json_object');
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'INVALID_REQUEST', 'Invalid JSON body');
    }
  }
  const params = new URLSearchParams(text);
  const body: Record<string, string> = {};
  for (const [key, value] of params) body[key] = value;
  return body;
}

function requiredString(
  body: Record<string, unknown>,
  key: string,
  code = 'INVALID_REQUEST'
): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, code, `Missing ${key}`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string
): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function webSessionCookie(token: string, maxAgeSeconds: number): string {
  return `${WEB_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

function clearWebSessionCookie(): string {
  return `${WEB_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function sanitizedInvitation(invitation: Record<string, unknown>): Record<string, unknown> {
  const { tokenHash: _tokenHash, ...safe } = invitation;
  return safe;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right)
    );
    return `{${entries
      .map(
        ([key, entry]) =>
          `${JSON.stringify(key)}:${stableStringify(entry)}`
      )
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface HttpAppOptions {
  rateLimiter?: RateLimiter;
}

export function createHttpApp(
  core: CloudAuth,
  options: HttpAppOptions = {}
): HttpApp {
  const baseHeaders = (requestId: string, request: Request): Headers => {
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'X-Request-Id': requestId,
    });
    const origin = request.headers.get('origin');
    if (origin && core.config.allowedCorsOrigins.includes(origin)) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Credentials', 'true');
      headers.set('Vary', 'Origin');
      headers.set(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Idempotency-Key'
      );
      headers.set(
        'Access-Control-Allow-Methods',
        'GET, POST, PATCH, DELETE, OPTIONS'
      );
    }
    return headers;
  };

  const rateLimiter = options.rateLimiter ?? new FixedWindowRateLimiter(core.now);
  const parseRequest = (request: Request) =>
    parseBody(request, core.config.maxBodyBytes);

  const resolveClientIp = (request: Request, explicit?: string): string => {
    const peer = explicit && explicit.trim().length > 0 ? explicit.trim() : 'local';
    if (!core.config.trustProxy) return peer;
    const forwarded = request.headers.get('x-forwarded-for');
    if (forwarded) {
      const entries = forwarded
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const hops = Math.max(1, Math.floor(core.config.trustedProxyHops));
      const candidate =
        entries[entries.length - hops] ?? entries[entries.length - 1];
      if (candidate && isIP(candidate) !== 0) return candidate;
    }
    const realIp = request.headers.get('x-real-ip')?.trim();
    if (realIp && isIP(realIp) !== 0) return realIp;
    return peer;
  };

  const enforceRateLimit = async (key: string, max: number): Promise<void> => {
    const decision = await rateLimiter.consume(
      key,
      max,
      core.config.rateLimits.windowSeconds * 1000
    );
    if (!decision.allowed) {
      throw new HttpError(
        429,
        'RATE_LIMITED',
        'Too many requests',
        undefined,
        decision.retryAfterSeconds
      );
    }
  };

  const enforceTenantWrite = async (
    principal: AccessTokenPrincipal,
    clientIp: string
  ): Promise<void> => {
    await enforceRateLimit(
      `tenant_write:${principal.userId}:${clientIp}`,
      core.config.rateLimits.tenantWriteMax
    );
  };

  const retryAfterHeaders = (error: HttpError): HeadersInit | undefined =>
    error.retryAfterSeconds === undefined
      ? undefined
      : { 'Retry-After': String(error.retryAfterSeconds) };

  const withIdempotency = async (
    args: { request: Request; url: URL; requestId: string },
    principal: AccessTokenPrincipal,
    body: Record<string, unknown>,
    execute: () => Promise<Response> | Response
  ): Promise<Response> => {
    const key = args.request.headers.get('idempotency-key');
    if (!key) return execute();
    if (key.length > 200) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid idempotency key');
    }
    const scope = `${principal.userId}:${args.request.method.toUpperCase()}:${args.url.pathname}`;
    const requestHash = sha256Hex(stableStringify(body));
    const now = core.now();
    const existing = core.store.findIdempotencyKey(scope, key);
    if (existing) {
      if (existing.expiresAt < now) {
        core.store.deleteIdempotencyKey(scope, key);
      } else if (existing.requestHash !== requestHash) {
        throw new HttpError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key reused with a different request'
        );
      } else {
        return json(
          JSON.parse(existing.responseBody),
          existing.statusCode,
          args.requestId,
          args.request,
          { 'Idempotent-Replayed': 'true' }
        );
      }
    }
    const response = await execute();
    if (response.status >= 200 && response.status < 300) {
      const responseBody = await response.clone().text();
      core.store.insertIdempotencyKey({
        scope,
        key,
        requestHash,
        statusCode: response.status,
        responseBody,
        createdAt: now,
        expiresAt: now + 24 * 60 * 60 * 1000,
      });
    }
    return response;
  };

  const applyExtraHeaders = (headers: Headers, extra?: HeadersInit): void => {
    if (!extra) return;
    new Headers(extra).forEach((value, key) => headers.append(key, value));
  };

  const json = (
    body: unknown,
    status: number,
    requestId: string,
    request: Request,
    extraHeaders?: HeadersInit
  ): Response => {
    const headers = baseHeaders(requestId, request);
    headers.set('Content-Type', 'application/json; charset=utf-8');
    applyExtraHeaders(headers, extraHeaders);
    return new Response(JSON.stringify(body), { status, headers });
  };

  const noContent = (
    status: number,
    requestId: string,
    request: Request,
    extraHeaders?: HeadersInit
  ): Response => {
    const headers = baseHeaders(requestId, request);
    applyExtraHeaders(headers, extraHeaders);
    return new Response(null, { status, headers });
  };

  const redirect = (
    location: string,
    status: number,
    requestId: string,
    request: Request,
    extraHeaders?: HeadersInit
  ): Response => {
    const headers = baseHeaders(requestId, request);
    headers.set('Location', location);
    applyExtraHeaders(headers, extraHeaders);
    return new Response(null, { status, headers });
  };

  const html = (
    content: string,
    status: number,
    requestId: string,
    request: Request,
    extraHeaders?: HeadersInit
  ): Response => {
    const headers = baseHeaders(requestId, request);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
    );
    applyExtraHeaders(headers, extraHeaders);
    return new Response(content, { status, headers });
  };

  const oauthErrorResponse = (
    error: HttpError,
    requestId: string,
    request: Request
  ): Response => {
    const oauthCode = /^[a-z][a-z0-9_]*$/.test(error.code)
      ? error.code
      : (OAUTH_ERROR_CODE_MAP[error.code] ?? 'invalid_request');
    return json(
      {
        error: oauthCode,
        error_description: error.message,
        request_id: requestId,
      },
      error.status,
      requestId,
      request,
      retryAfterHeaders(error)
    );
  };

  const apiErrorResponse = (
    error: HttpError,
    requestId: string,
    request: Request
  ): Response =>
    json(
      {
        error: {
          code: error.code,
          message: error.message,
          requestId,
        },
      },
      error.status,
      requestId,
      request,
      retryAfterHeaders(error)
    );

  const authenticateWebUser = (request: Request) => {
    const token = parseCookies(request).get(WEB_SESSION_COOKIE);
    if (!token) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }
    return core.authService.authenticateWebSession(token);
  };

  const verifyCsrf = (
    request: Request,
    body?: Record<string, unknown>
  ): boolean => {
    const headerToken = request.headers.get('x-csrf-token');
    const bodyToken =
      typeof body?.csrf_token === 'string' ? body.csrf_token : '';
    const token =
      headerToken && headerToken.length > 0 ? headerToken : bodyToken;
    if (!token) return false;
    const cookies = parseCookies(request);
    const sessionToken = cookies.get(WEB_SESSION_COOKIE);
    if (
      sessionToken &&
      core.authService.verifyWebSessionCsrf(sessionToken, token)
    ) {
      return true;
    }
    const doubleSubmit = cookies.get(LOGIN_CSRF_COOKIE);
    return !!doubleSubmit && timingSafeStringEqual(doubleSubmit, token);
  };

  const requireAdmin = (request: Request): void => {
    const configuredHash = core.config.adminTokenHash;
    if (!configuredHash) {
      throw new HttpError(
        503,
        'ADMIN_DISABLED',
        'Admin operations are disabled'
      );
    }
    const header = request.headers.get('authorization');
    const match = header ? /^Bearer\s+(.+)$/i.exec(header) : null;
    if (
      !match ||
      !timingSafeStringEqual(sha256Hex(match[1].trim()), configuredHash)
    ) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid admin token');
    }
  };

  const requireBearer = (request: Request): AccessTokenPrincipal => {
    const header = request.headers.get('authorization');
    const match = header ? /^Bearer\s+(.+)$/i.exec(header) : null;
    if (!match) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Missing bearer token');
    }
    const principal = core.authService.verifyAccessToken(match[1].trim());
    if (!principal.scope.includes('cloud.api')) {
      throw new HttpError(403, 'FORBIDDEN', 'Missing cloud.api scope');
    }
    return principal;
  };

  const requireActiveTenant = (
    principal: AccessTokenPrincipal,
    tenantId: string,
    requestId: string
  ): void => {
    if (principal.tenantId !== tenantId) {
      core.tenantService.recordCrossTenantDenial(
        tenantId,
        principal.userId,
        requestId
      );
      throw new HttpError(403, 'TENANT_FORBIDDEN', 'Tenant access denied');
    }
  };

  const routes: Route[] = [
    {
      method: 'GET',
      regex: /^\/health$/,
      handler: ({ requestId, request }) =>
        json({ status: 'ok' }, 200, requestId, request),
    },
    {
      method: 'POST',
      regex: /^\/admin\/rotate-keys$/,
      handler: ({ request, requestId }) => {
        requireAdmin(request);
        const key = core.keyRing.rotate();
        core.store.insertAuditEvent({
          id: newId('audit'),
          occurredAt: core.now(),
          actorType: 'system',
          actorId: 'admin',
          tenantId: null,
          action: 'signing_key.rotate',
          resourceType: 'signing_key',
          resourceId: key.kid,
          result: 'success',
          requestId,
          clientId: null,
          reasonCode: null,
        });
        return json(
          { kid: key.kid, alg: key.alg },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/admin\/email-outbox$/,
      handler: ({ request, requestId, url }) => {
        requireAdmin(request);
        const statusRaw = url.searchParams.get('status');
        let status: 'pending' | 'delivered' | 'failed' | undefined;
        if (statusRaw !== null) {
          if (
            statusRaw !== 'pending' &&
            statusRaw !== 'delivered' &&
            statusRaw !== 'failed'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid status');
          }
          status = statusRaw;
        }
        const limit = parseLimit(url, 50, 100);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.store.listEmailOutboxPage({
          ...(status ? { status } : {}),
          limit: limit + 1,
          ...(cursor ? { cursor } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json(
          {
            messages: page.map((row) => ({
              id: row.id,
              status: row.status,
              attempts: row.attempts,
              nextAttemptAt: row.nextAttemptAt,
              lastError: row.lastError,
              createdAt: row.createdAt,
              deliveredAt: row.deliveredAt,
            })),
            nextCursor,
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/admin\/users$/,
      handler: ({ request, requestId, url }) => {
        requireAdmin(request);
        const limit = parseLimit(url, 50, 100);
        const query = url.searchParams.get('q') ?? undefined;
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.store.listAdminUsersPage({
          ...(query ? { query } : {}),
          limit: limit + 1,
          ...(cursor ? { cursor } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json({ users: page, nextCursor }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/admin\/tenants$/,
      handler: ({ request, requestId, url }) => {
        requireAdmin(request);
        const limit = parseLimit(url, 50, 100);
        const query = url.searchParams.get('q') ?? undefined;
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.store.listAdminTenantsPage({
          ...(query ? { query } : {}),
          limit: limit + 1,
          ...(cursor ? { cursor } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json(
          { tenants: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/admin\/stats$/,
      handler: ({ request, requestId }) => {
        requireAdmin(request);
        return json(
          { stats: core.store.getAdminStats(core.now()) },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/admin\/audit\/export$/,
      handler: ({ request, requestId, url }) => {
        requireAdmin(request);
        const tenantId = url.searchParams.get('tenantId') ?? undefined;
        const limit = parseLimit(url, 100, 200);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { occurredAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.occurredAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { occurredAt: parsed.occurredAt, id: parsed.id };
        }
        const rows = core.store.listAllAuditEventsPage({
          ...(tenantId ? { tenantId } : {}),
          limit: limit + 1,
          ...(cursor ? { cursor } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({
                occurredAt: last.occurredAt,
                id: last.id,
              })
            : null;
        return json(
          { events: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/admin\/email-outbox\/(?<id>[^/]+)\/retry$/,
      handler: ({ request, requestId, params }) => {
        requireAdmin(request);
        const requeued = core.store.requeueEmailOutbox(
          params.id ?? '',
          core.now()
        );
        if (!requeued) {
          throw new HttpError(404, 'NOT_FOUND', 'Outbox message not found');
        }
        return json({ requeued: true }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/\.well-known\/openid-configuration$/,
      handler: ({ requestId, request }) => {
        const issuer = core.config.issuer.replace(/\/+$/, '');
        return json(
          {
            issuer,
            authorization_endpoint: `${issuer}/oauth/authorize`,
            token_endpoint: `${issuer}/oauth/token`,
            revocation_endpoint: `${issuer}/oauth/revoke`,
            jwks_uri: `${issuer}/jwks.json`,
            device_authorization_endpoint: `${issuer}/oauth/device_authorization`,
            response_types_supported: ['code'],
            grant_types_supported: [
              'authorization_code',
              'refresh_token',
              'urn:ietf:params:oauth:grant-type:device_code',
            ],
            code_challenge_methods_supported: ['S256'],
            scopes_supported: [
              'openid',
              'profile',
              'email',
              'offline_access',
              'cloud.api',
            ],
            token_endpoint_auth_methods_supported: [
              'none',
              'client_secret_post',
            ],
            id_token_signing_alg_values_supported: ['ES256'],
            subject_types_supported: ['public'],
            claims_supported: [
              'sub',
              'iss',
              'aud',
              'exp',
              'iat',
              'nonce',
              'name',
              'email',
            ],
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/jwks\.json$/,
      handler: ({ requestId, request }) =>
        json(core.keyRing.jwks(), 200, requestId, request),
    },
    {
      method: 'POST',
      regex: /^\/oauth\/device_authorization$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const clientId = requiredString(body, 'client_id');
        await enforceRateLimit(
          `device_auth:${clientId}:${clientIp}`,
          core.config.rateLimits.deviceAuthorizationMax
        );
        const result = core.authService.startDeviceAuthorization({
          clientId,
          scope: optionalString(body, 'scope'),
          clientSecret: optionalString(body, 'client_secret'),
        });
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/oauth\/revoke$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const clientId = optionalString(body, 'client_id');
        await enforceRateLimit(
          `revoke:${clientId ?? 'unknown'}:${clientIp}`,
          core.config.rateLimits.tokenMax
        );
        core.authService.revokeToken({
          token: requiredString(body, 'token'),
          clientId,
          clientSecret: optionalString(body, 'client_secret'),
          requestId,
        });
        return json({}, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/oauth\/tenant\/switch$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const clientId = requiredString(body, 'client_id');
        await enforceRateLimit(
          `tenant_switch:${clientId}:${clientIp}`,
          core.config.rateLimits.tokenMax
        );
        const tokens = core.authService.switchTenant({
          refreshToken: requiredString(body, 'refresh_token'),
          clientId,
          tenantId: requiredString(body, 'tenant_id'),
          clientSecret: optionalString(body, 'client_secret'),
          requestId,
        });
        return json(tokens, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/oauth\/token$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const grantType = requiredString(body, 'grant_type');
        const clientId = requiredString(body, 'client_id');
        await enforceRateLimit(
          `token:${clientId}:${clientIp}`,
          core.config.rateLimits.tokenMax
        );
        if (grantType === 'authorization_code') {
          const tokens = core.authService.exchangeAuthorizationCode({
            code: requiredString(body, 'code'),
            clientId,
            redirectUri: requiredString(body, 'redirect_uri'),
            codeVerifier: requiredString(body, 'code_verifier'),
            clientSecret: optionalString(body, 'client_secret'),
            requestId,
          });
          return json(tokens, 200, requestId, request);
        }
        if (grantType === 'refresh_token') {
          const tokens = core.authService.refreshToken({
            refreshToken: requiredString(body, 'refresh_token'),
            clientId,
            clientSecret: optionalString(body, 'client_secret'),
            requestId,
          });
          return json(tokens, 200, requestId, request);
        }
        if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
          const tokens = core.authService.pollDeviceToken({
            deviceCode: requiredString(body, 'device_code'),
            clientId,
            clientSecret: optionalString(body, 'client_secret'),
            requestId,
          });
          return json(tokens, 200, requestId, request);
        }
        throw new HttpError(400, 'unsupported_grant_type', 'Unsupported grant type');
      },
    },
    {
      method: 'GET',
      regex: /^\/oauth\/authorize$/,
      handler: async ({ request, url, requestId, clientIp }) => {
        if (url.searchParams.get('response_type') !== 'code') {
          throw new HttpError(400, 'invalid_request', 'Only response_type=code is supported');
        }
        if (url.searchParams.get('code_challenge_method') !== 'S256') {
          throw new HttpError(400, 'invalid_request', 'code_challenge_method must be S256');
        }
        const state = url.searchParams.get('state');
        if (!state) {
          throw new HttpError(400, 'invalid_request', 'Missing state');
        }
        let user: ReturnType<typeof authenticateWebUser>;
        try {
          user = authenticateWebUser(request);
        } catch (error) {
          if (error instanceof HttpError && error.status === 401) {
            const returnTo = `${url.pathname}${url.search}`;
            return redirect(
              `/login?return_to=${encodeURIComponent(returnTo)}`,
              302,
              requestId,
              request
            );
          }
          throw error;
        }
        await enforceRateLimit(
          `authorize:${user.id}:${clientIp}`,
          core.config.rateLimits.authorizeMax
        );
        const result = core.authService.issueAuthorizationCode({
          userId: user.id,
          clientId: requiredString(
            { client_id: url.searchParams.get('client_id') ?? '' },
            'client_id',
            'invalid_request'
          ),
          redirectUri: requiredString(
            { redirect_uri: url.searchParams.get('redirect_uri') ?? '' },
            'redirect_uri',
            'invalid_request'
          ),
          codeChallenge: requiredString(
            { code_challenge: url.searchParams.get('code_challenge') ?? '' },
            'code_challenge',
            'invalid_request'
          ),
          scope: url.searchParams.get('scope') ?? undefined,
          nonce: url.searchParams.get('nonce') ?? undefined,
          tenantId: url.searchParams.get('tenant_id') ?? undefined,
        });
        const target = new URL(url.searchParams.get('redirect_uri') ?? '');
        target.searchParams.set('code', result.code);
        target.searchParams.set('state', state);
        return redirect(target.toString(), 302, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/login\/mfa$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const csrfCookie = parseCookies(request).get(LOGIN_CSRF_COOKIE);
        const csrfBody =
          typeof body.csrf_token === 'string' ? body.csrf_token : '';
        if (
          !csrfCookie ||
          !csrfBody ||
          !timingSafeStringEqual(csrfCookie, csrfBody)
        ) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `login_mfa:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const user = core.authService.verifyMfaChallenge(
          requiredString(body, 'challenge_token'),
          requiredString(body, 'code'),
          requestId
        );
        const session = core.authService.createWebSession(user.id);
        const returnTo = sanitizeReturnTo(
          typeof body.return_to === 'string' ? body.return_to : null
        );
        return redirect(returnTo, 303, requestId, request, {
          'Set-Cookie': webSessionCookie(
            session.token,
            core.config.webSessionTtlSeconds
          ),
        });
      },
    },
    {
      method: 'GET',
      regex: /^\/register$/,
      handler: ({ requestId, request }) => {
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri register</title></head>
<body>
<h1>Create account</h1>
<form id="register-form">
  <label>Name <input id="register-name" type="text" name="name" autocomplete="name" required></label>
  <label>Email <input id="register-email" type="email" name="email" autocomplete="email" required></label>
  <label>Password <input id="register-password" type="password" name="password" autocomplete="new-password" required minlength="8"></label>
  <button type="submit">Create account</button>
</form>
<p id="register-status" role="status"></p>
<p><a href="/login">Already have an account?</a></p>
${registerPageScript()}
</body></html>`;
        return html(content, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/forgot-password$/,
      handler: ({ requestId, request }) => {
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri reset password</title></head>
<body>
<h1>Forgot password</h1>
<form id="forgot-form">
  <label>Email <input id="forgot-email" type="email" name="email" autocomplete="email" required></label>
  <button type="submit">Send reset email</button>
</form>
<p id="forgot-status" role="status"></p>
<p><a href="/login">Back to sign in</a></p>
${forgotPasswordPageScript()}
</body></html>`;
        return html(content, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/verify-email$/,
      handler: ({ requestId, request }) => {
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri verify email</title></head>
<body>
<h1>Verify email</h1>
<p id="verify-status" role="status"></p>
<p><a href="/login">Go to sign in</a></p>
${verifyEmailPageScript()}
</body></html>`;
        return html(content, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/reset-password$/,
      handler: ({ requestId, request }) => {
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri reset password</title></head>
<body>
<h1>Reset password</h1>
<form id="reset-form">
  <label>New password <input id="new-password" type="password" autocomplete="new-password" required minlength="8"></label>
  <button type="submit">Reset password</button>
</form>
<p id="reset-status" role="status"></p>
<p><a href="/login">Go to sign in</a></p>
${resetPasswordPageScript()}
</body></html>`;
        return html(content, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/account$/,
      handler: ({ request, requestId }) => {
        try {
          authenticateWebUser(request);
        } catch (error) {
          if (error instanceof HttpError && error.status === 401) {
            return redirect(
              `/login?return_to=${encodeURIComponent('/account')}`,
              302,
              requestId,
              request
            );
          }
          throw error;
        }
        const csrfToken = randomToken(24);
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri account</title></head>
<body>
<h1>openliri account</h1>
<div id="account-app">
  <input type="hidden" id="csrf-token" value="${escapeHtml(csrfToken)}">
  <p id="account-status" role="status"></p>
  <dl>
    <dt>Email</dt><dd id="account-email"></dd>
    <dt>Name</dt><dd id="account-name"></dd>
    <dt>Active tenant</dt><dd id="account-tenant"></dd>
    <dt>Role</dt><dd id="account-role"></dd>
    <dt>Memberships</dt><dd id="account-memberships"></dd>
  </dl>
  <h2>OAuth sessions</h2>
  <ul id="sessions-list"></ul>
  <h2>Passkeys</h2>
  <ul id="passkeys-list"></ul>
  <button type="button" id="add-passkey">Add passkey</button>
  <h2>Change password</h2>
  <form id="password-form">
    <label>Current password <input id="current-password" type="password" autocomplete="current-password" required></label>
    <label>New password <input id="new-password" type="password" autocomplete="new-password" required minlength="8"></label>
    <button type="submit">Change password</button>
  </form>
  <button type="button" id="logout">Sign out</button>
</div>
${accountPageScript()}
</body></html>`;
        return html(content, 200, requestId, request, {
          'Set-Cookie': `${LOGIN_CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
        });
      },
    },
    {
      method: 'GET',
      regex: /^\/login$/,
      handler: ({ url, requestId, request }) => {
        const returnTo = sanitizeReturnTo(url.searchParams.get('return_to'));
        const csrfToken = randomToken(24);
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri login</title></head>
<body>
<h1>openliri sign in</h1>
<form method="post" action="/login">
  <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
  <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
  <label>Email <input type="email" name="email" autocomplete="username" required></label>
  <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
  <button type="submit">Sign in</button>
</form>
<p>
  <a href="${escapeHtml(`/register?return_to=${encodeURIComponent(returnTo)}`)}">Create account</a>
  · <a href="/forgot-password">Forgot password?</a>
</p>
<p id="passkey-error" role="alert"></p>
<button type="button" id="passkey-login">Sign in with Passkey</button>
${passkeyLoginScript()}
</body></html>`;
        return html(content, 200, requestId, request, {
          'Set-Cookie': `${LOGIN_CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
        });
      },
    },
    {
      method: 'POST',
      regex: /^\/login$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const csrfCookie = parseCookies(request).get(LOGIN_CSRF_COOKIE);
        const csrfBody =
          typeof body.csrf_token === 'string' ? body.csrf_token : '';
        if (!csrfCookie || !csrfBody || !timingSafeStringEqual(csrfCookie, csrfBody)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        const email = requiredString(body, 'email');
        const password = requiredString(body, 'password');
        await enforceRateLimit(
          `login:${email.trim().toLowerCase()}:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const login = core.authService.beginPasswordLogin(
          email,
          password,
          requestId
        );
        const returnTo = sanitizeReturnTo(
          typeof body.return_to === 'string' ? body.return_to : null
        );
        if (login.mfaRequired) {
          const csrfToken = randomToken(24);
          const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri MFA</title></head>
<body>
<h1>Two-factor verification</h1>
<form method="post" action="/login/mfa">
  <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
  <input type="hidden" name="challenge_token" value="${escapeHtml(login.challengeToken ?? '')}">
  <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
  <label>Code <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required></label>
  <button type="submit">Verify</button>
</form>
<p id="passkey-error" role="alert"></p>
<button type="button" id="passkey-mfa">Use Passkey</button>
${passkeyMfaScript()}
</body></html>`;
          return html(content, 200, requestId, request, {
            'Set-Cookie': `${LOGIN_CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
          });
        }
        if (!login.user) {
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
        }
        const session = core.authService.createWebSession(login.user.id);
        return redirect(returnTo, 303, requestId, request, {
          'Set-Cookie': webSessionCookie(
            session.token,
            core.config.webSessionTtlSeconds
          ),
        });
      },
    },
    {
      method: 'GET',
      regex: /^\/device$/,
      handler: ({ request, requestId }) => {
        try {
          authenticateWebUser(request);
        } catch (error) {
          if (error instanceof HttpError && error.status === 401) {
            return redirect(
              `/login?return_to=${encodeURIComponent('/device')}`,
              302,
              requestId,
              request
            );
          }
          throw error;
        }
        const csrfToken = randomToken(24);
        const content = `<!doctype html>
<html><head><meta charset="utf-8"><title>openliri device authorization</title></head>
<body>
<h1>Authorize device</h1>
<form method="post" action="/device">
  <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
  <label>User code <input type="text" name="user_code" autocomplete="off" required></label>
  <button type="submit" name="action" value="approve">Approve</button>
  <button type="submit" name="action" value="deny">Deny</button>
</form>
</body></html>`;
        return html(content, 200, requestId, request, {
          'Set-Cookie': `${LOGIN_CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
        });
      },
    },
    {
      method: 'POST',
      regex: /^\/device$/,
      handler: async ({ request, requestId }) => {
        let user: ReturnType<typeof authenticateWebUser>;
        try {
          user = authenticateWebUser(request);
        } catch (error) {
          if (error instanceof HttpError && error.status === 401) {
            return redirect(
              `/login?return_to=${encodeURIComponent('/device')}`,
              303,
              requestId,
              request
            );
          }
          throw error;
        }
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        const userCode = requiredString(body, 'user_code', 'VALIDATION_FAILED');
        if (body.action === 'deny') {
          core.authService.denyDeviceAuthorization({
            userCode,
            userId: user.id,
            requestId,
          });
        } else {
          core.authService.approveDeviceAuthorization({
            userCode,
            userId: user.id,
            requestId,
          });
        }
        return html(
          '<!doctype html><html><body><p>Device authorization handled.</p></body></html>',
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/register$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `register:${clientIp}`,
          core.config.rateLimits.registerMax
        );
        const result = core.authService.registerUser({
          email: requiredString(body, 'email', 'VALIDATION_FAILED'),
          password: requiredString(body, 'password', 'VALIDATION_FAILED'),
          name: requiredString(body, 'name', 'VALIDATION_FAILED'),
          requestId,
        });
        const session = core.authService.createWebSession(result.user.id);
        if (core.emailSender?.sendEmailVerification) {
          const verification = core.authService.createEmailVerification(
            result.user.id,
            requestId
          );
          if (!verification.alreadyVerified && verification.token) {
            try {
              await core.emailSender.sendEmailVerification({
                to: result.user.email,
                name: result.user.name,
                token: verification.token,
                expiresAt: verification.expiresAt ?? 0,
              });
            } catch {
              core.authService.revokeEmailToken(verification.token);
            }
          }
        }
        return json(
          {
            ...result,
            expiresAt: session.expiresAt,
            csrfToken: session.csrfToken,
          },
          201,
          requestId,
          request,
          {
            'Set-Cookie': webSessionCookie(
              session.token,
              core.config.webSessionTtlSeconds
            ),
          }
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/login$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        const email = requiredString(body, 'email', 'VALIDATION_FAILED');
        const password = requiredString(body, 'password', 'VALIDATION_FAILED');
        await enforceRateLimit(
          `login:${email.trim().toLowerCase()}:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const login = core.authService.beginPasswordLogin(
          email,
          password,
          requestId
        );
        if (login.mfaRequired) {
          return json(
            {
              mfaRequired: true,
              challengeToken: login.challengeToken,
              expiresAt: login.expiresAt,
            },
            200,
            requestId,
            request
          );
        }
        if (!login.user) {
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
        }
        const session = core.authService.createWebSession(login.user.id);
        return json(
          {
            mfaRequired: false,
            user: login.user,
            expiresAt: session.expiresAt,
            csrfToken: session.csrfToken,
          },
          200,
          requestId,
          request,
          {
            'Set-Cookie': webSessionCookie(
              session.token,
              core.config.webSessionTtlSeconds
            ),
          }
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/email\/verification$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `email_verify_request:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        if (
          !core.config.exposeEmailTokens &&
          !core.emailSender?.sendEmailVerification
        ) {
          throw new HttpError(
            503,
            'EMAIL_NOT_CONFIGURED',
            'Email delivery is not configured'
          );
        }
        const result = core.authService.createEmailVerification(
          user.id,
          requestId
        );
        if (result.alreadyVerified) {
          return json({ alreadyVerified: true }, 200, requestId, request);
        }
        const token = result.token ?? '';
        if (core.emailSender?.sendEmailVerification) {
          try {
            await core.emailSender.sendEmailVerification({
              to: user.email,
              name: user.name,
              token,
              expiresAt: result.expiresAt ?? 0,
            });
          } catch {
            core.authService.revokeEmailToken(token);
            throw new HttpError(
              502,
              'EMAIL_DELIVERY_FAILED',
              'Failed to deliver verification email'
            );
          }
        }
        const response: Record<string, unknown> = {
          sent: true,
          expiresAt: result.expiresAt,
        };
        if (core.config.exposeEmailTokens) response.token = token;
        return json(response, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/email\/verify$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `email_verify:${clientIp}`,
          core.config.rateLimits.tokenMax
        );
        const user = core.authService.verifyEmail(
          requiredString(body, 'token', 'VALIDATION_FAILED'),
          requestId
        );
        return json({ user }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/password\/reset\/request$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `password_reset_request:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        if (
          !core.config.exposeEmailTokens &&
          !core.emailSender?.sendPasswordReset
        ) {
          throw new HttpError(
            503,
            'EMAIL_NOT_CONFIGURED',
            'Email delivery is not configured'
          );
        }
        const result = core.authService.createPasswordReset(
          requiredString(body, 'email', 'VALIDATION_FAILED'),
          requestId
        );
        if (result && core.emailSender?.sendPasswordReset) {
          try {
            await core.emailSender.sendPasswordReset({
              to: result.user.email,
              name: result.user.name,
              token: result.token,
              expiresAt: result.expiresAt,
            });
          } catch {
            core.authService.revokeEmailToken(result.token);
          }
        }
        const response: Record<string, unknown> = { accepted: true };
        if (result && core.config.exposeEmailTokens) {
          response.token = result.token;
          response.expiresAt = result.expiresAt;
        }
        return json(response, 202, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/password\/reset\/confirm$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `password_reset_confirm:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        core.authService.resetPassword(
          requiredString(body, 'token', 'VALIDATION_FAILED'),
          requiredString(body, 'new_password', 'VALIDATION_FAILED'),
          requestId
        );
        return json({ reset: true }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/logout$/,
      handler: async ({ request, requestId }) => {
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        const token = parseCookies(request).get(WEB_SESSION_COOKIE);
        if (token) core.authService.revokeWebSession(token);
        return noContent(200, requestId, request, {
          'Set-Cookie': clearWebSessionCookie(),
        });
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/mfa\/login$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `mfa_login:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const user = core.authService.verifyMfaChallenge(
          requiredString(body, 'challenge_token', 'VALIDATION_FAILED'),
          requiredString(body, 'code', 'VALIDATION_FAILED'),
          requestId
        );
        const session = core.authService.createWebSession(user.id);
        return json(
          {
            mfaRequired: false,
            user,
            expiresAt: session.expiresAt,
            csrfToken: session.csrfToken,
          },
          200,
          requestId,
          request,
          {
            'Set-Cookie': webSessionCookie(
              session.token,
              core.config.webSessionTtlSeconds
            ),
          }
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/auth\/mfa\/status$/,
      handler: ({ request, requestId }) => {
        const user = authenticateWebUser(request);
        return json(
          core.authService.getMfaStatus(user.id),
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/mfa\/totp\/enroll$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.enrollTotpMfa(user.id, requestId);
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/mfa\/totp\/confirm$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.confirmTotpMfa(
          user.id,
          requiredString(body, 'code', 'VALIDATION_FAILED'),
          requestId
        );
        return json(
          { enabled: true, recoveryCodes: result.recoveryCodes },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/mfa\/totp\/disable$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.disableTotpMfa(
          user.id,
          requiredString(body, 'password', 'VALIDATION_FAILED'),
          requiredString(body, 'code', 'VALIDATION_FAILED'),
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/registration\/options$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const options = core.authService.getPasskeyRegistrationOptions(user.id);
        return json(options, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/registration\/verify$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.verifyPasskeyRegistration(
          user.id,
          {
            credentialId: requiredString(
              body,
              'credential_id',
              'VALIDATION_FAILED'
            ),
            clientDataJSON: requiredString(
              body,
              'client_data_json',
              'VALIDATION_FAILED'
            ),
            attestationObject: requiredString(
              body,
              'attestation_object',
              'VALIDATION_FAILED'
            ),
            transports: optionalString(body, 'transports'),
            name: optionalString(body, 'name'),
          },
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/auth\/passkeys$/,
      handler: ({ request, requestId }) => {
        const user = authenticateWebUser(request);
        return json(
          core.authService.listPasskeys(user.id),
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/auth\/passkeys\/(?<credentialId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const user = authenticateWebUser(request);
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${user.id}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.deletePasskey(
          user.id,
          params.credentialId ?? '',
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/login\/options$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `passkey_login:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const options = core.authService.getPasskeyLoginOptions(
          requiredString(body, 'email', 'VALIDATION_FAILED')
        );
        return json(options, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/login$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `passkey_login:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const user = core.authService.verifyPasskeyLogin(
          {
            credentialId: requiredString(
              body,
              'credential_id',
              'VALIDATION_FAILED'
            ),
            clientDataJSON: requiredString(
              body,
              'client_data_json',
              'VALIDATION_FAILED'
            ),
            authenticatorData: requiredString(
              body,
              'authenticator_data',
              'VALIDATION_FAILED'
            ),
            signature: requiredString(body, 'signature', 'VALIDATION_FAILED'),
          },
          requestId
        );
        const session = core.authService.createWebSession(user.id);
        return json(
          {
            mfaRequired: false,
            user,
            expiresAt: session.expiresAt,
            csrfToken: session.csrfToken,
          },
          200,
          requestId,
          request,
          {
            'Set-Cookie': webSessionCookie(
              session.token,
              core.config.webSessionTtlSeconds
            ),
          }
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/authentication\/options$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `mfa_login:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const options = core.authService.getPasskeyAuthenticationOptions({
          mfaChallengeToken: requiredString(
            body,
            'challenge_token',
            'VALIDATION_FAILED'
          ),
        });
        return json(options, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/passkeys\/authentication\/login$/,
      handler: async ({ request, requestId, clientIp }) => {
        const body = await parseRequest(request);
        await enforceRateLimit(
          `mfa_login:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const user = core.authService.verifyPasskeyAuthentication(
          {
            mfaChallengeToken: requiredString(
              body,
              'challenge_token',
              'VALIDATION_FAILED'
            ),
            credentialId: requiredString(
              body,
              'credential_id',
              'VALIDATION_FAILED'
            ),
            clientDataJSON: requiredString(
              body,
              'client_data_json',
              'VALIDATION_FAILED'
            ),
            authenticatorData: requiredString(
              body,
              'authenticator_data',
              'VALIDATION_FAILED'
            ),
            signature: requiredString(body, 'signature', 'VALIDATION_FAILED'),
          },
          requestId
        );
        const session = core.authService.createWebSession(user.id);
        return json(
          {
            mfaRequired: false,
            user,
            expiresAt: session.expiresAt,
            csrfToken: session.csrfToken,
          },
          200,
          requestId,
          request,
          {
            'Set-Cookie': webSessionCookie(
              session.token,
              core.config.webSessionTtlSeconds
            ),
          }
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/mfa\/recovery-codes\/regenerate$/,
      handler: async ({ request, requestId, clientIp }) => {
        const hasBearer = request.headers.get('authorization') !== null;
        const userId = hasBearer
          ? requireBearer(request).userId
          : authenticateWebUser(request).id;
        const body = await parseRequest(request);
        if (!hasBearer && !verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `mfa_write:${userId}:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const result = core.authService.regenerateRecoveryCodes(
          userId,
          requiredString(body, 'password', 'VALIDATION_FAILED'),
          requiredString(body, 'code', 'VALIDATION_FAILED'),
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/password\/change$/,
      handler: async ({ request, requestId, clientIp }) => {
        const hasBearer = request.headers.get('authorization') !== null;
        const userId = hasBearer
          ? requireBearer(request).userId
          : authenticateWebUser(request).id;
        const body = await parseRequest(request);
        if (!hasBearer && !verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `password_change:${userId}:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const result = core.authService.changePassword(
          userId,
          requiredString(body, 'current_password', 'VALIDATION_FAILED'),
          requiredString(body, 'new_password', 'VALIDATION_FAILED'),
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/auth\/sessions$/,
      handler: ({ request, requestId }) => {
        const userId =
          request.headers.get('authorization') !== null
            ? requireBearer(request).userId
            : authenticateWebUser(request).id;
        return json(
          { sessions: core.authService.listSessions(userId) },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/auth\/sessions\/(?<sessionId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const hasBearer = request.headers.get('authorization') !== null;
        const userId = hasBearer
          ? requireBearer(request).userId
          : authenticateWebUser(request).id;
        const body = await parseRequest(request);
        if (!hasBearer && !verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `session_revoke:${userId}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const result = core.authService.revokeSession(
          userId,
          params.sessionId ?? '',
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/auth\/revoke-all$/,
      handler: async ({ request, requestId, clientIp }) => {
        const principal = requireBearer(request);
        await enforceRateLimit(
          `revoke_all:${principal.userId}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        core.authService.revokeAllSessions(principal.userId, requestId);
        return json({ revoked: true }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/device\/approve$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        await enforceRateLimit(
          `device_approve:${user.id}:${clientIp}`,
          core.config.rateLimits.deviceApproveMax
        );
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        const result = core.authService.approveDeviceAuthorization({
          userCode: requiredString(body, 'user_code', 'VALIDATION_FAILED'),
          userId: user.id,
          tenantId: optionalString(body, 'tenant_id'),
          requestId,
        });
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/device\/deny$/,
      handler: async ({ request, requestId, clientIp }) => {
        const user = authenticateWebUser(request);
        await enforceRateLimit(
          `device_deny:${user.id}:${clientIp}`,
          core.config.rateLimits.deviceApproveMax
        );
        const body = await parseRequest(request);
        if (!verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        core.authService.denyDeviceAuthorization({
          userCode: requiredString(body, 'user_code', 'VALIDATION_FAILED'),
          userId: user.id,
          requestId,
        });
        return json({ status: 'denied' }, 200, requestId, request);
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/account$/,
      handler: async ({ request, requestId, clientIp }) => {
        const hasBearer = request.headers.get('authorization') !== null;
        let userId: string;
        if (hasBearer) {
          userId = requireBearer(request).userId;
        } else {
          userId = authenticateWebUser(request).id;
        }
        const body = await parseRequest(request);
        if (!hasBearer && !verifyCsrf(request, body)) {
          throw new HttpError(403, 'INVALID_CSRF', 'CSRF validation failed');
        }
        await enforceRateLimit(
          `account_delete:${clientIp}`,
          core.config.rateLimits.loginMax
        );
        const confirm = requiredString(body, 'confirm', 'VALIDATION_FAILED');
        if (confirm !== 'DELETE') {
          throw new HttpError(
            400,
            'VALIDATION_FAILED',
            'Account deletion confirmation must be DELETE'
          );
        }
        core.authService.deleteAccount(
          userId,
          requiredString(body, 'password', 'VALIDATION_FAILED'),
          optionalString(body, 'code'),
          requestId
        );
        return json({ deleted: true }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/me\/export$/,
      handler: ({ request, requestId }) => {
        const principal = requireBearer(request);
        const user = core.authService.getUserById(principal.userId);
        if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
        return json(
          {
            exportedAt: core.now(),
            user,
            memberships: core.tenantService.listTenants(principal.userId),
            mfa: core.authService.getMfaStatus(principal.userId),
            passkeys: core.authService.listPasskeys(principal.userId).passkeys,
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/me$/,
      handler: ({ request, requestId }) => {
        const principal = requireBearer(request);
        const user = core.authService.getUserById(principal.userId);
        if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
        return json(
          {
            user,
            activeTenantId: principal.tenantId,
            role: principal.role,
            memberships: core.tenantService.listTenants(principal.userId),
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/model-proxy\/chat\/completions$/,
      handler: async ({ request, requestId, clientIp }) => {
        const principal = requireBearer(request);
        await enforceRateLimit(
          `model_proxy:${principal.userId}:${clientIp}`,
          core.config.rateLimits.tenantWriteMax
        );
        const body = await parseRequest(request);
        const result = await core.modelProxyService.chatCompletion({
          tenantId: principal.tenantId,
          userId: principal.userId,
          role: principal.role,
          body,
          requestId,
        });
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/quota$/,
      handler: ({ request, requestId }) => {
        const principal = requireBearer(request);
        return json(
          {
            quota: core.quotaService.getQuota(
              principal.tenantId,
              principal.role
            ),
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'PUT',
      regex: /^\/v1\/quota$/,
      handler: async ({ request, requestId, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        const limit = body.monthly_token_limit;
        if (typeof limit !== 'number') {
          throw new HttpError(
            400,
            'VALIDATION_FAILED',
            'monthly_token_limit must be a number'
          );
        }
        const quota = core.quotaService.setQuotaLimit(
          principal.tenantId,
          principal.userId,
          principal.role,
          limit,
          requestId
        );
        return json({ quota }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/billing\/invoices$/,
      handler: async ({ request, requestId, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const periodStart = body.period_start;
            const periodEnd = body.period_end;
            if (
              typeof periodStart !== 'number' ||
              typeof periodEnd !== 'number'
            ) {
              throw new HttpError(
                400,
                'VALIDATION_FAILED',
                'period_start and period_end must be numbers'
              );
            }
            const invoice = core.billingService.issueInvoice(
              principal.tenantId,
              principal.userId,
              principal.role,
              { periodStart, periodEnd },
              requestId
            );
            return json({ invoice }, 201, requestId, request);
          }
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/billing\/invoices\/(?<invoiceId>[^/]+)\/refunds$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        const amountMicros = body.amount_micros;
        if (typeof amountMicros !== 'number') {
          throw new HttpError(
            400,
            'VALIDATION_FAILED',
            'amount_micros must be a number'
          );
        }
        const result = core.billingService.refundInvoice(
          principal.tenantId,
          params.invoiceId ?? '',
          principal.userId,
          principal.role,
          {
            amountMicros,
            ...(typeof body.reason === 'string'
              ? { reason: body.reason }
              : {}),
          },
          requestId
        );
        return json(result, 201, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/billing\/invoices\/(?<invoiceId>[^/]+)\/refunds$/,
      handler: ({ request, requestId, params, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.billingService.listRefunds(
          principal.tenantId,
          params.invoiceId ?? '',
          principal.role,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json({ refunds: page, nextCursor }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/billing\/invoices\/(?<invoiceId>[^/]+)\/void$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const invoice = core.billingService.voidInvoice(
          principal.tenantId,
          params.invoiceId ?? '',
          principal.userId,
          principal.role,
          requestId
        );
        return json({ invoice }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/billing\/invoices$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.billingService.listInvoices(
          principal.tenantId,
          principal.role,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json({ invoices: page, nextCursor }, 200, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/billing\/invoices\/(?<invoiceId>[^/]+)\/mark-paid$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const invoice = core.billingService.markPaid(
          principal.tenantId,
          params.invoiceId ?? '',
          principal.userId,
          principal.role,
          requestId
        );
        return json({ invoice }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/usage\/summary$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const fromRaw = url.searchParams.get('from');
        const toRaw = url.searchParams.get('to');
        const from = fromRaw === null ? undefined : Number(fromRaw);
        const to = toRaw === null ? undefined : Number(toRaw);
        if (
          (from !== undefined && !Number.isFinite(from)) ||
          (to !== undefined && !Number.isFinite(to))
        ) {
          throw new HttpError(
            400,
            'VALIDATION_FAILED',
            'from/to must be epoch milliseconds'
          );
        }
        return json(
          {
            summary: core.quotaService.summarizeUsage(
              principal.tenantId,
              principal.role,
              {
                ...(from !== undefined ? { from } : {}),
                ...(to !== undefined ? { to } : {}),
              }
            ),
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/usage$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.quotaService.listUsage(
          principal.tenantId,
          principal.role,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json({ events: page, nextCursor }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/workspaces$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.resourceService.listWorkspaces(
          principal.tenantId,
          principal.role,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json(
          { workspaces: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/workspaces$/,
      handler: async ({ request, requestId, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const workspace = core.resourceService.createWorkspace(
              principal.tenantId,
              principal.userId,
              principal.role,
              requiredString(body, 'name', 'VALIDATION_FAILED'),
              requestId
            );
            return json({ workspace }, 201, requestId, request);
          }
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/sessions$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.resourceService.listSessions(
          principal.tenantId,
          principal.userId,
          principal.role,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json(
          { sessions: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/sessions$/,
      handler: async ({ request, requestId, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const session = core.resourceService.createSession(
              principal.tenantId,
              principal.userId,
              principal.role,
              {
                title: requiredString(body, 'title', 'VALIDATION_FAILED'),
                workspaceId: optionalString(body, 'workspace_id'),
                ...('content' in body ? { content: body.content } : {}),
              },
              requestId
            );
            return json({ session }, 201, requestId, request);
          }
        );
      },
    },
    {
      method: 'PATCH',
      regex: /^\/v1\/workspaces\/(?<workspaceId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const version = body.version;
            if (typeof version !== 'number') {
              throw new HttpError(
                400,
                'VALIDATION_FAILED',
                'version must be a number'
              );
            }
            const workspace = core.resourceService.updateWorkspace(
              principal.tenantId,
              principal.userId,
              principal.role,
              params.workspaceId ?? '',
              {
                name: requiredString(body, 'name', 'VALIDATION_FAILED'),
                version,
              },
              requestId
            );
            return json({ workspace }, 200, requestId, request);
          }
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/workspaces\/(?<workspaceId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const result = core.resourceService.deleteWorkspace(
          principal.tenantId,
          principal.userId,
          principal.role,
          params.workspaceId ?? '',
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'PATCH',
      regex: /^\/v1\/sessions\/(?<sessionId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const version = body.version;
            if (typeof version !== 'number') {
              throw new HttpError(
                400,
                'VALIDATION_FAILED',
                'version must be a number'
              );
            }
            let workspaceId: string | null | undefined;
            if ('workspace_id' in body) {
              if (body.workspace_id === null) {
                workspaceId = null;
              } else if (typeof body.workspace_id === 'string') {
                workspaceId = body.workspace_id;
              } else {
                throw new HttpError(
                  400,
                  'VALIDATION_FAILED',
                  'workspace_id must be a string or null'
                );
              }
            }
            const session = core.resourceService.updateSession(
              principal.tenantId,
              principal.userId,
              principal.role,
              params.sessionId ?? '',
              {
                ...(typeof body.title === 'string'
                  ? { title: body.title }
                  : {}),
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                ...('content' in body ? { content: body.content } : {}),
                version,
              },
              requestId
            );
            return json({ session }, 200, requestId, request);
          }
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/sessions\/(?<sessionId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const result = core.resourceService.deleteSession(
          principal.tenantId,
          principal.userId,
          principal.role,
          params.sessionId ?? '',
          requestId
        );
        return json(result, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/tenants$/,
      handler: ({ request, requestId, url }) => {
        const principal = requireBearer(request);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, id: parsed.id };
        }
        const rows = core.tenantService.listTenantsPage(
          principal.userId,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({ createdAt: last.createdAt, id: last.id })
            : null;
        return json(
          { tenants: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/tenants$/,
      handler: async ({ request, requestId, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const tenant = core.tenantService.createTenant(
              principal.userId,
              requiredString(body, 'name', 'VALIDATION_FAILED'),
              requestId
            );
            return json({ tenant }, 201, requestId, request);
          }
        );
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/export$/,
      handler: ({ request, requestId, params }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        const exported = core.tenantService.exportTenantData(
          tenantId,
          principal.userId,
          requestId
        );
        return json(
          {
            exportedAt: core.now(),
            ...exported,
            quota: core.quotaService.getQuota(tenantId, 'owner'),
            usage: core.quotaService.summarizeUsage(tenantId, 'owner'),
            invoices: core.billingService.listInvoices(
              tenantId,
              'owner',
              1000
            ),
          },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        core.tenantService.deleteTenant(
          tenantId,
          principal.userId,
          requiredString(body, 'confirm_name', 'VALIDATION_FAILED'),
          requestId
        );
        return json({ deleted: true }, 200, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/members$/,
      handler: ({ request, requestId, params, url }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { createdAt: number; userId: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.createdAt !== 'number' ||
            typeof parsed.userId !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { createdAt: parsed.createdAt, userId: parsed.userId };
        }
        const rows = core.tenantService.listMembersPage(
          tenantId,
          principal.userId,
          limit + 1,
          cursor,
          requestId
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({
                createdAt: last.createdAt,
                userId: last.userId,
              })
            : null;
        return json(
          { members: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/invitations$/,
      handler: async ({ request, requestId, params, clientIp, url }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          async () => {
            if (!core.config.exposeInvitationToken && !core.emailSender) {
              throw new HttpError(
                503,
                'EMAIL_NOT_CONFIGURED',
                'Invitation email delivery is not configured'
              );
            }
            const expiresInMsValue = body.expires_in_ms;
            const expiresInMs =
              typeof expiresInMsValue === 'number' &&
              Number.isFinite(expiresInMsValue)
                ? expiresInMsValue
                : undefined;
            const result = core.tenantService.inviteMember(
              tenantId,
              principal.userId,
              requiredString(body, 'email', 'VALIDATION_FAILED'),
              requiredString(body, 'role', 'VALIDATION_FAILED'),
              expiresInMs,
              requestId
            );
            if (core.emailSender) {
              const tenant = core.store.findTenantById(tenantId);
              const inviter = core.authService.getUserById(principal.userId);
              try {
                await core.emailSender.sendInvitation({
                  to: result.invitation.email,
                  tenantName: tenant?.name ?? tenantId,
                  inviterName: inviter?.name ?? principal.userId,
                  role: result.invitation.role,
                  token: result.token,
                  expiresAt: result.invitation.expiresAt,
                });
              } catch {
                core.tenantService.revokeInvitation(
                  tenantId,
                  principal.userId,
                  result.invitation.id,
                  requestId
                );
                throw new HttpError(
                  502,
                  'EMAIL_DELIVERY_FAILED',
                  'Failed to deliver invitation email'
                );
              }
            }
            const response: Record<string, unknown> = {
              invitation: sanitizedInvitation(
                result.invitation as unknown as Record<string, unknown>
              ),
            };
            if (core.config.exposeInvitationToken) {
              response.token = result.token;
            }
            return json(response, 201, requestId, request);
          }
        );
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/invitations\/(?<invitationId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        await enforceTenantWrite(principal, clientIp);
        core.tenantService.revokeInvitation(
          tenantId,
          principal.userId,
          params.invitationId ?? '',
          requestId
        );
        return noContent(204, requestId, request);
      },
    },
    {
      method: 'POST',
      regex: /^\/v1\/invitations\/accept$/,
      handler: async ({ request, requestId, clientIp, url }) => {
        const principal = requireBearer(request);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        return withIdempotency(
          { request, url, requestId },
          principal,
          body,
          () => {
            const membership = core.tenantService.acceptInvitation(
              requiredString(body, 'token', 'VALIDATION_FAILED'),
              principal.userId,
              requestId
            );
            return json({ membership }, 200, requestId, request);
          }
        );
      },
    },
    {
      method: 'PATCH',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/members\/(?<userId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        await enforceTenantWrite(principal, clientIp);
        const body = await parseRequest(request);
        const membership = core.tenantService.updateMemberRole(
          tenantId,
          principal.userId,
          params.userId ?? '',
          requiredString(body, 'role', 'VALIDATION_FAILED'),
          requestId
        );
        return json({ membership }, 200, requestId, request);
      },
    },
    {
      method: 'DELETE',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/members\/(?<userId>[^/]+)$/,
      handler: async ({ request, requestId, params, clientIp }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        await enforceTenantWrite(principal, clientIp);
        core.tenantService.removeMember(
          tenantId,
          principal.userId,
          params.userId ?? '',
          requestId
        );
        return noContent(204, requestId, request);
      },
    },
    {
      method: 'GET',
      regex: /^\/v1\/tenants\/(?<tenantId>[^/]+)\/audit$/,
      handler: ({ request, requestId, params, url }) => {
        const principal = requireBearer(request);
        const tenantId = params.tenantId ?? '';
        requireActiveTenant(principal, tenantId, requestId);
        const limit = parseLimit(url);
        const cursorRaw = url.searchParams.get('cursor');
        let cursor: { occurredAt: number; id: string } | undefined;
        if (cursorRaw) {
          const parsed = decodeCursor(cursorRaw);
          if (
            typeof parsed.occurredAt !== 'number' ||
            typeof parsed.id !== 'string'
          ) {
            throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid cursor');
          }
          cursor = { occurredAt: parsed.occurredAt, id: parsed.id };
        }
        const rows = core.tenantService.listAuditEventsPage(
          tenantId,
          principal.userId,
          limit + 1,
          cursor
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > limit && last
            ? encodeCursor({
                occurredAt: last.occurredAt,
                id: last.id,
              })
            : null;
        return json(
          { events: page, nextCursor },
          200,
          requestId,
          request
        );
      },
    },
  ];

  const handle = async (
    request: Request,
    clientIp?: string
  ): Promise<Response> => {
    const requestId = newId('req');
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const resolvedClientIp = resolveClientIp(request, clientIp);
    if (method === 'OPTIONS') {
      return noContent(204, requestId, request);
    }
    try {
      const route = routes.find(
        (candidate) =>
          candidate.method === method && candidate.regex.test(url.pathname)
      );
      if (!route) {
        throw new HttpError(404, 'NOT_FOUND', 'Route not found');
      }
      const match = route.regex.exec(url.pathname);
      const params: Record<string, string> = {};
      if (match?.groups) {
        for (const [key, value] of Object.entries(match.groups)) {
          if (typeof value === 'string') params[key] = decodeURIComponent(value);
        }
      }
      return await route.handler({
        request,
        url,
        params,
        requestId,
        clientIp: resolvedClientIp,
      });
    } catch (error) {
      const httpError = isHttpError(error)
        ? error
        : new HttpError(500, 'INTERNAL_ERROR', 'Internal server error');
      if (url.pathname.startsWith('/oauth/')) {
        return oauthErrorResponse(httpError, requestId, request);
      }
      return apiErrorResponse(httpError, requestId, request);
    }
  };

  return { handle };
}
