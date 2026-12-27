import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('governance', {
  extraEntries: [
    {
      files: ['packages/governance/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
