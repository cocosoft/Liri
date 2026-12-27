/**
 * 文档 handlers 路径错误映射：rename / delete / upload 路径越界返回 400 + 可读「非法路径」
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  handleDocDelete,
  handleDocRename,
  handleDocUpload,
} from '../../src/modules/doc/api/officeHandlers';

let home: string;
let prevHome: string | null;

beforeEach(() => {
  prevHome = getUserDataDirOverride();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-doc-handler-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(prevHome);
  fs.rmSync(home, { recursive: true, force: true });
});

function makeReq(
  url: string,
  options: { body?: string | Buffer; headers?: Record<string, string> } = {}
): unknown {
  const req = new EventEmitter() as EventEmitter & {
    url: string;
    headers: Record<string, string>;
  };
  req.url = url;
  req.headers = { host: '127.0.0.1', ...(options.headers ?? {}) };
  queueMicrotask(() => {
    if (options.body !== undefined) {
      req.emit(
        'data',
        Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)
      );
    }
    req.emit('end');
  });
  return req;
}

async function callHandler(
  handler: (req: never, res: never) => Promise<void>,
  req: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let payload = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string | Buffer) {
      payload = chunk ? chunk.toString() : '';
    },
  };
  await handler(req as never, res as never);
  return {
    status,
    body: payload ? (JSON.parse(payload) as Record<string, unknown>) : {},
  };
}

describe('文档 handlers 路径错误映射', () => {
  it('rename 路径越界 ⇒ 400 非法路径', async () => {
    const out = await callHandler(
      handleDocRename,
      makeReq('/v1/doc/rename', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'a.docx', newName: '../evil.docx' }),
      })
    );
    expect(out.status).toBe(400);
    expect(out.body.message).toBe('非法路径');
  });

  it('delete 路径越界 ⇒ 400 非法路径', async () => {
    const out = await callHandler(
      handleDocDelete,
      makeReq(`/v1/doc/delete?file=${encodeURIComponent('../evil.docx')}`)
    );
    expect(out.status).toBe(400);
    expect(out.body.message).toBe('非法路径');
  });

  it('upload 路径越界 ⇒ 400 非法路径', async () => {
    const boundary = '----office-test-boundary';
    const raw = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="../evil.docx"',
      'Content-Type: application/octet-stream',
      '',
      'hello',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const out = await callHandler(
      handleDocUpload,
      makeReq('/v1/doc/upload', {
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: raw,
      })
    );
    expect(out.status).toBe(400);
    expect(out.body.message).toBe('非法路径');
  });
});
