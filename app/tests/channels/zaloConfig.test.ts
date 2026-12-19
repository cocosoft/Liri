/**
 * Zalo 通道基础契约（2026-10-31；配置契约测试，2026-12-19 起文件名不再直接作为 core 证据）
 */
import {
  getDefaultZaloConfig,
  validateZaloConfig,
} from '@modules/channels/zalo/config-schema';
import {
  getZaloAccount,
  listZaloAccountIds,
  registerZaloAccount,
  removeZaloAccount,
} from '@modules/channels/zalo/accounts';
import { describeChannelBasics } from './support/channelBasics';

describeChannelBasics({
  id: 'zalo',
  requiredKeys: ['appId', 'appSecret', 'accessToken'],
  defaults: () => getDefaultZaloConfig(),
  validate: validateZaloConfig,
  validConfig: { appId: 'app-1', appSecret: 'secret', accessToken: 'token' },
  accounts: {
    register: (id) =>
      registerZaloAccount(id, {
        appId: 'app-1',
        secretKey: 'secret',
        accessToken: 'token',
      }),
    get: (id) => getZaloAccount(id),
    list: () => listZaloAccountIds(),
    remove: (id) => removeZaloAccount(id),
  },
});
