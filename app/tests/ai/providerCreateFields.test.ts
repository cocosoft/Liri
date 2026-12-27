// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #247：POST /v1/providers 必须透传表单/预设中的 requiresAuth 与 category 等字段。
 */
import { describe, expect, it } from 'bun:test';
import { toCreateProviderParams } from '../../src/ai/api/ProviderAPI';

describe('toCreateProviderParams（Issue #247）', () => {
  it('透传 requiresAuth=false 与 category，并保留既有表单字段', () => {
    const params = toCreateProviderParams({
      name: 'Local Ollama',
      providerType: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      modelsUrl: 'http://127.0.0.1:11434/v1/models',
      headers: { 'X-Test': '1' },
      notes: 'local',
      icon: 'ollama',
      iconColor: '#fff',
      requiresAuth: false,
      category: 'third_party',
      isActive: false,
      sortIndex: 3,
    });

    expect(params).toMatchObject({
      name: 'Local Ollama',
      providerType: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      modelsUrl: 'http://127.0.0.1:11434/v1/models',
      headers: { 'X-Test': '1' },
      notes: 'local',
      icon: 'ollama',
      iconColor: '#fff',
      requiresAuth: false,
      category: 'third_party',
      isActive: false,
      sortIndex: 3,
    });
  });

  it('缺省 providerType 回落 custom；requiresAuth 未传保持 undefined', () => {
    const params = toCreateProviderParams({
      name: 'Custom',
      baseUrl: 'https://example.invalid/v1',
    });

    expect(params.providerType).toBe('custom');
    expect(params.requiresAuth).toBeUndefined();
    expect(params.category).toBeUndefined();
  });
});
