import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import type { EmailSender, InvitationEmailInput } from '../src/email';
import { createHttpApp } from '../src/httpApp';

function setup(options: {
  exposeInvitationToken?: boolean;
  emailSender?: EmailSender;
} = {}) {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: {
      issuer: 'https://auth.test',
      exposeInvitationToken: options.exposeInvitationToken ?? false,
    },
    emailSender: options.emailSender,
  });
  const app = createHttpApp(core);
  return { core, app };
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email: string,
  name = 'User'
): Promise<{ cookie: string; body: any }> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name,
      }),
    })
  );
  expect(response.status).toBe(201);
  return {
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
    body: (await response.json()) as any,
  };
}

async function accessToken(
  app: ReturnType<typeof setup>['app'],
  cookie: string
): Promise<string> {
  const verifier = 'a'.repeat(43);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'liri-desktop',
    redirect_uri: 'http://127.0.0.1:43210/callback',
    scope: 'openid profile offline_access cloud.api',
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: 'S256',
  });
  const authorize = await app.handle(
    new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
      headers: { cookie },
    })
  );
  const code = new URL(
    authorize.headers.get('location') ?? ''
  ).searchParams.get('code');
  const tokenResponse = await app.handle(
    new Request('https://auth.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        client_id: 'liri-desktop',
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }).toString(),
    })
  );
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as any).access_token;
}

describe('invitation email delivery', () => {
  it('returns 503 when neither email delivery nor explicit token exposure is configured', async () => {
    const { app } = setup();
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);
    const response = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${alice.body.tenant.id}/invitations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ email: 'bob@example.test', role: 'member' }),
        }
      )
    );
    expect(response.status).toBe(503);
    expect(((await response.json()) as any).error.code).toBe(
      'EMAIL_NOT_CONFIGURED'
    );
  });

  it('delivers invitation by email without returning the raw token to the inviter', async () => {
    const delivered: InvitationEmailInput[] = [];
    const sender: EmailSender = {
      async sendInvitation(input) {
        delivered.push(input);
      },
    };
    const { app } = setup({ emailSender: sender });
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);
    const invite = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${alice.body.tenant.id}/invitations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ email: 'bob@example.test', role: 'member' }),
        }
      )
    );
    expect(invite.status).toBe(201);
    const inviteBody = (await invite.json()) as any;
    expect(inviteBody.token).toBeUndefined();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.to).toBe('bob@example.test');
    expect(delivered[0]?.tenantName).toBe('Personal');
    expect(delivered[0]?.token.length).toBeGreaterThan(20);

    const bob = await register(app, 'bob@example.test', 'Bob');
    const bobToken = await accessToken(app, bob.cookie);
    const accept = await app.handle(
      new Request('https://auth.test/v1/invitations/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ token: delivered[0]?.token }),
      })
    );
    expect(accept.status).toBe(200);
    expect(((await accept.json()) as any).membership.role).toBe('member');
  });

  it('revokes the invitation when email delivery fails', async () => {
    let sentToken = '';
    const sender: EmailSender = {
      async sendInvitation(input) {
        sentToken = input.token;
        throw new Error('provider down');
      },
    };
    const { app } = setup({ emailSender: sender });
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);
    const invite = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${alice.body.tenant.id}/invitations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ email: 'bob@example.test', role: 'member' }),
        }
      )
    );
    expect(invite.status).toBe(502);
    expect(((await invite.json()) as any).error.code).toBe(
      'EMAIL_DELIVERY_FAILED'
    );
    expect(sentToken.length).toBeGreaterThan(0);

    const bob = await register(app, 'bob@example.test', 'Bob');
    const bobToken = await accessToken(app, bob.cookie);
    const accept = await app.handle(
      new Request('https://auth.test/v1/invitations/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ token: sentToken }),
      })
    );
    expect(accept.status).toBe(400);
    expect(((await accept.json()) as any).error.code).toBe('INVALID_INVITATION');
  });
});
