import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('skills', {
  extraEntries: [
    {
      files: ['packages/skills/src/skills/cli/**/*.ts'],
      rules: { 'no-console': 'off' },
    },
    {
      files: ['packages/skills/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
