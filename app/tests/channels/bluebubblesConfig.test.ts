/**
 * BlueBubbles 通道基础契约（2026-10-31；配置契约测试，2026-12-19 起文件名不再直接作为 core 证据）
 */
import {
  getDefaultBlueBubblesConfig,
  validateBlueBubblesConfig,
} from '@modules/channels/bluebubbles/config-schema';
import {
  getBlueBubblesAccount,
  listBlueBubblesAccountIds,
  registerBlueBubblesAccount,
  removeBlueBubblesAccount,
} from '@modules/channels/bluebubbles/accounts';
import { describeChannelBasics } from './support/channelBasics';

describeChannelBasics({
  id: 'bluebubbles',
  requiredKeys: ['serverUrl', 'password'],
  defaults: () => getDefaultBlueBubblesConfig(),
  validate: validateBlueBubblesConfig,
  validConfig: { serverUrl: 'http://127.0.0.1:1234', password: 'pwd' },
  accounts: {
    register: (id) =>
      registerBlueBubblesAccount(id, {
        serverUrl: 'http://127.0.0.1:1234',
        password: 'pwd',
      }),
    get: (id) => getBlueBubblesAccount(id),
    list: () => listBlueBubblesAccountIds(),
    remove: (id) => removeBlueBubblesAccount(id),
  },
});
