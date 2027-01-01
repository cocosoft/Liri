export interface SmokeCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface SmokeResult {
  ok: boolean;
  checks: SmokeCheck[];
}

export async function checkDeployment(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<SmokeResult> {
  const base = baseUrl.replace(/\/+$/, '');
  const checks: SmokeCheck[] = [];

  const getJson = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(`${base}${path}`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  };

  try {
    await getJson('/health');
    checks.push({ name: 'health', ok: true });
  } catch (error) {
    checks.push({
      name: 'health',
      ok: false,
      detail: error instanceof Error ? error.message : 'request failed',
    });
  }

  try {
    const discovery = (await getJson(
      '/.well-known/openid-configuration'
    )) as Record<string, unknown>;
    if (
      typeof discovery.issuer !== 'string' ||
      typeof discovery.authorization_endpoint !== 'string' ||
      typeof discovery.token_endpoint !== 'string' ||
      typeof discovery.jwks_uri !== 'string'
    ) {
      throw new Error('missing discovery fields');
    }
    checks.push({ name: 'discovery', ok: true });
  } catch (error) {
    checks.push({
      name: 'discovery',
      ok: false,
      detail: error instanceof Error ? error.message : 'request failed',
    });
  }

  try {
    const jwks = (await getJson('/jwks.json')) as {
      keys?: Array<Record<string, unknown>>;
    };
    const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
    if (
      keys.length === 0 ||
      !keys.some(
        (key) =>
          key.alg === 'ES256' &&
          typeof key.kid === 'string' &&
          !('d' in key)
      )
    ) {
      throw new Error('invalid jwks');
    }
    checks.push({ name: 'jwks', ok: true });
  } catch (error) {
    checks.push({
      name: 'jwks',
      ok: false,
      detail: error instanceof Error ? error.message : 'request failed',
    });
  }

  return { ok: checks.every((check) => check.ok), checks };
}

if (import.meta.main) {
  const baseUrl = process.env.CLOUD_AUTH_BASE_URL ?? process.argv[2];
  if (!baseUrl) {
    console.error(
      'Usage: CLOUD_AUTH_BASE_URL=https://auth.openliri.com bun run src/smoke.ts'
    );
    process.exit(1);
  }
  const result = await checkDeployment(baseUrl);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
