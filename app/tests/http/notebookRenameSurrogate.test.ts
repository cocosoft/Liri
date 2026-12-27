/**
 * Issue #1328: 重命名标题按 Unicode 码点截断，不得劈开代理对
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
    url: '/v1/notebooks/x/rename',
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-rename-surrogate-'));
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

describe('Markdown 重命名标题代理对截断 (#1328)', () => {
  it('80 码点边界 emoji 不被劈开，文件名/标题不含替换符', async () => {
    const srcPath = join(notesDir, 'orig.md');
    writeFileSync(srcPath, '# orig', 'utf8');
    const opened = createRes();
    await handlers.handleOpenMarkdown(createReq({ path: srcPath }), opened.res);
    const id = (opened.read().body.notebook as { id: string }).id;

    const firstTitle = `${'a'.repeat(79)}😀`;
    const first = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: firstTitle }),
      first.res,
      id
    );
    expect(first.read().status).toBe(200);
    const firstNotebook = first.read().body.notebook as {
      id: string;
      title: string;
    };
    expect(firstNotebook.title).toBe(firstTitle);
    expect(existsSync(join(notesDir, `${firstTitle}.md`))).toBe(true);
    expect(readdirSync(notesDir).some((name) => name.includes('\uFFFD'))).toBe(
      false
    );

    const secondTitle = `${'b'.repeat(80)}😀`;
    const expectedSecond = 'b'.repeat(80);
    const second = createRes();
    await handlers.handleRenameNotebook(
      createReq({ title: secondTitle }),
      second.res,
      firstNotebook.id
    );
    expect(second.read().status).toBe(200);
    const secondNotebook = second.read().body.notebook as {
      title: string;
    };
    expect(secondNotebook.title).toBe(expectedSecond);
    expect(existsSync(join(notesDir, `${expectedSecond}.md`))).toBe(true);
    expect(readdirSync(notesDir).some((name) => name.includes('\uFFFD'))).toBe(
      false
    );
  });
});
