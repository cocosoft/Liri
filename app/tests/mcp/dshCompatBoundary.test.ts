import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../..');
const dshCompatSrc = join(root, 'packages/dsh-compat/src');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('DSH compat layer boundary (P1-2)', () => {
  it('Liri dsh-compat stays host-side and does not implement DSH Cordis plugin lifecycle', () => {
    const files = walkTs(dshCompatSrc);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toMatch(/from ['"]@deepseek-ai\/cordis['"]/u);
      expect(source).not.toMatch(/@deepseek-ai\/cordis/u);
      expect(source).not.toMatch(/mcpManager\.register/u);
      expect(source).not.toMatch(/liri-dsh-plugin/u);
    }
  });

  it('openliri/liri-dsh-plugin owns the mcpManager.register lifecycle', () => {
    const pluginSrc = join(
      root,
      '..',
      'liri-dsh-plugin',
      'src',
      'index.ts'
    );
    let source: string | null = null;
    try {
      statSync(pluginSrc);
      source = readFileSync(pluginSrc, 'utf8');
    } catch {
      // sibling repo not checked out in some CI jobs; contract checked by plugin repo CI
    }
    if (source !== null) {
      expect(source).toContain('mcpManager.register');
      expect(source).toContain("inject = ['mcpManager']");
    }
  });
});
