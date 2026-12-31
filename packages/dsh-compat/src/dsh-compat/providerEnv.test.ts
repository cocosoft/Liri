import { describe, expect, test } from 'bun:test';

import { collectDshProviderEnv, findDshProviderEnvName } from './providerEnv';

describe('collectDshProviderEnv', () => {
  test('maps configured provider keys and skips env that already exists', () => {
    const configs: Record<string, { apiKey?: string }> = {
      deepseek: { apiKey: 'sk-liri-deepseek' },
      openai: { apiKey: '  sk-liri-openai  ' },
      anthropic: { apiKey: 'sk-ant-existing' },
      google: { apiKey: 'gemini-key' },
    };
    const injected = collectDshProviderEnv((id) => configs[id], {
      ANTHROPIC_API_KEY: 'already-set',
    } as NodeJS.ProcessEnv);
    expect(injected).toEqual({
      DEEPSEEK_API_KEY: 'sk-liri-deepseek',
      OPENAI_API_KEY: 'sk-liri-openai',
      GEMINI_API_KEY: 'gemini-key',
    });
    expect(injected['ANTHROPIC_API_KEY']).toBeUndefined();
  });

  test('maps cloud and enterprise provider credentials', () => {
    const configs: Record<string, { apiKey?: string }> = {
      azure: { apiKey: 'azure-key' },
      vertex: { apiKey: 'vertex-key' },
      bedrock: { apiKey: 'bedrock-token' },
      grok: { apiKey: 'xai-key' },
    };
    const injected = collectDshProviderEnv(
      (id) => configs[id],
      {} as NodeJS.ProcessEnv
    );
    expect(injected).toEqual({
      AZURE_OPENAI_API_KEY: 'azure-key',
      GOOGLE_CLOUD_API_KEY: 'vertex-key',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-token',
      XAI_API_KEY: 'xai-key',
    });
    expect(findDshProviderEnvName('azure')).toBe('AZURE_OPENAI_API_KEY');
    expect(findDshProviderEnvName('VERTEX')).toBe('GOOGLE_CLOUD_API_KEY');
    expect(findDshProviderEnvName('amazon-bedrock')).toBe(
      'AWS_BEARER_TOKEN_BEDROCK'
    );
    expect(findDshProviderEnvName('unknown')).toBeUndefined();
  });

  test('ignores empty keys and lookup failures', () => {
    const injected = collectDshProviderEnv((id) => {
      if (id === 'openai') throw new Error('db not ready');
      if (id === 'deepseek') return { apiKey: '   ' };
      return undefined;
    }, {} as NodeJS.ProcessEnv);
    expect(injected).toEqual({});
  });
});
