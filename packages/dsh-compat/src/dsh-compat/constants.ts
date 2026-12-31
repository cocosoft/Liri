/** DSH 兼容层常量：版本基线、profile 名称约束（P0 ADR 定稿）。 */

export const DSH_COMPAT_DSH_VERSION = '0.4.0-rc.2';
export const DSH_COMPAT_NODE_VERSION = '24.22.3';
export const DSH_COMPAT_NODE_ENGINE_RANGE = '^24.22.3 || >=26.13.1';

export const DSH_DEFAULT_PROFILE_NAME = 'liri';
export const DSH_PROFILE_TEMPLATE = 'web';

/** 保留 profile 名：DSH 自带或 Desktop 专用，不得作为 Liri 托管 profile 名。 */
export const DSH_RESERVED_PROFILE_NAMES: readonly string[] = [
  'desktop',
  'web',
  'headless',
  'sdk',
  'sdk-minimal',
  'acp',
  'tui',
];

export const DSH_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
