import typescriptParser from '@typescript-eslint/parser';
import typescriptPlugin from '@typescript-eslint/eslint-plugin';
import prettierPlugin from 'eslint-plugin-prettier';

/**
 * `packages/*` 与 `scripts` 的 ESLint 共享预设（P1-3 切片 1 / issue #1095）。
 *
 * 背景：此前 45 份 `eslint.<pkg>.config.js`（以及 `eslint.scripts.config.js`）逐份复制同一套
 * parser / plugins / prettier / rules，规则调整需要同步改 46 个文件，容易漂移。
 * 现统一收敛到本文件；各配置仅保留 `packageName` / 文件模式 / 必要的规则覆写，行为与迁移前逐字等价。
 */

const TSX_PACKAGES = new Set(['infra', 'kernel', 'service']);

function createRules({ includeComplexity, ruleOverrides = {} }) {
  return {
    'prettier/prettier': [
      'error',
      {
        semi: true,
        trailingComma: 'es5',
        singleQuote: true,
        printWidth: 80,
        tabWidth: 2,
        useTabs: false,
        endOfLine: 'lf',
      },
    ],
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-unused-vars': [
      'warn',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      },
    ],
    ...(includeComplexity ? { complexity: ['warn', 40] } : {}),
    'no-console': 'error',
    'no-debugger': 'error',
    ...ruleOverrides,
  };
}

function createEntry(
  files,
  { includeComplexity = true, ruleOverrides = {} } = {}
) {
  return {
    files,
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': typescriptPlugin,
      prettier: prettierPlugin,
    },
    rules: createRules({ includeComplexity, ruleOverrides }),
  };
}

function createExtraEntries(extraEntries = []) {
  return extraEntries.map((entry) => ({
    files: entry.files,
    rules: entry.rules,
  }));
}

/**
 * 生成单个 packages/<pkg> 的 ESLint flat config 数组。
 *
 * 支持 `ruleOverrides`（首段规则覆写）与 `extraEntries`（后续覆盖段，仅 files/rules）。
 */
export function createPackageEslintConfig(packageName, options = {}) {
  const files = [`packages/${packageName}/**/*.ts`];
  if (TSX_PACKAGES.has(packageName)) {
    files.push(`packages/${packageName}/**/*.tsx`);
  }
  return [
    createEntry(files, options),
    ...createExtraEntries(options.extraEntries),
  ];
}

/** 生成 scripts 的 ESLint flat config 数组（沿用原口径：不含 complexity） */
export function createScriptsEslintConfig(options = {}) {
  return [
    createEntry(['scripts/**/*.ts'], {
      includeComplexity: false,
      ...options,
    }),
  ];
}
