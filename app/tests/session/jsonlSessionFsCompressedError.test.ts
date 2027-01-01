/**
 * Issue #2867：readMaybeCompressedBuffer 缺 plain 与 .gz 时以 ENOENT rejection 返回，
 * 不产生未捕获流 error；正常 plain/.gz 仍可读取。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readMaybeCompressedBuffer } from '@openliri/service/session/kernel/jsonlSessionFs';

const dir = await fs.mkdtemp(join(tmpdir(), 'liri-jsonl-fs-'));
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('readMaybeCompressedBuffer 错误隔离（Issue #2867）', () => {
  test('plain 与 .gz 均缺失 ⇒ reject ENOENT，无未捕获 error', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const missing = join(dir, 'missing-events.jsonl');
      let caught: (NodeJS.ErrnoException & Error) | null = null;
      try {
        await readMaybeCompressedBuffer(fs as never, missing);
      } catch (err) {
        caught = err as NodeJS.ErrnoException & Error;
      }
      expect(caught).not.toBeNull();
      expect(caught?.code).toBe('ENOENT');
      await new Promise((r) => setTimeout(r, 20));
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  test('plain 文件直接读取；仅存在 .gz 时解压读取', async () => {
    const plain = join(dir, 'plain.jsonl');
    await fs.writeFile(plain, 'plain-data', 'utf8');
    expect(
      (await readMaybeCompressedBuffer(fs as never, plain)).toString('utf8')
    ).toBe('plain-data');

    const gzBase = join(dir, 'gz-only.jsonl');
    await fs.writeFile(`${gzBase}.gz`, gzipSync(Buffer.from('gz-data')));
    expect(
      (await readMaybeCompressedBuffer(fs as never, gzBase)).toString('utf8')
    ).toBe('gz-data');
  });
});
