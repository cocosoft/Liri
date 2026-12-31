import { describe, expect, test } from 'bun:test';

import {
  buildCustomProviderPatch,
  mapLiriCustomProviderApi,
} from './providerPatch';

describe('buildCustomProviderPatch', () => {
  test('generates provider rows, env key references and skips invalid entries', () => {
    const result = buildCustomProviderPatch([
      {
        id: 'Team Gateway/01',
        name: 'Team Gateway',
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'sk-secret-value',
        headers: { 'X-Tenant': 'liri' },
        models: ['model-a', 'model-b', 'model-a'],
      },
      {
        id: 'no-models',
        baseUrl: 'https://empty.example/v1',
        models: [],
      },
      {
        id: 'team-gateway-01',
        baseUrl: 'https://second.example/v1',
        models: ['model-c'],
      },
    ]);
    expect(result.providers.map((p) => p.routeKey)).toEqual([
      'liri-custom-team-gateway-01',
      'liri-custom-team-gateway-01-2',
    ]);
    expect(result.skipped).toEqual([
      { id: 'no-models', reason: 'no enabled models' },
    ]);
    expect(result.providers[0]!.modelCount).toBe(2);
    expect(result.env).toEqual({
      LIRI_DSH_LIRI_CUSTOM_TEAM_GATEWAY_01_API_KEY: 'sk-secret-value',
    });
    expect(result.patchYaml).toContain(
      '"llm-pi-ai-liri-custom-team-gateway-01"'
    );
    expect(result.patchYaml).toContain(
      'provider: "liri-custom-team-gateway-01"'
    );
    expect(result.patchYaml).toContain('api: "openai-completions"');
    expect(result.patchYaml).toContain('baseURL: "https://gateway.example/v1"');
    expect(result.patchYaml).toContain(
      'apiKeyEnv: "LIRI_DSH_LIRI_CUSTOM_TEAM_GATEWAY_01_API_KEY"'
    );
    expect(result.patchYaml).toContain('"X-Tenant": "liri"');
    expect(result.patchYaml).not.toContain('sk-secret-value');
  });

  test('returns empty patch when nothing is usable and maps protocols', () => {
    expect(
      buildCustomProviderPatch([
        { id: 'missing-url', baseUrl: '', models: ['m'] },
      ]).patchYaml
    ).toBe('');
    expect(mapLiriCustomProviderApi(undefined)).toBe('openai-completions');
    expect(mapLiriCustomProviderApi('openai')).toBe('openai-completions');
    expect(mapLiriCustomProviderApi('anthropic')).toBe('anthropic-messages');
    expect(mapLiriCustomProviderApi('openai-responses')).toBe(
      'openai-responses'
    );
  });
});
