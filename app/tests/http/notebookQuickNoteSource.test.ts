/**
 * Issue #1278: NoteSearch 速记来源应与列表/详情口径一致为 quick-note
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
import {
  notebookManager,
  searchNoteKnowledgeBucket,
  searchNotesInStore,
} from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let quickNotesDir: string;
let notesDir: string;
let handlers: Handlers;

function createReq(jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'GET',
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-quick-source-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  quickNotesDir = join(root, 'knowledge', 'quick-notes');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(quickNotesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  writeFileSync(
    join(quickNotesDir, 'quick-plain.md'),
    'quick needle unique body',
    'utf8'
  );
  writeFileSync(join(notesDir, 'plain.md'), 'plain needle unique body', 'utf8');
  writeFileSync(
    join(notesDir, 'sourced.md'),
    '---\nsource: "chat-save"\n---\n\nsourced needle unique body',
    'utf8'
  );
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('搜索速记来源一致性 (#1278)', () => {
  it('无 frontmatter 速记在列表/搜索/知识桶均为 quick-note，普通笔记来源保持', async () => {
    const listRes = createRes();
    await handlers.handleListNotebooks(createReq({}), listRes.res);
    const summaries = (listRes.read().body.notebooks ?? []) as Array<{
      path?: string;
      source?: string;
    }>;
    const sourceOf = (path: string) =>
      summaries.find((n) => n.path === path)?.source;
    expect(sourceOf(join(quickNotesDir, 'quick-plain.md'))).toBe('quick-note');
    expect(sourceOf(join(notesDir, 'plain.md'))).toBe('manual');
    expect(sourceOf(join(notesDir, 'sourced.md'))).toBe('chat-save');

    const hits = searchNotesInStore('needle', 20);
    const hitSource = (path: string) =>
      hits.find((h) => h.path === path)?.source;
    expect(hitSource(join(quickNotesDir, 'quick-plain.md'))).toBe('quick-note');
    expect(hitSource(join(notesDir, 'plain.md'))).toBe('manual');
    expect(hitSource(join(notesDir, 'sourced.md'))).toBe('chat-save');

    const bucket = searchNoteKnowledgeBucket('unique body', [], 20);
    const quickEntry = bucket.find((entry) =>
      entry.docPath.endsWith('quick-plain.md')
    );
    expect(quickEntry).toBeDefined();
    expect(quickEntry?.kind).toBe('markdown');
  });
});
