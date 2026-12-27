import { createScriptsEslintConfig } from './eslint.package-preset.js';

export default createScriptsEslintConfig({
  ruleOverrides: { 'no-console': 'off' },
});
