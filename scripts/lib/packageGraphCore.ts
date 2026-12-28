import ts from 'typescript';

export interface PackageImportFile {
  /** 仓库相对 POSIX 路径，例如 packages/agent/src/agent.ts */
  file: string;
  text: string;
}

export interface PackageEdgeHit {
  from: string;
  to: string;
  runtime: number;
  typeOnly: number;
  files?: string[];
}

export interface PackageGraphBaselineCycleEntry {
  packages: string[];
  reason: string;
  issue: number | string;
  expiresAt: string;
}

export interface PackageGraphBaseline {
  version: number;
  note: string;
  generatedAt: string;
  reason: string;
  runtimeCycles: PackageGraphBaselineCycleEntry[];
  typeInclusiveCycles: PackageGraphBaselineCycleEntry[];
  undeclaredDependencies: string[];
}

export interface PackageGraphActual {
  runtimeCycles: string[][];
  typeInclusiveCycles: string[][];
  edges: PackageEdgeHit[];
  declared: Map<string, Set<string>>;
}

export interface PackageGraphReport {
  violations: string[];
  hints: string[];
}

/**
 * 按 TypeScript AST 提取 `packages/*` 之间的真实包级依赖（仅 `@openliri/<pkg>`）。
 * 注释与字符串中的提及不会计入；带显式 `type` 语义的 `import type` / `export type` /
 * 全 `type` 具名导入归为 type-only，其余（含动态 import/require；无类型信息的
 * `import { SomeType }` 保守按 runtime 计）归为 runtime。
 */
export function extractPackageImports(
  files: PackageImportFile[],
  packagesByDir: Map<string, string>
): PackageEdgeHit[] {
  const known = new Set(packagesByDir.values());
  const agg = new Map<string, PackageEdgeHit>();

  const resolveTarget = (specifier: string): string | null => {
    if (!specifier.startsWith('@openliri/')) return null;
    const seg = specifier.slice('@openliri/'.length).split('/')[0];
    if (!seg) return null;
    const name = `@openliri/${seg}`;
    return known.has(name) ? name : null;
  };

  for (const { file, text } of files) {
    const parts = file.split('/');
    const pkgDir = parts[0] === 'packages' ? parts[1] : undefined;
    if (!pkgDir) continue;
    const from = packagesByDir.get(pkgDir);
    if (!from) continue;

    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );

    const record = (specifier: string, typeOnly: boolean): void => {
      const to = resolveTarget(specifier);
      if (!to || to === from) return;
      const key = `${from} -> ${to}`;
      let hit = agg.get(key);
      if (!hit) {
        hit = { from, to, runtime: 0, typeOnly: 0, files: [] };
        agg.set(key, hit);
      }
      if (typeOnly) hit.typeOnly += 1;
      else hit.runtime += 1;
      if (hit.files && !hit.files.includes(file)) hit.files.push(file);
    };

    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const c = node.importClause;
        let typeOnly = false;
        if (c) {
          if (c.isTypeOnly) typeOnly = true;
          else if (!c.name && c.namedBindings) {
            if (
              ts.isNamedImports(c.namedBindings) &&
              c.namedBindings.elements.length > 0 &&
              c.namedBindings.elements.every((e) => e.isTypeOnly)
            ) {
              typeOnly = true;
            }
          }
        }
        record(node.moduleSpecifier.text, typeOnly);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        let typeOnly = node.isTypeOnly;
        if (!typeOnly && node.exportClause) {
          if (
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((e) => e.isTypeOnly)
          ) {
            typeOnly = true;
          }
        }
        record(node.moduleSpecifier.text, typeOnly);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        record(node.moduleReference.expression.text, node.isTypeOnly);
      } else if (ts.isCallExpression(node)) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            record(arg.text, false);
          } else if (
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'
          ) {
            record(arg.text, false);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return [...agg.values()].sort((a, b) =>
    `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`)
  );
}

/** 返回所有强连通分量（节点数 > 1），每个分量内包名排序、分量整体按字典序排序。 */
export function findPackageCycles(
  edges: PackageEdgeHit[],
  mode: 'runtime' | 'type-inclusive'
): string[][] {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    const include =
      mode === 'runtime' ? e.runtime > 0 : e.runtime + e.typeOnly > 0;
    if (!include || e.from === e.to) continue;
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    adj.get(e.from)!.add(e.to);
    if (!adj.has(e.to)) adj.set(e.to, new Set());
  }

  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, indices.get(w)!));
      }
    }

    if (low.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) {
        components.push(comp.sort((a, b) => a.localeCompare(b)));
      }
    }
  };

  for (const node of [...adj.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!indices.has(node)) strongConnect(node);
  }

  return components.sort((a, b) =>
    a.join('|').localeCompare(b.join('|'))
  );
}

function cycleKey(packages: string[]): string {
  return [...packages].sort((a, b) => a.localeCompare(b)).join('|');
}

function compareCycles(
  kindLabel: string,
  actual: string[][],
  baselineEntries: PackageGraphBaselineCycleEntry[],
  today: string,
  report: PackageGraphReport
): void {
  const baseByKey = new Map<string, PackageGraphBaselineCycleEntry>();
  for (const entry of baselineEntries) {
    baseByKey.set(cycleKey(entry.packages), entry);
  }
  const actualKeys = new Set<string>();
  for (const comp of actual) {
    const key = cycleKey(comp);
    actualKeys.add(key);
    const sorted = [...comp].sort((a, b) => a.localeCompare(b));
    const entry = baseByKey.get(key);
    if (!entry) {
      report.violations.push(
        `新增${kindLabel}环: ${sorted.join(' -> ')}（请打破环；如系存量请 ` +
          `--update --reason 显式登记并设置到期日）`
      );
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expiresAt ?? '')) {
      report.violations.push(
        `${kindLabel}环基线缺少合法 expiresAt（YYYY-MM-DD，fail-closed）: ${sorted.join(' -> ')}`
      );
    } else if (entry.expiresAt < today) {
      report.violations.push(
        `${kindLabel}环基线已过期 (${entry.expiresAt}): ${sorted.join(' -> ')}`
      );
    }
  }
  for (const [key, entry] of baseByKey) {
    if (!actualKeys.has(key)) {
      report.hints.push(
        `基线中的${kindLabel}环已消失，可下调基线: ${entry.packages.join(' -> ')}`
      );
    }
  }
}

export function comparePackageGraph(
  actual: PackageGraphActual,
  baseline: PackageGraphBaseline | null | undefined,
  today: string
): PackageGraphReport {
  const report: PackageGraphReport = { violations: [], hints: [] };
  if (!baseline) {
    report.violations.push(
      '缺少基线 .trae/architecture/package-graph-baseline.json（fail-closed）'
    );
    return report;
  }
  compareCycles(
    '运行时',
    actual.runtimeCycles,
    baseline.runtimeCycles ?? [],
    today,
    report
  );
  compareCycles(
    '类型包含',
    actual.typeInclusiveCycles,
    baseline.typeInclusiveCycles ?? [],
    today,
    report
  );

  const baseUndeclared = new Set(baseline.undeclaredDependencies ?? []);
  const actualUndeclared = new Set<string>();
  for (const edge of actual.edges) {
    const key = `${edge.from} -> ${edge.to}`;
    if (actual.declared.get(edge.from)?.has(edge.to)) continue;
    actualUndeclared.add(key);
    if (!baseUndeclared.has(key)) {
      report.violations.push(
        `新增未声明跨包依赖: ${key}（请补齐 package.json dependencies，` +
          `或登记基线并说明理由）`
      );
    }
  }
  for (const key of baseUndeclared) {
    if (!actualUndeclared.has(key)) {
      report.hints.push(`基线中的未声明依赖已消失，可下调基线: ${key}`);
    }
  }

  return report;
}
