/**
 * #2945 OBS-1/OBS-2/OBS-5：指标生产者、对外健康端点与运行时健康阈值必须有登记。
 * 新文件/新端点未登记时门禁失败；阈值常量必须在 defaults.ts 导出并被使用方引用。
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
  'observability-sources-registry.json'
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
const METRIC_CREATE_RE = /create(?:Counter|Gauge|Histogram|Summary)\(/;
const HEALTH_ROUTE_RE = /['"`](\/health|\/v1\/[^'"`\n]*health[^'"`\n]*)['"`]/g;

interface MetricProducerEntry {
  owner?: string;
  purpose?: string;
  category?: string;
  runtime?: boolean;
  exposure?: string;
  unifiedRegistry?: string;
}

interface HealthSourceEntry {
  owner?: string;
  routeFile?: string;
  category?: string;
  factSource?: string;
}

interface ThresholdEntry {
  owner?: string;
  file?: string;
  usedBy?: string[];
  description?: string;
}

interface Registry {
  version?: number;
  owner?: string;
  reviewBy?: string;
  metricProducers?: Record<string, MetricProducerEntry>;
  healthSources?: Record<string, HealthSourceEntry>;
  thresholds?: Record<string, ThresholdEntry>;
}

interface TextFile {
  file: string;
  text: string;
}

interface ThresholdIo {
  exists(relPath: string): boolean;
  read(relPath: string): string;
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(abs, out);
      continue;
    }
    if (
      !/\.(ts|tsx)$/.test(entry.name) ||
      entry.name.endsWith('.d.ts') ||
      /\.(test|spec)\./.test(entry.name)
    ) {
      continue;
    }
    out.push(abs);
  }
  return out;
}

function toRel(abs: string): string {
  return relative(REPO_ROOT, abs).replace(/\\/g, '/');
}

function collectMetricProducerFiles(): string[] {
  const roots = resolveSourceRootPaths(REPO_ROOT).filter((root) =>
    existsSync(root)
  );
  return roots
    .flatMap((root) => walk(root))
    .filter((file) =>
      METRIC_CREATE_RE.test(stripComments(readFileSync(file, 'utf-8')))
    )
    .map(toRel)
    .sort();
}

function findUnregisteredMetricProducers(
  files: readonly TextFile[],
  registry: Readonly<Record<string, MetricProducerEntry>>
): string[] {
  return files
    .filter(({ text }) => METRIC_CREATE_RE.test(stripComments(text)))
    .map(({ file }) => file)
    .filter((file) => !registry[file])
    .sort();
}

function extractHealthRoutes(text: string): string[] {
  const routes = new Set<string>();
  for (const match of stripComments(text).matchAll(HEALTH_ROUTE_RE)) {
    routes.add(match[1]);
  }
  return [...routes].sort();
}

function collectHealthRoutes(): string[] {
  const roots = [
    join(REPO_ROOT, 'app/src/infrastructure/http/handlers/routes'),
    join(REPO_ROOT, 'app/src/infrastructure/http/a2a'),
  ].filter((root) => existsSync(root));
  const routes = new Set<string>();
  for (const file of roots.flatMap((root) => walk(root))) {
    for (const route of extractHealthRoutes(readFileSync(file, 'utf-8'))) {
      routes.add(route);
    }
  }
  return [...routes].sort();
}

function findUnregisteredHealthRoutes(
  entries: readonly { route: string; file: string }[],
  registry: Readonly<Record<string, HealthSourceEntry>>
): string[] {
  return entries
    .map((entry) => entry.route)
    .filter((route) => !registry[route])
    .sort();
}

function findThresholdProblems(
  name: string,
  entry: ThresholdEntry,
  io: ThresholdIo
): string[] {
  const problems: string[] = [];
  if (!entry.owner?.trim()) problems.push(`${name}: 缺 owner`);
  if (!entry.description?.trim()) problems.push(`${name}: 缺 description`);
  const file = entry.file?.trim();
  if (!file) {
    problems.push(`${name}: 缺 file`);
  } else if (!io.exists(file)) {
    problems.push(`${name}: 定义文件不存在 ${file}`);
  } else if (!stripComments(io.read(file)).includes(`export const ${name}`)) {
    problems.push(`${name}: 未在 ${file} 导出`);
  }
  const usedBy = entry.usedBy ?? [];
  if (usedBy.length === 0) problems.push(`${name}: 缺 usedBy`);
  for (const consumer of usedBy) {
    if (!io.exists(consumer)) {
      problems.push(`${name}: 使用方不存在 ${consumer}`);
    } else if (!stripComments(io.read(consumer)).includes(name)) {
      problems.push(`${name}: 使用方未引用 ${consumer}`);
    }
  }
  return problems;
}

describe('观测源登记与阈值单源（#2945）', () => {
  it('真实仓库：指标生产者、健康端点与阈值均已登记且引用有效', () => {
    const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as Registry;
    expect(raw.version).toBe(1);
    expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
    expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const metricProducers = raw.metricProducers ?? {};
    const foundMetricFiles = collectMetricProducerFiles();
    expect(foundMetricFiles.length).toBeGreaterThanOrEqual(10);
    expect(Object.keys(metricProducers).sort()).toEqual(foundMetricFiles);
    for (const [file, entry] of Object.entries(metricProducers)) {
      expect(existsSync(join(REPO_ROOT, file)), `${file} 不存在`).toBe(true);
      for (const field of [
        'owner',
        'purpose',
        'category',
        'exposure',
        'unifiedRegistry',
      ] as const) {
        expect(
          entry[field]?.trim().length ?? 0,
          `${file} 缺 ${field}`
        ).toBeGreaterThan(0);
      }
      expect(typeof entry.runtime, `${file} runtime 必须为布尔值`).toBe(
        'boolean'
      );
    }

    const healthSources = raw.healthSources ?? {};
    const foundHealthRoutes = collectHealthRoutes();
    expect(foundHealthRoutes.length).toBeGreaterThanOrEqual(8);
    expect(Object.keys(healthSources).sort()).toEqual(foundHealthRoutes);
    for (const [route, entry] of Object.entries(healthSources)) {
      expect(route.startsWith('/'), `${route} 必须是以 / 开头的路径`).toBe(
        true
      );
      for (const field of [
        'owner',
        'routeFile',
        'category',
        'factSource',
      ] as const) {
        expect(
          entry[field]?.trim().length ?? 0,
          `${route} 缺 ${field}`
        ).toBeGreaterThan(0);
      }
      const routeFile = entry.routeFile ?? '';
      expect(
        existsSync(join(REPO_ROOT, routeFile)),
        `${routeFile} 不存在`
      ).toBe(true);
      expect(
        readFileSync(join(REPO_ROOT, routeFile), 'utf-8').includes(route),
        `${route} 未在 ${routeFile} 出现`
      ).toBe(true);
    }

    const thresholds = raw.thresholds ?? {};
    expect(Object.keys(thresholds).length).toBeGreaterThanOrEqual(8);
    const io: ThresholdIo = {
      exists: (relPath) => existsSync(join(REPO_ROOT, relPath)),
      read: (relPath) => readFileSync(join(REPO_ROOT, relPath), 'utf-8'),
    };
    for (const [name, entry] of Object.entries(thresholds)) {
      expect(findThresholdProblems(name, entry, io)).toEqual([]);
    }
  });

  it('门禁负向自证：新增未登记生产者/健康端点/阈值必报', () => {
    const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as Registry;
    const metricViolations = findUnregisteredMetricProducers(
      [
        {
          file: 'packages/x/src/NewMetrics.ts',
          text: "svc.createCounter({ name: 'x' });",
        },
      ],
      raw.metricProducers ?? {}
    );
    expect(metricViolations).toEqual(['packages/x/src/NewMetrics.ts']);

    const routeEntries = extractHealthRoutes(
      "if (url === '/v1/new/health') { return true; }"
    ).map((route) => ({
      route,
      file: 'app/src/infrastructure/http/handlers/routes/new-routes.ts',
    }));
    const routeViolations = findUnregisteredHealthRoutes(
      routeEntries,
      raw.healthSources ?? {}
    );
    expect(routeViolations).toEqual(['/v1/new/health']);

    const thresholdProblems = findThresholdProblems(
      'NEW_HEALTH_THRESHOLD',
      {
        owner: 'x',
        file: 'packages/x/src/missing.ts',
        usedBy: ['packages/x/src/missing-consumer.ts'],
        description: 'x',
      },
      { exists: () => false, read: () => '' }
    );
    expect(
      thresholdProblems.some((problem) => problem.includes('定义文件不存在'))
    ).toBe(true);
    expect(
      thresholdProblems.some((problem) => problem.includes('使用方不存在'))
    ).toBe(true);
  });
});
