/**
 * #1995：chunkDirectory 多段后缀（.min.js/.min.css）忽略规则。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chunkDirectory } from '@openliri/knowledge/semantic/chunker';

describe('#1995 chunkDirectory 多段后缀忽略', () => {
  it('.min.js/.min.css 被跳过，普通 js/css 正常分块', async () => {
    const dir = mkdtempSync(
      join(tmpdir(), `chunk-${randomUUID().slice(0, 6)}-`)
    );
    try {
      writeFileSync(join(dir, 'app.min.js'), 'const a = 1;\n', 'utf8');
      writeFileSync(join(dir, 'style.min.css'), 'body{color:red}\n', 'utf8');
      writeFileSync(join(dir, 'main.js'), 'const ok = 1;\n', 'utf8');
      writeFileSync(join(dir, 'main.css'), 'body{margin:0}\n', 'utf8');
      const chunks = await chunkDirectory(dir, { useAutoChunk: false });
      const paths = new Set(chunks.map((c) => c.path));
      expect(paths.has('app.min.js')).toBe(false);
      expect(paths.has('style.min.css')).toBe(false);
      expect(paths.has('main.js')).toBe(true);
      expect(paths.has('main.css')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
