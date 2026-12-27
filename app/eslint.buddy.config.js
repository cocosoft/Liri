import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('buddy', {
  ruleOverrides: { 'no-console': 'off' },
});
