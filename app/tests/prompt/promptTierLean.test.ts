// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-1（2026-12-28 / issue #1819）：提示词按模型档位分层（frontier-lean）
 *
 * 钉死：
 * 1. settings.promptTier 归一化（缺省 standard ⇒ 合入零行为变更）；
 * 2. 模式判定单一入口 resolveChatPromptMode：本地优先（local）、lean ⇒ lean、否则 conversation；
 * 3. lean 可见性矩阵：首版隐藏 4 段（+ promptEvolution）、边界/项目事实/检索段保留；
 *    既有 conversation/local/minimal 可见性逐项不变。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  PROMPT_TIER_SETTINGS_KEY,
  normalizePromptTierSetting,
  resolvePromptTier,
} from '@openliri/infra/config/promptTierSetting';
import { isSectionVisibleIn } from '@openliri/service/services/prompt/promptSectionLayers';
import { resolveChatPromptMode } from '../../src/chat/services/context/systemPromptAssembly';

describe('promptTierSetting 归一化与读取（缺省 standard）', () => {
  let prev: unknown;
  beforeEach(() => {
    prev = configManager.getConfigValue(PROMPT_TIER_SETTINGS_KEY);
  });
  afterEach(() => {
    configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, prev);
  });

  test('字符串/对象/缺省/非法值', () => {
    expect(normalizePromptTierSetting('lean')).toBe('lean');
    expect(normalizePromptTierSetting('standard')).toBe('standard');
    expect(normalizePromptTierSetting({ tier: 'lean' })).toBe('lean');
    expect(normalizePromptTierSetting({ tier: 'standard' })).toBe('standard');
    expect(normalizePromptTierSetting(undefined)).toBe('standard');
    expect(normalizePromptTierSetting('lean-ish')).toBe('standard');
    expect(normalizePromptTierSetting({ tier: 1 })).toBe('standard');
  });

  test('resolvePromptTier 读取 settings.promptTier（缺省 standard）', () => {
    configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, undefined);
    expect(resolvePromptTier()).toBe('standard');
    configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, 'lean');
    expect(resolvePromptTier()).toBe('lean');
    configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, {
      tier: 'standard',
    });
    expect(resolvePromptTier()).toBe('standard');
  });
});

describe('resolveChatPromptMode：模式选择单一入口', () => {
  test('本地端点优先：无论档位均为 local', () => {
    expect(resolveChatPromptMode(true, 'standard')).toBe('local');
    expect(resolveChatPromptMode(true, 'lean')).toBe('local');
  });

  test('非本地：standard ⇒ conversation（默认零变更）；lean ⇒ lean', () => {
    expect(resolveChatPromptMode(false, 'standard')).toBe('conversation');
    expect(resolveChatPromptMode(false, 'lean')).toBe('lean');
  });

  test('缺省读取配置（settings.promptTier）', () => {
    const prev = configManager.getConfigValue(PROMPT_TIER_SETTINGS_KEY);
    try {
      configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, undefined);
      expect(resolveChatPromptMode(false)).toBe('conversation');
      configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, 'lean');
      expect(resolveChatPromptMode(false)).toBe('lean');
    } finally {
      configManager.setConfigValue(PROMPT_TIER_SETTINGS_KEY, prev);
    }
  });
});

describe('lean 可见性矩阵（首版）', () => {
  test('隐藏清单：行为规定段前端不注入', () => {
    for (const hidden of [
      'taskNegotiation',
      'pdcaThinking',
      'fewShotExamples',
      'knowledgeSaveGuide',
      'promptEvolution',
    ]) {
      expect(isSectionVisibleIn(hidden, 'lean')).toBe(false);
    }
  });

  test('保留：边界/契约/项目事实/检索段', () => {
    for (const kept of [
      'identity',
      'personality',
      'userProfile',
      'toolUse',
      'toolIntegrity',
      'shellDeclaration',
      'outputArtifactBoundary',
      'sessionContext',
      'projectContext',
      'memoryContext',
      'notesContext',
      'projectRules',
      'toolsConvention',
      'projectMeta',
      'skills',
      'gitContext',
      'knowledgeContext',
      'knowledgeDigest',
      'knowledgeDomains',
    ]) {
      expect(isSectionVisibleIn(kept, 'lean')).toBe(true);
    }
  });

  test('既有模式可见性不变：conversation/local/minimal/none/full', () => {
    for (const name of [
      'identity',
      'personality',
      'userProfile',
      'toolUse',
      'toolIntegrity',
      'shellDeclaration',
      'outputArtifactBoundary',
      'taskNegotiation',
      'sessionContext',
      'projectContext',
      'memoryContext',
      'notesContext',
    ]) {
      expect(isSectionVisibleIn(name, 'conversation')).toBe(true);
    }
    expect(isSectionVisibleIn('taskNegotiation', 'local')).toBe(false);
    expect(isSectionVisibleIn('toolUse', 'local')).toBe(true);
    expect(isSectionVisibleIn('outputArtifactBoundary', 'local')).toBe(true);
    expect(isSectionVisibleIn('memoryContext', 'minimal')).toBe(false);
    expect(isSectionVisibleIn('identity', 'none')).toBe(true);
    expect(isSectionVisibleIn('toolUse', 'none')).toBe(false);
    // full 对所有段恒可见
    expect(isSectionVisibleIn('pdcaThinking', 'full')).toBe(true);
    expect(isSectionVisibleIn('taskNegotiation', 'full')).toBe(true);
  });
});
