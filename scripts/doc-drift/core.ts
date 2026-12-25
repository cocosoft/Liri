/**
 * 文档漂移门禁公共工具（Phase 0-2 基础设施）。
 *
 * 设计约束：
 * - 只读取仓库内可核对的事实源与 Markdown；不写网络/不依赖时间戳（生成物确定性）；
 * - 支持通过环境变量 `DOC_DRIFT_REPO_ROOT` 指向夹具（单测用）；
 * - 基线文件 `.trae/architecture/doc-drift-baseline.json`：只拦新增，`--update --reason` 才可收编存量。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const REPO_ROOT = process.env.DOC_DRIFT_REPO_ROOT
  ? resolve(process.env.DOC_DRIFT_REPO_ROOT)
  : resolve(import.meta.dir, '../..');

export const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'doc-drift-baseline.json'
);

/** 文档扫描根（相对仓库根；顺序固定，便于错误稳定排序） */
export const DOC_ROOTS = [
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'STATUS.md',
  'AGENTS.md',
  'app/docs',
  '.trae/docs',
  '.trae/rules',
  '.trae/specs',
];

export function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

export function relPosix(root: string, abs: string): string {
  return toPosix(relative(root, abs));
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkMarkdown(abs: string, out: string[]): void {
  if (!existsSync(abs)) return;
  if (isFile(abs)) {
    if (abs.endsWith('.md')) out.push(abs);
    return;
  }
  if (!isDir(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    if (entry.name.startsWith('.')) continue;
    walkMarkdown(join(abs, entry.name), out);
  }
}

/** 列出受门禁管理的 Markdown 文件（仓库相对 POSIX 路径，稳定排序） */
export function listDocFiles(root: string = REPO_ROOT): string[] {
  const out = new Set<string>();
  for (const r of DOC_ROOTS) {
    const tmp: string[] = [];
    walkMarkdown(join(root, r), tmp);
    for (const f of tmp) out.add(relPosix(root, f));
  }
  return [...out].sort();
}

/** 去掉代码围栏与行内代码（用于链接检查，避免把示例当链接） */
export function stripCodeForLinks(markdown: string): string {
  let fence = false;
  const lines: string[] = [];
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      lines.push('');
      continue;
    }
    if (fence) {
      lines.push('');
      continue;
    }
    lines.push(line.replace(/`[^`]*`/g, ''));
  }
  return lines.join('\n');
}

const NON_SHELL_LANGS = new Set([
  'json',
  'jsonc',
  'yaml',
  'yml',
  'ts',
  'typescript',
  'tsx',
  'js',
  'javascript',
  'jsx',
  'css',
  'html',
  'xml',
  'python',
  'py',
  'diff',
  'markdown',
  'md',
  'toml',
  'sql',
]);

/** 提取可执行命令候选：行内代码 + shell/无语言围栏（跳过 json/ts 等示例块） */
export function extractCodeChunks(markdown: string): string[] {
  const chunks: string[] = [];
  let fence = false;
  let lang = '';
  for (const line of markdown.split('\n')) {
    const fm = line.match(/^\s*```(\S*)/);
    if (fm) {
      if (!fence) {
        fence = true;
        lang = (fm[1] ?? '').toLowerCase();
      } else {
        fence = false;
        lang = '';
      }
      continue;
    }
    if (fence) {
      if (!NON_SHELL_LANGS.has(lang)) {
        const trimmed = line.trim();
        if (trimmed) chunks.push(trimmed);
      }
      continue;
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      chunks.push(m[1]!);
    }
  }
  return chunks;
}

export interface LinkViolation {
  file: string;
  target: string;
}

/** 扫描所有文档的本地链接（忽略外链/锚点/代码围栏/占位符/dev_docs 本机面） */
export function collectBrokenLinks(root: string = REPO_ROOT): LinkViolation[] {
  const violations: LinkViolation[] = [];
  for (const rel of listDocFiles(root)) {
    const abs = join(root, rel);
    const dir = dirname(abs);
    const cleaned = stripCodeForLinks(readFileSync(abs, 'utf8'));
    for (const m of cleaned.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      let target = (m[1] ?? '').trim();
      if (target.startsWith('<') && target.endsWith('>')) {
        target = target.slice(1, -1);
      }
      target = target.split(/\s+/)[0] ?? '';
      if (!target) continue;
      if (/^(https?:|mailto:|file:|data:|#)/i.test(target)) continue;
      if (/[<>{}*$]|\.\.\./.test(target)) continue;
      const pathPart = target.split('#')[0] ?? '';
      if (!pathPart) continue;
      let decoded = pathPart;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        /* keep raw */
      }
      const resolved = decoded.startsWith('/')
        ? join(root, decoded)
        : join(dir, decoded);
      const relResolved = relPosix(root, resolved);
      // dev_docs 为本机文档面（不入库），与 lint:fix-evidence 同口径跳过
      if (relResolved === 'dev_docs' || relResolved.startsWith('dev_docs/')) {
        continue;
      }
      if (!existsSync(resolved)) {
        violations.push({ file: rel, target });
      }
    }
  }
  return violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.target.localeCompare(b.target)
  );
}

export interface CommandViolation {
  file: string;
  command: string;
}

function loadPackageScripts(root: string): Set<string> {
  const names = new Set<string>();
  for (const pkg of [
    'package.json',
    'app/package.json',
    'client/package.json',
  ]) {
    const abs = join(root, pkg);
    if (!isFile(abs)) continue;
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      for (const k of Object.keys(parsed.scripts ?? {})) names.add(k);
    } catch {
      /* ignore malformed package in fixture */
    }
  }
  return names;
}

function commandPathExists(root: string, token: string): boolean {
  const cands = [
    join(root, token),
    join(root, 'app', token),
    join(root, 'client', token),
  ];
  return cands.some((p) => existsSync(p));
}

/** 扫描文档中引用的脚本/脚本路径是否存在 */
export function collectInvalidCommands(
  root: string = REPO_ROOT
): CommandViolation[] {
  const scripts = loadPackageScripts(root);
  const found = new Map<string, CommandViolation>();
  const add = (file: string, command: string): void => {
    const key = `${file}\u0000${command}`;
    if (!found.has(key)) found.set(key, { file, command });
  };
  for (const rel of listDocFiles(root)) {
    const markdown = readFileSync(join(root, rel), 'utf8');
    for (const chunk of extractCodeChunks(markdown)) {
      for (const m of chunk.matchAll(
        /\b(?:bun|npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:_./-]+)/g
      )) {
        const token = m[1]!;
        if (token.startsWith('-')) continue;
        if (token.includes('/') || token.includes('.')) {
          if (!commandPathExists(root, token)) add(rel, m[0]);
        } else if (!scripts.has(token)) {
          add(rel, m[0]);
        }
      }
      for (const m of chunk.matchAll(
        /\b(?:node|bun)\s+(?:run\s+)?((?:\.\.\/)?(?:app\/)?scripts\/[A-Za-z0-9_./-]+\.(?:ts|js|mjs|cjs))/g
      )) {
        if (!commandPathExists(root, m[1]!)) add(rel, m[0]);
      }
    }
  }
  return [...found.values()].sort(
    (a, b) => a.file.localeCompare(b.file) || a.command.localeCompare(b.command)
  );
}

export interface DocDriftBaseline {
  version: 1;
  links: LinkViolation[];
  commands: CommandViolation[];
  /** 工具文档覆盖度棘轮：存量未文档化工具名；新增工具必须先写 TOOLS.md 标题。 */
  toolsUndocumented: string[];
}

export function loadBaseline(root: string = REPO_ROOT): DocDriftBaseline {
  const path = join(root, '.trae', 'architecture', 'doc-drift-baseline.json');
  if (!isFile(path)) {
    return { version: 1, links: [], commands: [], toolsUndocumented: [] };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(path, 'utf8')
    ) as Partial<DocDriftBaseline>;
    return {
      version: 1,
      links: Array.isArray(parsed.links) ? parsed.links : [],
      commands: Array.isArray(parsed.commands) ? parsed.commands : [],
      toolsUndocumented: Array.isArray(parsed.toolsUndocumented)
        ? parsed.toolsUndocumented
        : [],
    };
  } catch (err) {
    throw new Error(`doc-drift baseline 解析失败: ${String(err)}`);
  }
}

export function writeBaseline(root: string, baseline: DocDriftBaseline): void {
  const path = join(root, '.trae', 'architecture', 'doc-drift-baseline.json');
  mkdirSync(dirname(path), { recursive: true });
  const sorted: DocDriftBaseline = {
    version: 1,
    links: [...baseline.links].sort(
      (a, b) => a.file.localeCompare(b.file) || a.target.localeCompare(b.target)
    ),
    commands: [...baseline.commands].sort(
      (a, b) =>
        a.file.localeCompare(b.file) || a.command.localeCompare(b.command)
    ),
    toolsUndocumented: [...new Set(baseline.toolsUndocumented)].sort(),
  };
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
}

export function diffBaseline<T>(
  current: T[],
  baseline: T[],
  keyOf: (item: T) => string
): { fresh: T[]; resolved: T[] } {
  const baseKeys = new Set(baseline.map(keyOf));
  const currentKeys = new Set(current.map(keyOf));
  const fresh = current.filter((item) => !baseKeys.has(keyOf(item)));
  const resolved = baseline.filter((item) => !currentKeys.has(keyOf(item)));
  return { fresh, resolved };
}

export function parseReasonArg(argv: string[]): string {
  const eq = argv.find((a) => a.startsWith('--reason='));
  if (eq) return eq.slice('--reason='.length).trim();
  const i = argv.indexOf('--reason');
  return i >= 0 ? (argv[i + 1] ?? '').trim() : '';
}
