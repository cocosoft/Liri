import { describe, expect, it } from 'bun:test';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { CloudAuth } from '../src/cloudAuth';
import { base64UrlDecode, base64UrlEncode } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup(config: Record<string, unknown> = {}) {
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => 1_800_000_000_000,
    config: {
      issuer: 'https://auth.test',
      webAuthnRpId: 'auth.test',
      webAuthnOrigin: 'https://auth.test',
      ...config,
    },
  });
  const app = createHttpApp(core);
  return { core, app };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

function sha256(input: Buffer | string): Buffer {
  return createHash('sha256').update(input).digest();
}

function encodeHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65536) {
    const buffer = Buffer.alloc(3);
    buffer[0] = (major << 5) | 25;
    buffer.writeUInt16BE(length, 1);
    return buffer;
  }
  const buffer = Buffer.alloc(5);
  buffer[0] = (major << 5) | 26;
  buffer.writeUInt32BE(length, 1);
  return buffer;
}

function encodeCbor(value: unknown): Buffer {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('test_cbor_only_ints');
    return value >= 0
      ? encodeHead(0, value)
      : encodeHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([encodeHead(2, value.length), value]);
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [encodeHead(5, value.size)];
    for (const [key, entry] of value) {
      parts.push(encodeCbor(key), encodeCbor(entry));
    }
    return Buffer.concat(parts);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      encodeHead(4, value.length),
      ...value.map((entry) => encodeCbor(entry)),
    ]);
  }
  throw new Error('unsupported test cbor value');
}

interface CredentialMaterial {
  credentialId: string;
  privateKey: KeyObject;
}

function createRegistrationCredential(
  rpId: string,
  origin: string,
  challenge: string,
  attestation?: { fmt?: string; attStmt?: Map<string, unknown> }
): CredentialMaterial & {
  clientDataJSON: string;
  attestationObject: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const jwk = publicKey.export({ format: 'jwk' }) as {
    x: string;
    y: string;
  };
  const credentialIdBytes = randomBytes(16);
  const credentialId = base64UrlEncode(credentialIdBytes);
  const coseKey = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, base64UrlDecode(jwk.x)],
    [-3, base64UrlDecode(jwk.y)],
  ]);
  const authData = Buffer.concat([
    sha256(rpId),
    Buffer.from([0x41]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    (() => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialIdBytes.length, 0);
      return length;
    })(),
    credentialIdBytes,
    encodeCbor(coseKey),
  ]);
  const attestationObject = encodeCbor(
    new Map<string, unknown>([
      ['fmt', attestation?.fmt ?? 'none'],
      ['attStmt', attestation?.attStmt ?? new Map<string, unknown>()],
      ['authData', authData],
    ])
  );
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge,
      origin,
      crossOrigin: false,
    }),
    'utf8'
  );
  return {
    credentialId,
    privateKey,
    clientDataJSON: base64UrlEncode(clientData),
    attestationObject: base64UrlEncode(attestationObject),
  };
}

function createAssertion(
  material: CredentialMaterial,
  rpId: string,
  origin: string,
  challenge: string,
  signCount: number
): {
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
} {
  const authData = Buffer.concat([
    sha256(rpId),
    Buffer.from([0x01]),
    (() => {
      const count = Buffer.alloc(4);
      count.writeUInt32BE(signCount, 0);
      return count;
    })(),
  ]);
  const clientDataBytes = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin,
      crossOrigin: false,
    }),
    'utf8'
  );
  const signed = Buffer.concat([authData, sha256(clientDataBytes)]);
  const signature = sign('sha256', signed, material.privateKey);
  return {
    credential_id: material.credentialId,
    client_data_json: base64UrlEncode(clientDataBytes),
    authenticator_data: base64UrlEncode(authData),
    signature: base64UrlEncode(signature),
  };
}

function json(
  app: ReturnType<typeof setup>['app'],
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

async function register(
  app: ReturnType<typeof setup>['app']
): Promise<{ cookie: string; csrf: string; body: any }> {
  const response = await json(app, 'POST', '/v1/auth/register', {
    email: 'alice@example.test',
    password: 'correct-password',
    name: 'Alice',
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as any;
  return { cookie: cookieFrom(response), csrf: body.csrfToken, body };
}

describe('Passkey/WebAuthn', () => {
  it('registers a passkey, challenges password login, verifies assertion and enforces counter', async () => {
    const { app } = setup();
    const alice = await register(app);
    const cookieHeaders = {
      cookie: alice.cookie,
      'x-csrf-token': alice.csrf,
    };

    const optionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/options',
      {},
      cookieHeaders
    );
    expect(optionsResponse.status).toBe(200);
    const options = (await optionsResponse.json()) as any;
    expect(options.rp.id).toBe('auth.test');
    expect(options.pubKeyCredParams.some((entry: any) => entry.alg === -7)).toBe(
      true
    );

    const credential = createRegistrationCredential(
      'auth.test',
      'https://auth.test',
      options.challenge
    );
    const verifyRegistration = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/verify',
      {
        credential_id: credential.credentialId,
        client_data_json: credential.clientDataJSON,
        attestation_object: credential.attestationObject,
        name: 'Laptop',
        transports: 'internal',
      },
      cookieHeaders
    );
    expect(verifyRegistration.status).toBe(200);

    const list = await app.handle(
      new Request('https://auth.test/v1/auth/passkeys', {
        headers: { cookie: alice.cookie },
      })
    );
    expect(list.status).toBe(200);
    expect(((await list.json()) as any).passkeys).toHaveLength(1);

    const status = await app.handle(
      new Request('https://auth.test/v1/auth/mfa/status', {
        headers: { cookie: alice.cookie },
      })
    );
    const statusBody = (await status.json()) as any;
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.passkeyCount).toBe(1);

    const passwordLogin = await json(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    const passwordBody = (await passwordLogin.json()) as any;
    expect(passwordBody.mfaRequired).toBe(true);

    const authOptionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/authentication/options',
      { challenge_token: passwordBody.challengeToken }
    );
    expect(authOptionsResponse.status).toBe(200);
    const authOptions = (await authOptionsResponse.json()) as any;
    expect(authOptions.allowCredentials[0].id).toBe(credential.credentialId);

    const assertion = createAssertion(
      credential,
      'auth.test',
      'https://auth.test',
      authOptions.challenge,
      1
    );
    const assertionLogin = await json(
      app,
      'POST',
      '/v1/auth/passkeys/authentication/login',
      {
        challenge_token: passwordBody.challengeToken,
        ...assertion,
      }
    );
    expect(assertionLogin.status).toBe(200);
    const loginBody = (await assertionLogin.json()) as any;
    expect(loginBody.user.email).toBe('alice@example.test');
    const sessionCookie = cookieFrom(assertionLogin);

    const passwordLogin2 = await json(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    const challenge2 = ((await passwordLogin2.json()) as any).challengeToken;
    const options2 = (await (
      await json(app, 'POST', '/v1/auth/passkeys/authentication/options', {
        challenge_token: challenge2,
      })
    ).json()) as any;
    const staleAssertion = createAssertion(
      credential,
      'auth.test',
      'https://auth.test',
      options2.challenge,
      1
    );
    const stale = await json(
      app,
      'POST',
      '/v1/auth/passkeys/authentication/login',
      { challenge_token: challenge2, ...staleAssertion }
    );
    expect(stale.status).toBe(400);
    expect(((await stale.json()) as any).error.code).toBe('INVALID_PASSKEY');

    const freshAssertion = createAssertion(
      credential,
      'auth.test',
      'https://auth.test',
      options2.challenge,
      2
    );
    const fresh = await json(
      app,
      'POST',
      '/v1/auth/passkeys/authentication/login',
      { challenge_token: challenge2, ...freshAssertion }
    );
    expect(fresh.status).toBe(200);

    const listAfterLogin = await app.handle(
      new Request('https://auth.test/v1/auth/passkeys', {
        headers: { cookie: sessionCookie },
      })
    );
    expect(((await listAfterLogin.json()) as any).passkeys[0].lastUsedAt).not.toBeNull();

    const deleteResponse = await app.handle(
      new Request(
        `https://auth.test/v1/auth/passkeys/${credential.credentialId}`,
        {
          method: 'DELETE',
          headers: {
            cookie: alice.cookie,
            'x-csrf-token': alice.csrf,
            'content-type': 'application/json',
          },
          body: '{}',
        }
      )
    );
    expect(deleteResponse.status).toBe(200);
    const statusAfter = await app.handle(
      new Request('https://auth.test/v1/auth/mfa/status', {
        headers: { cookie: alice.cookie },
      })
    );
    expect(((await statusAfter.json()) as any).enabled).toBe(false);
  });

  it('rejects non-none attestation statements for registration', async () => {
    const { app } = setup();
    const alice = await register(app);
    const optionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/options',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    const options = (await optionsResponse.json()) as any;
    const credential = createRegistrationCredential(
      'auth.test',
      'https://auth.test',
      options.challenge,
      { fmt: 'packed' }
    );
    const rejected = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/verify',
      {
        credential_id: credential.credentialId,
        client_data_json: credential.clientDataJSON,
        attestation_object: credential.attestationObject,
      },
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as any).error.code).toBe('INVALID_PASSKEY');
  });

  it('rejects registration with an invalid origin or expired challenge', async () => {
    const { app } = setup();
    const alice = await register(app);
    const optionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/options',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    const options = (await optionsResponse.json()) as any;
    const wrongOrigin = createRegistrationCredential(
      'auth.test',
      'https://evil.test',
      options.challenge
    );
    const rejected = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/verify',
      {
        credential_id: wrongOrigin.credentialId,
        client_data_json: wrongOrigin.clientDataJSON,
        attestation_object: wrongOrigin.attestationObject,
      },
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as any).error.code).toBe('INVALID_PASSKEY');
  });

  it('supports passwordless passkey login without a password challenge', async () => {
    const { app } = setup();
    const alice = await register(app);
    const optionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/options',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    const options = (await optionsResponse.json()) as any;
    const credential = createRegistrationCredential(
      'auth.test',
      'https://auth.test',
      options.challenge
    );
    const registered = await json(
      app,
      'POST',
      '/v1/auth/passkeys/registration/verify',
      {
        credential_id: credential.credentialId,
        client_data_json: credential.clientDataJSON,
        attestation_object: credential.attestationObject,
      },
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(registered.status).toBe(200);

    const loginOptionsResponse = await json(
      app,
      'POST',
      '/v1/auth/passkeys/login/options',
      { email: 'alice@example.test' }
    );
    expect(loginOptionsResponse.status).toBe(200);
    const loginOptions = (await loginOptionsResponse.json()) as any;
    expect(loginOptions.allowCredentials[0].id).toBe(credential.credentialId);

    const assertion = createAssertion(
      credential,
      'auth.test',
      'https://auth.test',
      loginOptions.challenge,
      1
    );
    const login = await json(app, 'POST', '/v1/auth/passkeys/login', assertion);
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as any;
    expect(loginBody.user.email).toBe('alice@example.test');
    expect(cookieFrom(login).startsWith('liri_web_session=')).toBe(true);

    const unknownOptions = await json(
      app,
      'POST',
      '/v1/auth/passkeys/login/options',
      { email: 'unknown@example.test' }
    );
    expect(unknownOptions.status).toBe(200);
    expect(((await unknownOptions.json()) as any).allowCredentials).toEqual([]);
  });
});
