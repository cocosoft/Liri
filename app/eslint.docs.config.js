import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('docs', {
  extraEntries: [
    {
      files: ['packages/docs/**/*.ts'],
      rules: {
        'no-console': 'off',
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
