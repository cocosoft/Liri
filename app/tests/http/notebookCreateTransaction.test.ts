/**
 * Issue #1277: 创建笔记保存失败必须回滚内存中的幽灵条目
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
    url: '/v1/notebooks',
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

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-create-tx-'));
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

describe('创建笔记保存失败回滚 (#1277)', () => {
  it('saveNotebook 失败时返回 500 且不遗留幽灵笔记，恢复正常创建', async () => {
    const originalSave = notebookManager.saveNotebook;
    notebookManager.saveNotebook = (() => {
      throw new Error('disk full');
    }) as typeof notebookManager.saveNotebook;
    try {
      const failed = createRes();
      await handlers.handleCreateNotebook(
        createReq({ title: '幽灵笔记', content: 'x' }),
        failed.res
      );
      expect(failed.read().status).toBe(500);
    } finally {
      notebookManager.saveNotebook = originalSave;
    }

    const listAfterFail = createRes();
    await handlers.handleListNotebooks(createReq({}), listAfterFail.res);
    const summaries = (listAfterFail.read().body.notebooks ?? []) as Array<{
      title: string;
    }>;
    expect(summaries.some((n) => n.title === '幽灵笔记')).toBe(false);
    expect(notebookManager.getNotebooks()).toHaveLength(0);

    const ok = createRes();
    await handlers.handleCreateNotebook(
      createReq({ title: '正常笔记', content: 'x' }),
      ok.res
    );
    expect(ok.read().status).toBe(200);
    const listOk = createRes();
    await handlers.handleListNotebooks(createReq({}), listOk.res);
    const okSummaries = (listOk.read().body.notebooks ?? []) as Array<{
      title: string;
    }>;
    expect(okSummaries.some((n) => n.title === '正常笔记')).toBe(true);
  });
});
