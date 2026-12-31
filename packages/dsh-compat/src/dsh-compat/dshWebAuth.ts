/** DSH Web 认证会话交换：token 请求返回 303/200 + Set-Cookie，后续请求凭 cookie。 */

import { DshCompatError } from './errors';

export interface DshWebAuthResult {
  cookie: string;
  setCookieHeaders: string[];
  status: number;
}

function readSetCookieHeaders(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    const list = withGetSetCookie.getSetCookie();
    if (list.length > 0) return list;
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export async function exchangeDshWebToken(options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<DshWebAuthResult> {
  if (!options.baseUrl || !options.token) {
    throw new DshCompatError(
      'INVALID_ARGUMENT',
      'DSH Web 认证需要 baseUrl 与 token'
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.baseUrl.replace(/\/+$/u, '');
  let response: Response;
  try {
    response = await fetchImpl(
      `${base}/?token=${encodeURIComponent(options.token)}`,
      { redirect: 'manual' }
    );
  } catch (error) {
    throw new DshCompatError('BRIDGE_FAILED', 'DSH Web token 交换请求失败', {
      cause: error,
    });
  }
  if (response.status !== 303 && response.status !== 200) {
    throw new DshCompatError(
      'BRIDGE_FAILED',
      `DSH Web token 交换被拒绝：HTTP ${response.status}`
    );
  }
  const setCookieHeaders = readSetCookieHeaders(response.headers);
  const cookiePair = setCookieHeaders[0]?.split(';')[0]?.trim() ?? '';
  if (!cookiePair) {
    throw new DshCompatError(
      'BRIDGE_FAILED',
      'DSH Web token 交换未返回会话 cookie'
    );
  }
  return { cookie: cookiePair, setCookieHeaders, status: response.status };
}

export async function fetchDshWebPage(options: {
  baseUrl: string;
  cookie: string;
  path?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ status: number; html: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.baseUrl.replace(/\/+$/u, '');
  const path = options.path ?? '/';
  const response = await fetchImpl(`${base}${path}`, {
    headers: { cookie: options.cookie },
  });
  const html = await response.text();
  return { status: response.status, html };
}
