/**
 * Twitter（X）通道基础契约（2026-10-31；配置契约测试，2026-12-19 起文件名不再直接作为 core 证据）
 *
 * 注意：配置字段名为 `apiSecretKey` / `accessTokenSecret`，账户字段为 `apiSecret` / `accessSecret`。
 */
import {
  getDefaultTwitterConfig,
  validateTwitterConfig,
} from '@modules/channels/twitter/config-schema';
import {
  getTwitterAccount,
  listTwitterAccountIds,
  registerTwitterAccount,
  removeTwitterAccount,
} from '@modules/channels/twitter/accounts';
import { describeChannelBasics } from './support/channelBasics';

describeChannelBasics({
  id: 'twitter',
  requiredKeys: ['apiKey', 'apiSecretKey', 'accessToken', 'accessTokenSecret'],
  defaults: () => getDefaultTwitterConfig(),
  validate: validateTwitterConfig,
  validConfig: {
    apiKey: 'k',
    apiSecretKey: 's',
    accessToken: 't',
    accessTokenSecret: 'x',
  },
  accounts: {
    register: (id) =>
      registerTwitterAccount(id, {
        apiKey: 'k',
        apiSecret: 's',
        accessToken: 't',
        accessSecret: 'x',
      }),
    get: (id) => getTwitterAccount(id),
    list: () => listTwitterAccountIds(),
    remove: (id) => removeTwitterAccount(id),
  },
});
