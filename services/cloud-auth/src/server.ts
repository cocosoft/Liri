import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CloudAuth } from './cloudAuth';
import {
  createDefaultConfig,
  type CloudAuthConfig,
} from './config';
import { newId, sha256Hex } from './crypto';
import { WebhookEmailSender } from './email';
import {
  OutboxEmailSender,
  flushEmailOutbox,
} from './emailOutbox';
import { sendWebhookAlert } from './alerts';
import {
  exportAuditBatch,
  sendAuditExportWebhook,
} from './auditExport';
import { createHttpApp } from './httpApp';
import {
  CommandSigningKeyStore,
  EncryptedFileSigningKeyStore,
  FileSigningKeyStore,
} from './keyStore';
import {
  RedisRateLimiter,
  StoreRateLimiter,
} from './rateLimit';

function parseCorsOrigins(raw: string): string[] {
  const origins = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const origin of origins) {
    if (origin === '*') {
      throw new Error('CLOUD_AUTH_CORS_ORIGINS must not contain *');
    }
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`Invalid CORS origin: ${origin}`);
    }
    if (parsed.origin !== origin) {
      throw new Error(`CORS origin must be an exact origin: ${origin}`);
    }
  }
  return [...new Set(origins)];
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number
): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseNonNegativeNumber(
  raw: string | undefined,
  fallback: number
): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parseTrustedProxyHops(raw: string | undefined): number {
  if (!raw) return 1;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return parsed;
}

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';
const dbPath = process.env.DB_PATH ?? './data/cloud-auth.sqlite';
if (dbPath !== ':memory:') {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const adminToken = process.env.CLOUD_AUTH_ADMIN_TOKEN;
const baseConfig = createDefaultConfig({
  issuer: process.env.CLOUD_AUTH_ISSUER ?? 'https://auth.openliri.com',
  audience: process.env.CLOUD_AUTH_AUDIENCE ?? 'openliri-cloud-api',
  trustProxy: process.env.CLOUD_AUTH_TRUST_PROXY === '1',
  trustedProxyHops: parseTrustedProxyHops(
    process.env.CLOUD_AUTH_TRUSTED_PROXY_HOPS
  ),
  allowedCorsOrigins: parseCorsOrigins(
    process.env.CLOUD_AUTH_CORS_ORIGINS ?? ''
  ),
  ...(adminToken ? { adminTokenHash: sha256Hex(adminToken) } : {}),
  exposeInvitationToken:
    process.env.CLOUD_AUTH_EXPOSE_INVITATION_TOKEN === '1',
  exposeEmailTokens: process.env.CLOUD_AUTH_EXPOSE_EMAIL_TOKENS === '1',
  requireEmailVerification:
    process.env.CLOUD_AUTH_REQUIRE_EMAIL_VERIFICATION !== '0',
  ...(process.env.CLOUD_AUTH_WEBAUTHN_RP_ID
    ? { webAuthnRpId: process.env.CLOUD_AUTH_WEBAUTHN_RP_ID }
    : {}),
  ...(process.env.CLOUD_AUTH_WEBAUTHN_ORIGIN
    ? { webAuthnOrigin: process.env.CLOUD_AUTH_WEBAUTHN_ORIGIN }
    : {}),
  ...(process.env.CLOUD_AUTH_WEBAUTHN_RP_NAME
    ? { webAuthnRpName: process.env.CLOUD_AUTH_WEBAUTHN_RP_NAME }
    : {}),
  signingKeyRetentionSeconds: Math.floor(
    parsePositiveNumber(
      process.env.CLOUD_AUTH_SIGNING_KEY_RETENTION_SECONDS,
      86400
    )
  ),
  defaultMonthlyTokenLimit: Math.floor(
    parsePositiveNumber(
      process.env.CLOUD_AUTH_DEFAULT_MONTHLY_TOKEN_LIMIT,
      1_000_000
    )
  ),
  modelUpstreamUrl: process.env.CLOUD_AUTH_MODEL_UPSTREAM_URL ?? null,
  modelUpstreamApiKey:
    process.env.CLOUD_AUTH_MODEL_UPSTREAM_API_KEY ?? null,
  modelProxyTimeoutMs: Math.floor(
    parsePositiveNumber(process.env.CLOUD_AUTH_MODEL_PROXY_TIMEOUT_MS, 30_000)
  ),
  tokenPriceMicrosPer1K: Math.floor(
    parseNonNegativeNumber(
      process.env.CLOUD_AUTH_TOKEN_PRICE_MICROS_PER_1K,
      0
    )
  ),
});

const emailWebhookUrl = process.env.CLOUD_AUTH_EMAIL_WEBHOOK_URL;
const emailTransport = emailWebhookUrl
  ? new WebhookEmailSender(
      emailWebhookUrl,
      process.env.CLOUD_AUTH_EMAIL_WEBHOOK_TOKEN
    )
  : undefined;

const consoleSecret = process.env.CLOUD_AUTH_CONSOLE_CLIENT_SECRET;
if (consoleSecret) {
  const consoleClient = baseConfig.clients['liri-cloud-console'];
  if (consoleClient) {
    baseConfig.clients['liri-cloud-console'] = {
      ...consoleClient,
      clientSecretHash: sha256Hex(consoleSecret),
    };
  }
}

const keyFilePath =
  process.env.CLOUD_AUTH_KEY_FILE ??
  (dbPath === ':memory:'
    ? undefined
    : join(dirname(dbPath), 'signing-keys.json'));
const mfaKeyFilePath =
  process.env.CLOUD_AUTH_MFA_KEY_FILE ??
  (dbPath === ':memory:'
    ? undefined
    : join(dirname(dbPath), 'mfa-key'));

const config: CloudAuthConfig = baseConfig;
const signingKeyPassphraseFile =
  process.env.CLOUD_AUTH_SIGNING_KEY_PASSPHRASE_FILE;
const keyStoreCommand = process.env.CLOUD_AUTH_KEY_STORE_COMMAND;
const keyStore = keyStoreCommand
  ? new CommandSigningKeyStore({ command: keyStoreCommand })
  : keyFilePath
    ? signingKeyPassphraseFile
      ? new EncryptedFileSigningKeyStore(
          keyFilePath,
          readFileSync(signingKeyPassphraseFile, 'utf8').trim()
        )
      : new FileSigningKeyStore(keyFilePath)
    : undefined;
const core = new CloudAuth({
  config,
  dbPath,
  ...(keyStore ? { keyStore } : {}),
  mfaKeyFilePath,
});
if (emailTransport) {
  core.emailSender = new OutboxEmailSender(
    core.store,
    core.dataKey,
    core.now
  );
}
const rateLimitStore = process.env.CLOUD_AUTH_RATE_LIMIT_STORE ?? 'sqlite';
if (
  rateLimitStore !== 'sqlite' &&
  rateLimitStore !== 'memory' &&
  rateLimitStore !== 'redis'
) {
  throw new Error('Invalid CLOUD_AUTH_RATE_LIMIT_STORE');
}
const redisUrl = process.env.CLOUD_AUTH_REDIS_URL;
const rateLimiter =
  rateLimitStore === 'memory'
    ? undefined
    : rateLimitStore === 'redis'
      ? redisUrl
        ? new RedisRateLimiter({ url: redisUrl, now: core.now })
        : (() => {
            throw new Error(
              'CLOUD_AUTH_REDIS_URL is required when CLOUD_AUTH_RATE_LIMIT_STORE=redis'
            );
          })()
      : new StoreRateLimiter(core.store, core.now);
const app = createHttpApp(core, rateLimiter ? { rateLimiter } : {});
core.store.purgeExpired(core.now());
const purgeTimer = setInterval(() => {
  try {
    core.store.purgeExpired(core.now());
  } catch {
    // 清理失败不阻止服务继续运行；下一周期重试。
  }
}, 60 * 60 * 1000);
purgeTimer.unref?.();

const alertWebhookUrl = process.env.CLOUD_AUTH_ALERT_WEBHOOK_URL;
const alertWebhookToken = process.env.CLOUD_AUTH_ALERT_WEBHOOK_TOKEN;
const flushEmails = async () => {
  if (!emailTransport) return;
  try {
    const result = await flushEmailOutbox(
      core.store,
      core.dataKey,
      emailTransport,
      core.now
    );
    if (result.failed > 0 && alertWebhookUrl) {
      await sendWebhookAlert(
        alertWebhookUrl,
        {
          type: 'email_outbox.failed',
          failedCount: result.failed,
          timestamp: core.now(),
        },
        { token: alertWebhookToken }
      ).catch(() => {
        // 告警失败不影响 outbox 状态；下一周期继续处理待投递消息。
      });
    }
  } catch {
    // 投递失败记录在 outbox 中，下一周期重试。
  }
};
void flushEmails();
const mailTimer = setInterval(() => {
  void flushEmails();
}, 10 * 1000);
mailTimer.unref?.();

const auditExportUrl = process.env.CLOUD_AUTH_AUDIT_EXPORT_URL;
const auditExportToken = process.env.CLOUD_AUTH_AUDIT_EXPORT_TOKEN;
let auditExportTimer: ReturnType<typeof setInterval> | undefined;
if (auditExportUrl) {
  const auditExportIntervalSeconds = Math.max(
    1,
    Math.floor(
      parsePositiveNumber(
        process.env.CLOUD_AUTH_AUDIT_EXPORT_INTERVAL_SECONDS,
        30
      )
    )
  );
  const runAuditExport = async () => {
    try {
      for (let batch = 0; batch < 5; batch += 1) {
        const result = await exportAuditBatch(
          core.store,
          (events) =>
            sendAuditExportWebhook(
              auditExportUrl,
              auditExportToken,
              events
            ),
          { limit: 200, now: core.now }
        );
        if (result.exported < 200) break;
      }
    } catch {
      // 导出失败不推进游标，下一周期重试同一批次。
    }
  };
  void runAuditExport();
  auditExportTimer = setInterval(
    () => void runAuditExport(),
    auditExportIntervalSeconds * 1000
  );
  auditExportTimer.unref?.();
}

const keyRotationHours = parsePositiveNumber(
  process.env.CLOUD_AUTH_KEY_ROTATE_INTERVAL_HOURS,
  0
);
let keyRotationTimer: ReturnType<typeof setInterval> | undefined;
if (keyRotationHours > 0) {
  const rotateKeys = () => {
    try {
      const key = core.keyRing.rotate();
      core.store.insertAuditEvent({
        id: newId('audit'),
        occurredAt: core.now(),
        actorType: 'system',
        actorId: 'scheduler',
        tenantId: null,
        action: 'signing_key.rotate',
        resourceType: 'signing_key',
        resourceId: key.kid,
        result: 'success',
        requestId: null,
        clientId: null,
        reasonCode: null,
      });
    } catch {
      // 密钥轮换失败由下一周期重试，不在日志中输出密钥材料。
    }
  };
  keyRotationTimer = setInterval(
    rotateKeys,
    keyRotationHours * 60 * 60 * 1000
  );
  keyRotationTimer.unref?.();
}

const server = Bun.serve({
  port,
  hostname,
  maxRequestBodySize: baseConfig.maxBodyBytes,
  fetch: (request, bunServer) =>
    app.handle(request, bunServer.requestIP(request)?.address),
});

console.log(`cloud-auth listening on http://${server.hostname}:${server.port}`);

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await flushEmails();
  } catch {
    // 关闭阶段尽力 flush；失败消息仍在 outbox 中由下次启动处理。
  }
  clearInterval(purgeTimer);
  clearInterval(mailTimer);
  if (auditExportTimer) clearInterval(auditExportTimer);
  if (keyRotationTimer) clearInterval(keyRotationTimer);
  server.stop(true);
  core.close();
};

process.once('SIGTERM', () => {
  void shutdown().finally(() => process.exit(0));
});
process.once('SIGINT', () => {
  void shutdown().finally(() => process.exit(0));
});
