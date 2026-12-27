/**
 * P0-4 (#78)：ESLint 包覆盖元门禁核心判定测试。
 *
 * 覆盖口径：
 * - 45 个物理包都必须有 `app/eslint.<pkg>.config.js` 且被 `eslint.packages.config.js` 引用；
 * - 每个包要么在 `lint:packages` 严格集合（0 error 阻断），要么在 legacy 基线中（存量棘轮，带到期日）；
 * - legacy 包的新增 error/warning（按规则计数）或基线过期均 fail-closed。
 */
import { describe, expect, it } from 'bun:test';
import {
  analyzeEslintCoverage,
  compareLegacyFindings,
  packageDirFromResultPath,
  type EslintLegacyBaseline,
} from '../../../scripts/lib/eslintCoverageCore';

const baseline = (
  overrides: Partial<EslintLegacyBaseline> = {}
): EslintLegacyBaseline => ({
  version: 1,
  note: 'test',
  generatedAt: '2026-12-27T00:00:00.000Z',
  reason: 'test',
  expiresAt: '2099-12-31',
  packages: {
    c: {
      errors: 2,
      warnings: 1,
      rules: {
        'prettier/prettier': { errors: 2, warnings: 0 },
        complexity: { errors: 0, warnings: 1 },
      },
    },
  },
  ...overrides,
});

describe('analyzeEslintCoverage', () => {
  const baseInput = {
    packages: ['a', 'b', 'c'],
    configFiles: new Set([
      'eslint.a.config.js',
      'eslint.b.config.js',
      'eslint.c.config.js',
    ]),
    aggregateConfigText: [
      "import cfg_a from './eslint.a.config.js';",
      "import cfg_b from './eslint.b.config.js';",
      "import cfg_c from './eslint.c.config.js';",
      'export default [...cfg_a, ...cfg_b, ...cfg_c];',
    ].join('\n'),
    lintPackagesScript:
      'node eslint --config app/eslint.packages.config.js packages/a/src packages/b/src --ext .ts',
    legacyBaseline: baseline(),
    today: '2026-12-27',
  };

  it('严格包 + legacy 包合计覆盖全部包，且配置/引用齐全 ⇒ 通过', () => {
    const r = analyzeEslintCoverage(baseInput);
    expect(r.violations).toEqual([]);
    expect(r.strictPackages).toEqual(['a', 'b']);
    expect(r.legacyPackages).toEqual(['c']);
  });

  it('缺少配置 / 聚合配置未引用 / 未被任何集合覆盖 ⇒ 违规', () => {
    const r = analyzeEslintCoverage({
      ...baseInput,
      packages: [...baseInput.packages, 'd'],
      configFiles: new Set(['eslint.a.config.js', 'eslint.c.config.js']),
      aggregateConfigText:
        "import cfg_a from './eslint.a.config.js';\nexport default [...cfg_a];",
    });
    expect(r.violations.some((v) => v.includes('缺少 ESLint 配置'))).toBe(true);
    expect(r.violations.some((v) => v.includes('未引用'))).toBe(true);
    expect(r.violations.some((v) => v.includes('packages/d'))).toBe(true);
  });

  it('legacy 基线过期 ⇒ 违规（fail-closed）', () => {
    const r = analyzeEslintCoverage({
      ...baseInput,
      legacyBaseline: baseline({ expiresAt: '2026-01-01' }),
    });
    expect(r.violations.some((v) => v.includes('已过期'))).toBe(true);
  });

  it('legacy 基线缺失 ⇒ 未被 lint:packages 覆盖的包违规', () => {
    const r = analyzeEslintCoverage({
      ...baseInput,
      legacyBaseline: null,
    });
    expect(r.violations.some((v) => v.includes('packages/c'))).toBe(true);
  });
});

describe('compareLegacyFindings', () => {
  it('不高于基线 ⇒ 通过；下降给提示', () => {
    const r = compareLegacyFindings(
      {
        c: {
          errors: 2,
          warnings: 1,
          rules: {
            'prettier/prettier': { errors: 2, warnings: 0 },
            complexity: { errors: 0, warnings: 1 },
          },
        },
      },
      baseline(),
      '2026-12-27'
    );
    expect(r.violations).toEqual([]);

    const shrunk = compareLegacyFindings(
      {
        c: {
          errors: 1,
          warnings: 0,
          rules: { 'prettier/prettier': { errors: 1, warnings: 0 } },
        },
      },
      baseline(),
      '2026-12-27'
    );
    expect(shrunk.violations).toEqual([]);
    expect(shrunk.hints.length).toBeGreaterThan(0);
  });

  it('新增规则 / 规则计数增长 ⇒ 违规', () => {
    const r = compareLegacyFindings(
      {
        c: {
          errors: 3,
          warnings: 1,
          rules: {
            'prettier/prettier': { errors: 2, warnings: 0 },
            complexity: { errors: 0, warnings: 1 },
            'no-console': { errors: 1, warnings: 0 },
          },
        },
      },
      baseline(),
      '2026-12-27'
    );
    expect(r.violations.some((v) => v.includes('no-console'))).toBe(true);
    expect(r.violations.some((v) => v.includes('errors'))).toBe(true);
  });

  it('legacy 基线过期 ⇒ 违规', () => {
    const r = compareLegacyFindings(
      {
        c: {
          errors: 0,
          warnings: 0,
          rules: {},
        },
      },
      baseline({ expiresAt: '2026-01-01' }),
      '2026-12-27'
    );
    expect(r.violations.some((v) => v.includes('已过期'))).toBe(true);
  });
});

describe('packageDirFromResultPath', () => {
  it('仓库祖先路径含 packages 段时仍按仓库相对路径识别包名', () => {
    const repo = 'D:/work/packages/PY_APP';
    expect(
      packageDirFromResultPath(
        repo,
        'D:/work/packages/PY_APP/packages/infra/src/a.ts'
      )
    ).toBe('infra');
    expect(
      packageDirFromResultPath(
        repo,
        'D:/work/packages/PY_APP/packages/service/src/b.ts'
      )
    ).toBe('service');
  });

  it('Windows 反斜杠路径同样识别；仓库外/非 packages 内返回 null', () => {
    expect(
      packageDirFromResultPath(
        'C:\\repo\\packages\\PY_APP',
        'C:\\repo\\packages\\PY_APP\\packages\\kernel\\src\\x.ts'
      )
    ).toBe('kernel');
    expect(
      packageDirFromResultPath('C:\\repo', 'C:\\repo\\app\\src\\x.ts')
    ).toBeNull();
  });
});
