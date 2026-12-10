/**
 * infraBoundaryCore.ts — **infra 层边界契约**纯逻辑核心
 *
 * 依据：`.trae/specs/infra-layer-boundary-contract.md` §5（出入口与实现规范）
 * 与 §8（四条待触发建议门禁，本文件把它们落为可断言规则）。
 *
 * 四条规则：
 *   R1 模块顶层禁止 I/O —— 模块求值期只允许声明，副作用必须落在 `init()` / 工厂函数内。
 *   R2 security / permission 不得下沉审批编排 —— 这两个 infra 模块不得运行时引用上层模块，
 *      审批流程（该不该弹卡、何时放行、与 UI/会话交互）留在 app。
 *   R3 infra → 上层**动态导入**白名单 —— R00-003 的动态盲区，只减不增。
 *   R4 common / utils 重复导出 —— 同为 infra 的"无状态工具"双包，同名导出即双轨实现。
 *
 * 与 `lint-architecture.ts` 的分工：那里按事实源判**静态**跨层（R00-001/002）、动态只上报（R00-003）；
 * 本文件只补 infra 层这四条，不重复判静态跨层。
 *
 * 只做解析与比较、无 IO，供 `scripts/lint-infra-boundary.ts`（门禁）与
 * `tests/gates/infraBoundary.test.ts` 共用（与 `architectureBoundaryCore.ts` 同分工）。
 */

import * as ts from 'typescript';
import { resolveSpecifier, type SourceFile } from './architectureBoundaryCore';

export type { SourceFile };

// ─────────────────────────────── 公共结构 ───────────────────────────────

/** 一条 import / export-from / 动态导入引用（路径相对 `app/src`，posix 形式） */
export interface ImportRef {
  path: string;
  /** 源码里书写的说明符（白名单按此精确匹配，与 architecture-boundaries 同口径） */
  specifier: string;
  /** 相对 `app/src` 的规范化路径；裸包 / 不可解析的动态表达式为 null */
  resolved: string | null;
  kind: 'static' | 'type' | 'dynamic';
  /** 动态导入的参数不是字面量（模板拼接 / 变量）⇒ 静态不可证 */
  unresolvable: boolean;
  line: number;
}

/** `.trae/architecture/infra-boundary-allowlist.json` 的结构（每条必须带理由） */
export interface InfraBoundaryAllowlist {
  version: number;
  note?: string;
  /** R1：允许在模块顶层做 I/O 的存量文件 */
  topLevelIo: Array<{ path: string; reason: string }>;
  /** R2：security / permission 引用上层的存量例外 */
  approvalOrchestration: Array<{
    path: string;
    specifier: string;
    reason: string;
  }>;
  /** R3：infra 动态导入上层的存量例外（清零目标） */
  dynamicInfraToApp: Array<{
    path: string;
    specifier: string;
    reason: string;
  }>;
  /** R4：common / utils 同名导出的存量例外 */
  commonUtilsDuplicates: Array<{ name: string; reason: string }>;
  /** R5：允许直连 `bun:sqlite` 的文件（应只剩包装本体） */
  sqliteDirectImports: Array<{ path: string; reason: string }>;
}

/** 边界门禁的规则号 */
export type BoundaryRule =
  | 'R1'
  | 'R2'
  | 'R3'
  | 'R4'
  | 'R5'
  | 'R6'
  | 'R7'
  | 'R8'
  // P1（2026-11-12）：sandbox 物理包（`packages/sandbox`）边界专用号
  | 'R9'
  // P1（2026-11-13）：channels 物理包（`packages/channels`）边界专用号
  | 'R10'
  // P1（2026-11-13）：query 物理包（`packages/query`）边界专用号
  | 'R11'
  // P1（2026-11-13）：skills 物理包（`packages/skills`）边界专用号
  | 'R12'
  // P1（2026-11-13）：tokenBudget 物理包（`packages/tokenBudget`）边界专用号
  | 'R13'
  // P1（2026-11-13）：vfs 物理包（`packages/vfs`）边界专用号
  | 'R14'
  // P1（2026-11-13）：compaction 物理包（`packages/compaction`）边界专用号
  | 'R15'
  // P1（2026-11-13）：workspaces 物理包（`packages/workspaces`）边界专用号
  | 'R16'
  // P1（2026-11-13）：docs 物理包（`packages/docs`）边界专用号
  | 'R17'
  // P1（2026-11-13）：plugin-sdk 物理包（`packages/plugin-sdk`）边界专用号
  | 'R18'
  // P1（2026-11-14）：governance 物理包（`packages/governance`）边界专用号
  | 'R19'
  // P1（2026-11-14）：dream 物理包（`packages/dream`）边界专用号
  | 'R20'
  // P1（2026-11-14）：evals 物理包（`packages/evals`）边界专用号
  | 'R21'
  // P1（2026-11-14）：proactive 物理包（`packages/proactive`）边界专用号
  | 'R22'
  // P1（2026-11-14）：project 物理包（`packages/project`）边界专用号
  | 'R23'
  // P1（2026-11-14）：subagent 物理包（`packages/subagent`）边界专用号
  | 'R24'
  // P1（2026-11-14）：resourceGovernor 物理包（`packages/resourceGovernor`）边界专用号
  | 'R25'
  // P1（2026-11-14）：tool 物理包（`packages/tool`）边界专用号
  | 'R26'
  // P1（2026-11-14）：context-engine 物理包（`packages/context-engine`）边界专用号
  | 'R27'
  // P1（2026-11-14）：buddy 物理包（`packages/buddy`）边界专用号
  | 'R28'
  // P4（2026-11-21）：tool-media 物理包（`packages/tool-media`）边界专用号
  | 'R29'
  // P4（2026-11-21）：tool-browser 物理包（`packages/tool-browser`）边界专用号
  | 'R30'
  // P4（2026-11-21）：tool-base 物理包（`packages/tool-base`）边界专用号
  | 'R31'
  // P4（2026-11-21）：tool-office 物理包（`packages/tool-office`）边界专用号
  | 'R32'
  // P4 续（2026-11-21）：tool-runtime 物理包（`packages/tool-runtime`）边界专用号
  | 'R33'
  // P4 续（2026-11-21）：tool-desktop 物理包（`packages/tool-desktop`）边界专用号
  | 'R34'
  // D 档（2026-11-22）：tool-code 物理包（`packages/tool-code`）边界专用号
  | 'R35'
  // E 档（2026-11-22）：tool-session 物理包（`packages/tool-session`）边界专用号
  | 'R36'
  // F 档（2026-11-22）：tool-task 物理包（`packages/tool-task`）边界专用号
  | 'R37'
  // G 档（2026-11-23）：tool-workspace 物理包（`packages/tool-workspace`）边界专用号
  | 'R38'
  // H 档（2026-11-23）：tool-agent 物理包（`packages/tool-agent`）边界专用号
  | 'R39'
  // I 档（2026-11-23）：tool-mcp 物理包（`packages/tool-mcp`）边界专用号
  | 'R40'
  // J 档（2026-11-23）：tool-web 物理包（`packages/tool-web`）边界专用号
  | 'R41'
  // 2026-12-08：office 业务包（`packages/office`）边界专用号
  | 'R42'
  // 2026-12-08：plugins 运行时包（`packages/plugins`）边界专用号
  | 'R43'
  // 2026-12-08：mcp 标准层包（`packages/mcp`）边界专用号
  | 'R44'
  // 2026-12-10：hooks 引擎包（`packages/hooks`）边界专用号（P1 拆包）
  | 'R45'
  // 2026-12-10：任务核心包（`packages/tasks`）边界专用号（P3-1 拆包）
  | 'R46'
  // 2026-12-10：Agent 运行时包（`packages/agent`）边界专用号（S5 期 1 拆包）
  | 'R47';

/** 单条规则的检查结论 */
export interface BoundaryReport {
  rule: BoundaryRule;
  title: string;
  violations: string[];
  hints: string[];
  checked: number;
}

/** R1 的一条顶层 I/O 命中 */
export interface TopLevelIoHit {
  path: string;
  line: number;
  /** 命中形态，如 `process.env` / `fs.readFileSync` */
  raw: string;
}

/** 层名 ⇒ 是否属于 infra 之上的层（infra 不得引用） */
const UPPER_LAYERS = new Set(['entry', 'ui', 'app', 'service']);

function reasonMissing(reason: string | undefined): boolean {
  return !reason || reason.trim().length < 2;
}

function createSource(file: SourceFile): ts.SourceFile {
  return ts.createSourceFile(
    file.path,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

// ─────────────────────────── 引用解析（R2 / R3 共用） ───────────────────────────

/**
 * 解析源码里的全部跨模块引用：静态 import / export-from / `import()` / `require()`。
 *
 * 动态导入的**非字面量参数**（模板拼接、变量）静态不可证 ⇒ `specifier` 记 `<动态表达式>`、
 * `resolved` 为 null，由 R3 按 fail-closed 报出（与 `lint-kernel-purity` 的 K02 同口径）。
 */
export function parseFileImports(file: SourceFile): ImportRef[] {
  const sf = createSource(file);
  const refs: ImportRef[] = [];
  const push = (
    specifier: string,
    node: ts.Node,
    kind: ImportRef['kind'],
    resolvable = true
  ): void => {
    refs.push({
      path: file.path,
      specifier,
      resolved: resolvable ? resolveSpecifier(file.path, specifier) : null,
      kind,
      unresolvable: !resolvable,
      line: lineOf(sf, node),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (ts.isStringLiteral(spec)) {
        push(
          spec.text,
          node,
          node.importClause?.isTypeOnly ? 'type' : 'static'
        );
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) {
        push(spec.text, node, node.isTypeOnly ? 'type' : 'static');
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      // `import x = require('…')` 走的是 require 分支，这里不重复计入
      return;
    }
    if (ts.isCallExpression(node)) {
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequire) && node.arguments.length > 0) {
        const arg = node.arguments[0]!;
        if (
          ts.isStringLiteral(arg) ||
          ts.isNoSubstitutionTemplateLiteral(arg)
        ) {
          push(arg.text, node, 'dynamic');
        } else {
          push('<动态表达式>', node, 'dynamic', false);
        }
        return;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return refs;
}

/** 说明符解析到的模块层；裸包 / 未登记模块返回 null */
function layerOf(
  resolved: string | null,
  layers: ReadonlyMap<string, string>
): { module: string; layer: string } | null {
  if (!resolved) return null;
  const module = resolved.split('/')[0]!;
  const layer = layers.get(module);
  return layer ? { module, layer } : null;
}

// ───────────────────────────── R1 模块顶层 I/O ─────────────────────────────

/**
 * 被视为"求值即触达 I/O"的内建模块根名。
 *
 * 判据取**绑定**而非函数名表：从这些模块导入的名字，只要在顶层被调用/实例化即算 I/O。
 * 这样 `readFile` / `open` / `execFile` 等新增 API 不会因漏登记而假绿。
 */
const IO_MODULE_ROOTS = new Set([
  'fs',
  'fs/promises',
  'child_process',
  'net',
  'http',
  'https',
  'dgram',
  'worker_threads',
  'sqlite',
]);

/** 延迟求值作用域：函数 / 类的方法与构造器 ⇒ 其内部不是"模块顶层" */
function isDeferredScope(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node)
  );
}

interface IoBindings {
  /** 具名导入 / 默认导入的本地名 */
  names: Set<string>;
  /** 命名空间导入（`import * as fs`） */
  namespaces: Set<string>;
}

function collectIoBindings(sf: ts.SourceFile): IoBindings {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier;
    if (!ts.isStringLiteral(spec)) continue;
    const bare = spec.text.replace(/^(node|bun):/, '');
    if (!IO_MODULE_ROOTS.has(bare.split('/')[0]!)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    } else {
      for (const el of bindings.elements) names.add(el.name.text);
    }
  }
  return { names, namespaces };
}

/** 调用的本地名是否来自 I/O 模块（`readFileSync` / `fs.readFileSync`） */
function ioCallee(expr: ts.Expression, bindings: IoBindings): string | null {
  if (ts.isIdentifier(expr) && bindings.names.has(expr.text)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = expr.expression;
    if (ts.isIdentifier(left) && bindings.namespaces.has(left.text)) {
      return `${left.text}.${expr.name.text}`;
    }
  }
  return null;
}

/**
 * R1：找出模块**顶层**的 I/O（函数 / 类体内不算）。
 *
 * 命中面：① `process.env` 成员访问；② 来自 fs / child_process / net / http(s) / dgram /
 * worker_threads / sqlite 的导入在顶层被调用或实例化。
 * 类体整体视为延迟求值（静态属性初始化亦不计），与 `lint-kernel-purity` 的"遇函数/类不下钻"一致。
 */
export function findTopLevelIo(file: SourceFile): TopLevelIoHit[] {
  const sf = createSource(file);
  const bindings = collectIoBindings(sf);
  const hits = new Map<string, TopLevelIoHit>();
  const add = (node: ts.Node, raw: string): void => {
    const line = lineOf(sf, node);
    const key = `${line}|${raw}`;
    if (!hits.has(key)) hits.set(key, { path: file.path, line, raw });
  };

  const visit = (node: ts.Node): void => {
    if (isDeferredScope(node)) return;
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      node.name.text === 'env'
    ) {
      add(node, 'process.env');
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      if (callee) {
        const name = ioCallee(callee, bindings);
        if (name) add(node, name);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return [...hits.values()];
}

/** R1：未登记的顶层 I/O ⇒ 违规；登记了但已不存在的 ⇒ 提示清理 */
export function compareTopLevelIo(
  files: readonly SourceFile[],
  allowlist: InfraBoundaryAllowlist
): BoundaryReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const allowed = new Map(allowlist.topLevelIo.map((e) => [e.path, e]));
  const hitPaths = new Set<string>();
  let checked = 0;

  for (const file of files) {
    for (const hit of findTopLevelIo(file)) {
      checked += 1;
      hitPaths.add(hit.path);
      if (allowed.has(hit.path)) continue;
      violations.push(
        `${hit.path}:${hit.line} 模块顶层执行 I/O \`${hit.raw}\` —— 副作用须移入显式 init() / 工厂函数` +
          '（确需留存请登记 .trae/architecture/infra-boundary-allowlist.json 的 topLevelIo）'
      );
    }
  }

  for (const entry of allowlist.topLevelIo) {
    if (reasonMissing(entry.reason)) {
      violations.push(`R1 白名单条目缺少理由：${entry.path}`);
      continue;
    }
    if (!hitPaths.has(entry.path)) {
      hints.push(`R1 白名单已无对应命中（请清理）：${entry.path}`);
    }
  }
  if (violations.length === 0) {
    hints.push(`顶层 I/O 命中 ${checked} 处，均已登记`);
  }
  return { rule: 'R1', title: '模块顶层禁止 I/O', violations, hints, checked };
}

// ─────────────────────── R2 security / permission 审批编排 ───────────────────────

/** R2 的扫描根（相对 `app/src`）：审批/安全原语模块 */
export const APPROVAL_MODULE_PREFIXES = ['security/', 'permission/'] as const;

/**
 * R2：security / permission 不得**运行时**引用上层模块。
 *
 * 只判运行时（`import type` 放行）：该边界防的是"审批流程编排下沉到 infra"，
 * 类型契约不影响运行时行为。静态与动态同一口径（隐藏的动态通道是 R00-003 的盲区）。
 */
export function compareApprovalOrchestration(
  files: readonly SourceFile[],
  layers: ReadonlyMap<string, string>,
  allowlist: InfraBoundaryAllowlist
): BoundaryReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const allowed = new Set(
    allowlist.approvalOrchestration.map((e) => `${e.path}|${e.specifier}`)
  );
  let checked = 0;

  for (const file of files) {
    if (!APPROVAL_MODULE_PREFIXES.some((p) => file.path.startsWith(p)))
      continue;
    for (const ref of parseFileImports(file)) {
      if (ref.kind === 'type') continue;
      const target = layerOf(ref.resolved, layers);
      if (!target || !UPPER_LAYERS.has(target.layer)) continue;
      checked += 1;
      if (allowed.has(`${ref.path}|${ref.specifier}`)) continue;
      violations.push(
        `${ref.path}:${ref.line} 引用上层模块「${target.module}」(layer=${target.layer}) —— ` +
          '审批编排属 app（chat/services/ToolExecutionService）；infra 只保留判定原语'
      );
    }
  }

  for (const entry of allowlist.approvalOrchestration) {
    if (reasonMissing(entry.reason)) {
      violations.push(
        `R2 白名单条目缺少理由：${entry.path} → ${entry.specifier}`
      );
    }
  }
  if (violations.length === 0) {
    hints.push(
      checked === 0
        ? 'security / permission 未引用上层模块'
        : `security / permission 的上层引用 ${checked} 条，均已登记`
    );
  }
  return {
    rule: 'R2',
    title: '审批编排不得下沉（security / permission）',
    violations,
    hints,
    checked,
  };
}

// ───────────────────────── R3 infra 动态导入上层 ─────────────────────────

/**
 * R3：infra 动态导入上层模块 —— 白名单清零目标。
 *
 * 静态跨层由 `lint:arch` R00-001 硬拦；动态导入是它的盲区（R00-003 只上报）。
 * 本规则把 infra 侧**可解析的上层目标**冻结为逐条白名单：新增必红，清掉一条就该删一条。
 * 参数非字面量（模板拼接 / 变量）的动态导入无法定位层，归 `lint:arch` R00-003 观测，此处只计数提示。
 */
export function compareDynamicInfraToApp(
  files: readonly SourceFile[],
  layers: ReadonlyMap<string, string>,
  allowlist: InfraBoundaryAllowlist
): BoundaryReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const allowed = new Set(
    allowlist.dynamicInfraToApp.map((e) => `${e.path}|${e.specifier}`)
  );
  const seen = new Set<string>();
  let checked = 0;
  let unresolvable = 0;

  for (const file of files) {
    for (const ref of parseFileImports(file)) {
      if (ref.kind !== 'dynamic') continue;
      // 非字面量参数：静态不可证，无法定位层 ⇒ 只计数（由 lint:arch R00-003 观测）
      if (ref.unresolvable) {
        unresolvable += 1;
        continue;
      }
      const target = layerOf(ref.resolved, layers);
      if (!target || !UPPER_LAYERS.has(target.layer)) continue;
      checked += 1;
      const key = `${ref.path}|${ref.specifier}`;
      if (allowed.has(key)) {
        seen.add(key);
        continue;
      }
      violations.push(
        `${ref.path}:${ref.line} 动态导入上层模块「${target.module}」(layer=${target.layer}) \`${ref.specifier}\` —— ` +
          '应改为经 spi 端口或由上层注入（R00-003 盲区）'
      );
    }
  }

  if (unresolvable > 0) {
    hints.push(
      `动态导入参数静态不可证 ${unresolvable} 处（不在本规则判定面，见 lint:arch R00-003）`
    );
  }

  for (const entry of allowlist.dynamicInfraToApp) {
    if (reasonMissing(entry.reason)) {
      violations.push(
        `R3 白名单条目缺少理由：${entry.path} → ${entry.specifier}`
      );
      continue;
    }
    if (!seen.has(`${entry.path}|${entry.specifier}`)) {
      hints.push(
        `R3 白名单已无对应导入（请清理，清零目标）：${entry.path} → ${entry.specifier}`
      );
    }
  }
  if (violations.length === 0 && checked > 0) {
    hints.push(`infra 动态上层导入 ${checked} 处，均已登记（目标归零）`);
  }
  return {
    rule: 'R3',
    title: 'infra 动态导入上层（白名单清零）',
    violations,
    hints,
    checked,
  };
}

// ────────────────────── R4 common / utils 重复导出 ──────────────────────

/**
 * 收集一个文件导出的名字（含 `export { a as b }` 与**导出命名空间内的**导出；
 * `export default` / `export … from` 不计 —— 后者是 barrel 转出，不构成第二份实现）。
 */
export function collectExportedNames(file: SourceFile): Set<string> {
  const sf = createSource(file);
  const names = new Set<string>();

  const exported = (node: ts.Node): boolean => {
    const modifiers = (
      node as ts.Node & { modifiers?: ts.NodeArray<ts.ModifierLike> }
    ).modifiers;
    return !!modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  };

  const scan = (statements: ts.NodeArray<ts.Statement>): void => {
    for (const stmt of statements) {
      if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name &&
        exported(stmt)
      ) {
        names.add(stmt.name.text);
        continue;
      }
      if (ts.isVariableStatement(stmt) && exported(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
        }
        continue;
      }
      if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier) {
        const clause = stmt.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          for (const el of clause.elements) names.add(el.name.text);
        }
        continue;
      }
      // `export namespace StringUtils { export function trim() {} }`：
      // 命名空间内的导出同样可从模块外触达（`StringUtils.trim`），必须计入
      if (ts.isModuleDeclaration(stmt) && exported(stmt)) {
        const body = stmt.body;
        if (body && ts.isModuleBlock(body)) scan(body.statements);
      }
    }
  };

  scan(sf.statements);
  return names;
}

/** R4：common 与 utils 的同名顶层导出 ⇒ 双轨实现（新增必红） */
export function compareCommonUtilsDuplicates(
  commonFiles: readonly SourceFile[],
  utilsFiles: readonly SourceFile[],
  allowlist: InfraBoundaryAllowlist
): BoundaryReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const allowed = new Map(
    allowlist.commonUtilsDuplicates.map((e) => [e.name, e])
  );

  const index = (files: readonly SourceFile[]): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    for (const file of files) {
      for (const name of collectExportedNames(file)) {
        const list = map.get(name) ?? [];
        list.push(file.path);
        map.set(name, list);
      }
    }
    return map;
  };
  const common = index(commonFiles);
  const utils = index(utilsFiles);

  const duplicated = [...common.keys()]
    .filter((name) => utils.has(name))
    .sort();

  for (const name of duplicated) {
    if (allowed.has(name)) continue;
    violations.push(
      `同名导出「${name}」同时存在于 ${common.get(name)!.join(', ')} 与 ${utils.get(name)!.join(', ')}` +
        ' —— infra 双包只允许一份实现（CS01 归一化；确需并存请登记 commonUtilsDuplicates）'
    );
  }

  for (const entry of allowlist.commonUtilsDuplicates) {
    if (reasonMissing(entry.reason)) {
      violations.push(`R4 白名单条目缺少理由：${entry.name}`);
      continue;
    }
    if (!duplicated.includes(entry.name)) {
      hints.push(`R4 白名单已无同名导出（请清理）：${entry.name}`);
    }
  }
  if (violations.length === 0) {
    hints.push(
      duplicated.length === 0
        ? 'common / utils 无同名导出'
        : `同名导出 ${duplicated.length} 个，均已登记`
    );
  }
  return {
    rule: 'R4',
    title: 'common / utils 重复导出',
    violations,
    hints,
    checked: duplicated.length,
  };
}

// ─────────────────── R5 DB 驱动唯一入口（bun:sqlite） ───────────────────

/**
 * R5：`bun:sqlite` 只允许由包装本体（`external/sqlite3.ts`）直连。
 *
 * 为什么：包装层统一了 PRAGMA（`journal_mode=WAL` / `busy_timeout` / `temp_store`）与慢查询插桩；
 * 绕过它意味着"这条连接没有这些设置"，故障时最难归因（台账 D-241 的由来）。
 *
 * 判据只看**真实导入**（`from 'bun:sqlite'` / `require('bun:sqlite')` / `import('bun:sqlite')`）；
 * 注释提及与 `require.resolve('bun:sqlite')`（运行时能力探测）不算。扫描前按字面量预筛，
 * 未提及的文件零解析成本。
 */
export const SQLITE_SPECIFIER = 'bun:sqlite';
export function compareDirectSqliteImports(
  files: readonly SourceFile[],
  allowlist: InfraBoundaryAllowlist
): BoundaryReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const allowed = new Map(
    allowlist.sqliteDirectImports.map((e) => [e.path, e])
  );
  const seen = new Set<string>();
  let checked = 0;

  for (const file of files) {
    if (!file.content.includes(SQLITE_SPECIFIER)) continue;
    for (const ref of parseFileImports(file)) {
      if (ref.specifier !== SQLITE_SPECIFIER) continue;
      checked += 1;
      seen.add(file.path);
      if (allowed.has(file.path)) continue;
      violations.push(
        `${file.path}:${ref.line} 直连 \`bun:sqlite\` —— 请改用 \`@openliri/infra/external\` 的 openBunDatabase() / Database` +
          '（统一 PRAGMA 与慢查询插桩；台账 D-241）'
      );
    }
  }

  for (const entry of allowlist.sqliteDirectImports) {
    if (reasonMissing(entry.reason)) {
      violations.push(`R5 白名单条目缺少理由：${entry.path}`);
      continue;
    }
    if (!seen.has(entry.path)) {
      hints.push(`R5 白名单已无对应直连（请清理）：${entry.path}`);
    }
  }
  if (violations.length === 0) {
    hints.push(
      `bun:sqlite 直连 ${checked} 处，均在白名单内（目标：仅包装本体）`
    );
  }
  return {
    rule: 'R5',
    title: 'DB 驱动唯一入口（bun:sqlite）',
    violations,
    hints,
    checked,
  };
}

// ───────────────────────────── R7：层内环棘轮（2026-11-01） ─────────────────────────────

/** R7 基线：当前已知处于环（SCC>1）中的 infra 模块名 */
export interface InfraCycleBaseline {
  note?: string;
  /** 基线成员（只许缩小；新成员进入环即违规） */
  scc: string[];
}

/**
 * 求 infra 层内**强连通分量**成员（Tarjan；只返回 size>1 的成员，平铺成集合）。
 * `edges` 只应包含 infra→infra 的边。
 */
export function findInfraCycleMembers(
  edges: ReadonlyArray<{ from: string; to: string }>,
  modules: readonly string[]
): string[] {
  const g = new Map<string, string[]>();
  for (const m of modules) g.set(m, []);
  for (const e of edges) {
    const list = g.get(e.from);
    if (list && g.has(e.to) && e.from !== e.to) list.push(e.to);
  }

  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result = new Set<string>();

  const dfs = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of g.get(v) ?? []) {
      if (!idx.has(w)) {
        dfs(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) as number, idx.get(w) as number));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) for (const c of comp) result.add(c);
    }
  };

  for (const m of modules) if (!idx.has(m)) dfs(m);
  return [...result].sort();
}

/**
 * R7：层内环**棘轮**（只许缩小）。
 *
 * 动机：`config ↔ error` 只是表象 —— 2026-11-01 实测 infra 内部是一个
 * **15 模块的强连通分量**（config/error/monitoring/constants/utils/… 互相可达），
 * 任何"抽一个模块成包"的尝试都会撞上环。解环需分步推进，因此用棘轮锁住已有战果：
 * 新模块进入环 ⇒ 红；某模块离开环 ⇒ 提示下调基线。
 */
export function compareInfraCycles(
  cycleMembers: readonly string[],
  baseline: InfraCycleBaseline | null
): BoundaryReport {
  if (!baseline || !Array.isArray(baseline.scc)) {
    return {
      rule: 'R7',
      title: 'infra 层内环棘轮（SCC 只许缩小）',
      violations: [
        '缺少环基线（.trae/architecture/infra-cycle-baseline.json，fail-closed）',
      ],
      hints: [],
      checked: cycleMembers.length,
    };
  }
  const known = new Set(baseline.scc);
  const current = new Set(cycleMembers);
  const joined = cycleMembers.filter((m) => !known.has(m));
  const left = baseline.scc.filter((m) => !current.has(m)).sort();

  const violations = joined.map(
    (m) =>
      `模块 ${m} **新进入** infra 层内环（当前环成员 ${cycleMembers.length} 个）`
  );
  const hints = [
    `当前环成员 ${cycleMembers.length} 个（基线 ${baseline.scc.length} 个）`,
    ...(left.length > 0
      ? [`已离开环：${left.join(',')} ⇒ 可下调基线（解锁的成果请同步更新基线）`]
      : []),
  ];
  return {
    rule: 'R7',
    title: 'infra 层内环棘轮（SCC 只许缩小）',
    violations,
    hints,
    checked: cycleMembers.length,
  };
}

/** R6 输入：包内文件路径按**仓库相对** POSIX（如 `packages/infra/src/external/x.ts`） */
export interface InfraPackageBoundaryInput {
  /** `packages/<pkg>/src/**` 下的生产文件（path = 仓库相对 POSIX） */
  packageFiles: readonly SourceFile[];
  /** `app/src/**` 下的生产文件（path = 相对 `app/src` 的 POSIX） */
  appFiles: readonly SourceFile[];
  /** 模块名 → 层 */
  layerOf: ReadonlyMap<string, string>;
  /** 报告规则号（默认 `R6`；service 包用 `R8` 以便与 infra 报告区分） */
  rule?: BoundaryRule;
  /** 包名（`packages/<name>` 与 `@openliri/<name>/` 前缀；默认 `infra`） */
  packageName?: string;
  /** 包自身所属层（app 侧别名归属校验；默认 `infra`） */
  packageLayer?: string;
  /** 包内不得依赖的层（默认 infra 口径：entry/ui/app/service/core 全禁） */
  forbiddenLayers?: ReadonlySet<string>;
  /** 允许的 core 目标（默认仅 `types`） */
  allowedCoreTargets?: ReadonlySet<string>;
}

/** 不能被 infra 包依赖的层（core 只允许依赖 core；entry/ui/app/service 更是倒挂） */
const PACKAGE_FORBIDDEN_TARGET_LAYERS = new Set([
  'entry',
  'ui',
  'app',
  'service',
  'core',
]);

/**
 * P6（2026-11-01）：包内**唯一**允许的 core 目标 —— `types`。
 *
 * `types` 是纯类型中心（零出向依赖、编译期擦除、无值导出）⇒ infra→core 本就是层序中的合法方向，
 * 此前一律禁 core 只是因为它物理仍在 `app/src`。按**模块名精确放行**，其余 core 模块照旧禁。
 */
const PACKAGE_ALLOWED_CORE_TARGETS = new Set(['types']);

/** 以「包内相对路径」为基准解析相对引用；`escapes` 表示爬出了包根 */
function resolveRelative(
  fromFile: string,
  spec: string
): { path: string; escapes: boolean } {
  const out = fromFile.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return { path: spec, escapes: true };
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return { path: out.join('/'), escapes: false };
}

/**
 * R6：**infra 物理包边界**（`packages/infra/src`）。
 *
 * 动机（实证）：把 `external` 实际迁到 `packages/infra` 后，`lint:arch` R00-001 与 R1–R5 都**不再扫描**
 * 该目录 —— 在包里写 `import … from '@modules/chat/…'` 也能全绿（2026-11-01 负向自证实测）。
 * R6 把这条边界显式化，且**包内相对路径逃逸到 `app/`** 同样算违规（绕过别名的最短路径）。
 *
 * 判据：
 *   ① 包内 `@modules/<m>` ⇒ `<m>` 必须已登记，且层 ∈ {infra}（core 也不允许：core 只依赖 core）；
 *   ② 包内相对路径解析后落在 `app/` 下 ⇒ 违规（逃逸）；
 *   ③ app 侧 `@openliri/infra/<m>` ⇒ `<m>` 必须登记为 infra；且 core 层不得依赖 infra。
 */
export function compareInfraPackageBoundary(
  input: InfraPackageBoundaryInput
): BoundaryReport {
  const pkgName = input.packageName ?? 'infra';
  const pkgLayer = input.packageLayer ?? 'infra';
  const rule = input.rule ?? 'R6';
  const forbidden = input.forbiddenLayers ?? PACKAGE_FORBIDDEN_TARGET_LAYERS;
  const allowedCore = input.allowedCoreTargets ?? PACKAGE_ALLOWED_CORE_TARGETS;
  const violations: string[] = [];
  const hints = [
    `R6 判据见 .trae/specs/infra-layer-boundary-contract.md §5：${pkgName} 包只暴露能力，不得依赖上层`,
    `包内请用 \`@modules/<同层模块>\` 或 \`@openliri/kernel/...\`；禁止相对路径跳进 \`app/\``,
  ];
  let checked = 0;

  for (const file of input.packageFiles) {
    for (const ref of parseFileImports(file)) {
      const spec = ref.specifier;
      if (spec.startsWith('@modules/')) {
        checked += 1;
        const target = spec.slice('@modules/'.length).split('/')[0] ?? '';
        const layer = input.layerOf.get(target);
        if (!layer) {
          violations.push(
            `${file.path}:${ref.line} 依赖未登记模块 @modules/${target}（${pkgName} 包只允许依赖已登记的同层模块）`
          );
          continue;
        }
        if (forbidden.has(layer) && !(layer === 'core' && allowedCore.has(target))) {
          violations.push(
            `${file.path}:${ref.line} ${pkgName} 包依赖 ${layer} 层模块 @modules/${target}（倒挂）`
          );
        }
        continue;
      }
      if (spec.startsWith('.')) {
        checked += 1;
        const rel = resolveRelative(file.path, spec);
        // P13（2026-11-01）：原判据是 `split('/').includes('app')` —— 把**包内子目录名为 app** 的
        // 合法相对引用（如 `state/app/AppLifecycle.ts` 的 `./AppStateMachine`）误判为逃逸。
        // 逃逸只可能是「包内相对路径解析后**首段**为 app」，故收窄为首段判定。
        const intoApp = rel.path.split('/')[0] === 'app';
        if (rel.escapes || intoApp) {
          violations.push(
            `${file.path}:${ref.line} 相对路径逃逸出 ${pkgName} 包：${spec}（→ ${rel.path}）`
          );
        }
      }
    }
  }

  // 2026-12-08：若**包名本身**已登记层（tool-agent / office / plugins 等），
  // `@openliri/<pkg>/sub/...` 一律按该包判定；否则（如 `infra` 本身不在模块表）
  // 退回取子路径首段（`@openliri/infra/monitoring` ⇒ `monitoring`）。
  const aliasPrefix = `@openliri/${pkgName}`;
  const packageItselfRegistered = input.layerOf.has(pkgName);
  for (const file of input.appFiles) {
    for (const ref of parseFileImports(file)) {
      const spec = ref.specifier;
      if (spec !== aliasPrefix && !spec.startsWith(`${aliasPrefix}/`)) continue;
      checked += 1;
      const sub = spec === aliasPrefix ? '' : spec.slice(aliasPrefix.length + 1);
      const target = packageItselfRegistered
        ? pkgName
        : (sub.split('/')[0] ?? '');
      if (!target) continue;
      const targetLayer = input.layerOf.get(target);
      if (targetLayer !== pkgLayer) {
        violations.push(
          `${file.path}:${ref.line} ${spec} 所属包未登记为 ${pkgLayer}（实际：${targetLayer ?? '未登记'}）`
        );
        continue;
      }
      const importerModule = file.path.split('/')[0] ?? '';
      if (input.layerOf.get(importerModule) === 'core') {
        violations.push(
          `${file.path}:${ref.line} core 层不得依赖 ${pkgName} 包（${spec}）`
        );
      }
    }
  }

  return {
    rule,
    title: `${pkgName} 物理包边界（packages/${pkgName}）`,
    violations,
    hints,
    checked,
  };
}
