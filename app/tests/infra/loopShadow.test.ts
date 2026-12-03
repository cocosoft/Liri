/**
 * Loop Shadow 台账（P3-3，2026-12-03）
 *
 * 锁定：开关只认显式 observe/true（默认关）、路径可覆盖、记录字段可解析。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  getLoopShadowMode,
  isLoopShadowObserve,
  readLoopShadow,
  recordLoopShadow,
  resolveLoopShadowPath,
} from '@openliri/infra/system/loopShadow';

const ENV_KEY = 'LOOP_SHADOW';
const FILE_KEY = 'LOOP_SHADOW_FILE';
const prevMode = process.env[ENV_KEY];
const prevFile = process.env[FILE_KEY];
const dir = mkdtempSync(join(tmpdir(), 'loop-shadow-'));

afterAll(() => {
  if (prevMode === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = prevMode;
  if (prevFile === undefined) delete process.env[FILE_KEY];
  else process.env[FILE_KEY] = prevFile;
  rmSync(dir, { recursive: true, force: true });
});

describe('Loop Shadow 开关', () => {
  it('缺省 / 非 observe ⇒ off；observe / true（大小写不敏感）⇒ observe', () => {
    delete process.env[ENV_KEY];
    expect(getLoopShadowMode()).toBe('off');
    expect(isLoopShadowObserve()).toBe(false);

    process.env[ENV_KEY] = '1';
    expect(getLoopShadowMode()).toBe('off');

    process.env[ENV_KEY] = 'OBSERVE';
    expect(getLoopShadowMode()).toBe('observe');

    process.env[ENV_KEY] = ' true ';
    expect(isLoopShadowObserve()).toBe(true);
  });

  it('LOOP_SHADOW_FILE 覆盖台账路径', () => {
    const file = join(dir, 'custom.jsonl');
    process.env[FILE_KEY] = file;
    expect(resolveLoopShadowPath()).toBe(file);
    delete process.env[FILE_KEY];
    expect(resolveLoopShadowPath()).not.toBe(file);
  });
});

describe('recordLoopShadow', () => {
  it('追加 JSONL（字段可解析，含 sessionId / detail）', async () => {
    const file = join(dir, 'shadow.jsonl');
    await recordLoopShadow(
      {
        at: 1,
        loopType: 'cron',
        loopKey: 'job-1',
        sessionId: 'sess-1',
        triggerKind: 'schedule',
        detail: { name: '巡检', model: null },
      },
      { file, now: 123 }
    );

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0]!);
    expect(row).toMatchObject({
      at: 123,
      loopType: 'cron',
      loopKey: 'job-1',
      sessionId: 'sess-1',
      triggerKind: 'schedule',
      detail: { name: '巡检', model: null },
    });
  });

  it('readLoopShadow：返回最近 N 条；文件不存在 ⇒ 空数组', async () => {
    const file = join(dir, 'read.jsonl');
    for (const key of ['a', 'b', 'c']) {
      await recordLoopShadow(
        { at: 1, loopType: 'cron', loopKey: key, triggerKind: 'schedule' },
        { file }
      );
    }
    const rows = await readLoopShadow({ file, limit: 2 });
    expect(rows.map((row) => row.loopKey)).toEqual(['b', 'c']);
    expect(await readLoopShadow({ file: join(dir, 'missing.jsonl') })).toEqual(
      []
    );
  });
});
