/**
 * 生成文档漂移治理的机器清单：
 * - `.trae/docs/generated/tauri-commands.md`（来自 `client/src-tauri/src/lib.rs`）
 * - `.trae/docs/generated/endpoint-inventory.md`（来自客户端 ENDPOINTS + 后端路由）
 *
 * 用法（仓库根或 app/）：
 *   bun run scripts/doc-drift/generate.ts           # 生成/覆盖
 *   bun run scripts/doc-drift/generate.ts --check   # 只校验（diff ⇒ exit 1）
 *
 * 生成物确定性：稳定排序、不含时间戳/随机数。
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDir, isFile, relPosix, REPO_ROOT } from './core';

export const GENERATED_DIR = '.trae/docs/generated';
export const TAURI_FILE = `${GENERATED_DIR}/tauri-commands.md`;
export const ENDPOINT_FILE = `${GENERATED_DIR}/endpoint-inventory.md`;

/** 从 Rust `generate_handler![...]` 提取已注册命令名（去掉 `commands::x::` 前缀与注释） */
export function parseTauriCommands(libSource: string): string[] {
  const m = libSource.match(/generate_handler!\s*\[([\s\S]*?)\]/);
  if (!m) throw new Error('lib.rs 未找到 generate_handler![...]');
  const body = m[1]!
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  const commands: string[] = [];
  for (const cm of body.matchAll(/commands::[A-Za-z0-9_:]+/g)) {
    const full = cm[0];
    const name = full.slice(full.lastIndexOf('::') + 2);
    if (name && !commands.includes(name)) commands.push(name);
  }
  return commands;
}

export function renderTauriCommands(commands: string[]): string {
  const rows = commands
    .map((name, i) => `| ${i + 1} | \`${name}\` |`)
    .join('\n');
  return `# Tauri IPC 命令清单（自动生成）

> **GENERATED FILE — DO NOT EDIT**
> 来源：\`client/src-tauri/src/lib.rs\` 的 \`generate_handler![...]\`
> 重新生成：\`cd app && bun run docs:gen\` ｜ 校验：\`cd app && bun run docs:check\`
> 命令数：**${commands.length}**

| # | 命令名 |
|---:|---|
${rows}
`;
}

interface ClientEndpoint {
  key: string;
  path: string;
}

interface BackendRoute {
  path: string;
  files: string[];
  methods: string[];
}

function normalizeEndpointPath(p: string): string {
  let out = p.split('?')[0] ?? p;
  try {
    out = decodeURIComponent(out);
  } catch {
    /* keep */
  }
  out = out.replace(/\$\{[^}]*\}/g, ':p');
  out = out.replace(/\{[^}]+\}/g, ':p');
  out = out.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':p');
  out = out.replace(/\([^)]*\)/g, ':p');
  out = out.replace(/\/+/g, '/');
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

export async function collectClientEndpoints(
  root: string
): Promise<ClientEndpoint[]> {
  const file = join(root, 'client/src/services/endpoints.ts');
  if (!isFile(file)) throw new Error(`缺少客户端 endpoints：${file}`);
  const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as {
    ENDPOINTS?: Record<string, unknown>;
  };
  if (!mod.ENDPOINTS || typeof mod.ENDPOINTS !== 'object') {
    throw new Error('client/src/services/endpoints.ts 未导出 ENDPOINTS');
  }
  const out: ClientEndpoint[] = [];
  const walk = (obj: Record<string, unknown>, prefix: string[]): void => {
    for (const [k, v] of Object.entries(obj)) {
      const key = [...prefix, k].join('.');
      if (typeof v === 'string') {
        if (v.startsWith('/')) out.push({ key, path: v });
      } else if (typeof v === 'function') {
        let path: unknown;
        try {
          path = (v as (arg: string) => unknown)(':p');
        } catch {
          path = null;
        }
        if (typeof path === 'string' && path.startsWith('/')) {
          out.push({ key, path });
        }
      } else if (v && typeof v === 'object') {
        walk(v as Record<string, unknown>, [...prefix, k]);
      }
    }
  };
  walk(mod.ENDPOINTS, []);
  return out.sort(
    (a, b) => a.path.localeCompare(b.path) || a.key.localeCompare(b.key)
  );
}

function unescapeRegex(s: string): string {
  return s
    .replaceAll('\\/', '/')
    .replaceAll('\\.', '.')
    .replace(/\\([()[\]{}^$.*+?|])/g, '$1');
}

function regexToPath(re: string): string {
  let p = re;
  p = p.replace(/^\^/, '').replace(/\$$/, '');
  p = p.replace(/\(\[[^\]]*\]\+\)/g, ':p');
  p = p.replace(/\(\\d\+\)/g, ':p');
  p = p.replace(/\(\.\+\)/g, ':p');
  p = p.replace(/\(\.\*\)/g, ':p');
  p = p.replace(/\([^()]*(?:\|[^()]*)*\)/g, ':p');
  p = p.replace(/\[[^\]]*\][+*?]/g, ':p');
  return p;
}

function walkTs(dir: string, out: string[]): void {
  if (!isDir(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
}

export function collectBackendRoutes(root: string): BackendRoute[] {
  const routeDir = join(root, 'app/src/infrastructure/http/handlers/routes');
  const files: string[] = [];
  walkTs(routeDir, files);
  const modelApi = join(root, 'app/src/ai/ModelManagementAPI.ts');
  if (isFile(modelApi)) files.push(modelApi);
  files.sort();
  const map = new Map<string, { files: Set<string>; methods: Set<string> }>();
  const add = (rawPath: string, file: string, method?: string): void => {
    if (!rawPath) return;
    const normalized = normalizeEndpointPath(rawPath);
    if (
      !normalized.startsWith('/v1/') &&
      !normalized.startsWith('/.well-known')
    ) {
      return;
    }
    let entry = map.get(normalized);
    if (!entry) {
      entry = { files: new Set(), methods: new Set() };
      map.set(normalized, entry);
    }
    entry.files.add(file);
    if (method) entry.methods.add(method);
  };
  for (const abs of files) {
    const rel = relPosix(root, abs);
    const lines = readFileSync(abs, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (
        trimmed.startsWith('//') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('/*')
      ) {
        return;
      }
      const mm = line.match(/method\s*===?\s*['"](\w+)['"]/);
      const method = mm ? mm[1] : undefined;
      for (const sm of line.matchAll(/['"`](\/v1\/[^'"`\s]*)['"`]/g)) {
        if (
          /startsWith|===|!==|path\s*===|url\s*===|pathname\s*===|url\.match/.test(
            line
          )
        ) {
          add(sm[1]!, rel, method);
        }
      }
      for (const rm of line.matchAll(
        /(?:url|path|pathname)\.match\(\/(.*)\/[gimsuy]*\)/g
      )) {
        const body = rm[1]!;
        if (body.includes('\\/'))
          add(regexToPath(unescapeRegex(body)), rel, method);
      }
      const pm = line.match(/pattern:\s*\/(.*)\/[gimsuy]*\s*,/);
      if (pm) {
        const ctx = lines.slice(Math.max(0, idx - 3), idx + 1).join(' ');
        const pmMethod = ctx.match(/method:\s*['"](\w+)['"]/);
        add(
          regexToPath(unescapeRegex(pm[1]!)),
          rel,
          pmMethod ? pmMethod[1] : undefined
        );
      }
    });
  }
  return [...map.entries()]
    .map(([path, info]) => ({
      path,
      files: [...info.files].sort(),
      methods: [...info.methods].sort(),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function pathSegments(p: string): string[] {
  return normalizeEndpointPath(p).split('/').filter(Boolean);
}

function segMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === ':p' || b === ':p' || a === '*' || b === '*') return true;
  return a.startsWith(':') || b.startsWith(':');
}

function matchPath(a: string, b: string): boolean {
  const sa = pathSegments(a);
  const sb = pathSegments(b);
  if (sa.length !== sb.length) return false;
  return sa.every((s, i) => segMatch(s, sb[i]!));
}

function prefixMatch(cp: string, bp: string): boolean {
  const c = pathSegments(cp);
  const b = pathSegments(bp);
  if (b.length >= c.length) return false;
  return b.every((s, i) => segMatch(c[i]!, s));
}

export function renderEndpointInventory(
  client: ClientEndpoint[],
  backend: BackendRoute[]
): string {
  const backendPaths = backend.map((b) => b.path);
  const clientPaths = client.map((c) => c.path);
  const backendOnly = backendPaths.filter(
    (bp) => !clientPaths.some((cp) => matchPath(cp, bp) || prefixMatch(cp, bp))
  );
  const clientOnly = clientPaths.filter(
    (cp) => !backendPaths.some((bp) => matchPath(cp, bp) || prefixMatch(cp, bp))
  );
  const clientRows = client
    .map((e) => `| \`${e.key}\` | \`${e.path}\` |`)
    .join('\n');
  const backendRows = backend
    .map(
      (b) =>
        `| \`${b.path}\` | ${b.methods.length ? b.methods.map((m) => `\`${m}\``).join(', ') : '—'} | ${b.files.map((f) => `\`${f}\``).join('<br>')} |`
    )
    .join('\n');
  const list = (items: string[]): string =>
    items.length ? items.map((p) => `- \`${p}\``).join('\n') : '- （无）';
  return `# 前后端端点清单（自动生成）

> **GENERATED FILE — DO NOT EDIT**
> 来源：客户端 \`client/src/services/endpoints.ts\` + 后端 \`app/src/infrastructure/http/handlers/routes/\` 与 \`app/src/ai/ModelManagementAPI.ts\`
> 重新生成：\`cd app && bun run docs:gen\` ｜ 校验：\`cd app && bun run docs:check\`
> 客户端端点：**${client.length}** ｜ 后端路径：**${backend.length}**
> 注意：路径参数统一归一为 \`:p\`；方法提取为静态启发式（缺失标记为 —），契约细节仍以 \`api-spec.md\` 人工契约为准。

## 客户端端点（${client.length}）

| key | 路径 |
|---|---|
${clientRows}

## 后端路由（${backend.length}）

| 路径 | 方法 | 路由来源 |
|---|---|---|
${backendRows}

## 对拍摘要

- 仅后端有、客户端未匹配路径（${backendOnly.length}）：
${list(backendOnly)}
- 仅客户端有、后端未匹配路径（${clientOnly.length}）：
${list(clientOnly)}
`;
}

export async function buildArtifacts(
  root: string = REPO_ROOT
): Promise<Record<string, string>> {
  const libPath = join(root, 'client/src-tauri/src/lib.rs');
  if (!isFile(libPath)) throw new Error(`缺少 ${libPath}`);
  const commands = parseTauriCommands(readFileSync(libPath, 'utf8'));
  const client = await collectClientEndpoints(root);
  const backend = collectBackendRoutes(root);
  return {
    [TAURI_FILE]: renderTauriCommands(commands),
    [ENDPOINT_FILE]: renderEndpointInventory(client, backend),
  };
}

export async function checkGeneratedArtifacts(
  root: string = REPO_ROOT
): Promise<string[]> {
  const artifacts = await buildArtifacts(root);
  const diffs: string[] = [];
  for (const [rel, expected] of Object.entries(artifacts)) {
    const abs = join(root, rel);
    if (!isFile(abs)) {
      diffs.push(`${rel}: 缺少生成物（运行 docs:gen）`);
      continue;
    }
    if (readFileSync(abs, 'utf8') !== expected) {
      diffs.push(`${rel}: 与源事实不一致（运行 docs:gen 重新生成）`);
    }
  }
  return diffs;
}

async function main(argv: string[]): Promise<number> {
  const check = argv.includes('--check');
  const root = REPO_ROOT;
  if (check) {
    const diffs = await checkGeneratedArtifacts(root);
    if (diffs.length > 0) {
      console.error('❌ 文档生成物漂移：');
      for (const d of diffs) console.error(`   - ${d}`);
      return 1;
    }
    console.log('✅ 文档生成物与事实源一致');
    return 0;
  }
  const artifacts = await buildArtifacts(root);
  for (const [rel, content] of Object.entries(artifacts)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    console.log(`✓ 已生成 ${rel}`);
  }
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ 生成文档清单失败: ${String(err)}`);
      process.exit(1);
    });
}
