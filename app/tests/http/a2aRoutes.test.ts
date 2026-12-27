/**
 * A2A 对外面守卫（P3-1 / F2 / G2 / G3 + 鉴权，2026-09-29）。
 *
 * 锁十二条：
 *   ① **默认关闭** —— 未设 `A2A_ENABLED` ⇒ **不处理、不写响应**（上层自然 404，不泄露端点存在性，G4）；
 *   ② **鉴权 fail-closed** —— 启用但 **`A2A_API_KEY` 未配置** ⇒ **401**（**不**沿用"本地信任基线"放行）；
 *      配置了但头缺失/错 ⇒ **401**；`x-api-key` 正确 ⇒ 放行；
 *   ③ Card：`200`，`capabilities`（`streaming:true`（T4 批次 C SSE 已实现）/ `pushNotifications:false` / `stateTransitionHistory:false`）**与实现一致**（G2 / R11-3 D1）；
 *      **v1.0 形状**（T4 批次 D）：**无**顶层 `url` / `protocolVersion`，端点与版本在 `supportedInterfaces[0]`（**如实**声明 JSON-RPC 绑定 ⇒ 关闭预存 A2A-1）；
 *   ④ 端点基址：优先 `A2A_PUBLIC_URL`；缺省按请求 Host 推导（**不硬编码**）—— 落在 `supportedInterfaces[0].url`；
 *   ⑤ Card：`If-None-Match` 命中 ⇒ **304**；非 GET ⇒ **405**；
 *   ⑥ 委派：**未装配后端 ⇒ 503 + `Retry-After`**（如实，**不伪造**成功；A12：原 501 ⇒ 503）；
 *   ⑦ 委派：`message` 缺失 / 非法 JSON ⇒ **400**；
 *   ⑧ 委派：阈值内完成 ⇒ **200 + `completed`**（含产物）；
 *   ⑨ 委派：超有界等待 ⇒ **202 + `working`**（**不做 HTTP 长挂**，G3），随后回查 ⇒ `completed`；
 *   ⑩ 未知 taskId ⇒ **404**；非 A2A 路径 ⇒ 不处理；
 *   ⑪ 方法守卫：委派端点非 `POST` ⇒ **405**；任务回查非 `GET` ⇒ **405**；
 *   ⑫ 健康探针（R11-3 D2）：未装配后端 ⇒ `delegatorReady:false`；已装配 ⇒ `true`；非 GET ⇒ 405；未授权 ⇒ 401；未启用 ⇒ 不处理。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Readable } from 'node:stream';
import type http from 'http';
import {
  dispatchA2ARoutes,
  hasA2ADelegator,
  isA2AEnabled,
  setA2ADelegator,
  setA2AUncertaintyProvider,
} from '../../src/infrastructure/http/handlers/routes/a2a-routes';

import { setCoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import {
  createA2APortFacade,
  createFastModeStateFacade,
} from '../../src/entrypoints/coreApiAppDepsFacades';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';

// 2026-12-27（P1-2 切片 8）：A2A 路由经组合根门面取 getA2APort ⇒ 装配最小依赖
setCoreApiAppDeps(
  minimalCoreApiAppDeps({
    a2aPort: createA2APortFacade(),
    fastModeState: createFastModeStateFacade(),
  })
);
import {
  A2A_UNCERTAINTY_REQUEST_HEADER,
  LIRI_UNCERTAINTY_KEY,
} from '@modules/types/uncertainty';
import { createHandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { a2aTaskStore } from '@openliri/agent/a2a/taskStore';

interface Captured {
  status?: number;
  headers: Record<string, string>;
  body: string;
  ended: boolean;
}

const CARD_PATH = '/.well-known/agent-card.json';
const TASKS_PATH = '/v1/a2a/tasks';
const HEALTH_PATH = '/v1/a2a/health';
const API_KEY = 'test-a2a-key';
/** 过期时刻常量（`parseA2AKeys` 的边界已在 `a2aKeys.test.ts` 单独锁定） */
const FUTURE_ISO = '2099-12-31T00:00:00Z';
const PAST_ISO = '2020-01-01T00:00:00Z';
const noop = (): void => undefined;

function makeReq(
  method: string,
  headers: Record<string, string> = {},
  body?: string
): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf-8')]
  );
  return Object.assign(stream, {
    method,
    headers,
  }) as unknown as http.IncomingMessage;
}

function makeRes(): { res: http.ServerResponse; cap: Captured } {
  const cap: Captured = { headers: {}, body: '', ended: false };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      cap.status = status;
      if (headers) Object.assign(cap.headers, headers);
      return res;
    },
    setHeader(name: string, value: string) {
      cap.headers[name] = value;
    },
    end(chunk?: string) {
      if (typeof chunk === 'string') cap.body += chunk;
      cap.ended = true;
    },
  } as unknown as http.ServerResponse;
  return { res, cap };
}

/** 已授权的请求头（默认带正确密钥） */
function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { 'x-api-key': API_KEY, ...extra };
}

async function call(
  method = 'GET',
  headers: Record<string, string> = {},
  url = CARD_PATH,
  body?: string
): Promise<{ handled: boolean; cap: Captured }> {
  const { res, cap } = makeRes();
  const handled = await dispatchA2ARoutes(
    makeReq(method, headers, body),
    res,
    url,
    noop,
    createHandlerCtx()
  );
  return { handled, cap };
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** 开启 A2A 且配置密钥（多数用例的前置） */
function enableA2A(): void {
  process.env.A2A_ENABLED = 'true';
  process.env.A2A_API_KEYS = API_KEY;
}

beforeEach(() => {
  a2aTaskStore.clear();
  setA2ADelegator(null);
});

afterEach(() => {
  delete process.env.A2A_ENABLED;
  delete process.env.A2A_API_KEYS;
  delete process.env.A2A_PUBLIC_URL;
  delete process.env.A2A_DELEGATE_MAX_WAIT_MS;
  setA2ADelegator(null);
  setA2AUncertaintyProvider(null);
  a2aTaskStore.clear();
});

describe('A2A 鉴权（专用密钥 + fail-closed）', () => {
  it('② 启用但 A2A_API_KEYS 未配置 ⇒ 401（不回退"本地信任基线"）', async () => {
    process.env.A2A_ENABLED = 'true'; // 只启用、**不**配密钥
    const { handled, cap } = await call();
    expect(handled).toBe(true);
    expect(cap.status).toBe(401);
  });

  it('② 密钥已配置但请求头缺失/错误 ⇒ 401；正确 ⇒ 放行', async () => {
    enableA2A();

    expect((await call()).cap.status).toBe(401); // 无头
    expect((await call('GET', { 'x-api-key': 'wrong' })).cap.status).toBe(401);
    expect((await call('GET', auth({ host: 'h.test' }))).cap.status).toBe(200);
  });

  it('② 多钥（零中断轮换）：两把钥**均可**通过', async () => {
    process.env.A2A_ENABLED = 'true';
    process.env.A2A_API_KEYS = `new-key,old-key@${FUTURE_ISO}`;

    expect(
      (await call('GET', { 'x-api-key': 'new-key', host: 'h.test' })).cap.status
    ).toBe(200);
    expect(
      (await call('GET', { 'x-api-key': 'old-key', host: 'h.test' })).cap.status
    ).toBe(200);
    expect(
      (await call('GET', { 'x-api-key': 'neither', host: 'h.test' })).cap.status
    ).toBe(401);
  });

  it('② 过期钥 ⇒ 401；同清单里的有效钥 ⇒ 200（fail-closed 未被多钥放宽）', async () => {
    process.env.A2A_ENABLED = 'true';
    process.env.A2A_API_KEYS = `live,expired@${PAST_ISO}`;

    // 同清单内：有效钥仍可通
    expect(
      (await call('GET', { 'x-api-key': 'live', host: 'h.test' })).cap.status
    ).toBe(200);
    // 过期钥 ⇒ 失效
    expect(
      (await call('GET', { 'x-api-key': 'expired', host: 'h.test' })).cap.status
    ).toBe(401);

    // 全是过期钥 ⇒ **无有效钥** ⇒ 一律 401（fail-closed 保持）
    process.env.A2A_API_KEYS = `gone@${PAST_ISO}`;
    expect(
      (await call('GET', { 'x-api-key': 'gone', host: 'h.test' })).cap.status
    ).toBe(401);
  });

  it('② 未过期钥 ⇒ 200（过期时刻由 @ 指定）', async () => {
    process.env.A2A_ENABLED = 'true';
    process.env.A2A_API_KEYS = `live@${FUTURE_ISO}`;

    expect(
      (await call('GET', { 'x-api-key': 'live', host: 'h.test' })).cap.status
    ).toBe(200);
  });

  it('② 格式非法（时间串不可解析）⇒ 该项被丢弃 ⇒ 无有效钥 ⇒ 401', async () => {
    process.env.A2A_ENABLED = 'true';
    process.env.A2A_API_KEYS = 'k@not-a-date';

    expect(
      (await call('GET', { 'x-api-key': 'k', host: 'h.test' })).cap.status
    ).toBe(401);
  });
});

describe('A2A Agent Card（发现）', () => {
  it('① 默认关闭：未设 A2A_ENABLED ⇒ 不处理、不写响应（鉴权之前）', async () => {
    expect(isA2AEnabled()).toBe(false);
    const { handled, cap } = await call();
    expect(handled).toBe(false);
    expect(cap.ended).toBe(false);
    expect(cap.status).toBeUndefined();
  });

  it('③ 启用 ⇒ 200，capabilities 三字段如实为 false（G2 / R11-3 D1）', async () => {
    enableA2A();
    const { handled, cap } = await call(
      'GET',
      auth({ host: 'example.test:18990' })
    );
    expect(handled).toBe(true);
    expect(cap.status).toBe(200);

    const card = JSON.parse(cap.body) as {
      protocolVersion?: unknown;
      url?: unknown;
      capabilities: {
        streaming: boolean;
        pushNotifications: boolean;
        stateTransitionHistory: boolean;
      };
      supportedInterfaces?: {
        url?: string;
        protocolBinding?: string;
        protocolVersion?: string;
      }[];
    };
    // T4 批次 D：**v1.0 形状** —— 顶层 `url` / `protocolVersion` 已移除
    //（官方 "What's New in v1.0"："Primary endpoint now in `supportedInterfaces[0].url`"）
    expect('protocolVersion' in card).toBe(false);
    expect('url' in card).toBe(false);
    expect(card.capabilities).toEqual({
      streaming: true, // T4 批次 C：SSE 已实现 ⇒ 如实翻为 true
      pushNotifications: false,
      stateTransitionHistory: false,
    });
    // T4 批次 B/C 已实现 JSON-RPC + SSE ⇒ 本批**如实恢复**绑定声明（关闭预存 A2A-1）
    expect(card.supportedInterfaces).toHaveLength(1);
    expect(card.supportedInterfaces?.[0]?.protocolBinding).toBe('JSONRPC');
    expect(card.supportedInterfaces?.[0]?.protocolVersion).toBe('1.0');
    expect(card.supportedInterfaces?.[0]?.url).toBe(
      'http://example.test:18990/v1/a2a/rpc'
    );
  });

  it('④ A2A_PUBLIC_URL 优先于请求 Host', async () => {
    enableA2A();
    process.env.A2A_PUBLIC_URL = 'https://agents.example.com';
    const { cap } = await call('GET', auth({ host: 'internal.test' }));
    // v1.0：端点取自 `supportedInterfaces[0].url`（顶层 `url` 已移除）
    const card = JSON.parse(cap.body) as {
      supportedInterfaces?: { url?: string }[];
    };
    expect(card.supportedInterfaces?.[0]?.url).toBe(
      'https://agents.example.com/v1/a2a/rpc'
    );
  });

  it('⑤ If-None-Match 命中 ⇒ 304；非 GET ⇒ 405', async () => {
    enableA2A();
    const first = await call('GET', auth({ host: 'h.test' }));
    const etag = first.cap.headers['ETag'];
    expect(typeof etag).toBe('string');

    const second = await call(
      'GET',
      auth({ host: 'h.test', 'if-none-match': etag })
    );
    expect(second.cap.status).toBe(304);
    expect(second.cap.body).toBe('');

    expect((await call('POST', auth())).cap.status).toBe(405);
  });
});

describe('A2A 委派（T4）', () => {
  it('⑥ 未装配委派后端 ⇒ 503 + Retry-After（如实，不建任务）', async () => {
    enableA2A();
    expect(hasA2ADelegator()).toBe(false);
    const { handled, cap } = await call(
      'POST',
      auth(),
      TASKS_PATH,
      JSON.stringify({ message: 'ping' })
    );
    expect(handled).toBe(true);
    // A12（2026-10-06）：501（"永不支持"）→ 503（"暂不可用"，装配后恢复）+ Retry-After
    expect(cap.status).toBe(503);
    expect(cap.headers['Retry-After']).toBe('5');
    expect(a2aTaskStore.list()).toHaveLength(0);
  });

  it('⑦ message 缺失 / 非法 JSON ⇒ 400', async () => {
    enableA2A();
    setA2ADelegator(async () => 'ok');
    expect(
      (await call('POST', auth(), TASKS_PATH, JSON.stringify({}))).cap.status
    ).toBe(400);
    expect(
      (await call('POST', auth(), TASKS_PATH, 'not-json')).cap.status
    ).toBe(400);
  });

  it('⑧ 阈值内完成 ⇒ 200 + completed（含产物）', async () => {
    enableA2A();
    setA2ADelegator(async (message, agentId) => `${agentId}:${message}`);

    const { handled, cap } = await call(
      'POST',
      auth(),
      TASKS_PATH,
      JSON.stringify({ message: 'ping', agentId: 'a1' })
    );
    expect(handled).toBe(true);
    expect(cap.status).toBe(200);

    const task = JSON.parse(cap.body) as {
      status: { state: string };
      artifacts: { parts: { text?: string }[] }[];
    };
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts[0]?.parts[0]?.text).toBe('a1:ping');
  });

  it('⑨ 超有界等待 ⇒ 202 + working；随后回查 ⇒ completed（G3）', async () => {
    enableA2A();
    process.env.A2A_DELEGATE_MAX_WAIT_MS = '1';
    setA2ADelegator(async () => {
      await delay(20);
      return 'late-reply';
    });

    const started = await call(
      'POST',
      auth(),
      TASKS_PATH,
      JSON.stringify({ message: 'slow' })
    );
    expect(started.cap.status).toBe(202);
    const created = JSON.parse(started.cap.body) as {
      id: string;
      status: { state: string };
    };
    expect(created.status.state).toBe('TASK_STATE_WORKING');

    await delay(80);
    const polled = await call('GET', auth(), `${TASKS_PATH}/${created.id}`);
    expect(polled.cap.status).toBe(200);
    const task = JSON.parse(polled.cap.body) as {
      status: { state: string };
      artifacts: { parts: { text?: string }[] }[];
    };
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts[0]?.parts[0]?.text).toBe('late-reply');
  });

  it('D5 未协商回查 ⇒ 不含 liri.*；协商回查 ⇒ 读到持久化信号', async () => {
    enableA2A();
    setA2ADelegator(async () => 'ok');
    setA2AUncertaintyProvider(() => ({
      uncertainty: { score: 0.25, method: 'verifier' },
    }));

    const created = await call(
      'POST',
      auth({ [A2A_UNCERTAINTY_REQUEST_HEADER]: 'accept' }),
      TASKS_PATH,
      JSON.stringify({ message: 'ping' })
    );
    expect(created.cap.status).toBe(200);
    const { id } = JSON.parse(created.cap.body) as { id: string };

    // 未带协商头 ⇒ 即便存储里有也一律剔除（spec §6-#1）
    const plain = await call('GET', auth(), `${TASKS_PATH}/${id}`);
    expect(plain.cap.status).toBe(200);
    expect(plain.cap.body).not.toContain('liri.');

    // 带协商头 ⇒ 任务级 metadata 与最后一条消息都带信号（同源）
    const accepted = await call(
      'GET',
      auth({ [A2A_UNCERTAINTY_REQUEST_HEADER]: 'accept' }),
      `${TASKS_PATH}/${id}`
    );
    const task = JSON.parse(accepted.cap.body) as {
      metadata?: Record<string, unknown>;
      history?: { metadata?: Record<string, unknown> }[];
    };
    expect(task.metadata?.[LIRI_UNCERTAINTY_KEY]).toEqual({
      score: 0.25,
      method: 'verifier',
    });
    const last = task.history?.[task.history.length - 1];
    expect(last?.metadata?.[LIRI_UNCERTAINTY_KEY]).toEqual({
      score: 0.25,
      method: 'verifier',
    });
  });

  it('⑩ 未知 taskId ⇒ 404；非 A2A 路径 ⇒ 不处理', async () => {
    enableA2A();
    expect((await call('GET', auth(), `${TASKS_PATH}/nope`)).cap.status).toBe(
      404
    );
    expect((await call('GET', auth(), '/v1/goals')).handled).toBe(false);
  });

  it('⑪ 委派端点非 POST ⇒ 405；任务回查非 GET ⇒ 405', async () => {
    enableA2A();

    const create = await call('GET', auth(), TASKS_PATH);
    expect(create.handled).toBe(true);
    expect(create.cap.status).toBe(405);

    const query = await call('POST', auth(), `${TASKS_PATH}/any-id`);
    expect(query.handled).toBe(true);
    expect(query.cap.status).toBe(405);
  });
});

describe('A2A 健康探针（R11-3 D2）', () => {
  it('⑫ 未装配委派后端 ⇒ delegatorReady:false（与 503 判据同源）', async () => {
    enableA2A();
    expect(hasA2ADelegator()).toBe(false);

    const { handled, cap } = await call('GET', auth(), HEALTH_PATH);
    expect(handled).toBe(true);
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body)).toEqual({
      status: 'ok',
      delegatorReady: false,
    });
  });

  it('⑫ 已装配委派后端 ⇒ delegatorReady:true', async () => {
    enableA2A();
    setA2ADelegator(async () => 'ok');

    const { cap } = await call('GET', auth(), HEALTH_PATH);
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body)).toEqual({
      status: 'ok',
      delegatorReady: true,
    });
  });

  it('⑫ 非 GET ⇒ 405；未授权 ⇒ 401；未启用 ⇒ 不处理（不泄露存在性）', async () => {
    enableA2A();
    expect((await call('POST', auth(), HEALTH_PATH)).cap.status).toBe(405);
    expect((await call('GET', {}, HEALTH_PATH)).cap.status).toBe(401);

    delete process.env.A2A_ENABLED; // 关闭 ⇒ 完全不管
    const off = await call('GET', auth(), HEALTH_PATH);
    expect(off.handled).toBe(false);
    expect(off.cap.ended).toBe(false);
  });
});
