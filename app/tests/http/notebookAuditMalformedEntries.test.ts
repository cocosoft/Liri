/**
 * Issue #1659: 审计接口应跳过合法 JSON 的非对象损坏行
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
let handlers: Handlers;

function createReq(): http.IncomingMessage {
  return {
    method: 'GET',
    url: '/v1/notebooks/audit?limit=50',
    headers: {},
    on: () => {},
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
  root = mkdtempSync(join(tmpdir(), 'liri-notes-audit-malformed-'));
  setUserDataDirOverride(root);
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, 'notebooks'), { recursive: true });
  notebookManager.setNotebookDir(join(dataDir, 'notebooks'));
  const lines = [
    JSON.stringify({
      timestamp: 1,
      action: 'create',
      target: { id: 'note-1', title: 'valid' },
      result: 'success',
    }),
    ...Array.from({ length: 50 }, (_, index) => {
      const variants = ['null', '42', '"str"', '[]', 'true'];
      return variants[index % variants.length];
    }),
  ];
  writeFileSync(
    join(dataDir, 'notes-audit.log'),
    `${lines.join('\n')}\n`,
    'utf8'
  );
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('笔记审计损坏行过滤 (#1659)', () => {
  it('跳过非对象合法 JSON 行并返回较早的有效审计条目', async () => {
    const r = createRes();
    await handlers.handleListNoteAudit(
      createReq(),
      r.res,
      '/v1/notebooks/audit?limit=50'
    );
    const result = r.read();
    expect(result.status).toBe(200);
    const entries = (result.body.entries ?? []) as Array<{
      action?: string;
    }>;
    expect(entries).toHaveLength(1);
    expect(entries[0].action).toBe('create');
  });
});
