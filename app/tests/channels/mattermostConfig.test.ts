/**
 * Mattermost 通道基础契约（2026-10-31；配置契约测试，2026-12-19 起文件名不再直接作为 core 证据）
 */
import {
  getDefaultMattermostConfig,
  validateMattermostConfig,
} from '@modules/channels/mattermost/config-schema';
import {
  getMattermostAccount,
  listMattermostAccountIds,
  registerMattermostAccount,
  removeMattermostAccount,
} from '@modules/channels/mattermost/accounts';
import { describeChannelBasics } from './support/channelBasics';

describeChannelBasics({
  id: 'mattermost',
  requiredKeys: ['serverUrl', 'botToken'],
  defaults: () => getDefaultMattermostConfig(),
  validate: validateMattermostConfig,
  validConfig: { serverUrl: 'https://mm.example.com', botToken: 'token' },
  accounts: {
    register: (id) =>
      registerMattermostAccount(id, {
        serverUrl: 'https://mm.example.com',
        botToken: 'token',
      }),
    get: (id) => getMattermostAccount(id),
    list: () => listMattermostAccountIds(),
    remove: (id) => removeMattermostAccount(id),
  },
});
