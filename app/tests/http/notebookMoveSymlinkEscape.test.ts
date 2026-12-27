/**
 * Issue #1056: Markdown 笔记移动不得经父级符号链接逃出允许根目录
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks/x/move',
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

async function loadHandlers(): Promise<Handlers> {
  return import('../../src/infrastructure/http/handlers/notebook-handlers');
}

async function noteIdForPath(
  handlers: Handlers,
  filePath: string
): Promise<string> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  const notebooks = (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
  }>;
  return notebooks.find((n) => n.path === filePath)!.id;
}

describe('笔记移动符号链接逃逸防护 (#1056)', () => {
  it('父级符号链接指向根外时拒绝移动且不产生任何移动副作用', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-notes-symlink-move-'));
    const outside = mkdtempSync(join(tmpdir(), 'liri-notes-symlink-out-'));
    const notesDir = join(root, 'data', 'notebooks');
    const srcPath = join(notesDir, 'escape-src.md');
    const linkPath = join(notesDir, 'link');
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(srcPath, '# move escape', 'utf8');
    setUserDataDirOverride(root);
    notebookManager.setNotebookDir(notesDir);
    try {
      try {
        symlinkSync(
          outside,
          linkPath,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      } catch {
        return;
      }
      const handlers = await loadHandlers();
      const id = await noteIdForPath(handlers, srcPath);

      const parentLinkMove = createRes();
      await handlers.handleMoveNotebook(
        createReq({ folder: 'link/sub' }),
        parentLinkMove.res,
        id
      );
      expect(parentLinkMove.read().status).toBe(403);
      expect(existsSync(srcPath)).toBe(true);
      expect(existsSync(join(outside, 'sub'))).toBe(false);
      expect(existsSync(join(outside, 'sub', basename(srcPath)))).toBe(false);

      const targetLinkMove = createRes();
      await handlers.handleMoveNotebook(
        createReq({ folder: 'link' }),
        targetLinkMove.res,
        id
      );
      expect(targetLinkMove.read().status).toBe(403);
      expect(existsSync(srcPath)).toBe(true);
      expect(existsSync(join(outside, basename(srcPath)))).toBe(false);

      const validMove = createRes();
      await handlers.handleMoveNotebook(
        createReq({ folder: '工作/子' }),
        validMove.res,
        id
      );
      expect(validMove.read().status).toBe(200);
      const validTarget = join(notesDir, '工作', '子', basename(srcPath));
      expect(existsSync(validTarget)).toBe(true);
      expect(existsSync(srcPath)).toBe(false);
    } finally {
      try {
        rmSync(linkPath, { recursive: true, force: true });
      } catch {
        // @ignore-catch — 清理失败不覆盖断言错误
      }
      setUserDataDirOverride(null);
      notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
