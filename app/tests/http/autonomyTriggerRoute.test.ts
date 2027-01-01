/**
 * O1-2：POST /v1/autonomy/projects/:id/run 人类触发入口路由契约
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';
import { dependencyRegistry } from '@openliri/kernel/DependencyRegistry.js';
import { dispatchCockpitRoutes } from '../../src/infrastructure/http/handlers/routes/cost-channel-routes';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => Record<string, unknown>;
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    status: () => out.status,
    body: () => JSON.parse(out.body || '{}') as Record<string, unknown>,
  };
}

async function postRun(
  projectId: string,
  result: { status: string; reason?: string }
): Promise<{
  matched: boolean;
  seen: string[];
  status: number;
  body: Record<string, unknown>;
}> {
  const seen: string[] = [];
  dependencyRegistry.provide('autonomy:trigger', (id: string) => {
    seen.push(id);
    return result;
  });
  const captured = makeRes();
  const matched = await dispatchCockpitRoutes({
    req: {} as http.IncomingMessage,
    res: captured.res,
    method: 'POST',
    url: `/v1/autonomy/projects/${encodeURIComponent(projectId)}/run`,
    handlerCtx: {} as HandlerCtx,
    broadcastEvent: () => {},
  });
  return {
    matched,
    seen,
    status: captured.status(),
    body: captured.body(),
  };
}

describe('POST /v1/autonomy/projects/:id/run（O1-2 人类触发）', () => {
  it('解码 projectId 并交给 autonomy:trigger 端口，accepted ⇒ 202', async () => {
    const out = await postRun('p human/1', { status: 'accepted' });
    expect(out.matched).toBe(true);
    expect(out.seen).toEqual(['p human/1']);
    expect(out.status).toBe(202);
    expect(out.body).toMatchObject({ status: 'accepted' });
  });

  it('not_found ⇒ 404；blocked ⇒ 409 带 reason', async () => {
    const notFound = await postRun('missing', { status: 'not_found' });
    expect(notFound.status).toBe(404);
    const rejected = await postRun('paused', {
      status: 'gate_rejected',
      reason: 'project_disabled',
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body).toMatchObject({
      error: { type: 'trigger_rejected', reason: 'project_disabled' },
    });
  });

  it('unavailable ⇒ 503（AlwaysOn 未启动）', async () => {
    const out = await postRun('p', { status: 'unavailable' });
    expect(out.status).toBe(503);
  });
});
