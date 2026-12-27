/**
 * API Key handler 安全与契约回归（issue #115）
 *
 * 锁四件事：
 * ① ID 使用随机后缀而非可预测时间戳，连续创建不碰撞；
 * ② 真正保存并回显 permissions / expires_at，完整密钥只在创建响应出现一次；
 * ③ 非法 JSON / name / permissions / expires_in_days 全部 400；
 * ④ 删除存在/不存在分别 200/404。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';

import {
  handleCreateApiKey,
  handleDeleteApiKey,
  handleListApiKeys,
} from '../../src/infrastructure/http/handlers/apikey-handlers.js';

function makeReq(body: unknown): http.IncomingMessage {
  const raw = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  const buf = Buffer.from(raw);
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
    headers: { 'content-length': String(buf.length) },
  }) as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: unknown };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? JSON.parse(out.body) : undefined,
    }),
  };
}

async function create(body: unknown) {
  const { res, read } = createRes();
  await handleCreateApiKey(makeReq(body), res);
  return read() as { status: number; body: Record<string, unknown> };
}

async function list() {
  const { res, read } = createRes();
  await handleListApiKeys(makeReq({}), res);
  return read() as { status: number; body: Array<Record<string, unknown>> };
}

async function del(id: string) {
  const { res, read } = createRes();
  await handleDeleteApiKey(makeReq({}), res, id);
  return read();
}

async function clearAll(): Promise<void> {
  const existing = await list();
  if (!Array.isArray(existing.body)) return;
  for (const row of existing.body) {
    if (typeof row.id === 'string') await del(row.id);
  }
}

beforeEach(clearAll);
afterEach(clearAll);

describe('API Key 管理安全（issue #115）', () => {
  it('ID 使用随机后缀且连续创建不碰撞', async () => {
    const a = await create({ name: 'first' });
    const b = await create({ name: 'second' });

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(String(a.body.id)).toMatch(/^key_[A-Za-z0-9_-]+$/);
    expect(String(a.body.id)).not.toMatch(/^key_\d+$/);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it('保存并回显 permissions 与 expires_at，列表不含完整密钥', async () => {
    const before = Date.now();
    const created = await create({
      name: 'ci',
      permissions: ['write'],
      expires_in_days: 1,
    });
    const after = Date.now();

    expect(created.status).toBe(201);
    expect(created.body.permissions).toEqual(['write']);
    expect(typeof created.body.expires_at).toBe('number');
    const expiresAt = created.body.expires_at as number;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 86400000);
    expect(expiresAt).toBeLessThanOrEqual(after + 86400000);

    const listed = await list();
    expect(listed.status).toBe(200);
    const row = listed.body.find((item) => item.id === created.body.id);
    expect(row).toBeDefined();
    expect(row!.permissions).toEqual(['write']);
    expect(row!.expires_at).toBe(expiresAt);
    expect(JSON.stringify(listed.body)).not.toContain(
      String(created.body.key)
    );
    expect(row).not.toHaveProperty('key');
    expect(row).not.toHaveProperty('keyHash');
  });

  it('非法 JSON / name / permissions / expires_in_days 均 400', async () => {
    const badBodies: unknown[] = [
      '{',
      {},
      { name: '' },
      { name: '   ' },
      { name: 123 },
      { name: 'x'.repeat(101) },
      { name: 'ok', permissions: [] },
      { name: 'ok', permissions: ['super'] },
      { name: 'ok', permissions: 'read' },
      { name: 'ok', expires_in_days: 0 },
      { name: 'ok', expires_in_days: -1 },
      { name: 'ok', expires_in_days: 1.5 },
      { name: 'ok', expires_in_days: '1' },
      { name: 'ok', expires_in_days: 3651 },
    ];
    for (const body of badBodies) {
      const result = await create(body);
      expect(result.status).toBe(400);
    }
  });

  it('删除存在/不存在分别 200/404', async () => {
    const created = await create({ name: 'temp' });
    const removed = await del(String(created.body.id));
    expect(removed.status).toBe(200);
    const missing = await del('key_does_not_exist');
    expect(missing.status).toBe(404);
  });
});
