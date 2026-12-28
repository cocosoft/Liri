const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 从 ESLint 结果绝对路径推导仓库内的 `packages/<dir>`（按仓库相对路径，避免绝对路径
 * 祖先目录本身含 `packages` 段时误匹配，例如 `D:/work/packages/PY_APP/...`）。
 * 路径统一转 `/` 后比较，保证 Windows 反斜杠路径在任意平台可识别。
 */
export function packageDirFromResultPath(
  repoRoot: string,
  filePath: string
): string | null {
  const root = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const target = filePath.replace(/\\/g, '/');
  if (!target.startsWith(`${root}/`)) return null;
  const rel = target.slice(root.length + 1);
  const m = /^packages\/([^/]+)\//.exec(rel);
  return m ? m[1]! : null;
}

export interface EslintRuleCount {
  errors: number;
  warnings: number;
}

export interface EslintLegacyPackageEntry {
  errors: number;
  warnings: number;
  rules: Record<string, EslintRuleCount>;
}

export interface EslintLegacyBaseline {
  version: number;
  note: string;
  generatedAt: string;
  reason: string;
  expiresAt: string;
  packages: Record<string, EslintLegacyPackageEntry>;
}

export interface EslintCoverageInput {
  packages: string[];
  /** 存在于 app/ 下的 eslint.<name>.config.js 文件名集合 */
  configFiles: Set<string>;
  /** app/eslint.packages.config.js 全文 */
  aggregateConfigText: string;
  /** app/package.json#scripts['lint:packages'] */
  lintPackagesScript: string;
  legacyBaseline: EslintLegacyBaseline | null;
  today: string;
}

export interface EslintCoverageReport {
  violations: string[];
  hints: string[];
  strictPackages: string[];
  legacyPackages: string[];
}

/**
 * 结构覆盖：每个 packages/* 必须有独立 eslint.<pkg>.config.js、被聚合配置引用，
 * 且属于「lint:packages 严格集合」或「legacy 基线（存量棘轮，带到期日）」之一。
 */
export function analyzeEslintCoverage(
  input: EslintCoverageInput
): EslintCoverageReport {
  const violations: string[] = [];
  const hints: string[] = [];
  const strictPackages: string[] = [];
  const legacyPackages: string[] = [];
  const legacySet = new Set(Object.keys(input.legacyBaseline?.packages ?? {}));

  if (input.legacyBaseline) {
    if (!ISO_DATE_RE.test(input.legacyBaseline.expiresAt ?? '')) {
      violations.push(
        'ESLint legacy 基线缺少合法 expiresAt（YYYY-MM-DD，fail-closed）'
      );
    } else if (input.legacyBaseline.expiresAt < input.today) {
      violations.push(
        `ESLint legacy 基线已过期 (${input.legacyBaseline.expiresAt} < ${input.today})：需清偿存量或重新评审`
      );
    }
  }

  for (const pkg of input.packages) {
    const configName = `eslint.${pkg}.config.js`;
    if (!input.configFiles.has(configName)) {
      violations.push(`缺少 ESLint 配置: app/${configName}`);
    }
    if (!input.aggregateConfigText.includes(`./${configName}`)) {
      violations.push(
        `app/eslint.packages.config.js 未引用 ${configName}（覆盖缺口）`
      );
    }
    const isStrict = input.lintPackagesScript.includes(`packages/${pkg}/src`);
    if (isStrict) {
      strictPackages.push(pkg);
    } else if (legacySet.has(pkg)) {
      legacyPackages.push(pkg);
    } else {
      violations.push(
        `packages/${pkg} 未被 ESLint 覆盖：不在 lint:packages 严格集合，也不在 eslint-legacy-baseline`
      );
    }
  }

  for (const pkg of legacySet) {
    if (!input.packages.includes(pkg)) {
      hints.push(`legacy 基线中的包已不存在，可下调基线: ${pkg}`);
    }
  }

  return { violations, hints, strictPackages, legacyPackages };
}

/**
 * legacy 包存量棘轮：按包/规则的 error/warning 计数不得高于基线；基线过期 fail-closed。
 */
export function compareLegacyFindings(
  actual: Record<string, EslintLegacyPackageEntry>,
  baseline: EslintLegacyBaseline,
  today: string
): { violations: string[]; hints: string[] } {
  const violations: string[] = [];
  const hints: string[] = [];
  if (!ISO_DATE_RE.test(baseline.expiresAt ?? '')) {
    violations.push(
      'ESLint legacy 基线缺少合法 expiresAt（YYYY-MM-DD，fail-closed）'
    );
  } else if (baseline.expiresAt < today) {
    violations.push(
      `ESLint legacy 基线已过期 (${baseline.expiresAt} < ${today})：需清偿存量或重新评审`
    );
  }
  for (const [pkg, actualEntry] of Object.entries(actual)) {
    const baseEntry = baseline.packages[pkg];
    if (!baseEntry) {
      violations.push(
        `新增 legacy 包未登记 ESLint 基线: packages/${pkg}（请先评估并登记）`
      );
      continue;
    }
    if (actualEntry.errors > baseEntry.errors) {
      violations.push(
        `packages/${pkg} ESLint errors 增长: ${baseEntry.errors} → ${actualEntry.errors}`
      );
    }
    if (actualEntry.warnings > baseEntry.warnings) {
      violations.push(
        `packages/${pkg} ESLint warnings 增长: ${baseEntry.warnings} → ${actualEntry.warnings}`
      );
    }
    for (const [rule, ac] of Object.entries(actualEntry.rules)) {
      const bc = baseEntry.rules[rule] ?? { errors: 0, warnings: 0 };
      if (ac.errors > bc.errors) {
        violations.push(
          `packages/${pkg} 规则 ${rule} errors 增长: ${bc.errors} → ${ac.errors}`
        );
      }
      if (ac.warnings > bc.warnings) {
        violations.push(
          `packages/${pkg} 规则 ${rule} warnings 增长: ${bc.warnings} → ${ac.warnings}`
        );
      }
      if (ac.errors < bc.errors || ac.warnings < bc.warnings) {
        hints.push(
          `packages/${pkg} 规则 ${rule} 已下降（${bc.errors}/${bc.warnings} → ${ac.errors}/${ac.warnings}），可下调基线`
        );
      }
    }
    for (const [rule, bc] of Object.entries(baseEntry.rules)) {
      const ac = actualEntry.rules[rule] ?? { errors: 0, warnings: 0 };
      if (
        ac.errors === 0 &&
        ac.warnings === 0 &&
        (bc.errors > 0 || bc.warnings > 0)
      ) {
        hints.push(
          `packages/${pkg} 规则 ${rule} 已清零（原 ${bc.errors}/${bc.warnings}），可下调基线`
        );
      }
    }
  }
  for (const pkg of Object.keys(baseline.packages)) {
    if (!(pkg in actual)) {
      hints.push(
        `legacy 基线中的包未参与本次检查，可复核/下调: packages/${pkg}`
      );
    }
  }
  return { violations, hints };
}
