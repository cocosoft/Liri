import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

describe('HTTP request limits', () => {
  it('rejects request bodies over maxBodyBytes with 413', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: {
        issuer: 'https://auth.test',
        maxBodyBytes: 128,
      },
    });
    const app = createHttpApp(core);
    const response = await app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'correct-password',
          name: 'A'.repeat(300),
        }),
      })
    );
    expect(response.status).toBe(413);
    const body = (await response.json()) as any;
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(typeof body.error.requestId).toBe('string');
  });

  it('rejects streamed bodies over maxBodyBytes without trusting Content-Length', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test', maxBodyBytes: 64 },
    });
    const app = createHttpApp(core);
    const encoder = new TextEncoder();
    const payload = JSON.stringify({
      email: 'alice@example.test',
      password: 'correct-password',
      name: 'A'.repeat(300),
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    });
    const request = new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const response = await app.handle(request);
    expect(response.status).toBe(413);
    expect(((await response.json()) as any).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('accepts request bodies within maxBodyBytes', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: {
        issuer: 'https://auth.test',
        maxBodyBytes: 1024,
      },
    });
    const app = createHttpApp(core);
    const response = await app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'correct-password',
          name: 'Alice',
        }),
      })
    );
    expect(response.status).toBe(201);
  });
});
