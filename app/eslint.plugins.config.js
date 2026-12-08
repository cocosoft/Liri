import typescriptParser from '@typescript-eslint/parser';
import typescriptPlugin from '@typescript-eslint/eslint-plugin';
import prettierPlugin from 'eslint-plugin-prettier';

/**
 * `packages/plugins` 的 ESLint 配置（2026-12-08 拆包配套）。
 *
 * **为什么必须单独一份**：ESLint 9 的 flat config 以配置文件所在目录为 basePath，并静默跳过
 * basePath 之外的文件；`bun run lint`（cwd=app）只扫 `src tests`。
 *
 * **规则口径**：`src/plugins/**` 拆包前未出现在 app 主配置的任何专项名单 ⇒ 沿用默认口径
 * （`no-explicit-any` / `no-unused-vars` 保持 `warn`）。
 */
export default [
  {
    files: ['packages/plugins/**/*.ts'],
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
    rules: {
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
      complexity: ['warn', 40],
      'no-console': 'error',
      'no-debugger': 'error',
    },
  },
];
