#!/usr/bin/env bun
/**
 * lint-architecture-boundaries.ts — **架构边界双规则门禁**（演进方案 W2 + W4）
 *
 * 规则一（W2 分层循环边界）：`agent/**`、`query/TAORLoop.ts`、`query/taor/**` 是 L1 循环内核，
 *   不得**运行时**依赖 L2/L3（`chat/`、`tasks/`、`workspace/`）。`import type` 放行；
 *   别名与相对路径同一口径解析，避免 `../tasks/x` 成为绕过通道。
 *
 * 规则二（W4 工具面单一事实源）：`tools/**` 的工具实现内禁止 `feature('TOOL_*')` 自审；
 *   `tools/sidecar/**` 登记豁免（判的是旁路进程生命周期，不是工具可见性）。
 *
 * 白名单：`.trae/architecture/architecture-boundaries.json`（每条必须带理由）。
 *
 * 用法：
 *   bun run lint:architecture-boundaries
 *
 * 退出码：0 = 合规；1 = 违规 / 白名单非法 / 检查器自身失败（AR-3：崩溃不得当成通过）。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  compareLoopBoundary,
  compareToolSelfChecks,
  emptyScanError,
  parseImports,
  type ArchitectureBoundaries,
  type SourceFile,
} from './architectureBoundaryCore';

const APP_DIR = resolve(import.meta.dir, '..');
const REPO_DIR = resolve(APP_DIR, '..');
const APP_SRC = join(APP_DIR, 'src');
const PACKAGES_DIR = join(REPO_DIR, 'packages');
const DEFAULT_CONFIG = resolve(
  REPO_DIR,
  '.trae/architecture/architecture-boundaries.json'
);

/**
 * 扫描根（`{ root, entries }`）：entries 相对各自 root。
 *
 * 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：L1 循环内核已随拆包迁到 packages，
 * 旧的 `app/src/{agent,query}` 入口分别是**空目录壳**与**不存在的路径** ⇒ 扫描面 0 却仍
 * 打印「✅ 合规」。这里改指真实位置，并在下方对 0 输入 fail-closed（AR-3）。
 */
interface ScanRoot {
  root: string;
  entries: readonly string[];
  label: string;
}

const LOOP_ROOTS: readonly ScanRoot[] = [
  {
    root: join(PACKAGES_DIR, 'agent', 'src'),
    entries: ['agent'],
    label: 'packages/agent/src',
  },
  {
    root: join(PACKAGES_DIR, 'query', 'src'),
    entries: ['query/TAORLoop.ts', 'query/taor'],
    label: 'packages/query/src',
  },
];

/** W4 扫描根：app 侧残留 + `packages/tool*`（工具实现已下沉） */
function resolveToolRoots(): ScanRoot[] {
  const roots: ScanRoot[] = [{ root: APP_SRC, entries: ['tools'], label: 'app/src' }];
  if (existsSync(PACKAGES_DIR)) {
    for (const name of readdirSync(PACKAGES_DIR).sort()) {
      if (!name.startsWith('tool')) continue;
      const root = join(PACKAGES_DIR, name, 'src');
      if (existsSync(root)) {
        roots.push({ root, entries: ['.'], label: `packages/${name}/src` });
      }
    }
  }
  return roots;
}

function isSourceFile(name: string): boolean {
  if (!name.endsWith('.ts')) return false;
  if (name.endsWith('.d.ts') || name.endsWith('.test.ts') || name.endsWith('.spec.ts')) {
    return false;
  }
  return true;
}

function collect(root: string, target: string, out: SourceFile[]): void {
  const full = target === '.' ? root : join(root, target);
  if (!existsSync(full)) return;
  if (statSync(full).isFile()) {
    if (!isSourceFile(full)) return;
    out.push({
      path: relative(root, full).split(sep).join('/'),
      content: readFileSync(full, 'utf-8'),
    });
    return;
  }
  for (const name of readdirSync(full).sort()) {
    if (name === '__tests__' || name === 'node_modules') continue;
    collect(root, join(target, name).split(sep).join('/'), out);
  }
}

function loadConfig(path: string): ArchitectureBoundaries {
  if (!existsSync(path)) {
    console.error(`白名单不存在: ${path}`);
    process.exit(1);
  }
  const parsed = JSON.parse(readFileSync(path, 'utf-8')) as ArchitectureBoundaries;
  if (
    !Array.isArray(parsed.loopBoundary?.targets) ||
    !Array.isArray(parsed.loopBoundary?.exceptions) ||
    !Array.isArray(parsed.toolSelfCheck?.exemptDirs) ||
    (parsed.toolSelfCheck?.exemptFiles !== undefined &&
      !Array.isArray(parsed.toolSelfCheck.exemptFiles))
  ) {
    throw new Error(
      '白名单结构不完整：loopBoundary.targets / exceptions、toolSelfCheck.exemptDirs（exemptFiles 若存在须为数组）'
    );
  }
  return parsed;
}

function report(title: string, violations: string[], hints: string[]): void {
  console.log(`--- ${title} ---`);
  for (const hint of hints) console.log(`ℹ️ ${hint}`);
  for (const violation of violations) console.error(`  ❌ ${violation}`);
}

function main(): number {
  const configPath = process.env['ARCHITECTURE_BOUNDARIES']
    ? resolve(APP_DIR, process.env['ARCHITECTURE_BOUNDARIES'])
    : DEFAULT_CONFIG;
  const config = loadConfig(configPath);

  const loopFiles: SourceFile[] = [];
  for (const scan of LOOP_ROOTS) {
    for (const entry of scan.entries) collect(scan.root, entry, loopFiles);
  }
  const loopRefs = loopFiles.flatMap((f) => parseImports(f));
  const loop = compareLoopBoundary(loopRefs, config.loopBoundary);

  const toolFiles: SourceFile[] = [];
  for (const scan of resolveToolRoots()) {
    for (const entry of scan.entries) collect(scan.root, entry, toolFiles);
  }
  const tool = compareToolSelfChecks(toolFiles, config.toolSelfCheck);

  console.log('=== 架构边界门禁（W2 分层循环 / W4 工具面） ===');
  console.log(
    `L1 文件 ${loopFiles.length} 个 · import 引用 ${loopRefs.length} 条 · 工具文件 ${toolFiles.length} 个`
  );
  // AR-3：0 输入 ⇒ 门禁失效，按失败处理（不得打印"合规"）
  const emptyScan =
    emptyScanError('W2 L1 循环内核', loopFiles.length) ??
    emptyScanError('W4 工具面', toolFiles.length);
  if (emptyScan) {
    console.error(`❌ ${emptyScan}`);
    return 1;
  }
  report('W2 分层循环边界', loop.violations, loop.hints);
  report('W4 工具面单一事实源', tool.violations, tool.hints);

  const violations = [...loop.violations, ...tool.violations];
  if (violations.length > 0) {
    console.error(`\n❌ 共 ${violations.length} 条违规`);
    return 1;
  }
  console.log('\n✅ 合规（无未登记的跨层运行时依赖，无工具实现内自审）');
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`❌ 架构边界门禁执行失败（不视为通过）: ${String(err)}`);
  process.exit(1);
}
