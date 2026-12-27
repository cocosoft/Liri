import { createPackageEslintConfig } from './eslint.package-preset.js';

export default createPackageEslintConfig('channels', {
  extraEntries: [
    {
      files: [
        'packages/channels/src/channels/setupChannels.ts',
        'packages/channels/src/channels/wechat/cli-manager.ts',
        'packages/channels/src/channels/DeliveryRouter.ts',
      ],
      rules: { 'no-console': 'off' },
    },
    {
      files: ['packages/channels/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': 'off',
      },
    },
  ],
});
