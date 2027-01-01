import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test', exposeInvitationToken: true },
  });
  const app = createHttpApp(core);
  return {
    core,
    app,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email: string,
  name = 'User'
): Promise<{ cookie: string; body: any; csrf: string }> {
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
  const body = (await response.json()) as any;
  return { cookie: cookieFrom(response), body, csrf: body.csrfToken };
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

function get(
  app: ReturnType<typeof setup>['app'],
  path: string,
  token: string
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  );
}

describe('cursor pagination', () => {
  it('paginates tenants without duplicates and validates limit/cursor', async () => {
    const { app, advance } = setup();
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);
    for (const name of ['Second', 'Third']) {
      advance(1);
      const created = await app.handle(
        new Request('https://auth.test/v1/tenants', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ name }),
        })
      );
      expect(created.status).toBe(201);
    }

    const first = await get(app, '/v1/tenants?limit=2', token);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as any;
    expect(firstBody.tenants).toHaveLength(2);
    expect(typeof firstBody.nextCursor).toBe('string');
    const second = await get(
      app,
      `/v1/tenants?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor)}`,
      token
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as any;
    expect(secondBody.tenants).toHaveLength(1);
    expect(secondBody.nextCursor).toBeNull();
    const ids = [...firstBody.tenants, ...secondBody.tenants].map(
      (tenant: any) => tenant.id
    );
    expect(new Set(ids).size).toBe(3);

    const badLimit = await get(app, '/v1/tenants?limit=0', token);
    expect(badLimit.status).toBe(400);
    const badCursor = await get(app, '/v1/tenants?cursor=not-a-cursor', token);
    expect(badCursor.status).toBe(400);
  });

  it('paginates members and audit events', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);
    const bob = core.authService.registerUser({
      email: 'bob@example.test',
      password: 'correct-password',
      name: 'Bob',
    });
    const carol = core.authService.registerUser({
      email: 'carol@example.test',
      password: 'correct-password',
      name: 'Carol',
    });
    for (const user of [bob.user, carol.user]) {
      const invite = core.tenantService.inviteMember(
        alice.body.tenant.id,
        alice.body.user.id,
        user.email,
        'member'
      );
      core.tenantService.acceptInvitation(invite.token, user.id);
    }

    const firstMembers = await get(
      app,
      `/v1/tenants/${alice.body.tenant.id}/members?limit=1`,
      token
    );
    const firstMembersBody = (await firstMembers.json()) as any;
    expect(firstMembersBody.members).toHaveLength(1);
    expect(typeof firstMembersBody.nextCursor).toBe('string');
    const seenMembers = new Set<string>();
    let cursor = firstMembersBody.nextCursor as string | null;
    for (const member of firstMembersBody.members) {
      seenMembers.add(member.userId);
    }
    while (cursor) {
      const page = await get(
        app,
        `/v1/tenants/${alice.body.tenant.id}/members?limit=1&cursor=${encodeURIComponent(cursor)}`,
        token
      );
      const body = (await page.json()) as any;
      for (const member of body.members) seenMembers.add(member.userId);
      cursor = body.nextCursor;
    }
    expect(seenMembers.size).toBe(3);

    const firstAudit = await get(
      app,
      `/v1/tenants/${alice.body.tenant.id}/audit?limit=1`,
      token
    );
    const firstAuditBody = (await firstAudit.json()) as any;
    expect(firstAuditBody.events).toHaveLength(1);
    expect(typeof firstAuditBody.nextCursor).toBe('string');
    const seenEvents = new Set<string>();
    cursor = firstAuditBody.nextCursor;
    for (const event of firstAuditBody.events) seenEvents.add(event.id);
    let pages = 0;
    while (cursor && pages < 20) {
      pages += 1;
      const page = await get(
        app,
        `/v1/tenants/${alice.body.tenant.id}/audit?limit=1&cursor=${encodeURIComponent(cursor)}`,
        token
      );
      const body = (await page.json()) as any;
      for (const event of body.events) seenEvents.add(event.id);
      cursor = body.nextCursor;
    }
    expect(seenEvents.size).toBeGreaterThan(1);
    expect(cursor).toBeNull();
  });
});
