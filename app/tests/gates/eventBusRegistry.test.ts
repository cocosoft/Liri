/**
 * #2967 事件总线/桥接登记门禁：
 * 生产源码中导出的 `*EventBus*` / `*EventBridges*` 符号必须在
 * `.trae/architecture/event-bus-registry.json` 登记 owner/职责/清理方式。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { resolveSourceRootPaths } from '../../../scripts/lib/sourceRoots';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const REGISTRY_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'event-bus-registry.json'
);
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'vendor',
  'third_party',
  '__tests__',
  'tests',
]);

interface RegistrySymbol {
  name: string;
  file: string;
  kind: string;
  owner: string;
  role: string;
  scope: string;
  lifecycle: string;
  cleanup: string;
  allowMultiple: boolean;
  from?: string;
  to?: string;
}

function collectDeclarations(): Array<{ name: string; file: string }> {
  const roots = [
    ...resolveSourceRootPaths(REPO_ROOT),
    join(REPO_ROOT, 'client', 'src'),
  ].filter((p) => existsSync(p));
  const out: Array<{ name: string; file: string }> = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
        continue;
      }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (/\.(test|spec)\.[tj]sx?$/.test(entry.name)) continue;
      const rel = relative(REPO_ROOT, abs).replace(/\\/g, '/');
      if (!/(^|\/)(app\/src|client\/src|packages\/[^/]+\/src)\//.test(rel))
        continue;
      const text = readFileSync(abs, 'utf-8');
      for (const match of text.matchAll(
        /^\s*export\s+(?:async\s+)?(?:class|const|let|function)\s+([A-Za-z0-9_]+)/gm
      )) {
        const name = match[1]!;
        if (/eventbus|eventbridges/i.test(name)) out.push({ name, file: rel });
      }
    }
  }
  return out;
}

function findUnregistered(
  declarations: ReadonlyArray<{ name: string; file: string }>,
  registry: ReadonlyArray<RegistrySymbol>
): string[] {
  const allowed = new Set(registry.map((s) => `${s.name}@${s.file}`));
  return declarations
    .filter((d) => !allowed.has(`${d.name}@${d.file}`))
    .map((d) => `${d.name}@${d.file}`);
}

function loadRegistry(): {
  owner: string;
  reviewBy: string;
  symbols: RegistrySymbol[];
} {
  const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    symbols?: unknown;
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const symbols = Array.isArray(raw.symbols)
    ? (raw.symbols as RegistrySymbol[])
    : [];
  expect(symbols.length).toBeGreaterThan(0);
  return {
    owner: raw.owner ?? '',
    reviewBy: raw.reviewBy ?? '',
    symbols,
  };
}

describe('事件总线/桥接边界登记（#2967）', () => {
  it('真实仓库：所有导出的事件总线/桥接符号均已登记，无未登记第二事件源', () => {
    const registry = loadRegistry();
    for (const s of registry.symbols) {
      expect(s.name.trim().length, `${s.name} 缺 name`).toBeGreaterThan(0);
      expect(s.owner.trim().length, `${s.name} 缺 owner`).toBeGreaterThan(0);
      expect(s.role.trim().length, `${s.name} 缺 role`).toBeGreaterThan(0);
      expect(
        s.cleanup.trim().length,
        `${s.name} 缺 cleanup/生命周期说明`
      ).toBeGreaterThan(0);
      expect(
        existsSync(join(REPO_ROOT, s.file)),
        `${s.name} 文件不存在：${s.file}`
      ).toBe(true);
      if (s.kind === 'bridge') {
        expect(s.from?.trim().length ?? 0, `${s.name} 缺 from`).toBeGreaterThan(
          0
        );
        expect(s.to?.trim().length ?? 0, `${s.name} 缺 to`).toBeGreaterThan(0);
      }
    }
    const declarations = collectDeclarations();
    expect(declarations.length).toBeGreaterThanOrEqual(10);
    const unregistered = findUnregistered(declarations, registry.symbols);
    expect(unregistered).toEqual([]);
  });

  it('门禁负向自证：新增未登记事件总线符号必报', () => {
    const registry = loadRegistry();
    const violations = findUnregistered(
      [
        { name: 'NewGlobalEventBus', file: 'packages/x/src/new.ts' },
        ...collectDeclarations(),
      ],
      registry.symbols
    );
    expect(violations).toContain('NewGlobalEventBus@packages/x/src/new.ts');
  });
});
