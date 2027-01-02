/**
 * #2968 前端 storage 访问点/敏感数据门禁：
 * client/src 生产源码中的 localStorage/sessionStorage 访问必须逐文件、逐 key 表达式登记在
 * `.trae/architecture/frontend-storage-registry.json`，并带 owner/category/sensitivity/TTL/cleanup。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const REGISTRY_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'frontend-storage-registry.json'
);
const SKIP_DIRS = new Set(['node_modules', '__tests__', 'tests', 'dist']);

interface StorageCall {
  storage: string;
  method: string;
  expr: string;
}
interface RegistryKey {
  expr: string;
  methods: Array<{ storage: string; method: string }>;
}
interface RegistryEntry {
  owner: string;
  category: string;
  sensitivity: string;
  ttl: string;
  cleanup: string;
  keys: RegistryKey[];
}

const CALL_RE =
  /(?:window\.|globalThis\.)?(localStorage|sessionStorage)\.(getItem|setItem|removeItem|clear|key)\s*\(/g;

function extractCalls(text: string): StorageCall[] {
  const out: StorageCall[] = [];
  let match: RegExpExecArray | null;
  while ((match = CALL_RE.exec(text))) {
    const storage = match[1]!;
    const method = match[2]!;
    if (method === 'clear' || method === 'key') {
      out.push({ storage, method, expr: `__${method}__` });
      continue;
    }
    let i = CALL_RE.lastIndex;
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    let depth = 0;
    let quote: string | null = null;
    let escaped = false;
    let expr = '';
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (quote) {
        expr += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        expr += ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) break;
        depth -= 1;
      }
      if (ch === ',' && depth === 0) break;
      expr += ch;
    }
    const normalized = expr.replace(/\s+/g, ' ').trim();
    if (normalized) out.push({ storage, method, expr: normalized });
  }
  return out;
}

function collectProductionFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(abs);
        continue;
      }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (/\.(test|spec)\.[tj]sx?$/.test(entry.name)) continue;
      out.push(relative(REPO_ROOT, abs).replace(/\\/g, '/'));
    }
  };
  walk(join(REPO_ROOT, 'client', 'src'));
  return out.sort();
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function findUnregisteredMentionFiles(
  files: ReadonlyArray<{ file: string; text: string }>,
  registry: Readonly<Record<string, RegistryEntry>>
): string[] {
  const violations: string[] = [];
  for (const { file, text } of files) {
    if (!/(?:window\.|globalThis\.)?(?:localStorage|sessionStorage)\b/.test(stripComments(text))) {
      continue;
    }
    if (!registry[file]) {
      violations.push(`${file} 使用 localStorage/sessionStorage 但未登记`);
    }
  }
  return violations;
}

function findUnregistered(
  current: ReadonlyMap<string, StorageCall[]>,
  registry: Readonly<Record<string, RegistryEntry>>
): string[] {
  const violations: string[] = [];
  for (const [file, calls] of current) {
    const entry = registry[file];
    if (!entry) {
      violations.push(`${file} 未在 frontend-storage-registry.json 登记`);
      continue;
    }
    const registered = new Map(
      entry.keys.map((k) => [
        k.expr,
        new Set(k.methods.map((m) => `${m.storage}.${m.method}`)),
      ])
    );
    for (const call of calls) {
      const methods = registered.get(call.expr);
      if (!methods) {
        violations.push(`${file} 新增未登记 key 表达式：${call.expr}`);
      } else if (!methods.has(`${call.storage}.${call.method}`)) {
        violations.push(
          `${file} key ${call.expr} 新增未登记访问方式：${call.storage}.${call.method}`
        );
      }
    }
  }
  return violations;
}

function loadRegistry(): {
  policy: Record<string, string>;
  sensitiveFiles: string[];
  entries: Record<string, RegistryEntry>;
} {
  const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as {
    version?: number;
    owner?: string;
    reviewBy?: string;
    policy?: Record<string, string>;
    sensitiveFiles?: string[];
    entries?: Record<string, RegistryEntry>;
  };
  expect(raw.version).toBe(1);
  expect(raw.owner?.trim().length ?? 0).toBeGreaterThan(0);
  expect(raw.reviewBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(raw.policy && Object.keys(raw.policy).length).toBeGreaterThan(0);
  expect(Array.isArray(raw.sensitiveFiles)).toBe(true);
  return {
    policy: raw.policy ?? {},
    sensitiveFiles: raw.sensitiveFiles ?? [],
    entries: raw.entries ?? {},
  };
}

describe('前端 storage 访问点与敏感数据策略（#2968）', () => {
  it('真实仓库：所有生产 storage 访问文件/key 均已登记且敏感策略一致', () => {
    const registry = loadRegistry();
    const current = new Map<string, StorageCall[]>();
    for (const file of collectProductionFiles()) {
      const calls = extractCalls(readFileSync(join(REPO_ROOT, file), 'utf-8'));
      if (calls.length > 0) current.set(file, calls);
    }
    expect(current.size).toBeGreaterThanOrEqual(30);
    expect(findUnregistered(current, registry.entries)).toEqual([]);
    const mentionFiles = collectProductionFiles().map((file) => ({
      file,
      text: readFileSync(join(REPO_ROOT, file), 'utf-8'),
    }));
    expect(findUnregisteredMentionFiles(mentionFiles, registry.entries)).toEqual(
      []
    );

    for (const [file, entry] of Object.entries(registry.entries)) {
      expect(existsSync(join(REPO_ROOT, file)), `${file} 不存在`).toBe(true);
      for (const field of [
        'owner',
        'category',
        'sensitivity',
        'ttl',
        'cleanup',
      ] as const) {
        expect(entry[field]?.trim().length, `${file} 缺 ${field}`).toBeGreaterThan(
          0
        );
      }
      expect(entry.keys.length, `${file} 缺 keys`).toBeGreaterThan(0);
      // 凭据只允许 authService 写入/清除，其余已登记文件仅读取。
      if (entry.sensitivity === 'credential' && file !== 'client/src/services/authService.ts') {
        for (const key of entry.keys) {
          for (const method of key.methods) {
            expect(
              method.method,
              `${file} 不得写入/清除凭据 key ${key.expr}`
            ).toBe('getItem');
          }
        }
      }
    }
    const credentialFiles = Object.entries(registry.entries)
      .filter(([, e]) => e.sensitivity === 'credential')
      .map(([file]) => file)
      .sort();
    expect([...registry.sensitiveFiles].sort()).toEqual(credentialFiles);
    expect(registry.sensitiveFiles).toContain(
      'client/src/services/authService.ts'
    );
  });

  it('门禁负向自证：新增未登记 key/访问方式必报', () => {
    const registry = loadRegistry();
    const sha = 'client/src/services/authService.ts';
    const entry = registry.entries[sha]!;
    const calls = extractCalls(
      `${readFileSync(join(REPO_ROOT, sha), 'utf-8')}\nlocalStorage.getItem('new-unregistered-key');\n`
    );
    const violations = findUnregistered(new Map([[sha, calls]]), registry.entries);
    expect(
      violations.some((v) => v.includes('new-unregistered-key'))
    ).toBe(true);
    // 合成文件：未登记文件必报
    const newFile = 'client/src/components/NewWidget.tsx';
    const synthetic = extractCalls(`localStorage.setItem('x', '1');`);
    const fileViolations = findUnregistered(
      new Map([[newFile, synthetic]]),
      registry.entries
    );
    expect(fileViolations.some((v) => v.includes('未在 frontend-storage-registry.json 登记'))).toBe(
      true
    );
    const mentionViolations = findUnregisteredMentionFiles(
      [
        {
          file: 'client/src/components/NewObjectPass.tsx',
          text: 'const s = window.localStorage; s.getItem("x");',
        },
      ],
      registry.entries
    );
    expect(
      mentionViolations.some((v) => v.includes('NewObjectPass.tsx'))
    ).toBe(true);
    expect(entry.keys.length).toBeGreaterThan(0);
  });
});
