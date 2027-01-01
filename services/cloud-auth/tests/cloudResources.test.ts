import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test' },
  });
  return { core, app: createHttpApp(core) };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof createHttpApp>,
  email: string
): Promise<{ cookie: string; body: any }> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name: 'User',
      }),
    })
  );
  expect(response.status).toBe(201);
  return { cookie: cookieFrom(response), body: (await response.json()) as any };
}

async function accessToken(
  app: ReturnType<typeof createHttpApp>,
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

function request(
  app: ReturnType<typeof createHttpApp>,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
}

describe('cloud workspaces and sessions', () => {
  it('creates idempotent workspace/session resources isolated per tenant and user', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const aliceToken = await accessToken(app, alice.cookie);
    const wsHeaders = { 'idempotency-key': 'ws-create-1' };
    const first = await request(
      app,
      'POST',
      '/v1/workspaces',
      aliceToken,
      { name: 'Docs' },
      wsHeaders
    );
    expect(first.status).toBe(201);
    const workspace = ((await first.json()) as any).workspace as any;
    const replay = await request(
      app,
      'POST',
      '/v1/workspaces',
      aliceToken,
      { name: 'Docs' },
      wsHeaders
    );
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(((await replay.json()) as any).workspace.id).toBe(workspace.id);

    const list = await request(app, 'GET', '/v1/workspaces', aliceToken);
    const listBody = (await list.json()) as any;
    expect(listBody.workspaces).toHaveLength(1);
    expect(listBody.workspaces[0].name).toBe('Docs');

    const sessionResponse = await request(
      app,
      'POST',
      '/v1/sessions',
      aliceToken,
      {
        title: 'Chat 1',
        workspace_id: workspace.id,
        content: { text: 'hello' },
      }
    );
    expect(sessionResponse.status).toBe(201);
    const session = ((await sessionResponse.json()) as any).session as any;
    expect(session.workspaceId).toBe(workspace.id);
    expect(session.content.text).toBe('hello');
    const sessions = await request(app, 'GET', '/v1/sessions', aliceToken);
    const sessionsBody = (await sessions.json()) as any;
    expect(sessionsBody.sessions).toHaveLength(1);
    expect(sessionsBody.sessions[0].title).toBe('Chat 1');

    const updatedWorkspace = await request(
      app,
      'PATCH',
      `/v1/workspaces/${workspace.id}`,
      aliceToken,
      { name: 'Docs v2', version: 1 }
    );
    expect(updatedWorkspace.status).toBe(200);
    expect(((await updatedWorkspace.json()) as any).workspace.version).toBe(2);
    const staleWorkspace = await request(
      app,
      'PATCH',
      `/v1/workspaces/${workspace.id}`,
      aliceToken,
      { name: 'Stale', version: 1 }
    );
    expect(staleWorkspace.status).toBe(409);
    expect(((await staleWorkspace.json()) as any).error.code).toBe(
      'VERSION_CONFLICT'
    );

    const updatedSession = await request(
      app,
      'PATCH',
      `/v1/sessions/${session.id}`,
      aliceToken,
      { title: 'Chat 2', content: { text: 'updated' }, version: 1 }
    );
    expect(updatedSession.status).toBe(200);
    const updatedSessionBody = ((await updatedSession.json()) as any).session;
    expect(updatedSessionBody.version).toBe(2);
    expect(updatedSessionBody.content.text).toBe('updated');
    const staleSession = await request(
      app,
      'PATCH',
      `/v1/sessions/${session.id}`,
      aliceToken,
      { title: 'Stale', version: 1 }
    );
    expect(staleSession.status).toBe(409);
    expect(((await staleSession.json()) as any).error.code).toBe(
      'VERSION_CONFLICT'
    );

    const bob = await register(app, 'bob@example.test');
    const bobToken = await accessToken(app, bob.cookie);
    const bobWorkspaces = await request(app, 'GET', '/v1/workspaces', bobToken);
    expect(((await bobWorkspaces.json()) as any).workspaces).toHaveLength(0);
    const bobSessions = await request(app, 'GET', '/v1/sessions', bobToken);
    expect(((await bobSessions.json()) as any).sessions).toHaveLength(0);
    const crossWorkspace = await request(
      app,
      'POST',
      '/v1/sessions',
      bobToken,
      { title: 'Steal', workspace_id: workspace.id }
    );
    expect(crossWorkspace.status).toBe(404);
    const crossSessionDelete = await request(
      app,
      'DELETE',
      `/v1/sessions/${session.id}`,
      bobToken
    );
    expect(crossSessionDelete.status).toBe(404);

    const deletedSession = await request(
      app,
      'DELETE',
      `/v1/sessions/${session.id}`,
      aliceToken
    );
    expect(deletedSession.status).toBe(200);
    const deletedWorkspace = await request(
      app,
      'DELETE',
      `/v1/workspaces/${workspace.id}`,
      aliceToken
    );
    expect(deletedWorkspace.status).toBe(200);
    const deletedWorkspaceSession = await request(
      app,
      'POST',
      '/v1/sessions',
      aliceToken,
      { title: 'After delete', workspace_id: workspace.id }
    );
    expect(deletedWorkspaceSession.status).toBe(404);

    let blocked = false;
    try {
      core.resourceService.createWorkspace(
        alice.body.tenant.id,
        alice.body.user.id,
        'viewer',
        'No permission'
      );
    } catch (error) {
      blocked = (error as { status?: number }).status === 403;
    }
    expect(blocked).toBe(true);
  });
});
