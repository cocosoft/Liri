/**
 * parseMultipartBody 文件/文本类型判定与 Content-Type 解析回归（issue #2555）。
 */
import { describe, expect, it } from 'bun:test';
import { parseMultipartBody } from '../../src/infrastructure/http/handlers/handler-utils';

const boundary = '----test-boundary';

function buildMultipart(
  parts: Array<{
    headers: string[];
    data: Buffer | string;
  }>
): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(
      Buffer.from(`--${boundary}\r\n${part.headers.join('\r\n')}\r\n\r\n`)
    );
    chunks.push(
      Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8')
    );
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

const contentType = `multipart/form-data; boundary=${boundary}`;

describe('parseMultipartBody（issue #2555）', () => {
  it('无 Content-Type 的文件字段（带 filename）返回 Buffer', () => {
    const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff]);
    const body = buildMultipart([
      {
        headers: [
          'Content-Disposition: form-data; name="audio"; filename="a.webm"',
        ],
        data: audio,
      },
    ]);
    const parts = parseMultipartBody(body, contentType);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.name).toBe('audio');
    expect(parts[0]!.filename).toBe('a.webm');
    expect(Buffer.isBuffer(parts[0]!.data)).toBe(true);
    expect(Buffer.compare(parts[0]!.data as Buffer, audio)).toBe(0);
  });

  it('带 Content-Type: text/plain 的文本字段仍返回 string', () => {
    const body = buildMultipart([
      {
        headers: [
          'Content-Disposition: form-data; name="language"',
          'Content-Type: text/plain; charset=utf-8',
        ],
        data: 'zh-CN',
      },
    ]);
    const parts = parseMultipartBody(body, contentType);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.data).toBe('zh-CN');
  });

  it('无 Content-Type 的文本字段返回 string', () => {
    const body = buildMultipart([
      {
        headers: ['Content-Disposition: form-data; name="providerId"'],
        data: 'openai',
      },
    ]);
    const parts = parseMultipartBody(body, contentType);
    expect(parts[0]!.data).toBe('openai');
  });

  it('带参数 Content-Type 的文件字段保留完整值且不被截断', () => {
    const body = buildMultipart([
      {
        headers: [
          'Content-Disposition: form-data; name="audio"; filename="a.webm"',
          'Content-Type: audio/webm; codecs=opus',
        ],
        data: Buffer.from([1, 2, 3]),
      },
    ]);
    const parts = parseMultipartBody(body, contentType);
    expect(Buffer.isBuffer(parts[0]!.data)).toBe(true);
    expect(parts[0]!.contentType).toBe('audio/webm; codecs=opus');
  });
});
