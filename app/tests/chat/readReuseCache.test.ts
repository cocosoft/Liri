// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R4（2026-12-08）：同文件未变更时的读取复用。
 *
 * 真机 `session_mxene16h360a2fef4b`：`RunLogger.ts` 读 4 次、`bunfig.toml` 3 次。
 * 复用必须**可证伪**：mtime+size 变化、分页读取、相对路径、上次结果已不在上下文
 * ⇒ 一律不复用（宁可多读一次，不给"伪未变"）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ReadReuseCache } from '../../src/chat/readReuseCache.js';

const dir = mkdtempSync(join(tmpdir(), 'read-reuse-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function readCall(
  id: string,
  filePath: string,
  extra: Record<string, unknown> = {}
) {
  return { id, name: 'file_read', input: { file_path: filePath, ...extra } };
}

describe('ReadReuseCache（R4）', () => {
  test('未变更且上次结果仍在上下文 ⇒ 复用（不执行工具）', () => {
    const file = join(dir, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n', 'utf8');

    const cache = new ReadReuseCache();
    cache.record(readCall('call_1', file), {});
    const hit = cache.tryReuse(readCall('call_2', file), [
      { role: 'tool', metadata: { toolCallId: 'call_1' } },
    ]);

    expect(hit).not.toBeNull();
    expect(hit!.result).toContain('内容未变');
    expect(hit!.metadata).toMatchObject({ reusedRead: true });
  });

  test('文件内容变化 ⇒ 不复用', () => {
    const file = join(dir, 'b.ts');
    writeFileSync(file, 'v1\n', 'utf8');
    const cache = new ReadReuseCache();
    cache.record(readCall('call_1', file), {});
    appendFileSync(file, 'v2\n', 'utf8');

    expect(
      cache.tryReuse(readCall('call_2', file), [
        { role: 'tool', metadata: { toolCallId: 'call_1' } },
      ])
    ).toBeNull();
  });

  test('上次读取结果已不在上下文（被压缩）⇒ 不复用', () => {
    const file = join(dir, 'c.ts');
    writeFileSync(file, 'x\n', 'utf8');
    const cache = new ReadReuseCache();
    cache.record(readCall('call_1', file), {});
    expect(cache.tryReuse(readCall('call_2', file), [])).toBeNull();
  });

  test('分页读取 / 相对路径 / 失败读取 ⇒ 不复用', () => {
    const file = join(dir, 'd.ts');
    writeFileSync(file, 'x\n', 'utf8');
    const cache = new ReadReuseCache();

    cache.record(readCall('call_1', file), {});
    expect(
      cache.tryReuse(readCall('call_2', file, { offset: 0, limit: 10 }), [
        { callId: 'call_1' },
      ])
    ).toBeNull();
    expect(
      cache.tryReuse(
        { id: 'call_3', name: 'file_read', input: { file_path: 'd.ts' } },
        [{ callId: 'call_1' }]
      )
    ).toBeNull();

    const failed = new ReadReuseCache();
    failed.record(readCall('call_4', file), { error: 'boom' });
    expect(
      failed.tryReuse(readCall('call_5', file), [{ callId: 'call_4' }])
    ).toBeNull();
  });
});
