import { CloudApiClient } from './api';
import { CloudAuthClient } from './client';
import { MemoryTokenStore } from './tokenStore';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface CliOptions {
  issuer: string;
  clientId: string;
  apiUrl?: string;
}

function parseArgs(argv: string[]): CliOptions | null {
  let issuer = '';
  let clientId = 'liri-cli';
  let apiUrl: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === '--issuer' && next) {
      issuer = next;
      index += 1;
    } else if (arg === '--client-id' && next) {
      clientId = next;
      index += 1;
    } else if (arg === '--api-url' && next) {
      apiUrl = next;
      index += 1;
    }
  }
  if (!issuer) return null;
  return { issuer, clientId, ...(apiUrl ? { apiUrl } : {}) };
}

export async function runCli(
  argv: string[],
  io: CliIo
): Promise<number> {
  const options = parseArgs(argv);
  if (!options) {
    io.stderr(
      'Usage: bun run src/cli.ts --issuer <url> [--client-id <id>] [--api-url <url>]'
    );
    return 2;
  }
  try {
    const client = new CloudAuthClient({
      issuer: options.issuer,
      clientId: options.clientId,
      scopes: ['openid', 'profile', 'offline_access', 'cloud.api'],
      tokenStore: new MemoryTokenStore(),
      ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
      ...(io.now ? { now: io.now } : {}),
      ...(io.sleepImpl ? { sleepImpl: io.sleepImpl } : {}),
    });
    const authorization = await client.startDeviceAuthorization();
    io.stdout(
      `Open ${authorization.verificationUriComplete ?? authorization.verificationUri}\n`
    );
    io.stdout(`User code: ${authorization.userCode}\n`);
    await client.pollDeviceToken({
      deviceCode: authorization.deviceCode,
      intervalSeconds: authorization.interval,
    });
    const api = new CloudApiClient(client, {
      baseUrl: options.apiUrl ?? options.issuer,
      ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
    });
    const me = await api.request<{
      user: { email: string; name: string };
      activeTenantId: string;
      memberships: unknown[];
    }>('/v1/me');
    io.stdout(
      `Signed in as ${me.user.email} (${me.user.name}); active tenant ${me.activeTenantId}; ${me.memberships.length} membership(s)\n`
    );
    await client.logout();
    return 0;
  } catch (error) {
    io.stderr(
      `Login failed: ${error instanceof Error ? error.message : 'unknown error'}\n`
    );
    return 1;
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
