/** 把 Liri 自定义 Provider 生成为 DSH `llm-pi-ai/provider` 覆盖层行与环境变量。 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DshRuntimePaths } from './runtimePaths';

export interface LiriCustomProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models: readonly string[];
  api?: string;
}

export interface CustomProviderPatchProvider {
  routeKey: string;
  displayName: string;
  envName?: string;
  modelCount: number;
}

export interface CustomProviderPatchBuildResult {
  patchYaml: string;
  env: Record<string, string>;
  providers: CustomProviderPatchProvider[];
  skipped: Array<{ id: string; reason: string }>;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function sanitizeRouteFragment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function mapLiriCustomProviderApi(api: string | undefined): string {
  const normalized = api?.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'openai' ||
    normalized === 'openai-completions'
  ) {
    return 'openai-completions';
  }
  if (normalized === 'anthropic' || normalized === 'anthropic-messages') {
    return 'anthropic-messages';
  }
  if (normalized === 'openai-responses') return 'openai-responses';
  return api!.trim();
}

export function writeProviderPatchFile(
  paths: DshRuntimePaths,
  patchYaml: string
): string {
  const dir = join(paths.dataRoot, 'dsh-compat');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'liri-providers.patch.yml');
  writeFileSync(file, patchYaml, { encoding: 'utf8', mode: 0o600 });
  return file;
}

export function buildCustomProviderPatch(
  inputs: readonly LiriCustomProviderInput[]
): CustomProviderPatchBuildResult {
  const env: Record<string, string> = {};
  const providers: CustomProviderPatchProvider[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const rows: string[] = [];
  const usedRouteKeys = new Set<string>();

  for (const input of inputs) {
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    if (!rawId) {
      skipped.push({ id: '', reason: 'missing id' });
      continue;
    }
    const baseUrl =
      typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    if (!baseUrl) {
      skipped.push({ id: rawId, reason: 'missing baseUrl' });
      continue;
    }
    const models = Array.from(
      new Set(
        (Array.isArray(input.models) ? input.models : [])
          .filter((model): model is string => typeof model === 'string')
          .map((model) => model.trim())
          .filter((model) => model.length > 0)
      )
    );
    if (models.length === 0) {
      skipped.push({ id: rawId, reason: 'no enabled models' });
      continue;
    }

    const fragment = sanitizeRouteFragment(rawId) || 'provider';
    let routeKey = `liri-custom-${fragment}`;
    let suffix = 2;
    while (usedRouteKeys.has(routeKey)) {
      routeKey = `liri-custom-${fragment}-${suffix}`;
      suffix += 1;
    }
    usedRouteKeys.add(routeKey);

    const displayName =
      (typeof input.name === 'string' && input.name.trim()) || rawId;
    const modelIds = models.map((model) => model);
    const api = mapLiriCustomProviderApi(input.api);
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const envName = apiKey
      ? `LIRI_DSH_${routeKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
      : undefined;
    if (envName && apiKey) env[envName] = apiKey;

    const headers =
      input.headers && typeof input.headers === 'object'
        ? Object.entries(input.headers).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === 'string' && typeof entry[1] === 'string'
          )
        : [];

    const lines: string[] = [];
    lines.push(`    - id: ${quote(`llm-pi-ai-${routeKey}`)}`);
    lines.push(`      name: "@deepseek-ai/dsh-llm-pi-ai/provider"`);
    lines.push(`      config:`);
    lines.push(`        provider: ${quote(routeKey)}`);
    lines.push(`        displayName: ${quote(displayName)}`);
    lines.push(`        api: ${quote(api)}`);
    lines.push(`        baseURL: ${quote(baseUrl)}`);
    if (envName) lines.push(`        apiKeyEnv: ${quote(envName)}`);
    if (headers.length > 0) {
      lines.push(`        headers:`);
      for (const [key, value] of headers) {
        lines.push(`          ${quote(key)}: ${quote(value)}`);
      }
    }
    lines.push(`        models:`);
    for (const modelId of modelIds) {
      lines.push(`          - id: ${quote(modelId)}`);
    }
    rows.push(lines.join('\n'));
    providers.push({
      routeKey,
      displayName,
      ...(envName ? { envName } : {}),
      modelCount: modelIds.length,
    });
  }

  return {
    patchYaml: rows.length > 0 ? `- insert:\n${rows.join('\n')}\n` : '',
    env,
    providers,
    skipped,
  };
}
