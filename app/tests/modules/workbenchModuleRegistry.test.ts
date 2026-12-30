/**
 * T7：宿主模块定义区分核心锁定模块与可选扩展模块。
 */
import { describe, expect, it } from 'bun:test';

import {
  CORE_LOCKED_MODULE_IDS,
  MODULE_DEFINITIONS,
  isCoreLockedModule,
  isOptionalExtensionModule,
} from '../../src/modules/ModuleDefinitions';

describe('工作台模块分层（T7）', () => {
  it('核心锁定模块清单覆盖控制面/宿主边界，且均存在定义', () => {
    for (const id of [
      'core',
      'tools',
      'mcp',
      'plugins',
      'permission',
      'sandbox',
      'security',
      'oauth',
      'terminal',
      'agent',
      'doc',
    ]) {
      expect(CORE_LOCKED_MODULE_IDS).toContain(id);
      expect(MODULE_DEFINITIONS[id]).toBeDefined();
      expect(isCoreLockedModule(id)).toBe(true);
    }
    expect(new Set(CORE_LOCKED_MODULE_IDS).size).toBe(
      CORE_LOCKED_MODULE_IDS.length
    );
  });

  it('evals / insights / buddy 等非锁定模块可标记为可选扩展模块', () => {
    for (const id of ['evals', 'insights', 'buddy']) {
      if (!MODULE_DEFINITIONS[id]) continue;
      expect(isCoreLockedModule(id)).toBe(false);
      expect(isOptionalExtensionModule(id)).toBe(true);
    }
  });
});
