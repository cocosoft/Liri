import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('plugin-sdk', {
  extraEntries: [
    {
      files: ['packages/plugin-sdk/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
