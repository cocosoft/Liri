/**
 * Issue #1355: Markdown 摘要 preview 应剥离 frontmatter，且 preview 按码点截断
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

function createReq(url: string, jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: jsonBody === undefined ? 'GET' : 'POST',
    url,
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-preview-summary-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  writeFileSync(
    join(notesDir, 'frontmatter.md'),
    '---\ntitle: "我的标题"\nsource: "quick-note"\ntags: "工作"\n---\n\n真正的正文内容 😀 emoji',
    'utf8'
  );
  const mdEmoji = `${'a'.repeat(119)}😀`;
  writeFileSync(join(notesDir, 'emoji-md.md'), mdEmoji, 'utf8');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('列表摘要 preview frontmatter/码点截断 (#1355)', () => {
  it('Markdown 摘要不包含 frontmatter，边界 emoji 完整保留', async () => {
    const notebookEmoji = `${'b'.repeat(119)}😀`;
    const created = createRes();
    await handlers.handleCreateNotebook(
      createReq('/v1/notebooks', {
        title: 'notebook 边界',
        content: notebookEmoji,
      }),
      created.res
    );
    expect(created.read().status).toBe(200);

    const list = createRes();
    await handlers.handleListNotebooks(createReq('/v1/notebooks'), list.res);
    const summaries = (list.read().body.notebooks ?? []) as Array<{
      path?: string;
      title?: string;
      preview?: string;
    }>;

    const frontmatterSummary = summaries.find((item) =>
      item.path?.endsWith('frontmatter.md')
    );
    expect(frontmatterSummary?.preview).toBe('真正的正文内容 😀 emoji');
    expect(frontmatterSummary?.preview).not.toContain('title:');
    expect(frontmatterSummary?.preview).not.toContain('source:');
    expect(frontmatterSummary?.preview).not.toContain('tags:');

    const mdEmojiSummary = summaries.find((item) =>
      item.path?.endsWith('emoji-md.md')
    );
    expect(mdEmojiSummary?.preview).toBe(`${'a'.repeat(119)}😀`);
    expect(mdEmojiSummary?.preview).not.toContain('\uFFFD');

    const notebookSummary = summaries.find(
      (item) => item.title === 'notebook 边界'
    );
    expect(notebookSummary?.preview).toBe(notebookEmoji);
    expect(notebookSummary?.preview).not.toContain('\uFFFD');
  });
});
