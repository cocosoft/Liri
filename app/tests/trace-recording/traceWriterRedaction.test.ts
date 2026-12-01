// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * §8.10（2026-12-01）：trace 落盘前的**请求体**脱敏。
 *
 * 背景：拦截层只脱敏 headers / URL，模型输入与工具结果（请求体）原样落盘 ⇒
 * 实测 `trace_2026-11-27.jsonl` 残留 46 处预签名 URL 的 STS token。
 * 修复：`TraceWriter` 在写行前对整行复用 `redactSecretsFully`（与 MessageService 同一规则表）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TraceWriter } from '@openliri/infra/trace-recording';
import type { TraceRecord } from '@openliri/infra/trace-recording';

const dir = mkdtempSync(join(tmpdir(), 'trace-redaction-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('TraceWriter 请求体脱敏', () => {
  it('落入请求体的已知秘密形态被替换，其余字段保持可读', async () => {
    const secret = `AKIA${'Q2W3E4R5T6Y7U2KA'}`;
    const record = {
      id: 'req_redaction_test',
      timestamp: '2026-12-01T10:00:00.000Z',
      request: {
        method: 'POST',
        path: 'https://example.com/v1/chat',
        body: {
          messages: [
            { role: 'user', content: `url?X-Amz-Credential=${secret}` },
          ],
        },
      },
    } as unknown as TraceRecord;

    const writer = new TraceWriter(dir);
    await writer.write(record);

    const text = readFileSync(join(dir, 'trace_2026-12-01.jsonl'), 'utf-8');
    expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('req_redaction_test');
    expect(text).toContain('https://example.com/v1/chat');
  });
});
