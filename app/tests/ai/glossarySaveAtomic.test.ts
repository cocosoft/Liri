/**
 * GlossaryManager.save 原子写回归（issue #2543）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir: string | null = null;

afterEach(() => {
  GlossaryManager.getInstance().clear();
  if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = originalDataDir;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('GlossaryManager.save 原子写（issue #2543）', () => {
  it('写入失败时保留旧文件且不残留临时文件', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'glossary-atomic-'));
    process.env.LIRI_DATA_DIR = tempDir;
    const manager = GlossaryManager.getInstance();
    manager.clear();
    manager.addEntry({
      sourceLang: 'zh',
      targetLang: 'en',
      sourceTerm: '你好',
      targetTerm: 'hello',
    });
    await manager.save();

    const glossaryDir = join(tempDir, 'glossary');
    const filePath = join(glossaryDir, 'glossary.json');
    const initial = readFileSync(filePath, 'utf-8');

    const originalWriteFile = fsPromises.writeFile;
    let injected = false;
    (
      fsPromises as unknown as { writeFile: typeof fsPromises.writeFile }
    ).writeFile = (async (...args: Parameters<typeof fsPromises.writeFile>) => {
      const target = args[0];
      if (typeof target === 'string' && target.startsWith(filePath)) {
        injected = true;
        await originalWriteFile(target, 'PARTIAL', 'utf-8');
        throw new Error('disk full');
      }
      return originalWriteFile(...args);
    }) as typeof fsPromises.writeFile;
    try {
      await expect(manager.save()).rejects.toThrow(/disk full/);
    } finally {
      (
        fsPromises as unknown as { writeFile: typeof fsPromises.writeFile }
      ).writeFile = originalWriteFile;
    }

    expect(injected).toBe(true);
    expect(readFileSync(filePath, 'utf-8')).toBe(initial);
    expect(readdirSync(glossaryDir).some((f) => f.endsWith('.tmp'))).toBe(
      false
    );
  });
});
