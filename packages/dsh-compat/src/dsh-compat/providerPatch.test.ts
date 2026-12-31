import { describe, expect, test } from 'bun:test';

import {
  LIRI_CATALOG_PROVIDER_ROUTES,
  buildCatalogProviderPatch,
  buildCustomProviderPatch,
  combineProviderPatches,
  mapLiriCustomProviderApi,
} from './providerPatch';
import { findDshProviderEnvName } from './providerEnv';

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

  test('catalog route table covers all mapped Liri provider types with env keys', () => {
    const types = Object.keys(LIRI_CATALOG_PROVIDER_ROUTES);
    expect(types.sort()).toEqual(
      [
        'anthropic',
        'azure',
        'bedrock',
        'deepseek',
        'google',
        'grok',
        'moonshot',
        'openai',
        'vertex',
      ].sort()
    );
    for (const type of types) {
      expect(findDshProviderEnvName(type)).toBeDefined();
      expect(
        LIRI_CATALOG_PROVIDER_ROUTES[type]!.routeId.length
      ).toBeGreaterThan(0);
    }
    expect(LIRI_CATALOG_PROVIDER_ROUTES['vertex']!.includeBaseUrl).toBe(false);
    expect(LIRI_CATALOG_PROVIDER_ROUTES['bedrock']!.includeBaseUrl).toBe(false);
    expect(LIRI_CATALOG_PROVIDER_ROUTES['azure']!.includeBaseUrl).toBe(true);
  });

  test('builds catalog provider rows and combines patches', () => {
    const catalog = buildCatalogProviderPatch([
      {
        id: 'azure-1',
        name: 'Liri Azure',
        routeId: 'azure',
        envName: 'AZURE_OPENAI_API_KEY',
        baseUrl: 'https://liri.openai.azure.com',
      },
      {
        id: 'vertex-1',
        name: 'Liri Vertex',
        routeId: 'google-vertex',
        envName: 'GOOGLE_CLOUD_API_KEY',
      },
      { id: 'bedrock-1', routeId: 'amazon-bedrock' },
      { id: 'dup', routeId: 'azure' },
    ]);
    expect(catalog.providers.map((p) => p.routeId)).toEqual([
      'azure',
      'google-vertex',
      'amazon-bedrock',
    ]);
    expect(catalog.skipped).toEqual([
      { id: 'dup', reason: 'duplicate route azure' },
    ]);
    expect(catalog.patchYaml).toContain('"llm-pi-ai-liri-azure"');
    expect(catalog.patchYaml).toContain('provider: "google-vertex"');
    expect(catalog.patchYaml).toContain(
      'baseURL: "https://liri.openai.azure.com"'
    );
    expect(catalog.patchYaml).not.toContain('models:');
    const custom = buildCustomProviderPatch([
      { id: 'custom-1', baseUrl: 'https://gw.example/v1', models: ['m'] },
    ]);
    const combined = combineProviderPatches(
      custom.patchYaml,
      catalog.patchYaml
    );
    expect(combined.match(/^- insert:/gm)).toHaveLength(1);
    expect(combined).toContain('liri-custom-custom-1');
    expect(combined).toContain('provider: "azure"');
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
