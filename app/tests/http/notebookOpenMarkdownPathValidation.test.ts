/**
 * Issue #1305: open-md 路径含 NUL 应返回 400 且不泄露绝对路径
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks/open-md',
    headers: {},
    on: (event: string, cb: (arg?: unknown) => void) => {
      (listeners[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of listeners['data'] ?? [])
            handler(Buffer.from(payload));
          for (const handler of listeners['end'] ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
    res,
  };
}

async function openMarkdownPath(
  filePath: string
): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const { res, read } = createRes();
  await handlers.handleOpenMarkdown(createReq({ path: filePath }), res);
  const result = read();
  return {
    status: result.status,
    body: result.body,
    raw: JSON.stringify(result.body),
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-open-md-path-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('open-md 路径校验 (#1305)', () => {
  it('含 NUL 字节的路径返回 400 且不泄露绝对路径', async () => {
    const bad = await openMarkdownPath('bad\u0000path.md');
    expect(bad.status).toBe(400);
    expect(bad.raw).not.toContain(root);
    expect(bad.raw).not.toContain(notesDir);
    expect((bad.body.error as { code?: string } | undefined)?.code).toBe(
      'bad_request'
    );
  });

  it('非 Markdown 后缀返回 400，不存在文件返回 404', async () => {
    const wrongExt = await openMarkdownPath(join(notesDir, 'plain.txt'));
    expect(wrongExt.status).toBe(400);
    const missing = await openMarkdownPath(join(notesDir, 'missing.md'));
    expect(missing.status).toBe(404);
  });
});
