import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';

import { DshBridgeClient } from './bridgeClient';
import { DshCompatError } from './errors';

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface RecordedRequest {
  method: string;
  path: string;
  token: string | undefined;
  body: unknown;
}

async function startFakeBridge(
  responder: (request: RecordedRequest) => {
    status: number;
    body: string;
    contentType?: string;
  }
): Promise<{ baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        token:
          typeof req.headers['x-liri-bridge-token'] === 'string'
            ? req.headers['x-liri-bridge-token']
            : undefined,
        body: raw.length > 0 ? JSON.parse(raw) : undefined,
      };
      const reply = responder(recorded);
      res.writeHead(reply.status, {
        'Content-Type': reply.contentType ?? 'application/json; charset=utf-8',
      });
      res.end(reply.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe('DshBridgeClient', () => {
  test('validates options', () => {
    expect(() => new DshBridgeClient({ baseUrl: '', token: 'x' })).toThrow(
      DshCompatError
    );
    expect(
      () => new DshBridgeClient({ baseUrl: 'http://x', token: '' })
    ).toThrow(DshCompatError);
  });

  test('calls health, snapshot, skills and tools with token', async () => {
    const requests: RecordedRequest[] = [];
    const { baseUrl } = await startFakeBridge((request) => {
      requests.push(request);
      if (request.token !== 'secret-token') {
        return { status: 401, body: JSON.stringify({ error: 'unauthorized' }) };
      }
      if (request.method === 'GET' && request.path === '/status') {
        return {
          status: 200,
          body: JSON.stringify({ ok: true, name: 'bridge', pid: 42 }),
        };
      }
      if (request.method === 'GET' && request.path === '/snapshot') {
        return {
          status: 200,
          body: JSON.stringify({
            tools: [
              {
                name: 'ping',
                description: 'Ping tool',
                parameters: { type: 'object' },
              },
            ],
            skills: [{ name: 'tdd', description: 'Test first' }],
            commands: [{ name: 'help', description: 'Show help' }],
            cwd: '/workspace',
            warnings: [],
          }),
        };
      }
      if (request.method === 'POST' && request.path === '/tools/call') {
        return {
          status: 200,
          body: JSON.stringify({
            isError: false,
            content: [{ type: 'text', text: 'pong:hello' }],
            value: 'pong:hello',
          }),
        };
      }
      if (request.method === 'POST' && request.path === '/skills/get') {
        return {
          status: 200,
          body: JSON.stringify({
            skill: { name: 'tdd', description: 'Test first', content: 'body' },
          }),
        };
      }
      if (request.method === 'POST' && request.path === '/commands/execute') {
        return {
          status: 200,
          body: JSON.stringify({
            executed: true,
            commandId: 'cmd-1',
            result: { kind: 'success', text: 'command done' },
          }),
        };
      }
      if (request.method === 'GET' && request.path === '/prompt') {
        return {
          status: 200,
          body: JSON.stringify({
            sections: [{ name: 'tool:ping', order: 10, text: 'ping section' }],
            contexts: [{ name: 'cwd', text: '/workspace' }],
            warnings: [],
          }),
        };
      }
      return { status: 404, body: JSON.stringify({ error: 'not found' }) };
    });
    const client = new DshBridgeClient({ baseUrl, token: 'secret-token' });
    expect(await client.getEndpointStatus()).toEqual({
      ok: true,
      name: 'bridge',
      pid: 42,
    });
    const snapshot = await client.snapshot();
    expect(snapshot.tools[0]!.name).toBe('ping');
    expect(snapshot.skills[0]!.name).toBe('tdd');
    expect(snapshot.commands[0]!.name).toBe('help');
    expect(snapshot.cwd).toBe('/workspace');
    const skill = await client.getSkill('tdd');
    expect(skill?.content).toBe('body');
    const command = await client.executeCommand('/permission');
    expect(command.executed).toBe(true);
    expect(command.commandId).toBe('cmd-1');
    expect(command.result?.text).toBe('command done');
    const prompt = await client.getPrompt();
    expect(prompt.sections[0]!.name).toBe('tool:ping');
    expect(prompt.contexts[0]!.name).toBe('cwd');
    expect(prompt.warnings).toEqual([]);
    const result = await client.callTool('ping', { message: 'hello' });
    expect(result.isError).toBe(false);
    expect(result.value).toBe('pong:hello');
    const callRequest = requests.find(
      (request) => request.path === '/tools/call'
    );
    expect(callRequest?.body).toEqual({
      name: 'ping',
      arguments: { message: 'hello' },
    });
  });

  test('throws DshCompatError on unauthorized and malformed responses', async () => {
    const { baseUrl } = await startFakeBridge((request) => {
      if (request.path === '/snapshot') {
        return { status: 200, body: 'not-json', contentType: 'text/plain' };
      }
      return { status: 401, body: JSON.stringify({ error: 'unauthorized' }) };
    });
    const client = new DshBridgeClient({ baseUrl, token: 'wrong-token' });
    let caught: unknown;
    try {
      await client.getEndpointStatus();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('BRIDGE_FAILED');
    expect(String((caught as DshCompatError).message)).toContain(
      'unauthorized'
    );
    let malformed: unknown;
    try {
      await client.snapshot();
    } catch (error) {
      malformed = error;
    }
    expect(malformed).toBeInstanceOf(DshCompatError);
    expect((malformed as DshCompatError).code).toBe('BRIDGE_FAILED');
  });
});
