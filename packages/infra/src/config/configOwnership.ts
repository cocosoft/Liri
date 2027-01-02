/**
 * 配置文件与运行时配置 key 的 owner 登记（CFG-4，2027-01-02）。
 *
 * 目标（`.trae/specs/core-skeleton-hardening-config-env-20270101.md` §4 CFG-4）：
 * - 为每类配置文件登记 owner / 位置 / 契约角色；
 * - 诊断可查询 runtime key 的 owner（复用 `RUNTIME_CONFIG_DEFINITIONS`，不另立事实源）。
 *
 * 角色口径：
 * - `config-source`：进入统一配置契约（ConfigManager 的 sync sources）；
 * - `cli-diagnostic`：仅 CLI 配置预览/诊断解析的只读合并能力，不写回运行时配置源；
 * - `domain-local`：独立 domain API（如工作区 `.liri/`），不得读全局 env；
 * - `capability-snapshot`：能力/运行态快照，**不是配置**（不进入 ConfigManager /
 *   RuntimeConfigSnapshot / runtimeConfigRegistry）。
 *
 * 本文件只是元数据登记，不是新的配置源或读取入口。
 */

import {
  getRuntimeConfigDefinition,
  RUNTIME_CONFIG_DEFINITIONS,
} from './runtimeConfigRegistry.js';

export type ConfigFileContractRole =
  | 'config-source'
  | 'cli-diagnostic'
  | 'domain-local'
  | 'capability-snapshot';

export interface ConfigFileOwner {
  /** 配置文件类别（唯一） */
  kind: string;
  /** 责任域（模块名，不写个人） */
  owner: string;
  /** 文件/目录位置描述 */
  location: string;
  /** 契约角色 */
  role: ConfigFileContractRole;
  /** 说明 */
  description: string;
}

/** 配置文件 owner 登记（唯一事实源：新增配置类别必须在此登记） */
export const CONFIG_FILE_OWNERS: readonly ConfigFileOwner[] = [
  {
    kind: 'global-config',
    owner: 'infra/config',
    location: '~/.pyapp/config.json（ConfigManager 持久化，支持测试独立路径覆盖）',
    role: 'config-source',
    description:
      '全局配置；ConfigManager 是 RuntimeConfigSnapshot 的唯一写入方/来源',
  },
  {
    kind: 'user-settings',
    owner: 'infra/config',
    location: '~/.pyapp/settings.json',
    role: 'config-source',
    description: '用户设置层（ConfigManager sourceConfig: userSettings）',
  },
  {
    kind: 'project-settings',
    owner: 'infra/config',
    location: 'app/settings.json（resolveProjectSettingsPath 解析）',
    role: 'config-source',
    description: '项目设置层（ConfigManager sourceConfig: projectSettings）',
  },
  {
    kind: 'local-settings',
    owner: 'infra/config',
    location: '~/.pyapp/settings.local.json',
    role: 'config-source',
    description: '本地设置层（ConfigManager sourceConfig: localSettings）',
  },
  {
    kind: 'flag-settings',
    owner: 'infra/config',
    location: 'ConfigManager sourceConfig: flagSettings',
    role: 'config-source',
    description: '文件层功能开关设置（ConfigManager 合并源之一）',
  },
  {
    kind: 'policy-settings',
    owner: 'infra/config',
    location:
      'MDM managed-settings.json + managed-settings.d/*.json（policySettings）',
    role: 'config-source',
    description:
      '企业/策略托管设置层（ConfigManager sourceConfig: policySettings）',
  },
  {
    kind: 'config-layers',
    owner: 'infra/config-layers',
    location:
      'app/config/layers/{profiles,bundles}/*.yaml、~/.pyapp/{profiles,bundles}/*.yaml、~/.pyapp/patches.yaml',
    role: 'cli-diagnostic',
    description:
      'YAML profile/bundle/home patch 只读合并源：仅由 ConfigLayersService 解析供 CLI config dump/explain 预览，不写回 ConfigManager / RuntimeConfigSnapshot（运行时配置唯一源仍是 ConfigManager）',
  },
  {
    kind: 'workspace-config',
    owner: 'app/workspace',
    location: '<workspace>/.liri/（config.json 等）',
    role: 'domain-local',
    description:
      '工作区 .liri 配置（LiriConfigManager；独立 domain API，禁止读取全局 env）',
  },
  {
    kind: 'environment-profile',
    owner: 'infra/environment',
    location: '<data>/state/env.json',
    role: 'capability-snapshot',
    description:
      '环境命令可用性能力快照（非配置：不进入 ConfigManager / RuntimeConfigSnapshot / runtimeConfigRegistry）',
  },
];

/** 列出全部配置文件 owner 登记 */
export function listConfigFileOwners(): readonly ConfigFileOwner[] {
  return CONFIG_FILE_OWNERS;
}

/** 按类别查询配置文件 owner；未登记返回 undefined */
export function getConfigFileOwner(
  kind: string
): ConfigFileOwner | undefined {
  return CONFIG_FILE_OWNERS.find((entry) => entry.kind === kind);
}

export interface RuntimeConfigKeyOwnership {
  key: string;
  owner: string;
  envVar: string;
  secret: boolean;
}

/** 诊断查询：runtime key 的 owner/env/脱敏属性（未登记 key 返回 undefined） */
export function getRuntimeConfigKeyOwner(
  key: string
): RuntimeConfigKeyOwnership | undefined {
  const def = getRuntimeConfigDefinition(key);
  if (!def) return undefined;
  return {
    key: def.key,
    owner: def.owner,
    envVar: def.envVar,
    secret: def.secret,
  };
}

/** 诊断快照：配置文件 owner + 全部已登记 runtime key 的 owner（无原始值） */
export function getConfigOwnershipSnapshot(): {
  files: readonly ConfigFileOwner[];
  runtimeKeys: readonly RuntimeConfigKeyOwnership[];
} {
  return {
    files: CONFIG_FILE_OWNERS,
    runtimeKeys: RUNTIME_CONFIG_DEFINITIONS.map((def) => ({
      key: def.key,
      owner: def.owner,
      envVar: def.envVar,
      secret: def.secret,
    })),
  };
}
