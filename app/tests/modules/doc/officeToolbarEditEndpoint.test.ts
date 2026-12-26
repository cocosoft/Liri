/**
 * POST /v1/doc/edit（预览工具栏直连编辑）契约测试
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { createNativeDocx } from '@openliri/tool-office';
import { handleDocEdit } from '../../../src/modules/doc/api/officeHandlers';

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
  return {
    method: 'POST',
    url: '/v1/doc/edit',
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of handlers['data'] ?? []) {
            handler(Buffer.from(payload));
          }
          for (const handler of handlers['end'] ?? []) handler();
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
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

describe('POST /v1/doc/edit 工具栏直连编辑', () => {
  let dir = '';
  let outputDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-toolbar-edit-'));
    outputDir = join(dir, 'output');
    mkdirSync(outputDir, { recursive: true });
    setUserDataDirOverride(dir);
  });

  afterEach(() => {
    setUserDataDirOverride(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('覆盖当前文件执行 find_replace 并返回成功摘要', async () => {
    const source = createNativeDocx(
      '工具栏文档',
      '原始正文内容',
      outputDir
    ).filePath;
    const { res, read } = createRes();
    await handleDocEdit(
      createReq({
        target: source,
        op: 'find_replace',
        props: { find: '原始正文内容', replace: '工具栏已替换' },
      }),
      res
    );
    const result = read();
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.filePath).toBe(source);
    expect(String(result.body.output)).toContain('已覆盖原文件执行');

    const xml = ZipArchive.open(readFileSync(source)).readText(
      'word/document.xml'
    );
    expect(xml).toContain('工具栏已替换');
    expect(xml).not.toContain('原始正文内容');
  });

  it('缺少 target 返回 400', async () => {
    const { res, read } = createRes();
    await handleDocEdit(createReq({ op: 'find_replace' }), res);
    const result = read();
    expect(result.status).toBe(400);
    const error = result.body.error as { code?: string } | undefined;
    expect(error?.code ?? result.body.code).toBe('invalid_argument');
  });
});
