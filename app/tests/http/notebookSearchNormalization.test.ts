/**
 * Issue #1316: 列表/详情与 NoteSearch 的 source/scope/tags 归一化应一致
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
import { notebookManager, searchNotesInStore } from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;

function createReq(): http.IncomingMessage {
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'GET',
    url: '/v1/notebooks',
    headers: {},
    on: (event: string, cb: (arg?: unknown) => void) => {
      (listeners[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-search-normalize-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  writeFileSync(
    join(notesDir, 'legacy.ipynb'),
    JSON.stringify({
      cells: [
        {
          cell_type: 'markdown',
          metadata: {},
          source: ['legacy needle body'],
        },
      ],
      metadata: {
        liriNote: true,
        liriSource: 'bogus-source',
        liriScope: 'weird-scope',
        liriTags: [' 工作 ', '', 'dup', 'dup'],
      },
      nbformat: 4,
      nbformat_minor: 5,
    }),
    'utf8'
  );
  writeFileSync(
    join(notesDir, 'md.md'),
    '---\nsource: bogus-md\nscope: weird\ntags: ["#foo", " 工作 ", "", "工作"]\n---\n\nmd needle body',
    'utf8'
  );
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('NoteSearch 来源/标签归一化一致性 (#1316)', () => {
  it('非法 source/scope 与未归一化 tags 在列表和搜索中保持一致', async () => {
    const listRes = createRes();
    await handlers.handleListNotebooks(createReq(), listRes.res);
    const summaries = (listRes.read().body.notebooks ?? []) as Array<{
      path?: string;
      source?: string;
      scope?: string;
      tags?: string[];
    }>;
    const hits = searchNotesInStore('needle', 20);

    const summaryOf = (fileName: string) =>
      summaries.find((summary) => summary.path?.endsWith(fileName));
    const hitOf = (fileName: string) =>
      hits.find((hit) => hit.path?.endsWith(fileName));

    for (const fileName of ['legacy.ipynb', 'md.md']) {
      const summary = summaryOf(fileName);
      const hit = hitOf(fileName);
      expect(summary).toBeDefined();
      expect(hit).toBeDefined();
      expect(hit?.source).toBe(summary?.source);
      expect(hit?.scope).toBe(summary?.scope);
      expect(hit?.tags ?? []).toEqual(summary?.tags ?? []);
    }

    const legacySummary = summaryOf('legacy.ipynb');
    expect(legacySummary?.source).toBe('manual');
    expect(legacySummary?.scope).toBe('user');
    expect(legacySummary?.tags).toEqual(['工作', 'dup']);

    const mdSummary = summaryOf('md.md');
    expect(mdSummary?.source).toBe('manual');
    expect(mdSummary?.scope).toBe('user');
    expect(mdSummary?.tags).toEqual(['#foo', '工作']);
  });
});
