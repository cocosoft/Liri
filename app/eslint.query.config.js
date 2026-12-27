import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('query', {
  extraEntries: [
    {
      files: [
        'packages/query/src/query/queryProfiler.ts',
        'packages/query/src/query/SlowQueryDetector.ts',
      ],
      rules: { 'no-console': 'off' },
    },
    {
      files: ['packages/query/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
