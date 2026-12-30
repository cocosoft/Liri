/**
 * T0/T1/T2 静态边界门禁：默认 core 入口的静态 import 图不得包含 office/media 领域包。
 *
 * 允许：
 * - `import type` / `export type`（编译期擦除，不进入运行时依赖图）；
 * - 动态 `import('@openliri/tool-office')` / `import('@openliri/tool-media')`；
 * - MCP 桥接（`McpToolWrapper`）经动态/进程外协议访问。
 *
 * 禁止：任何运行时静态 import / 再导出命中 `@openliri/office`、`@openliri/tool-office`、
 * `@openliri/tool-media`（含子路径）。
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const APP_SRC = join(REPO_ROOT, 'app', 'src');

const FORBIDDEN_PACKAGES = [
  '@openliri/office',
  '@openliri/tool-office',
  '@openliri/tool-media',
] as const;

/** 默认 core 启动面的静态导入根（装配点 / 工厂 / 模块 facade）。 */
const CORE_STATIC_ROOTS = [
  'app/src/tools/index.ts',
  'app/src/tools/factories/builtinToolRegistry.ts',
  'app/src/tools/utils/ToolManagerUtils.ts',
  'app/src/tools/media/MediaModule.ts',
  'app/src/modules/doc/DocModule.ts',
  'app/src/modules/doc/docLifecyclePorts.ts',
  'app/src/bootstrap/pipeline/BootPipelineIntegrator.ts',
] as const;

interface StaticImportSite {
  file: string;
  specifier: string;
  line: number;
}

function isForbidden(specifier: string): boolean {
  return FORBIDDEN_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`)
  );
}

/** 去掉注释与字符串内容太复杂；这里按行解析足够覆盖本仓 ESM 写法。 */
function parseRuntimeStaticImports(source: string): Array<{
  specifier: string;
  line: number;
}> {
  const imports: Array<{ specifier: string; line: number }> = [];
  const lines = source.split(/\r?\n/u);
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!;
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    const commentStart = line.indexOf('/*');
    if (commentStart >= 0 && line.indexOf('*/', commentStart) < 0) {
      line = line.slice(0, commentStart);
      inBlockComment = true;
    }
    line = line.replace(/\/\/.*$/u, '').trim();
    if (!line.startsWith('import') && !line.startsWith('export')) continue;
    if (/^(?:import|export)\s+type\b/u.test(line)) continue;
    // 静态 import/export ... from 'x'；单行或跨行由后续行继续累积。
    let statement = line;
    while (
      !/from\s+['"][^'"]+['"]/u.test(statement) &&
      !/^import\s+['"][^'"]+['"]/u.test(statement) &&
      i + 1 < lines.length
    ) {
      const next = lines[i + 1]!.trim();
      if (!next || next.startsWith('//')) break;
      statement += ` ${next}`;
      i += 1;
    }
    const sideEffect = statement.match(/^import\s+['"]([^'"]+)['"]/u);
    if (sideEffect) {
      imports.push({ specifier: sideEffect[1]!, line: i + 1 });
      continue;
    }
    const fromMatch = statement.match(/from\s+['"]([^'"]+)['"]/u);
    if (fromMatch) {
      imports.push({ specifier: fromMatch[1]!, line: i + 1 });
    }
  }
  return imports;
}

function resolveRelativeImport(
  fromFile: string,
  specifier: string
): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier.replace(/\.js$/u, ''));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function collectCoreStaticGraph(): {
  visited: string[];
  violations: StaticImportSite[];
} {
  const visited = new Set<string>();
  const violations: StaticImportSite[] = [];
  const stack = CORE_STATIC_ROOTS.map((rel) => join(REPO_ROOT, rel));
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    for (const { specifier, line } of parseRuntimeStaticImports(source)) {
      if (isForbidden(specifier)) {
        violations.push({
          file: file.slice(REPO_ROOT.length + 1).replace(/\\/gu, '/'),
          specifier,
          line,
        });
        continue;
      }
      const resolved = resolveRelativeImport(file, specifier);
      if (resolved && resolved.startsWith(APP_SRC) && !visited.has(resolved)) {
        stack.push(resolved);
      }
    }
  }
  return { visited: [...visited], violations };
}

describe('office/media 静态边界（T0）', () => {
  it('默认 core 静态导入图不含 office / tool-office / tool-media 运行时静态依赖', () => {
    const { violations } = collectCoreStaticGraph();
    expect(violations).toEqual([]);
  });

  it('允许动态 import 与 import type（负向自证：规则不是一刀切字符串匹配）', () => {
    const sample = [
      "import type { Foo } from '@openliri/tool-office';",
      "const mod = await import('@openliri/tool-media');",
      "import { bar } from '@openliri/tool-agent';",
    ].join('\n');
    const parsed = parseRuntimeStaticImports(sample);
    expect(parsed.map((entry) => entry.specifier)).toEqual([
      '@openliri/tool-agent',
    ]);
  });

  it('tool-office 依赖闭包不把 mail/calendar 三方重依赖作为硬依赖', () => {
    const officePkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/office/package.json'), 'utf8')
    ) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const toolOfficePkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/tool-office/package.json'), 'utf8')
    ) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const heavyMailDeps = ['imapflow', 'nodemailer', 'ical.js'];
    for (const dep of heavyMailDeps) {
      expect(officePkg.dependencies?.[dep]).toBeUndefined();
      expect(toolOfficePkg.dependencies?.[dep]).toBeUndefined();
    }
    expect(officePkg.dependencies?.['@openliri/office']).toBeUndefined();
    // T1 拆包后 tool-office 依赖 office-doc 子包（兼容尚未拆分的旧树仍指向 office）
    const docPackageDep =
      toolOfficePkg.dependencies?.['@openliri/office-doc'] ??
      toolOfficePkg.dependencies?.['@openliri/office'];
    expect(docPackageDep).toBeDefined();
  });
});
